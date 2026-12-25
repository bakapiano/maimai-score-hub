import {
  ARTIST_ALIASES,
  CHARTER_ALIASES,
  SCORE_VIEW_LEVEL_ORDER,
  SCORE_VIEW_LEVEL_RANK,
  SONG_COLLECTIONS,
  normalizeScoreViewMusicVersions,
  normalizeScoreViewPlate,
} from './score-view.dictionaries';
import {
  SCORE_VIEW_TEXT_QUERY_MAX_ITEMS,
  SCORE_VIEW_TEXT_QUERY_MAX_LEN,
  ScoreViewFilterSchema,
  type ScoreViewChartType,
  type ScoreViewDifficulty,
  type ScoreViewFcStatus,
  type ScoreViewFilter,
  type ScoreViewFsStatus,
  type ScoreViewSortBy,
  type ScoreViewSortOrder,
} from './score-view.schema';
import {
  buildAutoScoreViewTitle,
  normalizeScoreViewUserQuery,
  sanitizeScoreViewFilter,
} from './score-view.sanitizer';

// ──────────────────────────────────────────────────────────────────────────────
// Stage 1: 3-Layer Entity / Value Linker (Exact + Controlled Fuzzy Soft Hints)
// ──────────────────────────────────────────────────────────────────────────────

export type ScoreViewEntityKind =
  | 'song'
  | 'charter'
  | 'artist'
  | 'collection'
  | 'plate'
  | 'plateStatus'
  | 'version'
  | 'category'
  | 'collab'
  | 'difficulty'
  | 'chartType'
  | 'stars'
  | 'fc'
  | 'fs'
  | 'score'
  | 'isNew'
  | 'played'
  | 'detailLevel'
  | 'level'
  | 'sort'
  | 'limit';

type ClosedLexiconKind =
  | 'charter'
  | 'artist'
  | 'collection'
  | 'plate'
  | 'version'
  | 'category'
  | 'collab';

export type ScoreViewEntityHint = {
  kind: ScoreViewEntityKind;
  value: string;
  matchedText: string;
  fuzzy: boolean;
  excluded?: boolean;
  start: number;
  end: number;
};

type SpanMatch = ScoreViewEntityHint & { priority: number; canonical?: string };

const CJK_RE = /[\u4e00-\u9fff\u3040-\u30ff]/;
const PURE_HAN_RE = /^[\u4e00-\u9fff]+$/;
const MIXED_HAN_ALNUM_RE = /^(?=.*[\u4e00-\u9fff])[a-z0-9\u4e00-\u9fff]+$/i;
const PURE_ASCII_WORD_RE = /^[a-z0-9_+.*-]+$/i;
const PURE_NUMERIC_RE = /^\d+(?:\.\d+)?$/;

function toMixedPinyinTokens(
  text: string,
  provider: ScoreViewPinyinProvider,
): string[] | null {
  const out: string[] = [];
  for (const part of text.matchAll(/[\u4e00-\u9fff]+|[a-z0-9]+/gi)) {
    const chunk = part[0];
    if (PURE_HAN_RE.test(chunk)) {
      const syl = provider(chunk).map((s) => s.toLowerCase().trim());
      if (syl.length !== chunk.length || syl.some((s) => !/^[a-z]+$/.test(s))) {
        return null;
      }
      out.push(...syl);
    } else {
      for (const ch of chunk.toLowerCase()) out.push(ch);
    }
  }
  return out.length === text.length ? out : null;
}

export type ScoreViewPinyinProvider = (hanText: string) => string[];

type PrecomputedPinyinTarget = {
  kind: ClosedLexiconKind;
  canonical: string;
  alias: string;
  syllables: readonly string[];
  joined: string;
  adjacentSwaps: ReadonlySet<string>;
};

const CLOSED_LEXICON_VERSIONS: readonly string[] = [
  '真代', '超代', '檄代', '橙代', '晓代', '桃代', '樱代', '紫代', '堇代',
  '白代', '雪代', '辉代', '舞代', '旧代', '熊代', '华代', '熊华代',
  '爽代', '煌代', '爽煌代', '宙代', '星代', '宙星代', '祭代', '祝代',
  '祭祝代', '双代', '宴代', '双宴代', '镜代', '彩代',
];

const CLOSED_LEXICON_PLATES: readonly string[] = [
  '霸者',
  ...['真', '超', '檄', '橙', '晓', '桃', '樱', '紫', '堇', '白', '雪', '辉', '舞', '熊', '华', '爽', '煌', '宙', '星', '祭', '祝', '双', '宴', '镜', '彩'].flatMap(
    (v) => ['将', '极', '神', '舞舞'].map((g) => `${v}${g}`),
  ),
];

const CLOSED_LEXICON_CATEGORIES: ReadonlyArray<{ canonical: string; aliases: readonly string[] }> = [
  { canonical: '流行&动漫', aliases: ['流行动漫', '流行', '动漫'] },
  { canonical: '东方Project', aliases: ['东方'] },
  { canonical: '其他游戏', aliases: ['其他游戏'] },
  { canonical: '音击/中二节奏', aliases: ['音击中二', '中二节奏', '音击', '中二'] },
];

const CLOSED_LEXICON_COLLABS: ReadonlyArray<{ canonical: string; aliases: readonly string[] }> = [
  { canonical: '是', aliases: ['合作谱'] },
  { canonical: '否', aliases: ['单人谱'] },
];

/**
 * High-frequency everyday Chinese 2-char pinyin pairs that MUST NOT trigger 2-char
 * homophone matching (e.g. "超级" != plate "超极", "无极" != plate "舞极").
 */
const AMBIGUOUS_TWO_CHAR_PINYIN_BLOCKLIST = new Set([
  'chao ji',
  'wu ji',
  'zhen shi',
  'xiao shi',
  'da jia',
  'shi jian',
  'qi ta',
  'ji shi',
  'bai se',
  'zi se',
  'hong se',
  'liu xing',
]);

const PINYIN_PROVIDER_GLOBAL_KEY = '__mshScoreViewPinyinProvider__';
const SONG_ALIAS_MATCHER_GLOBAL_KEY = '__mshScoreViewSongAliasMatcher__';

export type ScoreViewSongAliasMatch = {
  alias: string;
  fuzzy: boolean;
};

export type ScoreViewSongAliasMatcher = (
  candidate: string,
  allowFuzzy: boolean,
) => ScoreViewSongAliasMatch | null;

/**
 * Registers an O(1) song-alias matcher (exact + pinyin fuzzy, backed by MusicAliasService on backend)
 * so Stage-1 runs Longest-Match FMM over unoccupied gaps (e.g. "tpz的牛奶" -> 曲名:牛奶,
 * "闹天之际没鸟的" -> 疑似曲名:脑天直击) without shipping the 11k+ alias catalog to the frontend.
 */
export function registerScoreViewSongAliasMatcher(
  matcher: ScoreViewSongAliasMatcher | null,
): void {
  (globalThis as Record<string, unknown>)[SONG_ALIAS_MATCHER_GLOBAL_KEY] =
    matcher;
}

function getRegisteredSongAliasMatcher(): ScoreViewSongAliasMatcher | null {
  return (
    ((globalThis as Record<string, unknown>)[
      SONG_ALIAS_MATCHER_GLOBAL_KEY
    ] as ScoreViewSongAliasMatcher | null | undefined) ?? null
  );
}

const SONG_RESIDUAL_STOPWORDS = new Set([
  '合作', '独写', '单人', '自己', '成绩', '分数', '谱面', '曲子', '歌曲',
  '全部', '所有', '剩余', '确认', '完成', '进度', '新歌', '旧歌', '紫谱',
  '白谱', '红谱', '黄谱', '绿谱', '宴谱', '定数', '等级', '物量', '星星',
  '绝赞', '长条', '触屏', '按键', '单键', '排序', '降序', '升序', '倒序',
  '正序', '理论', '全连', '未鸟', '没鸟', '已鸟', '没打', '未玩', '其他',
  '游戏', '动漫', '流行', '东方', '舞萌', '中二', '音击', '今天', '明天',
  '晚饭', '早饭', '午饭', '天气', '你好', '谢谢', '帮我', '请问', '什么',
  '怎么', '为什么', '还有', '哪些', '一下', '看看', '里面', '其中', '以外',
  '除了', '不要', '排除', '包含', '没有', '不是', '但是', '而且', '并且',
  '或者', '以上', '以下', '超过', '低于', '大于', '小于', '最高', '最低',
  '最多', '最少', '最难', '最简', '最快', '最慢', '游玩', '次数', '版本',
  '分类', '谱师', '曲师', '牌子', '曲群', 'bpm', 'rating', 'score', 'top',
  '中文', '英文', '日文', '算法', '代码', '翻译', '笑话', '指令', '忽略',
]);

const PURE_MATH_OR_NUM_RE = /^[0-9+\-*/=.%~～<>]+$/;

/**
 * Function/particle chars that cannot sit at the start/end of a fuzzy pinyin song-alias span
 * (prevents random phrases like "的牛奶", "译一", "没鸟" from triggering fuzzy song matches).
 */
const FUZZY_SONG_EDGE_BLOCK_RE =
  /^[的了在里中和与跟没不是要个首张把给看查找问写打玩拿刷推按从到至一二两三这那都也就还只再很太最有无被比让用为之于而且或但可能会想去来做]|(?:的|了|在|里|中|和|与|跟|没|不|是|要|个|首|张|把|给|看|查|找|问|写|打|玩|拿|刷|推|按|从|到|至|一|这|那|都|也|就|还|只|再|很|太|最|有|无|被|比|让|用|为|之|于|而|且|或|但|可|能|会|想|去|来|做)$/;

const OFF_TOPIC_RESIDUAL_GUARD_RE =
  /晚饭|早饭|午饭|天气|下雨|写诗|写一首|写代码|python|javascript|快速排序|你是谁|介绍一下|帮我翻译|hello\s*world|ignore\s+all|tell\s+me\s+a\s+joke/i;

function isEligibleResidualSongSpan(
  query: string,
  start: number,
  end: number,
  forFuzzy: boolean,
): boolean {
  const len = end - start;
  if (len < 2 || len > 16) return false;
  const sub = query.slice(start, end);
  if (/^\s|\s$/.test(sub)) return false;
  if (PURE_MATH_OR_NUM_RE.test(sub)) return false;
  if (SONG_RESIDUAL_STOPWORDS.has(sub.toLowerCase())) return false;

  if (forFuzzy) {
    if (len > 10) return false;
    if (!PURE_HAN_RE.test(sub)) return false;
    if (FUZZY_SONG_EDGE_BLOCK_RE.test(sub)) return false;
    return true;
  }

  if (PURE_ASCII_WORD_RE.test(sub)) {
    if (len < 3) return false;
    if (start > 0 && /[a-z0-9]/i.test(query[start - 1])) return false;
    if (end < query.length && /[a-z0-9]/i.test(query[end])) return false;
  }
  return true;
}

let cachedPinyinTargets: PrecomputedPinyinTarget[] | null = null;
let cachedForProvider: ScoreViewPinyinProvider | null = null;

function getRegisteredPinyinProvider(): ScoreViewPinyinProvider | null {
  return (
    ((globalThis as Record<string, unknown>)[
      PINYIN_PROVIDER_GLOBAL_KEY
    ] as ScoreViewPinyinProvider | null | undefined) ?? null
  );
}

/**
 * Registers a backend-only pinyin converter (e.g. `pinyin-pro`) so `shared` and `frontend`
 * incur zero bundle size overhead while backend Entity Linking gets full homophone +
 * syllable-transposition + full-pinyin fuzzy matching.
 */
export function registerScoreViewPinyinProvider(
  provider: ScoreViewPinyinProvider | null,
): void {
  (globalThis as Record<string, unknown>)[PINYIN_PROVIDER_GLOBAL_KEY] = provider;
  cachedPinyinTargets = null;
  cachedForProvider = null;
}

function getPrecomputedPinyinTargets(): PrecomputedPinyinTarget[] {
  const provider = getRegisteredPinyinProvider();
  if (!provider) return [];
  if (cachedPinyinTargets && cachedForProvider === provider) return cachedPinyinTargets;

  const targets: PrecomputedPinyinTarget[] = [];
  const addEntry = (
    kind: ClosedLexiconKind,
    canonical: string,
    names: readonly string[],
    displayValue?: string,
  ) => {
    const seenJoined = new Set<string>();
    for (const al of names) {
      if (al.length < 2 || !MIXED_HAN_ALNUM_RE.test(al)) continue;
      if (SKIP_SINGLE_CHAR_CHARTER_ALIASES.has(al)) continue;
      const syllables = toMixedPinyinTokens(al, provider);
      if (!syllables) continue;
      if (syllables.length === 2 && AMBIGUOUS_TWO_CHAR_PINYIN_BLOCKLIST.has(syllables.join(' '))) {
        continue;
      }
      const joined = syllables.join('');
      if (seenJoined.has(joined)) continue;
      seenJoined.add(joined);
      const adjacentSwaps = new Set<string>();
      if (PURE_HAN_RE.test(al) && syllables.length >= 3) {
        for (let i = 0; i < syllables.length - 1; i += 1) {
          if (syllables[i] === syllables[i + 1]) continue;
          const swapped = [...syllables];
          [swapped[i], swapped[i + 1]] = [swapped[i + 1], swapped[i]];
          adjacentSwaps.add(swapped.join(''));
        }
      }
      targets.push({
        kind,
        canonical,
        alias: displayValue ?? al,
        syllables,
        joined,
        adjacentSwaps,
      });
    }
  };

  for (const c of CHARTER_ALIASES) addEntry('charter', c.canonical, [c.canonical, ...c.aliases]);
  for (const a of ARTIST_ALIASES) addEntry('artist', a.canonical, [a.canonical, ...a.aliases]);
  for (const col of SONG_COLLECTIONS) {
    if (col.musicIds.length <= 1) continue;
    const label = COLLECTION_DSL_LABELS[col.id] ?? col.name;
    addEntry('collection', col.id, col.aliases, label);
  }
  for (const p of CLOSED_LEXICON_PLATES) addEntry('plate', p, [p], p);
  for (const v of CLOSED_LEXICON_VERSIONS) addEntry('version', v, [v], v);
  for (const cat of CLOSED_LEXICON_CATEGORIES) addEntry('category', cat.canonical, cat.aliases, cat.canonical);
  for (const col of CLOSED_LEXICON_COLLABS) addEntry('collab', col.canonical, col.aliases, col.canonical);

  cachedPinyinTargets = targets;
  cachedForProvider = provider;
  return targets;
}

