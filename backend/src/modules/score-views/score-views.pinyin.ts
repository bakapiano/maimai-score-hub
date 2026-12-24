import {
  SONG_COLLECTIONS,
  registerScoreViewPinyinProvider,
  registerScoreViewSongAliasMatcher,
  type MusicAliasEntry,
  type ScoreViewSongAliasMatch,
} from '@maimai-score-hub/shared';
import { pinyin } from 'pinyin-pro';

let initialized = false;

export function toHanPinyinSyllables(hanText: string): string[] {
  return pinyin(hanText, { toneType: 'none', type: 'array', v: true }).map(
    (s) => s.toLowerCase().trim(),
  );
}

/**
 * Registers `pinyin-pro` once on the backend so Stage-1 Entity Linking supports
 * Chinese homophone, adjacent-syllable transposition, and full-pinyin soft hints
 * without adding any bundle size to the frontend.
 */
export function ensureScoreViewPinyinRegistered(): void {
  if (initialized) {
    return;
  }
  registerScoreViewPinyinProvider(toHanPinyinSyllables);
  initialized = true;
}

const PURE_HAN_RE = /^[\u4e00-\u9fff]+$/;
const DIFF_COLOR_PREFIX_RE = /^[绿黄红紫白宴]/;

type AliasCandidate = {
  alias: string;
  songCount: number;
};

/**
 * Stage 3 post-LLM `songQueries` pinyin typo corrector.
 * Runs ONLY when 4B already identified a song query AND that query has NO exact match
 * in the 11k+ music alias catalog (zero risk of false-positive interference on regular filters).
 * Handles both full-word homophones ("三腰精" -> "三妖精", "白戏" -> "白系") and
 * difficulty-color prefixed aliases ("白盘" -> "白潘", "紫海地谭" -> "紫海底谭").
 */
export class SongAliasPinyinResolver {
  private readonly exactSet = new Set<string>();
  private readonly exactSongCounts = new Map<string, number>();
  private readonly pinyinMap = new Map<string, AliasCandidate[]>();
  private readonly swapMap = new Map<string, AliasCandidate[]>();

  constructor(entries: readonly MusicAliasEntry[]) {
    const aliasSongSets = new Map<
      string,
      { display: string; musicIds: Set<string> }
    >();

    const registerAlias = (rawAlias: string, musicId: string) => {
      const display = rawAlias.trim();
      const norm = display.normalize('NFKC').toLowerCase();
      if (!norm) {
        return;
      }
      this.exactSet.add(norm);
      const existing = aliasSongSets.get(norm);
      if (existing) {
        existing.musicIds.add(musicId);
      } else {
        aliasSongSets.set(norm, { display, musicIds: new Set([musicId]) });
      }
    };

    for (const entry of entries) {
      for (const al of entry.aliases) {
        registerAlias(al, entry.musicId);
      }
    }

    // Also include single-song collection aliases (e.g. 黑门曲, 红门曲, 最终门)
    for (const col of SONG_COLLECTIONS) {
      if (col.musicIds.length === 1) {
        for (const al of col.aliases) {
          registerAlias(al, col.musicIds[0]);
        }
      }
    }

    for (const [norm, { display, musicIds }] of aliasSongSets.entries()) {
      this.exactSongCounts.set(norm, musicIds.size);
      if (!PURE_HAN_RE.test(display) || display.length > 10) {
        continue;
      }
      const syllables = toHanPinyinSyllables(display);
      if (
        syllables.length !== display.length ||
        syllables.some((s) => !/^[a-z]+$/.test(s))
      ) {
        continue;
      }
      const cand: AliasCandidate = { alias: display, songCount: musicIds.size };
      const key = syllables.join(' ');
      const list = this.pinyinMap.get(key) ?? [];
      list.push(cand);
      this.pinyinMap.set(key, list);

      if (syllables.length >= 3) {
        for (let i = 0; i < syllables.length - 1; i += 1) {
          if (syllables[i] === syllables[i + 1]) {
            continue;
          }
          const swapped = [...syllables];
          [swapped[i], swapped[i + 1]] = [swapped[i + 1], swapped[i]];
          const swapKey = swapped.join(' ');
          const swapList = this.swapMap.get(swapKey) ?? [];
          swapList.push(cand);
          this.swapMap.set(swapKey, swapList);
        }
      }
    }

    const sortCandidates = (list: AliasCandidate[]) => {
      list.sort((a, b) => {
        // Prefer unique/specific songs (songCount 1..2) over overly generic multi-song aliases
        const aSpec = a.songCount <= 2 ? 0 : 1;
        const bSpec = b.songCount <= 2 ? 0 : 1;
        if (aSpec !== bSpec) {
          return aSpec - bSpec;
        }
        if (a.songCount !== b.songCount) {
          return a.songCount - b.songCount;
        }
        return a.alias.length - b.alias.length;
      });
    };
    for (const list of this.pinyinMap.values()) {
      sortCandidates(list);
    }
    for (const list of this.swapMap.values()) {
      sortCandidates(list);
    }
  }

