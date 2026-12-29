// Exact 1:1 port of origin/main frontend/src/constants/plateAssets.ts,
// platePlan.ts, versions.ts, versionScores.model.ts & PlateGridView.model.ts

export type PlatePlan = 'bazhe' | 'jiang' | 'ji' | 'shen' | 'wuwu'

export const PLAN_SHORT_TITLE: Record<PlatePlan, string> = {
  bazhe: '覇者',
  jiang: '将牌',
  ji: '极牌',
  shen: '神牌',
  wuwu: '舞舞',
}

export const PLAN_SHORT_LABELS: Record<PlatePlan, string> = {
  bazhe: '覇',
  jiang: '将',
  ji: '极',
  shen: '神',
  wuwu: '舞舞',
}

export const PLAN_OPTIONS: Array<{ value: PlatePlan; label: string; short: string }> = [
  { value: 'jiang', label: '将牌 (≥100%)', short: '将' },
  { value: 'ji', label: '极牌 (FC)', short: '极' },
  { value: 'shen', label: '神牌 (AP)', short: '神' },
  { value: 'wuwu', label: '舞舞牌 (FDX)', short: '舞舞' },
]

export const CDN_BASE = 'https://cdn.maiscorehub.bakapiano.com'

export interface PlateDefinition {
  id: number
  name: string
  requirement: string
  imageUrl: string
}

export interface VersionPlateSeries {
  key: string
  label: string
  plates: Partial<Record<PlatePlan, PlateDefinition>>
}

export interface VersionVisualMeta {
  versionKey: string
  era: 'dx' | 'legacy'
  title: string
  eraTag: string
  logoId: number | null
  logoUrl: string | null
  legacyLabel?: string
  accent: string
  badgeGradient: string
  includeRemaster?: boolean
  series: VersionPlateSeries[]
}

function makePlateDef(id: number, name: string, requirement: string): PlateDefinition {
  return {
    id,
    name,
    requirement,
    imageUrl: `${CDN_BASE}/game-assets/plates/${id}.webp`,
  }
}

function makeStandardReqs(verLabel: string, includeRemaster = false): Record<PlatePlan, string> {
  const diffRange = includeRemaster ? 'BASIC～Re:MASTER' : 'BASIC～MASTER'
  return {
    bazhe: `${verLabel} 全曲 ${diffRange} CLEAR`,
    jiang: `${verLabel} 全曲 ${diffRange} RANK SSS`,
    ji: `${verLabel} 全曲 ${diffRange} FULL COMBO`,
    shen: `${verLabel} 全曲 ${diffRange} ALL PERFECT`,
    wuwu: `${verLabel} 全曲 ${diffRange} FULL SYNC DX`,
  }
}

function makeStandardSeries(
  key: string,
  label: string,
  verLabel: string,
  ids: { ji: number; jiang: number; shen: number; wuwu: number },
): VersionPlateSeries {
  const reqs = makeStandardReqs(verLabel)
  return {
    key,
    label,
    plates: {
      jiang: makePlateDef(ids.jiang, `${key}将`, reqs.jiang),
      ji: makePlateDef(ids.ji, `${key}極`, reqs.ji),
      shen: makePlateDef(ids.shen, `${key}神`, reqs.shen),
      wuwu: makePlateDef(ids.wuwu, `${key}舞舞`, reqs.wuwu),
    },
  }
}

function makeMeta(
  raw: Omit<VersionVisualMeta, 'logoUrl'> & { logoId: number | null },
): VersionVisualMeta {
  return {
    ...raw,
    logoUrl: raw.logoId !== null ? `${CDN_BASE}/game-assets/versions/${raw.logoId}.webp` : null,
  }
}

