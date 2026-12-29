import { fetchWithRetry } from '../platform/http.js';
import { SCORE_CACHE_TTL_MS, ScoreHubApiError, ScoreHubBaseClient } from './base-client.js';
import type {
  CabinetScoreJobResponse,
  DxnetJobResponse,
  LatestSyncResponse,
  ProberExportJobResponse,
  UserProfileResponse,
} from './types.js';

export { ScoreHubApiError } from './base-client.js';
export type { ScoreHubClientOptions } from './base-client.js';

export class ScoreHubClient extends ScoreHubBaseClient {
  // ── Public Auth Endpoints (for in-QQ registration / login / binding) ──

  async qrLogin(qrCode: string): Promise<{
    kind?: 'fast' | 'async';
    token?: string;
    attemptId?: string;
    user?: { id: string; friendCode: string };
  }> {
    return this.requestJson('POST', '/api/v1/auth/qr-login', {
      body: { qrCode },
      timeoutMs: 25_000,
    });
  }

  async pollQrLogin(attemptId: string): Promise<{
    status: string;
    token?: string | null;
    error?: string | null;
    message?: string | null;
  }> {
    return this.requestJson(
      'GET',
      `/api/v1/auth/qr-login/${encodeURIComponent(attemptId)}`,
    );
  }

  async createLoginRequest(
    friendCode: string,
    method: 'bot_sends_request' | 'user_sends_request' = 'bot_sends_request',
  ): Promise<{
    job?: { id: string; botUserFriendCode?: string | null; status?: string };
    jobId?: string;
    botFriendCode?: string | null;
  }> {
    return this.requestJson('POST', '/api/v1/auth/login-requests', {
      body: { friendCode, method },
    });
  }

  async pollLoginRequest(jobId: string): Promise<{
    status: string;
    token?: string;
    job?: {
      id: string;
      status: string;
      botUserFriendCode?: string | null;
      error?: string | null;
    };
  }> {
    return this.requestJson(
      'GET',
      `/api/v1/auth/login-requests/${encodeURIComponent(jobId)}`,
    );
  }

  async verifyLoginRequest(jobId: string): Promise<Record<string, unknown>> {
    return this.requestJson(
      'POST',
      `/api/v1/auth/login-requests/${encodeURIComponent(jobId)}/verify`,
    );
  }

  // ── User-Scoped /api/v1/me/* Endpoints ──

  async getMe(externalId: string): Promise<UserProfileResponse> {
    return this.authedRequest<UserProfileResponse>(
      externalId,
      'GET',
      '/api/v1/me',
    );
  }

  async patchMe(
    externalId: string,
    body: {
      autoUpdate?: boolean;
      divingFishImportToken?: string | null;
      lxnsImportToken?: string | null;
    },
  ): Promise<UserProfileResponse> {
    return this.authedRequest<UserProfileResponse>(
      externalId,
      'PATCH',
      '/api/v1/me',
      { body },
    );
  }

  async getLatestSync(
    externalId: string,
    force = false,
  ): Promise<LatestSyncResponse> {
    const key = this.cacheKey(externalId);
    const cached = this.latestSyncCache.get(key);
    const now = Date.now();
    if (!force && cached && now - cached.fetchedAt < SCORE_CACHE_TTL_MS) {
      return cached.data;
    }
    const data = await this.authedRequest<LatestSyncResponse>(
      externalId,
      'GET',
      '/api/v1/me/sync/latest',
    );
    this.latestSyncCache.set(key, { data, fetchedAt: now });
    return data;
  }

