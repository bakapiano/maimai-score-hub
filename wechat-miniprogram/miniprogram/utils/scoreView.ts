import { EnrichedScoreItem, MusicChartPayload, MusicRow } from './types'

export type ScoreViewDifficulty =
  | 'Basic'
  | 'Advanced'
  | 'Expert'
  | 'Master'
  | 'Re:Master'
  | 'Utage'

export type ScoreViewChartType = 'STANDARD' | 'DX'
export type ScoreViewFcStatus = 'none' | 'fc' | 'fcp' | 'ap' | 'app'
export type ScoreViewFsStatus = 'none' | 'fs' | 'fsp' | 'fdx' | 'fdxp'
export type ScoreViewPlateGoal = 'clear' | 'jiang' | 'ji' | 'shen' | 'wuwu'

export type ScoreViewSortBy =
  | 'score'
  | 'detailLevel'
  | 'rating'
  | 'dxScore'
  | 'dxPercent'
  | 'dxStars'
  | 'playCount'
  | 'bpm'
  | 'title'
  | 'totalNotes'
  | 'tapCount'
  | 'holdCount'
  | 'slideCount'
  | 'touchCount'
  | 'breakCount'

export type ScoreViewSortOrder = 'asc' | 'desc'

export interface ScoreViewPlate {
  name: string
  remaining?: boolean
  confirmOnly?: boolean
  versions: string[]
  chartTypes?: ScoreViewChartType[]
  difficulties: ScoreViewDifficulty[]
  excludeMusicIds?: string[]
  goal: ScoreViewPlateGoal
}

export interface ScoreViewFilter {
  viewTitle?: string
  unsupported?: boolean
  songQueries?: string[]
  collections?: string[]
  played?: boolean
  includeUnplayed?: boolean
  plate?: ScoreViewPlate
  levels?: string[]
  levelMin?: string
  levelMax?: string
  detailLevelMin?: number
  detailLevelMax?: number
  difficulties?: ScoreViewDifficulty[]
  excludeDifficulties?: ScoreViewDifficulty[]
  chartTypes?: ScoreViewChartType[]
  categories?: string[]
  excludeCategories?: string[]
  musicVersions?: string[]
  excludeMusicVersions?: string[]
  scoreMin?: number
  scoreMax?: number
  scoreMaxExclusive?: number
  dxStarsMin?: number
  dxStarsMax?: number
  dxPercentMin?: number
  dxPercentMax?: number
  fcIn?: ScoreViewFcStatus[]
  fcNotIn?: ScoreViewFcStatus[]
  fsIn?: ScoreViewFsStatus[]
  fsNotIn?: ScoreViewFsStatus[]
  isNew?: boolean
  bpmMin?: number
  bpmMax?: number
  playCountMin?: number
  playCountMax?: number
  ratingMin?: number
  ratingMax?: number
  totalNotesMin?: number
  totalNotesMax?: number
  tapCountMin?: number
  tapCountMax?: number
  holdCountMin?: number
  holdCountMax?: number
  slideCountMin?: number
  slideCountMax?: number
  touchCountMin?: number
  touchCountMax?: number
  breakCountMin?: number
  breakCountMax?: number
  charterQueries?: string[]
  excludeCharterQueries?: string[]
  charterCollab?: boolean
  charterMatchMode?: 'any' | 'all'
  artistQuery?: string
  sortBy?: ScoreViewSortBy
  sortOrder?: ScoreViewSortOrder
  limit?: number
}

export interface FilterChipDescriptor {
  key: keyof ScoreViewFilter
  label: string
  isExclude: boolean
}

export interface ScoreViewEvalRow {
  key: string
  musicId: string
  title: string
  artist: string
  normArtist: string
  category: string
  version: string
  bpm: number | null
  isNew: boolean
  chartIndex: number
  difficulty: ScoreViewDifficulty
  chartType: ScoreViewChartType
  level: string | null
  detailLevel: number | null
  charter: string
  normCharter: string
  isCollabCharter: boolean
  tapCount: number
  holdCount: number
  slideCount: number
  touchCount: number
  breakCount: number
  totalNotes: number
  maxDxScore: number
  played: boolean
  score: number | null
  dxScore: number
  dxPercent: number | null
  dxStars: number | null
  fc: ScoreViewFcStatus
  fs: ScoreViewFsStatus
  rating: number
  playCount: number | null
  item: EnrichedScoreItem
}

export interface ResolvedAliasInfo {
  query: string
  canonical: string | null
  patterns: string[]
  wordBoundary?: boolean
}

export interface ScoreViewEvaluationResult {
  items: EnrichedScoreItem[]
  totalBeforeLimit: number
  chips: FilterChipDescriptor[]
}

export const DIFFICULTY_BY_INDEX: Record<number, ScoreViewDifficulty> = {
  0: 'Basic',
  1: 'Advanced',
  2: 'Expert',
  3: 'Master',
  4: 'Re:Master',
  10: 'Utage',
}

export const DIFF_META: ReadonlyArray<{
  id: ScoreViewDifficulty
  cn: string
  label: string
  color: string
}> = [
  { id: 'Basic', cn: '绿', label: 'Basic', color: '#6fe163' },
  { id: 'Advanced', cn: '黄', label: 'Advanced', color: '#f8df3a' },
  { id: 'Expert', cn: '红', label: 'Expert', color: '#ff5a66' },
  { id: 'Master', cn: '紫', label: 'Master', color: '#9f51dc' },
  { id: 'Re:Master', cn: '白', label: 'Re:Master', color: '#c28ef2' },
  { id: 'Utage', cn: '宴', label: 'Utage', color: '#ff66aa' },
]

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
] as const

export const SCORE_VIEW_LEVEL_RANK: Record<string, number> = {}
SCORE_VIEW_LEVEL_ORDER.forEach((lv, idx) => {
  SCORE_VIEW_LEVEL_RANK[lv] = idx
})

export const HOT_LEVELS = [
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
] as const

const HOT_LEVEL_SET: Record<string, boolean> = {}
HOT_LEVELS.forEach((lv) => {
  HOT_LEVEL_SET[lv] = true
})

export const OTHER_LEVEL_OPTIONS: string[] = SCORE_VIEW_LEVEL_ORDER.filter(
  (lv) => !HOT_LEVEL_SET[lv],
)

export interface ScorePresetDef {
  id: string
  label: string
  patch: Partial<ScoreViewFilter>
  matches: (f: ScoreViewFilter) => boolean
}