export const VERSION_VISUAL_META: Record<string, VersionVisualMeta> = {
  '舞萌DX 2027': makeMeta({
    versionKey: '舞萌DX 2027',
    era: 'dx',
    title: '舞萌DX 2027',
    eraTag: '2027',
    logoId: 26000,
    accent: '#06b6d4',
    badgeGradient: 'linear-gradient(135deg, #06b6d4, #3b82f6)',
    series: [],
  }),
  '舞萌DX 2026': makeMeta({
    versionKey: '舞萌DX 2026',
    era: 'dx',
    title: '舞萌DX 2026',
    eraTag: '彩代',
    logoId: 25500,
    accent: '#ec4899',
    badgeGradient: 'linear-gradient(135deg, #ec4899, #8b5cf6)',
    series: [
      makeStandardSeries('彩', '彩代牌面', '舞萌DX 2026', {
        ji: 609101,
        jiang: 609102,
        shen: 609103,
        wuwu: 609104,
      }),
    ],
  }),
  '舞萌DX 2025': makeMeta({
    versionKey: '舞萌DX 2025',
    era: 'dx',
    title: '舞萌DX 2025',
    eraTag: '鏡代',
    logoId: 25000,
    accent: '#38bdf8',
    badgeGradient: 'linear-gradient(135deg, #38bdf8, #6366f1)',
    series: [
      makeStandardSeries('鏡', '鏡代牌面', '舞萌DX 2025', {
        ji: 559101,
        jiang: 559102,
        shen: 559103,
        wuwu: 559104,
      }),
    ],
  }),
  '舞萌DX 2024': makeMeta({
    versionKey: '舞萌DX 2024',
    era: 'dx',
    title: '舞萌DX 2024',
    eraTag: '双宴代',
    logoId: 24000,
    accent: '#f97316',
    badgeGradient: 'linear-gradient(135deg, #f97316, #eab308)',
    series: [
      makeStandardSeries('双', '双代牌面', '舞萌DX 2024', {
        ji: 459101,
        jiang: 459102,
        shen: 459103,
        wuwu: 459104,
      }),
      makeStandardSeries('宴', '宴代牌面', '舞萌DX 2024', {
        ji: 509101,
        jiang: 509102,
        shen: 509103,
        wuwu: 509104,
      }),
    ],
  }),
  '舞萌DX 2023': makeMeta({
    versionKey: '舞萌DX 2023',
    era: 'dx',
    title: '舞萌DX 2023',
    eraTag: '祭祝代',
    logoId: 23000,
    accent: '#a855f7',
    badgeGradient: 'linear-gradient(135deg, #a855f7, #ec4899)',
    series: [
      makeStandardSeries('祭', '祭代牌面', '舞萌DX 2023', {
        ji: 359101,
        jiang: 359102,
        shen: 359103,
        wuwu: 359104,
      }),
      makeStandardSeries('祝', '祝代牌面', '舞萌DX 2023', {
        ji: 409101,
        jiang: 409102,
        shen: 409103,
        wuwu: 409104,
      }),
    ],
  }),
  '舞萌DX 2022': makeMeta({
    versionKey: '舞萌DX 2022',
    era: 'dx',
    title: '舞萌DX 2022',
    eraTag: '宙星代',
    logoId: 22000,
    accent: '#6366f1',
    badgeGradient: 'linear-gradient(135deg, #4f46e5, #0ea5e9)',
    series: [
      makeStandardSeries('宙', '宙代牌面', '舞萌DX 2022', {
        ji: 259101,
        jiang: 259102,
        shen: 259103,
        wuwu: 259104,
      }),
      makeStandardSeries('星', '星代牌面', '舞萌DX 2022', {
        ji: 309101,
        jiang: 309102,
        shen: 309103,
        wuwu: 309104,
      }),
    ],
  }),
  '舞萌DX 2021': makeMeta({
    versionKey: '舞萌DX 2021',
    era: 'dx',
    title: '舞萌DX 2021',
    eraTag: '爽煌代',
    logoId: 21000,
    accent: '#14b8a6',
    badgeGradient: 'linear-gradient(135deg, #14b8a6, #38bdf8)',
    series: [
      makeStandardSeries('爽', '爽代牌面', '舞萌DX 2021', {
        ji: 159101,
        jiang: 159102,
        shen: 159103,
        wuwu: 159104,
      }),
      makeStandardSeries('煌', '煌代牌面', '舞萌DX 2021', {
        ji: 209101,
        jiang: 209102,
        shen: 209103,
        wuwu: 209104,
      }),
    ],
  }),
  舞萌DX: makeMeta({
    versionKey: '舞萌DX',
    era: 'dx',
    title: '舞萌DX',
    eraTag: '熊華代',
    logoId: 20000,
    accent: '#3b82f6',
    badgeGradient: 'linear-gradient(135deg, #3b82f6, #f472b6)',
    series: [
      makeStandardSeries('熊', '熊代牌面', '舞萌DX', {
        ji: 55101,
        jiang: 55102,
        shen: 55103,
        wuwu: 55104,
      }),
      makeStandardSeries('華', '華代牌面', '舞萌DX', {
        ji: 109101,
        jiang: 109102,
        shen: 109103,
        wuwu: 109104,
      }),
    ],
  }),
  __mai__: makeMeta({
    versionKey: '__mai__',
    era: 'legacy',
    title: '旧框合集',
    eraTag: '舞代',
    logoId: 9999,
    legacyLabel: 'ALL FiNALE',
    accent: '#eab308',
    badgeGradient: 'linear-gradient(135deg, #f59e0b, #ef4444)',
    includeRemaster: true,
    series: [
      {
        key: '舞',
        label: '舞代牌面',
        plates: {
          bazhe: makePlateDef(6148, '覇者', makeStandardReqs('旧框全曲', true).bazhe),
          jiang: makePlateDef(6150, '舞将', makeStandardReqs('旧框全曲', true).jiang),
          ji: makePlateDef(6149, '舞極', makeStandardReqs('旧框全曲', true).ji),
          shen: makePlateDef(6151, '舞神', makeStandardReqs('旧框全曲', true).shen),
          wuwu: makePlateDef(6152, '舞舞舞', makeStandardReqs('旧框全曲', true).wuwu),
        },
      },
    ],
  }),
  finale: makeMeta({
    versionKey: 'finale',
    era: 'legacy',
    title: 'FiNALE',
    eraTag: '輝代',
    logoId: 19900,
    legacyLabel: 'FiNALE',
    accent: '#2563eb',
    badgeGradient: 'linear-gradient(135deg, #2563eb, #06b6d4)',
    series: [
      makeStandardSeries('輝', '輝代牌面', 'maimai FiNALE', {
        ji: 6144,
        jiang: 6145,
        shen: 6146,
        wuwu: 6147,
      }),
    ],
  }),
  'milk+': makeMeta({
    versionKey: 'milk+',
    era: 'legacy',
    title: 'MiLK PLUS',
    eraTag: '雪代',
    logoId: 19500,
    legacyLabel: 'MiLK+',
    accent: '#60a5fa',
    badgeGradient: 'linear-gradient(135deg, #60a5fa, #93c5fd)',
    series: [
      makeStandardSeries('雪', '雪代牌面', 'maimai MiLK PLUS', {
        ji: 6140,
        jiang: 6141,
        shen: 6142,
        wuwu: 6143,
      }),
    ],
  }),
  milk: makeMeta({
    versionKey: 'milk',
    era: 'legacy',
    title: 'MiLK',
    eraTag: '白代',
    logoId: 19000,
    legacyLabel: 'MiLK',
    accent: '#38bdf8',
    badgeGradient: 'linear-gradient(135deg, #38bdf8, #818cf8)',
    series: [
      makeStandardSeries('白', '白代牌面', 'maimai MiLK', {
        ji: 6136,
        jiang: 6137,
        shen: 6138,
        wuwu: 6139,
      }),
    ],
  }),
  'murasaki+': makeMeta({
    versionKey: 'murasaki+',
    era: 'legacy',
    title: 'MURASAKi PLUS',
    eraTag: '菫代',
    logoId: 18500,
    legacyLabel: 'MURASAKi+',
    accent: '#9333ea',
    badgeGradient: 'linear-gradient(135deg, #9333ea, #c084fc)',
    series: [
      makeStandardSeries('菫', '菫代牌面', 'maimai MURASAKi PLUS', {
        ji: 6132,
        jiang: 6133,
        shen: 6134,
        wuwu: 6135,
      }),
    ],
  }),
  murasaki: makeMeta({
    versionKey: 'murasaki',
    era: 'legacy',
    title: 'MURASAKi',
    eraTag: '紫代',
    logoId: 18000,
    legacyLabel: 'MURASAKi',
    accent: '#7c3aed',
    badgeGradient: 'linear-gradient(135deg, #7c3aed, #a855f7)',
    series: [
      makeStandardSeries('紫', '紫代牌面', 'maimai MURASAKi', {
        ji: 6128,
        jiang: 6129,
        shen: 6130,
        wuwu: 6131,
      }),
    ],
  }),
  'pink+': makeMeta({
    versionKey: 'pink+',
    era: 'legacy',
    title: 'PiNK PLUS',
    eraTag: '櫻代',
    logoId: 17000,
    legacyLabel: 'PiNK+',
    accent: '#f472b6',
    badgeGradient: 'linear-gradient(135deg, #f472b6, #fb7185)',
    series: [
      makeStandardSeries('櫻', '櫻代牌面', 'maimai PiNK PLUS', {
        ji: 6124,
        jiang: 6125,
        shen: 6126,
        wuwu: 6127,
      }),
    ],
  }),
  pink: makeMeta({
    versionKey: 'pink',
    era: 'legacy',
    title: 'PiNK',
    eraTag: '桃代',
    logoId: 16000,
    legacyLabel: 'PiNK',
    accent: '#ec4899',
    badgeGradient: 'linear-gradient(135deg, #ec4899, #f472b6)',
    series: [
      makeStandardSeries('桃', '桃代牌面', 'maimai PiNK', {
        ji: 6120,
        jiang: 6121,
        shen: 6122,
        wuwu: 6123,
      }),
    ],
  }),
  'orange+': makeMeta({
    versionKey: 'orange+',
    era: 'legacy',
    title: 'ORANGE PLUS',
    eraTag: '暁代',
    logoId: 15000,
    legacyLabel: 'ORANGE+',
    accent: '#fb923c',
    badgeGradient: 'linear-gradient(135deg, #ea580c, #fb923c)',
    series: [
      makeStandardSeries('暁', '暁代牌面', 'maimai ORANGE PLUS', {
        ji: 6116,
        jiang: 6117,
        shen: 6118,
        wuwu: 6119,
      }),
    ],
  }),
  orange: makeMeta({
    versionKey: 'orange',
    era: 'legacy',
    title: 'ORANGE',
    eraTag: '橙代',
    logoId: 14000,
    legacyLabel: 'ORANGE',
    accent: '#f97316',
    badgeGradient: 'linear-gradient(135deg, #f97316, #f59e0b)',
    series: [
      makeStandardSeries('橙', '橙代牌面', 'maimai ORANGE', {
        ji: 6112,
        jiang: 6113,
        shen: 6114,
        wuwu: 6115,
      }),
    ],
  }),
  'green+': makeMeta({
    versionKey: 'green+',
    era: 'legacy',
    title: 'GreeN PLUS',
    eraTag: '檄代',
    logoId: 13000,
    legacyLabel: 'GreeN+',
    accent: '#16a34a',
    badgeGradient: 'linear-gradient(135deg, #16a34a, #4ade80)',
    series: [
      makeStandardSeries('檄', '檄代牌面', 'maimai GreeN PLUS', {
        ji: 6108,
        jiang: 6109,
        shen: 6110,
        wuwu: 6111,
      }),
    ],
  }),
  green: makeMeta({
    versionKey: 'green',
    era: 'legacy',
    title: 'GreeN',
    eraTag: '超代',
    logoId: 12000,
    legacyLabel: 'GreeN',
    accent: '#22c55e',
    badgeGradient: 'linear-gradient(135deg, #22c55e, #84cc16)',
    series: [
      makeStandardSeries('超', '超代牌面', 'maimai GreeN', {
        ji: 6104,
        jiang: 6105,
        shen: 6106,
        wuwu: 6107,
      }),
    ],
  }),
  maimai: makeMeta({
    versionKey: 'maimai',
    era: 'legacy',
    title: 'maimai / PLUS',
    eraTag: '真代',
    logoId: 10000,
    legacyLabel: 'maimai',
    accent: '#0ea5e9',
    badgeGradient: 'linear-gradient(135deg, #0284c7, #38bdf8)',
    series: [
      {
        key: '真',
        label: '真代牌面',
        plates: {
          ji: makePlateDef(6101, '真極', makeStandardReqs('maimai PLUS 之前').ji),
          shen: makePlateDef(6102, '真神', makeStandardReqs('maimai PLUS 之前').shen),
          wuwu: makePlateDef(6103, '真舞舞', makeStandardReqs('maimai PLUS 之前').wuwu),
        },
      },
    ],
  }),
}

