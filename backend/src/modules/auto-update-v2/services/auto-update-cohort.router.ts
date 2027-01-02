import { Injectable, Logger } from '@nestjs/common';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';

import { PgService } from '../../../common/pg/pg.service';
import {
  autoUpdateProbeStates,
  autoUpdateV2States,
  users,
} from '../../../common/pg/schema';
import {
  AUTO_UPDATE_V1_SCHEDULER_VERSION,
  AUTO_UPDATE_V2_SCHEDULER_VERSION,
  loadAutoUpdateV2Config,
  type AutoUpdateV2Config,
} from '../auto-update-v2.config';

export type AutoUpdateCohort = 'v1' | 'v2';

export function resolveAutoUpdateCohort(
  friendCode: string,
  config: Pick<
    AutoUpdateV2Config,
    'enabled' | 'allowlist' | 'denylist' | 'rolloutPercent'
  >,
): AutoUpdateCohort {
  if (!config.enabled) {
    return 'v1';
  }
  if (config.denylist.has(friendCode)) {
    return 'v1';
  }
  if (config.allowlist.has(friendCode)) {
    return 'v2';
  }
  if (config.rolloutPercent <= 0) {
    return 'v1';
  }
  if (config.rolloutPercent >= 100) {
    return 'v2';
  }
  const digest = createHash('sha256').update(friendCode).digest();
  const bucket = digest.readUInt32BE(0) % 100;
  return bucket < config.rolloutPercent ? 'v2' : 'v1';
}

@Injectable()
export class AutoUpdateCohortRouter {
  private readonly logger = new Logger(AutoUpdateCohortRouter.name);
  readonly config: AutoUpdateV2Config;

  constructor(private readonly pg: PgService) {
    this.config = loadAutoUpdateV2Config();
  }

  resolveCohort(friendCode: string): AutoUpdateCohort {
    return resolveAutoUpdateCohort(friendCode, this.config);
  }

