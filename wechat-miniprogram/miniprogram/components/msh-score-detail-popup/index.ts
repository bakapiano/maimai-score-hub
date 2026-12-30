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

const FC_ASSET: Record<string, string> = {
  fc: '/assets/mai/UI_MSS_MBase_Icon_FC.png',
  'fc+': '/assets/mai/UI_MSS_MBase_Icon_FCp.png',
  fcp: '/assets/mai/UI_MSS_MBase_Icon_FCp.png',
  ap: '/assets/mai/UI_MSS_MBase_Icon_AP.png',
  'ap+': '/assets/mai/UI_MSS_MBase_Icon_APp.png',
  app: '/assets/mai/UI_MSS_MBase_Icon_APp.png',
}

const FS_ASSET: Record<string, string> = {
  fs: '/assets/mai/UI_MSS_MBase_Icon_FS.png',
  'fs+': '/assets/mai/UI_MSS_MBase_Icon_FSp.png',
  fsp: '/assets/mai/UI_MSS_MBase_Icon_FSp.png',
  fdx: '/assets/mai/UI_MSS_MBase_Icon_FSD.png',
  'fdx+': '/assets/mai/UI_MSS_MBase_Icon_FSDp.png',
  fdxp: '/assets/mai/UI_MSS_MBase_Icon_FSDp.png',
  fsd: '/assets/mai/UI_MSS_MBase_Icon_FSD.png',
  'fsd+': '/assets/mai/UI_MSS_MBase_Icon_FSDp.png',
  fsdp: '/assets/mai/UI_MSS_MBase_Icon_FSDp.png',
}

interface ChartChangeRowView {
  id: string
  timeText: string
  isNew: boolean
  hasAnyField: boolean
  hasScore: boolean
  beforeScoreText: string
  afterScoreText: string
  beforeRankAsset: string
  afterRankAsset: string
  hasDx: boolean
  beforeDxText: string
  afterDxText: string
  beforeDxStarAsset: string
  afterDxStarAsset: string
  hasFc: boolean
  beforeFcText: string
  afterFcText: string
  beforeFcAsset: string
  afterFcAsset: string
  hasFs: boolean
  beforeFsText: string
  afterFsText: string
  beforeFsAsset: string
  afterFsAsset: string
}

interface PopupInstanceExt extends WechatMiniprogram.Component.TrivialInstance {
  __historySeq?: number
  __selectionKey?: string
}

function resolveChartType(item: EnrichedScoreItem): 'dx' | 'standard' | 'utage' {
  if (item.chartIndex === 10 || item.diffLabel === '宴' || Number(item.musicId) >= 100000) {
    return 'utage'
  }
  return item.isDx ? 'dx' : 'standard'
}

