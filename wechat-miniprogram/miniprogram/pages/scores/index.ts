import {
  createSavedScoreView,
  deleteSavedScoreView,
  downloadCustomViewExportImage,
  downloadScoreExportImage,
  fetchScoreHistoryCalendar,
  fetchScoreHistoryFeed,
  getAccessToken,
  listSavedScoreViews,
  parseScoreViewNaturalLanguage,
  SavedScoreViewItem,
} from '../../utils/api'
import { computeRankBadge, parseScoreNumber } from '../../utils/b50'
import { getCoverUrl } from '../../utils/config'
import {
  businessDayRange,
  currentBusinessDayKey,
  initialCalendarRange,
} from '../../utils/history'
import { pickIcons } from '../../utils/icons'
import {
  dismissLaunchBoundPrompt,
  getPendingLaunchBoundPrompt,
} from '../../utils/mpAuth'
import {
  recordPageLoad,
  trackPageView,
  trackScoreTabDwell,
} from '../../utils/observability'
import {
  BadgeFilter,
  computeSummaryPayload,
  formatPlatePercent,
  getAvailablePlansForVersion,
  getCompletedPlateTileBadge,
  getPlanIconAsset,
  getUncompletedScoreLabel,
  getUncompletedStatusBadge,
  getVersionDisplayName,
  getVersionSortIndex,
  getVersionVisualMeta,
  isPlateCompleted,
  MAI_LEGACY_VERSIONS,
  matchesBadgeFilter,
  parseLevelValue,
  PLAN_SHORT_LABELS,
  PLAN_SHORT_TITLE,
  PlateDefinition,
  PlatePlan,
  ScoreSummaryPayload,
} from '../../utils/plate'
import {
  buildScoreViewEvalRow,
  cleanFilterObject,
  evaluateScoreView,
  FilterChipDescriptor,
  FOCUS_SUGGESTIONS,
  hasMeaningfulFilter,
  normalizeSavedFilter,
  normalizeScoreSearch,
  ScoreViewDifficulty,
  ScoreViewEvalRow,
  ScoreViewFilter,
  ScoreViewSortBy,
} from '../../utils/scoreView'
import { getNavBarMetrics } from '../../utils/platform'
import { extractNavProfile, invalidateDataCache, loadAppData } from '../../utils/store'
import { applyNavigationBarTheme, resolveIsDark, resolveThemeClass, syncCustomTabBar } from '../../utils/theme'
import {
  EnrichedScoreItem,
  MusicRow,
  ScoreChangeItem,
  ScoreHistoryDayOption,
} from '../../utils/types'

type ScoreTabKey = 'best' | 'levels' | 'versions' | 'history' | 'all'
type AllSortKey = 'title' | 'detailLevel' | 'score' | 'dxScore' | 'rating'

interface GridTileItem {
  key: string
  musicId: string
  chartIndex: number
  title: string
  coverUrl: string
  levelColor: string
  scoreShort: string
  scoreNum: number
  played: boolean
  completed: boolean
  fc: string
  fs: string
  fcAsset: string
  fsAsset: string
  rankText: string
  rankAsset: string
  plateBadgeAsset: string
  plateBadgeIsRank: boolean
  plateBadgeExceeded: boolean
  todoScoreLabel: string
  todoStatusAsset: string
  detailLevel: number
}

interface DetailSectionView {
  key: string
  title: string
  rawCount: number
  summary: ScoreSummaryPayload
  filter: BadgeFilter | null
  items: GridTileItem[]
}

interface VersionLevelSection {
  key: string
  levelKey: string
  count: number
  items: GridTileItem[]
}

interface PlanButtonView {
  plan: PlatePlan
  title: string
  iconAsset: string
  percentText: string
  achieved: boolean
  active: boolean
}

interface VersionOptionCardView {
  versionKey: string
  title: string
  eraTag: string
  logoUrl: string | null
  legacyLabel: string
  badgeGradient: string
  selected: boolean
  summaries: Array<{ plan: PlatePlan; shortLabel: string; text: string; achieved: boolean }>
}

interface HistoryCardView {
  id: string
  musicId: string
  chartIndex: number
  title: string
  coverUrl: string
  levelColor: string
  idColor: string
  typeAsset: string
  isNew: boolean
  levelText: string
  afterScore: string
  scoreDeltaText: string
  afterDx: string
  dxDeltaText: string
  beforeDxStarAsset: string
  dxStarAsset: string
  dxStarChanged: boolean
  afterRating: string
  ratingDeltaText: string
  beforeRankAsset: string
  rankAsset: string
  rankChanged: boolean
  beforeFcAsset: string
  fcAsset: string
  fcChanged: boolean
  beforeFsAsset: string
  fsAsset: string
  fsChanged: boolean
  timeText: string
  detailItem: EnrichedScoreItem
}

interface CalendarCell {
  key: string
  date: number
  count: number
  heat: number
  selected: boolean
}

interface ColumnVisState {
  cover: boolean
  title: boolean
  category: boolean
  chartType: boolean
  version: boolean
  difficulty: boolean
  detailLevel: boolean
  charter: boolean
  score: boolean
  rank: boolean
  fc: boolean
  fs: boolean
  dxScore: boolean
  rating: boolean
}

const LEVEL_COLORS: Record<number, string> = {
  0: '#6fe163',
  1: '#f8df3a',
  2: '#fc4255',
  3: '#9a15ff',
  4: '#dc9fff',
  10: '#ff69b4',
}
const ID_COLORS: Record<number, string> = {
  0: '#81d955',
  1: '#f5bd15',
  2: '#ff818d',
  3: '#9f51dc',
  4: '#8a00e2',
  10: '#d63384',
}
const DIFF_META: Record<number, { label: string; name: string; cls: string }> = {
  0: { label: 'BAS', name: 'BASIC', cls: 'diff-basic' },
  1: { label: 'ADV', name: 'ADVANCED', cls: 'diff-advanced' },
  2: { label: 'EXP', name: 'EXPERT', cls: 'diff-expert' },
  3: { label: 'MAS', name: 'MASTER', cls: 'diff-master' },
  4: { label: 'Re:M', name: 'Re:MASTER', cls: 'diff-remaster' },
  10: { label: '宴', name: '宴会场', cls: 'diff-remaster' },
}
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
const WEEKDAY_LABELS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

const DEFAULT_COLUMNS: ColumnVisState = {
  cover: true,
  title: true,
  category: false,
  chartType: false,
  version: false,
  difficulty: true,
  detailLevel: true,
  charter: false,
  score: true,
  rank: true,
  fc: true,
  fs: true,
  dxScore: false,
  rating: true,
}

const PAGE_SIZE_OPTIONS = [12, 24, 60, 120]
let scoresPageActive = false
let scoresTabEnteredAt = 0
let scoresFirstLoadReported = false

function formatShortTruncated(scoreNum: number, decimals: number): string {
  const factor = Math.pow(10, Math.max(0, Math.min(4, decimals)))
  const truncated = Math.floor(scoreNum * factor) / factor
  return `${truncated.toFixed(Math.max(0, Math.min(4, decimals)))}%`
}

function buildFallbackDetailItem(
  music: MusicRow | undefined,
  musicId: string,
  chartIndex: number,
  existing?: EnrichedScoreItem,
): EnrichedScoreItem {
  if (existing) return existing
  const chart = music?.charts?.[chartIndex]
  const diff = DIFF_META[chartIndex] || { label: 'MAS', name: 'MASTER', cls: 'diff-master' }
  const isDx = (music?.type || 'dx').toLowerCase() === 'dx'
  const dl = typeof chart?.detailLevel === 'number' ? chart.detailLevel : 0
  return {
    key: `${musicId}_${chartIndex}`,
    rankIndex: 0,
    musicId,
    title: music?.title || `曲目 #${musicId}`,
    artist: music?.artist || '未知曲师',
    category: music?.category || '',
    version: music?.version || '舞萌DX',
    bpm: music?.bpm != null ? String(music.bpm) : '-',
    charter: chart?.charter || '-',
    chartIndex,
    diffLabel: diff.label,
    diffName: diff.name,
    diffClass: diff.cls,
    levelColor: LEVEL_COLORS[chartIndex] || '#9a15ff',
    idColor: ID_COLORS[chartIndex] || '#9f51dc',
    typeLabel: isDx ? 'DX' : 'SD',
    typeAsset: isDx ? '/assets/mai/DX.png' : '/assets/mai/SD.png',
    isDx,
    isNew: Boolean(music?.isNew),
    level: chart?.level || '-',
    detailLevel: dl,
    detailLevelText: dl > 0 ? dl.toFixed(1) : chart?.level || '?',
    scoreNum: 0,
    scoreText: '未游玩',
    rankText: '-',
    rankClass: 'rank-other',
    rankAsset: '',
    rating: 0,
    fc: '',
    fcLabel: '',
    fcAsset: '',
    fs: '',
    fsLabel: '',
    fsAsset: '',
    dxScore: '',
    dxStarAsset: '',
    coverUrl: getCoverUrl(musicId),
    notes: Array.isArray(chart?.notes) ? (chart.notes as number[]) : null,
    rowTintBg: `${LEVEL_COLORS[chartIndex] || '#888888'}30`,
    played: false,
  }
}

function formatHistoryTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}/${dd} ${hh}:${mi}`
}

function formatDateTrigger(day: string | null): string {
  if (!day) return '暂无出勤记录'
  const [y, m, d] = day.split('-').map(Number)
  if (!y || !m || !d) return day
  const wd = WEEKDAY_LABELS[new Date(y, m - 1, d, 12).getDay()]
  const mm = String(m).padStart(2, '0')
  const dd = String(d).padStart(2, '0')
  return y === new Date().getFullYear() ? `${m}月${dd}日 ${wd}` : `${y}/${mm}/${dd} ${wd}`
}

function buildMonthCalendarCells(
  year: number,
  monthIndex: number,
  dayMap: Record<string, number>,
  selectedDay: string,
): Array<CalendarCell | null> {
  const firstDow = new Date(year, monthIndex, 1).getDay()
  const leading = (firstDow + 6) % 7
  const daysInMonth = new Date(year, monthIndex + 1, 0).getDate()
  const cells: Array<CalendarCell | null> = []
  for (let i = 0; i < leading; i++) cells.push(null)
  const mm = String(monthIndex + 1).padStart(2, '0')
  for (let d = 1; d <= daysInMonth; d++) {
    const dd = String(d).padStart(2, '0')
    const key = `${year}-${mm}-${dd}`
    const count = dayMap[key] || 0
    const heat = count <= 0 ? 0 : count <= 6 ? 1 : count <= 14 ? 2 : 3
    cells.push({ key, date: d, count, heat, selected: key === selectedDay })
  }
  return cells
}

function parseSimpleLocalFilter(query: string): ScoreViewFilter {
  const q = query.trim()
  const lower = q.toLowerCase()
  const patch: ScoreViewFilter = {}
  const diffMatches: ScoreViewDifficulty[] = []
  if (/re:?m(aster)?|白谱/.test(lower)) diffMatches.push('Re:Master')
  if (/master|\bmas\b|紫谱/.test(lower)) diffMatches.push('Master')
  if (/expert|\bexp\b|红谱/.test(lower)) diffMatches.push('Expert')
  if (/advanced|\badv\b|黄谱/.test(lower)) diffMatches.push('Advanced')
  if (/basic|\bbas\b|绿谱/.test(lower)) diffMatches.push('Basic')
  if (/utage|宴谱|宴会场/.test(lower)) diffMatches.push('Utage')
  if (diffMatches.length) patch.difficulties = diffMatches

  const rangeMatch = /(\d{2,3}(?:\.\d)?)\s*[~-]\s*(\d{2,3}(?:\.\d)?)/.exec(q)
  if (rangeMatch) {
    const a = Number(rangeMatch[1])
    const b = Number(rangeMatch[2])
    if (a >= 50 && b <= 101) {
      patch.scoreMin = Math.min(a, b)
      patch.scoreMax = Math.max(a, b)
    } else if (a >= 1 && b <= 15.5) {
      patch.detailLevelMin = Math.min(a, b)
      patch.detailLevelMax = Math.max(a, b)
    }
  } else {
    const lvlMatch = /(1[0-5]\+?)/.exec(q)
    if (lvlMatch) {
      patch.levels = [lvlMatch[1]]
    }
  }
  if (/未鸟加|没鸟加|未sss\+|没sss\+/.test(lower)) {
    patch.scoreMaxExclusive = 100.5
  } else if (/未鸟|没鸟|未sss|没sss/.test(lower)) {
    patch.scoreMaxExclusive = 100
  }
  if (/b15|新歌|新曲/.test(lower)) patch.isNew = true
  if (/b35|旧歌|旧曲/.test(lower)) patch.isNew = false
  if (/已游玩/.test(lower)) patch.played = true
  if (/未游玩/.test(lower)) patch.played = false
  return cleanFilterObject(patch)
}

let allEnriched: EnrichedScoreItem[] = []
let allUnifiedRows: EnrichedScoreItem[] = []
let allFilteredItems: EnrichedScoreItem[] = []
let allEvalRows: ScoreViewEvalRow[] = []
let scoreByKey: Record<string, EnrichedScoreItem> = {}
let musicCatalog: Record<string, MusicRow> = {}
let aliasCatalog: Record<string, string[]> = {}
let historyDayCache: Record<string, ScoreChangeItem[]> = {}
let levelSectionFilters: Record<string, BadgeFilter | null> = {}

let scoresLastLoadedRevision = -1
let scoresAllIndexRevision = -1
let scoresAllFilterMetaPushedRev = -1
let scoresAllCategoriesCache: string[] = []
let scoresAllVersionsCache: Array<{ value: string; label: string }> = []
let scoresAllArtistsCache: string[] = []
let scoresAllChartersCache: string[] = []
let scoresLastLevelSig = ''
let scoresLastVersionSig = ''
let scoresLastAllSig = ''
let scoresOptionsInitialized = false
let scoresTabDeferredToken = 0

function scheduleAfterPaint(fn: () => void): void {
  const wxAny = wx as unknown as { nextTick?: (cb: () => void) => void }
  if (typeof wxAny.nextTick === 'function') {
    wxAny.nextTick(fn)
  } else {
    setTimeout(fn, 0)
  }
}

const initialScoresNav = extractNavProfile()
const initialScoresNavHeight = getNavBarMetrics().totalHeight

Page({
  data: {
    themeClass: '',
    isDark: false,
    navTotalHeight: initialScoresNavHeight,
    navAvatarUrl: initialScoresNav.avatarUrl,
    navUsername: initialScoresNav.username,
    loading: true,
    activeTab: 'best' as ScoreTabKey,
    icons: pickIcons([
      'arrowDownBlue',
      'arrowUpBlue',
      'bookmark',
      'calendar',
      'calendarDark',
      'checkBlue',
      'chevronDown',
      'chevronDownBlue',
      'chevronLeft',
      'chevronLeftBlue',
      'chevronRight',
      'chevronRightBlue',
      'cornerDownLeftBlue',
      'download',
      'downloadDark',
      'downloadWhite',
      'filter',
      'filterBlue',
      'filterDark',
      'layoutGrid',
      'layoutGridDark',
      'rectangle',
      'rectangleDark',
      'selector',
      'settings',
      'settingsDark',
      'share',
      'shareDark',
      'sparklesBlue',
      'table',
      'tableDark',
      'trashRed',
      'trophyDimmed',
      'x',
      'xDark',
      'xRed',
    ]),

    // Shared export preview
    isAuthenticated: initialScoresNav.isAuthenticated,
    exporting: false,
    exportPreviewVisible: false,
    exportedImagePath: '',
    exportedLabel: '',

    // Shared score detail popup
    detailVisible: false,
    selectedScore: null as EnrichedScoreItem | null,

    // ===== Tab 1: B50 =====
    b50ViewMode: 'export' as 'export' | 'cards',
    displayRating: 0,
    newSum: 0,
    oldSum: 0,
    newRangeText: '-',
    oldRangeText: '-',
    newTop: [] as EnrichedScoreItem[],
    oldTop: [] as EnrichedScoreItem[],

    // ===== Tab 2: 等级 (LevelScoresTab 1:1) =====
    levelKeys: [] as string[],
    selectedLevel: '',
    levelScrollTarget: '',
    canLevelLeft: true,
    canLevelRight: true,
    levelPageFilter: null as BadgeFilter | null,
    levelShowFc: true,
    levelShowFs: true,
    levelShowScore: true,
    levelDisplayMode: 'rank' as 'rank' | 'score',
    levelScoreDecimals: 2,
    levelScoreMin: '',
    levelScoreMax: '',
    levelFilterActive: false,
    levelSummary: null as ScoreSummaryPayload | null,
    levelSections: [] as DetailSectionView[],
    levelFilterVisible: false,

    // ===== Tab 3: 版本 (VersionScoresTab + PlateSummaryCard + VersionPlateModal 1:1) =====
    versionKeys: [] as string[],
    selectedVersionKey: '',
    currentVersionMeta: null as {
      versionKey: string
      title: string
      eraTag: string
      logoUrl: string | null
      legacyLabel: string
      badgeGradient: string
    } | null,
    platePlan: 'jiang' as PlatePlan,
    planButtons: [] as PlanButtonView[],
    activePlates: [] as PlateDefinition[],
    plateCompletedCount: 0,
    plateTotalCount: 0,
    plateRemainCount: 0,
    plateEarned: false,
    plateProgressPct: 0,
    showAllLevels: false,
    hideCompleted: false,
    hiddenLowLevelCount: 0,
    versionFilterVisible: false,
    versionModalVisible: false,
    versionModalOptions: [] as VersionOptionCardView[],
    versionSections: [] as VersionLevelSection[],

    // ===== Tab 4: 历史 (ScoreHistoryTab 1:1) =====
    historyLoading: false,
    historyDays: [] as ScoreHistoryDayOption[],
    selectedHistoryDay: '',
    historyDateLabel: '暂无出勤记录',
    historyCalVisible: false,
    historyCalYear: new Date().getFullYear(),
    historyCalMonth: new Date().getMonth(),
    historyCalMonthPlayDays: 0,
    historyCalCells: [] as Array<CalendarCell | null>,
    historyQuickDays: [] as Array<{ day: string; label: string; active: boolean }>,
    historyCards: [] as HistoryCardView[],
    historyDayStartHour: 6,
    historyMergeSame: true,
    historyKeyOnly: false,
    historyFilterVisible: false,
    historyError: '',

    // ===== Tab 5: 全部 (AllScoresTab 1:1) =====
    allDisplayMode: 'table' as 'cards' | 'table',
    allQueryDraft: '',
    allParsing: false,
    allParseError: '',
    allParseMeta: '',
    allFilterOpen: false,
    allFilter: {} as ScoreViewFilter,
    allFilterJson: '{}',
    allAvailableCategories: [] as string[],
    allAvailableVersions: [] as Array<{ value: string; label: string }>,
    allAvailableArtists: [] as string[],
    allAvailableCharters: [] as string[],
    allTotalBeforeLimit: 0,
    allPageSizeIndex: 1,
    allChips: [] as FilterChipDescriptor[],
    allFocusSuggestions: FOCUS_SUGGESTIONS,
    allShowSuggestions: false,
    allSortBy: 'rating' as AllSortKey,
    allSortAsc: false,
    allColumns: { ...DEFAULT_COLUMNS } as ColumnVisState,
    allSummary: null as ScoreSummaryPayload | null,
    allTotalCount: 0,
    allRangeStart: 0,
    allRangeEnd: 0,
    allPage: 1,
    allTotalPages: 1,
    allPageSize: 24,
    allPageSizeOptions: PAGE_SIZE_OPTIONS,
    allPageItems: [] as EnrichedScoreItem[],
    allSavedViews: [] as SavedScoreViewItem[],
    allActiveViewId: '',
    allActiveViewName: '全部成绩',
    allViewMenuVisible: false,
    allSaveModalVisible: false,
    allSaveNameDraft: '',
    allSavingView: false,
    allExportModalVisible: false,
    allExportTitleDraft: '',
    allExportMaxItems: 50,
    allExportFormat: 'jpeg' as 'jpeg' | 'png',
    allExportCount: 0,
    allExportSummary: '',

    skeletonRows: [
      [{ width: '100%', height: '140rpx', borderRadius: '16rpx' }],
      [{ width: '100%', height: '160rpx', borderRadius: '16rpx' }],
      [{ width: '100%', height: '160rpx', borderRadius: '16rpx' }],
    ],

    mpSheetVisible: false,
    mpBoundLabel: '',
    mpBoundFriendCode: '',
    mpLoginTicket: '',
  },

  onShow() {
    scoresPageActive = true
    scoresTabEnteredAt = Date.now()
    trackPageView('/scores')
    const themeClass = resolveThemeClass()
    const isDark = themeClass === 'theme-dark' || (themeClass === '' && resolveIsDark())
    if (this.data.themeClass !== themeClass || this.data.isDark !== (themeClass === 'theme-dark')) {
      this.setData({ themeClass, isDark: themeClass === 'theme-dark' })
    }
    applyNavigationBarTheme()
    syncCustomTabBar(this, 1, isDark)
    const curNav = extractNavProfile()
    if (
      this.data.isAuthenticated !== curNav.isAuthenticated ||
      this.data.navAvatarUrl !== curNav.avatarUrl ||
      this.data.navUsername !== curNav.username
    ) {
      this.setData({
        isAuthenticated: curNav.isAuthenticated,
        navAvatarUrl: curNav.avatarUrl,
        navUsername: curNav.username,
      })
    }

    const app = getApp<IAppOption>()
    let tabChanged = false
    if (app.globalData.pendingScoreTab) {
      const targetTab = app.globalData.pendingScoreTab as ScoreTabKey
      app.globalData.pendingScoreTab = ''
      if (targetTab !== this.data.activeTab) {
        this.setData({ activeTab: targetTab })
        tabChanged = true
      }
    }

    const force = Boolean(app.globalData.needRefresh)
    if (force) app.globalData.needRefresh = false
    void this.loadAll(force, tabChanged)
    if (!getAccessToken()) {
      void this.checkLaunchMpPrompt()
    }
  },

  onHide() {
    scoresPageActive = false
    if (scoresTabEnteredAt > 0) {
      trackScoreTabDwell(this.data.activeTab, Date.now() - scoresTabEnteredAt)
      scoresTabEnteredAt = 0
    }
  },

  onUnload() {
    scoresPageActive = false
    if (scoresTabEnteredAt > 0) {
      trackScoreTabDwell(this.data.activeTab, Date.now() - scoresTabEnteredAt)
      scoresTabEnteredAt = 0
    }
  },

  async checkLaunchMpPrompt() {
    const prompt = await getPendingLaunchBoundPrompt()
    if (!prompt || !scoresPageActive || getAccessToken()) return
    this.setData({
      mpSheetVisible: true,
      mpBoundLabel: prompt.label,
      mpBoundFriendCode: prompt.friendCode,
      mpLoginTicket: prompt.loginTicket,
    })
  },

  onCloseMpSheet() {
    dismissLaunchBoundPrompt()
    this.setData({ mpSheetVisible: false })
  },

  onOtherMpSheet() {
    dismissLaunchBoundPrompt()
    this.setData({ mpSheetVisible: false })
    wx.navigateTo({ url: '/pages/login/index' })
  },

  onMpSheetSuccess() {
    this.setData({ mpSheetVisible: false })
    historyDayCache = {}
    void this.loadAll(true)
  },

  navigateToLogin() {
    wx.navigateTo({ url: '/pages/login/index' })
  },

  async onPullDownRefresh() {
    invalidateDataCache()
    historyDayCache = {}
    await this.loadAll(true)
    wx.stopPullDownRefresh()
  },

  async loadAll(force: boolean, tabChanged = false) {
    const t0 = Date.now()
    if (!force && scoresLastLoadedRevision !== -1 && scoresOptionsInitialized) {
      const quickSnap = await loadAppData(false)
      if (!scoresFirstLoadReported) {
        scoresFirstLoadReported = true
        recordPageLoad('/scores', Date.now() - t0)
      }
      if (quickSnap.revision === scoresLastLoadedRevision) {
        if (tabChanged) {
          this.refreshCurrentSubTab()
        }
        return
      }
    }
    this.setData({ loading: allEnriched.length === 0 })
    try {
      const snap = await loadAppData(force)
      if (!scoresFirstLoadReported) {
        scoresFirstLoadReported = true
        recordPageLoad('/scores', Date.now() - t0)
      }
      if (!force && scoresLastLoadedRevision === snap.revision && scoresOptionsInitialized) {
        if (this.data.loading) this.setData({ loading: false })
        if (tabChanged) this.refreshCurrentSubTab()
        return
      }

      if (!snap.isAuthenticated) {
        historyDayCache = {}
      }
      scoresLastLoadedRevision = snap.revision
      scoresLastLevelSig = ''
      scoresLastVersionSig = ''
      scoresLastAllSig = ''
      allEnriched = snap.enrichedScores
      musicCatalog = snap.musicMap
      aliasCatalog = snap.aliasMap
      scoreByKey = {}
      for (let i = 0; i < allEnriched.length; i++) {
        scoreByKey[allEnriched[i].key] = allEnriched[i]
      }

      // Lazy-build AllScores index only when entering 'all' tab or opening filter panel.
      allUnifiedRows = []
      allFilteredItems = []
      allEvalRows = []
      scoresAllIndexRevision = -1
      scoresAllFilterMetaPushedRev = -1

      const rawP = snap.profile?.profile
      const b50 = snap.b50
      const displayRating = b50.totalSum > 0 ? b50.totalSum : Number(rawP?.rating || 0)
      const navProfile = extractNavProfile(snap)

      this.setData({
        loading: false,
        isAuthenticated: snap.isAuthenticated,
        navAvatarUrl: navProfile.avatarUrl,
        navUsername: navProfile.username,
        allSavedViews: snap.isAuthenticated ? this.data.allSavedViews : [],
        displayRating,
        newSum: b50.newSum,
        oldSum: b50.oldSum,
        newRangeText:
          b50.newMin !== null && b50.newMax !== null ? `${b50.newMax} ~ ${b50.newMin}` : '-',
        oldRangeText:
          b50.oldMin !== null && b50.oldMax !== null ? `${b50.oldMax} ~ ${b50.oldMin}` : '-',
        newTop: b50.newTop,
        oldTop: b50.oldTop,
      })

      this.initLevelOptions()
      this.initVersionOptions()
      scoresOptionsInitialized = true
      this.refreshCurrentSubTab()

      if (snap.isAuthenticated) {
        void listSavedScoreViews()
          .then((views) => this.setData({ allSavedViews: views }))
          .catch(() => {})
      }
    } catch {
      this.setData({ loading: false })
    }
  },

  ensureAllScoresIndex() {
    if (scoresAllIndexRevision === scoresLastLoadedRevision && allEvalRows.length > 0) {
      return
    }
    const unified: EnrichedScoreItem[] = []
    const evalRows: ScoreViewEvalRow[] = []
    const consumed: Record<string, boolean> = {}
    const catSet: Record<string, boolean> = {}
    const verSet: Record<string, boolean> = {}
    const artistSet: Record<string, boolean> = {}
    const charterSet: Record<string, boolean> = {}
    const mIds = Object.keys(musicCatalog)
    for (let i = 0; i < mIds.length; i++) {
      const m = musicCatalog[mIds[i]]
      if (!m) continue
      if (m.category) catSet[m.category] = true
      if (m.version) verSet[m.version] = true
      if (m.artist && m.artist.trim() && m.artist.trim() !== '-') artistSet[m.artist.trim()] = true
      const isUtageMusic =
        m.category === '宴会場' ||
        m.category === '宴会场' ||
        String(m.type || '').toUpperCase() === 'UTAGE' ||
        Number(m.id) >= 100000
      const charts = m.charts || []
      for (let ci = 0; ci < charts.length; ci++) {
        const c = charts[ci]
        if (!c || (!c.level && c.detailLevel == null)) continue
        const chName = typeof c.charter === 'string' ? c.charter.trim() : ''
        if (chName && chName !== '-') charterSet[chName] = true
        const chartIndex = isUtageMusic ? 10 : ci
        const k = `${m.id}_${chartIndex}`
        consumed[k] = true
        const item = buildFallbackDetailItem(m, m.id, chartIndex, scoreByKey[k])
        unified.push(item)
        evalRows.push(buildScoreViewEvalRow(item, m, c))
      }
    }
    for (let i = 0; i < allEnriched.length; i++) {
      const s = allEnriched[i]
      if (consumed[s.key]) continue
      unified.push(s)
      evalRows.push(buildScoreViewEvalRow(s))
    }
    allUnifiedRows = unified.length > 0 ? unified : [...allEnriched]
    allEvalRows = evalRows.length > 0 ? evalRows : allEnriched.map((s) => buildScoreViewEvalRow(s))
    scoresAllCategoriesCache = Object.keys(catSet).sort()
    scoresAllVersionsCache = Object.keys(verSet)
      .sort((a, b) => getVersionSortIndex(a) - getVersionSortIndex(b))
      .map((v) => ({ value: v, label: getVersionDisplayName(v) }))
    scoresAllArtistsCache = Object.keys(artistSet).sort((a, b) => a.localeCompare(b))
    scoresAllChartersCache = Object.keys(charterSet).sort((a, b) => a.localeCompare(b))
    scoresAllIndexRevision = scoresLastLoadedRevision
  },

  onTapScoreTab(e: WechatMiniprogram.BaseEvent) {
    const tab = e.currentTarget.dataset.tab as ScoreTabKey
    if (!tab || tab === this.data.activeTab) return
    const now = Date.now()
    if (scoresTabEnteredAt > 0) {
      trackScoreTabDwell(this.data.activeTab, now - scoresTabEnteredAt)
    }
    scoresTabEnteredAt = now
    const patch: Record<string, unknown> = { activeTab: tab }
    if (this.data.exportedImagePath || this.data.exportPreviewVisible) {
      patch.exportedImagePath = ''
      patch.exportPreviewVisible = false
    }
    this.setData(patch)
    const token = ++scoresTabDeferredToken
    scheduleAfterPaint(() => {
      if (token !== scoresTabDeferredToken) return
      this.refreshCurrentSubTab()
    })
  },

  refreshCurrentSubTab() {
    const tab = this.data.activeTab
    if (tab === 'levels') this.rebuildLevelView()
    else if (tab === 'versions') this.rebuildVersionView()
    else if (tab === 'history') void this.ensureHistoryLoaded()
    else if (tab === 'all') this.rebuildAllScoresView(true)
  },

  /* ==================== Tab 1: B50 ==================== */
  onSwitchB50Mode(e: WechatMiniprogram.BaseEvent) {
    const mode = e.currentTarget.dataset.mode as 'export' | 'cards'
    this.setData({ b50ViewMode: mode })
  },

  /* ==================== Tab 2: 等级 (LevelScoresTab 1:1) ==================== */
  initLevelOptions() {
    const levelSet = new Set<string>()
    Object.keys(musicCatalog).forEach((id) => {
      const m = musicCatalog[id]
      if (!m || m.type === 'utage') return
      ;(m.charts || []).forEach((c) => {
        if (c.level && c.level !== '-') levelSet.add(c.level)
      })
    })
    const keys = Array.from(levelSet).sort((a, b) => {
      const na = parseLevelValue(a) ?? -Infinity
      const nb = parseLevelValue(b) ?? -Infinity
      return nb - na || a.localeCompare(b)
    })
    const current =
      this.data.selectedLevel && keys.includes(this.data.selectedLevel)
        ? this.data.selectedLevel
        : keys.includes('14+')
          ? '14+'
          : keys[0] || ''
    const idx = keys.indexOf(current)
    this.setData({
      levelKeys: keys,
      selectedLevel: current,
      levelScrollTarget: idx >= 0 ? `lvl-${idx}` : '',
      canLevelLeft: idx > 0,
      canLevelRight: idx >= 0 && idx < keys.length - 1,
    })
  },

  onSelectLevel(e: WechatMiniprogram.BaseEvent) {
    const lvl = e.currentTarget.dataset.level as string
    if (!lvl || lvl === this.data.selectedLevel) return
    const idx = this.data.levelKeys.indexOf(lvl)
    levelSectionFilters = {}
    this.setData({
      selectedLevel: lvl,
      levelScrollTarget: idx >= 0 ? `lvl-${idx}` : '',
      canLevelLeft: idx > 0,
      canLevelRight: idx >= 0 && idx < this.data.levelKeys.length - 1,
      levelPageFilter: null,
      exportedImagePath: '',
      exportPreviewVisible: false,
    })
    this.rebuildLevelView()
  },

  onStepLevelLeft() {
    const keys = this.data.levelKeys
    const idx = keys.indexOf(this.data.selectedLevel)
    if (idx <= 0) return
    const next = idx - 1
    levelSectionFilters = {}
    this.setData({
      selectedLevel: keys[next],
      levelScrollTarget: `lvl-${next}`,
      canLevelLeft: next > 0,
      canLevelRight: next < keys.length - 1,
      levelPageFilter: null,
      exportedImagePath: '',
      exportPreviewVisible: false,
    })
    this.rebuildLevelView()
  },

  onStepLevelRight() {
    const keys = this.data.levelKeys
    const idx = keys.indexOf(this.data.selectedLevel)
    if (idx < 0 || idx >= keys.length - 1) return
    const next = idx + 1
    levelSectionFilters = {}
    this.setData({
      selectedLevel: keys[next],
      levelScrollTarget: `lvl-${next}`,
      canLevelLeft: next > 0,
      canLevelRight: next < keys.length - 1,
      levelPageFilter: null,
      exportedImagePath: '',
      exportPreviewVisible: false,
    })
    this.rebuildLevelView()
  },

  onLevelPageFilterChange(e: WechatMiniprogram.CustomEvent<{ filter: BadgeFilter | null }>) {
    this.setData({ levelPageFilter: e.detail.filter || null })
    this.rebuildLevelView()
  },

  onLevelSectionFilterChange(e: WechatMiniprogram.CustomEvent<{ filter: BadgeFilter | null }>) {
    const secKey = e.currentTarget.dataset.section as string
    if (!secKey) return
    levelSectionFilters[secKey] = e.detail.filter || null
    this.rebuildLevelView()
  },

  openLevelFilter() {
    this.setData({ levelFilterVisible: true })
  },
  closeLevelFilter() {
    this.setData({ levelFilterVisible: false })
  },
  onToggleLevelFc(e: WechatMiniprogram.SwitchChange) {
    this.setData({ levelShowFc: Boolean(e.detail.value) })
    this.syncLevelFilterActive()
  },
  onToggleLevelFs(e: WechatMiniprogram.SwitchChange) {
    this.setData({ levelShowFs: Boolean(e.detail.value) })
    this.syncLevelFilterActive()
  },
  onToggleLevelScore(e: WechatMiniprogram.SwitchChange) {
    this.setData({ levelShowScore: Boolean(e.detail.value) })
    this.syncLevelFilterActive()
  },
  onSwitchLevelDisplayMode(e: WechatMiniprogram.BaseEvent) {
    const mode = e.currentTarget.dataset.mode as 'rank' | 'score'
    this.setData({ levelDisplayMode: mode })
    this.syncLevelFilterActive()
    this.rebuildLevelView()
  },
  onLevelDecimalStep(e: WechatMiniprogram.BaseEvent) {
    const delta = Number(e.currentTarget.dataset.delta) || 0
    const next = Math.max(0, Math.min(4, this.data.levelScoreDecimals + delta))
    this.setData({ levelScoreDecimals: next })
    this.rebuildLevelView()
  },
  onLevelScoreMinInput(e: WechatMiniprogram.Input) {
    this.setData({ levelScoreMin: e.detail.value })
    this.syncLevelFilterActive()
    this.rebuildLevelView()
  },
  onLevelScoreMaxInput(e: WechatMiniprogram.Input) {
    this.setData({ levelScoreMax: e.detail.value })
    this.syncLevelFilterActive()
    this.rebuildLevelView()
  },
  syncLevelFilterActive() {
    const active =
      !this.data.levelShowFc ||
      !this.data.levelShowFs ||
      !this.data.levelShowScore ||
      this.data.levelDisplayMode === 'score' ||
      Boolean(this.data.levelScoreMin.trim()) ||
      Boolean(this.data.levelScoreMax.trim())
    this.setData({ levelFilterActive: active })
  },

  rebuildLevelView() {
    const lvl = this.data.selectedLevel
    if (!lvl) {
      if (this.data.levelSections.length > 0 || this.data.levelSummary !== null) {
        this.setData({ levelSections: [], levelSummary: null })
      }
      scoresLastLevelSig = ''
      return
    }
    const minVal = this.data.levelScoreMin.trim() ? Number(this.data.levelScoreMin) : null
    const maxVal = this.data.levelScoreMax.trim() ? Number(this.data.levelScoreMax) : null
    const decimals = this.data.levelScoreDecimals
    const pageFilter = this.data.levelPageFilter
    const sig = `${scoresLastLoadedRevision}|${lvl}|${minVal ?? ''}|${maxVal ?? ''}|${decimals}|${JSON.stringify(pageFilter)}|${JSON.stringify(levelSectionFilters)}`
    if (sig === scoresLastLevelSig && this.data.levelSections.length > 0) {
      return
    }
    scoresLastLevelSig = sig

    const detailMap: Record<string, GridTileItem[]> = {}
    const allTiles: GridTileItem[] = []

    Object.keys(musicCatalog).forEach((id) => {
      const m = musicCatalog[id]
      if (!m || m.type === 'utage') return
      ;(m.charts || []).forEach((c, chartIndex) => {
        if (c.level !== lvl) return
        const key = `${m.id}_${chartIndex}`
        const sc = scoreByKey[key]
        const scoreNum = sc ? sc.scoreNum : 0
        if (minVal !== null && Number.isFinite(minVal) && scoreNum < minVal) return
        if (maxVal !== null && Number.isFinite(maxVal) && scoreNum > maxVal) return

        const dKey = typeof c.detailLevel === 'number' ? c.detailLevel.toFixed(1) : lvl
        const tile: GridTileItem = {
          key,
          musicId: m.id,
          chartIndex,
          title: m.title,
          coverUrl: getCoverUrl(m.id),
          levelColor: LEVEL_COLORS[chartIndex] || '#9a15ff',
          scoreShort: sc ? formatShortTruncated(sc.scoreNum, decimals) : 'N/A',
          scoreNum,
          played: Boolean(sc),
          completed: Boolean(sc && sc.scoreNum >= 100),
          fc: sc?.fc || '',
          fs: sc?.fs || '',
          fcAsset: sc?.fcAsset || '',
          fsAsset: sc?.fsAsset || '',
          rankText: sc?.rankText || 'N/A',
          rankAsset: sc?.rankAsset || '',
          plateBadgeAsset: '',
          plateBadgeIsRank: false,
          plateBadgeExceeded: false,
          todoScoreLabel: '',
          todoStatusAsset: '',
          detailLevel: typeof c.detailLevel === 'number' ? c.detailLevel : 0,
        }
        allTiles.push(tile)
        if (!detailMap[dKey]) detailMap[dKey] = []
        detailMap[dKey].push(tile)
      })
    })

    const summary = computeSummaryPayload(allTiles)
    const sections: DetailSectionView[] = Object.keys(detailMap)
      .sort((a, b) => (parseFloat(b) || 0) - (parseFloat(a) || 0))
      .map((dKey) => {
        const raw = detailMap[dKey]
        const secFilter = levelSectionFilters[dKey] || null
        const effectiveFilter = pageFilter || secFilter
        const filtered = raw
          .filter((t) => matchesBadgeFilter(t, effectiveFilter))
          .sort((a, b) => b.scoreNum - a.scoreNum)
        return {
          key: dKey,
          title: dKey,
          rawCount: raw.length,
          summary: computeSummaryPayload(raw),
          filter: secFilter,
          items: filtered,
        }
      })

    this.setData({ levelSummary: summary, levelSections: sections })
  },

  /* ==================== Tab 3: 版本 (PlateSummaryCard + VersionPlateModal 1:1) ==================== */
  initVersionOptions() {
    const versionSet = new Set<string>()
    let hasLegacy = false
    Object.keys(musicCatalog).forEach((id) => {
      const m = musicCatalog[id]
      if (!m || m.type === 'utage') return
      const v = m.version === 'maimai+' ? 'maimai' : m.version || '未知版本'
      versionSet.add(v)
      if (MAI_LEGACY_VERSIONS.includes(v)) hasLegacy = true
    })

    const keys = Array.from(versionSet).sort(
      (a, b) => getVersionSortIndex(a) - getVersionSortIndex(b),
    )
    if (hasLegacy) {
      const dxIdx = keys.indexOf('舞萌DX')
      if (dxIdx !== -1) keys.splice(dxIdx + 1, 0, '__mai__')
      else keys.push('__mai__')
    }
    const selected =
      this.data.selectedVersionKey && keys.includes(this.data.selectedVersionKey)
        ? this.data.selectedVersionKey
        : keys.includes('舞萌DX 2025')
          ? '舞萌DX 2025'
          : keys[0] || ''
    this.setData({ versionKeys: keys, selectedVersionKey: selected })
  },

  getVersionEntries(vKey: string): Array<{
    music: MusicRow
    chartIndex: number
    levelKey: string
    levelNum: number
    detailLevel: number
    sc?: EnrichedScoreItem
  }> {
    const entries: Array<{
      music: MusicRow
      chartIndex: number
      levelKey: string
      levelNum: number
      detailLevel: number
      sc?: EnrichedScoreItem
    }> = []
    Object.keys(musicCatalog).forEach((id) => {
      const m = musicCatalog[id]
      if (!m || m.type === 'utage') return
      const mv = m.version || '未知版本'
      const match =
        vKey === '__mai__'
          ? MAI_LEGACY_VERSIONS.includes(mv)
          : vKey === 'maimai'
            ? mv === 'maimai' || mv === 'maimai+'
            : mv === vKey
      if (!match) return
      ;(m.charts || []).forEach((c, chartIndex) => {
        if (vKey !== '__mai__' && chartIndex === 4) return
        if (!c.level || c.level === '-') return
        entries.push({
          music: m,
          chartIndex,
          levelKey: c.level,
          levelNum: parseLevelValue(c.level) ?? 0,
          detailLevel: typeof c.detailLevel === 'number' ? c.detailLevel : parseLevelValue(c.level) ?? 0,
          sc: scoreByKey[`${m.id}_${chartIndex}`],
        })
      })
    })
    return entries
  },

  openVersionModal() {
    const selected = this.data.selectedVersionKey
    const options: VersionOptionCardView[] = this.data.versionKeys.map((vKey) => {
      const meta = getVersionVisualMeta(vKey)
      const plans = getAvailablePlansForVersion(vKey)
      const entries = this.getVersionEntries(vKey)
      return {
        versionKey: vKey,
        title: meta.title,
        eraTag: meta.eraTag && meta.eraTag !== meta.title ? meta.eraTag : '',
        logoUrl: meta.logoUrl,
        legacyLabel: meta.legacyLabel || meta.title,
        badgeGradient: meta.badgeGradient,
        selected: vKey === selected,
        summaries: plans.map((plan) => {
          const total = entries.length
          const done = entries.filter((en) => isPlateCompleted(en.sc, plan)).length
          const achieved = total > 0 && done >= total
          return {
            plan,
            shortLabel: PLAN_SHORT_LABELS[plan],
            text: achieved ? '100%' : `${total > 0 ? Math.round((done / total) * 100) : 0}%`,
            achieved,
          }
        }),
      }
    })
    this.setData({ versionModalOptions: options, versionModalVisible: true })
  },

  closeVersionModal() {
    this.setData({ versionModalVisible: false })
  },

  onPickVersionFromModal(e: WechatMiniprogram.BaseEvent) {
    const vKey = e.currentTarget.dataset.version as string
    if (!vKey) return
    this.setData({ selectedVersionKey: vKey, versionModalVisible: false, exportedImagePath: '', exportPreviewVisible: false })
    this.rebuildVersionView()
  },

  onSelectPlatePlan(e: WechatMiniprogram.BaseEvent) {
    const plan = e.currentTarget.dataset.plan as PlatePlan
    if (!plan || plan === this.data.platePlan) return
    this.setData({ platePlan: plan, exportedImagePath: '', exportPreviewVisible: false })
    this.rebuildVersionView()
  },

  openVersionFilter() {
    this.setData({ versionFilterVisible: true })
  },
  closeVersionFilter() {
    this.setData({ versionFilterVisible: false })
  },
  onToggleShowAllLevels(e: WechatMiniprogram.SwitchChange) {
    this.setData({ showAllLevels: Boolean(e.detail.value) })
    this.rebuildVersionView()
  },
  onToggleHideCompleted(e: WechatMiniprogram.SwitchChange) {
    this.setData({ hideCompleted: Boolean(e.detail.value) })
    this.rebuildVersionView()
  },
  onExpandAllVersionLevels() {
    this.setData({ showAllLevels: true })
    this.rebuildVersionView()
  },

  rebuildVersionView() {
    const vKey = this.data.selectedVersionKey
    if (!vKey) {
      if (this.data.versionSections.length > 0 || this.data.currentVersionMeta !== null) {
        this.setData({ versionSections: [], currentVersionMeta: null })
      }
      scoresLastVersionSig = ''
      return
    }
    const meta = getVersionVisualMeta(vKey)
    const availablePlans = getAvailablePlansForVersion(vKey)
    const effectivePlan: PlatePlan = availablePlans.includes(this.data.platePlan)
      ? this.data.platePlan
      : availablePlans[0]
    const showAll = this.data.showAllLevels
    const hideDone = this.data.hideCompleted
    const sig = `${scoresLastLoadedRevision}|${vKey}|${effectivePlan}|${showAll ? 1 : 0}|${hideDone ? 1 : 0}`
    if (sig === scoresLastVersionSig && this.data.currentVersionMeta !== null) {
      return
    }
    scoresLastVersionSig = sig

    const allEntries = this.getVersionEntries(vKey)
    const planButtons: PlanButtonView[] = availablePlans.map((plan) => {
      const done = allEntries.filter((en) => isPlateCompleted(en.sc, plan)).length
      const tot = allEntries.length
      const achieved = tot > 0 && done >= tot
      return {
        plan,
        title: PLAN_SHORT_TITLE[plan],
        iconAsset: getPlanIconAsset(plan),
        percentText: achieved ? '100%' : formatPlatePercent(done, tot),
        achieved,
        active: plan === effectivePlan,
      }
    })

    const activePlates: PlateDefinition[] = []
    for (const s of meta.series) {
      const def = s.plates[effectivePlan]
      if (def) activePlates.push(def)
    }

    const completedCount = allEntries.filter((en) => isPlateCompleted(en.sc, effectivePlan)).length
    const totalCount = allEntries.length
    const remainCount = Math.max(0, totalCount - completedCount)
    const earned = totalCount > 0 && remainCount === 0
    const pct = totalCount > 0 ? (completedCount / totalCount) * 100 : 0

    const levelMapAll: Record<string, GridTileItem[]> = {}
    const levelMapVis: Record<string, GridTileItem[]> = {}

    for (const en of allEntries) {
      const completed = isPlateCompleted(en.sc, effectivePlan)
      if (hideDone && completed) continue
      const badge = completed ? getCompletedPlateTileBadge(en.sc, effectivePlan) : null
      const todoScore = !completed ? getUncompletedScoreLabel(en.sc, effectivePlan) : null
      const todoStatus = !completed ? getUncompletedStatusBadge(en.sc, effectivePlan) : null
      const chartDetailLevel = en.music.charts?.[en.chartIndex]?.detailLevel
      const detailLevel =
        en.sc?.detailLevel ?? (typeof chartDetailLevel === 'number' ? chartDetailLevel : 0)
      const tile: GridTileItem = {
        key: `${en.music.id}_${en.chartIndex}`,
        musicId: en.music.id,
        chartIndex: en.chartIndex,
        title: en.music.title,
        coverUrl: getCoverUrl(en.music.id),
        levelColor: LEVEL_COLORS[en.chartIndex] || '#9a15ff',
        scoreShort: en.sc ? `${en.sc.scoreNum.toFixed(2)}%` : '-',
        scoreNum: en.sc ? en.sc.scoreNum : 0,
        played: Boolean(en.sc),
        completed,
        fc: en.sc?.fc || '',
        fs: en.sc?.fs || '',
        fcAsset: en.sc?.fcAsset || '',
        fsAsset: en.sc?.fsAsset || '',
        rankText: en.sc?.rankText || '',
        rankAsset: en.sc?.rankAsset || '',
        plateBadgeAsset: badge?.asset || '',
        plateBadgeIsRank: badge?.isRank ?? false,
        plateBadgeExceeded: badge?.exceeded ?? false,
        todoScoreLabel: todoScore || '',
        todoStatusAsset: todoStatus?.asset || '',
        detailLevel,
      }
      if (!levelMapAll[en.levelKey]) levelMapAll[en.levelKey] = []
      levelMapAll[en.levelKey].push(tile)
      if (showAll || en.levelNum >= 13) {
        if (!levelMapVis[en.levelKey]) levelMapVis[en.levelKey] = []
        levelMapVis[en.levelKey].push(tile)
      }
    }

    const visCount = Object.values(levelMapVis).reduce((sum, arr) => sum + arr.length, 0)
    const allCount = Object.values(levelMapAll).reduce((sum, arr) => sum + arr.length, 0)

    const sections: VersionLevelSection[] = Object.keys(levelMapVis)
      .sort((a, b) => (parseLevelValue(b) ?? -Infinity) - (parseLevelValue(a) ?? -Infinity))
      .map((lKey) => ({
        key: lKey,
        levelKey: lKey,
        count: levelMapVis[lKey].length,
        items: levelMapVis[lKey].sort((a, b) => b.detailLevel - a.detailLevel),
      }))

    this.setData({
      platePlan: effectivePlan,
      currentVersionMeta: {
        versionKey: meta.versionKey,
        title: meta.title,
        eraTag: meta.eraTag && meta.eraTag !== meta.title ? meta.eraTag : '',
        logoUrl: meta.logoUrl,
        legacyLabel: meta.legacyLabel || meta.title,
        badgeGradient: meta.badgeGradient,
      },
      planButtons,
      activePlates,
      plateCompletedCount: completedCount,
      plateTotalCount: totalCount,
      plateRemainCount: remainCount,
      plateEarned: earned,
      plateProgressPct: pct,
      hiddenLowLevelCount: showAll ? 0 : Math.max(0, allCount - visCount),
      versionSections: sections,
    })
  },

  /* ==================== Tab 4: 历史 (ScoreHistoryTab 1:1) ==================== */
  async ensureHistoryLoaded() {
    if (!this.data.isAuthenticated) {
      this.setData({
        historyDays: [],
        historyCards: [],
        historyLoading: false,
        historyError: '',
        selectedHistoryDay: '',
        historyDateLabel: '暂无出勤记录',
      })
      return
    }
    if (this.data.historyDays.length > 0 && this.data.selectedHistoryDay) {
      return
    }
    this.setData({ historyLoading: true, historyError: '' })
    try {
      const range = initialCalendarRange(this.data.historyDayStartHour)
      const cal = await fetchScoreHistoryCalendar({
        from: range.from,
        to: range.to,
        timeZone: 'Asia/Shanghai',
        dayStartHour: this.data.historyDayStartHour,
      })
      const days = (cal.days || []).sort((a, b) => b.day.localeCompare(a.day))
      const today = currentBusinessDayKey(this.data.historyDayStartHour)
      const idx = Math.max(0, days.findIndex((d) => d.day === today))
      const selected = days[idx]?.day || days[0]?.day || ''

      this.setData({
        historyDays: days,
        selectedHistoryDay: selected,
        historyDateLabel: formatDateTrigger(selected),
        historyLoading: false,
      })
      if (selected) await this.loadHistoryDay(selected)
    } catch (err) {
      this.setData({
        historyLoading: false,
        historyError: err instanceof Error ? err.message : '加载成绩历史失败',
      })
    }
  },

  openHistoryCalendar() {
    if (!this.data.isAuthenticated) {
      this.navigateToLogin()
      return
    }
    const sel = this.data.selectedHistoryDay
    const now = new Date()
    const year = sel ? Number(sel.split('-')[0]) : now.getFullYear()
    const month = sel ? Number(sel.split('-')[1]) - 1 : now.getMonth()
    this.updateCalendarMonth(year, month)
    this.setData({ historyCalVisible: true })
  },

  closeHistoryCalendar() {
    this.setData({ historyCalVisible: false })
  },

  updateCalendarMonth(year: number, monthIndex: number) {
    const dayMap: Record<string, number> = {}
    for (const d of this.data.historyDays) dayMap[d.day] = d.count
    const cells = buildMonthCalendarCells(year, monthIndex, dayMap, this.data.selectedHistoryDay)
    const playDays = cells.filter((c) => c && c.count > 0).length
    const curYear = new Date().getFullYear()
    const quickDays = this.data.historyDays.slice(0, 6).map((d) => {
      const [yy, mm, dd] = d.day.split('-')
      return {
        day: d.day,
        label: Number(yy) === curYear ? `${mm}/${dd}` : `${yy.slice(2)}/${mm}/${dd}`,
        active: d.day === this.data.selectedHistoryDay,
      }
    })
    this.setData({
      historyCalYear: year,
      historyCalMonth: monthIndex,
      historyCalMonthPlayDays: playDays,
      historyCalCells: cells,
      historyQuickDays: quickDays,
    })
  },

  onPrevCalMonth() {
    let y = this.data.historyCalYear
    let m = this.data.historyCalMonth - 1
    if (m < 0) {
      m = 11
      y -= 1
    }
    this.updateCalendarMonth(y, m)
  },

  onNextCalMonth() {
    let y = this.data.historyCalYear
    let m = this.data.historyCalMonth + 1
    if (m > 11) {
      m = 0
      y += 1
    }
    this.updateCalendarMonth(y, m)
  },

  onPickCalDay(e: WechatMiniprogram.BaseEvent) {
    const day = e.currentTarget.dataset.day as string
    if (!day) return
    this.setData({
      selectedHistoryDay: day,
      historyDateLabel: formatDateTrigger(day),
      historyCalVisible: false,
      exportedImagePath: '',
    })
    void this.loadHistoryDay(day)
  },

  async loadHistoryDay(day: string) {
    if (!day) return
    const cacheKey = `${this.data.historyDayStartHour}:${day}`
    if (historyDayCache[cacheKey]) {
      this.renderHistoryItems(historyDayCache[cacheKey])
      return
    }
    this.setData({ historyLoading: true, historyError: '' })
    try {
      const range = businessDayRange(day, this.data.historyDayStartHour)
      const res = await fetchScoreHistoryFeed({ start: range.from, end: range.to })
      const items = res.items || []
      historyDayCache[cacheKey] = items
      this.renderHistoryItems(items)
    } catch (err) {
      this.setData({
        historyError: err instanceof Error ? err.message : '获取当日记录失败',
        historyCards: [],
      })
    } finally {
      this.setData({ historyLoading: false })
    }
  },

  renderHistoryItems(rawItems: ScoreChangeItem[]) {
    const parseDxNum = (raw: string | null | undefined): number | null => {
      if (raw === null || raw === undefined) return null
      const head = String(raw).split('/')[0].replace(/,/g, '').trim()
      if (!head) return null
      const n = Number.parseFloat(head)
      return Number.isFinite(n) ? n : null
    }

    let items = rawItems
    if (this.data.historyMergeSame) {
      const grouped: Record<string, ScoreChangeItem> = {}
      for (let i = 0; i < rawItems.length; i++) {
        const ch = rawItems[i]
        const k = `${ch.musicId}_${ch.chartIndex}_${ch.type}`
        if (!grouped[k]) {
          grouped[k] = {
            ...ch,
            changedFields: [...(ch.changedFields || [])],
          }
        } else {
          grouped[k].before = ch.before
          const fieldSet = new Set<string>([
            ...(grouped[k].changedFields || []),
            ...(ch.changedFields || []),
          ])
          grouped[k].changedFields = Array.from(fieldSet)

          const bScore = ch.before.score ? parseScoreNumber(ch.before.score) : null
          const aScore = grouped[k].after.score ? parseScoreNumber(grouped[k].after.score) : null
          grouped[k].achievementDelta =
            aScore !== null && aScore > 0 ? aScore - (bScore ?? 0) : null

          const bDx = parseDxNum(ch.before.dxScore)
          const aDx = parseDxNum(grouped[k].after.dxScore)
          grouped[k].dxScoreDelta = aDx !== null ? aDx - (bDx ?? 0) : null

          const bRating = ch.before.rating ?? null
          const aRating = grouped[k].after.rating ?? null
          grouped[k].ratingDelta = aRating !== null ? aRating - (bRating ?? 0) : null
        }
      }
      items = Object.keys(grouped).map((k) => grouped[k])
    }

    if (this.data.historyKeyOnly) {
      items = items.filter((ch) => {
        const aRank = computeRankBadge(parseScoreNumber(ch.after.score)).text
        const bRank = computeRankBadge(parseScoreNumber(ch.before.score)).text
        return (
          aRank !== bRank ||
          ch.after.fc !== ch.before.fc ||
          ch.after.fs !== ch.before.fs ||
          (ch.changedFields || []).includes('newChart')
        )
      })
    }

    const cards: HistoryCardView[] = items.map((ch) => {
      const music = musicCatalog[ch.musicId]
      const chart = music?.charts?.[ch.chartIndex]
      const existing = scoreByKey[`${ch.musicId}_${ch.chartIndex}`]
      const scoreNum = parseScoreNumber(ch.after.score)
      const rank = computeRankBadge(scoreNum)
      const hasBeforeScore = Boolean(ch.before?.score)
      const beforeScoreNum = hasBeforeScore ? parseScoreNumber(ch.before.score) : 0
      const beforeRank = hasBeforeScore && beforeScoreNum > 0 ? computeRankBadge(beforeScoreNum) : null
      const rankChanged = Boolean(beforeRank?.asset && rank.asset && beforeRank.text !== rank.text)

      const isDx = (ch.type || music?.type || 'dx').toLowerCase() === 'dx'
      const levelText =
        typeof chart?.detailLevel === 'number'
          ? chart.detailLevel.toFixed(1)
          : chart?.level || (ch.chartIndex === 10 || ch.type === 'utage' ? '宴' : '?')

      const beforeFcKey = (ch.before?.fc || '').trim().toLowerCase()
      const afterFcKey = (ch.after?.fc || '').trim().toLowerCase()
      const beforeFsKey = (ch.before?.fs || '').trim().toLowerCase()
      const afterFsKey = (ch.after?.fs || '').trim().toLowerCase()
      const beforeFcAsset = beforeFcKey ? FC_ASSET[beforeFcKey] || '' : ''
      const fcAsset = afterFcKey ? FC_ASSET[afterFcKey] || '' : ''
      const fcChanged = Boolean(fcAsset) && beforeFcKey !== afterFcKey
      const beforeFsAsset = beforeFsKey ? FS_ASSET[beforeFsKey] || '' : ''
      const fsAsset = afterFsKey ? FS_ASSET[afterFsKey] || '' : ''
      const fsChanged = Boolean(fsAsset) && beforeFsKey !== afterFsKey

      const hasBeforeDx = Boolean(ch.before?.dxScore)
      const hasBeforeRating = ch.before?.rating !== null && ch.before?.rating !== undefined
      const sDelta =
        hasBeforeScore &&
        ch.achievementDelta !== null &&
        Math.abs(ch.achievementDelta) >= 0.00005
          ? `${ch.achievementDelta >= 0 ? '+' : ''}${ch.achievementDelta.toFixed(4)}%`
          : ''
      const dDelta =
        hasBeforeDx && ch.dxScoreDelta !== null && ch.dxScoreDelta !== 0
          ? `${ch.dxScoreDelta >= 0 ? '+' : ''}${Math.round(ch.dxScoreDelta)}`
          : ''
      const rDelta =
        hasBeforeRating && ch.ratingDelta !== null && ch.ratingDelta !== 0
          ? `${ch.ratingDelta >= 0 ? '+' : ''}${Math.round(ch.ratingDelta)}`
          : ''

      let dxMax = typeof chart?.dxMax === 'number' && chart.dxMax > 0 ? chart.dxMax : 0
      if (!dxMax && chart?.notes) {
        if (Array.isArray(chart.notes)) {
          let totalNotes = 0
          for (let ni = 0; ni < chart.notes.length; ni++) totalNotes += Number(chart.notes[ni]) || 0
          dxMax = totalNotes * 3
        } else if (typeof chart.notes === 'object') {
          const noteObj = chart.notes as Record<string, unknown>
          dxMax =
            ((Number(noteObj.tap) || 0) +
              (Number(noteObj.hold) || 0) +
              (Number(noteObj.slide) || 0) +
              (Number(noteObj.touch) || 0) +
              (Number(noteObj.break) || 0)) *
            3
        }
      }
      const getDxStar = (raw: string | null | undefined): number => {
        if (dxMax <= 0) return 0
        const got = parseDxNum(raw)
        if (got === null) return 0
        const pct = (got / dxMax) * 100
        if (pct > 97) return 5
        if (pct > 95) return 4
        if (pct > 93) return 3
        if (pct > 90) return 2
        if (pct > 85) return 1
        return 0
      }
      const beforeStar = getDxStar(ch.before?.dxScore)
      const afterStar = getDxStar(ch.after?.dxScore)
      const beforeDxStarAsset =
        beforeStar > 0 ? `/assets/mai/UI_GAM_Gauge_DXScoreIcon_0${beforeStar}.png` : ''
      const dxStarAsset =
        afterStar > 0 ? `/assets/mai/UI_GAM_Gauge_DXScoreIcon_0${afterStar}.png` : ''
      const dxStarChanged = beforeStar > 0 && afterStar > 0 && beforeStar !== afterStar

      const fallbackDetail = buildFallbackDetailItem(music, ch.musicId, ch.chartIndex, existing)
      const detailItem: EnrichedScoreItem = existing
        ? existing
        : {
            ...fallbackDetail,
            scoreNum,
            scoreText: scoreNum > 0 ? `${scoreNum.toFixed(4)}%` : ch.after.score || fallbackDetail.scoreText,
            rankText: rank.text || fallbackDetail.rankText,
            rankClass: rank.cls || fallbackDetail.rankClass,
            rankAsset: rank.asset || fallbackDetail.rankAsset,
            rating: ch.after.rating != null ? Math.round(ch.after.rating) : fallbackDetail.rating,
            fc: afterFcKey || fallbackDetail.fc,
            fcLabel: afterFcKey ? afterFcKey.toUpperCase() : fallbackDetail.fcLabel,
            fcAsset: fcAsset || fallbackDetail.fcAsset,
            fs: afterFsKey || fallbackDetail.fs,
            fsLabel: afterFsKey ? afterFsKey.toUpperCase() : fallbackDetail.fsLabel,
            fsAsset: fsAsset || fallbackDetail.fsAsset,
            dxScore: ch.after.dxScore || fallbackDetail.dxScore,
            dxStarAsset: dxStarAsset || fallbackDetail.dxStarAsset,
            played: scoreNum > 0 || Boolean(ch.after.score) || fallbackDetail.played,
          }

      return {
        id: ch.id,
        musicId: ch.musicId,
        chartIndex: ch.chartIndex,
        title: music?.title || `曲目 #${ch.musicId}`,
        coverUrl: getCoverUrl(ch.musicId),
        levelColor: LEVEL_COLORS[ch.chartIndex] || '#9a15ff',
        idColor: ID_COLORS[ch.chartIndex] || '#9f51dc',
        typeAsset: isDx ? '/assets/mai/DX.png' : '/assets/mai/SD.png',
        isNew: (ch.changedFields || []).includes('newChart'),
        levelText,
        afterScore: scoreNum > 0 ? `${scoreNum.toFixed(4)}%` : ch.after.score || 'N/A',
        scoreDeltaText: sDelta,
        afterDx: ch.after.dxScore || '-',
        dxDeltaText: dDelta,
        beforeDxStarAsset,
        dxStarAsset,
        dxStarChanged,
        afterRating: ch.after.rating != null ? String(Math.round(ch.after.rating)) : '-',
        ratingDeltaText: rDelta,
        beforeRankAsset: beforeRank?.asset || '',
        rankAsset: rank.asset,
        rankChanged,
        beforeFcAsset,
        fcAsset,
        fcChanged,
        beforeFsAsset,
        fsAsset,
        fsChanged,
        timeText: formatHistoryTime(ch.observedAt),
        detailItem,
      }
    })
    this.setData({ historyCards: cards })
  },

  onHeatmapSelectDay(e: WechatMiniprogram.CustomEvent<{ day: string }>) {
    const day = e.detail.day
    this.setData({
      selectedHistoryDay: day,
      historyDateLabel: formatDateTrigger(day),
      exportedImagePath: '',
    })
    void this.loadHistoryDay(day)
  },

  openHistoryFilter() {
    if (!this.data.isAuthenticated) {
      this.navigateToLogin()
      return
    }
    this.setData({ historyFilterVisible: true })
  },
  closeHistoryFilter() {
    this.setData({ historyFilterVisible: false })
  },
  onToggleHistoryMerge(e: WechatMiniprogram.SwitchChange) {
    this.setData({ historyMergeSame: Boolean(e.detail.value) })
    void this.loadHistoryDay(this.data.selectedHistoryDay)
  },
  onToggleHistoryKeyOnly(e: WechatMiniprogram.SwitchChange) {
    this.setData({ historyKeyOnly: Boolean(e.detail.value) })
    void this.loadHistoryDay(this.data.selectedHistoryDay)
  },

  /* ==================== Tab 5: 全部 (AllScoresTab 1:1) ==================== */
  onSwitchAllDisplayMode(e: WechatMiniprogram.BaseEvent) {
    const mode = e.currentTarget.dataset.mode as 'cards' | 'table'
    if (!mode || mode === this.data.allDisplayMode) return
    this.setData({ allDisplayMode: mode })
  },

  onAllQueryInput(e: WechatMiniprogram.Input) {
    this.setData({ allQueryDraft: e.detail.value })
  },

  onAllQueryFocus() {
    if (!this.data.allQueryDraft.trim() && this.data.allChips.length === 0) {
      this.setData({ allShowSuggestions: true })
    }
  },

  onAllQueryBlur() {
    setTimeout(() => this.setData({ allShowSuggestions: false }), 160)
  },

  onTapSuggestion(e: WechatMiniprogram.BaseEvent) {
    const q = e.currentTarget.dataset.query as string
    if (!q) return
    this.setData({ allQueryDraft: q, allShowSuggestions: false })
    void this.onSubmitAllQuery()
  },

  async onSubmitAllQuery() {
    const q = this.data.allQueryDraft.trim()
    this.setData({ allParseError: '', allParseMeta: '', allShowSuggestions: false })
    if (!q) {
      this.onClearAllFilters()
      return
    }
    const qNorm = normalizeScoreSearch(q)
    const hasDirectSongHit = allUnifiedRows.some(
      (r) =>
        normalizeScoreSearch(r.title).includes(qNorm) ||
        r.musicId === q ||
        (aliasCatalog[r.musicId] || []).some((a) => normalizeScoreSearch(a).includes(qNorm)),
    )
    if (
      hasDirectSongHit &&
      !/[~<>]|没|未|不|彩代|镜代|辉代|白代|b15|b35|已游玩|未游玩|1[0-5]\+|星|鸟|ap|fc|fs|dx/i.test(qNorm)
    ) {
      const directFilter: ScoreViewFilter = {
        viewTitle: q.slice(0, 20),
        unsupported: false,
        songQueries: [q],
        sortBy: 'detailLevel',
        sortOrder: 'desc',
      }
      this.setData({
        allFilter: directFilter,
        allFilterJson: JSON.stringify(directFilter),
        allSortBy: 'detailLevel',
        allSortAsc: false,
        allParseMeta: '本地直达 · 0ms',
        allActiveViewId: '',
        allActiveViewName: q.slice(0, 20),
      })
      this.rebuildAllScoresView(true)
      return
    }

    if (getAccessToken()) {
      this.setData({ allParsing: true })
      try {
        const res = await parseScoreViewNaturalLanguage(q)
        if (res.filter && !res.filter.unsupported) {
          const next = normalizeSavedFilter(res.filter)
          const nextSort =
            next.sortBy && ['title', 'detailLevel', 'score', 'dxScore', 'rating'].indexOf(next.sortBy) >= 0
              ? (next.sortBy as AllSortKey)
              : next.played === false
                ? 'detailLevel'
                : 'rating'
          const nextAsc = next.sortOrder === 'asc'
          this.setData({
            allFilter: next,
            allFilterJson: JSON.stringify(next),
            allSortBy: nextSort,
            allSortAsc: nextAsc,
            allParseMeta: `AI 解析 ${res.elapsedMs}ms`,
            allActiveViewId: '',
            allActiveViewName: next.viewTitle || q.slice(0, 20),
            allParsing: false,
          })
          this.rebuildAllScoresView(true)
          return
        }
      } catch {
        // Fallback smoothly to local heuristic parser
      } finally {
        this.setData({ allParsing: false })
      }
    }

    const parsed = parseSimpleLocalFilter(q)
    const hasRules = hasMeaningfulFilter(parsed)
    const nextFallback: ScoreViewFilter = hasRules
      ? parsed
      : { viewTitle: q.slice(0, 20), songQueries: [q] }
    this.setData({
      allFilter: nextFallback,
      allFilterJson: JSON.stringify(nextFallback),
      allParseMeta: hasRules ? '本地规则解析' : '本地关键词搜索',
      allActiveViewId: '',
      allActiveViewName: q.slice(0, 20),
    })
    this.rebuildAllScoresView(true)
  },

  onClearAllFilters() {
    this.setData({
      allQueryDraft: '',
      allFilter: {},
      allFilterJson: '{}',
      allChips: [],
      allParseError: '',
      allParseMeta: '',
      allActiveViewId: '',
      allActiveViewName: '全部成绩',
      allSortBy: 'rating',
      allSortAsc: false,
    })
    this.rebuildAllScoresView(true)
  },

  onToggleAllFilterPanel() {
    const nextOpen = !this.data.allFilterOpen
    if (nextOpen) {
      this.ensureAllScoresIndex()
      if (scoresAllFilterMetaPushedRev !== scoresLastLoadedRevision) {
        scoresAllFilterMetaPushedRev = scoresLastLoadedRevision
        this.setData({
          allFilterOpen: true,
          allAvailableCategories: scoresAllCategoriesCache,
          allAvailableVersions: scoresAllVersionsCache,
          allAvailableArtists: scoresAllArtistsCache,
          allAvailableCharters: scoresAllChartersCache,
        })
        return
      }
    }
    this.setData({ allFilterOpen: nextOpen })
  },

  onAllFilterChange(e: WechatMiniprogram.CustomEvent<{ filter: ScoreViewFilter }>) {
    const next = cleanFilterObject(e.detail?.filter || {})
    const active = hasMeaningfulFilter(next)
    const resolved = active ? next : {}
    this.setData({
      allFilter: resolved,
      allFilterJson: JSON.stringify(resolved),
      allActiveViewId: '',
      allActiveViewName: active ? next.viewTitle || '自定义筛选' : '全部成绩',
      allParseError: '',
    })
    this.rebuildAllScoresView(true)
  },

  onToggleAllColumnEvent(e: WechatMiniprogram.CustomEvent<{ col: keyof ColumnVisState }>) {
    const col = e.detail?.col
    if (!col) return
    const cur = this.data.allColumns
    const next = { ...cur, [col]: !cur[col] }
    const count = Object.values(next).filter(Boolean).length
    if (count < 1) return
    this.setData({ allColumns: next })
  },

  onRemoveAllChip(e: WechatMiniprogram.BaseEvent) {
    const key = e.currentTarget.dataset.key as keyof ScoreViewFilter
    if (!key) return
    const next: ScoreViewFilter = { ...this.data.allFilter }
    delete next[key]
    if (key === 'sortBy') {
      delete next.sortOrder
      this.setData({ allSortBy: 'rating', allSortAsc: false })
    }
    if (key === 'songQueries') {
      this.setData({ allQueryDraft: '' })
    }
    const cleaned = cleanFilterObject(next)
    const active = hasMeaningfulFilter(cleaned)
    const resolved = active ? cleaned : {}
    this.setData({
      allFilter: resolved,
      allFilterJson: JSON.stringify(resolved),
      allActiveViewId: '',
      allActiveViewName: active ? cleaned.viewTitle || '自定义筛选' : '全部成绩',
    })
    this.rebuildAllScoresView(true)
  },

  onSortAllHeader(e: WechatMiniprogram.BaseEvent) {
    const col = e.currentTarget.dataset.sort as AllSortKey
    if (!col) return
    if (this.data.allSortBy === col) {
      this.setData({ allSortAsc: !this.data.allSortAsc })
    } else {
      this.setData({ allSortBy: col, allSortAsc: col === 'title' })
    }
    this.rebuildAllScoresView(true)
  },

  rebuildAllScoresView(resetPage: boolean) {
    this.ensureAllScoresIndex()
    const f = this.data.allFilter
    const sortBy = this.data.allSortBy as ScoreViewSortBy
    const sortOrder = this.data.allSortAsc ? 'asc' : 'desc'
    const pageSize = this.data.allPageSize
    const targetPage = resetPage ? 1 : this.data.allPage
    const sig = `${scoresLastLoadedRevision}|${sortBy}|${sortOrder}|${pageSize}|${targetPage}|${this.data.allFilterJson || JSON.stringify(f)}`
    if (sig === scoresLastAllSig && this.data.allPageItems.length > 0) {
      return
    }
    scoresLastAllSig = sig

    const evalRes = evaluateScoreView(allEvalRows, f, {
      aliasMap: aliasCatalog,
      sortBy,
      sortOrder,
    })

    const filtered = evalRes.items
    allFilteredItems = filtered
    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize))
    const page = resetPage ? 1 : Math.min(this.data.allPage, totalPages)
    const start = (page - 1) * pageSize
    const end = Math.min(start + pageSize, filtered.length)

    this.setData({
      allChips: evalRes.chips,
      allTotalBeforeLimit: evalRes.totalBeforeLimit,
      allSummary: filtered.length > 0 ? computeSummaryPayload(filtered) : null,
      allTotalCount: filtered.length,
      allRangeStart: filtered.length > 0 ? start + 1 : 0,
      allRangeEnd: end,
      allPage: page,
      allTotalPages: totalPages,
      allPageItems: filtered.slice(start, end),
    })
  },

  onPrevPage() {
    if (this.data.allPage <= 1) return
    this.setData({ allPage: this.data.allPage - 1 })
    this.rebuildAllScoresView(false)
    wx.pageScrollTo({ scrollTop: 0, duration: 180 })
  },

  onNextPage() {
    if (this.data.allPage >= this.data.allTotalPages) return
    this.setData({ allPage: this.data.allPage + 1 })
    this.rebuildAllScoresView(false)
    wx.pageScrollTo({ scrollTop: 0, duration: 180 })
  },

  onPageSizePickerChange(e: WechatMiniprogram.PickerChange) {
    const idx = Number(e.detail.value) || 0
    const nextSize = PAGE_SIZE_OPTIONS[idx] || 24
    this.setData({ allPageSize: nextSize, allPageSizeIndex: idx })
    this.rebuildAllScoresView(true)
  },

  openAllViewMenu() {
    this.setData({ allViewMenuVisible: true })
  },
  closeAllViewMenu() {
    this.setData({ allViewMenuVisible: false })
  },
  onPickSavedView(e: WechatMiniprogram.BaseEvent) {
    const id = e.currentTarget.dataset.id as string
    const view = this.data.allSavedViews.find((v) => v.id === id)
    if (!view) return
    const next = normalizeSavedFilter(view.filter || {})
    const nextSort =
      next.sortBy && ['title', 'detailLevel', 'score', 'dxScore', 'rating'].indexOf(next.sortBy) >= 0
        ? (next.sortBy as AllSortKey)
        : next.played === false
          ? 'detailLevel'
          : 'rating'
    this.setData({
      allActiveViewId: view.id,
      allActiveViewName: view.name,
      allQueryDraft: view.queryText || '',
      allViewMenuVisible: false,
      allFilter: next,
      allFilterJson: JSON.stringify(next),
      allSortBy: nextSort,
      allSortAsc: next.sortOrder === 'asc',
    })
    this.rebuildAllScoresView(true)
  },
  async onDeleteSavedView(e: WechatMiniprogram.BaseEvent) {
    if (!this.data.isAuthenticated) {
      this.navigateToLogin()
      return
    }
    const id = e.currentTarget.dataset.id as string
    if (!id) return
    try {
      await deleteSavedScoreView(id)
      this.setData({
        allSavedViews: this.data.allSavedViews.filter((v) => v.id !== id),
      })
      wx.showToast({ title: '已删除视图', icon: 'success' })
    } catch {
      wx.showToast({ title: '删除失败', icon: 'none' })
    }
  },
  openSaveViewModal() {
    if (!this.data.isAuthenticated) {
      this.navigateToLogin()
      return
    }
    this.setData({ allSaveNameDraft: this.data.allQueryDraft.trim().slice(0, 20), allSaveModalVisible: true })
  },
  closeSaveViewModal() {
    this.setData({ allSaveModalVisible: false })
  },
  onSaveNameInput(e: WechatMiniprogram.Input) {
    this.setData({ allSaveNameDraft: e.detail.value })
  },
  async onConfirmSaveView() {
    if (!this.data.isAuthenticated) {
      this.navigateToLogin()
      return
    }
    const name = this.data.allSaveNameDraft.trim()
    if (!name) return
    this.setData({ allSavingView: true })
    try {
      const payload = {
        name,
        queryText: this.data.allQueryDraft.trim() || null,
        filter: {
          ...cleanFilterObject(this.data.allFilter),
          viewTitle: name.slice(0, 20),
          sortBy: this.data.allSortBy,
          sortOrder: this.data.allSortAsc ? 'asc' : 'desc',
        } as Record<string, unknown>,
      }
      const created = await createSavedScoreView(payload)
      this.setData({
        allSavedViews: [created, ...this.data.allSavedViews],
        allActiveViewId: created.id,
        allActiveViewName: created.name,
        allSaveModalVisible: false,
      })
      wx.showToast({ title: '视图已保存', icon: 'success' })
    } catch (err) {
      wx.showToast({ title: err instanceof Error ? err.message : '保存失败', icon: 'none' })
    } finally {
      this.setData({ allSavingView: false })
    }
  },
  onShareAllView() {
    wx.setClipboardData({
      data: `舞萌成绩筛选：${this.data.allChips.map((c) => c.label).join(' · ')}`,
      success: () => wx.showToast({ title: '已复制筛选摘要', icon: 'success' }),
    })
  },

  /* ==================== Shared Export & Detail Modal ==================== */
  openAllExportModal() {
    if (!this.data.isAuthenticated) {
      this.navigateToLogin()
      return
    }
    if (allFilteredItems.length === 0) return
    const defaultTitle = this.data.allActiveViewName || '自定义成绩视图'
    const summary = this.data.allChips.map((c) => c.label).join(' · ')
    const cap = 50
    this.setData({
      allExportModalVisible: true,
      allExportTitleDraft: defaultTitle,
      allExportMaxItems: cap,
      allExportFormat: 'jpeg',
      allExportCount: Math.min(allFilteredItems.length, cap),
      allExportSummary: summary,
    })
  },
  closeAllExportModal() {
    this.setData({ allExportModalVisible: false })
  },
  onAllExportTitleInput(e: WechatMiniprogram.Input) {
    this.setData({ allExportTitleDraft: e.detail.value })
  },
  onAllExportCapChange(e: WechatMiniprogram.BaseEvent) {
    const cap = Number(e.currentTarget.dataset.cap) === 100 ? 100 : 50
    this.setData({
      allExportMaxItems: cap,
      allExportCount: Math.min(allFilteredItems.length, cap),
    })
  },
  onAllExportFormatChange(e: WechatMiniprogram.BaseEvent) {
    const fmt = e.currentTarget.dataset.format === 'png' ? 'png' : 'jpeg'
    this.setData({ allExportFormat: fmt })
  },
  async onConfirmAllExport() {
    if (!this.data.isAuthenticated) {
      this.navigateToLogin()
      return
    }
    if (this.data.exporting) return
    const title = this.data.allExportTitleDraft.trim()
    const items = allFilteredItems.slice(0, this.data.allExportMaxItems).map((r) => ({
      musicId: r.musicId,
      chartIndex: r.chartIndex,
    }))
    if (!title || items.length === 0) return
    this.setData({ exporting: true })
    let loadingVisible = true
    wx.showLoading({ title: '正在生成图片...' })
    try {
      const filePath = await downloadCustomViewExportImage({
        viewTitle: title,
        filterSummary: this.data.allExportSummary || undefined,
        items,
        totalMatched: this.data.allTotalBeforeLimit || allFilteredItems.length,
        format: this.data.allExportFormat,
      })
      this.setData({
        exportedImagePath: filePath,
        exportedLabel: title,
        allExportModalVisible: false,
        exportPreviewVisible: true,
      })
    } catch (err) {
      if (loadingVisible) {
        wx.hideLoading()
        loadingVisible = false
      }
      wx.showModal({
        title: '导出失败',
        content: err instanceof Error ? err.message : '生成图片失败',
        showCancel: false,
      })
    } finally {
      if (loadingVisible) wx.hideLoading()
      this.setData({ exporting: false })
    }
  },

  async handleExportImage() {
    if (!this.data.isAuthenticated) {
      this.navigateToLogin()
      return
    }
    if (this.data.activeTab === 'all') {
      this.openAllExportModal()
      return
    }
    const tab = this.data.activeTab
    let path = '/me/score-exports/best50'
    let label = 'B50 图片'
    if (tab === 'levels' && this.data.selectedLevel) {
      path = `/me/score-exports/level?level=${encodeURIComponent(this.data.selectedLevel)}`
      label = `Lv.${this.data.selectedLevel} 定数图`
    } else if (tab === 'versions') {
      const vKey = this.data.selectedVersionKey
      if (!vKey || this.data.platePlan === 'bazhe') return
      path = `/me/score-exports/version?version=${encodeURIComponent(vKey)}&plan=${encodeURIComponent(
        this.data.platePlan,
      )}`
      label = `${getVersionDisplayName(vKey)} 牌子图`
    } else if (tab === 'history') {
      const day = this.data.selectedHistoryDay
      if (!day) return
      const range = businessDayRange(day, this.data.historyDayStartHour)
      path = `/me/score-exports/history?date=${encodeURIComponent(day)}&start=${
        range.from
      }&end=${range.to}&timeZone=Asia%2FShanghai&dayStartHour=${
        this.data.historyDayStartHour
      }&keyChangesOnly=${this.data.historyKeyOnly}`
      label = `${day} 成绩历史图`
    }

    this.setData({ exporting: true })
    let loadingVisible = true
    wx.showLoading({ title: '正在生成图片...' })
    try {
      const filePath = await downloadScoreExportImage(path)
      this.setData({
        exportedImagePath: filePath,
        exportedLabel: label,
        exportPreviewVisible: true,
      })
    } catch (err) {
      if (loadingVisible) {
        wx.hideLoading()
        loadingVisible = false
      }
      wx.showModal({
        title: '导出失败',
        content: err instanceof Error ? err.message : '生成图片失败',
        showCancel: false,
      })
    } finally {
      if (loadingVisible) wx.hideLoading()
      this.setData({ exporting: false })
    }
  },

  closeExportPreview() {
    if (this.data.exportPreviewVisible) {
      this.setData({ exportPreviewVisible: false })
    }
  },

  shareExportedImage() {
    const filePath = this.data.exportedImagePath
    if (!filePath) return
    const wxAny = wx as unknown as {
      showShareImageMenu?: (opts: {
        path: string
        fail?: (err: { errMsg?: string }) => void
      }) => void
    }
    if (typeof wxAny.showShareImageMenu === 'function') {
      wxAny.showShareImageMenu({
        path: filePath,
        fail: (err) => {
          const msg = String(err?.errMsg || '')
          if (msg.includes('cancel')) return
          wx.previewImage({ urls: [filePath], current: filePath })
          wx.showToast({ title: '长按图片可转发给好友', icon: 'none' })
        },
      })
      return
    }
    wx.previewImage({ urls: [filePath], current: filePath })
    wx.showToast({ title: '长按图片可转发给好友', icon: 'none' })
  },

  previewExportedImage() {
    if (!this.data.exportedImagePath) return
    wx.previewImage({ urls: [this.data.exportedImagePath], current: this.data.exportedImagePath })
  },

  saveExportedToAlbum() {
    if (!this.data.exportedImagePath) return
    wx.saveImageToPhotosAlbum({
      filePath: this.data.exportedImagePath,
      success: () => wx.showToast({ title: '已保存到相册', icon: 'success' }),
      fail: (err) => {
        const msg = String((err as { errMsg?: string })?.errMsg || '')
        if (msg.includes('cancel')) return
        wx.showToast({ title: '请授权相册权限', icon: 'none' })
      },
    })
  },

  onSelectScore(e: WechatMiniprogram.CustomEvent<{ item?: EnrichedScoreItem } & Partial<EnrichedScoreItem>>) {
    const item = (e.detail && e.detail.musicId ? e.detail : e.detail?.item) as EnrichedScoreItem | undefined
    if (!item || !item.musicId) return
    this.setData({ selectedScore: item, detailVisible: true })
  },

  resolveDetailItemByKey(key: string): EnrichedScoreItem | null {
    if (!key) return null
    if (scoreByKey[key]) return scoreByKey[key]
    const sep = key.lastIndexOf('_')
    if (sep <= 0) return null
    const musicId = key.slice(0, sep)
    const chartIndex = Number(key.slice(sep + 1))
    if (!Number.isFinite(chartIndex)) return null
    return buildFallbackDetailItem(musicCatalog[musicId], musicId, chartIndex, scoreByKey[key])
  },

  onTapTile(e: WechatMiniprogram.BaseEvent) {
    const direct = e.currentTarget.dataset.item as EnrichedScoreItem | undefined
    const key = String(e.currentTarget.dataset.key || '')
    const item = direct || this.resolveDetailItemByKey(key)
    if (!item) return
    this.setData({ selectedScore: item, detailVisible: true })
  },

  onCloseDetail() {
    this.setData({ detailVisible: false })
  },
})
