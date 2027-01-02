import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import {
  sdgbProtoV1,
  type SdgbFailureClass,
  type SdgbWorkerMusicEntry,
  type SdgbWorkerUserMapEntry,
} from '@maimai-score-hub/shared';

import { RedisService } from '../../../common/redis/redis.service';
import { SdgbNatsClientService } from './sdgb-nats-client.service';
import {
  decodeMusicEntryListZstd,
  decodeUserMapEntryListZstd,
  toBigIntOrZero,
  toSdgbFailureClass,
  toWorkerMetaView,
  type WorkerMetaView,
} from './sdgb-nats-codec';

export type SdgbProbeKind = 'rival_hash' | 'user_map';
export type SdgbProbePriority = 'playing' | 'normal';

export const SDGB_PROBE_PULL_SUBJECT = 'sdgb.probe.pull';
export const SDGB_PROBE_REPORT_SUBJECT = 'sdgb.probe.report';
export const SDGB_PROBE_DISPATCHER_QUEUE = 'sdgb-dispatcher';

export const SDGB_PROBE_PLAYING_ZSET_KEY = 'sdgb:probe:playing';
export const SDGB_PROBE_NORMAL_ZSET_KEY = 'sdgb:probe:normal';
export const SDGB_PROBE_META_HASH_KEY = 'sdgb:probe:meta';

const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_MAX_PULL_LIMIT = 50;
const DEFAULT_POLL_AFTER_MS = 1_500;
const DEFAULT_PLAYING_INTERVAL_MS = 3 * 60 * 1000;
const DEFAULT_NORMAL_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_BACKOFF_BASE_MS = 60_000;
const DEFAULT_BACKOFF_MAX_MS = 60 * 60 * 1000;
const MAX_RECENT_REPORTS = 50;

/**
 * Atomically claims up to ARGV[2] due members (score <= nowMs) across the
 * playing (high priority) and normal ZSETs, bumping each claimed member's
 * score to nowMs + leaseMs. Returns a flat array [member, priority, ...].
 */
export const SDGB_PROBE_CLAIM_LUA = `
local playing_key = KEYS[1]
local normal_key = KEYS[2]
local now_ms = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local lease_ms = tonumber(ARGV[3])
local lease_until = now_ms + lease_ms

local result = {}
local seen = {}
local count = 0

local p_items = redis.call('ZRANGEBYSCORE', playing_key, '-inf', now_ms, 'LIMIT', 0, limit)
for _, member in ipairs(p_items) do
  redis.call('ZADD', playing_key, lease_until, member)
  seen[member] = true
  count = count + 1
  result[#result + 1] = member
  result[#result + 1] = 'playing'
end

local remaining = limit - count
if remaining > 0 then
  local n_items = redis.call('ZRANGEBYSCORE', normal_key, '-inf', now_ms, 'LIMIT', 0, remaining + count)
  for _, member in ipairs(n_items) do
    if count >= limit then
      break
    end
    if not seen[member] then
      redis.call('ZADD', normal_key, lease_until, member)
      seen[member] = true
      count = count + 1
      result[#result + 1] = member
      result[#result + 1] = 'normal'
    end
  end
end

return result
`;

export interface ProbeTargetMetadata {
  kind: SdgbProbeKind;
  cabinetUserId: number;
  callerUid?: number;
  prevHash?: string;
  targetId?: string;
  priority: SdgbProbePriority;
  nextIntervalMs?: number;
  errorCount?: number;
}

export interface EnqueueProbeTargetInput {
  kind: SdgbProbeKind;
  cabinetUserId: number;
  callerUid?: number;
  prevHash?: string;
  targetId?: string;
  priority?: SdgbProbePriority;
  dueAtMs?: number;
  nextIntervalMs?: number;
}

export interface DecodedProbeChangeEvent {
  workerId: string;
  workerClass: string;
  workerMeta?: WorkerMetaView;
  kind: SdgbProbeKind;
  cabinetUserId: number;
  targetId: string;
  newHash: string;
  itemCount: number;
  distanceSum: number;
  durationMs: number;
  music?: SdgbWorkerMusicEntry[];
  maps?: SdgbWorkerUserMapEntry[];
}

export type ProbeChangedHandler = (
  event: DecodedProbeChangeEvent,
) => Promise<void> | void;

