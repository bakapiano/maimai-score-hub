import {
  SONG_COLLECTIONS,
  type ScoreViewDifficulty,
} from "@maimai-score-hub/shared";

export function normalizeScoreSearch(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase();
}

const DIFF_PREFIX_MAP: Readonly<Record<string, ScoreViewDifficulty>> = {
  绿: "Basic",
  黄: "Advanced",
  红: "Expert",
  紫: "Master",
  白: "Re:Master",
  宴: "Utage",
};

export type ResolvedSongQuery = {
  query: string;
  musicIds: ReadonlySet<string>;
  titles: string[];
  difficulty: ScoreViewDifficulty | null;
  tier: string;
};

export type ScoreSearchSource = {
  musicId: string;
  title: string;
  type?: string;
  aliases: readonly string[];
};

export type ScoreSearchIndexEntry = ScoreSearchSource & {
  normalizedMusicId: string;
  normalizedTitle: string;
  normalizedAliases: string[];
  searchText: string;
};

export type ScoreSearchCandidate = {
  musicId: string;
  title: string;
  type?: string;
  matchedAlias?: string;
};

type FuzzyTerm = {
  normalized: string;
  alias?: string;
};

type RankedFuzzyCandidate = {
  candidate: ScoreSearchCandidate;
  similarity: number;
  order: number;
};

export class ScoreSearchEngine {
  private readonly index: readonly ScoreSearchIndexEntry[];
  private readonly exactSets: readonly ReadonlySet<string>[];
  private readonly fuzzyTerms: FuzzyTerm[][];
  private readonly bigramIndex = new Map<string, Set<number>>();
  private readonly characterIndex = new Map<string, Set<number>>();

  constructor(index: readonly ScoreSearchIndexEntry[]) {
    this.index = index;
    this.exactSets = index.map(
      (entry) =>
        new Set([
          entry.normalizedMusicId,
          entry.normalizedTitle,
          ...entry.normalizedAliases,
        ]),
    );
    this.fuzzyTerms = index.map((entry, entryIndex) => {
      const titleWords = entry.normalizedTitle
        .split(/[\s\-_/:()[\]~～・]+/)
        .filter((w) => w.length >= 3)
        .map((normalized) => ({ normalized }));
      const terms = [
        { normalized: entry.normalizedTitle },
        ...titleWords,
        ...entry.normalizedAliases.map((normalized, aliasIndex) => ({
          normalized,
          alias: entry.aliases[aliasIndex],
        })),
      ].filter(
        (term, termIndex, allTerms) =>
          term.normalized.length > 0 &&
          allTerms.findIndex(
            (candidate) => candidate.normalized === term.normalized,
          ) === termIndex,
      );
      for (const term of terms) {
        for (const bigram of this.bigrams(term.normalized)) {
          this.addToInvertedIndex(this.bigramIndex, bigram, entryIndex);
        }
        for (const character of new Set([...term.normalized])) {
          this.addToInvertedIndex(
            this.characterIndex,
            character,
            entryIndex,
          );
        }
      }
      return terms;
    });
  }

  similarityBetween(left: string, right: string): number {
    return this.similarity(
      normalizeScoreSearch(left),
      normalizeScoreSearch(right),
    );
  }

  private exactMatches(normalizedQuery: string): ScoreSearchIndexEntry[] {
    const out: ScoreSearchIndexEntry[] = [];
    for (let i = 0; i < this.index.length; i += 1) {
      if (this.exactSets[i].has(normalizedQuery)) {
        out.push(this.index[i]);
      }
    }
    return out;
  }

  private exactTitleMatches(normalizedQuery: string): ScoreSearchIndexEntry[] {
    return this.index.filter(
      (entry) =>
        entry.normalizedTitle === normalizedQuery ||
        entry.normalizedMusicId === normalizedQuery,
    );
  }

  private matchRaw(query: string): {
    entries: ScoreSearchIndexEntry[];
    tier: string;
  } {
    const nq = normalizeScoreSearch(query);
    if (!nq) {return { entries: [], tier: "empty" };}
    const exact = this.exactMatches(nq);
    if (exact.length > 0) {return { entries: exact, tier: "exact" };}
    const sub = this.index.filter((entry) => entry.searchText.includes(nq));
    if (sub.length > 0) {return { entries: sub, tier: "substring" };}
    if (nq.length >= 2) {
      const fuzzyIds = new Set(
        this.fuzzyCandidates(nq, 6).map((c) => c.musicId),
      );
      if (fuzzyIds.size > 0) {
        return {
          entries: this.index.filter((e) => fuzzyIds.has(e.musicId)),
          tier: "fuzzy",
        };
      }
    }
    return { entries: [], tier: "none" };
  }