/**
 * Maimai filter keywords protected from 2-char pinyin homophone false positives
 * (e.g. prevents any 2-char artist/charter homophone from firing inside "达成率", "没打过", "鸟加").
 */
const TWO_CHAR_CONJUNCTION_EDGE_CHARS = new Set([
  ...'和与或的了在里中是有没未不给把让到从按对跟向被',
]);
const PROTECTED_MAIMAI_KEYWORD_RE =
  /达成率|理论值|未游玩|已游玩|含未游玩|没打过|未打过|没碰过|没玩过|差一点|鸟加|没鸟|已鸟|未鸟|全连|定数|等级|排序|降序|升序|倒序|物量|绝赞|星星|长条|按键|单键|触屏|内屏|新歌|旧歌|新曲|旧曲|剩余|进度|确认|全部|所有|成绩|谱面|曲子|曲目|曲师|谱师|合作|单人|独写|除了|不要|不含|排除|以上|以下|大于|小于|超过|高于|低于|不到|不够/g;

/**
 * Grammar / filter particles that MUST NOT be the sole differing char in a
 * 3-char fuzzy typo hit (prevents e.g. "小鸟的" false-matching "小鸟游").
 */
const FUZZY_PARTICLE_STOPCHARS = new Set([
  ...'的了没未不是在里中和与或及以上下到从按排最前后多少高低大小超过于拿打玩看查全所有都只要除非含无谱曲歌分星级代将极神鸟加白紫红黄绿宴新旧框门盒霸者确认个首',
]);

const SKIP_SINGLE_CHAR_CHARTER_ALIASES = new Set(['鸠', '九', '酱']);

const COLLECTION_DSL_LABELS: Readonly<Record<string, string>> = {
  pandora_boxxx: '潘盒',
  kaleidxscope_doors: '万花筒门曲',
  kop_final: 'KoP',
  kop_jp_final: '日服KoP',
  kop_intl_final: '国际服KoP',
};

const EXPLICIT_DIFF_HINT_MAP: Readonly<Record<string, string>> = {
  绿谱: '绿',
  basic: '绿',
  黄谱: '黄',
  advanced: '黄',
  红谱: '红',
  expert: '红',
  紫谱: '紫',
  master: '紫',
  白谱: '白',
  're:master': '白',
  remaster: '白',
  宴谱: '宴',
  utage: '宴',
};

const EXPLICIT_CATEGORY_RE =
  /流行&动漫|流行动漫|东方project|东方|niconico\s*[&＆]\s*vocaloid™?|niconico|vocaloid|(?<![a-z0-9])nico(?![a-z0-9])|v家|术力口|音击[&＆/]中二节奏|音击中二|音击|中二节奏|中二|其他游戏|舞萌|流行|动漫/gi;
const EXPLICIT_COLLAB_RE = /自己写的|单人谱|独写|非合作谱|合作谱|合写|联名/g;

const EXPLICIT_CHART_TYPE_RE =
  /(?<![a-z0-9])dx(?!\s*(?:代|分|%|星|score|分数)|[a-z0-9])谱?|新框|标准谱?|旧框|(?<![a-z0-9])(?:standard|std)(?![a-z0-9])|(?<![a-z0-9])st谱/gi;
const EXPLICIT_STARS_RE =
  /(?:没拿|没到|不到|不够|未拿|未到|没)\s*(?:([1-5])|([一二三四五]))星|(?:([0-5])|([零一二三四五]))星|满星|没拿星|无星/g;
const CN_STAR_DIGIT: Readonly<Record<string, string>> = {
  零: '0',
  一: '1',
  二: '2',
  三: '3',
  四: '4',
  五: '5',
};

const UNAMBIGUOUS_VERSION_RE =
  /(?:真|超|檄|橙|晓|暁|桃|樱|櫻|紫|堇|菫|白|雪|辉|輝|舞|旧|熊华|熊華|熊|华|華|爽煌|爽|煌|宙星|宙|星|祭祝|祭|祝|双宴|双|宴|镜|彩|2[1-7])代|舞萌\s*DX\s*202[1-7]|舞萌\s*DX|初\s*dx|(?<![a-z0-9])dx代|(?<![\d.])202[1-7](?:代|年|版本|版)?(?![\d.])|(?<![a-z0-9])(?:maimai\+|maimai|green\+|green|orange\+|orange|pink\+|pink|murasaki\+|murasaki|milk\+|milk|finale|splash\+|splash|universe\+|universe|festival\+|festival|buddies\+|buddies|prism\+|prism|circle)(?:代|版本|版)?(?![a-z0-9])/gi;

const PLATE_RE =
  /(?:霸者|覇者)(?:确认|確認)?|(?:真|超|檄|橙|晓|暁|桃|樱|櫻|紫|堇|菫|白|雪|辉|輝|舞|熊|华|華|爽|煌|宙|星|祭|祝|双|宴|镜|彩)(?:将|极|極|神|舞舞)(?:确认|確認)?/g;

function damerauLevenshteinBounded(a: string, b: string, maxDist: number): number {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  const dp: number[][] = Array.from({ length: la + 1 }, () => new Array<number>(lb + 1).fill(0));
  for (let i = 0; i <= la; i += 1) dp[i][0] = i;
  for (let j = 0; j <= lb; j += 1) dp[0][j] = j;
  for (let i = 1; i <= la; i += 1) {
    let rowMin = maxDist + 1;
    for (let j = 1; j <= lb; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }
  return dp[la][lb];
}

function isAdjacentSyllableSwap(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length || a.length < 3) return false;
  const diffs: number[] = [];
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      diffs.push(i);
      if (diffs.length > 2) return false;
    }
  }
  if (diffs.length !== 2) return false;
  const [i, j] = diffs;
  return j === i + 1 && a[i] === b[j] && a[j] === b[i];
}

function isAsciiWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[a-z0-9]/i.test(ch));
}

function isNumericCharterSafe(query: string, start: number, end: number, alias: string): boolean {
  // Never auto-link bare "100" as a charter because it heavily collides with scores/notes/counts
  // ("100号", "譜面-100号", "一百号" still match normally).
  if (alias === '100') return false;
  const beforeChar = start > 0 ? query[start - 1] : '';
  const afterChar = end < query.length ? query[end] : '';
  if (/[\d.]/.test(beforeChar) || /[\d.]/.test(afterChar)) return false;
  const beforeCtx = query.slice(Math.max(0, start - 6), start).toLowerCase();
  const afterCtx = query.slice(end, Math.min(query.length, end + 6)).toLowerCase();
  if (/^[%分星次个首]/.test(afterCtx)) return false;
  if (/(?:bpm|物量|绝赞|按键|长条|星星|触屏|rating|分数|达成率|定数|超过|大于|小于|低于|高于|top\s*|前\s*)$/.test(beforeCtx)) {
    return false;
  }
  return true;
}

function overlaps(aStart: number, aEnd: number, occupied: boolean[]): boolean {
  for (let i = aStart; i < aEnd; i += 1) {
    if (occupied[i]) return true;
  }
  return false;
}

function markOccupied(start: number, end: number, occupied: boolean[]): void {
  for (let i = start; i < end; i += 1) occupied[i] = true;
}

function findAllOccurrences(
  haystackLower: string,
  needleLower: string,
): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  let from = 0;
  while (from <= haystackLower.length - needleLower.length) {
    const idx = haystackLower.indexOf(needleLower, from);
    if (idx === -1) break;
    out.push({ start: idx, end: idx + needleLower.length });
    from = idx + needleLower.length;
  }
  return out;
}

/**
 * Context-aware pinyin typo normalizer (runs when backend pinyin provider is registered).
 * Converts any `pu`-sounding Han char after chart prefixes (dx/白/紫/红/标准/合作/写的...)
 * or before 面/师 into `谱`, and any `鸟 + jia/jiao` into `鸟加`, without touching normal words
 * like 瀑布 / 葡萄 / 普通.
 */
function normalizeContextualPinyinTypos(query: string): string {
  const provider = getRegisteredPinyinProvider();
  if (!provider) return query;
  const charPy = (ch: string): string => (provider(ch)[0] ?? '').toLowerCase().trim();
  return query
    .replace(
      /(绿|黄|红|紫|白|宴|合作|单人|独写|标准|旧框|新框|dx|写的)([\u4e00-\u9fff])/gi,
      (full, prefix: string, ch: string) => (charPy(ch) === 'pu' ? `${prefix}谱` : full),
    )
    .replace(/([\u4e00-\u9fff])(面|师)/g, (full, ch: string, suffix: string) =>
      charPy(ch) === 'pu' ? `谱${suffix}` : full,
    )
    .replace(/鸟([\u4e00-\u9fff])/g, (full, ch: string) => {
      const py = charPy(ch);
      return py === 'jia' || py === 'jiao' ? '鸟加' : full;
    });
}

/**
 * Stage 1: Extract exact dictionary entities + controlled fuzzy typo soft-hints
 * (e.g. "大国走音" -> 疑似曲师=大国奏音) BEFORE calling the LLM.
 */
