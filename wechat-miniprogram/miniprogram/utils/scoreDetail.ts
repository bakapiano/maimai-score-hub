// 1:1 port of origin/main ScoreRatingCalculatorSection, ScoreDetailBudgetTable & Legacy Calculator Table

export type NoteKey = 'tap' | 'hold' | 'slide' | 'touch' | 'break'
export type CalculatorMode = '0+' | '100-' | '101-'
export type JudgementKey = 'perfect' | 'great' | 'good' | 'miss'

export interface NoteStats {
  tap: number
  hold: number
  slide: number
  touch: number
  breakCount: number
  total: number
  hasBreakdown: boolean
}

const RATING_COEFFICIENT_TABLE: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [10, 1.6],
  [20, 3.2],
  [30, 4.8],
  [40, 6.4],
  [50, 8.0],
  [60, 9.6],
  [70, 11.2],
  [75, 12.0],
  [79.9999, 12.8],
  [80, 13.6],
  [90, 15.2],
  [94, 16.8],
  [96.9999, 17.6],
  [97, 20.0],
  [98, 20.3],
  [98.9999, 20.6],
  [99, 20.8],
  [99.5, 21.1],
  [99.9999, 21.4],
  [100, 21.6],
  [100.4999, 22.2],
  [100.5, 22.4],
]

const RANK_ASSET: Record<string, string> = {
  'SSS+': '/assets/mai/UI_TTR_Rank_SSSp.png',
  SSS: '/assets/mai/UI_TTR_Rank_SSS.png',
  'SS+': '/assets/mai/UI_TTR_Rank_SSp.png',
  SS: '/assets/mai/UI_TTR_Rank_SS.png',
  'S+': '/assets/mai/UI_TTR_Rank_Sp.png',
  S: '/assets/mai/UI_TTR_Rank_S.png',
}

const BASIC_WEIGHTS = {
  perfect: { tap: 1, hold: 2, slide: 3, touch: 1, break: 5 },
  great: { tap: 0.8, hold: 1.6, slide: 2.4, touch: 0.8, break: [4, 3, 2.5] as readonly number[] },
  good: { tap: 0.5, hold: 1, slide: 1.5, touch: 0.5, break: 2 },
  miss: { tap: 0, hold: 0, slide: 0, touch: 0, break: 0 },
}

const BREAK_BONUS = {
  criticalPerfect: 1,
  perfect: [0.75, 0.5] as readonly number[],
  great: 0.4,
  good: 0.3,
  miss: 0,
}

function getRatingCoefficient(achievement: number): number {
  for (let i = 0; i < RATING_COEFFICIENT_TABLE.length; i += 1) {
    const next = RATING_COEFFICIENT_TABLE[i + 1]
    if (!next || achievement < next[0]) {
      return RATING_COEFFICIENT_TABLE[i][1]
    }
  }
  return RATING_COEFFICIENT_TABLE[RATING_COEFFICIENT_TABLE.length - 1][1]
}

export function calculateDxRating(chartConstant: number, achievement: number): number {
  return Math.floor(
    (getRatingCoefficient(achievement) * chartConstant * Math.min(100.5, achievement)) / 100,
  )
}

function getRankFromAchievement(achievement: number): string {
  if (achievement >= 100.5) return 'SSS+'
  if (achievement >= 100) return 'SSS'
  if (achievement >= 99.5) return 'SS+'
  if (achievement >= 99) return 'SS'
  if (achievement >= 98) return 'S+'
  return 'S'
}

export interface RatingThresholdRow {
  achievementText: string
  rank: string
  rankAsset: string
  rating: number
  gain: number
  reached: boolean
}