  /**
   * Resolves a song query with optional single-char difficulty prefix
   * (e.g. 白系 -> 系ぎて [Re:Master], 白潘 -> PANDORA PARADOXXX [Re:Master],
   * 紫系 -> 系ぎて [Master], 白padora -> PANDORA PARADOXXX [Re:Master]),
   * while protecting native titles like 白ゆき from accidental stripping.
   */
  resolveSongQueryWithDiffPrefix(rawQuery: string): ResolvedSongQuery {
    const q = String(rawQuery ?? "").trim();
    const nq = normalizeScoreSearch(q);
    if (!nq) {
      return {
        query: q,
        musicIds: new Set(),
        titles: [],
        difficulty: null,
        tier: "empty",
      };
    }

    const prefixDiff = q.length >= 2 ? DIFF_PREFIX_MAP[q[0]] : undefined;
    if (prefixDiff) {
      const rest = q.slice(1).trim();
      const nRest = normalizeScoreSearch(rest);
      const fullTitleExact = this.exactTitleMatches(nq);
      if (fullTitleExact.length === 0 && nRest) {
        const restExact = this.exactMatches(nRest);
        if (restExact.length > 0) {
          return {
            query: q,
            musicIds: new Set(restExact.map((e) => e.musicId)),
            titles: restExact.map((e) => e.title),
            difficulty: prefixDiff,
            tier: "prefix+exact",
          };
        }
        const fullDirectCount =
          this.exactMatches(nq).length +
          this.index.filter((e) => e.searchText.includes(nq)).length;
        if (fullDirectCount === 0) {
          const restMatch = this.matchRaw(rest);
          if (restMatch.entries.length > 0) {
            return {
              query: q,
              musicIds: new Set(restMatch.entries.map((e) => e.musicId)),
              titles: restMatch.entries.map((e) => e.title),
              difficulty: prefixDiff,
              tier: `prefix+${restMatch.tier}`,
            };
          }
        }
      }
    }

    const res = this.matchRaw(q);
    return {
      query: q,
      musicIds: new Set(res.entries.map((e) => e.musicId)),
      titles: res.entries.map((e) => e.title),
      difficulty: null,
      tier: res.tier,
    };
  }

  candidates(query: string, limit = 8): ScoreSearchCandidate[] {
    const direct = searchScoreCandidates(this.index, query, limit);
    const normalizedQuery = normalizeScoreSearch(query);
    if (direct.length > 0 || normalizedQuery.length < 2) {
      return direct;
    }
    return this.fuzzyCandidates(normalizedQuery, limit);
  }

  matchingMusicIds(query: string): ReadonlySet<string> {
    const normalizedQuery = normalizeScoreSearch(query);
    if (!normalizedQuery) {
      return new Set(this.index.map((entry) => entry.musicId));
    }
    const direct = this.index.filter((entry) =>
      entry.searchText.includes(normalizedQuery),
    );
    if (direct.length > 0 || normalizedQuery.length < 2) {
      return new Set(direct.map((entry) => entry.musicId));
    }
    return new Set(
      this.fuzzyCandidates(normalizedQuery, 8).map(
        (candidate) => candidate.musicId,
      ),
    );
  }

  private fuzzyCandidates(
    normalizedQuery: string,
    limit: number,
  ): ScoreSearchCandidate[] {
    const ranked: RankedFuzzyCandidate[] = [];
    for (const entryIndex of this.fuzzyCandidateIndexes(normalizedQuery)) {
      const entry = this.index[entryIndex];
      let bestSimilarity = 0;
      let matchedAlias: string | undefined;
      for (const term of this.fuzzyTerms[entryIndex]) {
        const similarity = this.similarity(normalizedQuery, term.normalized);
        if (similarity > bestSimilarity) {
          bestSimilarity = similarity;
          matchedAlias = term.alias;
        }
      }
      if (bestSimilarity < 0.62) {
        continue;
      }
      ranked.push({
        candidate: {
          musicId: entry.musicId,
          title: entry.title,
          type: entry.type,
          ...(matchedAlias ? { matchedAlias } : {}),
        },
        similarity: bestSimilarity,
        order: entryIndex,
      });
    }
    return ranked
      .sort(
        (left, right) =>
          right.similarity - left.similarity || left.order - right.order,
      )
      .slice(0, limit)
      .map((item) => item.candidate);
  }

  private fuzzyCandidateIndexes(query: string): number[] {
    const weights = new Map<number, number>();
    for (const bigram of this.bigrams(query)) {
      for (const entryIndex of this.bigramIndex.get(bigram) ?? []) {
        weights.set(entryIndex, (weights.get(entryIndex) ?? 0) + 3);
      }
    }
    for (const character of new Set([...query])) {
      for (const entryIndex of this.characterIndex.get(character) ?? []) {
        weights.set(entryIndex, (weights.get(entryIndex) ?? 0) + 1);
      }
    }
    return [...weights.entries()]
      .sort((left, right) => right[1] - left[1] || left[0] - right[0])
      .slice(0, 300)
      .map(([entryIndex]) => entryIndex);
  }