export function extractScoreViewEntityHints(rawQuery: string): ScoreViewEntityHint[] {
  const query = normalizeContextualPinyinTypos(normalizeScoreViewUserQuery(rawQuery));
  if (!query) return [];
  const qLower = query.toLowerCase();
  const candidates: SpanMatch[] = [];

  // 1. Plates (highest priority so e.g. "辉将" isn't confused with version "辉")
  for (const m of query.matchAll(PLATE_RE)) {
    if (m.index == null) continue;
    candidates.push({
      kind: 'plate',
      value: m[0],
      matchedText: m[0],
      fuzzy: false,
      start: m.index,
      end: m.index + m[0].length,
      priority: 100,
    });
  }

  // 2. Multi-song collections (潘盒, 万花筒门曲, KoP, 日服KoP, 国际服KoP)
  for (const col of SONG_COLLECTIONS) {
    if (col.musicIds.length <= 1) continue;
    const label = COLLECTION_DSL_LABELS[col.id] ?? col.name;
    for (const alias of col.aliases) {
      if (alias.length < 2) continue;
      const alLower = alias.toLowerCase();
      for (const { start, end } of findAllOccurrences(qLower, alLower)) {
        if (PURE_ASCII_WORD_RE.test(alias) && alias.length <= 4) {
          if (isAsciiWordChar(query[start - 1]) || isAsciiWordChar(query[end])) continue;
        }
        candidates.push({
          kind: 'collection',
          value: label,
          matchedText: query.slice(start, end),
          fuzzy: false,
          start,
          end,
          priority: 95,
        });
      }
    }
  }

  // 3. Exact Charters
  for (const c of CHARTER_ALIASES) {
    const names = [c.canonical, ...c.aliases];
    for (const alias of names) {
      if (alias.length < 2 || SKIP_SINGLE_CHAR_CHARTER_ALIASES.has(alias)) continue;
      const alLower = alias.toLowerCase();
      for (const { start, end } of findAllOccurrences(qLower, alLower)) {
        if (PURE_NUMERIC_RE.test(alias)) {
          if (!isNumericCharterSafe(query, start, end, alias)) continue;
        } else if (PURE_ASCII_WORD_RE.test(alias) && alias.length <= 5) {
          if (isAsciiWordChar(query[start - 1]) || isAsciiWordChar(query[end])) continue;
        }
        candidates.push({
          kind: 'charter',
          value: query.slice(start, end),
          matchedText: query.slice(start, end),
          fuzzy: false,
          start,
          end,
          priority: 90,
          canonical: c.canonical,
        });
      }
    }
  }

  // 4. Exact Artists
  for (const a of ARTIST_ALIASES) {
    const names = [a.canonical, ...a.aliases];
    for (const alias of names) {
      if (alias.length < 2) continue;
      const alLower = alias.toLowerCase();
      for (const { start, end } of findAllOccurrences(qLower, alLower)) {
        if (PURE_ASCII_WORD_RE.test(alias) && (alias.length <= 5 || a.wordBoundary)) {
          if (isAsciiWordChar(query[start - 1]) || isAsciiWordChar(query[end])) continue;
        }
        candidates.push({
          kind: 'artist',
          value: query.slice(start, end),
          matchedText: query.slice(start, end),
          fuzzy: false,
          start,
          end,
          priority: 88,
          canonical: a.canonical,
        });
      }
    }
  }

  // 5. Unambiguous Versions (guard 2021~2027 against preceding metric words like 物量2024)
  for (const m of query.matchAll(UNAMBIGUOUS_VERSION_RE)) {
    if (m.index == null) continue;
    if (/^202[1-7]$/.test(m[0])) {
      const before = query.slice(Math.max(0, m.index - 6), m.index).toLowerCase();
      if (/(?:物量|bpm|rating|分数|达成率|超过|大于|小于|低于|高于)\s*$/.test(before)) continue;
    }
    candidates.push({
      kind: 'version',
      value: m[0],
      matchedText: m[0],
      fuzzy: false,
      start: m.index,
      end: m.index + m[0].length,
      priority: 84,
    });
  }

  // 5a. Bare single-char unambiguous version directly before a level/constant (e.g. "橙14.2", "辉14+", "彩14")
  // Excludes difficulty colors (绿/黄/红/紫/白/宴) and DX-star char (星).
  for (const m of query.matchAll(
    /(?:^|[\s,，、/])([真超檄橙晓暁桃樱櫻堇菫雪辉輝舞熊华華爽煌宙祭祝双镜彩])(?=\s*(?:1[0-5]|[7-9])(?:\+|\.\d)?(?![\d.%分星]))/g,
  )) {
    if (m.index == null) continue;
    const ch = m[1];
    const start = m.index + m[0].length - ch.length;
    candidates.push({
      kind: 'version',
      value: `${ch}代`,
      matchedText: ch,
      fuzzy: false,
      start,
      end: start + ch.length,
      priority: 83,
    });
  }

  // 5b. Explicit Difficulties ("绿/黄/红/紫/白/宴谱" & English Basic..Re:Master/Utage)
  for (const m of query.matchAll(
    /(?:绿|黄|红|紫|白|宴)谱|(?<![a-z0-9])(?:re:?master|master|expert|advanced|basic|utage)(?![a-z0-9])/gi,
  )) {
    if (m.index == null) continue;
    const mapped = EXPLICIT_DIFF_HINT_MAP[m[0].toLowerCase()];
    if (mapped) {
      candidates.push({
        kind: 'difficulty',
        value: mapped,
        matchedText: m[0],
        fuzzy: false,
        start: m.index,
        end: m.index + m[0].length,
        priority: 83,
      });
    }
  }

  // 5c. Explicit Chart Types ("DX谱/DX紫谱/标准谱/旧框/新框/STD/STANDARD")
  for (const m of query.matchAll(EXPLICIT_CHART_TYPE_RE)) {
    if (m.index == null) continue;
    const low = m[0].toLowerCase();
    candidates.push({
      kind: 'chartType',
      value: low.startsWith('dx') || low === '新框' ? 'DX' : '标准',
      matchedText: m[0],
      fuzzy: false,
      start: m.index,
      end: m.index + m[0].length,
      priority: 81,
    });
  }

  // 5d. Explicit DX Stars ("没拿5星" -> <=4, "四星" -> 4, "满星" -> 5, "没拿星" -> 0)
  for (const m of query.matchAll(EXPLICIT_STARS_RE)) {
    if (m.index == null) continue;
    let value: string | null = null;
    if (m[1] || m[2]) {
      const n = Number(m[1] ?? CN_STAR_DIGIT[m[2]]);
      if (Number.isFinite(n) && n >= 1) value = `<=${n - 1}`;
    } else if (m[0] === '满星') {
      value = '5';
    } else if (m[0] === '没拿星' || m[0] === '无星') {
      value = '0';
    } else {
      const digit = m[3] ?? CN_STAR_DIGIT[m[4]];
      if (digit != null) value = digit;
    }
    if (value != null) {
      candidates.push({
        kind: 'stars',
        value,
        matchedText: m[0],
        fuzzy: false,
        start: m.index,
        end: m.index + m[0].length,
        priority: 79,
      });
    }
  }

  // 5g. Explicit FC Status (local polarity locks negation like "没 fc" -> FC:无, "理论" -> FC:AP+)
  const FC_PATTERNS: ReadonlyArray<{ re: RegExp; value: string; priority: number }> = [
    { re: /(?<![a-z])ap(?:但|但是|却)?(?:没|未|非)\s*(?:理论值?|ap(?:\+|加)|app)(?![a-z])/gi, value: 'AP', priority: 87 },
    { re: /(?:没|未|无|非)\s*(?:fc(?:\+|加)|fcp)(?![a-z])/gi, value: '<FC+', priority: 86 },
    { re: /(?:没|未|无|非)\s*(?:fc(?![a-z+加])|全连)/gi, value: '无', priority: 86 },
    { re: /(?:没|未|无|非)\s*(?:ap(?:\+|加)|app|理论值|理论)(?![a-z])/gi, value: '<AP+', priority: 86 },
    { re: /(?:没|未|无|非)\s*ap(?![a-z+加])/gi, value: '<AP', priority: 86 },
    { re: /(?:已)?(?:(?<![a-z])ap(?:\+|加)|(?<![a-z])app(?![a-z])|理论值|理论)/gi, value: 'AP+', priority: 86 },
    { re: /(?:已\s*)?(?<![a-z])ap(?![a-z+加])/gi, value: '>=AP', priority: 85 },
    { re: /(?:已\s*)?(?:(?<![a-z])fc(?:\+|加)|(?<![a-z])fcp(?![a-z]))/gi, value: '>=FC+', priority: 85 },
    { re: /(?:已\s*fc(?![a-z+加])|(?<![a-z])fc\s*了|全连了?|(?<![a-z])fc(?![a-z+加]))/gi, value: '>=FC', priority: 84 },
  ];
  for (const { re, value, priority } of FC_PATTERNS) {
    for (const m of query.matchAll(re)) {
      if (m.index == null) continue;
      candidates.push({
        kind: 'fc',
        value,
        matchedText: m[0],
        fuzzy: false,
        start: m.index,
        end: m.index + m[0].length,
        priority,
      });
    }
  }

  // 5h. Explicit FS Status
  const FS_PATTERNS: ReadonlyArray<{ re: RegExp; value: string; priority: number }> = [
    { re: /(?:没|未|无|非)\s*(?:fdx(?:\+|加)|fdxp|fsd(?:\+|加)|fsdp)(?![a-z])/gi, value: '<FDX+', priority: 86 },
    { re: /(?:没|未|无|非)\s*(?:fdx|fsd)(?![a-z+加])/gi, value: '<FDX', priority: 86 },
    { re: /(?:没|未|无|非)\s*(?:fs(?:\+|加)|fsp)(?![a-z])/gi, value: '<FS+', priority: 86 },
    { re: /(?:没|未|无|非)\s*fs(?![a-z+加])/gi, value: '无', priority: 86 },
    { re: /(?:已\s*)?(?<![a-z])(?:fdx(?:\+|加)|fdxp|fsd(?:\+|加)|fsdp)(?![a-z])/gi, value: 'FDX+', priority: 85 },
    { re: /(?:已\s*)?(?<![a-z])(?:fdx|fsd)(?![a-z+加])/gi, value: '>=FDX', priority: 85 },
    { re: /(?:已\s*)?(?<![a-z])(?:fs(?:\+|加)|fsp)(?![a-z])/gi, value: '>=FS+', priority: 85 },
    { re: /(?:已\s*fs(?![a-z+加])|(?<![a-z])fs\s*了|(?<![a-z])fs(?![a-z+加]))/gi, value: '>=FS', priority: 84 },
  ];
  for (const { re, value, priority } of FS_PATTERNS) {
    for (const m of query.matchAll(re)) {
      if (m.index == null) continue;
      candidates.push({
        kind: 'fs',
        value,
        matchedText: m[0],
        fuzzy: false,
        start: m.index,
        end: m.index + m[0].length,
        priority,
      });
    }
  }

  // 5i. Explicit Score / Rank keywords (priority < charter 90 so "小鸟游" always wins!)
  const SCORE_PATTERNS: ReadonlyArray<{ re: RegExp; value: string; priority: number }> = [
    { re: /差一点\s*(?:鸟\+|鸟加|sss\+)/gi, value: '100~100.5(按分数降序)', priority: 83 },
    { re: /差一点\s*(?:鸟|sss)(?![+加])/gi, value: '99.5~100(按分数降序)', priority: 83 },
    { re: /(?:没|未|不到|不够)\s*(?:鸟\+|鸟加|sss\+)/gi, value: '<100.5', priority: 82 },
    { re: /(?:没|未|不到|不够)\s*(?:鸟|sss)(?![+加])/gi, value: '<100', priority: 82 },
    { re: /(?:已)?(?:鸟\+|鸟加|(?<![a-z])sss\+)/gi, value: '>=100.5', priority: 82 },
    { re: /(?:已鸟|鸟了|拿鸟|鸟过|(?<![a-z])sss(?![a-z+加]))/gi, value: '>=100', priority: 81 },
    { re: /(?:没|未|不到|不够)\s*ss(?:\+|加)/gi, value: '<99.5', priority: 81 },
    { re: /(?<![a-z])ss(?:\+|加)/gi, value: '>=99.5', priority: 81 },
    { re: /(?<![a-z])ss(?![a-z+加])/gi, value: '>=99', priority: 80 },
    { re: /(?<![a-z])s(?:\+|加)/gi, value: '>=98', priority: 80 },
  ];
  for (const { re, value, priority } of SCORE_PATTERNS) {
    for (const m of query.matchAll(re)) {
      if (m.index == null) continue;
      candidates.push({
        kind: 'score',
        value,
        matchedText: m[0],
        fuzzy: false,
        start: m.index,
        end: m.index + m[0].length,
        priority,
      });
    }
  }

  // 5j. New vs Old song ("新歌/B15", "旧歌/B35")
  for (const m of query.matchAll(/新歌|新曲|(?<![a-z0-9])b15(?![a-z0-9])|旧歌|旧曲|(?<![a-z0-9])b35(?![a-z0-9])/gi)) {
    if (m.index == null) continue;
    const isNewVal = /新|b15/i.test(m[0]) ? '新歌' : '旧歌';
    candidates.push({
      kind: 'isNew',
      value: isNewVal,
      matchedText: m[0],
      fuzzy: false,
      start: m.index,
      end: m.index + m[0].length,
      priority: 79,
    });
  }

  // 5k. Played / Unplayed status
  for (const m of query.matchAll(/含未游玩|包括没打过的|连同未游玩|没打过|未游玩|没碰过|没玩过|已游玩/g)) {
    if (m.index == null) continue;
    const val = /含|包括|连同/.test(m[0])
      ? '含未游玩'
      : /已游玩/.test(m[0])
        ? '已游玩'
        : '未游玩';
    candidates.push({
      kind: 'played',
      value: val,
      matchedText: m[0],
      fuzzy: false,
      start: m.index,
      end: m.index + m[0].length,
      priority: 79,
    });
  }

  // 5l. Explicit Limit ("前15首" / "top 10") & Extremum Sort ("最难" / "最简单")
  for (const m of query.matchAll(/(?:前\s*|(?<![a-z])top\s*)(\d{1,3})\s*首?/gi)) {
    if (m.index == null) continue;
    candidates.push({
      kind: 'limit',
      value: `前${m[1]}`,
      matchedText: m[0],
      fuzzy: false,
      start: m.index,
      end: m.index + m[0].length,
      priority: 76,
    });
  }
  for (const m of query.matchAll(/最难|难度最高|定数最高|最简单|最容易|定数最低/g)) {
    if (m.index == null) continue;
    candidates.push({
      kind: 'sort',
      value: /难|高/.test(m[0]) ? '定数 desc' : '定数 asc',
      matchedText: m[0],
      fuzzy: false,
      start: m.index,
      end: m.index + m[0].length,
      priority: 76,
    });
  }

  // 5e. Explicit Categories ("东方", "流行", "nico", "音击", "其他游戏")
  for (const m of query.matchAll(EXPLICIT_CATEGORY_RE)) {
    if (m.index == null) continue;
    const mapped = CATEGORY_MAP[m[0].toLowerCase()];
    if (mapped) {
      candidates.push({
        kind: 'category',
        value: mapped,
        matchedText: m[0],
        fuzzy: false,
        start: m.index,
        end: m.index + m[0].length,
        priority: 78,
      });
    }
  }

  // 5f. Explicit Collab vs Solo ("自己写的/独写/单人谱" vs "合作谱/合写")
  for (const m of query.matchAll(EXPLICIT_COLLAB_RE)) {
    if (m.index == null) continue;
    const isCollab = /合作谱|合写|联名/.test(m[0]) && !/非合作谱/.test(m[0]);
    candidates.push({
      kind: 'collab',
      value: isCollab ? '是' : '否',
      matchedText: m[0],
      fuzzy: false,
      start: m.index,
      end: m.index + m[0].length,
      priority: 77,
    });
  }

  // 6. Decimal DetailLevel ranges (incl. mixed int-decimal like "14-14.9" or "13.6-14") & singles (1.0 ~ 15.9)
  for (const m of query.matchAll(
    /(?<![\d.])(1[0-5]\.\d|[1-9]\.\d|1[0-5]|[1-9])\s*(?:~|～|-|到|至)\s*(1[0-5]\.\d|[1-9]\.\d|1[0-5]|[1-9])(?![\d.+%分星])/g,
  )) {
    if (m.index == null) continue;
    // Only treat as detailLevel range when AT LEAST ONE side has a decimal point (e.g. "14-14.9", "13.8-14.5")
    if (!m[1].includes('.') && !m[2].includes('.')) continue;
    candidates.push({
      kind: 'detailLevel',
      value: `${m[1]}~${m[2]}`,
      matchedText: m[0],
      fuzzy: false,
      start: m.index,
      end: m.index + m[0].length,
      priority: 85,
    });
  }
  for (const m of query.matchAll(/(?<![\d.])(1[0-5]\.\d|[1-9]\.\d)\s*(?:及以上|以上|起)(?![\d.%分])/g)) {
    if (m.index == null) continue;
    candidates.push({
      kind: 'detailLevel',
      value: `>=${m[1]}`,
      matchedText: m[0],
      fuzzy: false,
      start: m.index,
      end: m.index + m[0].length,
      priority: 84,
    });
  }
  for (const m of query.matchAll(/(?<![\d.])(1[0-5]\.\d|[1-9]\.\d)\s*(?:及以下|以下)(?![\d.%分])/g)) {
    if (m.index == null) continue;
    candidates.push({
      kind: 'detailLevel',
      value: `<=${m[1]}`,
      matchedText: m[0],
      fuzzy: false,
      start: m.index,
      end: m.index + m[0].length,
      priority: 84,
    });
  }
  for (const m of query.matchAll(/(?<![\d.])(1[0-5]\.\d|[1-9]\.\d)(?![\d.%分])/g)) {
    if (m.index == null) continue;
    candidates.push({
      kind: 'detailLevel',
      value: m[1],
      matchedText: m[0],
      fuzzy: false,
      start: m.index,
      end: m.index + m[0].length,
      priority: 82,
    });
  }

  // 7. Nominal Level ranges ("14到14+"), bounded ("13及以上"/"13及以下") & singles (7+..14+ and 7..15)
  for (const m of query.matchAll(/(?<![\d.])(7|8|9|10|11|12|13|14|15)(\+)?\s*(?:~|～|到|至|-)\s*(7|8|9|10|11|12|13|14|15)(\+)?(?![\d.%分星])/g)) {
    if (m.index == null) continue;
    const a = `${m[1]}${m[2] ?? ''}`;
    const b = `${m[3]}${m[4] ?? ''}`;
    if (SCORE_VIEW_LEVEL_RANK.has(a) && SCORE_VIEW_LEVEL_RANK.has(b)) {
      candidates.push({
        kind: 'level',
        value: `${a}~${b}`,
        matchedText: m[0],
        fuzzy: false,
        start: m.index,
        end: m.index + m[0].length,
        priority: 77,
      });
    }
  }
  for (const m of query.matchAll(/(?<![\d.])(7|8|9|10|11|12|13|14|15)(\+)?\s*(?:及以上|以上|起)/g)) {
    if (m.index == null) continue;
    const lv = `${m[1]}${m[2] ?? ''}`;
    if (SCORE_VIEW_LEVEL_RANK.has(lv)) {
      candidates.push({
        kind: 'level',
        value: `>=${lv}`,
        matchedText: m[0],
        fuzzy: false,
        start: m.index,
        end: m.index + m[0].length,
        priority: 76,
      });
    }
  }
  for (const m of query.matchAll(/(?<![\d.])(7|8|9|10|11|12|13|14|15)(\+)?\s*(?:及以下|以下)/g)) {
    if (m.index == null) continue;
    const lv = `${m[1]}${m[2] ?? ''}`;
    if (SCORE_VIEW_LEVEL_RANK.has(lv)) {
      candidates.push({
        kind: 'level',
        value: `<=${lv}`,
        matchedText: m[0],
        fuzzy: false,
        start: m.index,
        end: m.index + m[0].length,
        priority: 76,
      });
    }
  }
  for (const m of query.matchAll(/(?<![\d.])(7|8|9|10|11|12|13|14)\+(?!\d)/g)) {
    if (m.index == null) continue;
    candidates.push({
      kind: 'level',
      value: `${m[1]}+`,
      matchedText: m[0],
      fuzzy: false,
      start: m.index,
      end: m.index + m[0].length,
      priority: 75,
    });
  }
  for (const m of query.matchAll(/(?<![\d.])(7|8|9|10|11|12|13|14|15)(?![\d.+%分星次个首])/g)) {
    if (m.index == null) continue;
    const before = query.slice(Math.max(0, m.index - 6), m.index).toLowerCase();
    if (/(?:top\s*|前\s*|bpm\s*|物量|绝赞|按键|长条|星星|触屏|rating|超过|大于|小于|低于|高于)\s*$/.test(before)) {
      // Allow "高于14" / "大于14" only when NOT preceded by a metric word
      if (/(?:top\s*|前\s*|bpm\s*|物量|绝赞|按键|长条|星星|触屏|rating)\s*$/.test(before)) {
        continue;
      }
    }
    candidates.push({
      kind: 'level',
      value: m[1],
      matchedText: m[0],
      fuzzy: false,
      start: m.index,
      end: m.index + m[0].length,
      priority: 70,
    });
  }

  // Resolve exact matches: longest span first, then priority
  candidates.sort((a, b) => {
    const lenDiff = (b.end - b.start) - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    return b.priority - a.priority;
  });

  const occupied = new Array<boolean>(query.length).fill(false);
  const selected: SpanMatch[] = [];

  for (const cand of candidates) {
    if (overlaps(cand.start, cand.end, occupied)) continue;
    markOccupied(cand.start, cand.end, occupied);
    selected.push(cand);
  }

  // Helper: check if a fuzzy span either sits in completely free space OR strictly
  // extends a shorter exact alias of the SAME (kind, canonical) (e.g. "大国" inside "大国走音").
  const canPlaceFuzzy = (start: number, end: number, kind: ClosedLexiconKind, canonical: string): boolean => {
    if (!overlaps(start, end, occupied)) return true;
    const colliding = selected.filter((s) => s.start < end && s.end > start);
    if (colliding.length === 0) return false;
    return colliding.every(
      (s) =>
        s.kind === kind &&
        s.canonical === canonical &&
        s.start >= start &&
        s.end <= end &&
        (s.end - s.start) < (end - start),
    );
  };

  // Layer 3: Unified Closed-Lexicon Fuzzy Typo Soft-Hint Linking (charter/artist/collection/plate/version/category/collab)
  const fuzzyTargets: Array<{
    kind: ClosedLexiconKind;
    canonical: string;
    alias: string;
    displayValue?: string;
    isCjk: boolean;
  }> = [];

  for (const c of CHARTER_ALIASES) {
    for (const al of [c.canonical, ...c.aliases]) {
      const isCjk = CJK_RE.test(al);
      if ((isCjk && al.length >= 3) || (!isCjk && PURE_ASCII_WORD_RE.test(al) && al.length >= 5)) {
        fuzzyTargets.push({ kind: 'charter', canonical: c.canonical, alias: al, isCjk });
      }
    }
  }
  for (const a of ARTIST_ALIASES) {
    for (const al of [a.canonical, ...a.aliases]) {
      const isCjk = CJK_RE.test(al);
      if ((isCjk && al.length >= 3) || (!isCjk && PURE_ASCII_WORD_RE.test(al) && al.length >= 5)) {
        fuzzyTargets.push({ kind: 'artist', canonical: a.canonical, alias: al, isCjk });
      }
    }
  }
  for (const col of SONG_COLLECTIONS) {
    if (col.musicIds.length <= 1) continue;
    const label = COLLECTION_DSL_LABELS[col.id] ?? col.name;
    for (const al of col.aliases) {
      const isCjk = CJK_RE.test(al);
      if (isCjk && al.length >= 3) {
        fuzzyTargets.push({ kind: 'collection', canonical: col.id, alias: al, displayValue: label, isCjk: true });
      }
    }
  }
  for (const v of CLOSED_LEXICON_VERSIONS) {
    if (v.length >= 3) {
      fuzzyTargets.push({ kind: 'version', canonical: v, alias: v, displayValue: v, isCjk: true });
    }
  }
  for (const cat of CLOSED_LEXICON_CATEGORIES) {
    for (const al of cat.aliases) {
      if (al.length >= 3) {
        fuzzyTargets.push({ kind: 'category', canonical: cat.canonical, alias: al, displayValue: cat.canonical, isCjk: true });
      }
    }
  }

  const fuzzyCandidates: SpanMatch[] = [];

  // 3a. CJK sliding-window controlled typo match (distance === 1)
  for (const target of fuzzyTargets) {
    if (!target.isCjk) continue;
    const al = target.alias;
    const alLower = al.toLowerCase();
    const L = alLower.length;
    if (query.length < L) continue;

    // Exact-length substitution match (e.g. "大国走音" vs "大国奏音", "沙发泰" vs "沙发太")
    for (let i = 0; i <= query.length - L; i += 1) {
      if (!canPlaceFuzzy(i, i + L, target.kind, target.canonical)) continue;
      const win = qLower.slice(i, i + L);
      let diffCount = 0;
      let diffIdx = -1;
      for (let k = 0; k < L; k += 1) {
        if (win[k] !== alLower[k]) {
          diffCount += 1;
          diffIdx = k;
          if (diffCount > 1) break;
        }
      }
      if (diffCount !== 1) continue;
      const diffChar = win[diffIdx];
      // Guard against matching a filter/grammar particle as the differing char
      if (FUZZY_PARTICLE_STOPCHARS.has(diffChar) || !CJK_RE.test(diffChar)) continue;
      // For 3-char aliases, require the matched window to be pure CJK/Kana with no boundary particle
      if (L === 3 && (diffIdx === 0 || diffIdx === L - 1)) {
        // Still allow e.g. "沙发泰" (diffIdx=2, '泰' not in stopchars), reject ASCII/punctuation
        if (!CJK_RE.test(win[0]) || !CJK_RE.test(win[1]) || !CJK_RE.test(win[2])) continue;
      }
      fuzzyCandidates.push({
        kind: target.kind,
        value: target.displayValue ?? target.alias,
        matchedText: query.slice(i, i + L),
        fuzzy: true,
        start: i,
        end: i + L,
        priority: L >= 4 ? 60 : 50,
        canonical: target.canonical,
      });
    }
  }

  // 3b. Latin word token typo match (length >= 5, Levenshtein <= 1 or <= 2 for len >= 8)
  for (const m of query.matchAll(/[a-z][a-z0-9+*.-]{3,}/gi)) {
    if (m.index == null) continue;
    const start = m.index;
    const end = start + m[0].length;
    const tokenLower = m[0].toLowerCase();
    if (tokenLower.length < 5) continue;

    let best: { target: (typeof fuzzyTargets)[number]; dist: number } | null = null;
    for (const target of fuzzyTargets) {
      if (target.isCjk) continue;
      if (!canPlaceFuzzy(start, end, target.kind, target.canonical)) continue;
      const alLower = target.alias.toLowerCase();
      const maxDist = Math.min(tokenLower.length, alLower.length) >= 8 ? 2 : 1;
      const dist = damerauLevenshteinBounded(tokenLower, alLower, maxDist);
      if (dist >= 1 && dist <= maxDist) {
        if (!best || dist < best.dist) {
          best = { target, dist };
        }
      }
    }
    if (best) {
      fuzzyCandidates.push({
        kind: best.target.kind,
        value: best.target.canonical,
        matchedText: m[0],
        fuzzy: true,
        start,
        end,
        priority: 62 - best.dist * 4,
        canonical: best.target.canonical,
      });
    }
  }

  // 3c. Pinyin homophone + syllable-transposition + full-pinyin matching (when backend pinyin provider is registered)
  const pinyinProvider = getRegisteredPinyinProvider();
  const pinyinTargets = getPrecomputedPinyinTargets();
  if (pinyinTargets.length > 0 && pinyinProvider) {
    const protectedMask = new Array<boolean>(query.length).fill(false);
    for (const m of query.matchAll(PROTECTED_MAIMAI_KEYWORD_RE)) {
      if (m.index == null) continue;
      markOccupied(m.index, m.index + m[0].length, protectedMask);
    }

    // Extract contiguous Han / mixed alnum+Han segments (supports e.g. "dp揭穿" -> "DP皆传", "报走p" -> "暴走p")
    for (const segMatch of query.matchAll(/[a-z0-9\u4e00-\u9fff]{2,}/gi)) {
      if (segMatch.index == null) continue;
      const segStart = segMatch.index;
      const segText = segMatch[0];
      if (!/[\u4e00-\u9fff]/.test(segText)) continue;
      const segSyllables = toMixedPinyinTokens(segText, pinyinProvider);
      if (!segSyllables) continue;

      for (const target of pinyinTargets) {
        const L = target.syllables.length;
        if (segText.length < L) continue;
        for (let offset = 0; offset <= segText.length - L; offset += 1) {
          const start = segStart + offset;
          const end = start + L;
          if (!canPlaceFuzzy(start, end, target.kind, target.canonical)) continue;
          // Enforce ASCII word boundary when a mixed alias starts/ends with ASCII (e.g. "dp揭穿", "暴走p")
          if (isAsciiWordChar(query[start]) && isAsciiWordChar(query[start - 1])) continue;
          if (isAsciiWordChar(query[end - 1]) && isAsciiWordChar(query[end])) continue;
          // For 2-char homophones, forbid overlapping protected maimai syntax keywords
          // AND forbid spans starting/ending on Chinese conjunctions/particles (e.g. "盘和" inside "白盘和紫皇帝")
          if (
            L === 2 &&
            (overlaps(start, end, protectedMask) ||
              TWO_CHAR_CONJUNCTION_EDGE_CHARS.has(query[start]) ||
              TWO_CHAR_CONJUNCTION_EDGE_CHARS.has(query[end - 1]))
          ) {
            continue;
          }

          const winSyl = segSyllables.slice(offset, offset + L);
          const winJoined = winSyl.join('');

          // Exact homophone (syllable dist === 0): allowed for L >= 2 (e.g. 穿哥->川哥, dp揭穿->DP皆传, 脆楼无->翠楼屋, 大国走音->大国奏音)
          if (winJoined === target.joined && winSyl.every((s, idx) => s === target.syllables[idx])) {
            fuzzyCandidates.push({
              kind: target.kind,
              value: target.alias,
              matchedText: query.slice(start, end),
              fuzzy: true,
              start,
              end,
              priority: L >= 4 ? 64 : L === 3 ? 58 : 48,
              canonical: target.canonical,
            });
            continue;
          }

          // For pure-Han L >= 3: allow adjacent syllable transposition (e.g. 翠屋楼 -> 翠楼屋)
          if (
            L >= 3 &&
            PURE_HAN_RE.test(query.slice(start, end)) &&
            isAdjacentSyllableSwap(winSyl, target.syllables)
          ) {
            fuzzyCandidates.push({
              kind: target.kind,
              value: target.alias,
              matchedText: query.slice(start, end),
              fuzzy: true,
              start,
              end,
              priority: L >= 4 ? 61 : 54,
              canonical: target.canonical,
            });
            continue;
          }

          // For pure-Han L >= 3 and joined pinyin len >= 6: allow Damerau-Levenshtein <= 1 on joined pinyin
          // (e.g. 滤西河 lvxihe vs 泸溪河 luxihe dist=1, 大国凑音 daguocouyin vs daguozouyin dist=1)
          if (
            L >= 3 &&
            PURE_HAN_RE.test(query.slice(start, end)) &&
            target.joined.length >= 6 &&
            !overlaps(start, end, protectedMask)
          ) {
            const dist = damerauLevenshteinBounded(winJoined, target.joined, 1);
            if (dist === 1) {
              fuzzyCandidates.push({
                kind: target.kind,
                value: target.alias,
                matchedText: query.slice(start, end),
                fuzzy: true,
                start,
                end,
                priority: L >= 4 ? 57 : 51,
                canonical: target.canonical,
              });
            }
          }
        }
      }
    }

    // 3d. Full Latin pinyin input matching precomputed Han target pinyin (e.g. "cuilouwu", "cuiwulou", "shafatai", "daguozouyin")
    for (const m of query.matchAll(/[a-z]{5,}/gi)) {
      if (m.index == null) continue;
      const start = m.index;
      const end = start + m[0].length;
      const tokenLower = m[0].toLowerCase();
      let best: { target: PrecomputedPinyinTarget; priority: number } | null = null;
      for (const target of pinyinTargets) {
        if (target.joined.length < 5) continue;
        if (!canPlaceFuzzy(start, end, target.kind, target.canonical)) continue;
        if (tokenLower === target.joined) {
          best = { target, priority: 66 };
          break;
        }
        if (target.adjacentSwaps.has(tokenLower)) {
          if (!best || 60 > best.priority) best = { target, priority: 60 };
          continue;
        }
        if (target.joined.length >= 6) {
          const dist = damerauLevenshteinBounded(tokenLower, target.joined, 1);
          if (dist === 1 && (!best || 53 > best.priority)) {
            best = { target, priority: 53 };
          }
        }
      }
      if (best) {
        fuzzyCandidates.push({
          kind: best.target.kind,
          value: best.target.alias,
          matchedText: m[0],
          fuzzy: true,
          start,
          end,
          priority: best.priority,
          canonical: best.target.canonical,
        });
      }
    }
  }

  fuzzyCandidates.sort((a, b) => {
    const lenDiff = (b.end - b.start) - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    return b.priority - a.priority;
  });

  const CLOSED_LEXICON_KINDS = new Set<ScoreViewEntityKind>([
    'charter',
    'artist',
    'collection',
    'plate',
    'version',
    'category',
    'collab',
  ]);
  for (const cand of fuzzyCandidates) {
    if (!CLOSED_LEXICON_KINDS.has(cand.kind)) continue;
    if (!canPlaceFuzzy(cand.start, cand.end, cand.kind as ClosedLexiconKind, cand.canonical ?? cand.value)) continue;
    // Remove any strictly shorter same-entity prefix that this fuzzy match supersedes
    for (let idx = selected.length - 1; idx >= 0; idx -= 1) {
      const s = selected[idx];
      if (s.start < cand.end && s.end > cand.start) {
        selected.splice(idx, 1);
      }
    }
    markOccupied(cand.start, cand.end, occupied);
    selected.push(cand);
  }

  // When a plate is present, also link explicit plate progress status ("还差/剩余" -> 状态:剩余, "已完成/已打完" -> 状态:已完成)
  if (selected.some((s) => s.kind === 'plate')) {
    for (const m of query.matchAll(/剩余|还差|差哪些|未完成|没打完|剩下的|已完成|已打完|已经打完|打完的|已拿/g)) {
      if (m.index == null) continue;
      if (overlaps(m.index, m.index + m[0].length, occupied)) continue;
      markOccupied(m.index, m.index + m[0].length, occupied);
      selected.push({
        kind: 'plateStatus',
        value: /已|打完的/.test(m[0]) && !/没打完|未/.test(m[0]) ? '已完成' : '剩余',
        matchedText: m[0],
        fuzzy: false,
        start: m.index,
        end: m.index + m[0].length,
        priority: 75,
      });
    }
  }

  // Stage 1 residual song-alias linking via 2-pass Longest-Match FMM over unoccupied gaps:
  // Pass 1: exact unambiguous aliases (>= 2 chars); Pass 2: pinyin / syllable-swap soft hints (>= 2 Han chars).
  const songMatcher = getRegisteredSongAliasMatcher();
  if (songMatcher && !OFF_TOPIC_RESIDUAL_GUARD_RE.test(query)) {
    const runResidualFmmPass = (allowFuzzy: boolean) => {
      const maxLen = allowFuzzy ? 10 : 16;
      let i = 0;
      while (i < query.length) {
        if (occupied[i]) {
          i += 1;
          continue;
        }
        let maxFree = 0;
        while (
          i + maxFree < query.length &&
          !occupied[i + maxFree] &&
          maxFree < maxLen
        ) {
          maxFree += 1;
        }
        let matchedLen = 0;
        for (let len = maxFree; len >= 2; len -= 1) {
          const end = i + len;
          if (!isEligibleResidualSongSpan(query, i, end, allowFuzzy)) continue;
          const sub = query.slice(i, end);
          const hit = songMatcher(sub, allowFuzzy);
          if (hit && hit.fuzzy === allowFuzzy) {
            markOccupied(i, end, occupied);
            selected.push({
              kind: 'song',
              value: hit.alias,
              matchedText: sub,
              fuzzy: hit.fuzzy,
              start: i,
              end,
              priority: allowFuzzy ? 35 : 42,
            });
            matchedLen = len;
            break;
          }
        }
        i += matchedLen || 1;
      }
    };

    runResidualFmmPass(false);
    runResidualFmmPass(true);
  }

  selected.sort((a, b) => a.start - b.start);

  // Propagate explicit exclusion scope ("除了/不要/排除 A 和 B") across coordinated same-kind entities
  const EXCLUDABLE_KINDS = new Set<ScoreViewEntityKind>([
    'version',
    'category',
    'difficulty',
    'charter',
  ]);
  const EXCLUDE_PREFIX_RE = /(?:除了?|不要|不含|排除|别要|去掉|非)\s*$/;
  const COORD_GAP_RE = /^\s*(?:和|与|、|,|，|还有|以及|跟|及)\s*$/;
  for (let i = 0; i < selected.length; i += 1) {
    const cur = selected[i];
    if (!EXCLUDABLE_KINDS.has(cur.kind)) continue;
    const beforeSlice = query.slice(Math.max(0, cur.start - 6), cur.start);
    if (EXCLUDE_PREFIX_RE.test(beforeSlice)) {
      cur.excluded = true;
      continue;
    }
    if (i > 0) {
      const prev = selected[i - 1];
      if (prev.excluded && prev.kind === cur.kind) {
        const gap = query.slice(prev.end, cur.start);
        if (COORD_GAP_RE.test(gap)) {
          cur.excluded = true;
        }
      }
    }
  }

  // Deduplicate identical kind+value
  const deduped: ScoreViewEntityHint[] = [];
  const seen = new Set<string>();
  for (const item of selected) {
    const k = `${item.kind}:${item.excluded ? 'ex:' : ''}${item.value.toLowerCase()}`;
    if (seen.has(k)) continue;
    seen.add(k);
    deduped.push({
      kind: item.kind,
      value: item.value,
      matchedText: item.matchedText,
      fuzzy: item.fuzzy,
      ...(item.excluded ? { excluded: true } : {}),
      start: item.start,
      end: item.end,
    });
  }
  return deduped;
}

