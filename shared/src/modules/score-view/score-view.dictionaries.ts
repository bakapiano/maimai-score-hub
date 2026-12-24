import type { ScoreViewDifficulty, ScoreViewPlate, ScoreViewPlateGoal } from './score-view.schema';

export const SCORE_VIEW_LEVEL_ORDER = [
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '7+',
  '8',
  '8+',
  '9',
  '9+',
  '10',
  '10+',
  '11',
  '11+',
  '12',
  '12+',
  '13',
  '13+',
  '14',
  '14+',
  '15',
] as const;

export const SCORE_VIEW_LEVEL_RANK: ReadonlyMap<string, number> = new Map(
  SCORE_VIEW_LEVEL_ORDER.map((lv, idx) => [lv, idx]),
);

export const SCORE_VIEW_LEGACY_VERSIONS: readonly string[] = [
  'maimai',
  'maimai+',
  'green',
  'green+',
  'orange',
  'orange+',
  'pink',
  'pink+',
  'murasaki',
  'murasaki+',
  'milk',
  'milk+',
  'finale',
];

export const SCORE_VIEW_CANONICAL_VERSIONS: ReadonlySet<string> = new Set([
  ...SCORE_VIEW_LEGACY_VERSIONS,
  '舞萌DX',
  '舞萌DX 2021',
  '舞萌DX 2022',
  '舞萌DX 2023',
  '舞萌DX 2024',
  '舞萌DX 2025',
  '舞萌DX 2026',
  '舞萌DX 2027',
]);

export const SCORE_VIEW_VERSION_ALIAS_MAP: Readonly<Record<string, readonly string[]>> = {
  maimai: ['maimai'],
  'maimai+': ['maimai+'],
  真: ['maimai', 'maimai+'],
  真代: ['maimai', 'maimai+'],
  green: ['green'],
  超: ['green'],
  超代: ['green'],
  'green+': ['green+'],
  檄: ['green+'],
  檄代: ['green+'],
  orange: ['orange'],
  橙: ['orange'],
  橙代: ['orange'],
  'orange+': ['orange+'],
  晓: ['orange+'],
  暁: ['orange+'],
  晓代: ['orange+'],
  暁代: ['orange+'],
  pink: ['pink'],
  桃: ['pink'],
  桃代: ['pink'],
  'pink+': ['pink+'],
  樱: ['pink+'],
  櫻: ['pink+'],
  樱代: ['pink+'],
  櫻代: ['pink+'],
  murasaki: ['murasaki'],
  紫: ['murasaki'],
  紫代: ['murasaki'],
  'murasaki+': ['murasaki+'],
  堇: ['murasaki+'],
  菫: ['murasaki+'],
  堇代: ['murasaki+'],
  菫代: ['murasaki+'],
  milk: ['milk'],
  白: ['milk'],
  白代: ['milk'],
  'milk+': ['milk+'],
  雪: ['milk+'],
  雪代: ['milk+'],
  finale: ['finale'],
  辉: ['finale'],
  輝: ['finale'],
  辉代: ['finale'],
  輝代: ['finale'],
  舞: SCORE_VIEW_LEGACY_VERSIONS,
  舞代: SCORE_VIEW_LEGACY_VERSIONS,
  旧框: SCORE_VIEW_LEGACY_VERSIONS,
  旧代: SCORE_VIEW_LEGACY_VERSIONS,
  舞萌DX: ['舞萌DX'],
  dx: ['舞萌DX'],
  dx代: ['舞萌DX'],
  初dx: ['舞萌DX'],
  熊: ['舞萌DX'],
  华: ['舞萌DX'],
  華: ['舞萌DX'],
  熊代: ['舞萌DX'],
  华代: ['舞萌DX'],
  熊华代: ['舞萌DX'],
  熊華代: ['舞萌DX'],
  '舞萌DX 2021': ['舞萌DX 2021'],
  splash: ['舞萌DX 2021'],
  'splash+': ['舞萌DX 2021'],
  爽: ['舞萌DX 2021'],
  煌: ['舞萌DX 2021'],
  爽代: ['舞萌DX 2021'],
  煌代: ['舞萌DX 2021'],
  爽煌代: ['舞萌DX 2021'],
  '2021': ['舞萌DX 2021'],
  '21代': ['舞萌DX 2021'],
  '舞萌DX 2022': ['舞萌DX 2022'],
  universe: ['舞萌DX 2022'],
  'universe+': ['舞萌DX 2022'],
  宙: ['舞萌DX 2022'],
  星: ['舞萌DX 2022'],
  宙代: ['舞萌DX 2022'],
  星代: ['舞萌DX 2022'],
  宙星代: ['舞萌DX 2022'],
  '2022': ['舞萌DX 2022'],
  '22代': ['舞萌DX 2022'],
  '舞萌DX 2023': ['舞萌DX 2023'],
  festival: ['舞萌DX 2023'],
  'festival+': ['舞萌DX 2023'],
  祭: ['舞萌DX 2023'],
  祝: ['舞萌DX 2023'],
  祭代: ['舞萌DX 2023'],
  祝代: ['舞萌DX 2023'],
  祭祝代: ['舞萌DX 2023'],
  '2023': ['舞萌DX 2023'],
  '23代': ['舞萌DX 2023'],
  '舞萌DX 2024': ['舞萌DX 2024'],
  buddies: ['舞萌DX 2024'],
  'buddies+': ['舞萌DX 2024'],
  双: ['舞萌DX 2024'],
  宴: ['舞萌DX 2024'],
  双代: ['舞萌DX 2024'],
  宴代: ['舞萌DX 2024'],
  双宴代: ['舞萌DX 2024'],
  '2024': ['舞萌DX 2024'],
  '24代': ['舞萌DX 2024'],
  '舞萌DX 2025': ['舞萌DX 2025'],
  prism: ['舞萌DX 2025'],
  'prism+': ['舞萌DX 2025'],
  镜: ['舞萌DX 2025'],
  镜代: ['舞萌DX 2025'],
  '2025': ['舞萌DX 2025'],
  '25代': ['舞萌DX 2025'],
  '舞萌DX 2026': ['舞萌DX 2026'],
  circle: ['舞萌DX 2026'],
  彩: ['舞萌DX 2026'],
  彩代: ['舞萌DX 2026'],
  '2026': ['舞萌DX 2026'],
  '26代': ['舞萌DX 2026'],
  '舞萌DX 2027': ['舞萌DX 2027'],
  '2027': ['舞萌DX 2027'],
  '27代': ['舞萌DX 2027'],
};

