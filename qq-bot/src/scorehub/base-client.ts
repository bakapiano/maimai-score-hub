import type {
  QqBotBindingItem,
  QqBotCreateBindTicketResponse,
  QqBotIdType,
  QqBotSessionResponse,
  QqBotSessionUser,
} from '@maimai-score-hub/shared';

import { fetchWithRetry } from '../platform/http.js';
import type { LatestSyncResponse } from './types.js';

const USER_AGENT = 'MaiScoreHub-QQBot/1.0';
export const SCORE_CACHE_TTL_MS = 60_000;

export class ScoreHubApiError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.name = 'ScoreHubApiError';
    this.status = status;
    this.code = code;
  }
}

export type ScoreHubClientOptions = {
  apiBase: string;
  webBase: string;
  cdnBase: string;
  botAppId: string;
  internalSecret: string;
};

type CachedSession = {
  session: QqBotSessionResponse;
  expiresAt: number;
};

export type CachedLatestSync = {
  data: LatestSyncResponse;
  fetchedAt: number;
};

function extractError(status: number, raw: string): ScoreHubApiError {
  try {
    const parsed = JSON.parse(raw) as {
      code?: string;
      error?: string;
      message?: string | string[] | { code?: string; message?: string };
    };
    if (
      parsed.message &&
      typeof parsed.message === 'object' &&
      !Array.isArray(parsed.message)
    ) {
      return new ScoreHubApiError(
        status,
        parsed.message.message ?? `HTTP ${status}`,
        parsed.message.code ?? parsed.code ?? null,
      );
    }
    const msg = Array.isArray(parsed.message)
      ? parsed.message.join('; ')
      : (parsed.message ?? parsed.error ?? `HTTP ${status}`);
    return new ScoreHubApiError(status, msg, parsed.code ?? null);
  } catch {
    return new ScoreHubApiError(status, raw.slice(0, 200) || `HTTP ${status}`);
  }
}

export class ScoreHubBaseClient {
  readonly apiBase: string;
  readonly webBase: string;
  readonly cdnBase: string;
  readonly botAppId: string;
  private readonly internalSecret: string;

  private readonly sessionCache = new Map<string, CachedSession>();
  protected readonly latestSyncCache = new Map<string, CachedLatestSync>();

  constructor(options: ScoreHubClientOptions) {
    this.apiBase = options.apiBase.replace(/\/+$/, '');
    this.webBase = options.webBase.replace(/\/+$/, '');
    this.cdnBase = options.cdnBase.replace(/\/+$/, '');
    this.botAppId = options.botAppId;
    this.internalSecret = options.internalSecret;
  }

  protected cacheKey(
    externalId: string,
    idType: QqBotIdType = 'openid',
  ): string {
    return `${idType}:${externalId}`;
  }

  evictUser(externalId: string, idType: QqBotIdType = 'openid'): void {
    const key = this.cacheKey(externalId, idType);
    this.sessionCache.delete(key);
    this.latestSyncCache.delete(key);
  }

  invalidateScoreCache(
    externalId: string,
    idType: QqBotIdType = 'openid',
  ): void {
    this.latestSyncCache.delete(this.cacheKey(externalId, idType));
  }

  coverUrl(musicId: string, size: 'thumb' | 'full' = 'thumb'): string {
    return `${this.cdnBase}/api/v1/catalog/covers/${encodeURIComponent(musicId)}?format=png&size=${size}`;
  }

  buildBindUrl(ticket: string): string {
    return `${this.webBase}/app/qq-bind?ticket=${encodeURIComponent(ticket)}`;
  }