export const SCORE_PRESETS: ReadonlyArray<ScorePresetDef> = [
  {
    id: 'lt100',
    label: '未鸟 (<100%)',
    patch: { scoreMin: undefined, scoreMax: undefined, scoreMaxExclusive: 100 },
    matches: (f) => f.scoreMin == null && f.scoreMax == null && f.scoreMaxExclusive === 100,
  },
  {
    id: 'lt1005',
    label: '未鸟加 (<100.5%)',
    patch: { scoreMin: undefined, scoreMax: undefined, scoreMaxExclusive: 100.5 },
    matches: (f) => f.scoreMin == null && f.scoreMax == null && f.scoreMaxExclusive === 100.5,
  },
  {
    id: 'lt101',
    label: '未理论 (<101%)',
    patch: { scoreMin: undefined, scoreMax: undefined, scoreMaxExclusive: 101 },
    matches: (f) => f.scoreMin == null && f.scoreMax == null && f.scoreMaxExclusive === 101,
  },
  {
    id: 's',
    label: 'S (≥97%)',
    patch: { scoreMin: 97, scoreMax: undefined, scoreMaxExclusive: undefined },
    matches: (f) => f.scoreMin === 97 && f.scoreMax == null && f.scoreMaxExclusive == null,
  },
  {
    id: 'sp',
    label: 'S+ (≥98%)',
    patch: { scoreMin: 98, scoreMax: undefined, scoreMaxExclusive: undefined },
    matches: (f) => f.scoreMin === 98 && f.scoreMax == null && f.scoreMaxExclusive == null,
  },
  {
    id: 'ss',
    label: 'SS (≥99%)',
    patch: { scoreMin: 99, scoreMax: undefined, scoreMaxExclusive: undefined },
    matches: (f) => f.scoreMin === 99 && f.scoreMax == null && f.scoreMaxExclusive == null,
  },
  {
    id: 'ssp',
    label: 'SS+ (≥99.5%)',
    patch: { scoreMin: 99.5, scoreMax: undefined, scoreMaxExclusive: undefined },
    matches: (f) => f.scoreMin === 99.5 && f.scoreMax == null && f.scoreMaxExclusive == null,
  },
  {
    id: 'sss',
    label: 'SSS / 鸟 (≥100%)',
    patch: { scoreMin: 100, scoreMax: undefined, scoreMaxExclusive: undefined },
    matches: (f) => f.scoreMin === 100 && f.scoreMax == null && f.scoreMaxExclusive == null,
  },
  {
    id: 'sssp',
    label: 'SSS+ / 鸟加 (≥100.5%)',
    patch: { scoreMin: 100.5, scoreMax: undefined, scoreMaxExclusive: undefined },
    matches: (f) => f.scoreMin === 100.5 && f.scoreMax == null && f.scoreMaxExclusive == null,
  },
  {
    id: 'theory',
    label: '已理论 (101%)',
    patch: { scoreMin: 101, scoreMax: undefined, scoreMaxExclusive: undefined },
    matches: (f) => f.scoreMin === 101 && f.scoreMax == null && f.scoreMaxExclusive == null,
  },
]

export const FC_OPTIONS: ReadonlyArray<{ value: ScoreViewFcStatus; label: string }> = [
  { value: 'none', label: '无 FC' },
  { value: 'fc', label: 'FC' },
  { value: 'fcp', label: 'FC+' },
  { value: 'ap', label: 'AP' },
  { value: 'app', label: 'AP+' },
]

export const FS_OPTIONS: ReadonlyArray<{ value: ScoreViewFsStatus; label: string }> = [
  { value: 'none', label: '无 FS' },
  { value: 'fs', label: 'FS' },
  { value: 'fsp', label: 'FS+' },
  { value: 'fdx', label: 'FDX' },
  { value: 'fdxp', label: 'FDX+' },
]

export const DX_STAR_VALUES = [0, 1, 2, 3, 4, 5] as const
export const TOP_LIMIT_PRESETS = [10, 20, 35, 50] as const

export const PLATE_PRESETS: readonly string[] = [
  '霸者',
  '辉将',
  '辉将确认',
  '辉极',
  '辉神',
  '舞将',
  '舞将确认',
  '舞极',
  '舞神',
  '舞舞舞',
  '真极',
  '真神',
  '超将',
  '檄将',
  '橙将',
  '晓将',
  '桃将',
  '樱将',
  '紫将',
  '堇将',
  '白将',
  '雪将',
  '熊将',
  '爽将',
  '宙将',
  '祭将',
  '双将',
  '镜将',
  '彩将',
]

export const HOT_ARTISTS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'sasakure.UK', label: 'sasakure.UK' },
  { value: '大国奏音', label: '大国奏音' },
  { value: '打打だいず', label: '打打だいず' },
  { value: 't+pazolite', label: 't+pazolite' },
  { value: 'cosMo@暴走P', label: 'cosMo@暴走P' },
  { value: '森羅万象', label: '森羅万象' },
  { value: 'かめりあ', label: 'かめりあ' },
  { value: '削除', label: '削除' },
]

export const HOT_CHARTERS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '翠楼屋', label: '翠楼屋' },
  { value: 'サファ太', label: '沙发太' },
  { value: 'はっぴー', label: '狗哥' },
  { value: '隅田川星人', label: '川哥' },
  { value: 'Luxizhel', label: '泸溪河' },
  { value: '小鳥遊さん', label: '小鸟游' },
  { value: 'Jack', label: 'Jack' },
  { value: '某S氏', label: '某S氏' },
]

export const FOCUS_SUGGESTIONS: string[] = [
  '白代小鸟游写的14+',
  '辉代14+里没鸟的',
  '13ap且五星的',
  'tpz的dx紫牛奶',
  '川哥+森罗万象',
  '小鸟游+川哥',
]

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
]

export const SCORE_VIEW_VERSION_ALIAS_MAP: Record<string, readonly string[]> = {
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
}

export interface AliasEntry {
  canonical: string
  aliases: readonly string[]
  matchPatterns: readonly string[]
  wordBoundary?: boolean
}

export const CHARTER_ALIASES: readonly AliasEntry[] = [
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
]

export const ARTIST_ALIASES: readonly AliasEntry[] = [
  { canonical: 'sasakure.UK', aliases: ['飒飒酷热', '萨萨酷热', 'sasa', 'sasakure', 'tj.hangneil', '有形兰佩洛'], matchPatterns: ['sasakure.uk', 'tj.hangneil'] },
  { canonical: 't+pazolite', aliases: ['tpz', '提皮子', '皮总', 'pazolite', 't+p'], matchPatterns: ['t+pazolite'] },
  { canonical: 'かめりあ', aliases: ['camellia', '山茶花', '茶花', '卡梅利亚', '卡梅莉亚'], matchPatterns: ['かめりあ', 'camellia'] },
  { canonical: '削除', aliases: ['sakuzyo', '削老师'], matchPatterns: ['削除', 'sakuzyo'] },
  { canonical: 'DECO*27', aliases: ['deco27', 'deco', '凸27'], matchPatterns: ['deco*27', 'deco27'] },
  { canonical: 'cosMo＠暴走P', aliases: ['暴走p', 'cosmo', '暴走'], matchPatterns: ['cosmo＠暴走', 'cosmo@暴走', 'cosmo vs'] },
  { canonical: 'USAO', aliases: ['乌萨奥', '乌萨奇'], matchPatterns: ['usao'] },
  { canonical: 'Laur', aliases: ['劳尔', '老二'], matchPatterns: ['laur'] },
  { canonical: 'Team Grimoire', aliases: ['魔导书', 'grimoire'], matchPatterns: ['team grimoire', 'project grimoire'] },
  { canonical: 'LeaF', aliases: ['叶子', 'leaf'], matchPatterns: ['leaf'], wordBoundary: true },
  { canonical: 'xi', aliases: ['xi'], matchPatterns: ['xi'], wordBoundary: true },
  { canonical: '打打だいず', aliases: ['打打大豆', '打打', '大豆', 'dada'], matchPatterns: ['打打だいず'] },
  { canonical: '黒魔', aliases: ['黑魔', 'kuroma'], matchPatterns: ['黒魔', '黑魔'] },
  { canonical: '光吉猛修', aliases: ['光吉', '世嘉歌王'], matchPatterns: ['光吉猛修'] },
  { canonical: 'ビートまりお', aliases: ['beatmario', '马里奥', '魔理沙爹', 'cool&create'], matchPatterns: ['ビートまりお', 'beatmario', 'cool&create', 'cool＆create'] },
  { canonical: 'ピノキオピー', aliases: ['匹诺曹p', '匹诺曹', 'pinocchiop'], matchPatterns: ['ピノキオピー', 'pinocchiop'] },
  { canonical: 'ナユタン星人', aliases: ['那由他星人', '外星人', 'nayutalien'], matchPatterns: ['ナユタン星人'] },
  { canonical: 'ハチ', aliases: ['米津玄师', '八爷', 'hachi'], matchPatterns: ['ハチ', '米津玄師'] },
  { canonical: 'wowaka', aliases: ['现实逃避p'], matchPatterns: ['wowaka'] },
  { canonical: 'じん', aliases: ['自然之敌p', '自然之敌'], matchPatterns: ['じん'] },
  { canonical: '森羅万象', aliases: ['森罗万象'], matchPatterns: ['森羅万象'] },
  { canonical: '豚乙女', aliases: ['猪乙女'], matchPatterns: ['豚乙女'] },
  { canonical: '幽閉サテライト', aliases: ['幽闭星光', '幽闭'], matchPatterns: ['幽閉サテライト'] },
  { canonical: 'REDALiCE', aliases: ['红爱丽丝', '红爱'], matchPatterns: ['redalice'] },
  { canonical: 'Massive New Krew', aliases: ['mnk'], matchPatterns: ['massive new krew'] },
  { canonical: 'Kobaryo', aliases: ['小巴', '小林'], matchPatterns: ['kobaryo'] },
  { canonical: 'Sampling Masters MEGA', aliases: ['细江慎治', 'mega'], matchPatterns: ['sampling masters mega'] },
  { canonical: 'モリモリあつし', aliases: ['森森', 'morimori'], matchPatterns: ['モリモリあつし'] },
  { canonical: 'Cranky', aliases: ['克兰基'], matchPatterns: ['cranky'] },
  { canonical: 'P*Light', aliases: ['plight', 'p灯'], matchPatterns: ['p*light'] },
  { canonical: 'Feryquitous', aliases: ['fery'], matchPatterns: ['feryquitous'] },
  { canonical: 'Silentroom', aliases: ['静室'], matchPatterns: ['silentroom'] },
  { canonical: 'みきとP', aliases: ['mikito', 'mikitop'], matchPatterns: ['みきとp'] },
  { canonical: 'いよわ', aliases: ['iyowa'], matchPatterns: ['いよわ'] },
  { canonical: 'Kanaria', aliases: ['金丝雀'], matchPatterns: ['kanaria'] },
  { canonical: '大国奏音', aliases: ['大國奏音', '大国'], matchPatterns: ['大国奏音', '大國奏音'] },
  { canonical: '立秋', aliases: ['立秋'], matchPatterns: ['立秋'] },
  { canonical: '水野健治', aliases: ['水野'], matchPatterns: ['水野健治'] },
  { canonical: 'ああああ', aliases: ['aaaa', '四个a'], matchPatterns: ['ああああ'] },
  { canonical: 'Orangestar', aliases: ['蜜柑星', '橘星'], matchPatterns: ['orangestar'] },
]

