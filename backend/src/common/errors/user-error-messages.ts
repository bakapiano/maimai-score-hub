import type { DxnetJobErrorCode } from '@maimai-score-hub/shared';

const HAS_CJK = /[\u3400-\u9fff]/;

export const SDGB_USER_ERROR_MESSAGES: Record<string, string> = {
  QR_EXPIRED: '二维码已过期，请重新获取二维码后重试',
  QR_UPSTREAM_BUSY:
    '华立二维码服务器访问错误（6508-2），请重新获取二维码或稍后重试',
  QR_INVALID_FORMAT: '扫描的二维码不是舞萌DX二维码，请确认后重试',
  QR_ACCOUNT_LOCKED: '当前账号存在机台登录限制或锁定，请稍后再试或到机台确认',
  QR_AUTH_FAILED: '二维码验证失败，请重新获取二维码后重试',
  QR_TOKEN_MISSING: '二维码解析失败，请重新获取二维码后重试',
  QR_AUTH_NETWORK_ERROR: '华立二维码服务连接失败，请稍后重试',
  CABINET_USER_MISMATCH: '二维码与当前账号不一致，请确认后重试',
  ACCOUNT_ALREADY_LOGGED_IN: '账号正在机台登录中，请结束游玩后再试',
  SESSION_CLEANUP_PENDING: '正在安全退出上一次登录，请稍后再试',
  SESSION_CLEANUP_UNCONFIRMED: '暂未确认已安全退出，请稍后再试或到机台确认',
  WORKER_INTERRUPTED_SESSION_CLEANED:
    '同步服务中断，已安全退出登录，请重新获取二维码后重试',
  NO_SCORE_DATA: '未读取到可用成绩，请确认账号有游玩记录后重试',
  SYNC_PERSIST_FAILED: '成绩保存失败，请稍后重试',
  BACKEND_EXECUTION_LOST: '同步服务重启中断，请稍后重新获取二维码后重试',
  QR_EXECUTION_ABANDONED: '排队等待超时，请重新获取二维码后重试',
  CIRCUIT_BREAKER_OPEN: '华立服务暂时异常，请稍后再试',
  UPSTREAM_MAINTENANCE: '华立舞萌机台服务暂时不可用或维护中，请稍后再试',
  UPSTREAM_EMPTY: '华立服务响应异常，请稍后重试',
  UPSTREAM_NETWORK_ERROR: '华立服务连接失败，请稍后重试',
  UPSTREAM_TIMEOUT: '华立服务响应超时，请稍后重试',
  PREVIEW_REJECTED: '账号信息校验失败，请重新获取二维码后重试',
  LOGIN_REJECTED: '机台登录被拒绝，请确认未在机台游玩并重新获取二维码后重试',
  SESSION_COOKIE_MISSING: '机台登录状态异常，请重新获取二维码后重试',
  LOGIN_OUTCOME_UNKNOWN: '登录结果未确认，请稍后再试',
  LOGOUT_FAILED: '暂未确认已安全退出，请稍后再试或到机台确认',
  INCOMPLETE_MUSIC_RESPONSE: '成绩拉取不完整，请重新获取二维码后重试',
  MUSIC_RESPONSE_TOO_LARGE: '成绩数据异常，请稍后重试',
  SESSION_LEASE_CORRUPT: '登录状态异常，请稍后重新获取二维码后重试',
  WORKER_SHUTDOWN: '同步服务正在维护，请稍后重新获取二维码后重试',
  GET_MUSIC_SCORE_TIMEOUT: '成绩同步超时，请重新获取二维码后重试',
  ADD_RIVAL_TIMEOUT: '自动加好友超时，请稍后重试',
  NO_RESPONDERS: '同步服务暂时繁忙，请稍后重试',
  NATS_RPC_ERROR: '同步服务暂时繁忙，请稍后重试',
  NATS_BUDGET_EXCEEDED: '同步服务暂时繁忙，请稍后重试',
  EXECUTION_TOKEN_LOST: '同步服务暂时繁忙，请稍后重试',
  INVALID_REQUEST: '同步请求异常，请重试',
  SDGB_RPC_ERROR: '同步服务暂时繁忙，请稍后重试',
};

export const DXNET_JOB_USER_ERROR_MESSAGES: Record<DxnetJobErrorCode, string> =
  {
    cabinet_friend_limit_reached:
      '你的舞萌好友可能已满 100 人，请删除 1 位好友后重试',
    cabinet_friendship_unconfirmed: '未能确认好友关系，请重试或改用二维码更新',
    cabinet_friendship_failed: '自动加好友失败，请稍后重试或改用二维码更新',
    cabinet_bot_unavailable: '同步服务当前繁忙，请稍后重试或改用二维码更新',
    job_deadline_exceeded: '同步等待超时，请重新发起更新',
    upstream_maintenance:
      '华立舞萌 DX NET 维护中（通常每日 04:00-07:00），请维护结束后再试',
  };

const SDGB_KNOWN_CODE_LIST = Object.keys(SDGB_USER_ERROR_MESSAGES);