export function getVersionVisualMeta(versionKey: string): VersionVisualMeta {
  return (
    VERSION_VISUAL_META[versionKey] ??
    makeMeta({
      versionKey,
      era: 'dx',
      title: versionKey,
      eraTag: versionKey,
      logoId: null,
      legacyLabel: versionKey,
      accent: '#64748b',
      badgeGradient: 'linear-gradient(135deg, #475569, #64748b)',
      series: [],
    })
  )
}

export function getAvailablePlansForVersion(versionKey: string): PlatePlan[] {
  const meta = getVersionVisualMeta(versionKey)
  if (meta.versionKey === '__mai__') {
    return ['bazhe', 'jiang', 'ji', 'shen', 'wuwu']
  }
  if (meta.versionKey === 'maimai') {
    return ['ji', 'shen', 'wuwu']
  }
  return ['jiang', 'ji', 'shen', 'wuwu']
}

export function getPlanIconAsset(plan: PlatePlan): string {
  switch (plan) {
    case 'bazhe':
      return '/assets/mai/UI_TTR_Rank_A.png'
    case 'jiang':
      return '/assets/mai/UI_TTR_Rank_SSS.png'
    case 'ji':
      return '/assets/mai/UI_MSS_MBase_Icon_FC.png'
    case 'shen':
      return '/assets/mai/UI_MSS_MBase_Icon_AP.png'
    case 'wuwu':
      return '/assets/mai/UI_MSS_MBase_Icon_FSD.png'
  }
}

