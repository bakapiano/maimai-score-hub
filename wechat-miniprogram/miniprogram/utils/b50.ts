import { getCoverUrl } from './config'
import {
  EnrichedScoreItem,
  LatestSyncData,
  MusicRow,
  SyncScore,
  UserProfile,
} from './types'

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

const FC_MAP: Record<string, string> = {
  fc: 'FC',
  'fc+': 'FC+',
  fcp: 'FC+',
  ap: 'AP',
  'ap+': 'AP+',
  app: 'AP+',
}

const FC_ASSET: Record<string, string> = {
  fc: '/assets/mai/UI_MSS_MBase_Icon_FC.png',
  'fc+': '/assets/mai/UI_MSS_MBase_Icon_FCp.png',
  fcp: '/assets/mai/UI_MSS_MBase_Icon_FCp.png',
  ap: '/assets/mai/UI_MSS_MBase_Icon_AP.png',
  'ap+': '/assets/mai/UI_MSS_MBase_Icon_APp.png',
  app: '/assets/mai/UI_MSS_MBase_Icon_APp.png',
}

const FS_MAP: Record<string, string> = {
  sync: 'SYNC',
  fs: 'FS',
  'fs+': 'FS+',
  fsp: 'FS+',
  fdx: 'FDX',
  'fdx+': 'FDX+',
  fdxp: 'FDX+',
  fsd: 'FDX',
  'fsd+': 'FDX+',
  fsdp: 'FDX+',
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

const RANK_ASSET: Record<string, string> = {
  'SSS+': '/assets/mai/UI_TTR_Rank_SSSp.png',
  SSS: '/assets/mai/UI_TTR_Rank_SSS.png',
  'SS+': '/assets/mai/UI_TTR_Rank_SSp.png',
  SS: '/assets/mai/UI_TTR_Rank_SS.png',
  'S+': '/assets/mai/UI_TTR_Rank_Sp.png',
  S: '/assets/mai/UI_TTR_Rank_S.png',
  AAA: '/assets/mai/UI_TTR_Rank_AAA.png',
  AA: '/assets/mai/UI_TTR_Rank_AA.png',
  A: '/assets/mai/UI_TTR_Rank_A.png',
  BBB: '/assets/mai/UI_TTR_Rank_BBB.png',
  BB: '/assets/mai/UI_TTR_Rank_BB.png',
  B: '/assets/mai/UI_TTR_Rank_B.png',
  C: '/assets/mai/UI_TTR_Rank_C.png',
  D: '/assets/mai/UI_TTR_Rank_D.png',
}

export function parseScoreNumber(score?: string | null): number {
  if (!score) return 0
  const cleaned = String(score).replace('%', '').trim()
  const num = Number(cleaned)
  return Number.isFinite(num) ? num : 0
}

export function computeRankBadge(scoreNum: number): { text: string; cls: string; asset: string } {
  let text = 'D'
  let cls = 'rank-other'
  if (scoreNum >= 100.5) {
    text = 'SSS+'
    cls = 'rank-sssp'
  } else if (scoreNum >= 100.0) {
    text = 'SSS'
    cls = 'rank-sss'
  } else if (scoreNum >= 99.5) {
    text = 'SS+'
    cls = 'rank-ss'
  } else if (scoreNum >= 99.0) {
    text = 'SS'
    cls = 'rank-ss'
  } else if (scoreNum >= 98.0) {
    text = 'S+'
    cls = 'rank-s'
  } else if (scoreNum >= 97.0) {
    text = 'S'
    cls = 'rank-s'
  } else if (scoreNum >= 94.0) {
    text = 'AAA'
    cls = 'rank-a'
  } else if (scoreNum >= 90.0) {
    text = 'AA'
    cls = 'rank-a'
  } else if (scoreNum >= 80.0) {
    text = 'A'
    cls = 'rank-a'
  } else if (scoreNum >= 75.0) {
    text = 'BBB'
  } else if (scoreNum >= 70.0) {
    text = 'BB'
  } else if (scoreNum >= 60.0) {
    text = 'B'
  } else if (scoreNum >= 50.0) {
    text = 'C'
  }
  return { text, cls, asset: RANK_ASSET[text] || '' }
}

function computeDxScoreDisplay(
  dxScore?: string | null,
  dxMax?: number | null,
): { text: string; starAsset: string } {
  if (!dxScore) return { text: '', starAsset: '' }
  const raw = String(dxScore).trim()
  let got: number
  let max: number
  if (raw.includes('/')) {
    const parts = raw.split('/')
    got = Number(parts[0].trim())
    max = Number(parts[1].trim())
  } else {
    got = Number(raw)
    max = typeof dxMax === 'number' && Number.isFinite(dxMax) ? dxMax : 0
  }
  const text = Number.isFinite(got) && max > 0 ? `${got} / ${max}` : raw
  if (!Number.isFinite(got) || max <= 0) return { text, starAsset: '' }
  const pct = (got / max) * 100
  let star = 0
  if (pct > 97) star = 5
  else if (pct > 95) star = 4
  else if (pct > 93) star = 3
  else if (pct > 90) star = 2
  else if (pct > 85) star = 1
  return {
    text,
    starAsset: star > 0 ? `/assets/mai/UI_GAM_Gauge_DXScoreIcon_0${star}.png` : '',
  }
}

export function formatRelativeTime(iso?: string | null): string {
  if (!iso) return '暂无同步记录'
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return '刚刚更新'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  const d = new Date(ts)
  const mm = String(d.getMonth() + 1).padStart(2, '0')
  const dd = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mi = String(d.getMinutes()).padStart(2, '0')
  return `${mm}-${dd} ${hh}:${mi}`
}

export function enrichScores(
  scores: SyncScore[],
  musicMap: Record<string, MusicRow>,
): EnrichedScoreItem[] {
  const result: EnrichedScoreItem[] = []
  for (let i = 0; i < scores.length; i++) {
    const s = scores[i]
    if (!s || s.type === 'utage') continue
    const music = musicMap[String(s.musicId)]
    const chart = music?.charts?.[s.chartIndex]
    const diff = DIFF_META[s.chartIndex] || {
      label: `L${s.chartIndex}`,
      name: 'Master',
      cls: 'diff-master',
    }
    const scoreNum = parseScoreNumber(s.score)
    const rank = computeRankBadge(scoreNum)
    const detailLevel =
      typeof chart?.detailLevel === 'number' && Number.isFinite(chart.detailLevel)
        ? chart.detailLevel
        : 0
    const isDx = (music?.type || s.type || '').toLowerCase() === 'dx'
    const fcKey = (s.fc || '').toLowerCase()
    const fsKey = (s.fs || '').toLowerCase()
    const dxDisplay = computeDxScoreDisplay(s.dxScore, chart?.dxMax)

    result.push({
      key: `${s.musicId}_${s.chartIndex}`,
      rankIndex: 0,
      musicId: String(s.musicId),
      title: music?.title || `曲目 #${s.musicId}`,
      artist: music?.artist || '未知曲师',
      category: music?.category || '其他',
      version: music?.version || '舞萌DX',
      bpm: music?.bpm != null ? String(music.bpm) : '-',
      charter: chart?.charter || '-',
      chartIndex: s.chartIndex,
      diffLabel: diff.label,
      diffName: diff.name,
      diffClass: diff.cls,
      levelColor: LEVEL_COLORS[s.chartIndex] || '#888888',
      idColor: ID_COLORS[s.chartIndex] || '#868e96',
      typeLabel: isDx ? 'DX' : 'SD',
      typeAsset: isDx ? '/assets/mai/DX.png' : '/assets/mai/SD.png',
      isDx,
      isNew: s.isNew === true || (s.isNew == null && music?.isNew === true),
      level: chart?.level || '-',
      detailLevel,
      detailLevelText: detailLevel > 0 ? detailLevel.toFixed(1) : chart?.level || '?',
      scoreNum,
      scoreText: scoreNum > 0 ? `${scoreNum.toFixed(4)}%` : s.score || '0.0000%',
      rankText: rank.text,
      rankClass: rank.cls,
      rankAsset: rank.asset,
      rating: typeof s.rating === 'number' && Number.isFinite(s.rating) ? Math.round(s.rating) : 0,
      fc: fcKey,
      fcLabel: FC_MAP[fcKey] || '',
      fcAsset: FC_ASSET[fcKey] || '',
      fs: fsKey,
      fsLabel: FS_MAP[fsKey] || '',
      fsAsset: FS_ASSET[fsKey] || '',
      dxScore: dxDisplay.text,
      dxStarAsset: dxDisplay.starAsset,
      coverUrl: getCoverUrl(s.musicId),
      notes: Array.isArray(chart?.notes) ? (chart.notes as number[]) : null,
      playCount: typeof s.playCount === 'number' && s.playCount > 0 ? Math.floor(s.playCount) : null,
      rowTintBg: `${LEVEL_COLORS[s.chartIndex] || '#888888'}30`,
      played: scoreNum > 0,
    })
  }
  return result
}

export interface B50Summary {
  newTop: EnrichedScoreItem[]
  oldTop: EnrichedScoreItem[]
  newSum: number
  oldSum: number
  totalSum: number
  newMax: number | null
  newMin: number | null
  oldMax: number | null
  oldMin: number | null
}

export function buildB50Summary(items: EnrichedScoreItem[]): B50Summary {
  const valid = items.filter((item) => item.rating > 0)
  const newTop = valid
    .filter((item) => item.isNew)
    .sort((a, b) => b.rating - a.rating || b.scoreNum - a.scoreNum)
    .slice(0, 15)
    .map((item, idx) => ({ ...item, rankIndex: idx + 1 }))

  const oldTop = valid
    .filter((item) => !item.isNew)
    .sort((a, b) => b.rating - a.rating || b.scoreNum - a.scoreNum)
    .slice(0, 35)
    .map((item, idx) => ({ ...item, rankIndex: idx + 1 }))

  const newSum = newTop.reduce((acc, item) => acc + item.rating, 0)
  const oldSum = oldTop.reduce((acc, item) => acc + item.rating, 0)
  const newFloor = newTop.length >= 15 ? newTop[14].rating : 0
  const oldFloor = oldTop.length >= 35 ? oldTop[34].rating : 0
  for (let i = 0; i < items.length; i++) {
    items[i].ratingFloor = items[i].isNew ? newFloor : oldFloor
  }
  for (let i = 0; i < newTop.length; i++) newTop[i].ratingFloor = newFloor
  for (let i = 0; i < oldTop.length; i++) oldTop[i].ratingFloor = oldFloor
  return {
    newTop,
    oldTop,
    newSum,
    oldSum,
    totalSum: newSum + oldSum,
    newMax: newTop.length > 0 ? newTop[0].rating : null,
    newMin: newTop.length > 0 ? newTop[newTop.length - 1].rating : null,
    oldMax: oldTop.length > 0 ? oldTop[0].rating : null,
    oldMin: oldTop.length > 0 ? oldTop[oldTop.length - 1].rating : null,
  }
}

export function createDemoBundle(): {
  profile: UserProfile
  sync: LatestSyncData
  musicMap: Record<string, MusicRow>
} {
  const nowIso = new Date(Date.now() - 8 * 60 * 1000).toISOString()
  const profile: UserProfile = {
    id: 'demo-user',
    friendCode: '102488886666999',
    username: 'demo_player',
    hasPassword: true,
    hasCabinetUserId: true,
    hasDivingFishImportToken: true,
    hasLxnsImportToken: true,
    autoUpdate: true,
    profile: {
      username: 'ＭａｉＳｃｏｒｅ',
      playerName: 'ＭａｉＳｃｏｒｅ',
      rating: 15642,
      title: 'PRiSM PLUS 旅人',
      titleColor: 'rainbow',
      awakeningCount: 42,
    },
  }

  const demoRows: Array<{
    id: string
    title: string
    artist: string
    type: string
    version: string
    bpm: number
    chartIndex: number
    level: string
    ds: number
    score: string
    rating: number
    fc: string | null
    fs: string | null
    dxScore: string
    isNew: boolean
  }> = [
    {
      id: '11820',
      title: 'Xaleid◆scopiX',
      artist: 'xi',
      type: 'dx',
      version: '舞萌DX 2025',
      bpm: 205,
      chartIndex: 3,
      level: '14+',
      ds: 14.9,
      score: '100.6421%',
      rating: 335,
      fc: 'fcp',
      fs: 'fs',
      dxScore: '2842 / 3024',
      isNew: true,
    },
    {
      id: '11821',
      title: 'Ref:rain (for 7th Heaven)',
      artist: '削除',
      type: 'dx',
      version: '舞萌DX 2025',
      bpm: 188,
      chartIndex: 3,
      level: '14+',
      ds: 14.7,
      score: '100.7810%',
      rating: 330,
      fc: 'ap',
      fs: 'fdx',
      dxScore: '2715 / 2820',
      isNew: true,
    },
    {
      id: '11818',
      title: "World's end BLACKBOX",
      artist: 't+pazolite',
      type: 'dx',
      version: '舞萌DX 2025',
      bpm: 218,
      chartIndex: 3,
      level: '14+',
      ds: 14.8,
      score: '100.5210%',
      rating: 333,
      fc: 'fc',
      fs: null,
      dxScore: '2590 / 2880',
      isNew: true,
    },
    {
      id: '11814',
      title: 'FLΛME/FRΦST',
      artist: 'Laur',
      type: 'dx',
      version: '舞萌DX 2025',
      bpm: 196,
      chartIndex: 3,
      level: '14',
      ds: 14.4,
      score: '100.8235%',
      rating: 324,
      fc: 'app',
      fs: 'fsp',
      dxScore: '2492 / 2580',
      isNew: true,
    },
    {
      id: '11809',
      title: 'Åntinomiε',
      artist: 'Camellia',
      type: 'dx',
      version: '舞萌DX 2025',
      bpm: 202,
      chartIndex: 2,
      level: '13+',
      ds: 13.7,
      score: '100.5612%',
      rating: 308,
      fc: 'fc',
      fs: null,
      dxScore: '2310 / 2520',
      isNew: true,
    },
    {
      id: '11882',
      title: '殿ッ！？ご乱心！？',
      artist: '立秋 feat. ちょこ',
      type: 'dx',
      version: '舞萌DX 2026',
      bpm: 210,
      chartIndex: 3,
      level: '14',
      ds: 14.2,
      score: '100.7104%',
      rating: 319,
      fc: 'fcp',
      fs: null,
      dxScore: '2218 / 2400',
      isNew: true,
    },
    {
      id: '11740',
      title: '果ての空、僕らが見た光。',
      artist: 'Feryquitous',
      type: 'dx',
      version: '舞萌DX 2025',
      bpm: 184,
      chartIndex: 3,
      level: '14+',
      ds: 14.6,
      score: '100.6924%',
      rating: 328,
      fc: 'fcp',
      fs: 'fs',
      dxScore: '2641 / 2820',
      isNew: false,
    },
    {
      id: '11745',
      title: '氷滅の135小節',
      artist: 'uma vs. モリモリあつし',
      type: 'dx',
      version: '舞萌DX 2025',
      bpm: 200,
      chartIndex: 3,
      level: '14+',
      ds: 14.8,
      score: '100.5480%',
      rating: 333,
      fc: 'fc',
      fs: null,
      dxScore: '2751 / 3060',
      isNew: false,
    },
    {
      id: '11663',
      title: '系ぎて',
      artist: 'rintaro soma',
      type: 'dx',
      version: '舞萌DX 2024',
      bpm: 192,
      chartIndex: 4,
      level: '14+',
      ds: 14.9,
      score: '100.5098%',
      rating: 335,
      fc: null,
      fs: null,
      dxScore: '2912 / 3315',
      isNew: false,
    },
    {
      id: '834',
      title: 'PANDORA PARADOXXX',
      artist: '削除',
      type: 'sd',
      version: 'finale',
      bpm: 150,
      chartIndex: 3,
      level: '14+',
      ds: 14.7,
      score: '100.5912%',
      rating: 330,
      fc: 'fc',
      fs: null,
      dxScore: '2490 / 2748',
      isNew: false,
    },
    {
      id: '11749',
      title: '有明/Ariake',
      artist: 'Silentroom',
      type: 'dx',
      version: '舞萌DX 2025',
      bpm: 172,
      chartIndex: 3,
      level: '14',
      ds: 14.3,
      score: '100.8402%',
      rating: 321,
      fc: 'ap',
      fs: 'fdx',
      dxScore: '2455 / 2550',
      isNew: false,
    },
    {
      id: '11026',
      title: 'Schwarzschild',
      artist: 'Tsukasa',
      type: 'dx',
      version: '舞萌DX',
      bpm: 185,
      chartIndex: 3,
      level: '14',
      ds: 14.2,
      score: '100.8920%',
      rating: 319,
      fc: 'app',
      fs: 'fdx',
      dxScore: '2189 / 2232',
      isNew: false,
    },
  ]

  const musicMap: Record<string, MusicRow> = {}
  const scores: SyncScore[] = []
  for (const row of demoRows) {
    const charts = [0, 1, 2, 3, 4].map((idx) =>
      idx === row.chartIndex
        ? { level: row.level, detailLevel: row.ds }
        : { level: '-', detailLevel: null },
    )
    musicMap[row.id] = {
      id: row.id,
      title: row.title,
      artist: row.artist,
      type: row.type,
      version: row.version,
      bpm: row.bpm,
      isNew: row.isNew,
      charts,
    }
    scores.push({
      musicId: row.id,
      chartIndex: row.chartIndex,
      type: row.type,
      score: row.score,
      rating: row.rating,
      fc: row.fc,
      fs: row.fs,
      dxScore: row.dxScore,
      isNew: row.isNew,
    })
  }

  const sync: LatestSyncData = {
    id: 'demo-sync-001',
    createdAt: nowIso,
    updatedAt: nowIso,
    scoreUpdatedAt: nowIso,
    scoreVersion: 42,
    scores,
    autoExportResult: {
      divingFish: { status: 'success' },
      lxns: { status: 'success' },
    },
    proberExportState: {
      providers: {
        divingFish: {
          enabled: true,
          lastSuccessVersion: 42,
          status: 'idle',
          error: null,
          updatedAt: nowIso,
        },
        lxns: {
          enabled: true,
          lastSuccessVersion: 42,
          status: 'idle',
          error: null,
          updatedAt: nowIso,
        },
      },
    },
  }

  return { profile, sync, musicMap }
}

function demoHash(seed: string): number {
  let h = 2166136261
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function calcRatingSimple(ds: number, scoreNum: number): number {
  let coeff = 13.6
  if (scoreNum >= 100.5) coeff = 22.4
  else if (scoreNum >= 100) coeff = 21.6
  else if (scoreNum >= 99.5) coeff = 21.1
  else if (scoreNum >= 99) coeff = 20.8
  else if (scoreNum >= 98) coeff = 20.3
  else if (scoreNum >= 97) coeff = 20.0
  else if (scoreNum >= 94) coeff = 16.8
  else if (scoreNum >= 90) coeff = 15.2
  return Math.floor((coeff * ds * Math.min(100.5, scoreNum)) / 100)
}

/**
 * Deterministically builds ~240 realistic demo scores from the live public catalog
 * so B50, Levels, Versions/Plates, History & AllScores look authentic in Demo Mode.
 */
export function buildDemoSyncFromCatalog(
  musicMap: Record<string, MusicRow>,
): LatestSyncData {
  const nowIso = new Date(Date.now() - 8 * 60 * 1000).toISOString()
  const base = createDemoBundle()
  const keys = Object.keys(musicMap)
  if (keys.length < 30) {
    return base.sync
  }

  const targetScores: SyncScore[] = []
  const seen = new Set<string>()
  const pickCharts: Array<{
    musicId: string
    chartIndex: number
    type: string
    ds: number
    isNew: boolean
    notesTotal: number
    dxMax: number
  }> = []

  for (const id of keys) {
    const m = musicMap[id]
    if (!m || m.type === 'utage' || !Array.isArray(m.charts)) continue
    for (let ci = 0; ci < m.charts.length; ci++) {
      const c = m.charts[ci]
      if (!c) continue
      const ds = typeof c.detailLevel === 'number' && Number.isFinite(c.detailLevel) ? c.detailLevel : 0
      if (ds < 12.0 && m.version !== '舞萌DX 2026' && m.version !== '舞萌DX 2025') continue
      if (ci < 2 && m.version !== '舞萌DX 2026') continue
      const h = demoHash(`${id}:${ci}`)
      // Keep ~25% of eligible charts for dense authentic coverage across 13~15 & recent versions
      const keep =
        m.version === '舞萌DX 2026'
          ? (ci === 3 ? h % 10 < 8 : h % 10 < 4)
          : m.version === '舞萌DX 2025'
            ? (ci >= 3 ? h % 10 < 6 : h % 10 < 2)
            : ds >= 14.0
              ? h % 10 < 4
              : ds >= 13.0
                ? h % 10 < 2
                : h % 20 === 0
      if (!keep) continue
      let notesTotal = 0
      if (Array.isArray(c.notes)) {
        for (const n of c.notes) notesTotal += Number(n) || 0
      }
      const dxMax = typeof c.dxMax === 'number' && c.dxMax > 0 ? c.dxMax : notesTotal * 3
      pickCharts.push({
        musicId: id,
        chartIndex: ci,
        type: m.type || 'dx',
        ds: ds || 13.0,
        isNew: m.isNew === true || m.version === '舞萌DX 2026',
        notesTotal,
        dxMax,
      })
    }
  }

  for (const ch of pickCharts) {
    const k = `${ch.musicId}:${ch.chartIndex}`
    if (seen.has(k)) continue
    seen.add(k)
    const h = demoHash(k)
    const r = (h % 1000) / 1000
    let scoreNum = 99.1 + r * 1.85
    if (ch.ds >= 14.7) scoreNum = 98.4 + r * 2.25
    else if (ch.ds >= 14.2) scoreNum = 99.0 + r * 1.85
    else if (ch.ds <= 13.2) scoreNum = 99.8 + r * 1.15
    scoreNum = Math.min(100.98, Math.max(92.5, scoreNum))

    const fc =
      scoreNum >= 100.82 && h % 3 === 0
        ? 'app'
        : scoreNum >= 100.68 && h % 2 === 0
          ? 'ap'
          : scoreNum >= 100.3 && h % 5 !== 0
            ? 'fcp'
            : scoreNum >= 99.7 && h % 3 !== 0
              ? 'fc'
              : null
    const fs =
      fc && h % 7 === 0
        ? 'fdxp'
        : fc && h % 4 === 0
          ? 'fdx'
          : h % 3 === 0
            ? 'fsp'
            : h % 2 === 0
              ? 'fs'
              : null
    const dxPct = 0.87 + ((h >> 4) % 120) / 1000
    const dxGot = ch.dxMax > 0 ? Math.min(ch.dxMax, Math.round(ch.dxMax * dxPct)) : 0
    targetScores.push({
      musicId: ch.musicId,
      chartIndex: ch.chartIndex,
      type: ch.type,
      score: `${scoreNum.toFixed(4)}%`,
      rating: calcRatingSimple(ch.ds, scoreNum),
      fc,
      fs,
      dxScore: ch.dxMax > 0 ? `${dxGot}` : null,
      isNew: ch.isNew,
      playCount: 1 + ((h >> 8) % 28),
    })
  }

  return {
    ...base.sync,
    id: 'demo-sync-catalog',
    createdAt: nowIso,
    updatedAt: nowIso,
    scores: targetScores.length > 20 ? targetScores : base.sync.scores,
  }
}
