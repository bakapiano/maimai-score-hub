import { pickIcons } from '../../utils/icons'
import {
  ARTIST_ALIASES,
  CHARTER_ALIASES,
  cleanFilterObject,
  countFilterTabBadges,
  DIFF_META,
  DX_STAR_VALUES,
  FC_OPTIONS,
  FS_OPTIONS,
  HOT_ARTISTS,
  HOT_CHARTERS,
  HOT_LEVELS,
  MULTI_SONG_COLLECTIONS,
  normalizeScoreSearch,
  normalizeScoreViewPlate,
  OTHER_LEVEL_OPTIONS,
  PLATE_PRESETS,
  SCORE_PRESETS,
  ScoreViewChartType,
  ScoreViewDifficulty,
  ScoreViewFcStatus,
  ScoreViewFilter,
  ScoreViewFsStatus,
  TOP_LIMIT_PRESETS,
} from '../../utils/scoreView'

type SubTabKey = 'common' | 'meta' | 'plate' | 'creator' | 'display'
type ClickMode = 'include' | 'exclude'
type PillState = 'idle' | 'included' | 'excluded'

interface SearchSuggestion {
  value: string
  label: string
  searchKey: string
}

interface ColumnDef {
  key: string
  label: string
}

const COLUMN_DEFS: readonly ColumnDef[] = [
  { key: 'cover', label: '封面' },
  { key: 'title', label: '曲名' },
  { key: 'category', label: '分类' },
  { key: 'chartType', label: '谱面类型' },
  { key: 'version', label: '谱面版本' },
  { key: 'difficulty', label: '难度' },
  { key: 'detailLevel', label: '定数' },
  { key: 'charter', label: '谱师' },
  { key: 'score', label: '达成率' },
  { key: 'rank', label: '评级' },
  { key: 'fc', label: 'FC' },
  { key: 'fs', label: 'FS' },
  { key: 'dxScore', label: 'DX分数' },
  { key: 'rating', label: 'Rating' },
]

const debounceTimers: Record<string, number | undefined> = {}

function scheduleField(key: string, fn: () => void, ms = 180) {
  const prev = debounceTimers[key]
  if (prev != null) clearTimeout(prev)
  debounceTimers[key] = setTimeout(() => {
    debounceTimers[key] = undefined
    fn()
  }, ms) as unknown as number
}

function clearFieldTimer(key: string) {
  const prev = debounceTimers[key]
  if (prev != null) {
    clearTimeout(prev)
    debounceTimers[key] = undefined
  }
}

function asStrArr(val: unknown): string[] {
  if (Array.isArray(val)) return val.filter((v) => typeof v === 'string' || typeof v === 'number').map(String)
  return []
}

function parseBound(
  raw: string,
  opts: { min: number; max: number; integer?: boolean },
): number | undefined {
  const t = String(raw || '').trim()
  if (!t) return undefined
  const parsed = opts.integer ? Number.parseInt(t, 10) : Number(t)
  if (!Number.isFinite(parsed)) return undefined
  let v = parsed
  if (v < opts.min) v = opts.min
  if (v > opts.max) v = opts.max
  return opts.integer ? Math.round(v) : v
}

function buildArtistSuggestions(available: string[]): SearchSuggestion[] {
  const seen: Record<string, boolean> = {}
  const out: SearchSuggestion[] = []
  for (let i = 0; i < ARTIST_ALIASES.length; i++) {
    const entry = ARTIST_ALIASES[i]
    seen[entry.canonical.toLowerCase()] = true
    const aliasPreview = entry.aliases.slice(0, 3).join('/')
    out.push({
      value: entry.canonical,
      label: aliasPreview ? `${entry.canonical} (${aliasPreview})` : entry.canonical,
      searchKey: [entry.canonical, ...entry.aliases, ...entry.matchPatterns]
        .join(' ')
        .toLowerCase(),
    })
  }
  for (let i = 0; i < available.length; i++) {
    const raw = available[i]
    const k = raw.toLowerCase()
    if (seen[k]) continue
    seen[k] = true
    out.push({ value: raw, label: raw, searchKey: k })
  }
  return out
}

