import { ScoreHistoryDayOption } from './types'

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