function inferSdgbCodeFromMessage(rawMessage: string): string | null {
  if (/INVALID_QR_FORMAT/i.test(rawMessage)) {
    return 'QR_INVALID_FORMAT';
  }
  if (/QR_AUTH_FAILED:[3-9]\b/i.test(rawMessage)) {
    return 'QR_ACCOUNT_LOCKED';
  }
  for (const code of SDGB_KNOWN_CODE_LIST) {
    if (rawMessage.includes(code)) {
      return code;
    }
  }
  if (/UserLoginApi\s+returnCode=/i.test(rawMessage)) {
    return 'LOGIN_REJECTED';
  }
  if (/empty response/i.test(rawMessage)) {
    return 'UPSTREAM_EMPTY';
  }
  if (/context deadline exceeded|timed?\s*out/i.test(rawMessage)) {
    return 'UPSTREAM_TIMEOUT';
  }
  if (/draining|retry on healthy replica/i.test(rawMessage)) {
    return 'WORKER_SHUTDOWN';
  }
  if (
    /connection reset|EOF|ECONNREFUSED|ENOTFOUND|network error/i.test(
      rawMessage,
    )
  ) {
    return 'UPSTREAM_NETWORK_ERROR';
  }
  return null;
}

const QR_UPSTREAM_ERROR_CODES = new Set([
  'QR_UPSTREAM_BUSY',
  'QR_AUTH_NETWORK_ERROR',
  'UPSTREAM_TIMEOUT',
  'UPSTREAM_EMPTY',
  'UPSTREAM_NETWORK_ERROR',
  'CIRCUIT_BREAKER_OPEN',
]);

export function classifyQrScanErrorCode(
  rawMessage: string,
  fallback = 'scan_failed',
): string {
  const inferred = inferSdgbCodeFromMessage(rawMessage);
  if (inferred === 'QR_EXPIRED') {
    return 'qr_expired';
  }
  if (inferred === 'QR_INVALID_FORMAT') {
    return 'qr_invalid';
  }
  if (inferred === 'QR_ACCOUNT_LOCKED' || inferred === 'QR_AUTH_FAILED') {
    return 'qr_auth_failed';
  }
  if (inferred && QR_UPSTREAM_ERROR_CODES.has(inferred)) {
    return 'qr_upstream_error';
  }
  return fallback;
}

export function formatSdgbUserError(
  code?: string | null,
  rawMessage?: string | null,
  fallback = '二维码同步失败，请稍后重试',
): string {
  const normalizedCode = code?.trim();
  if (normalizedCode && SDGB_USER_ERROR_MESSAGES[normalizedCode]) {
    return SDGB_USER_ERROR_MESSAGES[normalizedCode];
  }

  const trimmed = rawMessage?.trim() ?? '';
  if (trimmed) {
    const inferred = inferSdgbCodeFromMessage(trimmed);
    if (inferred && SDGB_USER_ERROR_MESSAGES[inferred]) {
      return SDGB_USER_ERROR_MESSAGES[inferred];
    }
    if (HAS_CJK.test(trimmed)) {
      return trimmed;
    }
  }

  return fallback;
}

export function formatDxnetJobUserError(
  errorCode?: string | null,
  rawMessage?: string | null,
  fallback = '成绩同步失败，请稍后重试',
): string | null {
  const normalizedCode = errorCode?.trim() as DxnetJobErrorCode | undefined;
  const trimmed = rawMessage?.trim() ?? '';

  if (normalizedCode && normalizedCode in DXNET_JOB_USER_ERROR_MESSAGES) {
    // Preserve friendly Chinese error messages for specific cases (e.g. friend request timeouts)
    // unless they contain internal jargon like "v2 Bot".
    if (
      trimmed &&
      HAS_CJK.test(trimmed) &&
      !/v2\s*Bot|cabinetUserId|friendCode/i.test(trimmed) &&
      normalizedCode !== 'cabinet_friendship_unconfirmed'
    ) {
      return trimmed;
    }
    return DXNET_JOB_USER_ERROR_MESSAGES[normalizedCode];
  }

  if (!trimmed) {
    return null;
  }

  if (/Cabinet friendship could not be confirmed/i.test(trimmed)) {
    return DXNET_JOB_USER_ERROR_MESSAGES.cabinet_friendship_unconfirmed;
  }
  if (/Cabinet friendship preparation failed/i.test(trimmed)) {
    return DXNET_JOB_USER_ERROR_MESSAGES.cabinet_friendship_failed;
  }
  if (
    /Bot friend (snapshot is unavailable|capacity is exhausted)|No eligible cabinet Bot|当前没有具备好友容量的 v2 Bot/i.test(
      trimmed,
    )
  ) {
    return DXNET_JOB_USER_ERROR_MESSAGES.cabinet_bot_unavailable;
  }
  if (
    /DXNet job deadline exceeded|job aborted by hard timeout/i.test(trimmed)
  ) {
    return DXNET_JOB_USER_ERROR_MESSAGES.job_deadline_exceeded;
  }
  if (
    /No Friend VS page covers chart|Planner left chart uncovered|Targeted Friend VS pages missed/i.test(
      trimmed,
    )
  ) {
    return '成绩获取中断，请重新发起更新';
  }
  if (HAS_CJK.test(trimmed)) {
    return trimmed;
  }

  const sdgbCode = inferSdgbCodeFromMessage(trimmed);
  if (sdgbCode) {
    return SDGB_USER_ERROR_MESSAGES[sdgbCode];
  }

  return fallback;
}