export interface ProbeReportSummaryEntry {
  ts: string;
  workerId: string;
  kind: string;
  cabinetUserId: number;
  targetId: string;
  unchanged: boolean;
  newHash: string;
  itemCount: number;
  distanceSum: number;
  durationMs: number;
  errorCode: string | null;
  failureClass: SdgbFailureClass | null;
  errorMessage: string | null;
}

export interface ProbeQueueStatsView {
  playingZsetKey: string;
  normalZsetKey: string;
  metaHashKey: string;
  playingCount: number;
  normalCount: number;
  pullRequests: number;
  targetsLeased: number;
  reportRequests: number;
  reportUnchanged: number;
  reportChanged: number;
  reportErrors: number;
  recentReports: ProbeReportSummaryEntry[];
}

@Injectable()
export class SdgbProbeQueueService implements OnModuleInit {
  private readonly logger = new Logger(SdgbProbeQueueService.name);
  readonly playingKey: string;
  readonly normalKey: string;
  readonly metaKey: string;
  private readonly leaseMs: number;
  private readonly pollAfterMs: number;
  private readonly playingIntervalMs: number;
  private readonly normalIntervalMs: number;
  private readonly handlers: ProbeChangedHandler[] = [];

  private pullRequests = 0;
  private targetsLeased = 0;
  private reportRequests = 0;
  private reportUnchanged = 0;
  private reportChanged = 0;
  private reportErrors = 0;
  private readonly recentReports: ProbeReportSummaryEntry[] = [];

  constructor(
    private readonly redis: RedisService,
    private readonly nats: SdgbNatsClientService,
    config: ConfigService,
  ) {
    const keyPrefix = config.get<string>('SDGB_PROBE_KEY_PREFIX', '');
    this.playingKey = `${keyPrefix}${SDGB_PROBE_PLAYING_ZSET_KEY}`;
    this.normalKey = `${keyPrefix}${SDGB_PROBE_NORMAL_ZSET_KEY}`;
    this.metaKey = `${keyPrefix}${SDGB_PROBE_META_HASH_KEY}`;
    this.leaseMs = positiveInt(config, 'SDGB_PROBE_LEASE_MS', DEFAULT_LEASE_MS);
    this.pollAfterMs = positiveInt(
      config,
      'SDGB_PROBE_POLL_AFTER_MS',
      DEFAULT_POLL_AFTER_MS,
    );
    this.playingIntervalMs = positiveInt(
      config,
      'SDGB_PROBE_PLAYING_INTERVAL_MS',
      DEFAULT_PLAYING_INTERVAL_MS,
    );
    this.normalIntervalMs = positiveInt(
      config,
      'SDGB_PROBE_NORMAL_INTERVAL_MS',
      DEFAULT_NORMAL_INTERVAL_MS,
    );
  }

  onModuleInit(): void {
    if (process.env.PROCESS_ROLE === 'scheduler') {
      return;
    }
    this.nats.queueSubscribe(
      SDGB_PROBE_PULL_SUBJECT,
      SDGB_PROBE_DISPATCHER_QUEUE,
      (msg) => this.handleRawPullMessage(msg.data),
    );
    this.nats.queueSubscribe(
      SDGB_PROBE_REPORT_SUBJECT,
      SDGB_PROBE_DISPATCHER_QUEUE,
      (msg) => this.handleRawReportMessage(msg.data),
    );
  }

  registerChangedHandler(handler: ProbeChangedHandler): void {
    this.handlers.push(handler);
  }

  memberKey(
    kind: SdgbProbeKind,
    cabinetUserId: number,
    targetId?: string,
  ): string {
    return targetId && targetId.trim().length > 0
      ? targetId.trim()
      : `${kind}:${cabinetUserId}`;
  }

  async enqueueTarget(
    input: EnqueueProbeTargetInput,
  ): Promise<{ member: string; zsetKey: string; dueAtMs: number }> {
    const priority: SdgbProbePriority = input.priority ?? 'normal';
    const member = this.memberKey(
      input.kind,
      input.cabinetUserId,
      input.targetId,
    );
    const dueAtMs = input.dueAtMs ?? Date.now();
    const meta: ProbeTargetMetadata = {
      kind: input.kind,
      cabinetUserId: input.cabinetUserId,
      ...(input.callerUid ? { callerUid: input.callerUid } : {}),
      prevHash: input.prevHash ?? '',
      targetId: member,
      priority,
      ...(input.nextIntervalMs ? { nextIntervalMs: input.nextIntervalMs } : {}),
      errorCount: 0,
    };

    const targetZset =
      priority === 'playing' ? this.playingKey : this.normalKey;
    const otherZset = priority === 'playing' ? this.normalKey : this.playingKey;
    await Promise.all([
      this.redis.hSet(this.metaKey, member, JSON.stringify(meta)),
      this.redis.zAdd(targetZset, [{ score: dueAtMs, value: member }]),
      this.redis.zRem(otherZset, member),
    ]);
    return { member, zsetKey: targetZset, dueAtMs };
  }