export function normalizeScoreViewMusicVersions(arr: unknown): string[] | undefined {
  if (!Array.isArray(arr)) return undefined;
  const out = new Set<string>();
  for (const raw of arr) {
    const k = String(raw ?? '').trim();
    if (!k) continue;
    const stripped = k.replace(/(代|版本|版|年)$/, '').trim();
    const mapped =
      SCORE_VIEW_VERSION_ALIAS_MAP[k] ??
      SCORE_VIEW_VERSION_ALIAS_MAP[k.toLowerCase()] ??
      SCORE_VIEW_VERSION_ALIAS_MAP[stripped] ??
      SCORE_VIEW_VERSION_ALIAS_MAP[stripped.toLowerCase()];
    if (mapped) {
      for (const v of mapped) out.add(v);
    } else if (SCORE_VIEW_CANONICAL_VERSIONS.has(k)) {
      out.add(k);
    } else if (SCORE_VIEW_CANONICAL_VERSIONS.has(stripped)) {
      out.add(stripped);
    }
  }
  return out.size > 0 ? [...out] : undefined;
}

export type CharterAliasEntry = {
  canonical: string;
  aliases: readonly string[];
  matchPatterns: readonly string[];
};

export const CHARTER_ALIASES: readonly CharterAliasEntry[] = [
  {
    canonical: 'はっぴー',
    aliases: ['はっぴー', '狗哥', 'happy', '哈皮', '哈皮狗', '快乐', '绿风犬三郎', '緑風犬三郎', '原田ひろゆき'],
    matchPatterns: ['はっぴー', 'Happy', 'はぴネコ', 'シチミッピー', 'たかなっぴー', '鳩ホルぴー', 'はっぴー星人', '緑風 犬三郎', '原田ひろゆき', 'Luxiいぬ', 'チャンとはっぴー'],
  },
  {
    canonical: 'Jack',
    aliases: ['jack', '杰克'],
    matchPatterns: ['Jack', 'jacK', 'JAQ', 'JacQ', '“H”ack'],
  },
  {
    canonical: 'サファ太',
    aliases: ['サファ太', '沙发太', '傻法太', 'safata', 'safari'],
    matchPatterns: ['サファ太', 'さふぁた', 'Safari', 'SaFaRi', 'Safata', 'safaTAmago', 'Safazhel', '鳩サファzhel', 'SΛFΛRI', 'ボコ太', 'サぴぴぴぴちネファ太太太太コ', 'Safata.Hz', 'Safata.GHz', 'SAFARi☆CAT'],
  },
  {
    canonical: '某S氏',
    aliases: ['某S氏', '某s氏', '某s', 'S氏', 's氏'],
    matchPatterns: ['某S氏'],
  },
  {
    canonical: 'mai-Star',
    aliases: ['mai-Star', 'maistar', 'mai-star', '麦星', 'maister'],
    matchPatterns: ['mai-Star'],
  },
  {
    canonical: '小鳥遊さん',
    aliases: ['小鳥遊さん', '小鸟游', '鸟游', 'takanashi', '凤凰', 'phoenix', 'phinex', '菲尼克斯'],
    matchPatterns: ['小鳥遊', 'Phoenix', 'phoenix', 'たかなっぴー', '小鳥遊チミ'],
  },
  {
    canonical: '鳩ホルダー',
    aliases: ['鳩ホルダー', '鸽子', '鸠', 'dove', '鸽子夹', '鸠夹'],
    matchPatterns: ['鳩ホルダー', 'The Dove', 'DOVE', '鳩サファzhel', '鳩ホルぴー', 'カマボコホルダー'],
  },
  {
    canonical: 'Luxizhel',
    aliases: ['Luxizhel', 'luxi', 'luxizhel', 'luxihe', '泸溪河', '卢西', '小卢'],
    matchPatterns: ['Luxizhel', 'BELiZHEL', 'LuxiHertz', 'Luxiいぬ', 'Safazhel', '鳩サファzhel'],
  },
  {
    canonical: '譜面-100号',
    aliases: ['譜面-100号', '谱面-100号', '100号', '一百号', '100'],
    matchPatterns: ['譜面-100号', '100号'],
  },
  {
    canonical: '翠楼屋',
    aliases: ['翠楼屋', '翠楼五', '翠师父', '老翠'],
    matchPatterns: ['翠楼屋'],
  },
  {
    canonical: 'ロシェ@ペンギン',
    aliases: ['ロシェ@ペンギン', '企鹅', '罗谢', 'roche', 'penguin'],
    matchPatterns: ['ロシェ', 'ペンギン', 'RΦCHER', 'ものくロシェ'],
  },
  {
    canonical: 'ニャイン',
    aliases: ['ニャイン', '喵因', 'nyain', '九'],
    matchPatterns: ['ニャイン'],
  },
  {
    canonical: 'シチミヘルツ',
    aliases: ['シチミヘルツ', '73', '7.3', '七味', '七味赫兹', '7.3hz', '7.3ghz', '超七味', 'shichimi'],
    matchPatterns: ['シチミヘルツ', '7.3Hz', '7.3GHz', '7.3連発', '七味星人', '超七味星人', 'シチミッピー', 'しちみりこりす', 'SHICHIMI', '小鳥遊チミ', 'あまくちヘルツ', 'LuxiHertz', 'Safata.Hz', 'Safata.GHz'],
  },
  {
    canonical: '隅田川星人',
    aliases: ['隅田川星人', '川哥', '肥萌', '隅田川', '星人', '外星人', 'alien'],
    matchPatterns: ['隅田川星人', 'The ALiEN', '隅田川華火大会', 'はっぴー星人', '七味星人', '超七味星人'],
  },
  {
    canonical: 'rioN',
    aliases: ['rioN', 'rion', '里昂'],
    matchPatterns: ['rioN'],
  },
  {
    canonical: 'ぴちネコ',
    aliases: ['ぴちネコ', '桃猫', '桃子猫', '皮奇猫', 'pichineko'],
    matchPatterns: ['ぴちネコ', 'はぴネコ', 'SHICHIMI☆CAT', 'SAFARi☆CAT', 'サぴぴぴぴちネファ太太太太コ'],
  },
  {
    canonical: '華火職人',
    aliases: ['華火職人', '华火职人', '烟花', '烟花职人', '花火', '华火', 'hanabi'],
    matchPatterns: ['華火職人', 'HAN∀BI', '隅田川華火大会', '7.3連発華火'],
  },
  {
    canonical: 'アマリリス',
    aliases: ['アマリリス', '朱顶红', '孤挺花', 'amaryllis'],
    matchPatterns: ['アマリリス'],
  },
  {
    canonical: '玉子豆腐',
    aliases: ['玉子豆腐', '豆腐', '鸡蛋豆腐'],
    matchPatterns: ['玉子豆腐', 'safaTAmago'],
  },
  {
    canonical: 'じゃこレモン',
    aliases: ['じゃこレモン', '柠檬', '小鱼柠檬', 'lemon'],
    matchPatterns: ['じゃこレモン', '僕の檸檬本当上手'],
  },
  {
    canonical: 'チャン@DP皆伝',
    aliases: ['チャン@DP皆伝', 'DP皆传', 'dp皆传', 'chan', '酱'],
    matchPatterns: ['チャン@DP皆伝', 'チャンとはっぴー'],
  },
  {
    canonical: 'みそかつ侍',
    aliases: ['みそかつ侍', '猪排', '味噌猪排', '猪排武士'],
    matchPatterns: ['みそかつ侍'],
  },
  {
    canonical: 'すきやき奉行',
    aliases: ['すきやき奉行', '寿喜烧', 'sukiyaki'],
    matchPatterns: ['すきやき奉行', 'Sukiyaki'],
  },
];