function buildCharterSuggestions(available: string[]): SearchSuggestion[] {
  const seen: Record<string, boolean> = {}
  const out: SearchSuggestion[] = []
  for (let i = 0; i < CHARTER_ALIASES.length; i++) {
    const entry = CHARTER_ALIASES[i]
    seen[entry.canonical.toLowerCase()] = true
    const aliasPreview = entry.aliases
      .filter((a) => a !== entry.canonical)
      .slice(0, 3)
      .join('/')
    out.push({
      value: entry.canonical,
      label: aliasPreview ? `${entry.canonical} (${aliasPreview})` : entry.canonical,
      searchKey: [entry.canonical, ...entry.aliases, ...entry.matchPatterns]
        .join(' ')
        .toLowerCase(),
    })
  }
  for (let i = 0; i < available.length; i++) {
    const raw = available[i]
    const k = raw.toLowerCase()
    if (seen[k]) continue
    seen[k] = true
    out.push({ value: raw, label: raw, searchKey: k })
  }
  return out
}

Component({
  properties: {
    filter: {
      type: Object,
      value: {} as ScoreViewFilter,
    },
    filterJson: {
      type: String,
      value: '{}',
    },
    availableCategories: {
      type: Array,
      value: [] as string[],
    },
    availableVersions: {
      type: Array,
      value: [] as Array<{ value: string; label: string }>,
    },
    availableArtists: {
      type: Array,
      value: [] as string[],
    },
    availableCharters: {
      type: Array,
      value: [] as string[],
    },
    totalMatchedBeforeLimit: {
      type: Number,
      value: 0,
    },
    filteredCount: {
      type: Number,
      value: 0,
    },
    columns: {
      type: Object,
      value: {} as Record<string, boolean>,
    },
    isDark: {
      type: Boolean,
      value: false,
    },
  },

  data: {
    icons: pickIcons(['check', 'chevronDown', 'search', 'trashRed', 'x']),
    activeTab: 'common' as SubTabKey,
    clickMode: 'include' as ClickMode,
    showModeSwitch: true,
    subTabs: [] as Array<{ key: SubTabKey; label: string; count: number }>,

    // Tab 1: common
    diffPills: [] as Array<{ id: ScoreViewDifficulty; label: string; color: string; state: PillState }>,
    chartTypeMode: 'all' as 'all' | ScoreViewChartType,
    hotLevelPills: [] as Array<{ lv: string; active: boolean }>,
    otherLevelOptions: OTHER_LEVEL_OPTIONS,
    otherLevelIndex: 0,
    detailMinDraft: '',
    detailMaxDraft: '',
    scorePresetPills: [] as Array<{ id: string; label: string; active: boolean }>,
    scoreMinDraft: '',
    scoreMaxExDraft: '',
    fcPills: [] as Array<{ value: ScoreViewFcStatus; label: string; state: PillState }>,
    dxStarPills: [] as Array<{ star: number; label: string; active: boolean }>,

    // Tab 2: meta
    categoryPills: [] as Array<{ value: string; label: string; state: PillState }>,
    versionPills: [] as Array<{ value: string; label: string; state: PillState }>,
    fsPills: [] as Array<{ value: ScoreViewFsStatus; label: string; state: PillState }>,

    // Tab 3: plate
    platePresets: PLATE_PRESETS as string[],
    platePickerIndex: 0,
    plateName: '',
    plateScopeMode: 'remaining' as 'remaining' | 'done' | 'all',
    collectionPills: [] as Array<{ id: string; name: string; active: boolean }>,

    // Tab 4: creator
    artistDraft: '',
    artistOpen: false,
    artistMatches: [] as SearchSuggestion[],
    hotArtistPills: [] as Array<{ value: string; label: string; active: boolean }>,
    charterDraft: '',
    charterOpen: false,
    charterMatches: [] as SearchSuggestion[],
    charterPills: [] as Array<{ value: string; label: string; state: PillState }>,
    collabMode: 'all' as 'all' | 'solo' | 'collab',
    notesMinDraft: '',
    slideMinDraft: '',
    breakMinDraft: '',
    bpmMinDraft: '',

    // Tab 5: display
    limitAllActive: true,
    limitPresetPills: [] as Array<{ n: number; label: string; active: boolean }>,
    limitDraft: '',
    columnPills: [] as Array<{ key: string; label: string; checked: boolean; disabled: boolean }>,

    // Bottom strip
    playedMode: 'all' as 'all' | 'played' | 'unplayed',
    isNewMode: 'all' as 'all' | 'new' | 'old',
  },

  observers: {
    'filterJson, filter, availableCategories, availableVersions, columns, activeTab, clickMode': function () {
      this.syncView()
    },
  },

  lifetimes: {
    attached() {
      this.syncView()
    },
    detached() {
      Object.keys(debounceTimers).forEach(clearFieldTimer)
    },
  },

  methods: {
    getSafeFilter(): ScoreViewFilter {
      const rawJson = this.properties.filterJson as string | undefined
      if (typeof rawJson === 'string' && rawJson.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(rawJson)
          if (parsed && typeof parsed === 'object') return parsed as ScoreViewFilter
        } catch {
          // fallback to object prop
        }
      }
      const f = this.properties.filter as ScoreViewFilter | null | undefined
      return f && typeof f === 'object' ? f : {}
    },

    emitPatch(partial: Partial<ScoreViewFilter>) {
      const cur = this.getSafeFilter()
      const merged: ScoreViewFilter = {
        ...cur,
        unsupported: false,
        ...partial,
      }
      const cleaned = cleanFilterObject(merged)
      this.triggerEvent('change', { filter: cleaned })
    },

    toggleDual(
      incKey: keyof ScoreViewFilter,
      excKey: keyof ScoreViewFilter,
      item: string,
      forceExclude = false,
    ) {
      const f = this.getSafeFilter()
      const mode: ClickMode = forceExclude ? 'exclude' : (this.data.clickMode as ClickMode)
      const curInc = asStrArr(f[incKey])
      const curExc = asStrArr(f[excKey])
      if (mode === 'include') {
        const idx = curInc.indexOf(item)
        if (idx >= 0) curInc.splice(idx, 1)
        else {
          curInc.push(item)
          const eIdx = curExc.indexOf(item)
          if (eIdx >= 0) curExc.splice(eIdx, 1)
        }
      } else {
        const idx = curExc.indexOf(item)
        if (idx >= 0) curExc.splice(idx, 1)
        else {
          curExc.push(item)
          const iIdx = curInc.indexOf(item)
          if (iIdx >= 0) curInc.splice(iIdx, 1)
        }
      }
      this.emitPatch({
        [incKey]: curInc.length ? curInc : undefined,
        [excKey]: curExc.length ? curExc : undefined,
      } as Partial<ScoreViewFilter>)
    },

    syncView() {
      const f = this.getSafeFilter()
      const badges = countFilterTabBadges(f)
      const activeTab = this.data.activeTab as SubTabKey
      const subTabs: Array<{ key: SubTabKey; label: string; count: number }> = [
        { key: 'common', label: '常用条件', count: badges.common },
        { key: 'meta', label: '版本与分类', count: badges.meta },
        { key: 'plate', label: '牌子与曲群', count: badges.plate },
        { key: 'creator', label: '曲师·谱师·物量', count: badges.creator },
        { key: 'display', label: '显示列与截断', count: badges.display },
      ]

      const incDiff = asStrArr(f.difficulties)
      const excDiff = asStrArr(f.excludeDifficulties)
      const diffPills = DIFF_META.map((d) => ({
        id: d.id,
        label: `${d.cn} ${d.label}`,
        color: d.color,
        state: (incDiff.indexOf(d.id) >= 0
          ? 'included'
          : excDiff.indexOf(d.id) >= 0
            ? 'excluded'
            : 'idle') as PillState,
      }))

      const levels = asStrArr(f.levels)
      const hotLevelPills = HOT_LEVELS.map((lv) => ({
        lv,
        active: levels.indexOf(lv) >= 0,
      }))

      const scorePresetPills = SCORE_PRESETS.map((p) => ({
        id: p.id,
        label: p.label,
        active: p.matches(f),
      }))

      const incFc = asStrArr(f.fcIn)
      const excFc = asStrArr(f.fcNotIn)
      const fcPills = FC_OPTIONS.map((opt) => ({
        value: opt.value,
        label: opt.label,
        state: (incFc.indexOf(opt.value) >= 0
          ? 'included'
          : excFc.indexOf(opt.value) >= 0
            ? 'excluded'
            : 'idle') as PillState,
      }))

      const exactZero = f.dxStarsMin != null && f.dxStarsMin === f.dxStarsMax && f.dxStarsMin === 0
      const dxStarPills = DX_STAR_VALUES.map((star) => ({
        star,
        label: star === 0 ? '0星' : `★${star}`,
        active:
          (star === 0 && exactZero) ||
          (star > 0 && f.dxStarsMin === star && f.dxStarsMax == null),
      }))

      const cats = Array.isArray(this.properties.availableCategories)
        ? (this.properties.availableCategories as string[])
        : []
      const incCat = asStrArr(f.categories)
      const excCat = asStrArr(f.excludeCategories)
      const categoryPills = cats.map((cat) => ({
        value: cat,
        label: cat,
        state: (incCat.indexOf(cat) >= 0
          ? 'included'
          : excCat.indexOf(cat) >= 0
            ? 'excluded'
            : 'idle') as PillState,
      }))

      const vers = Array.isArray(this.properties.availableVersions)
        ? (this.properties.availableVersions as Array<{ value: string; label: string }>)
        : []
      const incVer = asStrArr(f.musicVersions)
      const excVer = asStrArr(f.excludeMusicVersions)
      const versionPills = vers.map((v) => ({
        value: v.value,
        label: v.label,
        state: (incVer.indexOf(v.value) >= 0
          ? 'included'
          : excVer.indexOf(v.value) >= 0
            ? 'excluded'
            : 'idle') as PillState,
      }))

      const incFs = asStrArr(f.fsIn)
      const excFs = asStrArr(f.fsNotIn)
      const fsPills = FS_OPTIONS.map((opt) => ({
        value: opt.value,
        label: opt.label,
        state: (incFs.indexOf(opt.value) >= 0
          ? 'included'
          : excFs.indexOf(opt.value) >= 0
            ? 'excluded'
            : 'idle') as PillState,
      }))

      const cols = asStrArr(f.collections)
      const collectionPills = MULTI_SONG_COLLECTIONS.map((c) => ({
        id: c.id,
        name: c.name,
        active: cols.indexOf(c.id) >= 0,
      }))

      const hotArtistPills = HOT_ARTISTS.map((a) => ({
        value: a.value,
        label: a.label,
        active: f.artistQuery === a.value,
      }))

      const incCh = asStrArr(f.charterQueries)
      const excCh = asStrArr(f.excludeCharterQueries)
      const hotChMap: Record<string, boolean> = {}
      const charterPills: Array<{ value: string; label: string; state: PillState }> = []
      HOT_CHARTERS.forEach((c) => {
        hotChMap[c.value] = true
        charterPills.push({
          value: c.value,
          label: c.label,
          state:
            incCh.indexOf(c.value) >= 0
              ? 'included'
              : excCh.indexOf(c.value) >= 0
                ? 'excluded'
                : 'idle',
        })
      })
      const extraSeen: Record<string, boolean> = {}
      ;[...incCh, ...excCh].forEach((c) => {
        if (hotChMap[c] || extraSeen[c]) return
        extraSeen[c] = true
        charterPills.push({
          value: c,
          label: c,
          state: incCh.indexOf(c) >= 0 ? 'included' : 'excluded',
        })
      })

      const limitPresetPills = TOP_LIMIT_PRESETS.map((n) => ({
        n,
        label: `Top ${n}`,
        active: f.limit === n,
      }))

      const colMap = (this.properties.columns as Record<string, boolean>) || {}
      const checkedCount = COLUMN_DEFS.filter((c) => Boolean(colMap[c.key])).length
      const columnPills = COLUMN_DEFS.map((c) => {
        const checked = Boolean(colMap[c.key])
        return {
          key: c.key,
          label: c.label,
          checked,
          disabled: checked && checkedCount <= 1,
        }
      })

      const plateName = f.plate?.name || ''
      const plateIdx = plateName ? PLATE_PRESETS.indexOf(plateName) : -1
      const plateScopeMode: 'remaining' | 'done' | 'all' =
        f.plate?.remaining === true ? 'remaining' : f.plate?.remaining === false ? 'done' : 'all'

      const playedMode: 'all' | 'played' | 'unplayed' =
        f.played === false ? 'unplayed' : f.played === true ? 'played' : 'all'
      const isNewMode: 'all' | 'new' | 'old' =
        f.isNew === true ? 'new' : f.isNew === false ? 'old' : 'all'
      const chartTypeMode: 'all' | ScoreViewChartType =
        asStrArr(f.chartTypes).length === 1 ? (asStrArr(f.chartTypes)[0] as ScoreViewChartType) : 'all'
      const collabMode: 'all' | 'solo' | 'collab' =
        f.charterCollab === true ? 'collab' : f.charterCollab === false ? 'solo' : 'all'

      this.setData({
        subTabs,
        showModeSwitch: activeTab !== 'display' && activeTab !== 'plate',
        diffPills,
        chartTypeMode,
        hotLevelPills,
        detailMinDraft: f.detailLevelMin != null ? String(f.detailLevelMin) : '',
        detailMaxDraft: f.detailLevelMax != null ? String(f.detailLevelMax) : '',
        scorePresetPills,
        scoreMinDraft: f.scoreMin != null ? String(f.scoreMin) : '',
        scoreMaxExDraft: f.scoreMaxExclusive != null ? String(f.scoreMaxExclusive) : '',
        fcPills,
        dxStarPills,
        categoryPills,
        versionPills,
        fsPills,
        plateName,
        platePickerIndex: plateIdx >= 0 ? plateIdx : 0,
        plateScopeMode,
        collectionPills,
        artistDraft: this.data.artistOpen ? this.data.artistDraft : f.artistQuery || '',
        hotArtistPills,
        charterPills,
        collabMode,
        notesMinDraft: f.totalNotesMin != null ? String(f.totalNotesMin) : '',
        slideMinDraft: f.slideCountMin != null ? String(f.slideCountMin) : '',
        breakMinDraft: f.breakCountMin != null ? String(f.breakCountMin) : '',
        bpmMinDraft: f.bpmMin != null ? String(f.bpmMin) : '',
        limitAllActive: f.limit == null,
        limitPresetPills,
        limitDraft: f.limit != null ? String(f.limit) : '',
        columnPills,
        playedMode,
        isNewMode,
      })
    },

    /* ---------- Top bar ---------- */
    onSelectTab(e: WechatMiniprogram.BaseEvent) {
      const tab = e.currentTarget.dataset.tab as SubTabKey
      if (tab && tab !== this.data.activeTab) {
        this.setData({ activeTab: tab, artistOpen: false, charterOpen: false })
      }
    },

    onSelectClickMode(e: WechatMiniprogram.BaseEvent) {
      const mode = e.currentTarget.dataset.mode as ClickMode
      if (mode === 'include' || mode === 'exclude') {
        this.setData({ clickMode: mode })
      }
    },

    /* ---------- Tab 1: common ---------- */
    onTapDiff(e: WechatMiniprogram.BaseEvent) {
      const id = e.currentTarget.dataset.id as ScoreViewDifficulty
      if (id) this.toggleDual('difficulties', 'excludeDifficulties', id)
    },

    onSelectChartType(e: WechatMiniprogram.BaseEvent) {
      const val = e.currentTarget.dataset.val as 'all' | ScoreViewChartType
      this.emitPatch({ chartTypes: val === 'all' ? undefined : [val] })
    },

    onTapHotLevel(e: WechatMiniprogram.BaseEvent) {
      const lv = e.currentTarget.dataset.lv as string
      if (!lv) return
      const cur = asStrArr(this.getSafeFilter().levels)
      const idx = cur.indexOf(lv)
      if (idx >= 0) cur.splice(idx, 1)
      else cur.push(lv)
      this.emitPatch({
        levels: cur.length ? cur : undefined,
        levelMin: undefined,
        levelMax: undefined,
      })
    },

    onPickOtherLevel(e: WechatMiniprogram.PickerChange) {
      const idx = Number(e.detail.value)
      const lv = OTHER_LEVEL_OPTIONS[idx]
      if (!lv) return
      const cur = asStrArr(this.getSafeFilter().levels)
      if (cur.indexOf(lv) < 0) cur.push(lv)
      this.setData({ otherLevelIndex: idx })
      this.emitPatch({
        levels: cur,
        levelMin: undefined,
        levelMax: undefined,
      })
    },

    onDetailMinInput(e: WechatMiniprogram.Input) {
      const v = e.detail.value
      this.setData({ detailMinDraft: v })
      scheduleField('detailMin', () =>
        this.emitPatch({ detailLevelMin: parseBound(v, { min: 1, max: 15.9 }) }),
      )
    },
    onDetailMinBlur(e: WechatMiniprogram.Input) {
      clearFieldTimer('detailMin')
      this.emitPatch({ detailLevelMin: parseBound(e.detail.value, { min: 1, max: 15.9 }) })
    },
    onDetailMaxInput(e: WechatMiniprogram.Input) {
      const v = e.detail.value
      this.setData({ detailMaxDraft: v })
      scheduleField('detailMax', () =>
        this.emitPatch({ detailLevelMax: parseBound(v, { min: 1, max: 15.9 }) }),
      )
    },
    onDetailMaxBlur(e: WechatMiniprogram.Input) {
      clearFieldTimer('detailMax')
      this.emitPatch({ detailLevelMax: parseBound(e.detail.value, { min: 1, max: 15.9 }) })
    },

    onTapScorePreset(e: WechatMiniprogram.BaseEvent) {
      const id = e.currentTarget.dataset.id as string
      const preset = SCORE_PRESETS.find((p) => p.id === id)
      if (!preset) return
      if (preset.matches(this.getSafeFilter())) {
        this.emitPatch({
          scoreMin: undefined,
          scoreMax: undefined,
          scoreMaxExclusive: undefined,
        })
      } else {
        this.emitPatch(preset.patch)
      }
    },

    onScoreMinInput(e: WechatMiniprogram.Input) {
      const v = e.detail.value
      this.setData({ scoreMinDraft: v })
      scheduleField('scoreMin', () =>
        this.emitPatch({ scoreMin: parseBound(v, { min: 0, max: 101 }) }),
      )
    },
    onScoreMinBlur(e: WechatMiniprogram.Input) {
      clearFieldTimer('scoreMin')
      this.emitPatch({ scoreMin: parseBound(e.detail.value, { min: 0, max: 101 }) })
    },
    onScoreMaxExInput(e: WechatMiniprogram.Input) {
      const v = e.detail.value
      this.setData({ scoreMaxExDraft: v })
      scheduleField('scoreMaxEx', () =>
        this.emitPatch({
          scoreMaxExclusive: parseBound(v, { min: 0, max: 101 }),
          scoreMax: undefined,
        }),
      )
    },
    onScoreMaxExBlur(e: WechatMiniprogram.Input) {
      clearFieldTimer('scoreMaxEx')
      this.emitPatch({
        scoreMaxExclusive: parseBound(e.detail.value, { min: 0, max: 101 }),
        scoreMax: undefined,
      })
    },

    onTapFc(e: WechatMiniprogram.BaseEvent) {
      const val = e.currentTarget.dataset.val as ScoreViewFcStatus
      if (val) this.toggleDual('fcIn', 'fcNotIn', val)
    },

    onTapDxStar(e: WechatMiniprogram.BaseEvent) {
      const star = Number(e.currentTarget.dataset.star)
      const f = this.getSafeFilter()
      const exactZero = f.dxStarsMin != null && f.dxStarsMin === f.dxStarsMax && f.dxStarsMin === 0
      const active =
        (star === 0 && exactZero) ||
        (star > 0 && f.dxStarsMin === star && f.dxStarsMax == null)
      if (active) {
        this.emitPatch({ dxStarsMin: undefined, dxStarsMax: undefined })
      } else if (star === 0) {
        this.emitPatch({ dxStarsMin: 0, dxStarsMax: 0 })
      } else {
        this.emitPatch({ dxStarsMin: star, dxStarsMax: undefined })
      }
    },

    /* ---------- Tab 2: meta ---------- */
    onTapCategory(e: WechatMiniprogram.BaseEvent) {
      const val = e.currentTarget.dataset.val as string
      if (val) this.toggleDual('categories', 'excludeCategories', val)
    },
    onTapVersion(e: WechatMiniprogram.BaseEvent) {
      const val = e.currentTarget.dataset.val as string
      if (val) this.toggleDual('musicVersions', 'excludeMusicVersions', val)
    },
    onTapFs(e: WechatMiniprogram.BaseEvent) {
      const val = e.currentTarget.dataset.val as ScoreViewFsStatus
      if (val) this.toggleDual('fsIn', 'fsNotIn', val)
    },

    /* ---------- Tab 3: plate ---------- */
    onPickPlate(e: WechatMiniprogram.PickerChange) {
      const idx = Number(e.detail.value)
      const name = PLATE_PRESETS[idx]
      if (!name) return
      const curRemaining = this.getSafeFilter().plate?.remaining
      const normalized = normalizeScoreViewPlate({
        name,
        remaining: curRemaining !== undefined ? curRemaining : true,
      })
      if (normalized) {
        this.emitPatch({ plate: normalized })
      }
    },
    onClearPlate() {
      this.emitPatch({ plate: undefined })
    },
    onSelectPlateScope(e: WechatMiniprogram.BaseEvent) {
      const plate = this.getSafeFilter().plate
      if (!plate) return
      const val = e.currentTarget.dataset.val as 'remaining' | 'done' | 'all'
      this.emitPatch({
        plate: {
          ...plate,
          remaining: val === 'remaining' ? true : val === 'done' ? false : undefined,
        },
      })
    },
    onTapCollection(e: WechatMiniprogram.BaseEvent) {
      const id = e.currentTarget.dataset.id as string
      if (!id) return
      const cur = asStrArr(this.getSafeFilter().collections)
      const idx = cur.indexOf(id)
      if (idx >= 0) cur.splice(idx, 1)
      else cur.push(id)
      this.emitPatch({ collections: cur.length ? cur : undefined })
    },

    /* ---------- Tab 4: creator ---------- */
    filterMatches(suggestions: SearchSuggestion[], raw: string): SearchSuggestion[] {
      const q = normalizeScoreSearch(raw)
      if (!q) return []
      const out: SearchSuggestion[] = []
      for (let i = 0; i < suggestions.length; i++) {
        if (suggestions[i].searchKey.includes(q)) {
          out.push(suggestions[i])
          if (out.length >= 8) break
        }
      }
      return out
    },

    onArtistFocus() {
      const all = buildArtistSuggestions((this.properties.availableArtists as string[]) || [])
      this.setData({
        artistOpen: true,
        artistMatches: this.filterMatches(all, this.data.artistDraft),
      })
    },
    onArtistInput(e: WechatMiniprogram.Input) {
      const val = e.detail.value
      const all = buildArtistSuggestions((this.properties.availableArtists as string[]) || [])
      this.setData({
        artistDraft: val,
        artistOpen: true,
        artistMatches: this.filterMatches(all, val),
      })
      scheduleField('artist', () =>
        this.emitPatch({ artistQuery: val.trim() || undefined }),
        220,
      )
    },
    onArtistBlur() {
      clearFieldTimer('artist')
      const val = this.data.artistDraft.trim()
      setTimeout(() => {
        this.setData({ artistOpen: false })
        this.emitPatch({ artistQuery: val || undefined })
      }, 150)
    },
    onPickArtistMatch(e: WechatMiniprogram.BaseEvent) {
      clearFieldTimer('artist')
      const val = e.currentTarget.dataset.val as string
      this.setData({ artistDraft: val, artistOpen: false })
      this.emitPatch({ artistQuery: val || undefined })
    },
    onClearArtist() {
      clearFieldTimer('artist')
      this.setData({ artistDraft: '', artistMatches: [], artistOpen: false })
      this.emitPatch({ artistQuery: undefined })
    },
    onTapHotArtist(e: WechatMiniprogram.BaseEvent) {
      const val = e.currentTarget.dataset.val as string
      const cur = this.getSafeFilter().artistQuery
      this.emitPatch({ artistQuery: cur === val ? undefined : val })
    },

    addCharterValue(raw: string) {
      const val = raw.trim()
      if (!val) return
      const f = this.getSafeFilter()
      const mode = this.data.clickMode as ClickMode
      const targetKey = mode === 'exclude' ? 'excludeCharterQueries' : 'charterQueries'
      const otherKey = mode === 'exclude' ? 'charterQueries' : 'excludeCharterQueries'
      const cur = asStrArr(f[targetKey])
      if (cur.indexOf(val) < 0 && cur.length < 5) cur.push(val)
      const other = asStrArr(f[otherKey]).filter((x) => x !== val)
      this.emitPatch({
        [targetKey]: cur.length ? cur : undefined,
        [otherKey]: other.length ? other : undefined,
      } as Partial<ScoreViewFilter>)
    },
    onCharterFocus() {
      const all = buildCharterSuggestions((this.properties.availableCharters as string[]) || [])
      this.setData({
        charterOpen: true,
        charterMatches: this.filterMatches(all, this.data.charterDraft),
      })
    },
    onCharterInput(e: WechatMiniprogram.Input) {
      const val = e.detail.value
      const all = buildCharterSuggestions((this.properties.availableCharters as string[]) || [])
      this.setData({
        charterDraft: val,
        charterOpen: true,
        charterMatches: this.filterMatches(all, val),
      })
    },
    onCharterBlur() {
      setTimeout(() => this.setData({ charterOpen: false }), 150)
    },
    onCharterConfirm(e: WechatMiniprogram.Input) {
      const val = (e.detail.value || this.data.charterDraft).trim()
      if (!val) return
      const exact = this.data.charterMatches[0]
      const picked =
        exact && exact.value.toLowerCase() === val.toLowerCase() ? exact.value : val
      this.setData({ charterDraft: '', charterMatches: [], charterOpen: false })
      this.addCharterValue(picked)
    },
    onPickCharterMatch(e: WechatMiniprogram.BaseEvent) {
      const val = e.currentTarget.dataset.val as string
      this.setData({ charterDraft: '', charterMatches: [], charterOpen: false })
      this.addCharterValue(val)
    },
    onTapCharter(e: WechatMiniprogram.BaseEvent) {
      const val = e.currentTarget.dataset.val as string
      if (val) this.toggleDual('charterQueries', 'excludeCharterQueries', val)
    },
    onSelectCollabMode(e: WechatMiniprogram.BaseEvent) {
      const val = e.currentTarget.dataset.val as 'all' | 'solo' | 'collab'
      this.emitPatch({
        charterCollab: val === 'collab' ? true : val === 'solo' ? false : undefined,
      })
    },

    onNotesMinInput(e: WechatMiniprogram.Input) {
      const v = e.detail.value
      this.setData({ notesMinDraft: v })
      scheduleField('notesMin', () =>
        this.emitPatch({ totalNotesMin: parseBound(v, { min: 0, max: 10000, integer: true }) }),
      )
    },
    onNotesMinBlur(e: WechatMiniprogram.Input) {
      clearFieldTimer('notesMin')
      this.emitPatch({ totalNotesMin: parseBound(e.detail.value, { min: 0, max: 10000, integer: true }) })
    },
    onSlideMinInput(e: WechatMiniprogram.Input) {
      const v = e.detail.value
      this.setData({ slideMinDraft: v })
      scheduleField('slideMin', () =>
        this.emitPatch({ slideCountMin: parseBound(v, { min: 0, max: 10000, integer: true }) }),
      )
    },
    onSlideMinBlur(e: WechatMiniprogram.Input) {
      clearFieldTimer('slideMin')
      this.emitPatch({ slideCountMin: parseBound(e.detail.value, { min: 0, max: 10000, integer: true }) })
    },
    onBreakMinInput(e: WechatMiniprogram.Input) {
      const v = e.detail.value
      this.setData({ breakMinDraft: v })
      scheduleField('breakMin', () =>
        this.emitPatch({ breakCountMin: parseBound(v, { min: 0, max: 10000, integer: true }) }),
      )
    },
    onBreakMinBlur(e: WechatMiniprogram.Input) {
      clearFieldTimer('breakMin')
      this.emitPatch({ breakCountMin: parseBound(e.detail.value, { min: 0, max: 10000, integer: true }) })
    },
    onBpmMinInput(e: WechatMiniprogram.Input) {
      const v = e.detail.value
      this.setData({ bpmMinDraft: v })
      scheduleField('bpmMin', () =>
        this.emitPatch({ bpmMin: parseBound(v, { min: 0, max: 1000 }) }),
      )
    },
    onBpmMinBlur(e: WechatMiniprogram.Input) {
      clearFieldTimer('bpmMin')
      this.emitPatch({ bpmMin: parseBound(e.detail.value, { min: 0, max: 1000 }) })
    },

    /* ---------- Tab 5: display ---------- */
    onTapLimitAll() {
      this.emitPatch({ limit: undefined })
    },
    onTapLimitPreset(e: WechatMiniprogram.BaseEvent) {
      const n = Number(e.currentTarget.dataset.n)
      if (!Number.isFinite(n)) return
      const cur = this.getSafeFilter().limit
      this.emitPatch({ limit: cur === n ? undefined : n })
    },
    onLimitInput(e: WechatMiniprogram.Input) {
      const v = e.detail.value
      this.setData({ limitDraft: v })
      scheduleField('limit', () =>
        this.emitPatch({ limit: parseBound(v, { min: 1, max: 500, integer: true }) }),
      )
    },
    onLimitBlur(e: WechatMiniprogram.Input) {
      clearFieldTimer('limit')
      this.emitPatch({ limit: parseBound(e.detail.value, { min: 1, max: 500, integer: true }) })
    },
    onTapColumn(e: WechatMiniprogram.BaseEvent) {
      const col = e.currentTarget.dataset.col as string
      if (!col) return
      this.triggerEvent('togglecolumn', { col })
    },

    /* ---------- Bottom strip ---------- */
    onSelectPlayedMode(e: WechatMiniprogram.BaseEvent) {
      const val = e.currentTarget.dataset.val as 'all' | 'played' | 'unplayed'
      if (val === 'unplayed') this.emitPatch({ played: false, includeUnplayed: undefined })
      else if (val === 'played') this.emitPatch({ played: true, includeUnplayed: undefined })
      else this.emitPatch({ played: undefined, includeUnplayed: undefined })
    },
    onSelectIsNewMode(e: WechatMiniprogram.BaseEvent) {
      const val = e.currentTarget.dataset.val as 'all' | 'new' | 'old'
      this.emitPatch({
        isNew: val === 'new' ? true : val === 'old' ? false : undefined,
      })
    },
    onReset() {
      this.setData({ artistDraft: '', charterDraft: '', artistOpen: false, charterOpen: false })
      this.triggerEvent('reset')
    },
    onClose() {
      this.triggerEvent('close')
    },
  },
})
