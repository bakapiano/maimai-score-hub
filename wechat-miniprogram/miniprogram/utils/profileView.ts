import { normalizeMaimaiImgUrl } from './config'
import { UserProfile } from './types'

export interface ProfileCardView {
  playerName: string
  avatarUrl: string
  courseRankUrl: string
  classRankUrl: string
  profileTitle: string
  titleBg: string
  titleColor: string
  profileRating: number
  ratingGradient: string
  awakeningCount: number | null
}

export function getRatingGradient(rating: number): string {
  if (rating >= 15000) return 'linear-gradient(135deg, #228be6 0%, #be4bdb 50%, #f06595 100%)'
  if (rating >= 14500) return 'linear-gradient(135deg, #15aabf 0%, #228be6 100%)'
  if (rating >= 14000) return 'linear-gradient(135deg, #f59f00 0%, #e67700 100%)'
  if (rating >= 13000) return 'linear-gradient(135deg, #495057 0%, #868e96 100%)'
  if (rating >= 12000) return 'linear-gradient(135deg, #d9480f 0%, #a61e4d 100%)'
  if (rating >= 10000) return 'linear-gradient(135deg, #9c36b5 0%, #6741d9 100%)'
  return 'linear-gradient(135deg, #228be6 0%, #1971c2 100%)'
}

export function getTitleColors(color?: string | null): { bg: string; fg: string } {
  const norm = (color || '').trim().toLowerCase()
  if (norm === 'gold') return { bg: 'rgba(255, 171, 9, 0.13)', fg: '#ffab09' }
  if (norm === 'platina') return { bg: 'rgba(217, 208, 47, 0.13)', fg: '#d9d02f' }
  if (norm === 'silver') return { bg: 'rgba(9, 184, 255, 0.13)', fg: '#09b8ff' }
  if (norm === 'bronze' || norm === 'copper') return { bg: 'rgba(240, 100, 24, 0.13)', fg: '#f06418' }
  if (norm === 'normal') return { bg: 'rgba(101, 106, 126, 0.13)', fg: '#656a7e' }
  if (norm.startsWith('#') && norm.length === 7) {
    const num = parseInt(norm.slice(1), 16)
    const r = (num >> 16) & 255
    const g = (num >> 8) & 255
    const b = num & 255
    return { bg: `rgba(${r}, ${g}, ${b}, 0.13)`, fg: color as string }
  }
  return { bg: 'rgba(137, 49, 178, 0.13)', fg: '#8931b2' }
}

export function buildProfileCardView(
  rawProfile?: UserProfile['profile'] | null,
  fallbackName = '玩家',
  ratingOverride?: number,
): ProfileCardView {
  const playerName =
    (typeof rawProfile?.username === 'string' && rawProfile.username) ||
    (typeof rawProfile?.playerName === 'string' && rawProfile.playerName) ||
    fallbackName
  const rating =
    typeof ratingOverride === 'number' && ratingOverride > 0
      ? ratingOverride
      : Number(rawProfile?.rating || 0)
  const titleColors = getTitleColors(rawProfile?.titleColor as string | null)
  return {
    playerName,
    avatarUrl: normalizeMaimaiImgUrl(rawProfile?.avatarUrl as string | null),
    courseRankUrl: normalizeMaimaiImgUrl(rawProfile?.courseRankUrl as string | null),
    classRankUrl: normalizeMaimaiImgUrl(rawProfile?.classRankUrl as string | null),
    profileTitle: (rawProfile?.title as string) || '',
    titleBg: titleColors.bg,
    titleColor: titleColors.fg,
    profileRating: rating,
    ratingGradient: getRatingGradient(rating),
    awakeningCount:
      typeof rawProfile?.awakeningCount === 'number' ? rawProfile.awakeningCount : null,
  }
}