export const SOLO_CHARTER_OVERRIDES: ReadonlySet<string> = new Set([
  'サファ太 vs -zone- safari',
  'サファ太 vs. safari vs. さふぁた',
  'サファ太 vs. safari vs. saf vs. モリモリさふぁた',
  '小鳥遊さん fused with phoenix',
  'はっぴー respects for 某s氏',
  'サファ太 respects for 小鳥遊さん',
  'チェシャ猫とハートのジャック',
]);

export const TEAM_COLLAB_EXACT: ReadonlySet<string> = new Set([
  'maimai team',
  'maimai fumen all-stars',
  'ゲキ*チュウマイ fumen team',
  '譜面ボーイズからの挑戦状',
  'みんなでマイマイマー',
  '舞舞10年ズ ～ファイナル～',
  'いぬっくまとボコっくま',
  'pandora paradoxxx',
  'pandora boxxx',
]);

export function detectIsCollabCharter(charterStr: string | null | undefined): boolean {
  const raw = String(charterStr ?? '').trim();
  if (!raw || raw === '-') return false;
  const n = raw.normalize('NFKC').toLowerCase();
  if (SOLO_CHARTER_OVERRIDES.has(n)) return false;
  if (TEAM_COLLAB_EXACT.has(n)) return true;

  let matchedCount = 0;
  for (const entry of CHARTER_ALIASES) {
    if (entry.matchPatterns.some((p) => n.includes(p.normalize('NFKC').toLowerCase()))) {
      matchedCount += 1;
      if (matchedCount >= 2) return true;
    }
  }
  if (/\bvs\.?\b|\bwith\b|&|\+|×|\/|とはっぴー|と\s*はっぴー|コラボ|合作|合同/i.test(n)) {
    return true;
  }
  if (raw.includes('ﾚよ†ょ')) return true;
  return false;
}