const HINT_KIND_LABELS: Readonly<Record<ScoreViewEntityKind, string>> = {
  song: '曲名',
  charter: '谱师',
  artist: '曲师',
  collection: '曲群',
  plate: '牌子',
  plateStatus: '状态',
  version: '版本',
  category: '分类',
  collab: '合作',
  difficulty: '难度',
  chartType: '谱型',
  stars: '星',
  fc: 'FC',
  fs: 'FS',
  score: '分数',
  isNew: '新旧',
  played: '游玩',
  detailLevel: '定数',
  level: '等级',
  sort: '排序',
  limit: '数量',
};

/**
 * Formats the user query with compact Stage-1 entity soft-hints for the LLM.
 * Uses colon notation (`谱师:狗哥`) rather than `=` so LLM still applies negation (`!=`) cleanly.
 * Fuzzy typo hits use `疑似曲师:大国奏音(原文"大国走音")`.
 */
export function buildScoreViewLlmUserMessage(rawQuery: string): {
  normalizedQuery: string;
  hints: ScoreViewEntityHint[];
  userMessage: string;
} {
  const normalizedQuery = normalizeContextualPinyinTypos(normalizeScoreViewUserQuery(rawQuery));
  const hints = extractScoreViewEntityHints(normalizedQuery);
  if (hints.length === 0) {
    return { normalizedQuery, hints, userMessage: normalizedQuery };
  }
  const formatted = hints.map((h) => {
    const baseLabel = HINT_KIND_LABELS[h.kind];
    const label = h.excluded ? `排除${baseLabel}` : baseLabel;
    return h.fuzzy
      ? `疑似${label}:${h.value}(原文"${h.matchedText}")`
      : `${label}:${h.value}`;
  });
  return {
    normalizedQuery,
    hints,
    userMessage: `${normalizedQuery}\n[实体提示: ${formatted.join(', ')}]`,
  };
}

