import { ScoreHistoryDayOption, ScoreChangeItem } from './types'

export interface ScoreHistorySettings {
  dayStartHour: number
  mergeSameChart: boolean
  keyChangesOnly: boolean
}

export const DEFAULT_HISTORY_SETTINGS: ScoreHistorySettings = {
  dayStartHour: 6,
  mergeSameChart: true,
  keyChangesOnly: false,
}

export function formatLocalKey(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function businessDayKey(value: string | number, dayStartHour: number): string {
  const date = new Date(value)
  const boundary = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
    dayStartHour,
  )
  if (date.getTime() < boundary.getTime()) {
    boundary.setDate(boundary.getDate() - 1)
  }
  return formatLocalKey(boundary)
}

export function businessDayRange(key: string, dayStartHour: number): { from: number; to: number } {
  const parts = key.split('-').map(Number)
  const from = new Date(parts[0], parts[1] - 1, parts[2], dayStartHour)
  const to = new Date(parts[0], parts[1] - 1, parts[2] + 1, dayStartHour)
  return { from: from.getTime(), to: to.getTime() }
}

export function currentBusinessDayKey(dayStartHour: number): string {
  return businessDayKey(Date.now(), dayStartHour)
}

export function initialCalendarRange(dayStartHour: number): { from: number; to: number } {
  const current = currentBusinessDayKey(dayStartHour)
  const { from: currentFrom, to } = businessDayRange(current, dayStartHour)
  const fromDate = new Date(currentFrom)
  fromDate.setFullYear(fromDate.getFullYear() - 1)
  return { from: fromDate.getTime(), to }
}

export interface HeatmapCellView {
  key: string
  count: number
  level: number
  outside: boolean
  selected: boolean
}

export interface HeatmapWeekView {
  index: number
  monthLabel: string
  cells: HeatmapCellView[]
}

export function buildHeatmapGrid(
  days: ScoreHistoryDayOption[],
  dayStartHour: number,
  selectedDay: string,
  weeksCount = 22,
  endWeekOffset = 0,
): {
  weeks: HeatmapWeekView[]
  activeDays: number
  totalChanges: number
  canPageEarlier: boolean
  canPageNewer: boolean
} {
  const countMap: Record<string, number> = {}
  let totalChanges = 0
  for (let i = 0; i < days.length; i++) {
    countMap[days[i].day] = days[i].count
    totalChanges += days[i].count
  }

  const maxTotalWeeks = 53
  const safeWeeksCount = Math.max(14, Math.min(maxTotalWeeks, weeksCount))
  const maxOffset = Math.max(0, maxTotalWeeks - safeWeeksCount)
  const clampedOffset = Math.max(0, Math.min(maxOffset, endWeekOffset))

  const todayKey = currentBusinessDayKey(dayStartHour)
  const parts = todayKey.split('-').map(Number)
  const endDate = new Date(parts[0], parts[1] - 1, parts[2], 12)
  const endDow = (endDate.getDay() + 6) % 7 // Mon=0..Sun=6
  const gridEnd = new Date(endDate)
  gridEnd.setDate(gridEnd.getDate() + (6 - endDow) - clampedOffset * 7)

  const gridStart = new Date(gridEnd)
  gridStart.setDate(gridStart.getDate() - (safeWeeksCount * 7 - 1))

  const weeks: HeatmapWeekView[] = []
  let lastMonthKey = ''
  let lastMarkedIdx = -99

  const cursor = new Date(gridStart)
  for (let w = 0; w < safeWeeksCount; w++) {
    const cells: HeatmapCellView[] = []
    let firstActiveMonth = -1
    let firstActiveYear = 0

    for (let dow = 0; dow < 7; dow++) {
      const key = formatLocalKey(cursor)
      const outside = key > todayKey
      const count = outside ? 0 : countMap[key] || 0
      let level = 0
      if (count >= 30) level = 4
      else if (count >= 15) level = 3
      else if (count >= 6) level = 2
      else if (count >= 1) level = 1

      if (!outside && firstActiveMonth === -1) {
        firstActiveMonth = cursor.getMonth()
        firstActiveYear = cursor.getFullYear()
      }

      cells.push({
        key,
        count,
        level,
        outside,
        selected: !outside && key === selectedDay,
      })
      cursor.setDate(cursor.getDate() + 1)
    }

    let monthLabel = ''
    if (firstActiveMonth !== -1) {
      const mk = `${firstActiveYear}-${firstActiveMonth}`
      if (mk !== lastMonthKey) {
        if (w - lastMarkedIdx >= 3) {
          monthLabel = firstActiveMonth === 0 ? `${firstActiveYear}` : `${firstActiveMonth + 1}月`
          lastMarkedIdx = w
        }
        lastMonthKey = mk
      }
    }

    weeks.push({ index: w, monthLabel, cells })
  }

  return {
    weeks,
    activeDays: days.length,
    totalChanges,
    canPageEarlier: clampedOffset < maxOffset,
    canPageNewer: clampedOffset > 0,
  }
}