export type SongCollectionEntry = {
  id: string;
  name: string;
  aliases: readonly string[];
  musicIds: readonly string[];
};

export const SONG_COLLECTIONS: readonly SongCollectionEntry[] = [
  {
    id: 'pandora_boxxx',
    name: '潘盒曲 (PANDORA BOXXX)',
    aliases: ['潘盒', '潘盒曲', 'pandora_boxxx', 'pandora boxxx', 'pandoraboxxx'],
    musicIds: ['799', '803', '812', '820', '825', '833', '834'],
  },
  {
    id: 'kaleidxscope_doors',
    name: '万花筒门曲 (KALEIDXSCOPE)',
    aliases: ['门曲', 'x门曲', '万花筒门曲', '万花筒曲', '所有门曲', '全部门曲', 'kaleidxscope_doors', 'kaleidxscope'],
    musicIds: ['11740', '11745', '11749', '11753', '11809', '11814', '11818', '1819', '11820'],
  },
  {
    id: 'kop_final',
    name: 'KoP 决胜曲 (日服+国际服)',
    aliases: ['kop', 'kop曲', 'kop决胜曲', 'kop决赛曲', 'kop决胜', 'kop决赛', 'kop_final', 'king of performai'],
    musicIds: ['11106', '11222', '11374', '11523', '11663', '11753', '11686', '11752'],
  },
  {
    id: 'kop_jp_final',
    name: 'KoP 日服决胜曲',
    aliases: ['日服kop', '日服kop决胜曲', '日服kop决赛曲', 'kop_jp_final'],
    musicIds: ['11106', '11222', '11374', '11523', '11663', '11753'],
  },
  {
    id: 'kop_intl_final',
    name: 'KoP 国际服决胜曲',
    aliases: ['国际服kop', '国际服kop决胜曲', '国际服kop决赛曲', 'kop_intl_final'],
    musicIds: ['11686', '11752'],
  },
  {
    id: 'door_blue',
    name: '蓝门曲',
    aliases: ['蓝门', '蓝门曲', '青门', '青门曲'],
    musicIds: ['11740'],
  },
  {
    id: 'door_white',
    name: '白门曲',
    aliases: ['白门', '白门曲'],
    musicIds: ['11745'],
  },
  {
    id: 'door_purple',
    name: '紫门曲',
    aliases: ['紫门', '紫门曲'],
    musicIds: ['11749'],
  },
  {
    id: 'door_black',
    name: '黑门曲',
    aliases: ['黑门', '黑门曲'],
    musicIds: ['11753'],
  },
  {
    id: 'door_yellow',
    name: '黄门曲',
    aliases: ['黄门', '黄门曲'],
    musicIds: ['11809'],
  },
  {
    id: 'door_red',
    name: '红门曲',
    aliases: ['红门', '红门曲', '赤门', '赤门曲'],
    musicIds: ['11814'],
  },
  {
    id: 'door_prism',
    name: '棱镜塔曲',
    aliases: ['棱镜塔', '棱镜塔曲', '棱镜门', '棱镜门曲'],
    musicIds: ['11818'],
  },
  {
    id: 'door_hope',
    name: '希望之门曲',
    aliases: ['希望之门', '希望之门曲', '希望门', '希望门曲'],
    musicIds: ['1819'],
  },
  {
    id: 'door_final',
    name: '最终门曲 (万花筒终曲)',
    aliases: ['最终门', '最终门曲', '万花筒终曲', '终门', '终门曲'],
    musicIds: ['11820'],
  },
];