  async removeTarget(member: string): Promise<void> {
    await Promise.all([
      this.redis.zRem(this.playingKey, member),
      this.redis.zRem(this.normalKey, member),
      this.redis.hDel(this.metaKey, member),
    ]);
  }

  async handleRawPullMessage(reqBytes: Uint8Array): Promise<Uint8Array> {
    const req = fromBinary(sdgbProtoV1.ProbePullReqSchema, reqBytes);
    const resp = await this.handlePull(req);
    return toBinary(sdgbProtoV1.ProbePullRespSchema, resp);
  }

  async handlePull(
    req: sdgbProtoV1.ProbePullReq,
    nowMs = Date.now(),
  ): Promise<sdgbProtoV1.ProbePullResp> {
    this.pullRequests += 1;
    const limit = Math.max(
      1,
      Math.min(req.limit || 10, DEFAULT_MAX_PULL_LIMIT),
    );
    const claimedRaw = await this.redis.evalScript<unknown>(
      SDGB_PROBE_CLAIM_LUA,
      [this.playingKey, this.normalKey],
      [String(nowMs), String(limit), String(this.leaseMs)],
    );
    const flat = Array.isArray(claimedRaw) ? claimedRaw.map(String) : [];
    const claimedMembers: Array<{
      member: string;
      priority: SdgbProbePriority;
    }> = [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
      claimedMembers.push({
        member: flat[i],
        priority: flat[i + 1] === 'playing' ? 'playing' : 'normal',
      });
    }

    if (claimedMembers.length === 0) {
      return create(sdgbProtoV1.ProbePullRespSchema, {
        targets: [],
        pollAfterMs: this.pollAfterMs,
      });
    }

    const rawMetas = await this.redis.hmGet(
      this.metaKey,
      claimedMembers.map((c) => c.member),
    );
    const targets: sdgbProtoV1.ProbeTarget[] = [];
    for (let i = 0; i < claimedMembers.length; i += 1) {
      const target = this.buildProbeTarget(
        claimedMembers[i].member,
        rawMetas[i] ?? null,
      );
      if (target) {
        targets.push(target);
      }
    }

    this.targetsLeased += targets.length;
    return create(sdgbProtoV1.ProbePullRespSchema, {
      targets,
      pollAfterMs: targets.length === 0 ? this.pollAfterMs : 0,
    });
  }

  async handleRawReportMessage(reqBytes: Uint8Array): Promise<Uint8Array> {
    const req = fromBinary(sdgbProtoV1.ProbeReportReqSchema, reqBytes);
    const resp = await this.handleReport(req);
    return toBinary(sdgbProtoV1.ProbeReportRespSchema, resp);
  }

  async handleReport(
    req: sdgbProtoV1.ProbeReportReq,
    nowMs = Date.now(),
  ): Promise<sdgbProtoV1.ProbeReportResp> {
    this.reportRequests += 1;
    let acceptedCount = 0;

    for (const item of req.items) {
      try {
        await this.processReportItem(req, item, nowMs);
        acceptedCount += 1;
      } catch (err) {
        this.logger.warn(
          `Failed to process probe report item target=${item.targetId} uid=${String(item.cabinetUserId)}: ${errorMessage(err)}`,
        );
      }
    }

    return create(sdgbProtoV1.ProbeReportRespSchema, {
      ok: true,
      acceptedCount,
    });
  }

  async getStats(): Promise<ProbeQueueStatsView> {
    const [playingCount, normalCount] = await Promise.all([
      this.redis.zCard(this.playingKey),
      this.redis.zCard(this.normalKey),
    ]);
    return {
      playingZsetKey: this.playingKey,
      normalZsetKey: this.normalKey,
      metaHashKey: this.metaKey,
      playingCount,
      normalCount,
      pullRequests: this.pullRequests,
      targetsLeased: this.targetsLeased,
      reportRequests: this.reportRequests,
      reportUnchanged: this.reportUnchanged,
      reportChanged: this.reportChanged,
      reportErrors: this.reportErrors,
      recentReports: [...this.recentReports],
    };
  }