export function createDemoHistoryData(dayStartHour = 6): {
  days: ScoreHistoryDayOption[]
  byDay: Record<string, ScoreChangeItem[]>
} {
  const todayKey = currentBusinessDayKey(dayStartHour)
  const parts = todayKey.split('-').map(Number)
  const base = new Date(parts[0], parts[1] - 1, parts[2], 12)
  const offsets = [0, 2, 5, 8, 12, 16, 21, 27, 33, 41, 49, 58, 67, 79, 92, 108]
  const counts = [6, 12, 4, 18, 8, 25, 5, 11, 32, 7, 15, 9, 19, 6, 14, 10]
  const days: ScoreHistoryDayOption[] = []

  for (let i = 0; i < offsets.length; i++) {
    const d = new Date(base)
    d.setDate(d.getDate() - offsets[i])
    days.push({ day: formatLocalKey(d), count: counts[i] })
  }

  const todayIso1 = new Date(Date.now() - 25 * 60 * 1000).toISOString()
  const todayIso2 = new Date(Date.now() - 48 * 60 * 1000).toISOString()
  const todayIso3 = new Date(Date.now() - 75 * 60 * 1000).toISOString()

  const sampleChanges: ScoreChangeItem[] = [
    {
      id: 'demo-ch-1',
      musicId: '11820',
      chartIndex: 3,
      type: 'dx',
      observedAt: todayIso1,
      before: { score: '100.3210%', dxScore: '2760', fc: 'fc', fs: null, rating: 320 },
      after: { score: '100.6421%', dxScore: '2842', fc: 'fcp', fs: 'fs', rating: 335 },
      changedFields: ['score', 'dxScore', 'fc', 'fs', 'rating'],
      achievementDelta: 0.3211,
      dxScoreDelta: 82,
      ratingDelta: 15,
    },
    {
      id: 'demo-ch-2',
      musicId: '11821',
      chartIndex: 3,
      type: 'dx',
      observedAt: todayIso2,
      before: { score: '100.5120%', dxScore: '2660', fc: null, fs: 'fs', rating: 330 },
      after: { score: '100.7810%', dxScore: '2715', fc: 'ap', fs: 'fdx', rating: 330 },
      changedFields: ['score', 'dxScore', 'fc', 'fs'],
      achievementDelta: 0.269,
      dxScoreDelta: 55,
      ratingDelta: 0,
    },
    {
      id: 'demo-ch-3',
      musicId: '11814',
      chartIndex: 3,
      type: 'dx',
      observedAt: todayIso3,
      before: { score: null, dxScore: null, fc: null, fs: null, rating: null },
      after: { score: '100.8235%', dxScore: '2492', fc: 'app', fs: 'fsp', rating: 324 },
      changedFields: ['newChart', 'score', 'fc', 'fs', 'rating'],
      achievementDelta: null,
      dxScoreDelta: null,
      ratingDelta: 324,
    },
  ]

  const byDay: Record<string, ScoreChangeItem[]> = {}
  days.forEach((d) => {
    byDay[d.day] = sampleChanges
  })
  return { days, byDay }
}