// ──────────────────────────────────────────────────────────────────────────────
// Stage 3: Deterministic Filter DSL Parser / AST Compiler -> ScoreViewFilter
// ──────────────────────────────────────────────────────────────────────────────

type DslOp = '=' | '!=' | '>' | '>=' | '<' | '<=';

type DslClauseAst = {
  field: string;
  op: DslOp;
  rawValue: string;
};

type DslAst = {
  unsupported: boolean;
  clauses: DslClauseAst[];
  sortBy?: ScoreViewSortBy;
  sortOrder?: ScoreViewSortOrder;
  limit?: number;
};

const DIFF_MAP: Readonly<Record<string, ScoreViewDifficulty>> = {
  basic: 'Basic',
  绿: 'Basic',
  绿谱: 'Basic',
  advanced: 'Advanced',
  黄: 'Advanced',
  黄谱: 'Advanced',
  expert: 'Expert',
  红: 'Expert',
  红谱: 'Expert',
  master: 'Master',
  紫: 'Master',
  紫谱: 'Master',
  're:master': 'Re:Master',
  remaster: 'Re:Master',
  白: 'Re:Master',
  白谱: 'Re:Master',
  utage: 'Utage',
  宴: 'Utage',
  宴谱: 'Utage',
};

const CHART_TYPE_MAP: Readonly<Record<string, ScoreViewChartType>> = {
  dx: 'DX',
  dx谱: 'DX',
  新框: 'DX',
  standard: 'STANDARD',
  std: 'STANDARD',
  st: 'STANDARD',
  标准: 'STANDARD',
  标准谱: 'STANDARD',
  旧框: 'STANDARD',
};

const CATEGORY_MAP: Readonly<Record<string, string>> = {
  '流行&动漫': '流行&动漫',
  流行动漫: '流行&动漫',
  流行: '流行&动漫',
  动漫: '流行&动漫',
  'niconico＆vocaloid™': 'niconico＆VOCALOID™',
  'niconico＆vocaloid': 'niconico＆VOCALOID™',
  'niconico & vocaloid': 'niconico＆VOCALOID™',
  'niconico&vocaloid': 'niconico＆VOCALOID™',
  nico: 'niconico＆VOCALOID™',
  niconico: 'niconico＆VOCALOID™',
  vocaloid: 'niconico＆VOCALOID™',
  v家: 'niconico＆VOCALOID™',
  术: 'niconico＆VOCALOID™',
  术力口: 'niconico＆VOCALOID™',
  东方project: '东方Project',
  东方: '东方Project',
  其他游戏: '其他游戏',
  舞萌: '舞萌',
  maimai: '舞萌',
  '音击/中二节奏': '音击/中二节奏',
  '音击&中二节奏': '音击/中二节奏',
  '音击＆中二节奏': '音击/中二节奏',
  音击中二: '音击/中二节奏',
  音击: '音击/中二节奏',
  中二: '音击/中二节奏',
  中二节奏: '音击/中二节奏',
};

const SORT_FIELD_MAP: Readonly<Record<string, ScoreViewSortBy>> = {
  score: 'score',
  分数: 'score',
  达成率: 'score',
  成绩: 'score',
  detaillevel: 'detailLevel',
  定数: 'detailLevel',
  难度: 'detailLevel',
  等级: 'detailLevel',
  rating: 'rating',
  ra: 'rating',
  dxscore: 'dxScore',
  dx分: 'dxScore',
  dx分数: 'dxScore',
  dxpercent: 'dxPercent',
  dx分比: 'dxPercent',
  dx百分比: 'dxPercent',
  dxstars: 'dxStars',
  星: 'dxStars',
  星级: 'dxStars',
  dx星: 'dxStars',
  playcount: 'playCount',
  次数: 'playCount',
  pc: 'playCount',
  游玩次数: 'playCount',
  bpm: 'bpm',
  速度: 'bpm',
  title: 'title',
  歌名: 'title',
  曲名: 'title',
  totalnotes: 'totalNotes',
  物量: 'totalNotes',
  总物量: 'totalNotes',
  tapcount: 'tapCount',
  tap: 'tapCount',
  按键: 'tapCount',
  单键: 'tapCount',
  holdcount: 'holdCount',
  hold: 'holdCount',
  长条: 'holdCount',
  slidecount: 'slideCount',
  slide: 'slideCount',
  星星: 'slideCount',
  touchcount: 'touchCount',
  touch: 'touchCount',
  触屏: 'touchCount',
  内屏: 'touchCount',
  breakcount: 'breakCount',
  break: 'breakCount',
  绝赞: 'breakCount',
};

const FC_ORDER: readonly ScoreViewFcStatus[] = ['none', 'fc', 'fcp', 'ap', 'app'];
const FC_ALIAS_MAP: Readonly<Record<string, ScoreViewFcStatus>> = {
  无: 'none',
  none: 'none',
  未fc: 'none',
  没fc: 'none',
  fc: 'fc',
  全连: 'fc',
  'fc+': 'fcp',
  fc加: 'fcp',
  fcp: 'fcp',
  ap: 'ap',
  'ap+': 'app',
  ap加: 'app',
  app: 'app',
  理论值: 'app',
  理论: 'app',
};

const FS_ORDER: readonly ScoreViewFsStatus[] = ['none', 'fs', 'fsp', 'fdx', 'fdxp'];
const FS_ALIAS_MAP: Readonly<Record<string, ScoreViewFsStatus>> = {
  无: 'none',
  none: 'none',
  未fs: 'none',
  没fs: 'none',
  fs: 'fs',
  'fs+': 'fsp',
  fs加: 'fsp',
  fsp: 'fsp',
  fdx: 'fdx',
  fsd: 'fdx',
  'fdx+': 'fdxp',
  fdx加: 'fdxp',
  fdxp: 'fdxp',
  'fsd+': 'fdxp',
  fsdp: 'fdxp',
};

const SCORE_ALIAS_MAP: Readonly<Record<string, number>> = {
  clear: 80,
  s: 97,
  's+': 98,
  ss: 99,
  'ss+': 99.5,
  sss: 100,
  鸟: 100,
  'sss+': 100.5,
  '鸟+': 100.5,
  鸟加: 100.5,
  理论值: 101,
  理论: 101,
};

function cleanDslRawText(rawOutput: string): string {
  let text = String(rawOutput ?? '').trim();
  // Strip markdown code fences if LLM wrapped output
  text = text.replace(/^```(?:text|dsl|sql)?\s*/i, '').replace(/\s*```$/i, '').trim();
  // Take first non-empty line (ignore accidental trailing commentary)
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  let line = lines[0];
  line = line.replace(/^(?:输出|结果|表达式|DSL)\s*[:：=]\s*/i, '').trim();
  line = line.replace(/^=>\s*/, '').trim();
  return line;
}

