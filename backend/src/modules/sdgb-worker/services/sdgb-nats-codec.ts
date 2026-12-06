import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import {
  sdgbProtoV1,
  type SdgbFailureClass,
  type SdgbJobStage,
  type SdgbSessionCleanupStatus,
  type SdgbWorkerMusicEntry,
  type SdgbWorkerUserMapEntry,
  type SdgbWorkerUserMusicDetail,
} from '@maimai-score-hub/shared';

import { compressZstd, decompressZstd } from './sdgb-zstd';

const VALID_FAILURE_CLASSES = new Set<SdgbFailureClass>([
  'empty_response',
  'network_error',
  'timeout',
  'invalid_response',
  'outcome_unknown',
  'membership_lost',
]);

const VALID_JOB_STAGES = new Set<SdgbJobStage>([
  'queued',
  'qr_auth',
  'preview',
  'login',
  'get_music',
  'logout',
  'cleanup',
  'persist',
]);

const VALID_CLEANUP_STATUSES = new Set<SdgbSessionCleanupStatus>([
  'not_required',
  'pending',
  'succeeded',
  'unconfirmed',
]);

export interface WorkerMetaView {
  workerId: string;
  workerClass: string;
  networkEpoch: number;
  publicIp: string;
}

export function toBigIntOrZero(
  value: number | bigint | null | undefined,
): bigint {
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return BigInt(Math.trunc(value));
  }
  return 0n;
}

export function toWorkerMetaView(
  meta: sdgbProtoV1.WorkerMeta | undefined,
): WorkerMetaView | undefined {
  if (!meta) {
    return undefined;
  }
  return {
    workerId: meta.workerId,
    workerClass: meta.workerClass,
    networkEpoch: Number(meta.networkEpoch),
    publicIp: meta.publicIp,
  };
}

export function toSdgbFailureClass(
  raw: string | undefined | null,
): SdgbFailureClass | null {
  if (!raw) {
    return null;
  }
  return VALID_FAILURE_CLASSES.has(raw as SdgbFailureClass)
    ? (raw as SdgbFailureClass)
    : null;
}

export function toSdgbJobStage(
  raw: string | undefined | null,
): SdgbJobStage | null {
  if (!raw) {
    return null;
  }
  return VALID_JOB_STAGES.has(raw as SdgbJobStage)
    ? (raw as SdgbJobStage)
    : null;
}

export function toSdgbCleanupStatus(
  raw: string | undefined | null,
): SdgbSessionCleanupStatus | null {
  if (!raw) {
    return null;
  }
  return VALID_CLEANUP_STATUSES.has(raw as SdgbSessionCleanupStatus)
    ? (raw as SdgbSessionCleanupStatus)
    : null;
}

export function encodeMusicEntryListZstd(
  entries: readonly SdgbWorkerMusicEntry[],
): Uint8Array {
  if (entries.length === 0) {
    return new Uint8Array();
  }
  const msg = create(sdgbProtoV1.MusicEntryListSchema, {
    entries: entries.map((entry) =>
      create(sdgbProtoV1.MusicEntrySchema, {
        musicId: entry.musicId,
        userRivalMusicDetailList: entry.userRivalMusicDetailList.map((d) =>
          create(sdgbProtoV1.MusicDetailSchema, {
            level: d.level,
            achievement: d.achievement,
            deluxscoreMax: d.deluxscoreMax,
          }),
        ),
        ...(entry.length !== undefined ? { length: entry.length } : {}),
      }),
    ),
  });
  return compressZstd(toBinary(sdgbProtoV1.MusicEntryListSchema, msg));
}

export function decodeMusicEntryListZstd(
  zstdBytes: Uint8Array,
): SdgbWorkerMusicEntry[] {
  if (!zstdBytes || zstdBytes.byteLength === 0) {
    return [];
  }
  const raw = decompressZstd(zstdBytes);
  const decoded = fromBinary(sdgbProtoV1.MusicEntryListSchema, raw);
  return decoded.entries.map((entry) => ({
    musicId: entry.musicId,
    userRivalMusicDetailList: entry.userRivalMusicDetailList.map((d) => ({
      level: d.level,
      achievement: d.achievement,
      deluxscoreMax: d.deluxscoreMax,
    })),
    ...(entry.length !== undefined ? { length: entry.length } : {}),
  }));
}