  private similarity(leftValue: string, rightValue: string): number {
    const left = [...leftValue];
    const right = [...rightValue];
    const longest = Math.max(left.length, right.length);
    if (longest === 0) {
      return 1;
    }
    if (Math.min(left.length, right.length) / longest < 0.55) {
      return 0;
    }
    let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
    for (let leftIndex = 0; leftIndex < left.length; leftIndex += 1) {
      const current = [leftIndex + 1];
      for (let rightIndex = 0; rightIndex < right.length; rightIndex += 1) {
        current[rightIndex + 1] = Math.min(
          current[rightIndex] + 1,
          previous[rightIndex + 1] + 1,
          previous[rightIndex] +
            (left[leftIndex] === right[rightIndex] ? 0 : 1),
        );
      }
      previous = current;
    }
    return 1 - previous[right.length] / longest;
  }

  private bigrams(value: string): Set<string> {
    const characters = [...value];
    const result = new Set<string>();
    for (let index = 0; index + 1 < characters.length; index += 1) {
      result.add(`${characters[index]}${characters[index + 1]}`);
    }
    return result;
  }

  private addToInvertedIndex(
    index: Map<string, Set<number>>,
    token: string,
    entryIndex: number,
  ): void {
    const values = index.get(token) ?? new Set<number>();
    values.add(entryIndex);
    index.set(token, values);
  }
}

export function buildScoreSearchIndex(
  sources: readonly ScoreSearchSource[],
): ScoreSearchIndexEntry[] {
  const extraAliasesByMusicId = new Map<string, string[]>();
  for (const col of SONG_COLLECTIONS) {
    if (col.musicIds.length === 1) {
      const mid = col.musicIds[0];
      const list = extraAliasesByMusicId.get(mid) ?? [];
      list.push(...col.aliases);
      extraAliasesByMusicId.set(mid, list);
    }
  }

  return sources.map((source) => {
    const mergedAliases = extraAliasesByMusicId.has(source.musicId)
      ? [...new Set([...source.aliases, ...(extraAliasesByMusicId.get(source.musicId) ?? [])])]
      : [...source.aliases];
    const normalizedMusicId = normalizeScoreSearch(source.musicId);
    const normalizedTitle = normalizeScoreSearch(source.title);
    const normalizedAliases = mergedAliases.map(normalizeScoreSearch);
    return {
      ...source,
      aliases: mergedAliases,
      normalizedMusicId,
      normalizedTitle,
      normalizedAliases,
      searchText: [
        normalizedMusicId,
        normalizedTitle,
        ...normalizedAliases,
      ].join("\u0000"),
    };
  });
}

export function scoreSearchIndexByMusicId(
  index: readonly ScoreSearchIndexEntry[],
): ReadonlyMap<string, ScoreSearchIndexEntry> {
  return new Map(index.map((entry) => [entry.musicId, entry]));
}

export function scoreMatchesNormalizedIndex(
  musicId: string,
  normalizedQuery: string,
  index: ReadonlyMap<string, ScoreSearchIndexEntry>,
): boolean {
  return !normalizedQuery || Boolean(index.get(musicId)?.searchText.includes(normalizedQuery));
}

export function searchScoreCandidates(
  index: readonly ScoreSearchIndexEntry[],
  query: string,
  limit = 8,
): ScoreSearchCandidate[] {
  const normalizedQuery = normalizeScoreSearch(query);
  if (!normalizedQuery) {
    return [];
  }

  return index
    .flatMap((entry, order) => {
      if (!entry.searchText.includes(normalizedQuery)) {
        return [];
      }
      const aliasIndex = entry.normalizedAliases.findIndex((alias) =>
        alias.includes(normalizedQuery),
      );
      const exact =
        entry.normalizedMusicId === normalizedQuery ||
        entry.normalizedTitle === normalizedQuery ||
        entry.normalizedAliases.includes(normalizedQuery);
      const prefix =
        entry.normalizedMusicId.startsWith(normalizedQuery) ||
        entry.normalizedTitle.startsWith(normalizedQuery) ||
        entry.normalizedAliases.some((alias) =>
          alias.startsWith(normalizedQuery),
        );
      return [
        {
          candidate: {
            musicId: entry.musicId,
            title: entry.title,
            type: entry.type,
            ...(aliasIndex >= 0
              ? { matchedAlias: entry.aliases[aliasIndex] }
              : {}),
          },
          rank: exact ? 0 : prefix ? 1 : 2,
          order,
        },
      ];
    })
    .sort((left, right) => left.rank - right.rank || left.order - right.order)
    .slice(0, limit)
    .map((item) => item.candidate);
}

export function scoreMatchesCatalogSearch(
  musicId: string,
  title: string,
  query: string,
  aliasMap: ReadonlyMap<string, readonly string[]>,
): boolean {
  const index = buildScoreSearchIndex([
    { musicId, title, aliases: aliasMap.get(musicId) ?? [] },
  ]);
  return scoreMatchesNormalizedIndex(
    musicId,
    normalizeScoreSearch(query),
    scoreSearchIndexByMusicId(index),
  );
}