  /**
   * Returns true iff `rawQuery` is an exact, specific song alias (matching 1..3 songs,
   * optionally prefixed by a single difficulty color like "白潘" or "紫皇帝").
   * Used by Stage-1 residual entity linking so obscure song aliases followed by filters
   * (e.g. "圣诞歌里没鸟的") are preserved as `曲名:圣诞歌` hints.
   */
  isUnambiguousExactSongAlias(rawQuery: string): boolean {
    const norm = rawQuery.trim().normalize('NFKC').toLowerCase();
    if (!norm) {
      return false;
    }
    const directCount = this.exactSongCounts.get(norm);
    if (directCount != null && directCount >= 1 && directCount <= 3) {
      return true;
    }
    if (norm.length >= 2 && DIFF_COLOR_PREFIX_RE.test(norm)) {
      const restCount = this.exactSongCounts.get(norm.slice(1));
      if (restCount != null && restCount >= 1 && restCount <= 3) {
        return true;
      }
    }
    return false;
  }

  /**
   * Stage-1 residual song-alias lookup (exact first; optional pinyin / syllable-swap fuzzy).
   * Exact hits return `{ alias, fuzzy: false }` (`曲名:xxx`);
   * Pinyin/swap hits return `{ alias, fuzzy: true }` (`疑似曲名:脑天直击(原文"闹天之际")`).
   */
  matchForStage1(
    rawQuery: string,
    allowFuzzy: boolean,
  ): ScoreViewSongAliasMatch | null {
    const trimmed = rawQuery.trim();
    if (!trimmed) {
      return null;
    }
    if (this.isUnambiguousExactSongAlias(trimmed)) {
      return { alias: trimmed, fuzzy: false };
    }
    if (!allowFuzzy) {
      return null;
    }
    const resolved = this.resolveOne(trimmed);
    if (resolved !== trimmed) {
      return { alias: resolved, fuzzy: true };
    }
    return null;
  }

  private hasExact(norm: string): boolean {
    if (this.exactSet.has(norm)) {
      return true;
    }
    if (
      norm.length >= 2 &&
      DIFF_COLOR_PREFIX_RE.test(norm) &&
      this.exactSet.has(norm.slice(1))
    ) {
      return true;
    }
    return false;
  }

  resolveOne(rawQuery: string): string {
    const trimmed = rawQuery.trim();
    const norm = trimmed.normalize('NFKC').toLowerCase();
    if (!norm || this.hasExact(norm)) {
      return trimmed;
    }

    // 1. Full-word Han homophone or 3+ char adjacent-syllable swap (e.g. 白戏->白系, 三腰精->三妖精, 海谭底->海底谭)
    if (
      PURE_HAN_RE.test(trimmed) &&
      trimmed.length >= 2 &&
      trimmed.length <= 10
    ) {
      const syl = toHanPinyinSyllables(trimmed);
      if (syl.length === trimmed.length) {
        const key = syl.join(' ');
        const exactPy = this.pinyinMap.get(key);
        if (exactPy?.length && exactPy[0].songCount <= 3) {
          return exactPy[0].alias;
        }
        if (trimmed.length >= 3) {
          const swapPy = this.swapMap.get(key);
          if (swapPy?.length && swapPy[0].songCount <= 3) {
            return swapPy[0].alias;
          }
        }
      }
    }

    // 2. Color-prefix + remainder homophone (e.g. 白盘 -> 白+潘 = 白潘, 紫海地谭 -> 紫+海底谭 = 紫海底谭)
    if (trimmed.length >= 2 && DIFF_COLOR_PREFIX_RE.test(trimmed)) {
      const prefix = trimmed[0];
      const rest = trimmed.slice(1);
      if (PURE_HAN_RE.test(rest) && rest.length >= 1 && rest.length <= 9) {
        const syl = toHanPinyinSyllables(rest);
        if (syl.length === rest.length) {
          const key = syl.join(' ');
          const hits = this.pinyinMap.get(key);
          // For 1-char remainder (like 白盘 -> pan), require unambiguous songCount <= 2 (e.g. 潘 -> 834)
          const maxSongs = rest.length === 1 ? 2 : 3;
          if (hits?.length && hits[0].songCount <= maxSongs) {
            return `${prefix}${hits[0].alias}`;
          }
          if (rest.length >= 3) {
            const swapHits = this.swapMap.get(key);
            if (swapHits?.length && swapHits[0].songCount <= 3) {
              return `${prefix}${swapHits[0].alias}`;
            }
          }
        }
      }
    }

    return trimmed;
  }

  resolveList(queries: readonly string[]): {
    queries: string[];
    changed: boolean;
  } {
    let changed = false;
    const out = queries.map((q) => {
      const resolved = this.resolveOne(q);
      if (resolved !== q) {
        changed = true;
      }
      return resolved;
    });
    return { queries: out, changed };
  }
}

export function registerScoreViewSongAliasResolver(
  resolver: SongAliasPinyinResolver | null,
): void {
  registerScoreViewSongAliasMatcher(
    resolver
      ? (cand, allowFuzzy) => resolver.matchForStage1(cand, allowFuzzy)
      : null,
  );
}