export const SONG_COLLECTION_MAP: ReadonlyMap<string, SongCollectionEntry> = new Map(
  SONG_COLLECTIONS.map((c) => [c.id, c]),
);

export function normalizeScoreViewPlate(rawPlate: unknown): ScoreViewPlate | undefined {
  if (!rawPlate) return undefined;
  let name =
    typeof rawPlate === 'string'
      ? rawPlate.trim()
      : typeof rawPlate === 'object' && rawPlate !== null && 'name' in rawPlate
        ? String((rawPlate as { name?: unknown }).name ?? '').trim()
        : '';
  if (!name) return undefined;

  let confirmOnly =
    typeof rawPlate === 'object' &&
    rawPlate !== null &&
    'confirmOnly' in rawPlate &&
    typeof (rawPlate as { confirmOnly?: unknown }).confirmOnly === 'boolean'
      ? Boolean((rawPlate as { confirmOnly?: boolean }).confirmOnly)
      : false;

  if (/确认$|確認$/.test(name)) {
    name = name.replace(/确认$|確認$/, '').trim();
    confirmOnly = true;
  }

  const rawRemaining =
    typeof rawPlate === 'object' &&
    rawPlate !== null &&
    'remaining' in rawPlate &&
    typeof (rawPlate as { remaining?: unknown }).remaining === 'boolean'
      ? Boolean((rawPlate as { remaining?: boolean }).remaining)
      : undefined;
  const remaining = rawRemaining !== undefined ? rawRemaining : confirmOnly ? true : undefined;

  if (name === '霸者' || name === '覇者') {
    const difficulties: ScoreViewDifficulty[] = confirmOnly
      ? ['Master', 'Re:Master']
      : ['Basic', 'Advanced', 'Expert', 'Master', 'Re:Master'];
    return {
      name: confirmOnly ? '霸者确认' : '霸者',
      ...(remaining !== undefined ? { remaining } : {}),
      ...(confirmOnly ? { confirmOnly: true } : {}),
      versions: [...SCORE_VIEW_LEGACY_VERSIONS],
      chartTypes: ['STANDARD'],
      difficulties,
      excludeMusicIds: ['70'],
      goal: 'clear',
    };
  }

  const m =
    /^(真|超|檄|橙|晓|暁|桃|樱|櫻|紫|堇|菫|白|雪|辉|輝|舞|熊|华|華|爽|煌|宙|星|祭|祝|双|宴|镜|彩)(将|极|極|神|舞舞)$/.exec(
      name.replace(/牌$/, ''),
    );
  if (!m) return undefined;

  const verChar = m[1];
  const goalChar = m[2];
  const versions = SCORE_VIEW_VERSION_ALIAS_MAP[verChar];
  if (!versions) return undefined;

  const isMaiAll = verChar === '舞';
  const isLegacy = versions.every((v) => SCORE_VIEW_LEGACY_VERSIONS.includes(v));
  const goalMap: Record<string, ScoreViewPlateGoal> = {
    将: 'jiang',
    极: 'ji',
    極: 'ji',
    神: 'shen',
    舞舞: 'wuwu',
  };
  const baseName = `${verChar}${goalChar === '極' ? '极' : goalChar}`;
  const difficulties: ScoreViewDifficulty[] = confirmOnly
    ? isMaiAll
      ? ['Master', 'Re:Master']
      : ['Master']
    : isMaiAll
      ? ['Basic', 'Advanced', 'Expert', 'Master', 'Re:Master']
      : ['Basic', 'Advanced', 'Expert', 'Master'];

  return {
    name: confirmOnly ? `${baseName}确认` : baseName,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(confirmOnly ? { confirmOnly: true } : {}),
    versions: [...versions],
    ...(isLegacy ? { chartTypes: ['STANDARD'] } : {}),
    difficulties,
    ...(isMaiAll || verChar === '真' ? { excludeMusicIds: ['70'] } : {}),
    goal: goalMap[goalChar],
  };
}

