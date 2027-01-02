/**
 * Bot 管理模块。
 * 一个 worker 只维护一个 Bot 的 CookieJar。
 */

import { CookieJar } from "tough-cookie";

import { MaimaiClient } from "../maimai/client.ts";
import {
  startBotBackgroundTasks,
  type StopTask,
} from "./background-tasks/index.ts";
import { FriendListSnapshotStore } from "./stores/friend-list-snapshot-store.ts";

export type ManagedBot = {
  friendCode: string;
  expired: boolean;
  client: MaimaiClient;
};

export type LocalUpstreamHealth = {
  state: "ok" | "maintenance" | "error";
  reason?: string;
  observedAt: string;
};

export class BotManager {
  friendCode: string | null = null;
  jar: CookieJar | null = null;
  expired = false;
  readonly friendListSnapshots = new FriendListSnapshotStore();
  private readonly stateChangedListeners = new Set<() => void>();
  private upstreamMaintenanceActive = false;
  private upstreamMaintenanceReason: string | null = null;
  private upstreamHealthObservedAt: Date | null = null;
  private upstreamLastState: "ok" | "maintenance" | "error" | null = null;
  private friendScanFreezeCount = 0;
  private inFlightRemoveFriends = 0;
  private readonly removeDrainWaiters = new Set<() => void>();

  isFriendScanFrozen(): boolean {
    return this.friendScanFreezeCount > 0;
  }

  beginLocalFriendScanFreeze(): void {
    this.friendScanFreezeCount += 1;
  }

  endLocalFriendScanFreeze(): void {
    this.friendScanFreezeCount = Math.max(0, this.friendScanFreezeCount - 1);
  }

  async runTrackedRemoveFriend<T>(fn: () => Promise<T>): Promise<T> {
    this.inFlightRemoveFriends += 1;
    try {
      return await fn();
    } finally {
      this.inFlightRemoveFriends = Math.max(0, this.inFlightRemoveFriends - 1);
      if (this.inFlightRemoveFriends === 0 && this.removeDrainWaiters.size > 0) {
        const waiters = [...this.removeDrainWaiters];
        this.removeDrainWaiters.clear();
        for (const resolve of waiters) {
          resolve();
        }
      }
    }
  }

  async waitForLocalRemoveFriendDrain(timeoutMs = 3_000): Promise<boolean> {
    if (this.inFlightRemoveFriends === 0) {
      return true;
    }
    return new Promise<boolean>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.removeDrainWaiters.delete(done);
        resolve(this.inFlightRemoveFriends === 0);
      };
      const timer = setTimeout(done, Math.max(0, timeoutMs));
      timer.unref?.();
      this.removeDrainWaiters.add(done);
    });
  }

  isUpstreamMaintenanceActive(): boolean {
    return this.upstreamMaintenanceActive;
  }

  getUpstreamHealth(): LocalUpstreamHealth | null {
    if (!this.upstreamLastState || !this.upstreamHealthObservedAt) {
      return null;
    }
    return {
      state: this.upstreamLastState,
      ...(this.upstreamMaintenanceReason
        ? { reason: this.upstreamMaintenanceReason }
        : {}),
      observedAt: this.upstreamHealthObservedAt.toISOString(),
    };
  }

  markUpstreamMaintenance(reason = "dxnet_http_503_maintenance"): boolean {
    const entered = !this.upstreamMaintenanceActive;
    this.upstreamMaintenanceActive = true;
    this.upstreamMaintenanceReason = reason;
    this.upstreamLastState = "maintenance";
    this.upstreamHealthObservedAt = new Date();
    if (entered) {
      console.warn(
        `[BotManager] DXNet upstream maintenance detected (reason=${reason}); pausing background polls`,
      );
    }
    return entered;
  }

  markUpstreamHealthy(): boolean {
    const wasMaintenance = this.upstreamMaintenanceActive;
    this.upstreamMaintenanceActive = false;
    this.upstreamMaintenanceReason = null;
    this.upstreamLastState = "ok";
    this.upstreamHealthObservedAt = new Date();
    if (wasMaintenance) {
      console.log(
        `[BotManager] DXNet upstream probe succeeded; exiting local maintenance pause`,
      );
    }
    return wasMaintenance;
  }

  markUpstreamError(reason = "dxnet_health_error"): void {
    if (this.upstreamMaintenanceActive) {
      this.upstreamHealthObservedAt = new Date();
      return;
    }
    this.upstreamLastState = "error";
    this.upstreamMaintenanceReason = reason;
    this.upstreamHealthObservedAt = new Date();
  }

  getBot(): ManagedBot | null {
    if (!this.friendCode || !this.jar) {
      return null;
    }

    return {
      friendCode: this.friendCode,
      expired: this.expired,
      client: new MaimaiClient(this.jar, {
        onCookieExpired: () => this._markExpired(),
        onCookieChanged: () => this.notifyStateChanged(),
        onFriendListFetched: (friends, updatedAt) =>
          this.friendListSnapshots.replace(friends, updatedAt),
        onFriendCountObserved: (count, observedAt) =>
          this.friendListSnapshots.recordObservedFriendCount(count, observedAt),
        onFriendRelationChecked: (friendCode, isFriend) =>
          this.friendListSnapshots.recordFriendRelation(friendCode, isFriend),
        onFriendListRefreshRequested: () =>
          this.friendListSnapshots.requestRefresh(),
        onMaintenanceDetected: (err) => {
          this.markUpstreamMaintenance(err.reason);
        },
      }),
    };
  }

  _onStateChanged(callback: (() => void) | null): void {
    this.stateChangedListeners.clear();
    if (callback) {
      this.stateChangedListeners.add(callback);
    }
  }

  onStateChanged(callback: () => void): () => void {
    this.stateChangedListeners.add(callback);
    return () => {
      this.stateChangedListeners.delete(callback);
    };
  }

  private notifyStateChanged(): void {
    for (const listener of this.stateChangedListeners) {
      listener();
    }
  }

  _set(friendCode: string, jar: CookieJar): void {
    const cookies = (jar as any).cookies?.get("maimai.wahlap.com");
    if (cookies) {
      for (const [key] of cookies) {
        const cookie = cookies.get(key);
        if (cookie) {
          cookie.expiry = new Date().setFullYear(2099);
        }
      }
    }

    if (this.friendCode && this.friendCode !== friendCode) {
      console.log(
        `[BotManager] Replacing bot cookie ${this.friendCode} with ${friendCode}`,
      );
    }
    this.friendCode = friendCode;
    this.jar = jar;
    this.expired = false;
    this.friendListSnapshots.clear();
    this.notifyStateChanged();
  }

  _markExpired(): void {
    if (!this.friendCode || !this.jar || this.expired) return;
    this.expired = true;
    this.notifyStateChanged();
    console.warn(`[BotManager] Bot ${this.friendCode} marked as expired`);
  }

  _markValid(): void {
    if (!this.friendCode || !this.jar || !this.expired) return;
    this.expired = false;
    this.notifyStateChanged();
    console.log(`[BotManager] Bot ${this.friendCode} marked as valid`);
  }
}

export const botManager = new BotManager();

let stopBackgroundTasks: StopTask[] = startBotBackgroundTasks(botManager);

export function stopBotManagerBackgroundTasks(): void {
  for (const stop of [...stopBackgroundTasks].reverse()) {
    stop();
  }
  stopBackgroundTasks = [];
}