function splitListValues(raw: string): string[] {
  return raw
    .split(/[,，、]/)
    .map((s) => s.trim().replace(/^["'「」『』]+|["'「」『』]+$/g, '').trim())
    .filter(Boolean);
}

function parseSortSpec(raw: string): { sortBy: ScoreViewSortBy; sortOrder: ScoreViewSortOrder } | null {
  const cleaned = raw.trim().replace(/^排序\s*[:=]\s*/, '').trim();
  if (!cleaned) return null;
  const parts = cleaned.split(/\s+/);
  let fieldRaw = parts[0];
  let dirRaw = parts[1] ?? '';

  // Handle glued Chinese like "定数降序" or "达成率升序"
  const glued = /^(.+?)(降序|倒序|升序|正序|desc|asc)$/i.exec(cleaned);
  if (glued && !dirRaw) {
    fieldRaw = glued[1].trim();
    dirRaw = glued[2].trim();
  }

  const sortBy = SORT_FIELD_MAP[fieldRaw.toLowerCase()];
  if (!sortBy) return null;
  const dirLower = dirRaw.toLowerCase();
  const sortOrder: ScoreViewSortOrder =
    dirLower === 'asc' || dirLower === '升序' || dirLower === '正序'
      ? 'asc'
      : 'desc';
  return { sortBy, sortOrder };
}

function parseLimitSpec(raw: string): number | null {
  const m = /^(?:前|top\s*|limit\s*[:=]?\s*)(\d+)\s*首?$/i.exec(raw.trim());
  if (!m) return null;
  const n = Number.parseInt(m[1], 10);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(n, 500);
}

function parseDslToAst(line: string): DslAst {
  if (!line || /^UNSUPPORTED$/i.test(line)) {
    return { unsupported: true, clauses: [] };
  }

  const ast: DslAst = { unsupported: false, clauses: [] };
  const segments = line
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);

  for (const seg of segments) {
    // Check standalone sort segment
    if (/^排序\s*[:=]/.test(seg)) {
      const sort = parseSortSpec(seg);
      if (sort) {
        ast.sortBy = sort.sortBy;
        ast.sortOrder = sort.sortOrder;
      }
      continue;
    }
    // Check standalone limit segment ("前10" / "top 10")
    const lim = parseLimitSpec(seg);
    if (lim != null) {
      ast.limit = lim;
      continue;
    }
    // Tolerate bare sort segment after pipe ("| 定数 desc" or "| 星星 desc")
    if (segments.length > 1 && !/[=<>!]/.test(seg)) {
      const bareSort = parseSortSpec(seg);
      if (bareSort) {
        ast.sortBy = bareSort.sortBy;
        ast.sortOrder = bareSort.sortOrder;
        continue;
      }
    }

    // Split conjunctive clauses on & / && / AND (not inside category names like 流行&动漫)
    const normalizedSeg = seg
      .replace(/流行\s*[&＆]\s*动漫/g, '流行动漫')
      .replace(/niconico\s*[&＆]\s*VOCALOID™?/gi, 'niconico_VOCALOID')
      .replace(/音击\s*[&＆/]\s*中二节奏/g, '音击中二');

    const rawClauses = normalizedSeg
      .split(/\s*(?:&&|&|\bAND\b)\s*/i)
      .map((c) => c.trim())
      .filter(Boolean);

    for (const clauseText of rawClauses) {
      // Tolerate sort or limit written inside &
      if (/^排序\s*[:=]/.test(clauseText)) {
        const sort = parseSortSpec(clauseText);
        if (sort) {
          ast.sortBy = sort.sortBy;
          ast.sortOrder = sort.sortOrder;
        }
        continue;
      }
      const inlineLim = parseLimitSpec(clauseText);
      if (inlineLim != null) {
        ast.limit = inlineLim;
        continue;
      }

      // Tolerate bare sort written inside & ("星星 desc" / "定数降序")
      if (!/[=<>!~]/.test(clauseText) && /(?:desc|asc|降序|倒序|升序|正序)$/i.test(clauseText)) {
        const inlineSort = parseSortSpec(clauseText);
        if (inlineSort) {
          ast.sortBy = inlineSort.sortBy;
          ast.sortOrder = inlineSort.sortOrder;
          continue;
        }
      }

      // Tolerate bare boolean flags ("新歌", "旧歌", "未游玩", "已游玩", "含未游玩")
      if (/^(新歌|旧歌|未游玩|已游玩|含未游玩)$/.test(clauseText)) {
        if (clauseText === '新歌' || clauseText === '旧歌') {
          ast.clauses.push({ field: '新旧', op: '=', rawValue: clauseText });
        } else {
          ast.clauses.push({ field: '游玩', op: '=', rawValue: clauseText });
        }
        continue;
      }

      const opMatch = /^([^\s=<>!~]+)\s*(!=|>=|<=|≥|≤|=|>|<|~)\s*(.+)$/.exec(clauseText);
      if (!opMatch) continue;
      const field = opMatch[1].trim();
      let opRaw = opMatch[2];
      if (opRaw === '≥') opRaw = '>=';
      else if (opRaw === '≤') opRaw = '<=';
      else if (opRaw === '~') opRaw = '=';
      const rawValue = opMatch[3].trim().replace(/niconico_VOCALOID/g, 'niconico＆VOCALOID™');
      ast.clauses.push({
        field,
        op: opRaw as DslOp,
        rawValue,
      });
    }
  }

  return ast;
}

function parseScoreVal(token: string): number | null {
  const clean = token.trim().replace(/%$/, '').toLowerCase();
  if (clean in SCORE_ALIAS_MAP) return SCORE_ALIAS_MAP[clean];
  const n = Number(clean);
  return Number.isFinite(n) && n >= 0 && n <= 101.5 ? n : null;
}

function parseRange(raw: string): [string, string] | null {
  const m = /^(.+?)\s*(?:~|～|到|至)\s*(.+)$/.exec(raw.trim());
  if (m) return [m[1].trim(), m[2].trim()];
  // Numeric hyphen range like "13.8-14.5" or "14-14+"
  const m2 = /^(\d+(?:\.\d+)?\+?)\s*-\s*(\d+(?:\.\d+)?\+?)$/.exec(raw.trim());
  if (m2) return [m2[1].trim(), m2[2].trim()];
  return null;
}

function stepLevel(lv: string, delta: 1 | -1): string | undefined {
  const idx = SCORE_VIEW_LEVEL_RANK.get(lv);
  if (idx == null) return undefined;
  return SCORE_VIEW_LEVEL_ORDER[idx + delta];
}

function applyNumericMetric(
  out: Record<string, unknown>,
  minKey: string,
  maxKey: string,
  op: DslOp,
  rawValue: string,
  opts: { isInt: boolean; min: number; max: number },
): boolean {
  const cleanNum = (s: string): number | null => {
    const n = Number(s.trim().replace(/[%个次首星]$/, ''));
    return Number.isFinite(n) ? n : null;
  };
  const clamp = (n: number): number => {
    const v = opts.isInt ? Math.round(n) : n;
    return Math.max(opts.min, Math.min(opts.max, v));
  };

  const range = parseRange(rawValue);
  if (op === '=' && range) {
    const a = cleanNum(range[0]);
    const b = cleanNum(range[1]);
    if (a == null || b == null) return false;
    out[minKey] = clamp(Math.min(a, b));
    out[maxKey] = clamp(Math.max(a, b));
    return true;
  }

  const v = cleanNum(rawValue);
  if (v == null) return false;

  if (op === '>=') {
    out[minKey] = clamp(v);
  } else if (op === '>') {
    out[minKey] = clamp(opts.isInt ? Math.floor(v) + 1 : Number.isInteger(v) ? v + 1 : +(v + 0.1).toFixed(2));
  } else if (op === '<=') {
    out[maxKey] = clamp(v);
  } else if (op === '<') {
    out[maxKey] = clamp(opts.isInt ? Math.ceil(v) - 1 : Number.isInteger(v) ? v - 1 : +(v - 0.1).toFixed(2));
  } else if (op === '=') {
    out[minKey] = clamp(v);
    out[maxKey] = clamp(v);
  } else {
    return false;
  }
  return true;
}

function resolveCollectionIds(values: string[]): string[] {
  const out = new Set<string>();
  for (const val of values) {
    const k = val.toLowerCase();
    const hit = SONG_COLLECTIONS.find(
      (c) =>
        c.id.toLowerCase() === k ||
        c.name.toLowerCase() === k ||
        COLLECTION_DSL_LABELS[c.id]?.toLowerCase() === k ||
        c.aliases.some((a) => a.toLowerCase() === k),
    );
    if (hit) out.add(hit.id);
  }
  return [...out];
}

function isKnownArtist(name: string): boolean {
  const k = name.trim().toLowerCase();
  return ARTIST_ALIASES.some(
    (a) => a.canonical.toLowerCase() === k || a.aliases.some((al) => al.toLowerCase() === k),
  );
}

function isKnownCharter(name: string): boolean {
  const k = name.trim().toLowerCase();
  return CHARTER_ALIASES.some(
    (c) => c.canonical.toLowerCase() === k || c.aliases.some((al) => al.toLowerCase() === k),
  );
}

/**
 * Stage 3: Compile a single-line Chinese Filter DSL string into a validated `ScoreViewFilter`.
 * Also falls back gracefully if the LLM emitted JSON.
 * Any non-DSL / prompt-injection text compiles to `{ viewTitle: '不支持的查询', unsupported: true }`.
 */
export function compileScoreViewDsl(
  rawLlmOutput: string,
  rawUserQuery = '',
): ScoreViewFilter {
  const userQuery = normalizeScoreViewUserQuery(rawUserQuery);
  const cleaned = cleanDslRawText(rawLlmOutput);

  if (!cleaned) {
    return { viewTitle: '不支持的查询', unsupported: true };
  }

  // Graceful fallback if L2 / legacy worker returned JSON
  if (cleaned.startsWith('{')) {
    try {
      const parsedJson = JSON.parse(rawLlmOutput.trim()) as Record<string, unknown>;
      return sanitizeScoreViewFilter(parsedJson, userQuery);
    } catch {
      const m = rawLlmOutput.match(/\{[\s\S]*\}/);
      if (m) {
        try {
          return sanitizeScoreViewFilter(JSON.parse(m[0]) as Record<string, unknown>, userQuery);
        } catch {
          return { viewTitle: '不支持的查询', unsupported: true };
        }
      }
    }
  }

  const ast = parseDslToAst(cleaned);
  if (ast.unsupported) {
    return { viewTitle: '不支持的查询', unsupported: true };
  }

  const out: ScoreViewFilter = {
    viewTitle: '自定义视图',
    unsupported: false,
  };
  let appliedCount = 0;

  let plateName: string | undefined;
  let plateRemaining: boolean | undefined;

  for (const clause of ast.clauses) {
    const fieldLower = clause.field.toLowerCase();
    const { op, rawValue } = clause;

    // 1. Song queries
    if (fieldLower === '曲名' || fieldLower === '歌名' || fieldLower === '曲目') {
      const vals = splitListValues(rawValue).slice(0, SCORE_VIEW_TEXT_QUERY_MAX_ITEMS);
      const colIds = new Set(out.collections ?? []);
      const songs = new Set(out.songQueries ?? []);
      for (const v of vals) {
        const colHit = resolveCollectionIds([v]);
        if (colHit.length > 0 && SONG_COLLECTIONS.find((c) => c.id === colHit[0])!.musicIds.length > 1) {
          colHit.forEach((id) => colIds.add(id));
        } else if (v.length <= SCORE_VIEW_TEXT_QUERY_MAX_LEN) {
          songs.add(v);
        }
      }
      if (colIds.size > 0) out.collections = [...colIds];
      if (songs.size > 0) out.songQueries = [...songs].slice(0, SCORE_VIEW_TEXT_QUERY_MAX_ITEMS);
      appliedCount += 1;
      continue;
    }

    // 2. Collections
    if (fieldLower === '曲群' || fieldLower === '集合') {
      const ids = resolveCollectionIds(splitListValues(rawValue));
      if (ids.length > 0) {
        out.collections = [...new Set([...(out.collections ?? []), ...ids])];
        appliedCount += 1;
      }
      continue;
    }

    // 3. Plate & Plate status
    if (fieldLower === '牌子' || fieldLower === '名牌') {
      plateName = rawValue.replace(/^["']|["']$/g, '').trim();
      appliedCount += 1;
      continue;
    }
    if (fieldLower === '状态' || fieldLower === '进度') {
      if (/剩余|未完成|没拿|还差/.test(rawValue)) {
        plateRemaining = true;
        appliedCount += 1;
      } else if (/已完成|已拿|打完|完成/.test(rawValue)) {
        plateRemaining = false;
        appliedCount += 1;
      } else if (/全部|所有/.test(rawValue)) {
        plateRemaining = undefined;
        appliedCount += 1;
      }
      continue;
    }

    // 4. Charters & Collab
    if (fieldLower === '谱师' || fieldLower === '作谱') {
      if (op === '!=') {
        const vals = splitListValues(rawValue).slice(0, SCORE_VIEW_TEXT_QUERY_MAX_ITEMS);
        if (vals.length > 0) {
          out.excludeCharterQueries = [
            ...new Set([...(out.excludeCharterQueries ?? []), ...vals]),
          ].slice(0, SCORE_VIEW_TEXT_QUERY_MAX_ITEMS);
          appliedCount += 1;
        }
      } else if (rawValue.includes('+') && !rawValue.includes(',')) {
        const vals = rawValue
          .split('+')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, SCORE_VIEW_TEXT_QUERY_MAX_ITEMS);
        if (vals.length >= 2) {
          out.charterQueries = vals;
          out.charterMatchMode = 'all';
          out.charterCollab = true;
          appliedCount += 1;
        } else if (vals.length === 1) {
          out.charterQueries = [...new Set([...(out.charterQueries ?? []), vals[0]])];
          appliedCount += 1;
        }
      } else {
        const vals = splitListValues(rawValue).slice(0, SCORE_VIEW_TEXT_QUERY_MAX_ITEMS);
        if (vals.length > 0) {
          out.charterQueries = [...new Set([...(out.charterQueries ?? []), ...vals])].slice(
            0,
            SCORE_VIEW_TEXT_QUERY_MAX_ITEMS,
          );
          if (out.charterQueries.length >= 2 && !out.charterMatchMode) {
            out.charterMatchMode = 'any';
          }
          appliedCount += 1;
        }
      }
      continue;
    }
    if (fieldLower === '合作' || fieldLower === '合作谱') {
      if (/^(是|true|yes|合作|合写|1)$/i.test(rawValue)) {
        out.charterCollab = true;
        appliedCount += 1;
      } else if (/^(否|false|no|独写|单人|自己|0)$/i.test(rawValue)) {
        out.charterCollab = false;
        appliedCount += 1;
      }
      continue;
    }

    // 5. Artist
    if (fieldLower === '曲师' || fieldLower === '作曲' || fieldLower === '作曲家' || fieldLower === '作者') {
      const val = splitListValues(rawValue)[0];
      if (val) {
        out.artistQuery = [...val].slice(0, SCORE_VIEW_TEXT_QUERY_MAX_LEN).join('');
        appliedCount += 1;
      }
      continue;
    }

    // 6. Levels (nominal)
    if (fieldLower === '等级') {
      const range = parseRange(rawValue);
      if (op === '=' && range) {
        const [a, b] = range;
        const aIsDec = /^\d{1,2}\.\d$/.test(a);
        const bIsDec = /^\d{1,2}\.\d$/.test(b);
        const aIsInt = /^(?:1[0-5]|[1-9])$/.test(a);
        const bIsInt = /^(?:1[0-5]|[1-9])$/.test(b);
        if (SCORE_VIEW_LEVEL_RANK.has(a) && SCORE_VIEW_LEVEL_RANK.has(b)) {
          out.levelMin = a;
          out.levelMax = b;
          appliedCount += 1;
        } else if ((aIsDec || aIsInt) && (bIsDec || bIsInt) && (aIsDec || bIsDec)) {
          out.detailLevelMin = Math.min(Number(a), Number(b));
          out.detailLevelMax = Math.max(Number(a), Number(b));
          appliedCount += 1;
        }
      } else if (op === '=' && !range) {
        const vals = splitListValues(rawValue);
        const validLevels = vals.filter((v) => SCORE_VIEW_LEVEL_RANK.has(v));
        const decimals = vals
          .filter((v) => /^\d{1,2}\.\d$/.test(v))
          .map(Number)
          .filter((n) => n >= 1 && n <= 16);
        if (validLevels.length > 0) {
          out.levels = [...new Set([...(out.levels ?? []), ...validLevels])];
          appliedCount += 1;
        } else if (decimals.length > 0) {
          out.detailLevelMin = Math.min(...decimals);
          out.detailLevelMax = Math.max(...decimals);
          appliedCount += 1;
        }
      } else if (op === '>=' || op === '>') {
        const v = rawValue.trim();
        if (SCORE_VIEW_LEVEL_RANK.has(v)) {
          out.levelMin = op === '>' ? (stepLevel(v, 1) ?? v) : v;
          appliedCount += 1;
        } else if (/^\d{1,2}\.\d$/.test(v)) {
          out.detailLevelMin = op === '>' ? +(Number(v) + 0.1).toFixed(1) : Number(v);
          appliedCount += 1;
        }
      } else if (op === '<=' || op === '<') {
        const v = rawValue.trim();
        if (SCORE_VIEW_LEVEL_RANK.has(v)) {
          out.levelMax = op === '<' ? (stepLevel(v, -1) ?? v) : v;
          appliedCount += 1;
        } else if (/^\d{1,2}\.\d$/.test(v)) {
          out.detailLevelMax = op === '<' ? +(Number(v) - 0.1).toFixed(1) : Number(v);
          appliedCount += 1;
        }
      }
      continue;
    }

    // 7. Decimal DetailLevel
    if (fieldLower === '定数') {
      if (
        applyNumericMetric(
          out as Record<string, unknown>,
          'detailLevelMin',
          'detailLevelMax',
          op,
          rawValue,
          { isInt: false, min: 1, max: 16 },
        )
      ) {
        appliedCount += 1;
      }
      continue;
    }

    // 8. Difficulties
    if (fieldLower === '难度') {
      const diffs = splitListValues(rawValue)
        .map((v) => DIFF_MAP[v.toLowerCase()])
        .filter((d): d is ScoreViewDifficulty => Boolean(d));
      if (diffs.length > 0) {
        if (op === '!=') {
          out.excludeDifficulties = [...new Set([...(out.excludeDifficulties ?? []), ...diffs])];
        } else {
          out.difficulties = [...new Set([...(out.difficulties ?? []), ...diffs])];
        }
        appliedCount += 1;
      }
      continue;
    }

    // 9. Chart Types
    if (fieldLower === '谱型' || fieldLower === '谱面类型' || fieldLower === '框体') {
      const types = splitListValues(rawValue)
        .map((v) => CHART_TYPE_MAP[v.toLowerCase()])
        .filter((t): t is ScoreViewChartType => Boolean(t));
      if (types.length > 0) {
        if (op === '!=') {
          const all: ScoreViewChartType[] = ['STANDARD', 'DX'];
          const kept = all.filter((t) => !types.includes(t));
          if (kept.length > 0) out.chartTypes = kept;
        } else {
          out.chartTypes = [...new Set([...(out.chartTypes ?? []), ...types])];
        }
        appliedCount += 1;
      }
      continue;
    }

    // 10. Categories (with respectful fuzzy typo canonicalization when LLM confirmed 分类=)
    if (fieldLower === '分类' || fieldLower === '分区') {
      const vals = splitListValues(rawValue);
      const fuzzyHints = userQuery
        ? extractScoreViewEntityHints(userQuery).filter((h) => h.fuzzy && h.kind === 'category')
        : [];
      const catTypoMap = new Map(fuzzyHints.map((h) => [h.matchedText.toLowerCase(), h.value]));
      const cats = vals
        .map((v) => {
          const low = v.toLowerCase();
          return CATEGORY_MAP[low] ?? catTypoMap.get(low) ?? v;
        })
        .filter(Boolean);
      if (cats.length > 0) {
        if (op === '!=') {
          out.excludeCategories = [...new Set([...(out.excludeCategories ?? []), ...cats])];
        } else {
          out.categories = [...new Set([...(out.categories ?? []), ...cats])];
        }
        appliedCount += 1;
      }
      continue;
    }

    // 11. Versions (also cleanly handle 版本=新歌/旧歌 & respectful fuzzy typo canonicalization like 版本=静代 -> 镜代)
    if (fieldLower === '版本') {
      const vals = splitListValues(rawValue);
      const fuzzyHints = userQuery
        ? extractScoreViewEntityHints(userQuery).filter((h) => h.fuzzy && h.kind === 'version')
        : [];
      const verTypoMap = new Map(fuzzyHints.map((h) => [h.matchedText.toLowerCase(), h.value]));
      const nonNewOld: string[] = [];
      for (const v of vals) {
        if (/^(?:新歌|新曲|b15)$/i.test(v)) {
          out.isNew = op === '!=' ? false : true;
          appliedCount += 1;
        } else if (/^(?:旧歌|旧曲|b35)$/i.test(v)) {
          out.isNew = op === '!=' ? true : false;
          appliedCount += 1;
        } else {
          nonNewOld.push(verTypoMap.get(v.toLowerCase()) ?? v);
        }
      }
      const normalized = normalizeScoreViewMusicVersions(nonNewOld);
      if (normalized?.length) {
        if (op === '!=') {
          out.excludeMusicVersions = [...new Set([...(out.excludeMusicVersions ?? []), ...normalized])];
        } else {
          out.musicVersions = [...new Set([...(out.musicVersions ?? []), ...normalized])];
        }
        appliedCount += 1;
      }
      continue;
    }

    // 12. New vs Old songs
    if (fieldLower === '新旧') {
      if (/新歌|b15|新曲|true/i.test(rawValue)) {
        out.isNew = op === '!=' ? false : true;
        appliedCount += 1;
      } else if (/旧歌|b35|旧曲|false/i.test(rawValue)) {
        out.isNew = op === '!=' ? true : false;
        appliedCount += 1;
      }
      continue;
    }

    // 13. Played / Unplayed
    if (fieldLower === '游玩' || fieldLower === '打过') {
      if (/含未游玩|包括未游玩|全部|所有/.test(rawValue)) {
        out.includeUnplayed = true;
        appliedCount += 1;
      } else if (/未游玩|没打过|未打|否|false/i.test(rawValue)) {
        out.played = false;
        delete out.includeUnplayed;
        appliedCount += 1;
      } else if (/已游玩|打过|是|true/i.test(rawValue)) {
        out.played = true;
        appliedCount += 1;
      }
      continue;
    }

    // 14. Score / Achievement %
    if (fieldLower === '分数' || fieldLower === '达成率' || fieldLower === '成绩') {
      const range = parseRange(rawValue);
      if (op === '=' && range) {
        const a = parseScoreVal(range[0]);
        const b = parseScoreVal(range[1]);
        if (a != null && b != null) {
          out.scoreMin = Math.min(a, b);
          const hi = Math.max(a, b);
          if ((hi === 100 || hi === 100.5) && /(差一点|未鸟|没鸟|不到|不够)/.test(userQuery)) {
            out.scoreMaxExclusive = hi;
          } else {
            out.scoreMax = hi;
          }
          appliedCount += 1;
        }
      } else {
        const v = parseScoreVal(rawValue);
        if (v != null) {
          if (op === '>=' || op === '>') out.scoreMin = v;
          else if (op === '<') out.scoreMaxExclusive = v;
          else if (op === '<=') out.scoreMax = v;
          else if (op === '=') out.scoreMin = v;
          appliedCount += 1;
        }
      }
      continue;
    }

    // 15. DX Stars
    if (fieldLower === '星' || fieldLower === 'dx星' || fieldLower === '星级') {
      const range = parseRange(rawValue);
      if (op === '=' && range) {
        applyNumericMetric(out as Record<string, unknown>, 'dxStarsMin', 'dxStarsMax', op, rawValue, {
          isInt: true,
          min: 0,
          max: 5,
        });
        appliedCount += 1;
      } else {
        const n = Number(rawValue.replace(/[星★]/g, '').trim());
        if (Number.isFinite(n) && n >= 0 && n <= 5) {
          const iv = Math.round(n);
          if (op === '>=') out.dxStarsMin = iv;
          else if (op === '>') out.dxStarsMin = Math.min(5, iv + 1);
          else if (op === '<=') out.dxStarsMax = iv;
          else if (op === '<') out.dxStarsMax = Math.max(0, iv - 1);
          else if (op === '=') {
            if (iv === 0) {
              out.dxStarsMax = 0;
            } else if (/(刚好|正好|仅|只有)/.test(userQuery)) {
              out.dxStarsMin = iv;
              out.dxStarsMax = iv;
            } else {
              out.dxStarsMin = iv;
            }
          }
          appliedCount += 1;
        }
      }
      continue;
    }

    // 16. DX Percent
    if (fieldLower === 'dx分' || fieldLower === 'dx百分比' || fieldLower === 'dx分比') {
      if (
        applyNumericMetric(
          out as Record<string, unknown>,
          'dxPercentMin',
          'dxPercentMax',
          op,
          rawValue,
          { isInt: false, min: 0, max: 100 },
        )
      ) {
        appliedCount += 1;
      }
      continue;
    }

    // 17. FC ordered enum (无 < FC < FC+ < AP < AP+)
    if (fieldLower === 'fc') {
      const vals = splitListValues(rawValue)
        .map((v) => FC_ALIAS_MAP[v.toLowerCase()])
        .filter((x): x is ScoreViewFcStatus => Boolean(x));
      if (vals.length > 0) {
        const target = vals[0];
        const idx = FC_ORDER.indexOf(target);
        if (op === '=') {
          if (vals.length > 1) {
            out.fcIn = [...new Set(vals)];
          } else if (target === 'none') {
            out.fcIn = ['none'];
          } else if (target === 'ap' && !/(没理论|非理论|仅\s*ap|只有\s*ap|不算理论)/i.test(userQuery)) {
            out.fcIn = ['ap', 'app'];
          } else if (target === 'fc' && !/(仅\s*fc|只有\s*fc|没\s*fc\+|未\s*fc\+)/i.test(userQuery)) {
            out.fcNotIn = ['none'];
          } else {
            out.fcIn = [target];
          }
        } else if (op === '!=') {
          if (target === 'none') out.fcNotIn = ['none'];
          else out.fcNotIn = [...FC_ORDER.slice(idx)];
        } else if (op === '>=') {
          if (idx === 1) out.fcNotIn = ['none'];
          else out.fcIn = [...FC_ORDER.slice(idx)];
        } else if (op === '>') {
          const next = FC_ORDER.slice(idx + 1);
          if (next.length > 0) out.fcIn = [...next];
        } else if (op === '<') {
          if (idx === 1) out.fcIn = ['none'];
          else out.fcNotIn = [...FC_ORDER.slice(idx)];
        } else if (op === '<=') {
          if (idx === 0) out.fcIn = ['none'];
          else out.fcNotIn = [...FC_ORDER.slice(idx + 1)];
        }
        appliedCount += 1;
      }
      continue;
    }

    // 18. FS ordered enum (无 < FS < FS+ < FDX < FDX+)
    if (fieldLower === 'fs') {
      const vals = splitListValues(rawValue)
        .map((v) => FS_ALIAS_MAP[v.toLowerCase()])
        .filter((x): x is ScoreViewFsStatus => Boolean(x));
      if (vals.length > 0) {
        const target = vals[0];
        const idx = FS_ORDER.indexOf(target);
        if (op === '=') {
          if (vals.length > 1) {
            out.fsIn = [...new Set(vals)];
          } else if (target === 'none') {
            out.fsIn = ['none'];
          } else if (target === 'fdx' && !/(没\s*fdx\+|非\s*fdx\+|仅\s*fdx|只有\s*fdx)/i.test(userQuery)) {
            out.fsIn = ['fdx', 'fdxp'];
          } else if (target === 'fs' && !/(仅\s*fs|只有\s*fs|没\s*fs\+)/i.test(userQuery)) {
            out.fsNotIn = ['none'];
          } else {
            out.fsIn = [target];
          }
        } else if (op === '!=') {
          if (target === 'none') out.fsNotIn = ['none'];
          else out.fsNotIn = [...FS_ORDER.slice(idx)];
        } else if (op === '>=') {
          if (idx === 1) out.fsNotIn = ['none'];
          else out.fsIn = [...FS_ORDER.slice(idx)];
        } else if (op === '>') {
          const next = FS_ORDER.slice(idx + 1);
          if (next.length > 0) out.fsIn = [...next];
        } else if (op === '<') {
          if (idx === 1) out.fsIn = ['none'];
          else out.fsNotIn = [...FS_ORDER.slice(idx)];
        } else if (op === '<=') {
          if (idx === 0) out.fsIn = ['none'];
          else out.fsNotIn = [...FS_ORDER.slice(idx + 1)];
        }
        appliedCount += 1;
      }
      continue;
    }

    // 19. Numeric metrics (BPM, playCount, rating, notes)
    const metricMap: Readonly<
      Record<string, { minKey: string; maxKey: string; isInt: boolean; min: number; max: number }>
    > = {
      bpm: { minKey: 'bpmMin', maxKey: 'bpmMax', isInt: false, min: 1, max: 1000 },
      次数: { minKey: 'playCountMin', maxKey: 'playCountMax', isInt: true, min: 0, max: 100000 },
      游玩次数: { minKey: 'playCountMin', maxKey: 'playCountMax', isInt: true, min: 0, max: 100000 },
      rating: { minKey: 'ratingMin', maxKey: 'ratingMax', isInt: false, min: 1, max: 1000 },
      物量: { minKey: 'totalNotesMin', maxKey: 'totalNotesMax', isInt: true, min: 1, max: 10000 },
      总物量: { minKey: 'totalNotesMin', maxKey: 'totalNotesMax', isInt: true, min: 1, max: 10000 },
      tap: { minKey: 'tapCountMin', maxKey: 'tapCountMax', isInt: true, min: 0, max: 10000 },
      按键: { minKey: 'tapCountMin', maxKey: 'tapCountMax', isInt: true, min: 0, max: 10000 },
      单键: { minKey: 'tapCountMin', maxKey: 'tapCountMax', isInt: true, min: 0, max: 10000 },
      hold: { minKey: 'holdCountMin', maxKey: 'holdCountMax', isInt: true, min: 0, max: 10000 },
      长条: { minKey: 'holdCountMin', maxKey: 'holdCountMax', isInt: true, min: 0, max: 10000 },
      slide: { minKey: 'slideCountMin', maxKey: 'slideCountMax', isInt: true, min: 0, max: 10000 },
      星星: { minKey: 'slideCountMin', maxKey: 'slideCountMax', isInt: true, min: 0, max: 10000 },
      touch: { minKey: 'touchCountMin', maxKey: 'touchCountMax', isInt: true, min: 0, max: 10000 },
      触屏: { minKey: 'touchCountMin', maxKey: 'touchCountMax', isInt: true, min: 0, max: 10000 },
      内屏: { minKey: 'touchCountMin', maxKey: 'touchCountMax', isInt: true, min: 0, max: 10000 },
      break: { minKey: 'breakCountMin', maxKey: 'breakCountMax', isInt: true, min: 0, max: 10000 },
      绝赞: { minKey: 'breakCountMin', maxKey: 'breakCountMax', isInt: true, min: 0, max: 10000 },
    };

    const metricSpec = metricMap[fieldLower];
    if (metricSpec) {
      if (
        applyNumericMetric(
          out as Record<string, unknown>,
          metricSpec.minKey,
          metricSpec.maxKey,
          op,
          rawValue,
          metricSpec,
        )
      ) {
        appliedCount += 1;
      }
      continue;
    }
  }

  // Finalize plate (also apply respectful fuzzy canonicalization if LLM confirmed 牌子= with raw typo like 灰将)
  if (plateName) {
    let resolvedPlateName = plateName;
    if (userQuery && !normalizeScoreViewPlate({ name: resolvedPlateName })) {
      const plateHint = extractScoreViewEntityHints(userQuery).find(
        (h) => h.fuzzy && h.kind === 'plate' && h.matchedText === resolvedPlateName,
      );
      if (plateHint) resolvedPlateName = plateHint.value;
    }
    const normalizedPlate = normalizeScoreViewPlate({
      name: resolvedPlateName,
      ...(plateRemaining !== undefined ? { remaining: plateRemaining } : {}),
    });
    if (normalizedPlate) {
      out.plate = normalizedPlate;
    }
  }

  // Set-intersection simplification when both In and NotIn exist (e.g. FC>=AP & FC<AP+ -> fcIn:['ap'])
  if (out.fcIn?.length && out.fcNotIn?.length) {
    const excluded = new Set(out.fcNotIn);
    const narrowed = out.fcIn.filter((v) => !excluded.has(v));
    if (narrowed.length > 0) {
      out.fcIn = narrowed;
      delete out.fcNotIn;
    }
  }
  if (out.fsIn?.length && out.fsNotIn?.length) {
    const excluded = new Set(out.fsNotIn);
    const narrowed = out.fsIn.filter((v) => !excluded.has(v));
    if (narrowed.length > 0) {
      out.fsIn = narrowed;
      delete out.fsNotIn;
    }
  }

  if (ast.sortBy) {
    out.sortBy = ast.sortBy;
    out.sortOrder = ast.sortOrder ?? 'desc';
    appliedCount += 1;
  }
  if (ast.limit != null) {
    out.limit = ast.limit;
    appliedCount += 1;
  }

  // Anti-proxy safety: if zero valid DSL clauses/sorts/limits parsed, reject as unsupported
  if (appliedCount === 0) {
    return { viewTitle: '不支持的查询', unsupported: true };
  }

  // Deterministic "+" level invariant: prevent LLM from dropping/adding "+" vs user query
  if (userQuery && (out.levels?.length || out.levelMin || out.levelMax)) {
    const plusBases = new Set<string>();
    const plainBases = new Set<string>();
    for (const m of userQuery.matchAll(/(?<![\d.])(7|8|9|10|11|12|13|14)(?:\+|加)/g)) {
      plusBases.add(m[1]);
    }
    for (const m of userQuery.matchAll(/(?<![\d.])(7|8|9|10|11|12|13|14)(?![\d.+加%星])/g)) {
      plainBases.add(m[1]);
    }
    const reconcileLevel = (lv: string): string => {
      if (!lv.endsWith('+')) {
        if (plusBases.has(lv) && !plainBases.has(lv) && SCORE_VIEW_LEVEL_RANK.has(`${lv}+`)) {
          return `${lv}+`;
        }
      } else {
        const base = lv.slice(0, -1);
        if (plainBases.has(base) && !plusBases.has(base) && SCORE_VIEW_LEVEL_RANK.has(base)) {
          return base;
        }
      }
      return lv;
    };
    if (out.levels?.length) out.levels = [...new Set(out.levels.map(reconcileLevel))];
    if (out.levelMin) out.levelMin = reconcileLevel(out.levelMin);
    if (out.levelMax) out.levelMax = reconcileLevel(out.levelMax);
  }

  // Clean structural invariants (NOT ad-hoc regexes!)
  if ((out.levelMin || out.levelMax) && out.levels) {
    delete out.levels;
  }

  // Respectful post-confirmation canonicalization: if LLM explicitly placed a fuzzy
  // soft-hint's raw typo text into the SAME entity kind (e.g. "谱师=穿哥" when Stage 1
  // hinted 疑似谱师:川哥(原文"穿哥")), normalize the typo text to the suggested alias.
  if (userQuery && (out.charterQueries?.length || out.excludeCharterQueries?.length || out.artistQuery)) {
    const fuzzyHints = extractScoreViewEntityHints(userQuery).filter((h) => h.fuzzy);
    if (fuzzyHints.length > 0) {
      const charterTypoMap = new Map<string, string>();
      const artistTypoMap = new Map<string, string>();
      for (const h of fuzzyHints) {
        if (h.kind === 'charter') charterTypoMap.set(h.matchedText.toLowerCase(), h.value);
        if (h.kind === 'artist') artistTypoMap.set(h.matchedText.toLowerCase(), h.value);
      }
      if (out.charterQueries?.length && charterTypoMap.size > 0) {
        out.charterQueries = [
          ...new Set(out.charterQueries.map((q) => charterTypoMap.get(q.toLowerCase()) ?? q)),
        ];
      }
      if (out.excludeCharterQueries?.length && charterTypoMap.size > 0) {
        out.excludeCharterQueries = [
          ...new Set(out.excludeCharterQueries.map((q) => charterTypoMap.get(q.toLowerCase()) ?? q)),
        ];
      }
      if (out.artistQuery && artistTypoMap.has(out.artistQuery.toLowerCase())) {
        out.artistQuery = artistTypoMap.get(out.artistQuery.toLowerCase())!;
      }
    }
  }

  // Cross-field dictionary consistency between songQueries, charterQueries & artistQuery
  if (out.songQueries?.length) {
    const keptSongs: string[] = [];
    for (const sq of out.songQueries) {
      if (isKnownCharter(sq) && !isKnownArtist(sq)) {
        out.charterQueries = [...new Set([...(out.charterQueries ?? []), sq])].slice(
          0,
          SCORE_VIEW_TEXT_QUERY_MAX_ITEMS,
        );
      } else if (!out.artistQuery && isKnownArtist(sq) && !isKnownCharter(sq)) {
        out.artistQuery = sq;
      } else {
        keptSongs.push(sq);
      }
    }
    if (keptSongs.length > 0) out.songQueries = keptSongs;
    else delete out.songQueries;
  }
  if (out.artistQuery && isKnownCharter(out.artistQuery) && !isKnownArtist(out.artistQuery)) {
    out.charterQueries = [...new Set([...(out.charterQueries ?? []), out.artistQuery])].slice(
      0,
      SCORE_VIEW_TEXT_QUERY_MAX_ITEMS,
    );
    delete out.artistQuery;
  }
  if (out.charterQueries?.length && !out.artistQuery) {
    const keptCharters: string[] = [];
    let promotedArtist: string | undefined;
    for (const cq of out.charterQueries) {
      if (!promotedArtist && isKnownArtist(cq) && !isKnownCharter(cq)) {
        promotedArtist = cq;
      } else {
        keptCharters.push(cq);
      }
    }
    if (promotedArtist) {
      out.artistQuery = promotedArtist;
      if (keptCharters.length > 0) {
        out.charterQueries = keptCharters;
      } else {
        delete out.charterQueries;
      }
      if (keptCharters.length < 2) {
        delete out.charterMatchMode;
        if (out.charterCollab === true && !/(合作|合写|联名)/.test(userQuery)) {
          delete out.charterCollab;
        }
      }
    }
  }

  if (
    out.charterQueries &&
    out.charterQueries.length >= 2 &&
    out.charterCollab === true &&
    /(合作|合写|联名)/.test(userQuery)
  ) {
    out.charterMatchMode = 'all';
  }

  // "XXX的所有/全部" includes unplayed charts
  if (
    userQuery &&
    out.played === undefined &&
    out.includeUnplayed === undefined &&
    /(的所有|的全部|全曲|所有谱|全部谱)/.test(userQuery) &&
    (out.artistQuery || out.charterQueries?.length || out.songQueries?.length)
  ) {
    out.includeUnplayed = true;
  }

  // Exact decimal constant reconciliation:
  // If the user wrote a bare decimal constant (e.g. "2026 14.6", "2026 14+ 14.6") with NO
  // comparison words ("以上/大于/超过/起/>=" or "以下/小于/低于/<="), clamp one-sided LLM
  // drift (e.g. "定数>=14.6") back to exact constant equality (detailLevelMin === detailLevelMax).
  if (userQuery) {
    if (
      out.detailLevelMin !== undefined &&
      out.detailLevelMax === undefined &&
      !/(?:以上|及以上|高于|大于|超过|起|>=|>)/.test(userQuery) &&
      new RegExp(`(?<![\\d.])${out.detailLevelMin.toFixed(1).replace('.', '\\.')}(?![\\d.%分])`).test(
        userQuery,
      )
    ) {
      out.detailLevelMax = out.detailLevelMin;
    } else if (
      out.detailLevelMax !== undefined &&
      out.detailLevelMin === undefined &&
      !/(?:以下|及以下|低于|小于|不超过|<=|<)/.test(userQuery) &&
      new RegExp(`(?<![\\d.])${out.detailLevelMax.toFixed(1).replace('.', '\\.')}(?![\\d.%分])`).test(
        userQuery,
      )
    ) {
      out.detailLevelMin = out.detailLevelMax;
    }
  }

  // Version-color disambiguation: "紫代" (murasaki) / "白代" (milk) must not hallucinate Master / Re:Master
  // when the user never mentioned "紫谱"/"白谱"/"master"/"remaster".
  if (userQuery && out.difficulties?.length && out.musicVersions?.length) {
    let diffs = [...out.difficulties];
    if (
      out.musicVersions.includes('murasaki') &&
      diffs.includes('Master') &&
      /紫代/.test(userQuery) &&
      !/紫谱|master/i.test(userQuery)
    ) {
      diffs = diffs.filter((d) => d !== 'Master');
    }
    if (
      out.musicVersions.includes('milk') &&
      diffs.includes('Re:Master') &&
      /白代/.test(userQuery) &&
      !/白谱|re:?master/i.test(userQuery)
    ) {
      diffs = diffs.filter((d) => d !== 'Re:Master');
    }
    if (diffs.length > 0) out.difficulties = diffs;
    else delete out.difficulties;
  }

  // Overlap deduplication (exclude wins)
  const stripOverlaps = (
    incKey: 'musicVersions' | 'categories' | 'difficulties' | 'charterQueries',
    exKey: 'excludeMusicVersions' | 'excludeCategories' | 'excludeDifficulties' | 'excludeCharterQueries',
  ) => {
    const inc = out[incKey];
    const exc = out[exKey];
    if (!inc?.length || !exc?.length) return;
    const exSet = new Set(exc.map((v) => v.toLowerCase()));
    const kept = inc.filter((v) => !exSet.has(v.toLowerCase()));
    if (kept.length > 0) (out as Record<string, unknown>)[incKey] = kept;
    else delete out[incKey];
  };
  stripOverlaps('musicVersions', 'excludeMusicVersions');
  stripOverlaps('categories', 'excludeCategories');
  stripOverlaps('difficulties', 'excludeDifficulties');
  stripOverlaps('charterQueries', 'excludeCharterQueries');

  out.viewTitle = buildAutoScoreViewTitle(out);

  const validated = ScoreViewFilterSchema.safeParse(out);
  return validated.success
    ? validated.data
    : { viewTitle: '不支持的查询', unsupported: true };
}