export function buildRatingThresholds(
  chartConstant: number,
  ratingBaseline: number,
  currentScore: number,
): RatingThresholdRow[] {
  if (!Number.isFinite(chartConstant) || chartConstant <= 0) return []
  const rows: RatingThresholdRow[] = []
  let previousRating = calculateDxRating(chartConstant, 96.9999)
  for (let a4 = 970000; a4 <= 1005000; a4 += 1) {
    const achievement = a4 / 10000
    const rating = calculateDxRating(chartConstant, achievement)
    if (rating > previousRating) {
      const rank = getRankFromAchievement(achievement)
      rows.push({
        achievementText: `${achievement.toFixed(4)}%`,
        rank,
        rankAsset: RANK_ASSET[rank] || '',
        rating,
        gain: Math.max(0, rating - ratingBaseline),
        reached: currentScore >= achievement - 1e-6,
      })
      previousRating = rating
    }
  }
  return rows.reverse()
}

export function parseCompactNoteStats(notes?: number[] | null): NoteStats {
  if (!Array.isArray(notes) || notes.length < 4) {
    return { tap: 0, hold: 0, slide: 0, touch: 0, breakCount: 0, total: 0, hasBreakdown: false }
  }
  const tap = Number(notes[0]) || 0
  const hold = Number(notes[1]) || 0
  const slide = Number(notes[2]) || 0
  const touch = notes.length >= 5 ? Number(notes[3]) || 0 : 0
  const breakCount = notes.length >= 5 ? Number(notes[4]) || 0 : Number(notes[3]) || 0
  const total = tap + hold + slide + touch + breakCount
  return { tap, hold, slide, touch, breakCount, total, hasBreakdown: total > 0 }
}

function fmtPercent(v: number): string {
  return Number.isFinite(v) ? `${v.toFixed(4)}%` : '-'
}

function fmtEq(v: number): string {
  return Number.isFinite(v) ? v.toFixed(2).replace(/\.?0+$/, '') : '-'
}

export interface LegacyCellLine {
  text: string
  highlight: boolean
}

export interface LegacyNoteRow {
  key: string
  label: string
  color: string
  bg: string
  countText: string
  perfect: LegacyCellLine[]
  great: LegacyCellLine[]
  good: LegacyCellLine[]
  miss: LegacyCellLine[]
}