  private async processReportItem(
    req: sdgbProtoV1.ProbeReportReq,
    item: sdgbProtoV1.ProbeItemResult,
    nowMs: number,
  ): Promise<void> {
    const kind: SdgbProbeKind =
      item.kind === 'user_map' ? 'user_map' : 'rival_hash';
    const uid = Number(item.cabinetUserId);
    const member = this.memberKey(kind, uid, item.targetId);
    const existingMeta = await this.loadMeta(member, kind, uid);
    const hasErr = Boolean(item.err && (item.err.code || item.err.message));

    if (hasErr && item.err) {
      await this.handleItemError(req, item, member, existingMeta, nowMs);
      return;
    }

    if (item.unchanged) {
      await this.handleItemUnchanged(req, item, member, existingMeta, nowMs);
      return;
    }

    await this.handleItemChanged(
      req,
      item,
      kind,
      uid,
      member,
      existingMeta,
      nowMs,
    );
  }

  private async handleItemError(
    req: sdgbProtoV1.ProbeReportReq,
    item: sdgbProtoV1.ProbeItemResult,
    member: string,
    meta: ProbeTargetMetadata,
    nowMs: number,
  ): Promise<void> {
    this.reportErrors += 1;
    const err = item.err!;
    const failureClass = toSdgbFailureClass(err.failureClass);
    const nextErrorCount = (meta.errorCount ?? 0) + 1;
    const backoffMs = Math.min(
      DEFAULT_BACKOFF_MAX_MS,
      DEFAULT_BACKOFF_BASE_MS * Math.pow(2, Math.min(nextErrorCount - 1, 8)),
    );
    const zsetKey =
      meta.priority === 'playing' ? this.playingKey : this.normalKey;

    await Promise.all([
      this.redis.zAdd(zsetKey, [{ score: nowMs + backoffMs, value: member }]),
      this.redis.hSet(
        this.metaKey,
        member,
        JSON.stringify({ ...meta, errorCount: nextErrorCount }),
      ),
    ]);

    this.logger.warn(
      `Probe report error worker=${req.workerId} kind=${item.kind} uid=${String(item.cabinetUserId)} code=${err.code} class=${err.failureClass} backoffMs=${backoffMs}: ${err.message}`,
    );
    this.recordRecent({
      ts: new Date(nowMs).toISOString(),
      workerId: req.workerId,
      kind: item.kind,
      cabinetUserId: Number(item.cabinetUserId),
      targetId: member,
      unchanged: false,
      newHash: item.newHash,
      itemCount: item.itemCount,
      distanceSum: Number(item.distanceSum),
      durationMs: item.durationMs,
      errorCode: err.code || 'PROBE_ERROR',
      failureClass,
      errorMessage: err.message || err.code || 'probe failed',
    });
  }

  private async handleItemUnchanged(
    req: sdgbProtoV1.ProbeReportReq,
    item: sdgbProtoV1.ProbeItemResult,
    member: string,
    meta: ProbeTargetMetadata,
    nowMs: number,
  ): Promise<void> {
    this.reportUnchanged += 1;
    const intervalMs =
      meta.nextIntervalMs ??
      (meta.priority === 'playing'
        ? this.playingIntervalMs
        : this.normalIntervalMs);
    const zsetKey =
      meta.priority === 'playing' ? this.playingKey : this.normalKey;

    // Hot path: unchanged probe updates ONLY Redis ZSET score (0 DB writes).
    await this.redis.zAdd(zsetKey, [
      { score: nowMs + intervalMs, value: member },
    ]);
    if ((meta.errorCount ?? 0) > 0) {
      await this.redis.hSet(
        this.metaKey,
        member,
        JSON.stringify({ ...meta, errorCount: 0 }),
      );
    }

    this.recordRecent({
      ts: new Date(nowMs).toISOString(),
      workerId: req.workerId,
      kind: item.kind,
      cabinetUserId: Number(item.cabinetUserId),
      targetId: member,
      unchanged: true,
      newHash: item.newHash || meta.prevHash || '',
      itemCount: item.itemCount,
      distanceSum: Number(item.distanceSum),
      durationMs: item.durationMs,
      errorCode: null,
      failureClass: null,
      errorMessage: null,
    });
  }

