import {
  ARTIST_ALIASES,
  CHARTER_ALIASES,
  normalizeScoreViewMusicVersions,
  normalizeScoreViewPlate,
  SCORE_VIEW_LEVEL_RANK,
  SONG_COLLECTIONS,
} from './score-view.dictionaries';
import {
  SCORE_VIEW_FC_STATUSES,
  SCORE_VIEW_FS_STATUSES,
  SCORE_VIEW_SORT_KEYS,
  SCORE_VIEW_TEXT_QUERY_MAX_ITEMS,
  SCORE_VIEW_TEXT_QUERY_MAX_LEN,
  SCORE_VIEW_VIEW_TITLE_MAX_LEN,
  ScoreViewFilterSchema,
  SharedScoreViewPayloadSchema,
  type ScoreViewChartType,
  type ScoreViewDifficulty,
  type ScoreViewFcStatus,
  type ScoreViewFilter,
  type ScoreViewFsStatus,
  type ScoreViewSortBy,
  type SharedScoreViewPayload,
} from './score-view.schema';

const VALID_FC_SET = new Set<string>(SCORE_VIEW_FC_STATUSES);
const VALID_FS_SET = new Set<string>(SCORE_VIEW_FS_STATUSES);
const VALID_SORT_SET = new Set<string>(SCORE_VIEW_SORT_KEYS);

const DIFF_ALIAS_MAP: Readonly<Record<string, ScoreViewDifficulty>> = {
  basic: 'Basic',
  绿: 'Basic',
  绿谱: 'Basic',
  绿铺: 'Basic',
  advanced: 'Advanced',
  黄: 'Advanced',
  黄谱: 'Advanced',
  黄铺: 'Advanced',
  expert: 'Expert',
  红: 'Expert',
  红谱: 'Expert',
  红铺: 'Expert',
  master: 'Master',
  紫: 'Master',
  紫谱: 'Master',
  紫铺: 'Master',
  're:master': 'Re:Master',
  remaster: 'Re:Master',
  白: 'Re:Master',
  白谱: 'Re:Master',
  白铺: 'Re:Master',
  utage: 'Utage',
  宴: 'Utage',
  宴谱: 'Utage',
  宴铺: 'Utage',
};

/**
 * Normalize high-frequency Chinese IME homophone typos before caching / LLM parsing
 * (e.g. "白铺" -> "白谱", "铺师" -> "谱师", "铺面" -> "谱面", "鸟叫/鸟家" -> "鸟加").
 */
export function normalizeScoreViewUserQuery(rawQuery: string): string {
  return rawQuery
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/(绿|黄|红|紫|白|宴|合作|单人|独写|标准|旧框|新框|dx)[铺普]/gi, '$1谱')
    .replace(/摆[谱铺普]/g, '白谱')
    .replace(/字[谱铺普]/g, '紫谱')
    .replace(/[铺普]面/g, '谱面')
    .replace(/[铺普]师/g, '谱师')
    .replace(/写的[铺普]/g, '写的谱')
    .replace(/倒叙/g, '倒序')
    .replace(/确任/g, '确认')
    .replace(/鸟(叫|家)/g, '鸟加')
    .replace(/(?<![a-z])niao\s*jia[o]?(?![a-z])/gi, '鸟加');
}

const TYPE_ALIAS_MAP: Readonly<Record<string, ScoreViewChartType>> = {
  standard: 'STANDARD',
  std: 'STANDARD',
  st: 'STANDARD',
  标准: 'STANDARD',
  标准谱: 'STANDARD',
  旧框: 'STANDARD',
  dx: 'DX',
  dx谱: 'DX',
  新框: 'DX',
};

const RESCUABLE_COLLECTION_TERMS = new Set([
  '潘盒',
  '潘盒曲',
  'pandora boxxx',
  '门曲',
  'x门曲',
  '万花筒门曲',
  '万花筒曲',
  '所有门曲',
  '全部门曲',
  'kop',
  'kop曲',
  'kop决胜曲',
  'kop决赛曲',
  'kop决胜',
  'kop决赛',
  '日服kop',
  '日服kop决胜曲',
  '国际服kop',
  '国际服kop决胜曲',
]);

function normalizeSingleLineText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/[\r\n\t]+/g, ' ').trim();
  if (!cleaned) return undefined;
  return [...cleaned].slice(0, maxLen).join('');
}

function normalizeCollections(arr: unknown): string[] | undefined {
  if (!Array.isArray(arr)) return undefined;
  const out = new Set<string>();
  for (const rawVal of arr) {
    const k = String(rawVal ?? '').trim().toLowerCase();
    if (!k) continue;
    const hit = SONG_COLLECTIONS.find(
      (c) =>
        c.id.toLowerCase() === k ||
        c.name.toLowerCase() === k ||
        c.aliases.some((a) => a.toLowerCase() === k),
    );
    if (hit) out.add(hit.id);
  }
  return out.size > 0 ? [...out] : undefined;
}

/**
 * Deterministic sanitizer & anti-proxy hardener for LLM-emitted filter JSON.
 * Guarantees strict enum/range compliance, rescues common 4B/8B cross-field swaps,
 * strips all payload fields when `unsupported: true`, and caps free-text lengths.
 */