export interface SongCollectionEntry {
  id: string
  name: string
  aliases: readonly string[]
  musicIds: readonly string[]
}

export const SONG_COLLECTIONS: readonly SongCollectionEntry[] = [
  { id: 'pandora_boxxx', name: '潘盒曲 (PANDORA BOXXX)', aliases: ['潘盒', '潘盒曲', 'pandora_boxxx', 'pandora boxxx', 'pandoraboxxx'], musicIds: ['799', '803', '812', '820', '825', '833', '834'] },
  { id: 'kaleidxscope_doors', name: '万花筒门曲 (KALEIDXSCOPE)', aliases: ['门曲', 'x门曲', '万花筒门曲', '万花筒曲', '所有门曲', '全部门曲', 'kaleidxscope_doors', 'kaleidxscope'], musicIds: ['11740', '11745', '11749', '11753', '11809', '11814', '11818', '1819', '11820'] },
  { id: 'kop_final', name: 'KoP 决胜曲 (日服+国际服)', aliases: ['kop', 'kop曲', 'kop决胜曲', 'kop决赛曲', 'kop决胜', 'kop决赛', 'kop_final', 'king of performai'], musicIds: ['11106', '11222', '11374', '11523', '11663', '11753', '11686', '11752'] },
  { id: 'kop_jp_final', name: 'KoP 日服决胜曲', aliases: ['日服kop', '日服kop决胜曲', '日服kop决赛曲', 'kop_jp_final'], musicIds: ['11106', '11222', '11374', '11523', '11663', '11753'] },
  { id: 'kop_intl_final', name: 'KoP 国际服决胜曲', aliases: ['国际服kop', '国际服kop决胜曲', '国际服kop决赛曲', 'kop_intl_final'], musicIds: ['11686', '11752'] },
  { id: 'door_blue', name: '蓝门曲', aliases: ['蓝门', '蓝门曲', '青门', '青门曲'], musicIds: ['11740'] },
  { id: 'door_white', name: '白门曲', aliases: ['白门', '白门曲'], musicIds: ['11745'] },
  { id: 'door_purple', name: '紫门曲', aliases: ['紫门', '紫门曲'], musicIds: ['11749'] },
  { id: 'door_black', name: '黑门曲', aliases: ['黑门', '黑门曲'], musicIds: ['11753'] },
  { id: 'door_yellow', name: '黄门曲', aliases: ['黄门', '黄门曲'], musicIds: ['11809'] },
  { id: 'door_red', name: '红门曲', aliases: ['红门', '红门曲', '赤门', '赤门曲'], musicIds: ['11814'] },
  { id: 'door_prism', name: '棱镜塔曲', aliases: ['棱镜塔', '棱镜塔曲', '棱镜门', '棱镜门曲'], musicIds: ['11818'] },
  { id: 'door_hope', name: '希望之门曲', aliases: ['希望之门', '希望之门曲', '希望门', '希望门曲'], musicIds: ['1819'] },
  { id: 'door_final', name: '最终门曲 (万花筒终曲)', aliases: ['最终门', '最终门曲', '万花筒终曲', '终门', '终门曲'], musicIds: ['11820'] },
]

export const MULTI_SONG_COLLECTIONS: readonly SongCollectionEntry[] = SONG_COLLECTIONS.filter(
  (c) => c.musicIds.length > 1,
)

const SONG_COLLECTION_BY_ID: Record<string, SongCollectionEntry> = {}
SONG_COLLECTIONS.forEach((c) => {
  SONG_COLLECTION_BY_ID[c.id] = c
})

const SOLO_CHARTER_OVERRIDES: Record<string, boolean> = {
  'サファ太 vs -zone- safari': true,
  'サファ太 vs. safari vs. さふぁた': true,
  'サファ太 vs. safari vs. saf vs. モリモリさふぁた': true,
  '小鳥遊さん fused with phoenix': true,
  'はっぴー respects for 某s氏': true,
  'サファ太 respects for 小鳥遊さん': true,
  'チェシャ猫とハートのジャック': true,
}

const TEAM_COLLAB_EXACT: Record<string, boolean> = {
  'maimai team': true,
  'maimai fumen all-stars': true,
  'ゲキ*チュウマイ fumen team': true,
  '譜面ボーイズからの挑戦状': true,
  'みんなでマイマイマー': true,
  '舞舞10年ズ ～ファイナル～': true,
  'いぬっくまとボコっくま': true,
  'pandora paradoxxx': true,
  'pandora boxxx': true,
}

const GOAL_LABEL: Record<string, string> = {
  clear: 'Clear ≥80%',
  jiang: 'SSS ≥100%',
  ji: 'FC+',
  shen: 'AP+',
  wuwu: 'FDX+',
}

export const SORT_FIELD_LABEL: Record<ScoreViewSortBy, string> = {
  score: '达成率',
  detailLevel: '定数',
  rating: 'Rating',
  dxScore: 'DX分',
  dxPercent: 'DX%',
  dxStars: 'DX星',
  playCount: '游玩次数',
  bpm: 'BPM',
  title: '曲名',
  totalNotes: '总物量',
  tapCount: 'Tap',
  holdCount: 'Hold',
  slideCount: '星星',
  touchCount: '触屏',
  breakCount: '绝赞',
}