  async getScoreExport(
    externalId: string,
    endpointPath: string,
  ): Promise<
    | { mode: 'url'; url: string; filename: string }
    | { mode: 'buffer'; buffer: Buffer; filename: string }
  > {
    const sep = endpointPath.includes('?') ? '&' : '?';
    const session = await this.exchangeSession(externalId);
    const fullUrl = `${this.apiBase}${endpointPath}${sep}format=jpg&delivery=url`;
    const res = await fetchWithRetry(
      fullUrl,
      {
        method: 'GET',
        headers: {
          'User-Agent': 'MaiScoreHub-QQBot/1.0',
          Authorization: `Bearer ${session.token}`,
        },
      },
      5,
      30_000,
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new ScoreHubApiError(
        res.status,
        text.slice(0, 200) || `HTTP ${res.status}`,
      );
    }
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.startsWith('image/')) {
      const buffer = Buffer.from(await res.arrayBuffer());
      const ext = contentType.includes('png') ? 'png' : 'jpg';
      return { mode: 'buffer', buffer, filename: `export.${ext}` };
    }
    const raw = (await res.json()) as { url?: string; filename?: string };
    if (!raw.url) {
      throw new ScoreHubApiError(502, 'Export response missing url');
    }
    return {
      mode: 'url',
      url: raw.url,
      filename: raw.filename || 'export.jpg',
    };
  }

  async bindCabinetByQr(
    externalId: string,
    qrCode: string,
  ): Promise<{ ok: boolean; pending?: boolean; attemptId?: string }> {
    return this.authedRequest(externalId, 'PUT', '/api/v1/me/cabinet', {
      body: { qrCode },
      timeoutMs: 25_000,
    });
  }

  async pollCabinetBindAttempt(
    externalId: string,
    attemptId: string,
  ): Promise<{ status: string; ok?: boolean; error?: string }> {
    return this.authedRequest(
      externalId,
      'GET',
      `/api/v1/me/cabinet/attempts/${encodeURIComponent(attemptId)}`,
    );
  }

  async createCabinetScoreJob(
    externalId: string,
    qrCode: string,
  ): Promise<CabinetScoreJobResponse> {
    return this.authedRequest<CabinetScoreJobResponse>(
      externalId,
      'POST',
      '/api/v1/me/cabinet-score-jobs',
      { body: { qrCode } },
    );
  }

  async getActiveCabinetScoreJob(
    externalId: string,
  ): Promise<CabinetScoreJobResponse | null> {
    const res = await this.authedRequest<
      CabinetScoreJobResponse | { job?: CabinetScoreJobResponse | null } | null
    >(externalId, 'GET', '/api/v1/me/cabinet-score-jobs/active');
    if (!res) {
      return null;
    }
    if ('id' in res && typeof res.id === 'string') {
      return res;
    }
    if ('job' in res) {
      return res.job ?? null;
    }
    return null;
  }

  async getCabinetScoreJob(
    externalId: string,
    jobId: string,
  ): Promise<CabinetScoreJobResponse> {
    return this.authedRequest<CabinetScoreJobResponse>(
      externalId,
      'GET',
      `/api/v1/me/cabinet-score-jobs/${encodeURIComponent(jobId)}`,
    );
  }

  /**
   * Always submits an empty body `{}` per spec (full DXNet update, no filters).
   */
  async createDxnetJob(externalId: string): Promise<DxnetJobResponse> {
    return this.authedRequest<DxnetJobResponse>(
      externalId,
      'POST',
      '/api/v1/me/dxnet-jobs',
      { body: {} },
    );
  }

  async getActiveDxnetJob(externalId: string): Promise<DxnetJobResponse | null> {
    const res = await this.authedRequest<{ job?: DxnetJobResponse | null }>(
      externalId,
      'GET',
      '/api/v1/me/dxnet-jobs/active',
    );
    return res?.job ?? null;
  }

  async getDxnetJob(
    externalId: string,
    jobId: string,
  ): Promise<DxnetJobResponse> {
    return this.authedRequest<DxnetJobResponse>(
      externalId,
      'GET',
      `/api/v1/me/dxnet-jobs/${encodeURIComponent(jobId)}`,
    );
  }

  async verifyDxnetJob(
    externalId: string,
    jobId: string,
  ): Promise<{ job: DxnetJobResponse }> {
    return this.authedRequest<{ job: DxnetJobResponse }>(
      externalId,
      'POST',
      `/api/v1/me/dxnet-jobs/${encodeURIComponent(jobId)}/verify`,
    );
  }

  async getDxnetFriendship(
    externalId: string,
  ): Promise<Record<string, unknown>> {
    return this.authedRequest(
      externalId,
      'GET',
      '/api/v1/me/dxnet-jobs/friendship',
    );
  }

  async createProberExport(
    externalId: string,
    provider: 'diving-fish' | 'lxns',
  ): Promise<ProberExportJobResponse> {
    return this.authedRequest<ProberExportJobResponse>(
      externalId,
      'POST',
      `/api/v1/me/sync/latest/exports/${provider}`,
    );
  }

  async getProberExportJob(
    externalId: string,
    exportJobId: string,
  ): Promise<ProberExportJobResponse> {
    return this.authedRequest<ProberExportJobResponse>(
      externalId,
      'GET',
      `/api/v1/me/sync/prober-export-jobs/${encodeURIComponent(exportJobId)}`,
    );
  }
}
