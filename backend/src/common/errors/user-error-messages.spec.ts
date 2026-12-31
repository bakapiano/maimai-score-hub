import {
  DXNET_JOB_USER_ERROR_MESSAGES,
  SDGB_USER_ERROR_MESSAGES,
  classifyQrScanErrorCode,
  formatDxnetJobUserError,
  formatSdgbUserError,
} from './user-error-messages';

describe('user-error-messages', () => {
  const INTERNAL_JARGON =
    /\b(Worker|v2 Bot|NATS|RPC|SDGB|DXNet|cabinetUserId|friendCode|UserLoginApi|lease|CIRCUIT_BREAKER_OPEN|NO_RESPONDERS)\b/i;

  it('keeps all SDGB user messages concise Chinese without internal jargon or old QR phrasing', () => {
    for (const [code, msg] of Object.entries(SDGB_USER_ERROR_MESSAGES)) {
      expect(msg).not.toMatch(INTERNAL_JARGON);
      expect(msg).not.toContain('刷新二维码');
      expect(msg).not.toContain('刷新后');
      expect(formatSdgbUserError(code, 'raw english error')).toBe(msg);
    }
  });

  it('infers known SDGB codes embedded in raw upstream error strings', () => {
    expect(formatSdgbUserError(null, 'QR_UPSTREAM_BUSY:errorID=54')).toBe(
      '华立二维码服务器访问错误（6508-2），请重新获取二维码或稍后重试',
    );
    expect(formatSdgbUserError(null, 'QR_AUTH_FAILED:INVALID_QR_FORMAT')).toBe(
      '扫描的二维码不是舞萌DX二维码，请确认后重试',
    );
    expect(formatSdgbUserError(null, 'QR_AUTH_FAILED:5')).toBe(
      '当前账号存在机台登录限制或锁定，请稍后再试或到机台确认',
    );
    expect(formatSdgbUserError(null, 'QR_AUTH_FAILED:INVALID_USER_ID')).toBe(
      '二维码验证失败，请重新获取二维码后重试',
    );
    expect(formatSdgbUserError(null, 'UserLoginApi returnCode=102')).toBe(
      '机台登录被拒绝，请确认未在机台游玩并重新获取二维码后重试',
    );
    expect(formatSdgbUserError(null, '[GetUserMusicApi] empty response')).toBe(
      '华立服务响应异常，请稍后重试',
    );
    expect(formatSdgbUserError(null, 'CIRCUIT_BREAKER_OPEN')).toBe(
      '华立服务暂时异常，请稍后再试',
    );
    expect(formatSdgbUserError(null, 'some unknown english stack error')).toBe(
      '二维码同步失败，请稍后重试',
    );
  });

  it('classifies QR scan errors into expired, user, upstream, and fallback buckets', () => {
    expect(classifyQrScanErrorCode('QR_EXPIRED:errorID=1')).toBe('qr_expired');
    expect(classifyQrScanErrorCode('QR_UPSTREAM_BUSY:errorID=54')).toBe(
      'qr_upstream_error',
    );
    expect(classifyQrScanErrorCode('QR_AUTH_NETWORK_ERROR: HTTP 502')).toBe(
      'qr_upstream_error',
    );
    expect(classifyQrScanErrorCode('UPSTREAM_TIMEOUT')).toBe(
      'qr_upstream_error',
    );
    expect(classifyQrScanErrorCode('QR_AUTH_FAILED:INVALID_QR_FORMAT')).toBe(
      'qr_invalid',
    );
    expect(classifyQrScanErrorCode('QR_AUTH_FAILED:5')).toBe('qr_auth_failed');
    expect(classifyQrScanErrorCode('NATS_RPC_ERROR')).toBe('scan_failed');
    expect(classifyQrScanErrorCode('NATS_RPC_ERROR', 'bind_error')).toBe(
      'bind_error',
    );
  });

  it('maps every DXNet errorCode and raw worker failure cleanly', () => {
    for (const [code, msg] of Object.entries(DXNET_JOB_USER_ERROR_MESSAGES)) {
      expect(msg).not.toMatch(INTERNAL_JARGON);
      expect(formatDxnetJobUserError(code, 'raw english message')).toBe(msg);
    }
    expect(
      formatDxnetJobUserError(
        null,
        'Cabinet friendship could not be confirmed on DXNet',
      ),
    ).toBe('未能确认好友关系，请重试或改用二维码更新');
    expect(formatDxnetJobUserError(null, 'job aborted by hard timeout')).toBe(
      '同步等待超时，请重新发起更新',
    );
    expect(formatDxnetJobUserError(null, '当前没有具备好友容量的 v2 Bot')).toBe(
      '同步服务当前繁忙，请稍后重试或改用二维码更新',
    );
    expect(formatDxnetJobUserError(null, '等待好友接受请求超时')).toBe(
      '等待好友接受请求超时',
    );
  });
});