export function normalizeScoreSearch(raw: string): string {
  const s = String(raw || '')
  const norm = typeof s.normalize === 'function' ? s.normalize('NFKC') : s
  return norm.toLowerCase().replace(/\s+/g, ' ').trim()
}

export function detectIsCollabCharter(charterStr: string | null | undefined): boolean {
  const raw = String(charterStr || '').trim()
  if (!raw || raw === '-') return false
  const n = normalizeScoreSearch(raw)
  if (SOLO_CHARTER_OVERRIDES[n]) return false
  if (TEAM_COLLAB_EXACT[n]) return true

  let matchedCount = 0
  for (let i = 0; i < CHARTER_ALIASES.length; i++) {
    const entry = CHARTER_ALIASES[i]
    if (entry.matchPatterns.some((p) => n.includes(normalizeScoreSearch(p)))) {
      matchedCount += 1
      if (matchedCount >= 2) return true
    }
  }
  if (/\bvs\.?\b|\bwith\b|&|\+|×|\/|とはっぴー|と\s*はっぴー|コラボ|合作|合同/i.test(n)) {
    return true
  }
  if (raw.includes('ﾚよ†ょ')) return true
  return false
}

export function calcDxStars(dxPercent: number | null | undefined): number | null {
  if (dxPercent == null || !Number.isFinite(dxPercent)) return null
  if (dxPercent >= 97) return 5
  if (dxPercent >= 95) return 4
  if (dxPercent >= 93) return 3
  if (dxPercent >= 90) return 2
  if (dxPercent >= 85) return 1
  return 0
}

export function parseChartNotesBreakdown(rawNotes: unknown): {
  tapCount: number
  holdCount: number
  slideCount: number
  touchCount: number
  breakCount: number
  totalNotes: number
} {
  let arr: unknown[] | null = null
  if (Array.isArray(rawNotes)) {
    arr = rawNotes
  } else if (rawNotes && typeof rawNotes === 'object' && 'notes' in rawNotes) {
    const nested = (rawNotes as { notes?: unknown }).notes
    if (Array.isArray(nested)) arr = nested
  }
  if (!arr || arr.length === 0) {
    return { tapCount: 0, holdCount: 0, slideCount: 0, touchCount: 0, breakCount: 0, totalNotes: 0 }
  }
  const nums = arr.map((n) => Number(n) || 0)
  if (nums.length >= 5) {
    const [tapCount, holdCount, slideCount, touchCount, breakCount] = nums
    return {
      tapCount,
      holdCount,
      slideCount,
      touchCount,
      breakCount,
      totalNotes: tapCount + holdCount + slideCount + touchCount + breakCount,
    }
  }
  const [tapCount = 0, holdCount = 0, slideCount = 0, breakCount = 0] = nums
  return {
    tapCount,
    holdCount,
    slideCount,
    touchCount: 0,
    breakCount,
    totalNotes: tapCount + holdCount + slideCount + breakCount,
  }
}

export function normalizeScoreViewPlate(rawPlate: unknown): ScoreViewPlate | undefined {
  if (!rawPlate) return undefined
  let name =
    typeof rawPlate === 'string'
      ? rawPlate.trim()
      : typeof rawPlate === 'object' && rawPlate !== null && 'name' in rawPlate
        ? String((rawPlate as { name?: unknown }).name ?? '').trim()
        : ''
  if (!name) return undefined

  let confirmOnly =
    typeof rawPlate === 'object' &&
    rawPlate !== null &&
    'confirmOnly' in rawPlate &&
    typeof (rawPlate as { confirmOnly?: unknown }).confirmOnly === 'boolean'
      ? Boolean((rawPlate as { confirmOnly?: boolean }).confirmOnly)
      : false

  if (/确认$|確認$/.test(name)) {
    name = name.replace(/确认$|確認$/, '').trim()
    confirmOnly = true
  }

  const rawRemaining =
    typeof rawPlate === 'object' &&
    rawPlate !== null &&
    'remaining' in rawPlate &&
    typeof (rawPlate as { remaining?: unknown }).remaining === 'boolean'
      ? Boolean((rawPlate as { remaining?: boolean }).remaining)
      : undefined
  const remaining = rawRemaining !== undefined ? rawRemaining : confirmOnly ? true : undefined

  if (name === '霸者' || name === '覇者') {
    const difficulties: ScoreViewDifficulty[] = confirmOnly
      ? ['Master', 'Re:Master']
      : ['Basic', 'Advanced', 'Expert', 'Master', 'Re:Master']
    return {
      name: confirmOnly ? '霸者确认' : '霸者',
      ...(remaining !== undefined ? { remaining } : {}),
      ...(confirmOnly ? { confirmOnly: true } : {}),
      versions: [...SCORE_VIEW_LEGACY_VERSIONS],
      chartTypes: ['STANDARD'],
      difficulties,
      excludeMusicIds: ['70'],
      goal: 'clear',
    }
  }

  const m =
    /^(真|超|檄|橙|晓|暁|桃|樱|櫻|紫|堇|菫|白|雪|辉|輝|舞|熊|华|華|爽|煌|宙|星|祭|祝|双|宴|镜|彩)(将|极|極|神|舞舞)$/.exec(
      name.replace(/牌$/, ''),
    )
  if (!m) return undefined

  const verChar = m[1]
  const goalChar = m[2]
  const versions = SCORE_VIEW_VERSION_ALIAS_MAP[verChar]
  if (!versions) return undefined

  const isMaiAll = verChar === '舞'
  const isLegacy = versions.every((v) => SCORE_VIEW_LEGACY_VERSIONS.indexOf(v) >= 0)
  const goalMap: Record<string, ScoreViewPlateGoal> = {
    将: 'jiang',
    极: 'ji',
    極: 'ji',
    神: 'shen',
    舞舞: 'wuwu',
  }
  const baseName = `${verChar}${goalChar === '極' ? '极' : goalChar}`
  const difficulties: ScoreViewDifficulty[] = confirmOnly
    ? isMaiAll
      ? ['Master', 'Re:Master']
      : ['Master']
    : isMaiAll
      ? ['Basic', 'Advanced', 'Expert', 'Master', 'Re:Master']
      : ['Basic', 'Advanced', 'Expert', 'Master']

  return {
    name: confirmOnly ? `${baseName}确认` : baseName,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(confirmOnly ? { confirmOnly: true } : {}),
    versions: [...versions],
    ...(isLegacy ? { chartTypes: ['STANDARD'] } : {}),
    difficulties,
    ...(isMaiAll || verChar === '真' ? { excludeMusicIds: ['70'] } : {}),
    goal: goalMap[goalChar],
  }
}

export function resolveCharterQuery(rawQuery: string): ResolvedAliasInfo {
  const q = rawQuery.trim()
  const nq = normalizeScoreSearch(q)
  if (!nq) return { query: q, canonical: null, patterns: [] }

  for (let i = 0; i < CHARTER_ALIASES.length; i++) {
    const entry = CHARTER_ALIASES[i]
    const allNames = [entry.canonical, ...entry.aliases].map(normalizeScoreSearch)
    if (allNames.indexOf(nq) >= 0) {
      return {
        query: q,
        canonical: entry.canonical,
        patterns: entry.matchPatterns.map(normalizeScoreSearch),
      }
    }
  }
  if (nq.length >= 2) {
    for (let i = 0; i < CHARTER_ALIASES.length; i++) {
      const entry = CHARTER_ALIASES[i]
      const allNames = [entry.canonical, ...entry.aliases].map(normalizeScoreSearch)
      if (allNames.some((n) => n.includes(nq) || (n.length >= 2 && nq.includes(n)))) {
        return {
          query: q,
          canonical: entry.canonical,
          patterns: entry.matchPatterns.map(normalizeScoreSearch),
        }
      }
    }
  }
  return { query: q, canonical: null, patterns: [nq] }
}

