import fs from 'node:fs';
import path from 'node:path';

import { fetchWithRetry, sanitizeFixture } from './http.js';
import type { KeyboardPayload, MessageContext } from './types.js';

export { fetchWithRetry, sanitizeFixture } from './http.js';

export type QqClientOptions = {
  appId: string;
  appSecret: string;
  apiBase: string;
  authUrl: string;
  recordFixtures?: boolean;
  fixturesDir?: string;
  timeoutMs?: number;
};

export type QqApiError = Error & {
  status?: number;
  code?: number;
  errCode?: number;
  raw?: string;
};

export type StreamSession = {
  update: (markdown: string) => Promise<void>;
  finish: (markdown: string) => Promise<void>;
};

const MAX_FILE_DATA_BYTES = 5 * 1024 * 1024;

export class QqClient {
  private readonly appId: string;
  private readonly appSecret: string;
  private readonly apiBase: string;
  private readonly authUrl: string;
  private readonly recordFixtures: boolean;
  private readonly fixturesDir: string;
  private readonly timeoutMs: number;

  private tokenCache: { token: string; expiresAt: number } = {
    token: '',
    expiresAt: 0,
  };
  private readonly msgSeqMap = new Map<string, number>();

  constructor(options: QqClientOptions) {
    this.appId = options.appId;
    this.appSecret = options.appSecret;
    this.apiBase = options.apiBase.replace(/\/+$/, '');
    this.authUrl = options.authUrl;
    this.recordFixtures = Boolean(options.recordFixtures);
    this.fixturesDir = options.fixturesDir ?? './test/fixtures/recorded';
    this.timeoutMs = options.timeoutMs ?? 12_000;
  }