  protected async requestJson<T>(
    method: string,
    path: string,
    options: {
      headers?: Record<string, string>;
      body?: unknown;
      timeoutMs?: number;
    } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      'User-Agent': USER_AGENT,
      ...(options.body !== undefined && !(options.body instanceof FormData)
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...(options.headers ?? {}),
    };
    const res = await fetchWithRetry(
      `${this.apiBase}${path}`,
      {
        method,
        headers,
        body:
          options.body === undefined
            ? undefined
            : options.body instanceof FormData
              ? options.body
              : JSON.stringify(options.body),
      },
      5,
      options.timeoutMs ?? 15_000,
    );
    const text = await res.text();
    if (!res.ok) {
      throw extractError(res.status, text);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  private internalHeaders(): Record<string, string> {
    return {
      'X-QQ-Bot-Secret': this.internalSecret,
    };
  }

  async exchangeSession(
    externalId: string,
    idType: QqBotIdType = 'openid',
    force = false,
  ): Promise<QqBotSessionResponse> {
    const key = this.cacheKey(externalId, idType);
    const cached = this.sessionCache.get(key);
    const now = Date.now();
    if (!force && cached && now < cached.expiresAt - 60_000) {
      return cached.session;
    }
    const session = await this.requestJson<QqBotSessionResponse>(
      'POST',
      '/api/v1/internal/qq-bot/session',
      {
        headers: this.internalHeaders(),
        body: {
          botAppId: this.botAppId,
          idType,
          externalId,
        },
      },
    );
    this.sessionCache.set(key, {
      session,
      expiresAt: now + session.expiresInSeconds * 1000,
    });
    return session;
  }

  async tryGetSession(
    externalId: string,
    idType: QqBotIdType = 'openid',
  ): Promise<QqBotSessionResponse | null> {
    try {
      return await this.exchangeSession(externalId, idType);
    } catch (err) {
      if (err instanceof ScoreHubApiError && err.status === 404) {
        return null;
      }
      throw err;
    }
  }

  async bindByToken(
    externalId: string,
    userToken: string,
    options: { idType?: QqBotIdType; forceRebind?: boolean } = {},
  ): Promise<{ binding: QqBotBindingItem; user: QqBotSessionUser }> {
    const idType = options.idType ?? 'openid';
    const res = await this.requestJson<{
      binding: QqBotBindingItem;
      user: QqBotSessionUser;
    }>('POST', '/api/v1/internal/qq-bot/bind-by-token', {
      headers: this.internalHeaders(),
      body: {
        botAppId: this.botAppId,
        idType,
        externalId,
        userToken,
        forceRebind: options.forceRebind,
      },
    });
    this.evictUser(externalId, idType);
    return res;
  }

  async createBindTicket(
    externalId: string,
    idType: QqBotIdType = 'openid',
  ): Promise<QqBotCreateBindTicketResponse> {
    return this.requestJson<QqBotCreateBindTicketResponse>(
      'POST',
      '/api/v1/internal/qq-bot/bind-ticket',
      {
        headers: this.internalHeaders(),
        body: {
          botAppId: this.botAppId,
          idType,
          externalId,
        },
      },
    );
  }

  async unbind(
    externalId: string,
    idType: QqBotIdType = 'openid',
  ): Promise<{ ok: true; unbound: boolean }> {
    const res = await this.requestJson<{ ok: true; unbound: boolean }>(
      'POST',
      '/api/v1/internal/qq-bot/unbind',
      {
        headers: this.internalHeaders(),
        body: {
          botAppId: this.botAppId,
          idType,
          externalId,
        },
      },
    );
    this.evictUser(externalId, idType);
    return res;
  }

  protected async authedRequest<T>(
    externalId: string,
    method: string,
    path: string,
    options: { body?: unknown; timeoutMs?: number; idType?: QqBotIdType } = {},
    retried = false,
  ): Promise<T> {
    const idType = options.idType ?? 'openid';
    const session = await this.exchangeSession(externalId, idType, retried);
    try {
      return await this.requestJson<T>(method, path, {
        headers: { Authorization: `Bearer ${session.token}` },
        body: options.body,
        timeoutMs: options.timeoutMs,
      });
    } catch (err) {
      if (err instanceof ScoreHubApiError && err.status === 401 && !retried) {
        this.evictUser(externalId, idType);
        return this.authedRequest<T>(externalId, method, path, options, true);
      }
      throw err;
    }
  }
}