export function resolveArtistQuery(rawQuery: string): ResolvedAliasInfo {
  const q = rawQuery.trim()
  const nq = normalizeScoreSearch(q)
  if (!nq) return { query: q, canonical: null, patterns: [] }

  for (let i = 0; i < ARTIST_ALIASES.length; i++) {
    const entry = ARTIST_ALIASES[i]
    const allNames = [entry.canonical, ...entry.aliases].map(normalizeScoreSearch)
    if (allNames.indexOf(nq) >= 0) {
      return {
        query: q,
        canonical: entry.canonical,
        patterns: entry.matchPatterns.map(normalizeScoreSearch),
        wordBoundary: entry.wordBoundary,
      }
    }
  }
  if (nq.length >= 2) {
    for (let i = 0; i < ARTIST_ALIASES.length; i++) {
      const entry = ARTIST_ALIASES[i]
      const allNames = [entry.canonical, ...entry.aliases].map(normalizeScoreSearch)
      if (allNames.some((n) => n.includes(nq) || (n.length >= 2 && nq.includes(n)))) {
        return {
          query: q,
          canonical: entry.canonical,
          patterns: entry.matchPatterns.map(normalizeScoreSearch),
          wordBoundary: entry.wordBoundary,
        }
      }
    }
  }
  return {
    query: q,
    canonical: null,
    patterns: [nq],
    wordBoundary: /^[a-z0-9]{1,2}$/i.test(nq),
  }
}

function isAsciiAlphaNum(ch: string): boolean {
  if (!ch) return false
  const c = ch.charCodeAt(0)
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
}

/**
 * Pure index-based word-boundary matcher (avoids regex lookbehind for iOS / QQ JSC compatibility).
 */
export function matchesArtistPattern(
  normArtist: string,
  pattern: string,
  wordBoundary?: boolean,
): boolean {
  if (!pattern) return false
  if (wordBoundary && /^[a-z0-9]+$/i.test(pattern)) {
    let idx = normArtist.indexOf(pattern)
    while (idx >= 0) {
      const prev = idx > 0 ? normArtist[idx - 1] : ''
      const next = idx + pattern.length < normArtist.length ? normArtist[idx + pattern.length] : ''
      if (!isAsciiAlphaNum(prev) && !isAsciiAlphaNum(next)) {
        return true
      }
      idx = normArtist.indexOf(pattern, idx + 1)
    }
    return false
  }
  return normArtist.includes(pattern)
}

function normalizeFcStatus(val: string | null | undefined): ScoreViewFcStatus {
  const v = String(val || '').trim().toLowerCase().replace('+', 'p')
  if (v === 'fc' || v === 'fcp' || v === 'ap' || v === 'app') return v
  return 'none'
}

function normalizeFsStatus(val: string | null | undefined): ScoreViewFsStatus {
  const v = String(val || '').trim().toLowerCase().replace('+', 'p')
  if (v === 'fs' || v === 'fsp' || v === 'fdx' || v === 'fdxp') return v
  if (v === 'fsd') return 'fdx'
  if (v === 'fsdp') return 'fdxp'
  return 'none'
}

function normalizeCatalogCategory(cat: string): string {
  const clean = cat.trim()
  if (
    clean === 'niconico & VOCALOID' ||
    clean === 'niconico&VOCALOID' ||
    clean === 'niconico＆VOCALOID'
  ) {
    return 'niconico＆VOCALOID™'
  }
  if (clean === '音击&中二节奏' || clean === '音击＆中二节奏') {
    return '音击/中二节奏'
  }
  return clean
}

function parseDxInt(raw: string | null | undefined): number {
  if (!raw) return 0
  const head = String(raw).split('/')[0].replace(/,/g, '').trim()
  const n = Number.parseFloat(head)
  return Number.isFinite(n) ? n : 0
}

export function buildScoreViewEvalRow(
  item: EnrichedScoreItem,
  music?: MusicRow,
  chart?: MusicChartPayload,
): ScoreViewEvalRow {
  const notes = parseChartNotesBreakdown(chart?.notes ?? item.notes)
  const dxMaxExplicit = typeof chart?.dxMax === 'number' && chart.dxMax > 0 ? chart.dxMax : 0
  const maxDxScore = dxMaxExplicit || (notes.totalNotes > 0 ? notes.totalNotes * 3 : 0)
  const played = item.played !== false
  const dxScore = played ? parseDxInt(item.dxScore) : 0
  const dxPercent =
    played && maxDxScore > 0 ? Number(((dxScore / maxDxScore) * 100).toFixed(2)) : null
  const dxStars = played ? calcDxStars(dxPercent) : null
  const rawCharter =
    (typeof chart?.charter === 'string' && chart.charter.trim()) ||
    (item.charter && item.charter !== '-' ? item.charter.trim() : '')
  const bpmNum =
    music?.bpm != null && Number.isFinite(Number(music.bpm))
      ? Number(music.bpm)
      : item.bpm && item.bpm !== '-' && Number.isFinite(Number(item.bpm))
        ? Number(item.bpm)
        : null
  const rawLevel =
    chart?.level != null
      ? String(chart.level)
      : item.level && item.level !== '-'
        ? item.level
        : null
  const detailLevel =
    typeof chart?.detailLevel === 'number'
      ? chart.detailLevel
      : item.detailLevel > 0
        ? item.detailLevel
        : null
  const difficulty: ScoreViewDifficulty = DIFFICULTY_BY_INDEX[item.chartIndex] || 'Master'
  const chartType: ScoreViewChartType = item.isDx ? 'DX' : 'STANDARD'

  return {
    key: item.key,
    musicId: item.musicId,
    title: item.title || `#${item.musicId}`,
    artist: item.artist && item.artist !== '未知曲师' ? item.artist : '',
    normArtist: normalizeScoreSearch(item.artist && item.artist !== '未知曲师' ? item.artist : ''),
    category: item.category || music?.category || '',
    version: item.version || music?.version || '',
    bpm: bpmNum,
    isNew: Boolean(item.isNew),
    chartIndex: item.chartIndex,
    difficulty,
    chartType,
    level: rawLevel,
    detailLevel,
    charter: rawCharter,
    normCharter: normalizeScoreSearch(rawCharter),
    isCollabCharter: detectIsCollabCharter(rawCharter),
    ...notes,
    maxDxScore,
    played,
    score: played ? item.scoreNum : null,
    dxScore,
    dxPercent,
    dxStars,
    fc: played ? normalizeFcStatus(item.fc) : 'none',
    fs: played ? normalizeFsStatus(item.fs) : 'none',
    rating: played ? item.rating : 0,
    playCount:
      typeof item.playCount === 'number' ? item.playCount : played ? null : 0,
    item,
  }
}

function isPlateGoalCompleted(row: ScoreViewEvalRow, goal: ScoreViewPlateGoal): boolean {
  if (!row.played) return false
  switch (goal) {
    case 'clear':
      return row.score != null && row.score >= 80.0
    case 'jiang':
      return row.score != null && row.score >= 100.0
    case 'ji':
      return row.fc !== 'none'
    case 'shen':
      return row.fc === 'ap' || row.fc === 'app'
    case 'wuwu':
      return row.fs === 'fdx' || row.fs === 'fdxp'
  }
}

export function cleanFilterObject(raw: ScoreViewFilter | null | undefined): ScoreViewFilter {
  if (!raw || typeof raw !== 'object') return {}
  const next: ScoreViewFilter = { ...raw }
  ;(Object.keys(next) as Array<keyof ScoreViewFilter>).forEach((k) => {
    const v = next[k]
    if (v === undefined || v === null || (Array.isArray(v) && v.length === 0)) {
      delete next[k]
    }
  })
  return next
}