  private async handleItemChanged(
    req: sdgbProtoV1.ProbeReportReq,
    item: sdgbProtoV1.ProbeItemResult,
    kind: SdgbProbeKind,
    uid: number,
    member: string,
    meta: ProbeTargetMetadata,
    nowMs: number,
  ): Promise<void> {
    this.reportChanged += 1;
    const music =
      kind === 'rival_hash'
        ? decodeMusicEntryListZstd(item.payloadZstd)
        : undefined;
    const maps =
      kind === 'user_map'
        ? decodeUserMapEntryListZstd(item.payloadZstd)
        : undefined;

    const updatedMeta: ProbeTargetMetadata = {
      ...meta,
      prevHash: item.newHash || meta.prevHash || '',
      priority: 'playing',
      errorCount: 0,
    };
    const nextAtMs = nowMs + (meta.nextIntervalMs ?? this.playingIntervalMs);

    await Promise.all([
      this.redis.hSet(this.metaKey, member, JSON.stringify(updatedMeta)),
      this.redis.zAdd(this.playingKey, [{ score: nextAtMs, value: member }]),
      this.redis.zRem(this.normalKey, member),
    ]);

    const event: DecodedProbeChangeEvent = {
      workerId: req.workerId,
      workerClass: req.workerClass,
      workerMeta: toWorkerMetaView(req.workerMeta),
      kind,
      cabinetUserId: uid,
      targetId: member,
      newHash: item.newHash,
      itemCount: item.itemCount || (music?.length ?? maps?.length ?? 0),
      distanceSum: Number(item.distanceSum),
      durationMs: item.durationMs,
      ...(music ? { music } : {}),
      ...(maps ? { maps } : {}),
    };

    for (const handler of this.handlers) {
      await handler(event);
    }

    this.recordRecent({
      ts: new Date(nowMs).toISOString(),
      workerId: req.workerId,
      kind,
      cabinetUserId: uid,
      targetId: member,
      unchanged: false,
      newHash: item.newHash,
      itemCount: event.itemCount,
      distanceSum: event.distanceSum,
      durationMs: item.durationMs,
      errorCode: null,
      failureClass: null,
      errorMessage: null,
    });
  }

  private async loadMeta(
    member: string,
    kind: SdgbProbeKind,
    cabinetUserId: number,
  ): Promise<ProbeTargetMetadata> {
    const raw = await this.redis.hGet(this.metaKey, member);
    if (raw) {
      try {
        return JSON.parse(raw) as ProbeTargetMetadata;
      } catch {
        // Fall through to default metadata.
      }
    }
    return {
      kind,
      cabinetUserId,
      targetId: member,
      prevHash: '',
      priority: 'normal',
      errorCount: 0,
    };
  }

  private buildProbeTarget(
    member: string,
    rawMeta: string | null,
  ): sdgbProtoV1.ProbeTarget | null {
    if (rawMeta) {
      try {
        const meta = JSON.parse(rawMeta) as ProbeTargetMetadata;
        return create(sdgbProtoV1.ProbeTargetSchema, {
          kind: meta.kind,
          cabinetUserId: toBigIntOrZero(meta.cabinetUserId),
          callerUid: toBigIntOrZero(meta.callerUid),
          prevHash: meta.prevHash ?? '',
          targetId: meta.targetId ?? member,
        });
      } catch {
        // Fall back to parsing raw member string.
      }
    }
    const match = /^(rival_hash|user_map):(\d+)$/.exec(member);
    if (!match) {
      this.logger.warn(`Skipping unparseable probe ZSET member: ${member}`);
      return null;
    }
    return create(sdgbProtoV1.ProbeTargetSchema, {
      kind: match[1],
      cabinetUserId: BigInt(match[2]),
      callerUid: 0n,
      prevHash: '',
      targetId: member,
    });
  }

  private recordRecent(entry: ProbeReportSummaryEntry): void {
    this.recentReports.unshift(entry);
    if (this.recentReports.length > MAX_RECENT_REPORTS) {
      this.recentReports.length = MAX_RECENT_REPORTS;
    }
  }
}

function positiveInt(
  config: ConfigService,
  key: string,
  fallback: number,
): number {
  const raw = Number(config.get<string | number>(key));
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : fallback;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