  record(name: string, payload: unknown): void {
    if (!this.recordFixtures) {
      return;
    }
    try {
      fs.mkdirSync(this.fixturesDir, { recursive: true });
      const fileName = `${Date.now()}-${name.replace(/[^a-z0-9_-]/gi, '_')}.json`;
      fs.writeFileSync(
        path.join(this.fixturesDir, fileName),
        JSON.stringify(sanitizeFixture(payload), null, 2),
        'utf8',
      );
    } catch {
      // Never break runtime for fixture recording
    }
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.tokenCache.token &&
      now < this.tokenCache.expiresAt - 60_000
    ) {
      return this.tokenCache.token;
    }
    const res = await fetchWithRetry(
      this.authUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          appId: this.appId,
          clientSecret: this.appSecret,
        }),
      },
      5,
      this.timeoutMs,
    );
    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number | string;
    };
    this.record('getAppAccessToken', { status: res.status, data });
    if (!res.ok || !data.access_token) {
      throw new Error(
        `getAppAccessToken failed (${res.status}): ${JSON.stringify(data)}`,
      );
    }
    const expiresInSec = Number(data.expires_in ?? 7200);
    this.tokenCache = {
      token: data.access_token,
      expiresAt: now + expiresInSec * 1000,
    };
    return this.tokenCache.token;
  }

  async request<T = Record<string, unknown>>(
    method: string,
    apiPath: string,
    body?: unknown,
    retryOn401 = true,
  ): Promise<T> {
    const token = await this.getAccessToken();
    const res = await fetchWithRetry(
      `${this.apiBase}${apiPath}`,
      {
        method,
        headers: {
          Authorization: `QQBot ${token}`,
          'Content-Type': 'application/json',
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      },
      5,
      this.timeoutMs,
    );
    const text = await res.text();
    let json: Record<string, unknown> = {};
    if (text) {
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        json = { raw: text };
      }
    }

    if (res.status === 401 && retryOn401) {
      await this.getAccessToken(true);
      return this.request<T>(method, apiPath, body, false);
    }

    if (!res.ok) {
      const err: QqApiError = new Error(
        `QQ API ${method} ${apiPath} failed (${res.status}): ${text.slice(0, 300)}`,
      );
      err.status = res.status;
      err.code = typeof json.code === 'number' ? json.code : undefined;
      err.errCode =
        typeof json.err_code === 'number' ? json.err_code : undefined;
      err.raw = text;
      throw err;
    }

    this.record(`${method}_${apiPath.slice(0, 32)}`, { body, resp: json });
    return json as T;
  }

  nextMsgSeq(msgId: string): number {
    if (!msgId) {
      return 1;
    }
    const seq = (this.msgSeqMap.get(msgId) ?? 0) + 1;
    this.msgSeqMap.set(msgId, seq);
    if (this.msgSeqMap.size > 4000) {
      const firstKey = this.msgSeqMap.keys().next().value;
      if (firstKey !== undefined) {
        this.msgSeqMap.delete(firstKey);
      }
    }
    return seq;
  }

  private targetPrefix(
    ctx: Pick<MessageContext, 'scene' | 'groupOpenId' | 'userOpenId'>,
  ): string {
    return ctx.scene === 'group'
      ? `/v2/groups/${ctx.groupOpenId}`
      : `/v2/users/${ctx.userOpenId}`;
  }

  async replyText(
    ctx: MessageContext,
    content: string,
  ): Promise<Record<string, unknown>> {
    return this.request('POST', `${this.targetPrefix(ctx)}/messages`, {
      content,
      msg_type: 0,
      msg_id: ctx.msgId || undefined,
      msg_seq: this.nextMsgSeq(ctx.msgId),
    });
  }

  async replyMarkdown(
    ctx: MessageContext,
    markdownContent: string,
    keyboard?: KeyboardPayload,
  ): Promise<Record<string, unknown>> {
    const body: Record<string, unknown> = {
      msg_type: 2,
      markdown: { content: markdownContent },
      msg_id: ctx.msgId || undefined,
      msg_seq: this.nextMsgSeq(ctx.msgId),
    };
    if (keyboard) {
      body.keyboard = keyboard;
    }
    return this.request('POST', `${this.targetPrefix(ctx)}/messages`, body);
  }

  async replyImageByUrl(
    ctx: MessageContext,
    imageUrl: string,
    caption = '',
  ): Promise<Record<string, unknown>> {
    const upload = await this.request<{ file_info?: string }>(
      'POST',
      `${this.targetPrefix(ctx)}/files`,
      {
        file_type: 1,
        url: imageUrl,
        srv_send_msg: false,
      },
    );
    if (!upload.file_info) {
      throw new Error('QQ /files URL upload missing file_info');
    }
    return this.request('POST', `${this.targetPrefix(ctx)}/messages`, {
      content: caption,
      msg_type: 7,
      media: { file_info: upload.file_info },
      msg_id: ctx.msgId || undefined,
      msg_seq: this.nextMsgSeq(ctx.msgId),
    });
  }

  async replyImageByBuffer(
    ctx: MessageContext,
    buffer: Buffer,
    fileName = 'image.jpg',
    caption = '',
  ): Promise<Record<string, unknown>> {
    if (buffer.length > MAX_FILE_DATA_BYTES) {
      throw new Error(
        `Image size ${(buffer.length / 1024 / 1024).toFixed(2)}MB exceeds QQ 5MB file_data limit`,
      );
    }
    const upload = await this.request<{ file_info?: string }>(
      'POST',
      `${this.targetPrefix(ctx)}/files`,
      {
        file_type: 1,
        file_name: fileName,
        file_data: buffer.toString('base64'),
        srv_send_msg: false,
      },
    );
    if (!upload.file_info) {
      throw new Error('QQ /files base64 upload missing file_info');
    }
    return this.request('POST', `${this.targetPrefix(ctx)}/messages`, {
      content: caption,
      msg_type: 7,
      media: { file_info: upload.file_info },
      msg_id: ctx.msgId || undefined,
      msg_seq: this.nextMsgSeq(ctx.msgId),
    });
  }

  /**
   * Prefer CDN URL upload (zero bot-server bandwidth). If QQ returns 850027 or
   * any upload error, download locally and fall back to base64 file_data.
   */
  async replyImageWithFallback(
    ctx: MessageContext,
    imageUrl: string,
    fileName = 'image.jpg',
    caption = '',
  ): Promise<{ mode: 'url' | 'base64' }> {
    try {
      await this.replyImageByUrl(ctx, imageUrl, caption);
      return { mode: 'url' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[QQ] URL image upload failed, falling back to base64: ${msg}`,
      );
      const imgRes = await fetchWithRetry(imageUrl, {}, 2, this.timeoutMs);
      if (!imgRes.ok) {
        throw new Error(
          `Fallback image fetch failed (${imgRes.status}): ${imageUrl}`,
        );
      }
      const buffer = Buffer.from(await imgRes.arrayBuffer());
      await this.replyImageByBuffer(ctx, buffer, fileName, caption);
      return { mode: 'base64' };
    }
  }

  /**
   * Create a C2C native streaming markdown session following verified QQ v2 rules:
   * - Same msg_seq across all chunks (counts as 1 passive reply)
   * - First chunk (index=0) omits stream_msg_id; saves response.id for later chunks
   * - Uses content_raw + content_type="markdown" + input_mode="replace"
   * - input_state=1 while streaming, input_state=10 on final chunk
   */
  createStreamSession(ctx: MessageContext): StreamSession {
    if (ctx.scene !== 'c2c') {
      throw new Error('stream_messages is only supported in C2C private chat');
    }
    const msgSeq = this.nextMsgSeq(ctx.msgId);
    let streamMsgId = '';
    let index = 0;
    let lastContent = '';
    let finished = false;

    const sendChunk = async (
      markdown: string,
      inputState: 1 | 10,
    ): Promise<void> => {
      if (finished) {
        return;
      }
      if (inputState === 1 && markdown === lastContent) {
        return;
      }
      const body: Record<string, unknown> = {
        input_mode: 'replace',
        input_state: inputState,
        index,
        content_type: 'markdown',
        content_raw: markdown,
        msg_id: ctx.msgId,
        msg_seq: msgSeq,
      };
      if (streamMsgId) {
        body.stream_msg_id = streamMsgId;
      }
      const resp = await this.request<{ id?: string }>(
        'POST',
        `/v2/users/${ctx.userOpenId}/stream_messages`,
        body,
      );
      if (!streamMsgId && resp?.id) {
        streamMsgId = resp.id;
      }
      index += 1;
      lastContent = markdown;
      if (inputState === 10) {
        finished = true;
      }
    };

    return {
      update: (markdown: string) => sendChunk(markdown, 1),
      finish: (markdown: string) => sendChunk(markdown, 10),
    };
  }

  async ackInteraction(interactionId: string, code = 0): Promise<void> {
    if (!interactionId) {
      return;
    }
    await this.request('PUT', `/interactions/${interactionId}`, { code });
  }

  async getGatewayUrl(): Promise<string> {
    const resp = await this.request<{ url?: string }>('GET', '/gateway');
    if (!resp.url) {
      throw new Error(`QQ /gateway missing url: ${JSON.stringify(resp)}`);
    }
    return resp.url;
  }
}