  async reconcileRoster(now = new Date()): Promise<{
    v2Enabled: number;
    promoted: number;
    rolledBack: number;
    disabled: number;
  }> {
    const eligibleUsers = await this.pg.db
      .select({
        friendCode: users.friendCode,
        cabinetUserId: users.cabinetUserId,
        lastActiveAt: users.lastActiveAt,
      })
      .from(users)
      .where(and(eq(users.autoUpdate, true), isNotNull(users.cabinetUserId)));

    const v1Rows = await this.pg.db
      .select({
        friendCode: autoUpdateProbeStates.friendCode,
        cabinetUserId: autoUpdateProbeStates.cabinetUserId,
        schedulerVersion: autoUpdateProbeStates.schedulerVersion,
        lastRivalHash: autoUpdateProbeStates.lastRivalHash,
        mapFingerprint: autoUpdateProbeStates.mapFingerprint,
        mapDistanceSum: autoUpdateProbeStates.mapDistanceSum,
        lastAutoUpdateActivityAt:
          autoUpdateProbeStates.lastAutoUpdateActivityAt,
      })
      .from(autoUpdateProbeStates);
    const v1ByFc = new Map(v1Rows.map((row) => [row.friendCode, row]));

    const v2Rows = await this.pg.db
      .select({
        friendCode: autoUpdateV2States.friendCode,
        cabinetUserId: autoUpdateV2States.cabinetUserId,
        enabled: autoUpdateV2States.enabled,
        lastRivalHash: autoUpdateV2States.lastRivalHash,
        lastMapFingerprint: autoUpdateV2States.lastMapFingerprint,
        lastMapDistanceSum: autoUpdateV2States.lastMapDistanceSum,
      })
      .from(autoUpdateV2States);
    const v2ByFc = new Map(v2Rows.map((row) => [row.friendCode, row]));

    const eligibleV2Set = new Set<string>();
    let promoted = 0;
    let rolledBack = 0;
    let disabled = 0;

    for (const user of eligibleUsers) {
      if (user.cabinetUserId === null) {
        continue;
      }
      const cohort = this.resolveCohort(user.friendCode);
      const v1 = v1ByFc.get(user.friendCode);
      const v2 = v2ByFc.get(user.friendCode);

      if (cohort === 'v2') {
        eligibleV2Set.add(user.friendCode);
        if (!v2 || !v2.enabled || v2.cabinetUserId !== user.cabinetUserId) {
          const staggerMs = (stableBucket(user.friendCode) * 600) % 60_000;
          await this.pg.db
            .insert(autoUpdateV2States)
            .values({
              friendCode: user.friendCode,
              cabinetUserId: user.cabinetUserId,
              enabled: true,
              state: 'idle',
              probeMode: 'map',
              nextProbeAt: new Date(now.getTime() + staggerMs),
              lastRivalHash: v1?.lastRivalHash ?? null,
              lastMapFingerprint: v1?.mapFingerprint ?? null,
              lastMapDistanceSum: v1?.mapDistanceSum ?? null,
              lastActivityAt:
                v1?.lastAutoUpdateActivityAt ?? user.lastActiveAt ?? null,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: autoUpdateV2States.friendCode,
              set: {
                cabinetUserId: user.cabinetUserId,
                enabled: true,
                ...(v2 && v2.cabinetUserId !== user.cabinetUserId
                  ? {
                      state: 'idle' as const,
                      probeMode: 'map' as const,
                      mapFrozenStreak: 0,
                      lastRivalHash: null,
                      lastMapFingerprint: null,
                      lastMapDistanceSum: null,
                    }
                  : {}),
                updatedAt: now,
              },
            });
          promoted += 1;
        }
        if (v1 && v1.schedulerVersion !== AUTO_UPDATE_V2_SCHEDULER_VERSION) {
          await this.pg.db
            .update(autoUpdateProbeStates)
            .set({
              schedulerVersion: AUTO_UPDATE_V2_SCHEDULER_VERSION,
              updatedAt: now,
            })
            .where(eq(autoUpdateProbeStates.friendCode, user.friendCode));
        }
      } else if (
        v1 &&
        v1.schedulerVersion === AUTO_UPDATE_V2_SCHEDULER_VERSION
      ) {
        // Roll back cleanly from V2 -> V1, carrying latest snapshot baselines
        await this.pg.db
          .update(autoUpdateProbeStates)
          .set({
            schedulerVersion: AUTO_UPDATE_V1_SCHEDULER_VERSION,
            lastRivalHash: v2?.lastRivalHash ?? v1.lastRivalHash,
            lastObservedRivalHash: v2?.lastRivalHash ?? v1.lastRivalHash,
            mapFingerprint: v2?.lastMapFingerprint ?? v1.mapFingerprint,
            mapDistanceSum: v2?.lastMapDistanceSum ?? v1.mapDistanceSum,
            updatedAt: now,
          })
          .where(eq(autoUpdateProbeStates.friendCode, user.friendCode));
        if (v2?.enabled) {
          await this.pg.db
            .update(autoUpdateV2States)
            .set({ enabled: false, updatedAt: now })
            .where(eq(autoUpdateV2States.friendCode, user.friendCode));
        }
        rolledBack += 1;
      }
    }

    // Disable V2 rows for users who opted out or unbound cabinetUserId
    for (const v2 of v2Rows) {
      if (v2.enabled && !eligibleV2Set.has(v2.friendCode)) {
        await this.pg.db
          .update(autoUpdateV2States)
          .set({ enabled: false, updatedAt: now })
          .where(
            and(
              eq(autoUpdateV2States.friendCode, v2.friendCode),
              sql`${autoUpdateV2States.enabled} = true`,
            ),
          );
        const v1 = v1ByFc.get(v2.friendCode);
        if (v1 && v1.schedulerVersion === AUTO_UPDATE_V2_SCHEDULER_VERSION) {
          await this.pg.db
            .update(autoUpdateProbeStates)
            .set({
              schedulerVersion: AUTO_UPDATE_V1_SCHEDULER_VERSION,
              enabled: false,
              updatedAt: now,
            })
            .where(eq(autoUpdateProbeStates.friendCode, v2.friendCode));
        }
        disabled += 1;
      }
    }

    if (promoted > 0 || rolledBack > 0 || disabled > 0) {
      this.logger.log(
        `au2 roster reconciled: v2Enabled=${eligibleV2Set.size} promoted=${promoted} rolledBack=${rolledBack} disabled=${disabled} (rollout=${this.config.rolloutPercent}%)`,
      );
    }
    return {
      v2Enabled: eligibleV2Set.size,
      promoted,
      rolledBack,
      disabled,
    };
  }
}

function stableBucket(friendCode: string): number {
  return createHash('sha256').update(friendCode).digest().readUInt32BE(0) % 100;
}
