import crypto from 'node:crypto';
import http from 'node:http';

import type { BotTransport, InboundEventHandler } from './types.js';
import {
  parseInteractionEvent,
  parseMessageEvent,
} from './ws-transport.js';

const ED25519_PKCS8_PREFIX = Buffer.from(
  '302e020100300506032b657004220420',
  'hex',
);

export function deriveEd25519KeyPair(botSecret: string): {
  privateKey: crypto.KeyObject;
  publicKey: crypto.KeyObject;
} {
  let seed = Buffer.from(botSecret, 'utf8');
  while (seed.length < 32) {
    seed = Buffer.concat([seed, seed]);
  }
  const seed32 = seed.subarray(0, 32);
  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed32]),
    format: 'der',
    type: 'pkcs8',
  });
  const publicKey = crypto.createPublicKey(privateKey);
  return { privateKey, publicKey };
}

export function signWebhookChallenge(
  botSecret: string,
  eventTs: string,
  plainToken: string,
): string {
  const { privateKey } = deriveEd25519KeyPair(botSecret);
  const msg = Buffer.from(`${eventTs}${plainToken}`, 'utf8');
  return crypto.sign(null, msg, privateKey).toString('hex');
}

export function signWebhookBody(
  botSecret: string,
  timestamp: string,
  rawBody: Buffer,
): string {
  const { privateKey } = deriveEd25519KeyPair(botSecret);
  const msg = Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBody]);
  return crypto.sign(null, msg, privateKey).toString('hex');
}

export function verifyWebhookSignature(
  botSecret: string,
  timestamp: string,
  rawBody: Buffer,
  signatureHex: string,
): boolean {
  if (!timestamp || !signatureHex) {return false;}
  try {
    const { publicKey } = deriveEd25519KeyPair(botSecret);
    const msg = Buffer.concat([Buffer.from(timestamp, 'utf8'), rawBody]);
    const sig = Buffer.from(signatureHex, 'hex');
    return crypto.verify(null, msg, publicKey, sig);
  } catch {
    return false;
  }
}

export class EventDedupCache {
  private readonly map = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxSize: number;

  constructor(ttlMs = 5 * 60_000, maxSize = 5000) {
    this.ttlMs = ttlMs;
    this.maxSize = maxSize;
  }

  /** Returns true if eventId is newly seen; false if duplicate within TTL. */
  claim(eventId: string, now = Date.now()): boolean {
    if (!eventId) {return true;}
    const prev = this.map.get(eventId);
    if (prev !== undefined && now - prev < this.ttlMs) {
      return false;
    }
    this.map.set(eventId, now);
    if (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) {
        this.map.delete(oldest);
      }
    }
    return true;
  }
}

export type WebhookTransportOptions = {
  botSecret: string;
  port: number;
  webhookPath: string;
  host?: string;
  onRecord?: (name: string, payload: unknown) => void;
};

export class WebhookTransport implements BotTransport {
  private readonly options: WebhookTransportOptions;
  private readonly handler: InboundEventHandler;
  private readonly dedup = new EventDedupCache();
  private server: http.Server | null = null;

  constructor(options: WebhookTransportOptions, handler: InboundEventHandler) {
    this.options = options;
    this.handler = handler;
  }

  getPort(): number {
    const addr = this.server?.address();
    if (addr && typeof addr === 'object') {
      return addr.port;
    }
    return this.options.port;
  }

  async start(): Promise<void> {
    if (this.server) {return;}
    const server = http.createServer((req, res) => {
      this.handleHttpRequest(req, res);
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port, this.options.host ?? '0.0.0.0', () => {
        server.off('error', reject);
        console.log(
          `[WEBHOOK] listening on http://${this.options.host ?? '0.0.0.0'}:${this.getPort()}${this.options.webhookPath}`,
        );
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (!this.server) {return;}
    const s = this.server;
    this.server = null;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  private handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): void {
    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    if (req.method === 'GET' && reqUrl.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, mode: 'webhook' }));
      return;
    }

    if (req.method !== 'POST' || reqUrl.pathname !== this.options.webhookPath) {
      res.writeHead(404);
      res.end('Not Found');
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      let payload: {
        op?: number;
        t?: string;
        id?: string;
        d?: Record<string, unknown>;
      };
      try {
        payload = JSON.parse(rawBody.toString('utf8'));
      } catch {
        res.writeHead(400);
        res.end('Invalid JSON');
        return;
      }

      // Op 13: Webhook URL verification challenge
      if (payload.op === 13) {
        const plainToken = String(payload.d?.plain_token ?? '');
        const eventTs = String(payload.d?.event_ts ?? '');
        const signature = signWebhookChallenge(
          this.options.botSecret,
          eventTs,
          plainToken,
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ plain_token: plainToken, signature }));
        return;
      }

      const sigHeader = String(req.headers['x-signature-ed25519'] ?? '');
      const tsHeader = String(req.headers['x-signature-timestamp'] ?? '');
      if (
        !verifyWebhookSignature(
          this.options.botSecret,
          tsHeader,
          rawBody,
          sigHeader,
        )
      ) {
        res.writeHead(401);
        res.end('Invalid signature');
        return;
      }

      // Respond immediately with Op 12 ACK (<5ms), then process asynchronously.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ op: 12, d: 0 }));

      if (payload.op === 0 && payload.t && payload.d) {
        const dedupKey = payload.id || String(payload.d.id ?? '');
        if (!this.dedup.claim(dedupKey)) {
          return;
        }
        this.options.onRecord?.(`webhook_${payload.t}`, payload);
        const eventType = payload.t;
        const data = payload.d;
        const eventId = payload.id;
        setImmediate(() => {
          const msg = parseMessageEvent(eventType, data, eventId);
          if (msg) {
            void Promise.resolve(this.handler.onMessage(msg)).catch((err) => {
              console.error('[WEBHOOK] onMessage error:', err);
            });
            return;
          }
          if (eventType === 'INTERACTION_CREATE') {
            const interaction = parseInteractionEvent(data);
            if (interaction) {
              void Promise.resolve(this.handler.onInteraction(interaction)).catch(
                (err) => {
                  console.error('[WEBHOOK] onInteraction error:', err);
                },
              );
            }
            return;
          }
          this.handler.onSystemEvent?.(eventType, data);
        });
      }
    });
  }
}
