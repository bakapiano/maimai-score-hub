import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { and, eq, inArray, lte, or, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';

import { PgService } from '../../../common/pg/pg.service';
import {
  autoUpdateV2Events,
  autoUpdateV2States,
  users,
  type AutoUpdateV2StateRow,
  type MusicRow,
} from '../../../common/pg/schema';
import { UpstreamCircuitService } from '../../../common/upstream-circuit';
import { classifyRivalScoreChanges } from '../../auto-update/services/auto-update-fc-probability';
import { MusicService } from '../../music/services/music.service';
import { ProberExportService } from '../../prober-export/services/prober-export.service';
import { SdgbJobDispatcher } from '../../sdgb-worker/services/sdgb-job.dispatcher';
import {
  SyncService,
  type ScoreChangeDraft,
} from '../../sync/services/sync.service';
import {
  AUTO_UPDATE_V2_EVENTS_SUBJECTS,
  type AutoUpdateV2Config,
} from '../auto-update-v2.config';
import { AutoUpdateCohortRouter } from './auto-update-cohort.router';
import { AutoUpdateV2EnrichService } from './auto-update-v2-enrich.service';
import {
  AutoUpdateV2EventsBus,
  type Au2JobTerminalEvent,
  type Au2PresenceEvent,
  type Au2RosterSyncEvent,
} from './auto-update-v2-events.bus';
import { AutoUpdateV2MetricsService } from './auto-update-v2-metrics.service';
import {
  FULL_ENRICH_DIFFS,
  computeProbeErrorBackoffMs,
  onCreditDetected,
  onManualSyncCompleted,
  onMapFrozenCheck,
  onPresencePeekResult,
  onProbeUnchanged,
  shouldRecheckMap,
  shouldRunPresencePeek,
  unionSortedDiffs,
  type V2PllSnapshot,
} from './auto-update-v2-pll.policy';
import {
  computeProbePriority,
  isSurgeMonitorWindow,
} from './auto-update-v2-schedule.policy';

const PROBE_SCAN_LIMIT = 400;
const PROBE_CONCURRENCY = 6;
const SURGE_CONFIRM_MS = 3 * 60_000;

@Injectable()
export class AutoUpdateV2ProbeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AutoUpdateV2ProbeService.name);
  private readonly config: AutoUpdateV2Config;

  private probeTimer: NodeJS.Timeout | null = null;
  private enrichTimer: NodeJS.Timeout | null = null;
  private orphanTimer: NodeJS.Timeout | null = null;
  private rosterTimer: NodeJS.Timeout | null = null;
  private metricsTimer: NodeJS.Timeout | null = null;

  private probing = false;
  private surgeAboveSinceMs: number | null = null;
  private musicMapCache = new WeakMap<
    MusicRow[],
    ReadonlyMap<string, MusicRow>
  >();

  constructor(
    private readonly pg: PgService,
    private readonly router: AutoUpdateCohortRouter,
    private readonly enrich: AutoUpdateV2EnrichService,
    private readonly eventsBus: AutoUpdateV2EventsBus,
    private readonly metrics: AutoUpdateV2MetricsService,
    private readonly sdgb: SdgbJobDispatcher,
    private readonly syncService: SyncService,
    private readonly proberExports: ProberExportService,
    @Optional() private readonly musicService?: MusicService,
    @Optional() private readonly upstreamCircuit?: UpstreamCircuitService,
  ) {
    this.config = router.config;
  }

  onModuleInit(): void {
    if (!this.config.schedulerProcess) {
      return;
    }
    this.logger.log(
      `Starting Auto-Update V2 scheduler loops (enabled=${this.config.enabled}, rollout=${this.config.rolloutPercent}%, maxQps=${this.config.maxSdgbQps})`,
    );
    void this.subscribeBusEvents();
    void this.router.reconcileRoster().catch((err) => {
      this.logger.warn(
        `initial au2 roster reconcile failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });

    this.probeTimer = setInterval(() => {
      void this.runProbeTick();
    }, this.config.probeTickIntervalMs);
    this.probeTimer.unref?.();

    this.enrichTimer = setInterval(() => {
      void this.enrich.sweepDueEnrich().catch(() => undefined);
    }, this.config.enrichFallbackIntervalMs);
    this.enrichTimer.unref?.();

    this.orphanTimer = setInterval(() => {
      void this.enrich.sweepOrphanLocks().catch(() => undefined);
    }, this.config.orphanSweepIntervalMs);
    this.orphanTimer.unref?.();

    this.rosterTimer = setInterval(() => {
      void this.router.reconcileRoster().catch(() => undefined);
    }, this.config.rosterReconcileIntervalMs);
    this.rosterTimer.unref?.();

    this.metricsTimer = setInterval(() => {
      void this.refreshMetricsAndSurge();
    }, this.config.metricsRefreshIntervalMs);
    this.metricsTimer.unref?.();
  }

  onModuleDestroy(): void {
    for (const timer of [
      this.probeTimer,
      this.enrichTimer,
      this.orphanTimer,
      this.rosterTimer,
      this.metricsTimer,
    ]) {
      if (timer) {
        clearInterval(timer);
      }
    }
    this.probeTimer = null;
    this.enrichTimer = null;
    this.orphanTimer = null;
    this.rosterTimer = null;
    this.metricsTimer = null;
  }

  private async subscribeBusEvents(): Promise<void> {
    await this.eventsBus.subscribe<Au2PresenceEvent>(
      AUTO_UPDATE_V2_EVENTS_SUBJECTS.presence,
      async (ev) => {
        await this.executePeek(ev.friendCode, ev.mode);
      },
    );
    await this.eventsBus.subscribe<Au2JobTerminalEvent>(
      AUTO_UPDATE_V2_EVENTS_SUBJECTS.jobTerminal,
      (ev) => this.handleJobTerminalEvent(ev),
    );
    await this.eventsBus.subscribe<Au2RosterSyncEvent>(
      AUTO_UPDATE_V2_EVENTS_SUBJECTS.rosterSync,
      async () => {
        await this.router.reconcileRoster();
      },
    );
  }

  async handleJobTerminalEvent(event: Au2JobTerminalEvent): Promise<void> {
    if (event.kind === 'v2_enrich') {
      await this.enrich.handleJobTerminal(event);
      return;
    }
    if (event.kind === 'manual_sync' && event.status === 'completed') {
      const changed = Number(event.changedChartCount ?? 0);
      this.metrics.recordManualPreempt(changed > 0);
      const [row] = await this.pg.db
        .select()
        .from(autoUpdateV2States)
        .where(eq(autoUpdateV2States.friendCode, event.friendCode))
        .limit(1);
      if (!row) {
        return;
      }
      const now = new Date(event.atMs || Date.now());
      const patch = onManualSyncCompleted(
        toSnapshot(row),
        changed,
        now,
        randomUUID(),
        this.config.pll,
      );
      await this.pg.db
        .update(autoUpdateV2States)
        .set({ ...patch, updatedAt: now })
        .where(eq(autoUpdateV2States.friendCode, event.friendCode));
    }
  }

  /**
   * Public entrypoint called by API / QQ Bot.
   * - passive: 60s Redis debounce, fire-and-forget via NATS to scheduler
   * - active:  30s Redis debounce, 500ms timeout budget sync light-probe
   */
  async triggerOnDemandPeek(
    friendCode: string,
    mode: 'passive' | 'active',
  ): Promise<{ hit: boolean; timedOut: boolean }> {
    if (
      !this.config.enabled ||
      this.router.resolveCohort(friendCode) !== 'v2'
    ) {
      return { hit: false, timedOut: false };
    }
    const ttl =
      mode === 'active'
        ? this.config.activePeekDebounceSeconds
        : this.config.passivePresenceDebounceSeconds;
    const allowed = await this.eventsBus.tryAcquireDebounce(
      `${mode}:${friendCode}`,
      ttl,
    );
    if (!allowed) {
      return { hit: false, timedOut: false };
    }
    if (mode === 'passive') {
      await this.eventsBus.publishPresence({
        friendCode,
        mode: 'passive',
        atMs: Date.now(),
      });
      return { hit: false, timedOut: false };
    }
    // Active peek with strict timeout budget
    let timedOut = false;
    const result = await Promise.race([
      this.executePeek(friendCode, 'active'),
      new Promise<boolean>((resolve) =>
        setTimeout(() => {
          timedOut = true;
          resolve(false);
        }, this.config.activePeekBudgetMs),
      ),
    ]);
    return { hit: result, timedOut };
  }

  async runProbeTick(now = new Date()): Promise<number> {
    if (this.probing || !this.config.enabled) {
      return 0;
    }
    this.probing = true;
    try {
      let scale = 1.0;
      if (this.upstreamCircuit) {
        const policy = await this.upstreamCircuit.getTrafficPolicy('sdgb', now);
        scale = policy.backgroundScale;
        if (scale <= 0) {
          this.metrics.recordProbe('map', 'circuit_skipped');
          return 0;
        }
      }

      const bgQps = Math.max(
        0,
        (this.config.maxSdgbQps - this.config.peekReservedQps) * scale,
      );
      const tickBudget = Math.max(
        1,
        Math.floor(bgQps * (this.config.probeTickIntervalMs / 1000)),
      );

      const dueRows = await this.pg.db
        .select()
        .from(autoUpdateV2States)
        .where(
          and(
            eq(autoUpdateV2States.enabled, true),
            lte(autoUpdateV2States.nextProbeAt, now),
            or(
              sql`${autoUpdateV2States.probeBackoffUntil} IS NULL`,
              lte(autoUpdateV2States.probeBackoffUntil, now),
            ),
          ),
        )
        .limit(PROBE_SCAN_LIMIT);

      if (dueRows.length === 0) {
        return 0;
      }

      dueRows.sort(
        (a, b) =>
          computeProbePriority({
            state: b.state,
            pllPhase: b.pllPhase,
            now,
          }) -
            computeProbePriority({
              state: a.state,
              pllPhase: a.pllPhase,
              now,
            }) || a.nextProbeAt.getTime() - b.nextProbeAt.getTime(),
      );

      const batch = dueRows.slice(0, tickBudget);
      const [boostDayActive, surgeLockedActive] = await Promise.all([
        this.eventsBus.isBoostDayActive(now),
        this.eventsBus.isSurgeLockedActive(now),
      ]);

      const ratingMap = await this.loadRatings(batch.map((r) => r.friendCode));
      let executed = 0;
      for (let i = 0; i < batch.length; i += PROBE_CONCURRENCY) {
        const chunk = batch.slice(i, i + PROBE_CONCURRENCY);
        await Promise.all(
          chunk.map((row) =>
            this.probeOne(row, now, {
              rating: ratingMap.get(row.friendCode) ?? null,
              boostDayActive,
              surgeLockedActive,
            })
              .then(() => {
                executed += 1;
              })
              .catch(() => undefined),
          ),
        );
      }
      if (dueRows.length > tickBudget) {
        this.metrics.recordProbe('map', 'qps_throttled');
      }
      return executed;
    } finally {
      this.probing = false;
    }
  }

  async executePeek(
    friendCode: string,
    mode: 'passive' | 'active',
    now = new Date(),
  ): Promise<boolean> {
    if (this.upstreamCircuit) {
      const policy = await this.upstreamCircuit.getTrafficPolicy('sdgb', now);
      if (policy.backgroundScale <= 0) {
        return false;
      }
    }
    const [row] = await this.pg.db
      .select()
      .from(autoUpdateV2States)
      .where(
        and(
          eq(autoUpdateV2States.friendCode, friendCode),
          eq(autoUpdateV2States.enabled, true),
        ),
      )
      .limit(1);
    if (!row) {
      return false;
    }
    const snap = toSnapshot(row);
    if (!shouldRunPresencePeek(snap, now, this.config.pll)) {
      return false;
    }

    const useMap = row.probeMode === 'map';
    try {
      const hitResult = useMap
        ? await this.runMapAndMaybeRival(row, now)
        : await this.runRivalOnly(row, now);
      const patch = onPresencePeekResult(
        snap,
        now,
        hitResult.hit,
        {
          sessionIdIfNew: randomUUID(),
          probeKind: useMap ? 'map' : 'rival',
          mapOnly: hitResult.mapOnly,
          hadRivalChange: hitResult.rivalChanged,
        },
        this.config.pll,
      );
      if (patch) {
        await this.pg.db
          .update(autoUpdateV2States)
          .set({
            ...patch,
            ...hitResult.baselinePatch,
            updatedAt: now,
          })
          .where(
            and(
              eq(autoUpdateV2States.friendCode, row.friendCode),
              eq(autoUpdateV2States.updatedAt, row.updatedAt),
            ),
          );
        await this.logEvent(
          row.friendCode,
          patch.sessionId ?? row.sessionId,
          'heartbeat_boost',
          useMap ? 'map' : 'rival',
          { mode, rivalChanged: hitResult.rivalChanged },
        );
      }
      return hitResult.hit;
    } catch {
      return false;
    }
  }

  private async probeOne(
    row: AutoUpdateV2StateRow,
    now: Date,
    scheduleCtx: {
      rating: number | null;
      boostDayActive: boolean;
      surgeLockedActive: boolean;
    },
  ): Promise<void> {
    const startedMs = Date.now();
    const snap = toSnapshot(row);
    const recheckMap = shouldRecheckMap(snap, now, this.config.pll);
    const probeKind: 'map' | 'rival' =
      row.probeMode === 'map' || recheckMap ? 'map' : 'rival';

    try {
      const outcome =
        probeKind === 'map'
          ? await this.runMapAndMaybeRival(row, now)
          : await this.runRivalOnly(row, now);

      const frozenPatch = onMapFrozenCheck(
        snap,
        outcome.rivalChanged,
        outcome.mapChanged,
        now,
        this.config.pll,
      );

      if (outcome.hit) {
        const credit = onCreditDetected(
          snap,
          now,
          {
            sessionIdIfNew: randomUUID(),
            probeKind,
            mapOnly: outcome.mapOnly,
            hadRivalChange: outcome.rivalChanged,
          },
          this.config.pll,
        );
        if (credit.creditIntervalMs !== null) {
          this.metrics.observeCreditInterval(credit.creditIntervalMs / 1000);
        }
        this.metrics.recordProbe(probeKind, 'hit');
        await this.pg.db
          .update(autoUpdateV2States)
          .set({
            ...credit.patch,
            probeMode: frozenPatch.probeMode,
            mapFrozenStreak: frozenPatch.mapFrozenStreak,
            lastMapRecheckAt: recheckMap ? now : frozenPatch.lastMapRecheckAt,
            ...outcome.baselinePatch,
            updatedAt: now,
          })
          .where(
            and(
              eq(autoUpdateV2States.friendCode, row.friendCode),
              eq(autoUpdateV2States.updatedAt, row.updatedAt),
            ),
          );
        await this.logEvent(
          row.friendCode,
          credit.patch.sessionId ?? row.sessionId,
          'probe_hit',
          probeKind,
          {
            latencyMs: Date.now() - startedMs,
            mapOnly: outcome.mapOnly,
            rivalChanged: outcome.rivalChanged,
          },
          Date.now() - startedMs,
        );
        if (outcome.rivalChanged && outcome.fastDiffs.length > 0) {
          await this.enrich.enqueueDirtyDiffs(
            row.friendCode,
            outcome.fastDiffs,
            10,
            now,
          );
          void this.enrich.tryDispatchNow(row.friendCode, now);
        }
        return;
      }

      // Unchanged probe
      const unchanged = onProbeUnchanged(
        snap,
        now,
        probeKind,
        scheduleCtx,
        this.config.pll,
      );
      let extraBaseline: Partial<AutoUpdateV2StateRow> = {};
      let frozenFromCooling = frozenPatch;
      if (unchanged.shouldVerifyRivalOnCooling) {
        const verify = await this.runRivalOnly(row, now).catch(() => null);
        if (verify?.rivalChanged) {
          frozenFromCooling = onMapFrozenCheck(
            snap,
            true,
            false,
            now,
            this.config.pll,
          );
          extraBaseline = verify.baselinePatch;
        }
      }
      this.metrics.recordProbe(probeKind, 'unchanged');
      await this.pg.db
        .update(autoUpdateV2States)
        .set({
          ...unchanged.patch,
          probeMode: frozenFromCooling.probeMode,
          mapFrozenStreak: frozenFromCooling.mapFrozenStreak,
          lastMapRecheckAt: recheckMap
            ? now
            : frozenFromCooling.lastMapRecheckAt,
          ...outcome.baselinePatch,
          ...extraBaseline,
          updatedAt: now,
        })
        .where(
          and(
            eq(autoUpdateV2States.friendCode, row.friendCode),
            eq(autoUpdateV2States.updatedAt, row.updatedAt),
          ),
        );

      if (frozenFromCooling.switchedTo) {
        await this.logEvent(
          row.friendCode,
          row.sessionId,
          'mode_switched',
          probeKind,
          { switchedTo: frozenFromCooling.switchedTo },
        );
      }

      if (unchanged.triggerFullEnrich) {
        const merged = await this.enrich.enqueueDirtyDiffs(
          row.friendCode,
          FULL_ENRICH_DIFFS,
          1,
          now,
          true,
        );
        if (merged.length > 0) {
          void this.enrich.tryDispatchNow(row.friendCode, now);
        }
      }
    } catch (err) {
      this.metrics.recordProbe(probeKind, 'error');
      const nextErr = row.probeErrorCount + 1;
      const backoffMs = computeProbeErrorBackoffMs(nextErr);
      await this.pg.db
        .update(autoUpdateV2States)
        .set({
          probeErrorCount: nextErr,
          probeBackoffUntil: new Date(now.getTime() + backoffMs),
          nextProbeAt: new Date(now.getTime() + backoffMs),
          updatedAt: now,
        })
        .where(eq(autoUpdateV2States.friendCode, row.friendCode));
      this.logger.warn(
        `au2 probe failed fc=${row.friendCode} kind=${probeKind} err=${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async runMapAndMaybeRival(
    row: AutoUpdateV2StateRow,
    now: Date,
  ): Promise<{
    hit: boolean;
    mapChanged: boolean;
    rivalChanged: boolean;
    mapOnly: boolean;
    fastDiffs: number[];
    baselinePatch: Partial<AutoUpdateV2StateRow>;
  }> {
    const mapRes = await this.sdgb.getUserMap(
      { cabinetUserId: row.cabinetUserId },
      { prevFingerprint: row.lastMapFingerprint ?? undefined },
    );
    const prevSum = row.lastMapDistanceSum;
    const nextSum =
      typeof mapRes.distanceSum === 'number' ? mapRes.distanceSum : prevSum;
    const mapChanged =
      !mapRes.unchanged &&
      (prevSum === null || nextSum === null ? true : nextSum !== prevSum);
    const baselinePatch: Partial<AutoUpdateV2StateRow> = {
      lastMapFingerprint: mapRes.fingerprint ?? row.lastMapFingerprint,
      lastMapDistanceSum: nextSum ?? row.lastMapDistanceSum,
    };
    if (!mapChanged) {
      return {
        hit: false,
        mapChanged: false,
        rivalChanged: false,
        mapOnly: false,
        fastDiffs: [],
        baselinePatch,
      };
    }
    const rival = await this.runRivalOnly(row, now);
    return {
      hit: true,
      mapChanged: true,
      rivalChanged: rival.rivalChanged,
      mapOnly: !rival.rivalChanged,
      fastDiffs: rival.fastDiffs,
      baselinePatch: { ...baselinePatch, ...rival.baselinePatch },
    };
  }

  private async runRivalOnly(
    row: AutoUpdateV2StateRow,
    now: Date,
  ): Promise<{
    hit: boolean;
    mapChanged: boolean;
    rivalChanged: boolean;
    mapOnly: boolean;
    fastDiffs: number[];
    baselinePatch: Partial<AutoUpdateV2StateRow>;
  }> {
    const rivalRes = await this.sdgb.getRivalHash(
      { cabinetUserId: row.cabinetUserId, callerUid: 0 },
      { prevHash: row.lastRivalHash ?? undefined },
    );
    if (rivalRes.unchanged || !rivalRes.hash) {
      return {
        hit: false,
        mapChanged: false,
        rivalChanged: false,
        mapOnly: false,
        fastDiffs: [],
        baselinePatch: {},
      };
    }
    const baselinePatch: Partial<AutoUpdateV2StateRow> = {
      lastRivalHash: rivalRes.hash,
    };
    if (!Array.isArray(rivalRes.music) || rivalRes.music.length === 0) {
      return {
        hit: true,
        mapChanged: false,
        rivalChanged: false,
        mapOnly: false,
        fastDiffs: [],
        baselinePatch,
      };
    }
    const [owner] = await this.pg.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.friendCode, row.friendCode))
      .limit(1);
    if (!owner) {
      return {
        hit: false,
        mapChanged: false,
        rivalChanged: false,
        mapOnly: false,
        fastDiffs: [],
        baselinePatch,
      };
    }

    const sync = await this.syncService.createFromRivalMusic(
      {
        friendCode: row.friendCode,
        sourceId: `au2:${row.friendCode}:${now.getTime()}`,
        music: rivalRes.music,
        ownerUserId: owner.id,
      },
      { ownerUserId: owner.id },
    );
    if (!sync || sync.changedChartCount <= 0) {
      return {
        hit: false,
        mapChanged: false,
        rivalChanged: false,
        mapOnly: false,
        fastDiffs: [],
        baselinePatch,
      };
    }
    const rawVersion = (sync as { scoreVersion?: unknown }).scoreVersion;
    const scoreVersion =
      typeof rawVersion === 'number' && Number.isFinite(rawVersion)
        ? rawVersion
        : null;
    void this.proberExports
      .ensureAutoExportWake(row.friendCode, scoreVersion)
      .catch(() => undefined);

    const changes: ScoreChangeDraft[] = Array.isArray(sync.changes)
      ? sync.changes
      : [];
    const musicById =
      changes.length > 0 ? await this.loadMusicByIdMap() : new Map();
    const classified = classifyRivalScoreChanges(changes, musicById);
    const fastDiffs = unionSortedDiffs([], classified.fastDiffs);
    if (fastDiffs.length === 0 && changes.length > 0) {
      this.metrics.recordEnrich('fast', 'pruned');
    }

    await this.logEvent(row.friendCode, row.sessionId, 'rival_diff', 'rival', {
      changedChartCount: sync.changedChartCount,
      fastDiffs,
      scoreVersion,
    });
    return {
      hit: true,
      mapChanged: false,
      rivalChanged: true,
      mapOnly: false,
      fastDiffs,
      baselinePatch,
    };
  }

  private async refreshMetricsAndSurge(): Promise<void> {
    const now = new Date();
    const { inSessionCount } = await this.metrics.refreshDbGauges();
    if (!isSurgeMonitorWindow(now)) {
      this.surgeAboveSinceMs = null;
      return;
    }
    if (inSessionCount >= this.config.surgeInSessionThreshold) {
      if (this.surgeAboveSinceMs === null) {
        this.surgeAboveSinceMs = now.getTime();
      } else if (now.getTime() - this.surgeAboveSinceMs >= SURGE_CONFIRM_MS) {
        await this.eventsBus.lockSurgeHolidayUntilMidnight(now);
        this.logger.log(
          `au2 surge hysteresis triggered: in_session=${inSessionCount} >= ${this.config.surgeInSessionThreshold}, locking holiday_weekend until 00:00 CST`,
        );
        this.surgeAboveSinceMs = null;
      }
    } else {
      this.surgeAboveSinceMs = null;
    }
  }

  private async loadRatings(
    friendCodes: string[],
  ): Promise<Map<string, number | null>> {
    const map = new Map<string, number | null>();
    if (friendCodes.length === 0) {
      return map;
    }
    const rows = await this.pg.db
      .select({
        friendCode: users.friendCode,
        rating: sql<
          number | null
        >`(${users.profile}->>'rating')::double precision`,
      })
      .from(users)
      .where(inArray(users.friendCode, friendCodes));
    for (const row of rows) {
      map.set(
        row.friendCode,
        typeof row.rating === 'number' && Number.isFinite(row.rating)
          ? row.rating
          : null,
      );
    }
    return map;
  }

  private async loadMusicByIdMap(): Promise<ReadonlyMap<string, MusicRow>> {
    if (!this.musicService) {
      return new Map();
    }
    try {
      const rows = await this.musicService.findAll();
      const cached = this.musicMapCache.get(rows);
      if (cached) {
        return cached;
      }
      const map = new Map<string, MusicRow>();
      for (const row of rows) {
        map.set(String(row.id), row);
      }
      this.musicMapCache.set(rows, map);
      return map;
    } catch {
      return new Map();
    }
  }

  private async logEvent(
    friendCode: string,
    sessionId: string | null | undefined,
    eventType: string,
    probeKind: 'map' | 'rival' | null,
    payload: Record<string, unknown>,
    latencyMs?: number,
  ): Promise<void> {
    await this.pg.db
      .insert(autoUpdateV2Events)
      .values({
        friendCode,
        sessionId: sessionId ?? null,
        eventType,
        probeKind,
        latencyMs: latencyMs ?? null,
        payload,
      })
      .catch(() => undefined);
  }
}

function toSnapshot(row: AutoUpdateV2StateRow): V2PllSnapshot {
  return {
    state: row.state,
    probeMode: row.probeMode,
    mapFrozenStreak: row.mapFrozenStreak,
    nextProbeAt: row.nextProbeAt,
    lastProbeAt: row.lastProbeAt,
    lastProbeKind: row.lastProbeKind,
    probeErrorCount: row.probeErrorCount,
    probeBackoffUntil: row.probeBackoffUntil,
    sessionId: row.sessionId,
    sessionStartedAt: row.sessionStartedAt,
    lastCreditAt: row.lastCreditAt,
    creditCount: row.creditCount,
    estimatedCreditMs: row.estimatedCreditMs,
    pllPhase: row.pllPhase,
    burstStartedAt: row.burstStartedAt,
    sessionHadMapOnlyCredit: row.sessionHadMapOnlyCredit,
    sessionHadScoreChange: row.sessionHadScoreChange,
    dxnetErrorCount: row.dxnetErrorCount,
    dxnetBackoffUntil: row.dxnetBackoffUntil,
    lastMapRecheckAt: row.lastMapRecheckAt,
    lastFullEnrichAt: row.lastFullEnrichAt,
    lastActivityAt: row.lastActivityAt,
  };
}