export type ArtistAliasEntry = {
  canonical: string;
  aliases: readonly string[];
  matchPatterns: readonly string[];
  /** When true, short Latin patterns use ASCII word-boundary matching (e.g. "xi" won't match "Dixie"). */
  wordBoundary?: boolean;
};

/**
 * Curated CN maimai / rhythm-game artist alias table.
 * Maintained alongside CHARTER_ALIASES so nicknames like "飒飒酷热", "山茶花", "tpz", "暴走P"
 * resolve deterministically to exact catalog artist strings.
 */
export const ARTIST_ALIASES: readonly ArtistAliasEntry[] = [
  {
    canonical: 'sasakure.UK',
    aliases: ['飒飒酷热', '萨萨酷热', 'sasa', 'sasakure', 'tj.hangneil', '有形兰佩洛'],
    matchPatterns: ['sasakure.uk', 'tj.hangneil'],
  },
  {
    canonical: 't+pazolite',
    aliases: ['tpz', '提皮子', '皮总', 'pazolite', 't+p'],
    matchPatterns: ['t+pazolite'],
  },
  {
    canonical: 'かめりあ',
    aliases: ['camellia', '山茶花', '茶花', '卡梅利亚', '卡梅莉亚'],
    matchPatterns: ['かめりあ', 'camellia'],
  },
  {
    canonical: '削除',
    aliases: ['sakuzyo', '削老师'],
    matchPatterns: ['削除', 'sakuzyo'],
  },
  {
    canonical: 'DECO*27',
    aliases: ['deco27', 'deco', '凸27'],
    matchPatterns: ['deco*27', 'deco27'],
  },
  {
    canonical: 'cosMo＠暴走P',
    aliases: ['暴走p', 'cosmo', '暴走'],
    matchPatterns: ['cosmo＠暴走', 'cosmo@暴走', 'cosmo vs'],
  },
  {
    canonical: 'USAO',
    aliases: ['乌萨奥', '乌萨奇'],
    matchPatterns: ['usao'],
  },
  {
    canonical: 'Laur',
    aliases: ['劳尔', '老二'],
    matchPatterns: ['laur'],
  },
  {
    canonical: 'Team Grimoire',
    aliases: ['魔导书', 'grimoire'],
    matchPatterns: ['team grimoire', 'project grimoire'],
  },
  {
    canonical: 'LeaF',
    aliases: ['叶子', 'leaf'],
    matchPatterns: ['leaf'],
    wordBoundary: true,
  },
  {
    canonical: 'xi',
    aliases: ['xi'],
    matchPatterns: ['xi'],
    wordBoundary: true,
  },
  {
    canonical: '打打だいず',
    aliases: ['打打大豆', '打打', '大豆', 'dada'],
    matchPatterns: ['打打だいず'],
  },
  {
    canonical: '黒魔',
    aliases: ['黑魔', 'kuroma'],
    matchPatterns: ['黒魔', '黑魔'],
  },
  {
    canonical: '光吉猛修',
    aliases: ['光吉', '世嘉歌王'],
    matchPatterns: ['光吉猛修'],
  },
  {
    canonical: 'ビートまりお',
    aliases: ['beatmario', '马里奥', '魔理沙爹', 'cool&create'],
    matchPatterns: ['ビートまりお', 'beatmario', 'cool&create', 'cool＆create'],
  },
  {
    canonical: 'ピノキオピー',
    aliases: ['匹诺曹p', '匹诺曹', 'pinocchiop'],
    matchPatterns: ['ピノキオピー', 'pinocchiop'],
  },
  {
    canonical: 'ナユタン星人',
    aliases: ['那由他星人', '外星人', 'nayutalien'],
    matchPatterns: ['ナユタン星人'],
  },
  {
    canonical: 'ハチ',
    aliases: ['米津玄师', '八爷', 'hachi'],
    matchPatterns: ['ハチ', '米津玄師'],
  },
  {
    canonical: 'wowaka',
    aliases: ['现实逃避p'],
    matchPatterns: ['wowaka'],
  },
  {
    canonical: 'じん',
    aliases: ['自然之敌p', '自然之敌'],
    matchPatterns: ['じん'],
  },
  {
    canonical: '森羅万象',
    aliases: ['森罗万象'],
    matchPatterns: ['森羅万象'],
  },
  {
    canonical: '豚乙女',
    aliases: ['猪乙女'],
    matchPatterns: ['豚乙女'],
  },
  {
    canonical: '幽閉サテライト',
    aliases: ['幽闭星光', '幽闭'],
    matchPatterns: ['幽閉サテライト'],
  },
  {
    canonical: 'REDALiCE',
    aliases: ['红爱丽丝', '红爱'],
    matchPatterns: ['redalice'],
  },
  {
    canonical: 'Massive New Krew',
    aliases: ['mnk'],
    matchPatterns: ['massive new krew'],
  },
  {
    canonical: 'Kobaryo',
    aliases: ['小巴', '小林'],
    matchPatterns: ['kobaryo'],
  },
  {
    canonical: 'Sampling Masters MEGA',
    aliases: ['细江慎治', 'mega'],
    matchPatterns: ['sampling masters mega'],
  },
  {
    canonical: 'モリモリあつし',
    aliases: ['森森', 'morimori'],
    matchPatterns: ['モリモリあつし'],
  },
  {
    canonical: 'Cranky',
    aliases: ['克兰基'],
    matchPatterns: ['cranky'],
  },
  {
    canonical: 'P*Light',
    aliases: ['plight', 'p灯'],
    matchPatterns: ['p*light'],
  },
  {
    canonical: 'Feryquitous',
    aliases: ['fery'],
    matchPatterns: ['feryquitous'],
  },
  {
    canonical: 'Silentroom',
    aliases: ['静室'],
    matchPatterns: ['silentroom'],
  },
  {
    canonical: 'みきとP',
    aliases: ['mikito', 'mikitop'],
    matchPatterns: ['みきとp'],
  },
  {
    canonical: 'いよわ',
    aliases: ['iyowa'],
    matchPatterns: ['いよわ'],
  },
  {
    canonical: 'Kanaria',
    aliases: ['金丝雀'],
    matchPatterns: ['kanaria'],
  },
  {
    canonical: '大国奏音',
    aliases: ['大國奏音', '大国'],
    matchPatterns: ['大国奏音', '大國奏音'],
  },
  {
    canonical: '立秋',
    aliases: ['立秋'],
    matchPatterns: ['立秋'],
  },
  {
    canonical: '水野健治',
    aliases: ['水野'],
    matchPatterns: ['水野健治'],
  },
  {
    canonical: 'ああああ',
    aliases: ['aaaa', '四个a'],
    matchPatterns: ['ああああ'],
  },
  {
    canonical: 'Orangestar',
    aliases: ['蜜柑星', '橘星'],
    matchPatterns: ['orangestar'],
  },
];

