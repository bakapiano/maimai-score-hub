import { getCoverUrl } from './config'
import {
  EnrichedScoreItem,
  MusicRow,
  SyncScore,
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