function formatObserved(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const y = d.getFullYear()
  const mo = String(d.getMonth() + 1).padStart(2, '0')
  const da = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${y}/${mo}/${da} ${hh}:${mi}:${ss}`
}

function fmtOpt(v?: string | null): string {
  return v && String(v).trim() ? String(v).trim() : 'N/A'
}

function parseDxNumeric(raw?: string | null): number | null {
  if (raw === null || raw === undefined) return null
  const head = String(raw).split('/')[0].replace(/,/g, '').trim()
  if (!head) return null
  const n = Number.parseFloat(head)
  return Number.isFinite(n) ? n : null
}

function formatDxNumber(raw?: string | null): string {
  const n = parseDxNumeric(raw)
  if (n === null) return fmtOpt(raw)
  return Math.round(n).toLocaleString('en-US')
}

function computeDxStarAsset(raw?: string | null, maxDxScore = 0): string {
  if (maxDxScore <= 0) return ''
  const got = parseDxNumeric(raw)
  if (got === null) return ''
  const pct = (got / maxDxScore) * 100
  if (pct > 97) return '/assets/mai/UI_GAM_Gauge_DXScoreIcon_05.png'
  if (pct > 95) return '/assets/mai/UI_GAM_Gauge_DXScoreIcon_04.png'
  if (pct > 93) return '/assets/mai/UI_GAM_Gauge_DXScoreIcon_03.png'
  if (pct > 90) return '/assets/mai/UI_GAM_Gauge_DXScoreIcon_02.png'
  if (pct > 85) return '/assets/mai/UI_GAM_Gauge_DXScoreIcon_01.png'
  return ''
}

function mapStatus(raw?: string | null, map: Record<string, string> = FC_ASSET): { text: string; asset: string } {
  const clean = raw && String(raw).trim() ? String(raw).trim() : ''
  if (!clean) return { text: 'N/A', asset: '' }
  return {
    text: clean.toUpperCase(),
    asset: map[clean.toLowerCase()] || '',
  }
}

function mapChangeRow(ch: ScoreChangeItem, maxDxScore = 0): ChartChangeRowView {
  const fields = new Set(ch.changedFields || [])
  const hasScore = fields.has('score')
  const hasDx = fields.has('dxScore')
  const hasFc = fields.has('fc')
  const hasFs = fields.has('fs')

  const bScoreNum = ch.before?.score ? parseScoreNumber(ch.before.score) : 0
  const aScoreNum = ch.after?.score ? parseScoreNumber(ch.after.score) : 0
  const bRank = bScoreNum > 0 ? computeRankBadge(bScoreNum).asset : ''
  const aRank = aScoreNum > 0 ? computeRankBadge(aScoreNum).asset : ''

  const bFc = mapStatus(ch.before?.fc, FC_ASSET)
  const aFc = mapStatus(ch.after?.fc, FC_ASSET)
  const bFs = mapStatus(ch.before?.fs, FS_ASSET)
  const aFs = mapStatus(ch.after?.fs, FS_ASSET)

  return {
    id: ch.id,
    timeText: formatObserved(ch.observedAt),
    isNew: fields.has('newChart'),
    hasAnyField: hasScore || hasDx || hasFc || hasFs,
    hasScore,
    beforeScoreText: fmtOpt(ch.before?.score),
    afterScoreText: fmtOpt(ch.after?.score),
    beforeRankAsset: bRank,
    afterRankAsset: aRank,
    hasDx,
    beforeDxText: formatDxNumber(ch.before?.dxScore),
    afterDxText: formatDxNumber(ch.after?.dxScore),
    beforeDxStarAsset: computeDxStarAsset(ch.before?.dxScore, maxDxScore),
    afterDxStarAsset: computeDxStarAsset(ch.after?.dxScore, maxDxScore),
    hasFc,
    beforeFcText: bFc.text,
    afterFcText: aFc.text,
    beforeFcAsset: bFc.asset,
    afterFcAsset: aFc.asset,
    hasFs,
    beforeFsText: bFs.text,
    afterFsText: aFs.text,
    beforeFsAsset: bFs.asset,
    afterFsAsset: aFs.asset,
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
    historyUnauthed: false,
    historyError: '',
    historyRows: [] as ChartChangeRowView[],
    historyNextCursor: '',
    loadingMoreHistory: false,
  },

  observers: {
    'visible, item'(
      this: PopupInstanceExt,
      visible: boolean,
      item: EnrichedScoreItem | null,
    ) {
      this.__historySeq = (this.__historySeq || 0) + 1
      if (!visible || !item || !item.musicId) {
        this.__selectionKey = ''
        this.setData({
          scrollTargetId: '',
          ratingCalcOpen: false,
          chartDetailOpen: false,
          historyOpen: false,
          historyLoading: false,
          historyLoaded: false,
          historyUnauthed: false,
          historyRows: [],
          historyNextCursor: '',
          historyError: '',
          loadingMoreHistory: false,
        })
        return
      }
      const chartType = resolveChartType(item)
      this.__selectionKey = `${item.musicId}:${item.chartIndex}:${chartType}`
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

      this.setData(
        {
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
          historyLoading: false,
          historyLoaded: false,
          historyUnauthed: false,
          historyRows: [],
          historyNextCursor: '',
          historyError: '',
          loadingMoreHistory: false,
        },
        () => {
          void this.loadChartHistory(false)
        },
      )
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

    async onToggleHistory(this: PopupInstanceExt) {
      const next = !this.data.historyOpen
      this.setData({ historyOpen: next }, () => {
        if (next) this.scrollToSection('sec-history')
      })
      if (!next || this.data.historyLoaded || this.data.historyLoading || Boolean(this.data.historyError)) return
      await this.loadChartHistory(false)
    },

    onRetryHistory(this: PopupInstanceExt) {
      void this.loadChartHistory(false)
    },

    async onLoadMoreHistory(this: PopupInstanceExt) {
      if (!this.data.historyNextCursor || this.data.loadingMoreHistory) return
      await this.loadChartHistory(true)
    },

    async loadChartHistory(this: PopupInstanceExt, append: boolean) {
      const item = this.properties.item as EnrichedScoreItem | null
      if (!item?.musicId || !this.properties.visible) return
      if (!getAccessToken()) {
        this.setData({
          historyLoaded: true,
          historyLoading: false,
          historyUnauthed: true,
          historyRows: [],
          historyNextCursor: '',
          historyError: '',
        })
        return
      }

      if (!append) {
        this.__historySeq = (this.__historySeq || 0) + 1
      }
      const reqSeq = this.__historySeq || 0
      const chartType = resolveChartType(item)
      const selKey = `${item.musicId}:${item.chartIndex}:${chartType}`
      this.__selectionKey = selKey

      if (append) this.setData({ loadingMoreHistory: true, historyError: '' })
      else this.setData({ historyLoading: true, historyUnauthed: false, historyError: '' })
      try {
        const res = await fetchScoreChangeHistory({
          musicId: item.musicId,
          chartIndex: item.chartIndex,
          type: chartType,
          limit: 20,
          cursor: append ? this.data.historyNextCursor : undefined,
        })
        if (
          !this.properties.visible ||
          this.__historySeq !== reqSeq ||
          this.__selectionKey !== selKey
        ) {
          return
        }
        const maxDx = Number(this.data.maxDxScore || 0)
        const mapped = (res.items || []).map((ch) => mapChangeRow(ch, maxDx))
        this.setData(
          {
            historyLoaded: true,
            historyUnauthed: false,
            historyRows: append ? [...this.data.historyRows, ...mapped] : mapped,
            historyNextCursor: res.nextCursor || '',
            historyLoading: false,
            loadingMoreHistory: false,
          },
          () => {
            if (!append && this.data.historyOpen) this.scrollToSection('sec-history')
          },
        )
      } catch (err) {
        if (
          !this.properties.visible ||
          this.__historySeq !== reqSeq ||
          this.__selectionKey !== selKey
        ) {
          return
        }
        this.setData(
          {
            historyError: err instanceof Error ? err.message : '读取成绩历史失败',
            historyLoading: false,
            loadingMoreHistory: false,
          },
          () => {
            if (!append && this.data.historyOpen) this.scrollToSection('sec-history')
          },
        )
      }
    },
  },
})
