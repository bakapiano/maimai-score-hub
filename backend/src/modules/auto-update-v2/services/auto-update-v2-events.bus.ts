import { Injectable, Logger, Optional } from '@nestjs/common';
import { StringCodec } from 'nats';

import { RedisService } from '../../../common/redis/redis.service';
import { SdgbNatsClientService } from '../../sdgb-worker/services/sdgb-nats-client.service';
import {
  AUTO_UPDATE_V2_BOOST_DAY_REDIS_KEY,
  AUTO_UPDATE_V2_EVENTS_SUBJECTS,
  AUTO_UPDATE_V2_SURGE_LOCK_REDIS_KEY,
} from '../auto-update-v2.config';
import { getNextCstMidnight } from './auto-update-v2-schedule.policy';

export interface Au2PresenceEvent {
  friendCode: string;
  mode: 'passive' | 'active';
  atMs: number;
}

export interface Au2JobTerminalEvent {
  kind: 'v2_enrich' | 'manual_sync';
  jobId: string;
  friendCode: string;
  status: 'completed' | 'failed' | 'canceled';
  errorCode?: string | null;
  requestedDiffs?: number[];
  isFullEnrich?: boolean;
  changedChartCount?: number;
  atMs: number;
}

export interface Au2RosterSyncEvent {
  friendCode: string;
  autoUpdate: boolean;
  atMs: number;
}

const sc = StringCodec();

/**
 * Lightweight NATS Core event bus & Redis shared state helper bridging
 * `backend` replicas (presence, manual sync, catalog sync, job terminals)
 * and the single-replica `backend-scheduler` process.
 */
@Injectable()
export class AutoUpdateV2EventsBus {
  private readonly logger = new Logger(AutoUpdateV2EventsBus.name);

  constructor(
    @Optional() private readonly natsClient?: SdgbNatsClientService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  async publishPresence(event: Au2PresenceEvent): Promise<void> {
    await this.publishJson(AUTO_UPDATE_V2_EVENTS_SUBJECTS.presence, event);
  }

  async publishJobTerminal(event: Au2JobTerminalEvent): Promise<void> {
    await this.publishJson(AUTO_UPDATE_V2_EVENTS_SUBJECTS.jobTerminal, event);
  }

  async publishRosterSync(event: Au2RosterSyncEvent): Promise<void> {
    await this.publishJson(AUTO_UPDATE_V2_EVENTS_SUBJECTS.rosterSync, event);
  }

  async markBoostDay(hours = 48): Promise<void> {
    if (!this.redis) {
      return;
    }
    const untilMs = Date.now() + hours * 3_600_000;
    try {
      await this.redis.setJson(
        this.redis.key(AUTO_UPDATE_V2_BOOST_DAY_REDIS_KEY),
        untilMs,
        { ttlSeconds: hours * 3600 },
      );
      await this.publishJson(AUTO_UPDATE_V2_EVENTS_SUBJECTS.boostDay, {
        untilMs,
      });
    } catch (err) {
      this.logger.warn(
        `failed to mark au2 boost_day: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async isBoostDayActive(now: Date): Promise<boolean> {
    if (!this.redis) {
      return false;
    }
    try {
      const untilMs = await this.redis.getJson<number>(
        this.redis.key(AUTO_UPDATE_V2_BOOST_DAY_REDIS_KEY),
      );
      return typeof untilMs === 'number' && untilMs > now.getTime();
    } catch {
      return false;
    }
  }

  async lockSurgeHolidayUntilMidnight(now: Date): Promise<void> {
    if (!this.redis) {
      return;
    }
    const midnight = getNextCstMidnight(now);
    const ttlSeconds = Math.max(
      60,
      Math.ceil((midnight.getTime() - now.getTime()) / 1000),
    );
    try {
      await this.redis.setJson(
        this.redis.key(AUTO_UPDATE_V2_SURGE_LOCK_REDIS_KEY),
        midnight.getTime(),
        { ttlSeconds },
      );
    } catch (err) {
      this.logger.warn(
        `failed to lock au2 surge holiday mode: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async isSurgeLockedActive(now: Date): Promise<boolean> {
    if (!this.redis) {
      return false;
    }
    try {
      const untilMs = await this.redis.getJson<number>(
        this.redis.key(AUTO_UPDATE_V2_SURGE_LOCK_REDIS_KEY),
      );
      return typeof untilMs === 'number' && untilMs > now.getTime();
    } catch {
      return false;
    }
  }

  async tryAcquireDebounce(
    keySuffix: string,
    ttlSeconds: number,
  ): Promise<boolean> {
    if (!this.redis) {
      return true;
    }
    try {
      return await this.redis.setNx(
        this.redis.key(`au2:debounce:${keySuffix}`),
        '1',
        ttlSeconds * 1000,
      );
    } catch {
      return false;
    }
  }

  async subscribe<T>(
    subject: string,
    handler: (payload: T) => void | Promise<void>,
  ): Promise<void> {
    if (!this.natsClient) {
      return;
    }
    try {
      await this.natsClient.subscribe(subject, async (msg) => {
        try {
          const parsed = JSON.parse(sc.decode(msg.data)) as T;
          await handler(parsed);
        } catch (err) {
          this.logger.warn(
            `failed handling NATS event on ${subject}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
    } catch (err) {
      this.logger.warn(
        `failed subscribing to ${subject}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async publishJson(subject: string, payload: unknown): Promise<void> {
    if (!this.natsClient) {
      return;
    }
    try {
      const nc = await this.natsClient.getConnection();
      nc.publish(subject, sc.encode(JSON.stringify(payload)));
    } catch (err) {
      this.logger.debug(
        `failed publishing NATS event on ${subject}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