export function hasMeaningfulFilter(f: ScoreViewFilter | null | undefined): boolean {
  if (!f || f.unsupported) return false
  return Object.keys(f).some((k) => k !== 'viewTitle' && k !== 'unsupported')
}

export function normalizeSavedFilter(raw: unknown): ScoreViewFilter {
  if (!raw || typeof raw !== 'object') return {}
  const obj = raw as Record<string, unknown>
  const out: ScoreViewFilter = { ...(obj as ScoreViewFilter) }
  // Backward-compat: map legacy miniprogram numeric difficulties/types/search keys if present
  if (Array.isArray(obj.difficulties) && obj.difficulties.length > 0 && typeof obj.difficulties[0] === 'number') {
    const mapped: ScoreViewDifficulty[] = []
    for (const d of obj.difficulties as number[]) {
      if (DIFFICULTY_BY_INDEX[d]) mapped.push(DIFFICULTY_BY_INDEX[d])
    }
    out.difficulties = mapped.length ? mapped : undefined
  }
  if (Array.isArray(obj.types) && obj.types.length > 0) {
    out.chartTypes = (obj.types as string[]).map((t) =>
      String(t).toUpperCase() === 'DX' ? 'DX' : 'STANDARD',
    )
    delete (out as Record<string, unknown>).types
  }
  if (typeof obj.minDetailLevel === 'number' && out.detailLevelMin == null) {
    out.detailLevelMin = obj.minDetailLevel
    delete (out as Record<string, unknown>).minDetailLevel
  }
  if (typeof obj.maxDetailLevel === 'number' && out.detailLevelMax == null) {
    out.detailLevelMax = obj.maxDetailLevel
    delete (out as Record<string, unknown>).maxDetailLevel
  }
  if (typeof obj.minScore === 'number' && out.scoreMin == null) {
    out.scoreMin = obj.minScore
    delete (out as Record<string, unknown>).minScore
  }
  if (typeof obj.maxScore === 'number' && out.scoreMax == null) {
    out.scoreMax = obj.maxScore
    delete (out as Record<string, unknown>).maxScore
  }
  if (typeof obj.search === 'string' && obj.search.trim() && !out.songQueries?.length) {
    out.songQueries = [obj.search.trim()]
    delete (out as Record<string, unknown>).search
  }
  return cleanFilterObject(out)
}

export function buildFilterChips(
  filter: ScoreViewFilter | null | undefined,
  resolvedCharters: ResolvedAliasInfo[] = [],
  resolvedArtist: ResolvedAliasInfo | null = null,
): FilterChipDescriptor[] {
  if (!filter || filter.unsupported) return []
  const list: FilterChipDescriptor[] = []
  const f = filter

  if (f.plate) {
    const st =
      f.plate.remaining === true ? '剩余' : f.plate.remaining === false ? '已完成' : '全范围'
    const diffScope = f.plate.confirmOnly
      ? f.plate.difficulties.indexOf('Re:Master') >= 0
        ? '仅紫+白'
        : '仅紫谱'
      : f.plate.difficulties.indexOf('Re:Master') >= 0
        ? '绿~白'
        : '绿~紫'
    list.push({
      key: 'plate',
      label: `牌子: ${f.plate.name} (${st} · ${diffScope} · ${GOAL_LABEL[f.plate.goal] || f.plate.goal})`,
      isExclude: false,
    })
  }
  if (f.collections?.length) {
    list.push({
      key: 'collections',
      label: `曲群: ${f.collections.map((id) => SONG_COLLECTION_BY_ID[id]?.name || id).join(' / ')}`,
      isExclude: false,
    })
  }
  if (f.songQueries?.length) {
    list.push({
      key: 'songQueries',
      label: `曲目: ${f.songQueries.join(', ')}`,
      isExclude: false,
    })
  }
  if (f.played === false) list.push({ key: 'played', label: '仅未游玩', isExclude: false })
  else if (f.played === true) list.push({ key: 'played', label: '仅已游玩', isExclude: false })
  if (f.levels?.length) list.push({ key: 'levels', label: `等级: ${f.levels.join(', ')}`, isExclude: false })
  if (f.levelMin) list.push({ key: 'levelMin', label: `等级 ≥ ${f.levelMin}`, isExclude: false })
  if (f.levelMax) list.push({ key: 'levelMax', label: `等级 ≤ ${f.levelMax}`, isExclude: false })
  if (f.detailLevelMin != null) list.push({ key: 'detailLevelMin', label: `定数 ≥ ${f.detailLevelMin}`, isExclude: false })
  if (f.detailLevelMax != null) list.push({ key: 'detailLevelMax', label: `定数 ≤ ${f.detailLevelMax}`, isExclude: false })
  if (f.difficulties?.length) list.push({ key: 'difficulties', label: `难度: ${f.difficulties.join(', ')}`, isExclude: false })
  if (f.excludeDifficulties?.length) {
    list.push({ key: 'excludeDifficulties', label: `排除难度: ${f.excludeDifficulties.join(', ')}`, isExclude: true })
  }
  if (f.chartTypes?.length) list.push({ key: 'chartTypes', label: `谱型: ${f.chartTypes.join(', ')}`, isExclude: false })
  if (f.categories?.length) list.push({ key: 'categories', label: `分类: ${f.categories.join(', ')}`, isExclude: false })
  if (f.excludeCategories?.length) {
    list.push({ key: 'excludeCategories', label: `排除分类: ${f.excludeCategories.join(', ')}`, isExclude: true })
  }
  if (f.musicVersions?.length) {
    list.push({
      key: 'musicVersions',
      label: `版本: ${f.musicVersions.length > 4 ? `${f.musicVersions.length} 代` : f.musicVersions.join(', ')}`,
      isExclude: false,
    })
  }
  if (f.excludeMusicVersions?.length) {
    list.push({
      key: 'excludeMusicVersions',
      label: `排除版本: ${f.excludeMusicVersions.length > 4 ? `${f.excludeMusicVersions.length} 代` : f.excludeMusicVersions.join(', ')}`,
      isExclude: true,
    })
  }
  if (f.scoreMin != null) list.push({ key: 'scoreMin', label: `达成率 ≥ ${f.scoreMin}%`, isExclude: false })
  if (f.scoreMax != null) list.push({ key: 'scoreMax', label: `达成率 ≤ ${f.scoreMax}%`, isExclude: false })
  if (f.scoreMaxExclusive != null) list.push({ key: 'scoreMaxExclusive', label: `达成率 < ${f.scoreMaxExclusive}%`, isExclude: false })
  if (f.dxStarsMin != null) list.push({ key: 'dxStarsMin', label: `DX星 ≥ ★${f.dxStarsMin}`, isExclude: false })
  if (f.dxStarsMax != null) list.push({ key: 'dxStarsMax', label: `DX星 ≤ ★${f.dxStarsMax}`, isExclude: false })
  if (f.dxPercentMin != null) list.push({ key: 'dxPercentMin', label: `DX% ≥ ${f.dxPercentMin}%`, isExclude: false })
  if (f.dxPercentMax != null) list.push({ key: 'dxPercentMax', label: `DX% ≤ ${f.dxPercentMax}%`, isExclude: false })
  if (f.fcIn?.length) list.push({ key: 'fcIn', label: `FC: ${f.fcIn.join('/')}`, isExclude: false })
  if (f.fcNotIn?.length) list.push({ key: 'fcNotIn', label: `排除 FC: ${f.fcNotIn.join('/')}`, isExclude: true })
  if (f.fsIn?.length) list.push({ key: 'fsIn', label: `FS: ${f.fsIn.join('/')}`, isExclude: false })
  if (f.fsNotIn?.length) list.push({ key: 'fsNotIn', label: `排除 FS: ${f.fsNotIn.join('/')}`, isExclude: true })
  if (typeof f.isNew === 'boolean') {
    list.push({ key: 'isNew', label: f.isNew ? '仅新歌 (B15)' : '仅旧歌 (B35)', isExclude: false })
  }
  if (f.charterQueries?.length) {
    const sep = f.charterMatchMode === 'all' ? ' + ' : ' / '
    const txt = resolvedCharters.length
      ? resolvedCharters
          .map((rc) => (rc.canonical && rc.canonical !== rc.query ? `${rc.query}→${rc.canonical}` : rc.query))
          .join(sep)
      : f.charterQueries.join(sep)
    list.push({ key: 'charterQueries', label: `谱师: ${txt}`, isExclude: false })
  }
  if (f.excludeCharterQueries?.length) {
    list.push({ key: 'excludeCharterQueries', label: `排除谱师: ${f.excludeCharterQueries.join(' / ')}`, isExclude: true })
  }
  if (typeof f.charterCollab === 'boolean') {
    list.push({ key: 'charterCollab', label: f.charterCollab ? '仅合作谱' : '仅独写谱', isExclude: false })
  }
  if (f.artistQuery) {
    const artistLabel =
      resolvedArtist?.canonical && resolvedArtist.canonical !== resolvedArtist.query
        ? `${resolvedArtist.query}→${resolvedArtist.canonical}`
        : f.artistQuery
    list.push({ key: 'artistQuery', label: `曲师: ${artistLabel}`, isExclude: false })
  }
  if (f.bpmMin != null) list.push({ key: 'bpmMin', label: `BPM ≥ ${f.bpmMin}`, isExclude: false })
  if (f.bpmMax != null) list.push({ key: 'bpmMax', label: `BPM ≤ ${f.bpmMax}`, isExclude: false })
  if (f.playCountMin != null) list.push({ key: 'playCountMin', label: `游玩 ≥ ${f.playCountMin}`, isExclude: false })
  if (f.playCountMax != null) list.push({ key: 'playCountMax', label: `游玩 ≤ ${f.playCountMax}`, isExclude: false })
  if (f.totalNotesMin != null) list.push({ key: 'totalNotesMin', label: `物量 ≥ ${f.totalNotesMin}`, isExclude: false })
  if (f.totalNotesMax != null) list.push({ key: 'totalNotesMax', label: `物量 ≤ ${f.totalNotesMax}`, isExclude: false })
  if (f.slideCountMin != null) list.push({ key: 'slideCountMin', label: `星星 ≥ ${f.slideCountMin}`, isExclude: false })
  if (f.breakCountMin != null) list.push({ key: 'breakCountMin', label: `绝赞 ≥ ${f.breakCountMin}`, isExclude: false })
  if (f.touchCountMin != null) list.push({ key: 'touchCountMin', label: `触屏 ≥ ${f.touchCountMin}`, isExclude: false })
  if (f.holdCountMin != null) list.push({ key: 'holdCountMin', label: `长条 ≥ ${f.holdCountMin}`, isExclude: false })
  if (f.sortBy) {
    const orderText = f.sortOrder === 'asc' ? '升序' : '降序'
    list.push({
      key: 'sortBy',
      label: `排序: ${SORT_FIELD_LABEL[f.sortBy] || f.sortBy} ${orderText}`,
      isExclude: false,
    })
  }
  if (f.limit) list.push({ key: 'limit', label: `Top ${f.limit}`, isExclude: false })
  return list
}