export function calcDxStars(dxPercent: number | null | undefined): number | null {
  if (dxPercent == null || !Number.isFinite(dxPercent)) return null;
  if (dxPercent >= 97) return 5;
  if (dxPercent >= 95) return 4;
  if (dxPercent >= 93) return 3;
  if (dxPercent >= 90) return 2;
  if (dxPercent >= 85) return 1;
  return 0;
}

export type ChartNotesBreakdown = {
  tapCount: number;
  holdCount: number;
  slideCount: number;
  touchCount: number;
  breakCount: number;
  totalNotes: number;
};

export function parseChartNotesBreakdown(rawNotes: unknown): ChartNotesBreakdown {
  const arr = Array.isArray(rawNotes)
    ? rawNotes
    : rawNotes &&
        typeof rawNotes === 'object' &&
        'notes' in rawNotes &&
        Array.isArray((rawNotes as { notes?: unknown }).notes)
      ? (rawNotes as { notes: unknown[] }).notes
      : null;

  if (!arr || arr.length === 0) {
    return {
      tapCount: 0,
      holdCount: 0,
      slideCount: 0,
      touchCount: 0,
      breakCount: 0,
      totalNotes: 0,
    };
  }

  const nums = arr.map((n) => Number(n) || 0);
  if (nums.length >= 5) {
    const [tapCount, holdCount, slideCount, touchCount, breakCount] = nums;
    return {
      tapCount,
      holdCount,
      slideCount,
      touchCount,
      breakCount,
      totalNotes: tapCount + holdCount + slideCount + touchCount + breakCount,
    };
  }

  const [tapCount = 0, holdCount = 0, slideCount = 0, breakCount = 0] = nums;
  return {
    tapCount,
    holdCount,
    slideCount,
    touchCount: 0,
    breakCount,
    totalNotes: tapCount + holdCount + slideCount + breakCount,
  };
}