export function buildLegacyTable(stats: NoteStats, mode: CalculatorMode): LegacyNoteRow[] {
  if (!stats.hasBreakdown) return []
  const wTotal =
    stats.tap * 1 + stats.hold * 2 + stats.slide * 3 + stats.touch * 1 + stats.breakCount * 5
  if (wTotal <= 0) return []
  const bc = stats.breakCount

  const cellText = (key: NoteKey, j: JudgementKey): LegacyCellLine[] => {
    const countMap: Record<NoteKey, number> = {
      tap: stats.tap,
      hold: stats.hold,
      slide: stats.slide,
      touch: stats.touch,
      break: stats.breakCount,
    }
    if (countMap[key] <= 0) return [{ text: '-', highlight: false }]
    if (key === 'break' && bc > 0 && j === 'perfect') {
      const crit = BREAK_BONUS.criticalPerfect / bc
      if (mode === '100-') {
        return [
          { text: fmtPercent(crit), highlight: true },
          { text: fmtPercent(BREAK_BONUS.perfect[0] / bc), highlight: false },
          { text: fmtPercent(crit - BREAK_BONUS.perfect[1] / bc), highlight: false },
        ]
      }
      if (mode === '101-') {
        return [
          { text: fmtPercent(0), highlight: true },
          { text: fmtPercent(BREAK_BONUS.perfect[0] / bc - crit), highlight: false },
          { text: fmtPercent(BREAK_BONUS.perfect[1] / bc - crit), highlight: false },
        ]
      }
      const pBase = (BASIC_WEIGHTS.perfect.break / wTotal) * 100
      return [
        { text: fmtPercent(pBase + crit), highlight: true },
        { text: fmtPercent(pBase + BREAK_BONUS.perfect[0] / bc), highlight: false },
        { text: fmtPercent(pBase + BREAK_BONUS.perfect[1] / bc), highlight: false },
      ]
    }
    if (key === 'break' && bc > 0 && j === 'great') {
      const pBase = (BASIC_WEIGHTS.perfect.break / wTotal) * 100
      const crit = mode === '101-' ? BREAK_BONUS.criticalPerfect / bc : 0
      const sub = mode === '100-' || mode === '101-'
      return BASIC_WEIGHTS.great.break.map((w) => {
        const bg = (w / wTotal) * 100 + BREAK_BONUS.great / bc
        return { text: fmtPercent(sub ? bg - pBase - crit : bg), highlight: false }
      })
    }
    let w = 0
    let bonus = 0
    if (mode === '0+') {
      const raw = BASIC_WEIGHTS[j][key]
      w = typeof raw === 'number' ? raw : 0
      bonus = typeof BREAK_BONUS[j] === 'number' ? (BREAK_BONUS[j] as number) : 0
    } else if (j === 'perfect') {
      w = BASIC_WEIGHTS.miss[key]
      bonus = 0
    } else if (j === 'great') {
      w = BASIC_WEIGHTS.perfect[key] - (BASIC_WEIGHTS.great[key] as number)
      bonus = BREAK_BONUS.great
    } else if (j === 'good') {
      w = BASIC_WEIGHTS.perfect[key] - BASIC_WEIGHTS.good[key]
      bonus =
        mode === '101-'
          ? BREAK_BONUS.criticalPerfect - BREAK_BONUS.good
          : BREAK_BONUS.miss - BREAK_BONUS.good
    } else {
      w = BASIC_WEIGHTS.perfect[key]
      bonus = mode === '101-' ? BREAK_BONUS.criticalPerfect : BREAK_BONUS.miss
    }
    let pct = (w / wTotal) * 100
    if (key === 'break') pct += bonus / bc
    if (mode === '100-' || mode === '101-') pct = -pct
    return [{ text: fmtPercent(pct), highlight: false }]
  }

  const rows: LegacyNoteRow[] = [
    {
      key: 'total',
      label: 'TOTAL',
      color: '#495057',
      bg: 'rgba(134,142,150,0.14)',
      countText: String(stats.total),
      perfect: [{ text: '-', highlight: false }],
      great: [{ text: '-', highlight: false }],
      good: [{ text: '-', highlight: false }],
      miss: [{ text: '-', highlight: false }],
    },
  ]

  const defs: Array<{ key: NoteKey; label: string; color: string; bg: string; count: number }> = [
    { key: 'tap', label: 'TAP', color: '#228be6', bg: 'rgba(34,139,230,0.12)', count: stats.tap },
    { key: 'hold', label: 'HOLD', color: '#2f9e44', bg: 'rgba(64,192,87,0.12)', count: stats.hold },
    { key: 'slide', label: 'SLIDE', color: '#9c36b5', bg: 'rgba(190,75,219,0.12)', count: stats.slide },
    { key: 'touch', label: 'TOUCH', color: '#0c8599', bg: 'rgba(21,170,191,0.12)', count: stats.touch },
    { key: 'break', label: 'BREAK', color: '#e8590c', bg: 'rgba(253,126,20,0.12)', count: stats.breakCount },
  ]

  for (const d of defs) {
    if (d.count <= 0) continue
    rows.push({
      key: d.key,
      label: d.label,
      color: d.color,
      bg: d.bg,
      countText: String(d.count),
      perfect: cellText(d.key, 'perfect'),
      great: cellText(d.key, 'great'),
      good: cellText(d.key, 'good'),
      miss: cellText(d.key, 'miss'),
    })
  }
  return rows
}

export interface BudgetNoteRow {
  label: string
  color: string
  count: number
  greatEq: string
  goodEq: string
  missEq: string
}

export interface BreakEquivRow {
  judgement: string
  tone: string
  items: Array<{ scoreLabel: string; eq: string }>
}

export interface BudgetTableView {
  hasData: boolean
  totalNotes: number
  maxDxScore: number
  targetBudgetText: string
  tapGreatLossText: string
  maxTapGreat: number
  rows: BudgetNoteRow[]
  breakCount: number
  breakRows: BreakEquivRow[]
}

export const TARGET_ACHIEVEMENT_LIST = [
  { value: 100.5, label: '100.5%' },
  { value: 100, label: '100%' },
  { value: 99.5, label: '99.5%' },
  { value: 99, label: '99%' },
  { value: 98, label: '98%' },
  { value: 97, label: '97%' },
]

