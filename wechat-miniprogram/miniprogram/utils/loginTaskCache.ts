import type { UserProfile } from './types'

export const LOGIN_TASK_CACHE_TTL_MS = 5 * 60_000

const FRIEND_LOGIN_CACHE_KEY = 'pendingFriendCodeLogin'
const QR_LOGIN_CACHE_KEY = 'pendingQrLogin'

type CacheEnvelope<T> = {
  version: 1
  cachedAt: number
  expiresAt: number
  value: T
}

export type PendingFriendLogin = {
  jobId: string
  botFriendCode: string
  createdAt: string
  friendCode: string
  method: 'bot_sends_request' | 'user_sends_request'
  stage: string
  status: string
  friendRequestSentAt?: string
  profile?: UserProfile['profile'] | null
  expiresAt: number
}

export type PendingQrLogin = {
  attemptId: string
  expiresAt: number
}

export function calculateLoginTaskExpiry(
  createdAt: string | null | undefined,
  now = Date.now(),
): number {
  const createdAtMs = createdAt ? Date.parse(createdAt) : Number.NaN
  const createdDeadline = Number.isFinite(createdAtMs)
    ? createdAtMs + LOGIN_TASK_CACHE_TTL_MS
    : Number.POSITIVE_INFINITY
  return Math.min(now + LOGIN_TASK_CACHE_TTL_MS, createdDeadline)
}

function isFreshEnvelope<T>(envelope: CacheEnvelope<T>, now: number): boolean {
  return (
    envelope.version === 1 &&
    Number.isFinite(envelope.cachedAt) &&
    Number.isFinite(envelope.expiresAt) &&
    envelope.cachedAt <= now &&
    envelope.expiresAt > now &&
    envelope.expiresAt > envelope.cachedAt &&
    envelope.expiresAt - envelope.cachedAt <= LOGIN_TASK_CACHE_TTL_MS
  )
}

function readEnvelope<T>(key: string, now = Date.now()): CacheEnvelope<T> | null {
  try {
    const raw = wx.getStorageSync(key)
    if (!raw) return null
    const envelope = (typeof raw === 'string' ? JSON.parse(raw) : raw) as CacheEnvelope<T>
    if (!isFreshEnvelope(envelope, now)) {
      wx.removeStorageSync(key)
      return null
    }
    return envelope
  } catch {
    try {
      wx.removeStorageSync(key)
    } catch {
      // Storage cleanup is best effort
    }
    return null
  }
}

function writeEnvelope<T>(key: string, value: T, expiresAt: number, now = Date.now()): void {
  const boundedExpiresAt = Math.min(expiresAt, now + LOGIN_TASK_CACHE_TTL_MS)
  try {
    wx.setStorageSync(
      key,
      JSON.stringify({
        version: 1,
        cachedAt: now,
        expiresAt: boundedExpiresAt,
        value,
      } satisfies CacheEnvelope<T>),
    )
  } catch {
    // Storage writes are best effort
  }
}

export function clearPendingFriendLogin(): void {
  try {
    wx.removeStorageSync(FRIEND_LOGIN_CACHE_KEY)
  } catch {
    // ignore
  }
}

export function readPendingFriendLogin(now = Date.now()): PendingFriendLogin | null {
  const envelope = readEnvelope<Partial<PendingFriendLogin>>(FRIEND_LOGIN_CACHE_KEY, now)
  if (!envelope || typeof envelope.value?.jobId !== 'string' || !envelope.value.jobId) {
    if (envelope) clearPendingFriendLogin()
    return null
  }
  const v = envelope.value
  return {
    jobId: String(v.jobId),
    botFriendCode: typeof v.botFriendCode === 'string' ? v.botFriendCode : '',
    createdAt: typeof v.createdAt === 'string' ? v.createdAt : '',
    friendCode: typeof v.friendCode === 'string' ? v.friendCode : '',
    method: v.method === 'user_sends_request' ? 'user_sends_request' : 'bot_sends_request',
    stage: typeof v.stage === 'string' ? v.stage : '',
    status: typeof v.status === 'string' ? v.status : 'queued',
    friendRequestSentAt:
      typeof v.friendRequestSentAt === 'string' ? v.friendRequestSentAt : '',
    profile: v.profile ?? null,
    expiresAt: envelope.expiresAt,
  }
}

export function persistPendingFriendLogin(
  input: Omit<PendingFriendLogin, 'expiresAt'>,
  now = Date.now(),
): PendingFriendLogin {
  const expiresAt = calculateLoginTaskExpiry(input.createdAt, now)
  writeEnvelope(FRIEND_LOGIN_CACHE_KEY, input, expiresAt, now)
  return { ...input, expiresAt }
}

export function updatePendingFriendLogin(
  jobId: string,
  patch: Partial<
    Pick<
      PendingFriendLogin,
      'botFriendCode' | 'stage' | 'status' | 'friendRequestSentAt' | 'profile'
    >
  >,
  now = Date.now(),
): void {
  const current = readPendingFriendLogin(now)
  if (!current || current.jobId !== jobId) return
  const next: Omit<PendingFriendLogin, 'expiresAt'> = {
    jobId: current.jobId,
    botFriendCode: patch.botFriendCode !== undefined ? patch.botFriendCode : current.botFriendCode,
    createdAt: current.createdAt,
    friendCode: current.friendCode,
    method: current.method,
    stage: patch.stage !== undefined ? patch.stage : current.stage,
    status: patch.status !== undefined ? patch.status : current.status,
    friendRequestSentAt:
      patch.friendRequestSentAt !== undefined
        ? patch.friendRequestSentAt
        : current.friendRequestSentAt,
    profile: patch.profile !== undefined ? patch.profile : current.profile,
  }
  writeEnvelope(FRIEND_LOGIN_CACHE_KEY, next, current.expiresAt, now)
}

export function clearPendingQrLogin(): void {
  try {
    wx.removeStorageSync(QR_LOGIN_CACHE_KEY)
  } catch {
    // ignore
  }
}

export function readPendingQrLogin(now = Date.now()): PendingQrLogin | null {
  const envelope = readEnvelope<{ attemptId?: unknown }>(QR_LOGIN_CACHE_KEY, now)
  if (!envelope || typeof envelope.value?.attemptId !== 'string' || !envelope.value.attemptId) {
    if (envelope) clearPendingQrLogin()
    return null
  }
  return {
    attemptId: envelope.value.attemptId,
    expiresAt: envelope.expiresAt,
  }
}

export function persistPendingQrLogin(attemptId: string, now = Date.now()): PendingQrLogin {
  const expiresAt = now + LOGIN_TASK_CACHE_TTL_MS
  writeEnvelope(QR_LOGIN_CACHE_KEY, { attemptId }, expiresAt, now)
  return { attemptId, expiresAt }
}

export function clearAllPendingLogins(): void {
  clearPendingFriendLogin()
  clearPendingQrLogin()
}