export function sanitizeScoreViewFilter(
  rawInput: unknown,
  userQuery = '',
): ScoreViewFilter {
  if (!rawInput || typeof rawInput !== 'object') {
    return { viewTitle: '不支持的查询', unsupported: true };
  }
  const raw = rawInput as Record<string, unknown>;

  if (Boolean(raw.unsupported)) {
    return { viewTitle: '不支持的查询', unsupported: true };
  }

  const explicitTitle = normalizeSingleLineText(
    raw.viewTitle,
    SCORE_VIEW_VIEW_TITLE_MAX_LEN,
  );
  const out: ScoreViewFilter = {
    viewTitle: explicitTitle ?? '自定义视图',
    unsupported: false,
  };

  const pickTextArr = (key: string, maxItems: number, maxLen: number): string[] | undefined => {
    const val = raw[key];
    if (!Array.isArray(val)) return undefined;
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of val) {
      const text = normalizeSingleLineText(item, maxLen);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      list.push(text);
      if (list.length >= maxItems) break;
    }
    return list.length > 0 ? list : undefined;
  };

  const pickNum = (key: keyof ScoreViewFilter, min: number, max: number) => {
    const v = raw[key as string];
    if (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max) {
      (out as Record<string, unknown>)[key as string] = v;
    }
  };

  const pickInt = (key: keyof ScoreViewFilter, min: number, max: number) => {
    const v = raw[key as string];
    if (typeof v === 'number' && Number.isFinite(v)) {
      const iv = Math.round(v);
      if (iv >= min && iv <= max) {
        (out as Record<string, unknown>)[key as string] = iv;
      }
    }
  };

  // Song queries + collections
  const songQueries = pickTextArr(
    'songQueries',
    SCORE_VIEW_TEXT_QUERY_MAX_ITEMS,
    SCORE_VIEW_TEXT_QUERY_MAX_LEN,
  );
  if (songQueries) out.songQueries = songQueries;
  const legacyTitle = normalizeSingleLineText(raw.titleQuery, SCORE_VIEW_TEXT_QUERY_MAX_LEN);
  if (legacyTitle) {
    const merged = new Set(out.songQueries ?? []);
    if (merged.size < SCORE_VIEW_TEXT_QUERY_MAX_ITEMS) merged.add(legacyTitle);
    out.songQueries = [...merged];
  }

  const normCols = normalizeCollections(raw.collections);
  if (normCols) out.collections = normCols;

  if (out.songQueries?.length) {
    const colIds = new Set(out.collections ?? []);
    const keptSongs: string[] = [];
    for (const sq of out.songQueries) {
      if (RESCUABLE_COLLECTION_TERMS.has(sq.toLowerCase())) {
        const hit = normalizeCollections([sq]);
        if (hit) hit.forEach((id) => colIds.add(id));
      } else {
        keptSongs.push(sq);
      }
    }
    if (colIds.size > 0) out.collections = [...colIds];
    if (keptSongs.length > 0) out.songQueries = keptSongs;
    else delete out.songQueries;
  }

  if (!out.collections?.length && !out.songQueries?.length && userQuery) {
    const uq = userQuery.toLowerCase();
    if (/日服\s*kop/.test(uq)) out.collections = ['kop_jp_final'];
    else if (/国际服\s*kop/.test(uq)) out.collections = ['kop_intl_final'];
    else if (/\bkop\b|kop曲|kop决胜|kop决赛|kop没|kop未|kop紫|kop白/.test(uq)) {
      out.collections = ['kop_final'];
    } else if (/潘盒/.test(uq)) {
      out.collections = ['pandora_boxxx'];
    } else if (/万花筒门曲|所有门曲|全部门曲/.test(uq)) {
      out.collections = ['kaleidxscope_doors'];
    }
  }

  if (typeof raw.played === 'boolean') out.played = raw.played;
  if (typeof raw.includeUnplayed === 'boolean') out.includeUnplayed = raw.includeUnplayed;
  if (
    userQuery &&
    out.played === undefined &&
    /(没打过|未游玩|没碰过|没玩过)/.test(userQuery) &&
    !/(包括|含|加上|连同)/.test(userQuery)
  ) {
    out.played = false;
    delete out.includeUnplayed;
  }

  const rawPlate =
    raw.plate &&
    typeof raw.plate === 'object' &&
    raw.confirmOnly === true &&
    /确认|確認/.test(userQuery)
      ? { ...(raw.plate as Record<string, unknown>), confirmOnly: true }
      : raw.plate;
  const plate = normalizeScoreViewPlate(rawPlate);
  if (plate) out.plate = plate;

  // Levels & decimal detailLevel rescue (e.g. levels: ["14.9"] or levelMin: "13.6" -> detailLevelMin/Max)
  const rawLevelsList: unknown[] = [
    ...(Array.isArray(raw.levels) ? raw.levels : []),
    ...(raw.level != null ? [raw.level] : []),
  ];
  const rescuedDecimals: number[] = [];
  if (rawLevelsList.length > 0) {
    const validLevels: string[] = [];
    for (const v of rawLevelsList) {
      const s = String(v ?? '').trim();
      if (SCORE_VIEW_LEVEL_RANK.has(s)) {
        if (!validLevels.includes(s)) validLevels.push(s);
      } else if (/^\d{1,2}\.\d$/.test(s)) {
        const n = Number(s);
        if (Number.isFinite(n) && n >= 1 && n <= 16) rescuedDecimals.push(n);
      }
    }
    if (validLevels.length > 0) out.levels = validLevels;
  }
  const parseLevelBound = (rawVal: unknown): { level?: string; detail?: number } => {
    if (rawVal == null) return {};
    const s = String(rawVal).trim();
    if (SCORE_VIEW_LEVEL_RANK.has(s)) return { level: s };
    if (/^\d{1,2}\.\d$/.test(s)) {
      const n = Number(s);
      if (Number.isFinite(n) && n >= 1 && n <= 16) return { detail: n };
    }
    return {};
  };
  const minBound = parseLevelBound(raw.levelMin);
  const maxBound = parseLevelBound(raw.levelMax);
  if (minBound.level) out.levelMin = minBound.level;
  if (maxBound.level) out.levelMax = maxBound.level;
  if (minBound.detail != null && raw.detailLevelMin == null) out.detailLevelMin = minBound.detail;
  if (maxBound.detail != null && raw.detailLevelMax == null) out.detailLevelMax = maxBound.detail;
  if (rescuedDecimals.length > 0 && raw.detailLevelMin == null && raw.detailLevelMax == null) {
    const sorted = [...new Set(rescuedDecimals)].sort((a, b) => a - b);
    if (sorted.length >= 2) {
      out.detailLevelMin = sorted[0];
      out.detailLevelMax = sorted[sorted.length - 1];
    } else {
      const n = sorted[0];
      const hasMinWord = /以上|及以上|≥|>=|大于|高于|超过/.test(userQuery);
      const hasMaxWord = /以下|及以下|≤|<=|小于|低于|不到/.test(userQuery);
      if (hasMinWord && !hasMaxWord) {
        out.detailLevelMin = n;
      } else if (hasMaxWord && !hasMinWord) {
        out.detailLevelMax = n;
      } else {
        out.detailLevelMin = n;
        out.detailLevelMax = n;
      }
    }
  }
  if ((out.levelMin || out.levelMax) && out.levels) {
    delete out.levels;
  }
  // If LLM emitted single-sided levelMin without levelMax, and user wrote no level-specific range/bound word
  // (e.g. "14没鸟的", "旧歌里物量超过1000的14紫谱" where "超过" belongs to notes, not level), convert back to exact `levels`.
  const hasLevelRangeExpr =
    /(?:7|8|9|10|11|12|13|14|15)(?:\+|加)?\s*(?:以上|及以上|以下|及以下|起|到|~|～|-|至)|(?:高于|低于|大于|小于|超过|≥|≤|>=|<=)\s*(?:7|8|9|10|11|12|13|14|15)(?:\+|加)?(?![\d.%星])/.test(
      userQuery,
    );
  if (
    userQuery &&
    out.levelMin &&
    !out.levelMax &&
    !out.levels?.length &&
    !hasLevelRangeExpr
  ) {
    out.levels = [out.levelMin];
    delete out.levelMin;
  }

  // Deterministic "+" level guard: prevent LLM from dropping/adding "+" (e.g. "14+" vs "14", "13+" vs "13", "14+3星的")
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
    if (out.levels?.length) {
      out.levels = [...new Set(out.levels.map(reconcileLevel))];
    }
    if (out.levelMin) {
      out.levelMin = reconcileLevel(out.levelMin);
    }
    if (out.levelMax) {
      out.levelMax = reconcileLevel(out.levelMax);
    }
  }

  pickNum('detailLevelMin', 1, 16);
  pickNum('detailLevelMax', 1, 16);
  // If user asked an exact decimal constant (e.g. "13.8没鸟的") with no range words and LLM only emitted detailLevelMin, mirror to detailLevelMax
  if (
    userQuery &&
    out.detailLevelMin != null &&
    out.detailLevelMax == null &&
    !/以上|及以上|以下|及以下|≥|≤|>|<|~|～|到|-|至|超过|高于|低于/.test(userQuery)
  ) {
    out.detailLevelMax = out.detailLevelMin;
  }

  // Cross-field rescue between difficulties and chartTypes (plus singular key tolerance)
  const diffsSet = new Set<ScoreViewDifficulty>();
  const typesSet = new Set<ScoreViewChartType>();
  for (const rawVal of [
    ...(Array.isArray(raw.difficulties) ? raw.difficulties : []),
    ...(raw.difficulty != null ? (Array.isArray(raw.difficulty) ? raw.difficulty : [raw.difficulty]) : []),
    ...(Array.isArray(raw.chartTypes) ? raw.chartTypes : []),
    ...(raw.chartType != null ? (Array.isArray(raw.chartType) ? raw.chartType : [raw.chartType]) : []),
  ]) {
    const k = String(rawVal ?? '').trim().toLowerCase();
    if (DIFF_ALIAS_MAP[k]) diffsSet.add(DIFF_ALIAS_MAP[k]);
    else if (TYPE_ALIAS_MAP[k]) typesSet.add(TYPE_ALIAS_MAP[k]);
  }
  // Rescue "DX"/"STANDARD" accidentally emitted inside musicVersions
  if (Array.isArray(raw.musicVersions)) {
    for (const v of raw.musicVersions) {
      const k = String(v ?? '').trim().toLowerCase();
      if (TYPE_ALIAS_MAP[k]) typesSet.add(TYPE_ALIAS_MAP[k]);
    }
  }
  if (userQuery && typesSet.size === 0) {
    if (/(?:dx谱|新框)/i.test(userQuery) && !/(?:旧框|标准谱)/.test(userQuery)) {
      typesSet.add('DX');
    } else if (/(?:标准谱|旧框(?:谱|1|2|3|4|5|6|7|8|9))/i.test(userQuery) && !/dx谱/i.test(userQuery)) {
      typesSet.add('STANDARD');
    }
  }
  if (diffsSet.size > 0) out.difficulties = [...diffsSet];
  if (typesSet.size > 0) out.chartTypes = [...typesSet];

  const exDiffsSet = new Set<ScoreViewDifficulty>();
  for (const rawVal of Array.isArray(raw.excludeDifficulties) ? raw.excludeDifficulties : []) {
    const k = String(rawVal ?? '').trim().toLowerCase();
    if (DIFF_ALIAS_MAP[k]) exDiffsSet.add(DIFF_ALIAS_MAP[k]);
  }

  // Deterministic Chinese explicit difficulty guard ("绿谱/黄谱/红谱/紫谱/白谱/宴谱")
  // Prevents LLM from dropping or swapping explicit difficulties (e.g. "辉将剩下的紫谱" or "辉将剩下的红谱" -> Expert)
  if (userQuery) {
    const EXPLICIT_DIFF_WORDS: ReadonlyArray<[string, ScoreViewDifficulty]> = [
      ['绿谱', 'Basic'],
      ['黄谱', 'Advanced'],
      ['红谱', 'Expert'],
      ['紫谱', 'Master'],
      ['白谱', 'Re:Master'],
      ['宴谱', 'Utage'],
    ];
    const queryIncDiffs: ScoreViewDifficulty[] = [];
    const queryExDiffs: ScoreViewDifficulty[] = [];
    for (const [word, diff] of EXPLICIT_DIFF_WORDS) {
      const idx = userQuery.indexOf(word);
      if (idx === -1) continue;
      const before = userQuery.slice(Math.max(0, idx - 6), idx);
      if (/(除了?|不要|不含|排除|非|别要|去掉)$/.test(before.trim())) {
        queryExDiffs.push(diff);
      } else {
        queryIncDiffs.push(diff);
      }
    }
    if (queryIncDiffs.length > 0) {
      // Exact explicit Chinese difficulty words override LLM guesses (e.g. "红谱" mis-parsed as Master)
      out.difficulties = [...new Set(queryIncDiffs)];
    }
    if (queryExDiffs.length > 0) {
      for (const d of queryExDiffs) exDiffsSet.add(d);
    }
  }
  if (exDiffsSet.size > 0) out.excludeDifficulties = [...exDiffsSet];

  const categories = pickTextArr('categories', 10, 40);
  if (categories) out.categories = categories;
  const exCategories = pickTextArr('excludeCategories', 10, 40);
  if (exCategories) out.excludeCategories = exCategories;

  const normVers = normalizeScoreViewMusicVersions(raw.musicVersions);
  if (normVers) out.musicVersions = normVers;
  const normExVers = normalizeScoreViewMusicVersions(raw.excludeMusicVersions);
  if (normExVers) out.excludeMusicVersions = normExVers;

  // Cross-field rescue between fcIn/fsIn and fcNotIn/fsNotIn
  const rescueStatus = (
    inKeys: readonly [string, string],
    fcKey: 'fcIn' | 'fcNotIn',
    fsKey: 'fsIn' | 'fsNotIn',
  ) => {
    const fcSet = new Set<ScoreViewFcStatus>();
    const fsSet = new Set<ScoreViewFsStatus>();
    for (const srcKey of inKeys) {
      const arr = raw[srcKey];
      if (!Array.isArray(arr)) continue;
      for (const v of arr) {
        const lv = String(v ?? '').trim().toLowerCase().replace('+', 'p');
        if (lv === 'none') {
          if (srcKey.startsWith('fc')) fcSet.add('none');
          else fsSet.add('none');
        } else if (VALID_FC_SET.has(lv)) {
          fcSet.add(lv as ScoreViewFcStatus);
        } else if (VALID_FS_SET.has(lv)) {
          fsSet.add(lv as ScoreViewFsStatus);
        }
      }
    }
    if (fcSet.size > 0) out[fcKey] = [...fcSet];
    if (fsSet.size > 0) out[fsKey] = [...fsSet];
  };
  rescueStatus(['fcIn', 'fsIn'], 'fcIn', 'fsIn');
  rescueStatus(['fcNotIn', 'fsNotIn'], 'fcNotIn', 'fsNotIn');
  // Canonicalize fcNotIn containing all 4 FC grades -> fcIn:["none"]
  if (
    !out.fcIn?.length &&
    out.fcNotIn &&
    ['fc', 'fcp', 'ap', 'app'].every((g) => out.fcNotIn!.includes(g as ScoreViewFcStatus))
  ) {
    out.fcIn = ['none'];
    delete out.fcNotIn;
  }
  if (
    userQuery &&
    !out.fcIn?.length &&
    out.fcNotIn?.length === 1 &&
    out.fcNotIn[0] === 'fc' &&
    /(没|未|无)\s*(fc|全连)/i.test(userQuery)
  ) {
    out.fcIn = ['none'];
    delete out.fcNotIn;
  }
  // Affirmative "已FC / FC了" accidentally emitted as fcIn:["fc"] -> fcNotIn:["none"]
  if (
    userQuery &&
    out.fcIn?.length === 1 &&
    out.fcIn[0] === 'fc' &&
    /(已\s*fc|fc\s*了|全连了)/i.test(userQuery) &&
    !/(仅\s*fc|只有\s*fc|没\s*fc\+|未\s*fc\+)/i.test(userQuery)
  ) {
    out.fcNotIn = ['none'];
    delete out.fcIn;
  }
  if (
    userQuery &&
    !out.fsIn?.length &&
    out.fsNotIn?.length === 1 &&
    out.fsNotIn[0] === 'fs' &&
    /(没|未|无)\s*fs/i.test(userQuery)
  ) {
    out.fsIn = ['none'];
    delete out.fsNotIn;
  }

  pickNum('scoreMin', 0, 101.5);
  pickNum('scoreMax', 0, 101.5);
  pickNum('scoreMaxExclusive', 0, 101.5);

  // Deterministic guard for "鸟加/鸟+/SSS+" vs "没鸟加/没鸟" & exact "SS" (99.0 vs 99.5)
  if (userQuery && !out.plate) {
    const cleanedForBird = userQuery.replace(/小鸟游/g, '');
    const hasNoBirdPlus = /(没|未|不到|不够)\s*(鸟\+|鸟加|sss\+)/i.test(cleanedForBird);
    const hasBirdPlus = !hasNoBirdPlus && !/差一点/.test(cleanedForBird) && /(鸟\+|鸟加|sss\+)/i.test(cleanedForBird);
    const hasNoBird = !hasNoBirdPlus && /(没|未|不到|不够)\s*(鸟|sss)(?![+加])/i.test(cleanedForBird);
    const hasAffBird =
      !hasNoBirdPlus &&
      !hasBirdPlus &&
      !hasNoBird &&
      !/差一点/.test(cleanedForBird) &&
      /(已鸟|鸟了|拿鸟|鸟过|已\s*sss(?![+加]))/i.test(cleanedForBird);
    if (hasNoBirdPlus && out.scoreMaxExclusive == null) {
      out.scoreMaxExclusive = 100.5;
    } else if (hasBirdPlus && out.scoreMin == null) {
      out.scoreMin = 100.5;
      // Strip hallucinated fcIn:["fcp","ap","app"] when user never mentioned fc/ap
      if (out.fcIn?.includes('fcp') && !/(fc|ap|全连)/i.test(cleanedForBird)) {
        delete out.fcIn;
      }
    } else if (hasNoBird && out.scoreMaxExclusive == null) {
      out.scoreMaxExclusive = 100;
    } else if (hasAffBird && out.scoreMin == null) {
      out.scoreMin = 100;
    }

    // "差一点鸟加/鸟+" should be [100, 100.5) sorted desc, not [99.5, 100.5)
    if (/差一点\s*(鸟\+|鸟加|sss\+)/i.test(cleanedForBird)) {
      if (out.scoreMin == null || out.scoreMin < 100) out.scoreMin = 100;
      if (out.scoreMaxExclusive == null) out.scoreMaxExclusive = 100.5;
      if (!out.sortBy) {
        out.sortBy = 'score';
        out.sortOrder = 'desc';
      }
    }

    // Affirmative SS+ / SS lower bound when user combines e.g. "13+ ss+没鸟的" and LLM omitted scoreMin
    if (
      out.scoreMin == null &&
      !/(没|未|不到|不够)\s*ss(\+|加)/i.test(cleanedForBird) &&
      /(?<![a-z])ss(\+|加)/i.test(cleanedForBird)
    ) {
      out.scoreMin = 99.5;
    } else if (
      out.scoreMin == null &&
      !/(没|未|不到|不够)\s*ss(?![a-z+加])/i.test(cleanedForBird) &&
      /(?<![a-z])ss(?![a-z+加])/i.test(cleanedForBird)
    ) {
      out.scoreMin = 99;
    }

    // Exact "SS" (not SS+ / SSS) accidentally mapped to 99.5 -> fix to 99
    if (
      out.scoreMin === 99.5 &&
      /(?<![a-z])ss(?![a-z+加])/i.test(cleanedForBird) &&
      !/ss(\+|加)|99\.5|差一点/i.test(cleanedForBird)
    ) {
      out.scoreMin = 99;
    }
  }
  pickInt('dxStarsMin', 0, 5);
  pickInt('dxStarsMax', 0, 5);
  // Affirmative "N星的" (e.g. "14+四星的", "14+3星的") accidentally emitted as dxStarsMax -> flip to dxStarsMin
  if (
    userQuery &&
    out.dxStarsMin == null &&
    out.dxStarsMax != null &&
    out.dxStarsMax >= 1 &&
    !/(没|未|不到|不够|以下|及以下|小于|低于|≤|<=|<|0星|零星)/.test(userQuery)
  ) {
    out.dxStarsMin = out.dxStarsMax;
    delete out.dxStarsMax;
  }
  pickNum('dxPercentMin', 0, 100);
  pickNum('dxPercentMax', 0, 100);
  if (typeof raw.isNew === 'boolean') out.isNew = raw.isNew;
  if (userQuery && out.isNew === undefined) {
    const mentionsNew = /(新歌|b15)/i.test(userQuery);
    const mentionsOld = /(旧歌|b35)/i.test(userQuery);
    if (mentionsNew && !mentionsOld) out.isNew = true;
    else if (mentionsOld && !mentionsNew) out.isNew = false;
  }
  pickNum('bpmMin', 1, 1000);
  pickNum('bpmMax', 1, 1000);
  pickInt('playCountMin', 0, 100000);
  pickInt('playCountMax', 0, 100000);
  pickNum('ratingMin', 1, 1000);
  pickNum('ratingMax', 1, 1000);
  pickInt('totalNotesMin', 1, 10000);
  pickInt('totalNotesMax', 1, 10000);
  pickInt('tapCountMin', 0, 10000);
  pickInt('tapCountMax', 0, 10000);
  pickInt('holdCountMin', 0, 10000);
  pickInt('holdCountMax', 0, 10000);
  pickInt('slideCountMin', 0, 10000);
  pickInt('slideCountMax', 0, 10000);
  pickInt('touchCountMin', 0, 10000);
  pickInt('touchCountMax', 0, 10000);
  pickInt('breakCountMin', 0, 10000);
  pickInt('breakCountMax', 0, 10000);

  const charterQueries = pickTextArr(
    'charterQueries',
    SCORE_VIEW_TEXT_QUERY_MAX_ITEMS,
    SCORE_VIEW_TEXT_QUERY_MAX_LEN,
  );
  if (charterQueries) out.charterQueries = charterQueries;
  const legacyCharter = normalizeSingleLineText(raw.charterQuery, SCORE_VIEW_TEXT_QUERY_MAX_LEN);
  if (legacyCharter) {
    const merged = new Set(out.charterQueries ?? []);
    if (merged.size < SCORE_VIEW_TEXT_QUERY_MAX_ITEMS) merged.add(legacyCharter);
    out.charterQueries = [...merged];
  }
  const exCharterQueries = pickTextArr(
    'excludeCharterQueries',
    SCORE_VIEW_TEXT_QUERY_MAX_ITEMS,
    SCORE_VIEW_TEXT_QUERY_MAX_LEN,
  );
  if (exCharterQueries) out.excludeCharterQueries = exCharterQueries;

  if (typeof raw.charterCollab === 'boolean') out.charterCollab = raw.charterCollab;
  if (userQuery && out.charterCollab === undefined) {
    if (/(自己写的|单人谱|独写|非合作谱)/.test(userQuery)) {
      out.charterCollab = false;
    } else if (/(合作谱|合写|联名)/.test(userQuery)) {
      out.charterCollab = true;
    }
  }
  if (
    (raw.charterMatchMode === 'all' || raw.charterMatchMode === 'any') &&
    (out.charterQueries?.length ?? 0) >= 2
  ) {
    out.charterMatchMode = raw.charterMatchMode;
    if (out.charterMatchMode === 'all' && out.charterCollab === undefined) {
      out.charterCollab = true;
    }
  }

  const artistQuery = normalizeSingleLineText(raw.artistQuery, SCORE_VIEW_TEXT_QUERY_MAX_LEN);
  if (artistQuery) out.artistQuery = artistQuery;

  const isKnownArtistName = (name: string): boolean => {
    const k = name.trim().toLowerCase();
    return ARTIST_ALIASES.some(
      (a) =>
        a.canonical.toLowerCase() === k ||
        a.aliases.some((al) => al.toLowerCase() === k),
    );
  };
  const isKnownCharterName = (name: string): boolean => {
    const k = name.trim().toLowerCase();
    return CHARTER_ALIASES.some(
      (c) =>
        c.canonical.toLowerCase() === k ||
        c.aliases.some((al) => al.toLowerCase() === k),
    );
  };

  // Cross-field rescue: known charter accidentally placed in artistQuery (e.g. "川哥的所有紫谱")
  if (out.artistQuery && isKnownCharterName(out.artistQuery) && !isKnownArtistName(out.artistQuery)) {
    const merged = new Set(out.charterQueries ?? []);
    if (merged.size < SCORE_VIEW_TEXT_QUERY_MAX_ITEMS) merged.add(out.artistQuery);
    out.charterQueries = [...merged];
    delete out.artistQuery;
  }

  // Promote songQueries -> charterQueries or artistQuery when LLM put a known charter/artist into songQueries
  if (out.songQueries?.length === 1) {
    const single = out.songQueries[0];
    if (isKnownCharterName(single) && !isKnownArtistName(single)) {
      const merged = new Set(out.charterQueries ?? []);
      if (merged.size < SCORE_VIEW_TEXT_QUERY_MAX_ITEMS) merged.add(single);
      out.charterQueries = [...merged];
      delete out.songQueries;
    } else if (!out.artistQuery && isKnownArtistName(single)) {
      out.artistQuery = single;
      delete out.songQueries;
    }
  }

  // "XXX的所有紫谱 / 全部曲目" should include unplayed charts so user sees the full set
  if (
    userQuery &&
    out.played === undefined &&
    out.includeUnplayed === undefined &&
    /(的所有|的全部|全曲|所有谱|全部谱)/.test(userQuery) &&
    (out.artistQuery || out.charterQueries?.length || out.songQueries?.length)
  ) {
    out.includeUnplayed = true;
  }

  // Overlap deduplication (keep exclude when same item appears in both)
  const stripOverlaps = (
    incKey: 'musicVersions' | 'categories' | 'difficulties' | 'charterQueries',
    exKey: 'excludeMusicVersions' | 'excludeCategories' | 'excludeDifficulties' | 'excludeCharterQueries',
  ) => {
    const inc = out[incKey];
    const exc = out[exKey];
    if (!inc?.length || !exc?.length) return;
    const exSet = new Set(exc.map((v) => v.toLowerCase()));
    const kept = inc.filter((v) => !exSet.has(v.toLowerCase()));
    if (kept.length > 0) {
      (out as Record<string, unknown>)[incKey] = kept;
    } else {
      delete out[incKey];
    }
  };
  stripOverlaps('musicVersions', 'excludeMusicVersions');
  stripOverlaps('categories', 'excludeCategories');
  stripOverlaps('difficulties', 'excludeDifficulties');
  stripOverlaps('charterQueries', 'excludeCharterQueries');

  if (typeof raw.sortBy === 'string' && VALID_SORT_SET.has(raw.sortBy)) {
    out.sortBy = raw.sortBy as ScoreViewSortBy;
  }
  if (raw.sortOrder === 'asc' || raw.sortOrder === 'desc') {
    out.sortOrder = raw.sortOrder;
  }
  if (userQuery && !out.sortBy) {
    if (/(最难|难度最高|定数最高)/.test(userQuery)) {
      out.sortBy = 'detailLevel';
      out.sortOrder = 'desc';
    } else if (/(最简单|最容易|难度最低|定数最低)/.test(userQuery)) {
      out.sortBy = 'detailLevel';
      out.sortOrder = 'asc';
    }
  }
  if (typeof raw.limit === 'number' && Number.isInteger(raw.limit) && raw.limit > 0) {
    out.limit = Math.min(raw.limit, 500);
  }

  // Guard against LLM hallucinating detailLevelMin/Max when user only asked to sort by detailLevel (no numeric constant in query)
  if (
    userQuery &&
    out.sortBy === 'detailLevel' &&
    (out.detailLevelMin != null || out.detailLevelMax != null) &&
    !/\d+(?:\.\d+)?/.test(userQuery)
  ) {
    delete out.detailLevelMin;
    delete out.detailLevelMax;
  }

  // If user specified decimal detailLevel bounds without naming a nominal level (e.g. "14.6以上的紫谱"),
  // strip redundant LLM-guessed `levels` (like ["14+"]) so 15.0 charts aren't accidentally excluded.
  if (
    userQuery &&
    out.levels?.length &&
    (out.detailLevelMin != null || out.detailLevelMax != null)
  ) {
    const hasNominalToken = /(?<![\d.])(7|8|9|10|11|12|13|14|15)(\+|加)?(?![\d.%星])/.test(
      userQuery,
    );
    if (!hasNominalToken) {
      delete out.levels;
    }
  }

  // Guard against LLM emitting plate.remaining=false when user didn't ask for "已完成/已拿/打完"
  if (
    userQuery &&
    out.plate?.remaining === false &&
    !/(已完成|已拿|已打完|打完的|已过|完成的|拿到的)/.test(userQuery)
  ) {
    delete out.plate.remaining;
  }

  if (!explicitTitle) {
    out.viewTitle = buildAutoScoreViewTitle(out);
  }

  const parsed = ScoreViewFilterSchema.safeParse(out);
  return parsed.success
    ? parsed.data
    : { viewTitle: '不支持的查询', unsupported: true };
}