function sortEvalRows(
  rows: ScoreViewEvalRow[],
  sortBy: ScoreViewSortBy,
  sortOrder: ScoreViewSortOrder,
): ScoreViewEvalRow[] {
  const dir = sortOrder === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => {
    const av = a[sortBy]
    const bv = b[sortBy]
    if (av == null && bv == null) return 0
    if (av == null) return 1
    if (bv == null) return -1
    if (typeof av === 'string' && typeof bv === 'string') {
      return av.localeCompare(bv) * dir
    }
    const diff = (Number(av) - Number(bv)) * dir
    if (diff !== 0) return diff
    return (b.score ?? -1) - (a.score ?? -1)
  })
}

export function evaluateScoreView(
  rows: readonly ScoreViewEvalRow[],
  filter: ScoreViewFilter | null | undefined,
  options: {
    aliasMap?: Record<string, string[]>
    sortBy?: ScoreViewSortBy
    sortOrder?: ScoreViewSortOrder
  } = {},
): ScoreViewEvaluationResult {
  const f = filter && !filter.unsupported ? filter : null
  const sortBy: ScoreViewSortBy =
    options.sortBy ?? f?.sortBy ?? (f?.played === false ? 'detailLevel' : 'rating')
  const sortOrder: ScoreViewSortOrder = options.sortOrder ?? f?.sortOrder ?? 'desc'

  if (!f) {
    const base = rows.filter((r) => r.difficulty !== 'Utage')
    const sorted = sortEvalRows(base, sortBy, sortOrder)
    return { items: sorted.map((r) => r.item), totalBeforeLimit: sorted.length, chips: [] }
  }

  const aliasMap = options.aliasMap || {}
  const resolvedCharters = f.charterQueries?.length ? f.charterQueries.map(resolveCharterQuery) : []
  const resolvedExcludeCharters = f.excludeCharterQueries?.length
    ? f.excludeCharterQueries.map(resolveCharterQuery)
    : []
  const resolvedArtist = f.artistQuery ? resolveArtistQuery(f.artistQuery) : null

  const colIdSet: Record<string, boolean> = {}
  let hasCollections = false
  if (f.collections?.length) {
    for (const cid of f.collections) {
      const col = SONG_COLLECTION_BY_ID[cid]
      if (col) {
        hasCollections = true
        for (const mid of col.musicIds) colIdSet[mid] = true
      }
    }
  }

  const plate = f.plate || null
  const hasSongQueries = Boolean(f.songQueries?.length)
  const songLower = (f.songQueries || []).map((q) => normalizeScoreSearch(q))
  const includeUtage = Boolean(f.difficulties && f.difficulties.indexOf('Utage') >= 0)
  const minLvIdx = f.levelMin != null ? SCORE_VIEW_LEVEL_RANK[f.levelMin] : undefined
  const maxLvIdx = f.levelMax != null ? SCORE_VIEW_LEVEL_RANK[f.levelMax] : undefined

  const incCatSet: Record<string, boolean> | null = f.categories?.length ? {} : null
  if (incCatSet && f.categories) {
    f.categories.forEach((c) => {
      incCatSet[normalizeCatalogCategory(c)] = true
    })
  }
  const excCatSet: Record<string, boolean> | null = f.excludeCategories?.length ? {} : null
  if (excCatSet && f.excludeCategories) {
    f.excludeCategories.forEach((c) => {
      excCatSet[normalizeCatalogCategory(c)] = true
    })
  }

  const matchesSongQuery = (s: ScoreViewEvalRow): boolean => {
    for (let i = 0; i < songLower.length; i++) {
      const q = songLower[i]
      if (!q) continue
      if (s.musicId === q) return true
      if (normalizeScoreSearch(s.title).includes(q)) return true
      if (s.normArtist.includes(q)) return true
      const aliases = aliasMap[s.musicId] || []
      if (aliases.some((a) => normalizeScoreSearch(a).includes(q))) return true
    }
    return false
  }

  const filtered = rows.filter((s) => {
    if (!includeUtage && s.difficulty === 'Utage') return false

    if (plate) {
      if (plate.versions.indexOf(s.version) < 0) return false
      if (plate.chartTypes?.length && plate.chartTypes.indexOf(s.chartType) < 0) return false
      if (plate.difficulties.indexOf(s.difficulty) < 0) return false
      if (plate.excludeMusicIds?.length && plate.excludeMusicIds.indexOf(s.musicId) >= 0) return false
      if (plate.remaining === true && isPlateGoalCompleted(s, plate.goal)) return false
      if (plate.remaining === false && !isPlateGoalCompleted(s, plate.goal)) return false
    }

    if (f.played === false) {
      if (s.played) return false
    } else if (f.played === true) {
      if (!s.played) return false
    }

    if (hasSongQueries && hasCollections) {
      if (!matchesSongQuery(s) && !colIdSet[s.musicId]) return false
    } else if (hasSongQueries) {
      if (!matchesSongQuery(s)) return false
    } else if (hasCollections) {
      if (!colIdSet[s.musicId]) return false
    }

    if (f.levels?.length && (!s.level || f.levels.indexOf(s.level) < 0)) return false
    if (minLvIdx !== undefined || maxLvIdx !== undefined) {
      const idx = s.level ? SCORE_VIEW_LEVEL_RANK[s.level] : undefined
      if (idx === undefined) return false
      if (minLvIdx !== undefined && idx < minLvIdx) return false
      if (maxLvIdx !== undefined && idx > maxLvIdx) return false
    }

    if (f.difficulties?.length && f.difficulties.indexOf(s.difficulty) < 0) return false
    if (f.excludeDifficulties?.length && f.excludeDifficulties.indexOf(s.difficulty) >= 0) return false
    if (f.chartTypes?.length && f.chartTypes.indexOf(s.chartType) < 0) return false
    if (incCatSet && !incCatSet[normalizeCatalogCategory(s.category)]) return false
    if (excCatSet && excCatSet[normalizeCatalogCategory(s.category)]) return false
    if (f.musicVersions?.length && f.musicVersions.indexOf(s.version) < 0) return false
    if (f.excludeMusicVersions?.length && f.excludeMusicVersions.indexOf(s.version) >= 0) return false

    if (f.detailLevelMin != null && (s.detailLevel == null || s.detailLevel < f.detailLevelMin)) return false
    if (f.detailLevelMax != null && (s.detailLevel == null || s.detailLevel > f.detailLevelMax)) return false

    if (f.scoreMin != null && (s.score == null || s.score < f.scoreMin)) return false
    if (f.scoreMax != null && (s.score == null || s.score > f.scoreMax)) return false
    if (f.scoreMaxExclusive != null && s.score != null && s.score >= f.scoreMaxExclusive) return false

    if (f.dxStarsMin != null && (s.dxStars == null || s.dxStars < f.dxStarsMin)) return false
    if (f.dxStarsMax != null && (s.dxStars == null || s.dxStars > f.dxStarsMax)) return false
    if (f.dxPercentMin != null && (s.dxPercent == null || s.dxPercent < f.dxPercentMin)) return false
    if (f.dxPercentMax != null && (s.dxPercent == null || s.dxPercent > f.dxPercentMax)) return false

    if (f.fcIn?.length && f.fcIn.indexOf(s.fc) < 0) return false
    if (f.fcNotIn?.length && f.fcNotIn.indexOf(s.fc) >= 0) return false
    if (f.fsIn?.length && f.fsIn.indexOf(s.fs) < 0) return false
    if (f.fsNotIn?.length && f.fsNotIn.indexOf(s.fs) >= 0) return false
    if (typeof f.isNew === 'boolean' && s.isNew !== f.isNew) return false

    if (f.bpmMin != null && (s.bpm == null || s.bpm < f.bpmMin)) return false
    if (f.bpmMax != null && (s.bpm == null || s.bpm > f.bpmMax)) return false
    if (f.playCountMin != null && (s.playCount == null || s.playCount < f.playCountMin)) return false
    if (f.playCountMax != null && (s.playCount == null || s.playCount > f.playCountMax)) return false
    if (f.ratingMin != null && s.rating < f.ratingMin) return false
    if (f.ratingMax != null && s.rating > f.ratingMax) return false

    if (f.totalNotesMin != null && s.totalNotes < f.totalNotesMin) return false
    if (f.totalNotesMax != null && s.totalNotes > f.totalNotesMax) return false
    if (f.tapCountMin != null && s.tapCount < f.tapCountMin) return false
    if (f.tapCountMax != null && s.tapCount > f.tapCountMax) return false
    if (f.holdCountMin != null && s.holdCount < f.holdCountMin) return false
    if (f.holdCountMax != null && s.holdCount > f.holdCountMax) return false
    if (f.slideCountMin != null && s.slideCount < f.slideCountMin) return false
    if (f.slideCountMax != null && s.slideCount > f.slideCountMax) return false
    if (f.touchCountMin != null && s.touchCount < f.touchCountMin) return false
    if (f.touchCountMax != null && s.touchCount > f.touchCountMax) return false
    if (f.breakCountMin != null && s.breakCount < f.breakCountMin) return false
    if (f.breakCountMax != null && s.breakCount > f.breakCountMax) return false

    if (typeof f.charterCollab === 'boolean' && s.isCollabCharter !== f.charterCollab) return false

    if (resolvedCharters.length > 0) {
      const matched =
        f.charterMatchMode === 'all'
          ? resolvedCharters.every((rc) => rc.patterns.some((p) => s.normCharter.includes(p)))
          : resolvedCharters.some((rc) => rc.patterns.some((p) => s.normCharter.includes(p)))
      if (!matched) return false
    }
    if (resolvedExcludeCharters.length > 0) {
      if (resolvedExcludeCharters.some((rc) => rc.patterns.some((p) => s.normCharter.includes(p)))) {
        return false
      }
    }
    if (resolvedArtist && resolvedArtist.patterns.length > 0) {
      if (!resolvedArtist.patterns.some((p) => matchesArtistPattern(s.normArtist, p, resolvedArtist.wordBoundary))) {
        return false
      }
    }
    return true
  })

  const sorted = sortEvalRows(filtered, sortBy, sortOrder)
  const limited = f.limit ? sorted.slice(0, f.limit) : sorted
  return {
    items: limited.map((r) => r.item),
    totalBeforeLimit: sorted.length,
    chips: buildFilterChips(f, resolvedCharters, resolvedArtist),
  }
}