export function buildBudgetTable(stats: NoteStats, targetAchievement: number): BudgetTableView {
  if (!stats.hasBreakdown) {
    return {
      hasData: false,
      totalNotes: 0,
      maxDxScore: 0,
      targetBudgetText: '-',
      tapGreatLossText: '-',
      maxTapGreat: 0,
      rows: [],
      breakCount: 0,
      breakRows: [],
    }
  }

  const weightTotal =
    stats.tap * 1 + stats.hold * 2 + stats.slide * 3 + stats.touch * 1 + stats.breakCount * 5
  if (weightTotal <= 0) {
    return {
      hasData: false,
      totalNotes: stats.total,
      maxDxScore: stats.total * 3,
      targetBudgetText: '-',
      tapGreatLossText: '-',
      maxTapGreat: 0,
      rows: [],
      breakCount: 0,
      breakRows: [],
    }
  }

  const targetBudget = Math.max(0, 101 - targetAchievement)
  const tapGreatLoss = ((1 - 0.8) / weightTotal) * 100
  const maxTapGreat = Math.min(stats.tap, Math.floor((targetBudget + 1e-9) / tapGreatLoss))

  const noteDefs: Array<{ label: string; color: string; count: number; w: number }> = [
    { label: 'TAP', color: '#228be6', count: stats.tap, w: 1 },
    { label: 'TOUCH', color: '#15aabf', count: stats.touch, w: 1 },
    { label: 'HOLD', color: '#40c057', count: stats.hold, w: 2 },
    { label: 'SLIDE', color: '#be4bdb', count: stats.slide, w: 3 },
  ]

  const rows: BudgetNoteRow[] = noteDefs
    .filter((d) => d.count > 0)
    .map((d) => ({
      label: d.label,
      color: d.color,
      count: d.count,
      greatEq: fmtEq((((d.w - d.w * 0.8) / weightTotal) * 100) / tapGreatLoss),
      goodEq: fmtEq((((d.w - d.w * 0.5) / weightTotal) * 100) / tapGreatLoss),
      missEq: fmtEq(((d.w / weightTotal) * 100) / tapGreatLoss),
    }))

  const breakRows: BreakEquivRow[] = []
  const bc = stats.breakCount
  if (bc > 0) {
    breakRows.push({
      judgement: 'Perfect',
      tone: 'perfect',
      items: [
        { scoreLabel: '2550', eq: fmtEq((1 - 0.75) / bc / tapGreatLoss) },
        { scoreLabel: '2500', eq: fmtEq((1 - 0.5) / bc / tapGreatLoss) },
      ],
    })
    breakRows.push({
      judgement: 'Great',
      tone: 'great',
      items: [
        { scoreLabel: '2000', eq: fmtEq((((5 - 4) / weightTotal) * 100 + (1 - 0.4) / bc) / tapGreatLoss) },
        { scoreLabel: '1500', eq: fmtEq((((5 - 3) / weightTotal) * 100 + (1 - 0.4) / bc) / tapGreatLoss) },
        { scoreLabel: '1250', eq: fmtEq((((5 - 2.5) / weightTotal) * 100 + (1 - 0.4) / bc) / tapGreatLoss) },
      ],
    })
    breakRows.push({
      judgement: 'Good',
      tone: 'good',
      items: [
        { scoreLabel: '1000', eq: fmtEq((((5 - 2) / weightTotal) * 100 + (1 - 0.3) / bc) / tapGreatLoss) },
      ],
    })
    breakRows.push({
      judgement: 'Miss',
      tone: 'miss',
      items: [
        { scoreLabel: '0', eq: fmtEq(((5 / weightTotal) * 100 + 1 / bc) / tapGreatLoss) },
      ],
    })
  }

  return {
    hasData: true,
    totalNotes: stats.total,
    maxDxScore: stats.total * 3,
    targetBudgetText: `${targetBudget.toFixed(4)}%`,
    tapGreatLossText: `${tapGreatLoss.toFixed(4)}%`,
    maxTapGreat,
    rows,
    breakCount: bc,
    breakRows,
  }
}
