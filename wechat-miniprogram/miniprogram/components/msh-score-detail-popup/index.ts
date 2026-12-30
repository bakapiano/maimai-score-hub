import { fetchScoreChangeHistory, getAccessToken } from '../../utils/api'
import { computeRankBadge, parseScoreNumber } from '../../utils/b50'
import { pickIcons } from '../../utils/icons'
import {
  buildBudgetTable,
  buildLegacyTable,
  buildRatingThresholds,
  BudgetTableView,
  CalculatorMode,
  LegacyNoteRow,
  parseCompactNoteStats,
  RatingThresholdRow,
  TARGET_ACHIEVEMENT_LIST,
} from '../../utils/scoreDetail'
import { getCachedSnapshot } from '../../utils/store'
import { EnrichedScoreItem, ScoreChangeItem } from '../../utils/types'

interface ChartChangeRowView {
  id: string
  timeText: string
  isNew: boolean
  scoreText: string
  beforeRankAsset: string
  afterRankAsset: string
  dxText: string
  fcText: string
  fsText: string
}

function formatObserved(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const y = d.getFullYear()
  const mo = String(d.getMonth() + 1).padStart(2, '0')
  const da = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${y}/${mo}/${da} ${hh}:${mi}`
}

function fmtOpt(v?: string | null): string {
  return v && String(v).trim() ? String(v).trim() : 'N/A'
}

function mapChangeRow(ch: ScoreChangeItem): ChartChangeRowView {
  const fields = new Set(ch.changedFields || [])
  const bRank = ch.before?.score ? computeRankBadge(parseScoreNumber(ch.before.score)).asset : ''
  const aRank = ch.after?.score ? computeRankBadge(parseScoreNumber(ch.after.score)).asset : ''
  return {
    id: ch.id,
    timeText: formatObserved(ch.observedAt),
    isNew: fields.has('newChart'),
    scoreText: fields.has('score')
      ? `${fmtOpt(ch.before?.score)} → ${fmtOpt(ch.after?.score)}`
      : '',
    beforeRankAsset: bRank,
    afterRankAsset: aRank,
    dxText: fields.has('dxScore')
      ? `${fmtOpt(ch.before?.dxScore)} → ${fmtOpt(ch.after?.dxScore)}`
      : '',
    fcText: fields.has('fc')
      ? `${fmtOpt(ch.before?.fc).toUpperCase()} → ${fmtOpt(ch.after?.fc).toUpperCase()}`
      : '',
    fsText: fields.has('fs')
      ? `${fmtOpt(ch.before?.fs).toUpperCase()} → ${fmtOpt(ch.after?.fs).toUpperCase()}`
      : '',
  }
}

function formatDxSplit(raw?: string | null, totalNotes = 0): { got: string; max: string } {
  if (!raw || !raw.trim()) return { got: '', max: totalNotes > 0 ? String(totalNotes * 3) : '' }
  const cleaned = raw.trim()
  if (cleaned.includes('/')) {
    const parts = cleaned.split('/')
    return { got: parts[0].trim(), max: parts[1].trim() }
  }
  return { got: cleaned, max: totalNotes > 0 ? String(totalNotes * 3) : '' }
}

Component({
  properties: {
    visible: { type: Boolean, value: false },
    item: { type: Object, value: {} as EnrichedScoreItem },
    isDark: { type: Boolean, value: false },
  },

  data: {
    icons: pickIcons([
      'brandBilibiliWhite',
      'brandYoutubeWhite',
      'category',
      'chevronDown',
      'chevronUp',
      'clock',
      'hash',
      'tags',
      'user',
      'versions',
      'x',
      'xDark',
    ]),
    aliases: [] as string[],
    dxGotText: '',
    dxMaxText: '',
    levelDisplay: '',
    maxDxScore: 0,

    // Collapsible sections (origin/main default collapsed)
    scrollTargetId: '',
    ratingCalcOpen: false,
    chartDetailOpen: false,
    historyOpen: false,

    // Rating calculator
    ratingThresholds: [] as RatingThresholdRow[],
    ratingBaseline: 0,

    // Chart detail calculator (default 'legacy' matching origin/main!)
    calcTableMode: 'legacy' as 'legacy' | 'budget',
    legacyMode: '101-' as CalculatorMode,
    legacyModes: ['0+', '100-', '101-'] as CalculatorMode[],
    legacyModeIndex: 2,
    legacyRows: [] as LegacyNoteRow[],
    hasNoteData: false,
    totalNotes: 0,

    targetOptions: TARGET_ACHIEVEMENT_LIST,
    targetAchievement: 100.5,
    budgetView: {
      hasData: false,
      totalNotes: 0,
      maxDxScore: 0,
      targetBudgetText: '-',
      tapGreatLossText: '-',
      maxTapGreat: 0,
      rows: [],
      breakCount: 0,
      breakRows: [],
    } as BudgetTableView,

    // Per-chart history
    historyLoading: false,
    historyLoaded: false,
    historyError: '',
    historyRows: [] as ChartChangeRowView[],
    historyNextCursor: '',
    loadingMoreHistory: false,
  },

  observers: {
    'visible, item'(
      this: WechatMiniprogram.Component.TrivialInstance,
      visible: boolean,
      item: EnrichedScoreItem | null,
    ) {
      if (!visible || !item || !item.musicId) {
        this.setData({
          scrollTargetId: '',
          ratingCalcOpen: false,
          chartDetailOpen: false,
          historyOpen: false,
          historyLoaded: false,
          historyRows: [],
          historyNextCursor: '',
          historyError: '',
        })
        return
      }
      const baseline = Math.max(Number(item.ratingFloor || 0), Number(item.rating || 0))
      const thresholds = buildRatingThresholds(item.detailLevel, baseline, item.scoreNum)
      const noteStats = parseCompactNoteStats(item.notes)
      const legacyRows = buildLegacyTable(noteStats, this.data.legacyMode || '101-')
      const budgetView = buildBudgetTable(noteStats, this.data.targetAchievement || 100.5)
      const dxSplit = formatDxSplit(item.dxScore, noteStats.total)
      const snap = getCachedSnapshot()
      const aliases = snap?.aliasMap?.[item.musicId] || []
      const levelDisplay =
        item.level && item.level !== '-' && item.detailLevelText && item.detailLevelText !== item.level
          ? `${item.level} (${item.detailLevelText})`
          : item.detailLevelText || item.level || '?'

      this.setData({
        aliases,
        dxGotText: dxSplit.got,
        dxMaxText: dxSplit.max,
        levelDisplay,
        maxDxScore: noteStats.total > 0 ? noteStats.total * 3 : 0,
        hasNoteData: noteStats.hasBreakdown,
        totalNotes: noteStats.total,
        scrollTargetId: '',
        ratingCalcOpen: false,
        chartDetailOpen: false,
        historyOpen: false,
        ratingBaseline: baseline,
        ratingThresholds: thresholds,
        legacyRows,
        budgetView,
        historyLoaded: false,
        historyRows: [],
        historyNextCursor: '',
        historyError: '',
      })
    },
  },

  methods: {
    onVisibleChange(
      this: WechatMiniprogram.Component.TrivialInstance,
      e: WechatMiniprogram.CustomEvent<{ visible: boolean }>,
    ) {
      if (!e.detail.visible) this.triggerEvent('close')
    },

    onClose(this: WechatMiniprogram.Component.TrivialInstance) {
      this.triggerEvent('close')
    },

    onCopyTitle(this: WechatMiniprogram.Component.TrivialInstance) {
      const item = this.properties.item as EnrichedScoreItem | null
      if (!item?.title) return
      wx.setClipboardData({
        data: item.title,
        success: () => wx.showToast({ title: '曲名已复制', icon: 'success' }),
      })
    },

    onCopySearch(
      this: WechatMiniprogram.Component.TrivialInstance,
      e: WechatMiniprogram.BaseEvent,
    ) {
      const platform = (e.currentTarget.dataset.platform as string) || 'Bilibili'
      const item = this.properties.item as EnrichedScoreItem | null
      if (!item) return
      const q = `${item.title} ${item.diffName}`.trim()
      wx.setClipboardData({
        data: q,
        success: () =>
          wx.showToast({
            title: `已复制搜索词，请前往 ${platform}`,
            icon: 'none',
            duration: 2400,
          }),
      })
    },

    scrollToSection(this: WechatMiniprogram.Component.TrivialInstance, id: string) {
      this.setData({ scrollTargetId: '' }, () => {
        this.setData({ scrollTargetId: id })
      })
    },

    onToggleRatingCalc(this: WechatMiniprogram.Component.TrivialInstance) {
      const next = !this.data.ratingCalcOpen
      this.setData({ ratingCalcOpen: next }, () => {
        if (next) this.scrollToSection('sec-rating-calc')
      })
    },

    onToggleChartDetail(this: WechatMiniprogram.Component.TrivialInstance) {
      const next = !this.data.chartDetailOpen
      this.setData({ chartDetailOpen: next }, () => {
        if (next) this.scrollToSection('sec-chart-detail')
      })
    },

    onSwitchCalcTableMode(
      this: WechatMiniprogram.Component.TrivialInstance,
      e: WechatMiniprogram.SwitchChange,
    ) {
      this.setData({ calcTableMode: e.detail.value ? 'budget' : 'legacy' })
    },

    onSelectLegacyMode(
      this: WechatMiniprogram.Component.TrivialInstance,
      e: WechatMiniprogram.PickerChange,
    ) {
      const idx = Number(e.detail.value) || 0
      const mode = this.data.legacyModes[idx] || '101-'
      const item = this.properties.item as EnrichedScoreItem | null
      const noteStats = parseCompactNoteStats(item?.notes)
      this.setData({
        legacyModeIndex: idx,
        legacyMode: mode,
        legacyRows: buildLegacyTable(noteStats, mode),
      })
    },

    onSelectTarget(
      this: WechatMiniprogram.Component.TrivialInstance,
      e: WechatMiniprogram.BaseEvent,
    ) {
      const val = Number(e.currentTarget.dataset.val)
      const item = this.properties.item as EnrichedScoreItem | null
      if (!Number.isFinite(val) || !item) return
      const noteStats = parseCompactNoteStats(item.notes)
      this.setData({
        targetAchievement: val,
        budgetView: buildBudgetTable(noteStats, val),
      })
    },

    async onToggleHistory(this: WechatMiniprogram.Component.TrivialInstance) {
      const next = !this.data.historyOpen
      this.setData({ historyOpen: next }, () => {
        if (next) this.scrollToSection('sec-history')
      })
      if (!next || this.data.historyLoaded) return
      await this.loadChartHistory(false)
    },

    async onLoadMoreHistory(this: WechatMiniprogram.Component.TrivialInstance) {
      if (!this.data.historyNextCursor || this.data.loadingMoreHistory) return
      await this.loadChartHistory(true)
    },

    async loadChartHistory(
      this: WechatMiniprogram.Component.TrivialInstance,
      append: boolean,
    ) {
      const item = this.properties.item as EnrichedScoreItem | null
      if (!item?.musicId) return
      if (!getAccessToken()) {
        this.setData({
          historyLoaded: true,
          historyLoading: false,
          historyRows: [],
        })
        return
      }

      if (append) this.setData({ loadingMoreHistory: true, historyError: '' })
      else this.setData({ historyLoading: true, historyError: '' })
      try {
        const res = await fetchScoreChangeHistory({
          musicId: item.musicId,
          chartIndex: item.chartIndex,
          type: item.isDx ? 'dx' : 'standard',
          limit: 20,
          cursor: append ? this.data.historyNextCursor : undefined,
        })
        const mapped = (res.items || []).map(mapChangeRow)
        this.setData({
          historyLoaded: true,
          historyRows: append ? [...this.data.historyRows, ...mapped] : mapped,
          historyNextCursor: res.nextCursor || '',
        })
      } catch (err) {
        this.setData({
          historyError: err instanceof Error ? err.message : '读取成绩历史失败',
        })
      } finally {
        this.setData({ historyLoading: false, loadingMoreHistory: false })
      }
    },
  },
})