const DIFF_SHORT_NAME: Readonly<Record<ScoreViewDifficulty, string>> = {
  Basic: '绿谱',
  Advanced: '黄谱',
  Expert: '红谱',
  Master: '紫谱',
  'Re:Master': '白谱',
  Utage: '宴谱',
};

export function buildAutoScoreViewTitle(f: ScoreViewFilter): string {
  const parts: string[] = [];
  if (f.plate) {
    const suffix =
      f.plate.confirmOnly
        ? ''
        : f.plate.remaining === true
          ? '剩余'
          : f.plate.remaining === false
            ? '已完成'
            : '';
    parts.push(`${f.plate.name}${suffix}`);
  }
  if (f.collections?.length) {
    const names = f.collections.map(
      (id) => SONG_COLLECTIONS.find((c) => c.id === id)?.name.split(' ')[0] ?? id,
    );
    parts.push(names.slice(0, 2).join('/'));
  }
  if (f.songQueries?.length) {
    parts.push(f.songQueries.slice(0, 2).join(' & '));
  }
  if (f.artistQuery) {
    parts.push(f.artistQuery);
  }
  if (f.charterQueries?.length) {
    const collab =
      f.charterCollab === true ? '合作' : f.charterCollab === false ? '独写' : '';
    parts.push(`${f.charterQueries.slice(0, 2).join('/')}${collab}`);
  }
  if (f.musicVersions?.length && !f.plate) {
    parts.push(f.musicVersions.length >= 10 ? '旧框' : f.musicVersions.slice(0, 2).join('/'));
  } else if (f.excludeMusicVersions?.length) {
    parts.push(`除${f.excludeMusicVersions.slice(0, 2).join('/')}`);
  }
  if (f.levels?.length) {
    parts.push(f.levels.slice(0, 2).join('/'));
  } else if (f.levelMin && f.levelMax) {
    parts.push(`${f.levelMin}~${f.levelMax}`);
  } else if (f.levelMin) {
    parts.push(`${f.levelMin}及以上`);
  } else if (f.levelMax) {
    parts.push(`${f.levelMax}及以下`);
  } else if (f.detailLevelMin != null || f.detailLevelMax != null) {
    if (f.detailLevelMin != null && f.detailLevelMax != null) {
      parts.push(
        f.detailLevelMin === f.detailLevelMax
          ? `${f.detailLevelMin}`
          : `${f.detailLevelMin}~${f.detailLevelMax}`,
      );
    } else if (f.detailLevelMin != null) {
      parts.push(`≥${f.detailLevelMin}`);
    } else if (f.detailLevelMax != null) {
      parts.push(`≤${f.detailLevelMax}`);
    }
  }
  if (f.difficulties?.length) {
    parts.push(f.difficulties.map((d) => DIFF_SHORT_NAME[d] ?? d).join('/'));
  } else if (f.excludeDifficulties?.length) {
    parts.push(`除${f.excludeDifficulties.map((d) => DIFF_SHORT_NAME[d] ?? d).join('/')}`);
  }
  if (f.isNew === true) parts.push('新歌');
  else if (f.isNew === false) parts.push('旧歌');
  if (f.scoreMaxExclusive === 100) parts.push('未鸟');
  else if (f.scoreMaxExclusive === 100.5) parts.push('未鸟+');
  else if (f.scoreMin === 100) parts.push('已鸟');
  else if (f.scoreMin === 100.5) parts.push('鸟+');
  else if (f.scoreMin === 101) parts.push('理论值');
  else if (f.scoreMin != null) parts.push(`≥${f.scoreMin}%`);
  else if (f.scoreMax != null) parts.push(`≤${f.scoreMax}%`);
  if (f.fcIn?.includes('none')) parts.push('未FC');
  else if (f.fcIn?.includes('ap')) parts.push('AP');
  else if (f.fcIn?.includes('app')) parts.push('AP+');
  if (f.dxStarsMin != null) parts.push(`★${f.dxStarsMin}+`);
  if (f.played === false) parts.push('未游玩');
  if (f.limit) parts.push(`Top ${f.limit}`);

  const joined = parts.filter(Boolean).join(' ').trim();
  if (!joined) return '自定义视图';
  return [...joined].slice(0, SCORE_VIEW_VIEW_TITLE_MAX_LEN).join('');
}

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function bytesToBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triple >> 18) & 63];
    out += BASE64_ALPHABET[(triple >> 12) & 63];
    if (i + 1 < bytes.length) out += BASE64_ALPHABET[(triple >> 6) & 63];
    if (i + 2 < bytes.length) out += BASE64_ALPHABET[triple & 63];
  }
  return out;
}

function base64UrlToBytes(input: string): Uint8Array | null {
  try {
    const clean = input.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const out: number[] = [];
    let buffer = 0;
    let bits = 0;
    for (let i = 0; i < clean.length; i += 1) {
      const val = BASE64_ALPHABET.indexOf(clean[i]);
      if (val < 0) return null;
      buffer = (buffer << 6) | val;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        out.push((buffer >> bits) & 0xff);
      }
    }
    return new Uint8Array(out);
  } catch {
    return null;
  }
}

export function encodeScoreViewShareParam(payload: SharedScoreViewPayload): string {
  const checked = SharedScoreViewPayloadSchema.parse(payload);
  const json = JSON.stringify(checked);
  const bytes = new TextEncoder().encode(json);
  return bytesToBase64Url(bytes);
}

export function decodeScoreViewShareParam(encoded: string): SharedScoreViewPayload | null {
  if (!encoded || encoded.length > 4096) return null;
  const bytes = base64UrlToBytes(encoded.trim());
  if (!bytes) return null;
  try {
    const json = new TextDecoder().decode(bytes);
    const raw = JSON.parse(json) as unknown;
    const parsed = SharedScoreViewPayloadSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