export function encodeUserMapEntryListZstd(
  entries: readonly SdgbWorkerUserMapEntry[],
): Uint8Array {
  if (entries.length === 0) {
    return new Uint8Array();
  }
  const msg = create(sdgbProtoV1.UserMapEntryListSchema, {
    entries: entries.map((entry) =>
      create(sdgbProtoV1.UserMapEntrySchema, {
        mapId: entry.mapId,
        distance: entry.distance,
        ...(entry.isLock !== undefined ? { isLock: entry.isLock } : {}),
        ...(entry.isClear !== undefined ? { isClear: entry.isClear } : {}),
        ...(entry.isComplete !== undefined
          ? { isComplete: entry.isComplete }
          : {}),
        ...(entry.unlockFlag !== undefined
          ? { unlockFlag: entry.unlockFlag }
          : {}),
      }),
    ),
  });
  return compressZstd(toBinary(sdgbProtoV1.UserMapEntryListSchema, msg));
}

export function decodeUserMapEntryListZstd(
  zstdBytes: Uint8Array,
): SdgbWorkerUserMapEntry[] {
  if (!zstdBytes || zstdBytes.byteLength === 0) {
    return [];
  }
  const raw = decompressZstd(zstdBytes);
  const decoded = fromBinary(sdgbProtoV1.UserMapEntryListSchema, raw);
  return decoded.entries.map((entry) => ({
    mapId: entry.mapId,
    distance: entry.distance,
    ...(entry.isLock !== undefined ? { isLock: entry.isLock } : {}),
    ...(entry.isClear !== undefined ? { isClear: entry.isClear } : {}),
    ...(entry.isComplete !== undefined ? { isComplete: entry.isComplete } : {}),
    ...(entry.unlockFlag !== undefined ? { unlockFlag: entry.unlockFlag } : {}),
  }));
}

export function encodeUserMusicDetailListZstd(
  entries: readonly SdgbWorkerUserMusicDetail[],
): Uint8Array {
  if (entries.length === 0) {
    return new Uint8Array();
  }
  const msg = create(sdgbProtoV1.UserMusicDetailListSchema, {
    entries: entries.map((entry) =>
      create(sdgbProtoV1.UserMusicDetailSchema, {
        musicId: entry.musicId,
        level: entry.level,
        playCount: entry.playCount,
        achievement: entry.achievement,
        comboStatus: entry.comboStatus,
        syncStatus: entry.syncStatus,
        deluxscoreMax: entry.deluxscoreMax,
        scoreRank: entry.scoreRank,
        ...(entry.extNum1 !== undefined ? { extNum1: entry.extNum1 } : {}),
        ...(entry.extNum2 !== undefined ? { extNum2: entry.extNum2 } : {}),
      }),
    ),
  });
  return compressZstd(toBinary(sdgbProtoV1.UserMusicDetailListSchema, msg));
}

export function decodeUserMusicDetailListZstd(
  zstdBytes: Uint8Array,
): SdgbWorkerUserMusicDetail[] {
  if (!zstdBytes || zstdBytes.byteLength === 0) {
    return [];
  }
  const raw = decompressZstd(zstdBytes);
  const decoded = fromBinary(sdgbProtoV1.UserMusicDetailListSchema, raw);
  return decoded.entries.map((entry) => ({
    musicId: entry.musicId,
    level: entry.level,
    playCount: entry.playCount,
    achievement: entry.achievement,
    comboStatus: entry.comboStatus,
    syncStatus: entry.syncStatus,
    deluxscoreMax: entry.deluxscoreMax,
    scoreRank: entry.scoreRank,
    ...(entry.extNum1 !== undefined ? { extNum1: entry.extNum1 } : {}),
    ...(entry.extNum2 !== undefined ? { extNum2: entry.extNum2 } : {}),
  }));
}