export const VERSION_ORDER: string[] = [
  '舞萌DX 2027',
  '舞萌DX 2026',
  '舞萌DX 2025',
  '舞萌DX 2024',
  '舞萌DX 2023',
  '舞萌DX 2022',
  '舞萌DX 2021',
  '舞萌DX',
  'finale',
  'milk+',
  'milk',
  'murasaki+',
  'murasaki',
  'pink+',
  'pink',
  'orange+',
  'orange',
  'green+',
  'green',
  'maimai+',
  'maimai',
]

export const MAI_LEGACY_VERSIONS: string[] = [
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

export function getVersionDisplayName(version: string): string {
  const meta = VERSION_VISUAL_META[version]
  if (meta) return `${meta.title} (${meta.eraTag})`
  return version
}

export function getVersionSortIndex(version: string): number {
  const index = VERSION_ORDER.indexOf(version)
  return index === -1 ? VERSION_ORDER.length : index
}

export function parseLevelValue(value: string): number | null {
  const match = /^([0-9]+(?:\.[0-9]+)?)(\+)?$/.exec(value.trim())
  if (!match) return null
  const base = parseFloat(match[1])
  if (!Number.isFinite(base)) return null
  return base + (match[2] ? 0.1 : 0)
}

const FC_RANK: Record<string, number> = {
  fc: 0,
  'fc+': 1,
  fcp: 1,
  ap: 2,
  'ap+': 3,
  app: 3,
}

const FS_RANK: Record<string, number> = {
  sync: -1,
  fs: 0,
  'fs+': 1,
  fsp: 1,
  fdx: 2,
  fsd: 2,
  'fdx+': 3,
  fdxp: 3,
  'fsd+': 3,
  fsdp: 3,
}

export function statusMeetsFcBucket(
  value: string | null | undefined,
  bucket: 'fc' | 'fc+' | 'ap' | 'ap+',
): boolean {
  const rank = FC_RANK[(value || '').trim().toLowerCase()]
  const threshold = FC_RANK[bucket]
  return rank !== undefined && rank >= threshold
}

export function statusMeetsFsBucket(
  value: string | null | undefined,
  bucket: 'sync' | 'fs' | 'fs+' | 'fdx' | 'fdx+',
): boolean {
  const rank = FS_RANK[(value || '').trim().toLowerCase()]
  const threshold = FS_RANK[bucket]
  return rank !== undefined && rank >= threshold
}

const RANK_FILE_BY_KEY: Record<string, string> = {
  'SSS+': '/assets/mai/UI_TTR_Rank_SSSp.png',
  SSS: '/assets/mai/UI_TTR_Rank_SSS.png',
  'SS+': '/assets/mai/UI_TTR_Rank_SSp.png',
  SS: '/assets/mai/UI_TTR_Rank_SS.png',
  'S+': '/assets/mai/UI_TTR_Rank_Sp.png',
  S: '/assets/mai/UI_TTR_Rank_S.png',
  AAA: '/assets/mai/UI_TTR_Rank_AAA.png',
  AA: '/assets/mai/UI_TTR_Rank_AA.png',
  A: '/assets/mai/UI_TTR_Rank_A.png',
}

const STATUS_FILE_BY_KEY: Record<string, { asset: string; label: string }> = {
  fc: { asset: '/assets/mai/UI_MSS_MBase_Icon_FC.png', label: 'FC' },
  'fc+': { asset: '/assets/mai/UI_MSS_MBase_Icon_FCp.png', label: 'FC+' },
  fcp: { asset: '/assets/mai/UI_MSS_MBase_Icon_FCp.png', label: 'FC+' },
  ap: { asset: '/assets/mai/UI_MSS_MBase_Icon_AP.png', label: 'AP' },
  'ap+': { asset: '/assets/mai/UI_MSS_MBase_Icon_APp.png', label: 'AP+' },
  app: { asset: '/assets/mai/UI_MSS_MBase_Icon_APp.png', label: 'AP+' },
  fs: { asset: '/assets/mai/UI_MSS_MBase_Icon_FS.png', label: 'FS' },
  'fs+': { asset: '/assets/mai/UI_MSS_MBase_Icon_FSp.png', label: 'FS+' },
  fsp: { asset: '/assets/mai/UI_MSS_MBase_Icon_FSp.png', label: 'FS+' },
  fdx: { asset: '/assets/mai/UI_MSS_MBase_Icon_FSD.png', label: 'FDX' },
  'fdx+': { asset: '/assets/mai/UI_MSS_MBase_Icon_FSDp.png', label: 'FDX+' },
  fdxp: { asset: '/assets/mai/UI_MSS_MBase_Icon_FSDp.png', label: 'FDX+' },
  fsd: { asset: '/assets/mai/UI_MSS_MBase_Icon_FSD.png', label: 'FDX' },
  'fsd+': { asset: '/assets/mai/UI_MSS_MBase_Icon_FSDp.png', label: 'FDX+' },
  fsdp: { asset: '/assets/mai/UI_MSS_MBase_Icon_FSDp.png', label: 'FDX+' },
}

export function getRankAsset(rankKey: string): string {
  return RANK_FILE_BY_KEY[rankKey] || ''
}

export function getStatusAsset(key: string): string {
  return STATUS_FILE_BY_KEY[(key || '').trim().toLowerCase()]?.asset || ''
}

export function isPlateCompleted(
  score: { scoreNum?: number; fc?: string | null; fs?: string | null } | null | undefined,
  plan: PlatePlan,
): boolean {
  if (!score) return false
  switch (plan) {
    case 'bazhe':
      return typeof score.scoreNum === 'number' && score.scoreNum >= 80
    case 'jiang':
      return typeof score.scoreNum === 'number' && score.scoreNum >= 100
    case 'ji':
      return statusMeetsFcBucket(score.fc, 'fc')
    case 'shen':
      return statusMeetsFcBucket(score.fc, 'ap')
    case 'wuwu':
      return statusMeetsFsBucket(score.fs, 'fdx')
  }
}

export interface PlateTileBadge {
  asset: string
  alt: string
  isRank: boolean
  exceeded: boolean
}

export function getCompletedPlateTileBadge(
  score: { scoreNum?: number; fc?: string | null; fs?: string | null } | null | undefined,
  plan: PlatePlan,
): PlateTileBadge | null {
  if (!score || !isPlateCompleted(score, plan)) return null

  if (plan === 'jiang' || plan === 'bazhe') {
    const val = typeof score.scoreNum === 'number' ? score.scoreNum : 0
    let rankKey = ''
    if (val >= 100.5) rankKey = 'SSS+'
    else if (val >= 100) rankKey = 'SSS'
    else if (val >= 99.5) rankKey = 'SS+'
    else if (val >= 99) rankKey = 'SS'
    else if (val >= 98) rankKey = 'S+'
    else if (val >= 97) rankKey = 'S'
    else if (val >= 94) rankKey = 'AAA'
    else if (val >= 90) rankKey = 'AA'
    else if (val >= 80) rankKey = 'A'
    const asset = RANK_FILE_BY_KEY[rankKey]
    if (!asset) return null
    return {
      asset,
      alt: rankKey,
      isRank: true,
      exceeded: plan === 'jiang' ? val >= 100.5 : val >= 100,
    }
  }

  if (plan === 'ji' || plan === 'shen') {
    const meta = STATUS_FILE_BY_KEY[(score.fc || '').toLowerCase()]
    if (!meta) return null
    return {
      asset: meta.asset,
      alt: meta.label,
      isRank: false,
      exceeded: plan === 'ji' ? meta.label !== 'FC' : meta.label === 'AP+',
    }
  }

  const meta = STATUS_FILE_BY_KEY[(score.fs || '').toLowerCase()]
  if (!meta) return null
  return {
    asset: meta.asset,
    alt: meta.label,
    isRank: false,
    exceeded: meta.label === 'FDX+',
  }
}

export function getUncompletedScoreLabel(
  score: { scoreNum?: number } | null | undefined,
  plan: PlatePlan,
): string | null {
  if (plan !== 'jiang' && plan !== 'bazhe') return null
  const val = typeof score?.scoreNum === 'number' ? score.scoreNum : 0
  if (val <= 0) return null
  return `${val.toFixed(2)}%`
}

export function getUncompletedStatusBadge(
  score: { fc?: string | null; fs?: string | null } | null | undefined,
  plan: PlatePlan,
): PlateTileBadge | null {
  if (!score || isPlateCompleted(score as { scoreNum?: number; fc?: string | null; fs?: string | null }, plan)) {
    return null
  }
  if (plan === 'ji' || plan === 'shen') {
    const meta = STATUS_FILE_BY_KEY[(score.fc || '').toLowerCase()]
    if (!meta) return null
    return { asset: meta.asset, alt: meta.label, isRank: false, exceeded: false }
  }
  if (plan === 'wuwu') {
    const meta = STATUS_FILE_BY_KEY[(score.fs || '').toLowerCase()]
    if (!meta) return null
    return { asset: meta.asset, alt: meta.label, isRank: false, exceeded: false }
  }
  return null
}

// ===== Badge filter & summary model (1:1 port of ScoreSummaryBadges.model.ts) =====

export type RankBucket = 'SSS+' | 'SSS' | 'SS+' | 'SS' | 'S+' | 'S' | 'AAA' | 'CLEAR'
export type FcBucket = 'ap+' | 'ap' | 'fc+' | 'fc'
export type FsBucket = 'fdx+' | 'fdx' | 'fs+' | 'fs' | 'sync'
export type BadgeFilterKind = 'rank' | 'fc' | 'fs'
export type BadgeFilterMode = 'include' | 'exclude'

export interface BadgeFilter {
  kind: BadgeFilterKind
  bucket: string
  mode: BadgeFilterMode
}

export const RANK_ORDER: RankBucket[] = ['SSS+', 'SSS', 'SS+', 'SS', 'S+', 'S', 'AAA', 'CLEAR']
export const FC_ORDER: FcBucket[] = ['ap+', 'ap', 'fc+', 'fc']
export const FS_ORDER: FsBucket[] = ['fdx+', 'fdx', 'fs+', 'fs', 'sync']

export function cycleBadgeFilter(
  current: BadgeFilter | null,
  kind: BadgeFilterKind,
  bucket: string,
): BadgeFilter | null {
  if (!current || current.kind !== kind || current.bucket !== bucket) {
    return { kind, bucket, mode: 'include' }
  }
  if (current.mode === 'include') {
    return { kind, bucket, mode: 'exclude' }
  }
  return null
}

const RANK_THRESHOLDS: Record<RankBucket, number> = {
  'SSS+': 100.5,
  SSS: 100,
  'SS+': 99.5,
  SS: 99,
  'S+': 98,
  S: 97,
  AAA: 94,
  CLEAR: 80,
}

export function matchesBadgeFilter(
  item: { scoreNum: number; fc?: string | null; fs?: string | null },
  filter: BadgeFilter | null,
): boolean {
  if (!filter) return true
  let matched = false
  if (filter.kind === 'rank') {
    const threshold = RANK_THRESHOLDS[filter.bucket as RankBucket]
    matched = threshold !== undefined && item.scoreNum >= threshold
  } else if (filter.kind === 'fc') {
    matched = statusMeetsFcBucket(item.fc, filter.bucket as FcBucket)
  } else if (filter.kind === 'fs') {
    matched = statusMeetsFsBucket(item.fs, filter.bucket as FsBucket)
  }
  return filter.mode === 'include' ? matched : !matched
}

export interface ScoreSummaryPayload {
  total: number
  played: number
  averageText: string
  ranks: Array<{ key: RankBucket; asset: string; count: number; total: number }>
  fcCounts: Array<{ key: FcBucket; label: string; asset: string; count: number; total: number }>
  fsCounts: Array<{ key: FsBucket; label: string; asset: string; count: number; total: number }>
}

export function computeSummaryPayload(
  items: Array<{ scoreNum: number; fc?: string | null; fs?: string | null; played?: boolean }>,
): ScoreSummaryPayload {
  const total = items.length
  let played = 0
  let sum = 0
  const rc: Record<RankBucket, number> = {
    'SSS+': 0,
    SSS: 0,
    'SS+': 0,
    SS: 0,
    'S+': 0,
    S: 0,
    AAA: 0,
    CLEAR: 0,
  }
  const fcc: Record<FcBucket, number> = { 'ap+': 0, ap: 0, 'fc+': 0, fc: 0 }
  const fsc: Record<FsBucket, number> = { 'fdx+': 0, fdx: 0, 'fs+': 0, fs: 0, sync: 0 }

  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (it.scoreNum > 0) {
      played += 1
      sum += it.scoreNum
      if (it.scoreNum >= 100.5) rc['SSS+']++
      if (it.scoreNum >= 100) rc.SSS++
      if (it.scoreNum >= 99.5) rc['SS+']++
      if (it.scoreNum >= 99) rc.SS++
      if (it.scoreNum >= 98) rc['S+']++
      if (it.scoreNum >= 97) rc.S++
      if (it.scoreNum >= 94) rc.AAA++
      if (it.scoreNum >= 80) rc.CLEAR++
    }
    if (statusMeetsFcBucket(it.fc, 'ap+')) fcc['ap+']++
    if (statusMeetsFcBucket(it.fc, 'ap')) fcc.ap++
    if (statusMeetsFcBucket(it.fc, 'fc+')) fcc['fc+']++
    if (statusMeetsFcBucket(it.fc, 'fc')) fcc.fc++
    if (statusMeetsFsBucket(it.fs, 'fdx+')) fsc['fdx+']++
    if (statusMeetsFsBucket(it.fs, 'fdx')) fsc.fdx++
    if (statusMeetsFsBucket(it.fs, 'fs+')) fsc['fs+']++
    if (statusMeetsFsBucket(it.fs, 'fs')) fsc.fs++
    if (statusMeetsFsBucket(it.fs, 'sync')) fsc.sync++
  }

  return {
    total,
    played,
    averageText: played > 0 ? `${(sum / played).toFixed(4)}%` : '-',
    ranks: RANK_ORDER.map((key) => ({
      key,
      asset: RANK_FILE_BY_KEY[key] || '',
      count: rc[key],
      total,
    })),
    fcCounts: FC_ORDER.map((key) => ({
      key,
      label: key.toUpperCase(),
      asset: STATUS_FILE_BY_KEY[key]?.asset || '',
      count: fcc[key],
      total,
    })),
    fsCounts: FS_ORDER.map((key) => ({
      key,
      label: key.toUpperCase(),
      asset: key === 'sync' ? '/assets/mai/UI_MSS_MBase_Icon_FS.png' : STATUS_FILE_BY_KEY[key]?.asset || '',
      count: fsc[key],
      total,
    })),
  }
}

export function formatPlatePercent(completed: number, total: number): string {
  if (total <= 0) return '0%'
  const value = (completed / total) * 100
  if (value === 0 || value === 100) return `${Math.round(value)}%`
  return `${value.toFixed(1)}%`
}