export function countFilterTabBadges(filter: ScoreViewFilter): {
  common: number
  meta: number
  plate: number
  creator: number
  display: number
} {
  const len = (v: unknown) => (Array.isArray(v) ? v.length : 0)
  return {
    common:
      len(filter.difficulties) +
      len(filter.excludeDifficulties) +
      len(filter.chartTypes) +
      (len(filter.levels) || filter.levelMin || filter.levelMax ? 1 : 0) +
      (filter.detailLevelMin != null || filter.detailLevelMax != null ? 1 : 0) +
      (filter.scoreMin != null || filter.scoreMax != null || filter.scoreMaxExclusive != null ? 1 : 0) +
      len(filter.fcIn) +
      len(filter.fcNotIn) +
      (filter.dxStarsMin != null || filter.dxStarsMax != null ? 1 : 0),
    meta:
      len(filter.categories) +
      len(filter.excludeCategories) +
      len(filter.musicVersions) +
      len(filter.excludeMusicVersions) +
      len(filter.fsIn) +
      len(filter.fsNotIn),
    plate: (filter.plate ? 1 : 0) + len(filter.collections),
    creator:
      (filter.artistQuery ? 1 : 0) +
      len(filter.charterQueries) +
      len(filter.excludeCharterQueries) +
      (typeof filter.charterCollab === 'boolean' ? 1 : 0) +
      (filter.totalNotesMin != null ||
      filter.slideCountMin != null ||
      filter.breakCountMin != null ||
      filter.bpmMin != null
        ? 1
        : 0),
    display: filter.limit != null ? 1 : 0,
  }
}
