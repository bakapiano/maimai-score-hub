import crypto from 'node:crypto';

import type { QqClient } from '../platform/qq-client.js';
import type { MessageContext } from '../platform/types.js';
import type { MusicCatalog } from '../scorehub/catalog.js';
import type { ScoreHubClient } from '../scorehub/client.js';

export type PendingQrPurpose = 'auth_bind' | 'cabinet_bind' | 'cabinet_sync';

export type PendingQrAction = {
  id: string;
  userOpenId: string;
  purpose: PendingQrPurpose;
  qrCode: string;
  msgId: string;
  expiresAt: number;
};

export type PendingFriendAuth = {
  jobId: string;
  userOpenId: string;
  friendCode: string;
  expiresAt: number;
};

export type BotRuntimeDeps = {
  qq: QqClient;
  scoreHub: ScoreHubClient;
  catalog: MusicCatalog;
  state: BotRuntimeState;
  pollIntervalMs?: number;
  cabinetMaxWaitMs?: number;
  dxnetMaxWaitMs?: number;
  exportCooldownMs?: number;
};

export class BotRuntimeState {
  private readonly pendingQrs = new Map<string, PendingQrAction>();
  private readonly pendingAuths = new Map<string, PendingFriendAuth>();
  private readonly pendingUnbinds = new Map<string, number>();
  private readonly exportCooldowns = new Map<string, number>();
  private readonly activeTasks = new Set<string>();

  createPendingQr(
    userOpenId: string,
    purpose: PendingQrPurpose,
    qrCode: string,
    msgId: string,
    ttlMs = 3 * 60_000,
  ): PendingQrAction {
    this.pruneExpired();
    const id = crypto.randomBytes(6).toString('base64url');
    const rec: PendingQrAction = {
      id,
      userOpenId,
      purpose,
      qrCode,
      msgId,
      expiresAt: Date.now() + ttlMs,
    };
    this.pendingQrs.set(id, rec);
    return rec;
  }

  consumePendingQr(id: string, userOpenId: string): PendingQrAction | null {
    const rec = this.pendingQrs.get(id);
    if (!rec) {return null;}
    if (rec.userOpenId !== userOpenId) {return null;}
    this.pendingQrs.delete(id);
    if (Date.now() > rec.expiresAt) {return null;}
    return rec;
  }

  cancelPendingQr(id: string, userOpenId: string): boolean {
    const rec = this.pendingQrs.get(id);
    if (!rec || rec.userOpenId !== userOpenId) {return false;}
    this.pendingQrs.delete(id);
    return true;
  }

  savePendingFriendAuth(
    userOpenId: string,
    jobId: string,
    friendCode: string,
    ttlMs = 15 * 60_000,
  ): void {
    this.pendingAuths.set(jobId, {
      jobId,
      userOpenId,
      friendCode,
      expiresAt: Date.now() + ttlMs,
    });
  }

  getPendingFriendAuth(jobId: string, userOpenId: string): PendingFriendAuth | null {
    const rec = this.pendingAuths.get(jobId);
    if (!rec || rec.userOpenId !== userOpenId) {return null;}
    if (Date.now() > rec.expiresAt) {
      this.pendingAuths.delete(jobId);
      return null;
    }
    return rec;
  }

  clearPendingFriendAuth(jobId: string): void {
    this.pendingAuths.delete(jobId);
  }

  createPendingUnbind(userOpenId: string, ttlMs = 2 * 60_000): string {
    const id = crypto.randomBytes(4).toString('hex');
    this.pendingUnbinds.set(`${userOpenId}:${id}`, Date.now() + ttlMs);
    return id;
  }

  consumePendingUnbind(userOpenId: string, id: string): boolean {
    const key = `${userOpenId}:${id}`;
    const exp = this.pendingUnbinds.get(key);
    this.pendingUnbinds.delete(key);
    return exp !== undefined && Date.now() <= exp;
  }

  /** Returns remaining cooldown ms (>0) if user must wait, or 0 if allowed. */
  checkAndMarkExportCooldown(
    userOpenId: string,
    cooldownMs: number,
    now = Date.now(),
  ): number {
    if (cooldownMs <= 0) {return 0;}
    const prev = this.exportCooldowns.get(userOpenId);
    if (prev !== undefined && now - prev < cooldownMs) {
      return cooldownMs - (now - prev);
    }
    this.exportCooldowns.set(userOpenId, now);
    return 0;
  }

  tryAcquireTask(key: string): boolean {
    if (this.activeTasks.has(key)) {return false;}
    this.activeTasks.add(key);
    return true;
  }

  releaseTask(key: string): void {
    this.activeTasks.delete(key);
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [k, v] of this.pendingQrs) {
      if (now > v.expiresAt) {this.pendingQrs.delete(k);}
    }
    for (const [k, v] of this.pendingAuths) {
      if (now > v.expiresAt) {this.pendingAuths.delete(k);}
    }
  }
}

export function makeSyntheticCtx(
  base: Pick<MessageContext, 'scene' | 'groupOpenId' | 'userOpenId' | 'msgId'>,
): MessageContext {
  return {
    scene: base.scene,
    groupOpenId: base.groupOpenId,
    userOpenId: base.userOpenId,
    msgId: base.msgId,
    content: '',
    attachments: [],
  };
}
