import type {
  BotTransport,
  InboundEventHandler,
  InteractionContext,
  MessageAttachment,
  MessageContext,
} from './types.js';
import type { QqClient } from './qq-client.js';

export const INTENTS_GROUP_AND_C2C = 1 << 25;
export const INTENTS_INTERACTION = 1 << 26;

export function parseMessageEvent(
  eventType: string,
  data: Record<string, unknown>,
  eventId?: string,
): MessageContext | null {
  const author = (data.author as Record<string, unknown> | undefined) ?? {};
  const attachments = Array.isArray(data.attachments)
    ? (data.attachments as MessageAttachment[])
    : [];

  if (eventType === 'GROUP_AT_MESSAGE_CREATE') {
    return {
      scene: 'group',
      groupOpenId: String(data.group_openid ?? ''),
      userOpenId: String(author.member_openid ?? ''),
      msgId: String(data.id ?? ''),
      content: String(data.content ?? ''),
      attachments,
      eventId,
    };
  }

  if (eventType === 'C2C_MESSAGE_CREATE') {
    return {
      scene: 'c2c',
      groupOpenId: '',
      userOpenId: String(author.user_openid ?? ''),
      msgId: String(data.id ?? ''),
      content: String(data.content ?? ''),
      attachments,
      eventId,
    };
  }

  return null;
}

export function parseInteractionEvent(
  data: Record<string, unknown>,
): InteractionContext | null {
  const id = String(data.id ?? '');
  if (!id) {return null;}
  const inner = (data.data as Record<string, unknown> | undefined) ?? {};
  const resolved = (inner.resolved as Record<string, unknown> | undefined) ?? {};
  const groupOpenId = String(data.group_openid ?? '');
  const scene =
    data.chat_type === 1 || groupOpenId ? 'group' : 'c2c';
  const userOpenId = String(
    data.group_member_openid ?? data.user_openid ?? '',
  );
  const msgId = String(resolved.message_id ?? data.message_id ?? '');
  const buttonId = String(resolved.button_id ?? '');
  const buttonData = String(resolved.button_data ?? '');

  return {
    interactionId: id,
    scene,
    groupOpenId,
    userOpenId,
    msgId,
    buttonId,
    buttonData,
    rawType: typeof data.type === 'number' ? data.type : undefined,
  };
}

export class WsTransport implements BotTransport {
  private readonly qq: QqClient;
  private readonly handler: InboundEventHandler;
  private ws: WebSocket | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private lastSeq: number | null = null;
  private sessionId: string | null = null;
  private activeIntents = INTENTS_GROUP_AND_C2C | INTENTS_INTERACTION;
  private stopped = false;

  constructor(qq: QqClient, handler: InboundEventHandler) {
    this.qq = qq;
    this.handler = handler;
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close(1000, 'shutdown');
      this.ws = null;
    }
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped || this.reconnectTimer) {return;}
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    console.warn(`[WS] ${reason}, reconnecting in 3s...`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch((err: unknown) => {
        console.error(
          '[WS] reconnect failed:',
          err instanceof Error ? err.message : String(err),
        );
        this.scheduleReconnect('reconnect error');
      });
    }, 3000);
  }

  private async connect(): Promise<void> {
    if (this.stopped) {return;}
    const token = await this.qq.getAccessToken();
    const gwUrl = await this.qq.getGatewayUrl();
    console.log(`[WS] connecting to ${gwUrl}`);

    const ws = new WebSocket(gwUrl);
    this.ws = ws;

    ws.addEventListener('open', () => {
      console.log('[WS] socket opened, awaiting Hello (Op 10)');
    });

    ws.addEventListener('message', (evt) => {
      let payload: {
        op?: number;
        s?: number | null;
        t?: string;
        id?: string;
        d?: Record<string, unknown>;
      };
      try {
        payload = JSON.parse(String(evt.data));
      } catch {
        return;
      }

      if (typeof payload.s === 'number') {
        this.lastSeq = payload.s;
      }

      if (payload.op === 10) {
        const intervalMs = Number(payload.d?.heartbeat_interval ?? 30_000);
        if (this.heartbeatTimer) {clearInterval(this.heartbeatTimer);}
        this.heartbeatTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ op: 1, d: this.lastSeq }));
          }
        }, intervalMs);

        if (this.sessionId && this.lastSeq !== null) {
          ws.send(
            JSON.stringify({
              op: 6,
              d: {
                token: `QQBot ${token}`,
                session_id: this.sessionId,
                seq: this.lastSeq,
              },
            }),
          );
        } else {
          ws.send(
            JSON.stringify({
              op: 2,
              d: {
                token: `QQBot ${token}`,
                intents: this.activeIntents,
                shard: [0, 1],
              },
            }),
          );
        }
        return;
      }

      if (payload.op === 0 && payload.t && payload.d) {
        if (payload.t === 'READY') {
          this.sessionId =
            typeof payload.d.session_id === 'string'
              ? payload.d.session_id
              : null;
          const user = (payload.d.user as Record<string, unknown>) ?? {};
          console.log(
            `[WS] READY bot=${String(user.username ?? 'unknown')} id=${String(user.id ?? '?')}`,
          );
          return;
        }
        if (payload.t === 'RESUMED') {
          console.log('[WS] RESUMED');
          return;
        }
        this.qq.record(`ws_${payload.t}`, payload);
        this.dispatch(payload.t, payload.d, payload.id);
        return;
      }

      if (payload.op === 7) {
        ws.close();
        return;
      }

      if (payload.op === 9) {
        console.warn('[WS] invalid session (Op 9), falling back to base intents');
        this.sessionId = null;
        this.lastSeq = null;
        this.activeIntents = INTENTS_GROUP_AND_C2C;
        ws.close();
      }
    });

    ws.addEventListener('close', (evt) => {
      this.scheduleReconnect(`closed (code=${evt.code} reason=${evt.reason || '-'})`);
    });

    ws.addEventListener('error', (evt) => {
      console.error('[WS] socket error:', (evt as { message?: string }).message ?? evt);
      this.scheduleReconnect('socket error');
    });
  }

  private dispatch(
    eventType: string,
    data: Record<string, unknown>,
    eventId?: string,
  ): void {
    const msg = parseMessageEvent(eventType, data, eventId);
    if (msg) {
      void Promise.resolve(this.handler.onMessage(msg)).catch((err) => {
        console.error('[WS] onMessage error:', err);
      });
      return;
    }

    if (eventType === 'INTERACTION_CREATE') {
      const interaction = parseInteractionEvent(data);
      if (interaction) {
        void Promise.resolve(this.handler.onInteraction(interaction)).catch(
          (err) => {
            console.error('[WS] onInteraction error:', err);
          },
        );
      }
      return;
    }

    this.handler.onSystemEvent?.(eventType, data);
  }
}
