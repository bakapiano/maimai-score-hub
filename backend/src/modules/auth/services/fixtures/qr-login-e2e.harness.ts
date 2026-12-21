import { create, fromBinary, toBinary } from '@bufbuild/protobuf';
import {
  sdgbProtoV1,
  type SdgbWorkerMusicEntry,
} from '@maimai-score-hub/shared';

import { WorkerBotStatusController } from '../../../../api/workers/worker-bots.controller';
import { musics, qrLoginAttempts, users } from '../../../../common/pg/schema';
import type { BotFriendRow } from '../../../bots/services/bot-friend-snapshot.service';
import type { ChartPayload } from '../../../music/music.types';
import { SdgbJobDispatcher } from '../../../sdgb-worker/services/sdgb-job.dispatcher';
import { encodeMusicEntryListZstd } from '../../../sdgb-worker/services/sdgb-nats-codec';
import { SdgbNatsRpcService } from '../../../sdgb-worker/services/sdgb-nats-rpc.service';
import type { QrLoginAttemptEntity } from '../../auth.types';
import { CabinetIdentityMatcherService } from '../cabinet-identity-matcher.service';
import { QrLoginService } from '../qr-login.service';

export interface InMemoryUser {
  _id: string;
  id: string;
  friendCode: string;
  cabinetUserId: number | null;
  profile: Record<string, unknown> | null;
}

interface InMemoryJob {
  id: string;
  attemptId: string;
  status: 'queued' | 'processing' | 'completed' | 'failed';
  botUserFriendCode: string | null;
  cabinetFriendshipStatus: 'pending' | 'running' | 'ready' | 'failed';
  result: { friendsUpdatedAt?: string } | null;
  error: string | null;
  updatedAt: string;
}

export interface SimulatedSdgbPreview {
  cabinetUserId: number;
  rivalName: string;
  playerRating?: number;
  totalAwake?: number;
  lastRomVersion?: string;
  lastDataVersion?: string;
  music?: SdgbWorkerMusicEntry[];
  hash?: string;
  legacyWorker?: boolean;
}

export interface CatalogEntry {
  id: string;
  type: string;
  isNew: boolean | null;
  charts: ChartPayload[];
}

function extractMatchingAttemptId(
  whereExpr: unknown,
  attemptRows: Map<string, QrLoginAttemptEntity>,
): string | null {
  const seen = new WeakSet<object>();
  const stack: unknown[] = [whereExpr];
  while (stack.length > 0) {
    const node = stack.pop();
    if (typeof node === 'string') {
      if (attemptRows.has(node)) {
        return node;
      }
      continue;
    }
    if (!node || typeof node !== 'object' || seen.has(node)) {
      continue;
    }
    seen.add(node);
    if (Array.isArray(node)) {
      stack.push(...(node as unknown[]));
    } else {
      stack.push(...Object.values(node as Record<string, unknown>));
    }
  }
  return null;
}

function makeSimulatedNats(
  qrRegistry: Map<string, SimulatedSdgbPreview>,
  capturedScanRequests: sdgbProtoV1.ScanQrReq[],
  capturedAddRivals: Array<{
    botCabinetUserId: number;
    targetCabinetUserId: number;
  }>,
) {
  return {
    isNatsEnabled: jest.fn().mockReturnValue(true),
    request: jest.fn((subject: string, payload: Uint8Array) => {
      if (subject.endsWith('.scan_qr')) {
        const req = fromBinary(sdgbProtoV1.ScanQrReqSchema, payload);
        capturedScanRequests.push(req);
        const entry = qrRegistry.get(req.qrCode);
        if (!entry) {
          const errResp = create(sdgbProtoV1.ScanQrRespSchema, {
            err: create(sdgbProtoV1.RpcErrorSchema, {
              code: 'QR_EXPIRED',
              message: 'QR_EXPIRED',
            }),
          });
          return Promise.resolve({
            subject: '_INBOX.scan_err',
            data: toBinary(sdgbProtoV1.ScanQrRespSchema, errResp),
          });
        }

        const includeMusic =
          entry.legacyWorker === true || req.skipMusic !== true;
        const music = includeMusic ? (entry.music ?? []) : [];
        const resp = create(sdgbProtoV1.ScanQrRespSchema, {
          cabinetUserId: BigInt(entry.cabinetUserId),
          rivalName: entry.rivalName,
          hash: entry.hash ?? (includeMusic ? 'hash-1' : ''),
          musicZstd: encodeMusicEntryListZstd(music),
          musicCount: music.length,
          ...(!entry.legacyWorker && entry.playerRating !== undefined
            ? { playerRating: entry.playerRating }
            : {}),
          ...(!entry.legacyWorker && entry.totalAwake !== undefined
            ? { totalAwake: entry.totalAwake }
            : {}),
          ...(!entry.legacyWorker && entry.lastRomVersion !== undefined
            ? { lastRomVersion: entry.lastRomVersion }
            : {}),
          ...(!entry.legacyWorker && entry.lastDataVersion !== undefined
            ? { lastDataVersion: entry.lastDataVersion }
            : {}),
        });
        return Promise.resolve({
          subject: '_INBOX.scan_ok',
          data: toBinary(sdgbProtoV1.ScanQrRespSchema, resp),
        });
      }

      if (subject.endsWith('.add_rival')) {
        const req = fromBinary(sdgbProtoV1.AddRivalReqSchema, payload);
        capturedAddRivals.push({
          botCabinetUserId: Number(req.botCabinetUserId),
          targetCabinetUserId: Number(req.targetCabinetUserId),
        });
        const resp = create(sdgbProtoV1.AddRivalRespSchema, {
          returnCode1: 1,
          returnCode2: 0,
        });
        return Promise.resolve({
          subject: '_INBOX.add_rival_ok',
          data: toBinary(sdgbProtoV1.AddRivalRespSchema, resp),
        });
      }

      return Promise.reject(new Error(`Unexpected NATS subject: ${subject}`));
    }),
    subscribe: jest.fn(),
  };
}

function makeInMemoryPg(
  catalog: CatalogEntry[],
  userRows: Map<string, InMemoryUser>,
  attemptRows: Map<string, QrLoginAttemptEntity>,
) {
  let currentAttemptId: string | null = null;

  return {
    db: {
      select: jest.fn(() => ({
        from: jest.fn((table: unknown) => {
          if (table === musics) {
            return Promise.resolve(catalog);
          }
          if (table === users) {
            return {
              where: jest.fn(() => {
                const active = currentAttemptId
                  ? attemptRows.get(currentAttemptId)
                  : [...attemptRows.values()].at(-1);
                const targetCabinetUid = active?.cabinetUserId ?? -1;
                const rows = [...userRows.values()]
                  .filter(
                    (u) =>
                      u.cabinetUserId !== null &&
                      u.cabinetUserId !== targetCabinetUid,
                  )
                  .map((u) => ({ friendCode: u.friendCode }));
                return Promise.resolve(rows);
              }),
            };
          }
          if (table === qrLoginAttempts) {
            return {
              where: jest.fn((whereExpr: unknown) => {
                const matchedId = extractMatchingAttemptId(
                  whereExpr,
                  attemptRows,
                );
                if (matchedId) {
                  currentAttemptId = matchedId;
                }
                const rows = matchedId
                  ? [attemptRows.get(matchedId)!].filter(Boolean)
                  : [...attemptRows.values()];
                return {
                  limit: jest.fn(() => Promise.resolve(rows.slice(0, 1))),
                  orderBy: jest.fn(() => ({
                    limit: jest.fn(() => Promise.resolve(rows)),
                  })),
                };
              }),
            };
          }
          return {
            where: jest.fn(() => ({
              limit: jest.fn().mockResolvedValue([]),
            })),
          };
        }),
      })),
      insert: jest.fn((table: unknown) => ({
        values: jest.fn((val: Record<string, unknown>) => {
          if (table === qrLoginAttempts) {
            const now = new Date();
            const row = {
              expectedAwakeningCount: null,
              ratingSource: null,
              beforeFriendCodes: null,
              createdAt: now,
              updatedAt: now,
              ...val,
            } as QrLoginAttemptEntity;
            attemptRows.set(row.id, row);
            currentAttemptId = row.id;
          }
          return Promise.resolve(undefined);
        }),
      })),
      update: jest.fn((table: unknown) => ({
        set: jest.fn((patch: Record<string, unknown>) => ({
          where: jest.fn((whereExpr: unknown) => {
            if (table === qrLoginAttempts) {
              const id =
                extractMatchingAttemptId(whereExpr, attemptRows) ??
                currentAttemptId;
              if (id && attemptRows.has(id)) {
                const existing = attemptRows.get(id)!;
                const active = [
                  'pending',
                  'adding_rival',
                  'waiting_snapshot',
                ].includes(existing.status);
                if (active) {
                  attemptRows.set(id, {
                    ...existing,
                    ...patch,
                    updatedAt: new Date(),
                  });
                }
              }
            }
            return Promise.resolve(undefined);
          }),
        })),
      })),
    },
  };
}

function makeInMemoryUsersService(userRows: Map<string, InMemoryUser>) {
  let userSeq = 1;
  return {
    findByCabinetUserId: jest.fn((cabinetUserId: number) => {
      for (const u of userRows.values()) {
        if (u.cabinetUserId === cabinetUserId) {
          return Promise.resolve({ ...u });
        }
      }
      return Promise.resolve(null);
    }),
    findByFriendCode: jest.fn((friendCode: string) => {
      const u = userRows.get(friendCode);
      return Promise.resolve(u ? { ...u } : null);
    }),
    findOrCreateByFriendCode: jest.fn(
      (input: {
        friendCode: string;
        cabinetUserId?: number | null;
        profile?: Record<string, unknown> | null;
      }) => {
        const existing = userRows.get(input.friendCode);
        if (existing) {
          return Promise.resolve({ user: { ...existing }, created: false });
        }
        const id = `507f1f77bcf86cd7994390${String(userSeq++).padStart(2, '0')}`;
        const created: InMemoryUser = {
          _id: id,
          id,
          friendCode: input.friendCode,
          cabinetUserId: input.cabinetUserId ?? null,
          profile: input.profile ?? null,
        };
        userRows.set(input.friendCode, created);
        return Promise.resolve({ user: { ...created }, created: true });
      },
    ),
    bindCabinetUserIdIfUnbound: jest.fn((id: string, cabinetUserId: number) => {
      for (const u of userRows.values()) {
        if (u._id === id) {
          if (u.cabinetUserId === null) {
            u.cabinetUserId = cabinetUserId;
            return Promise.resolve(true);
          }
          return Promise.resolve(u.cabinetUserId === cabinetUserId);
        }
      }
      return Promise.resolve(false);
    }),
    update: jest.fn(
      (id: string, patch: { profile?: Record<string, unknown> | null }) => {
        for (const u of userRows.values()) {
          if (u._id === id) {
            if ('profile' in patch) {
              u.profile = patch.profile ?? null;
            }
            return Promise.resolve({ ...u });
          }
        }
        return Promise.reject(new Error('User not found'));
      },
    ),
    updateLastActiveAt: jest.fn().mockResolvedValue(undefined),
    patchProfilesFromFriendList: jest
      .fn()
      .mockResolvedValue({ matched: 0, modified: 0 }),
  };
}

function makeBotAndJobServices(
  botFriendCode: string,
  botCabinetUserId: number,
  botSnapshots: Map<string, { friends: BotFriendRow[]; updatedAt: Date }>,
  jobRows: Map<string, InMemoryJob>,
) {
  const botFriendSnapshotService = {
    report: jest.fn(
      (
        botFc: string,
        friends: BotFriendRow[],
        updatedAt: Date = new Date(),
      ) => {
        const prev = botSnapshots.get(botFc);
        if (prev && updatedAt.getTime() < prev.updatedAt.getTime()) {
          return Promise.resolve(false);
        }
        botSnapshots.set(botFc, { friends: [...friends], updatedAt });
        return Promise.resolve(true);
      },
    ),
    get: jest.fn((botFc: string) => {
      const snap = botSnapshots.get(botFc);
      if (!snap) {
        return Promise.resolve(null);
      }
      return Promise.resolve({
        botFriendCode: botFc,
        friends: snap.friends,
        updatedAt: snap.updatedAt,
      });
    }),
  };

  const botStatusService = {
    report: jest.fn().mockResolvedValue(undefined),
    pickAvailableCabinetBot: jest.fn().mockResolvedValue({
      friendCode: botFriendCode,
      cabinetUserId: botCabinetUserId,
    }),
  };

  const jobService = {
    createIdentityResolution: jest.fn(
      (input: { jobId: string; attemptId: string }) => {
        jobRows.set(input.jobId, {
          id: input.jobId,
          attemptId: input.attemptId,
          status: 'queued',
          botUserFriendCode: null,
          cabinetFriendshipStatus: 'pending',
          result: null,
          error: null,
          updatedAt: new Date().toISOString(),
        });
        return Promise.resolve({ jobId: input.jobId });
      },
    ),
    getWorker: jest.fn((jobId: string) => {
      const j = jobRows.get(jobId);
      return j
        ? Promise.resolve(j)
        : Promise.reject(new Error(`Job not found: ${jobId}`));
    }),
  };

  return { botFriendSnapshotService, botStatusService, jobService };
}

export function createQrLoginE2eHarness(opts?: {
  botFriendCode?: string;
  botCabinetUserId?: number;
  catalog?: CatalogEntry[];
  initialUsers?: InMemoryUser[];
  initialBotFriends?: BotFriendRow[];
}) {
  const botFriendCode = opts?.botFriendCode ?? '848172199864100';
  const botCabinetUserId = opts?.botCabinetUserId ?? 90000001;
  const userRows = new Map<string, InMemoryUser>(
    (opts?.initialUsers ?? []).map((u) => [u.friendCode, { ...u }]),
  );
  const attemptRows = new Map<string, QrLoginAttemptEntity>();
  const jobRows = new Map<string, InMemoryJob>();
  const botSnapshots = new Map<
    string,
    { friends: BotFriendRow[]; updatedAt: Date }
  >();
  if (opts?.initialBotFriends) {
    botSnapshots.set(botFriendCode, {
      friends: [...opts.initialBotFriends],
      updatedAt: new Date('2026-12-21T00:00:00.000Z'),
    });
  }

  const qrRegistry = new Map<string, SimulatedSdgbPreview>();
  const capturedScanRequests: sdgbProtoV1.ScanQrReq[] = [];
  const capturedAddRivals: Array<{
    botCabinetUserId: number;
    targetCabinetUserId: number;
  }> = [];

  const natsRpc = new SdgbNatsRpcService(
    makeSimulatedNats(
      qrRegistry,
      capturedScanRequests,
      capturedAddRivals,
    ) as never,
  );
  const sdgbDispatcher = new SdgbJobDispatcher(natsRpc);
  const pg = makeInMemoryPg(opts?.catalog ?? [], userRows, attemptRows);
  const usersService = makeInMemoryUsersService(userRows);
  const { botFriendSnapshotService, botStatusService, jobService } =
    makeBotAndJobServices(
      botFriendCode,
      botCabinetUserId,
      botSnapshots,
      jobRows,
    );

  const workerBotsController = new WorkerBotStatusController(
    botStatusService as never,
    botFriendSnapshotService as never,
    usersService as never,
  );

  const identityMatcher = new CabinetIdentityMatcherService(
    sdgbDispatcher,
    botStatusService as never,
    botFriendSnapshotService as never,
    jobService as never,
    pg as never,
    {
      get: jest.fn().mockResolvedValue({
        epoch: 1,
        botAllowlist: null,
        enabledClaimFlows: ['qr_identity'],
        claimCanaryByFlow: {},
      }),
      isClaimFlowEnabled: jest.fn().mockReturnValue(true),
    } as never,
  );

  const qrLoginService = new QrLoginService(
    sdgbDispatcher,
    usersService as never,
    identityMatcher,
    {
      issueTokenForUser: jest.fn((user: InMemoryUser) =>
        Promise.resolve({
          token: `jwt.${user.friendCode}.${user._id}`,
          refreshToken: `refresh.${user.friendCode}.${user._id}`,
          user: { id: user._id, friendCode: user.friendCode },
        }),
      ),
    } as never,
    pg as never,
    jobService as never,
    {
      run: jest.fn(
        async (
          _opts: unknown,
          fn: (ctx: { signal: AbortSignal }) => Promise<unknown>,
        ) => ({
          acquired: true,
          value: await fn({ signal: new AbortController().signal }),
        }),
      ),
    } as never,
  );

  const simulateDxnetWorkerIdentityExecution = makeSimulateDxnetExecution({
    botFriendCode,
    botCabinetUserId,
    attemptRows,
    jobRows,
    botSnapshots,
    sdgbDispatcher,
    workerBotsController,
  });

  return {
    qrRegistry,
    userRows,
    attemptRows,
    capturedScanRequests,
    capturedAddRivals,
    qrLoginService,
    simulateDxnetWorkerIdentityExecution,
  };
}

function makeSimulateDxnetExecution(deps: {
  botFriendCode: string;
  botCabinetUserId: number;
  attemptRows: Map<string, QrLoginAttemptEntity>;
  jobRows: Map<string, InMemoryJob>;
  botSnapshots: Map<string, { friends: BotFriendRow[]; updatedAt: Date }>;
  sdgbDispatcher: SdgbJobDispatcher;
  workerBotsController: WorkerBotStatusController;
}) {
  return async (
    attemptId: string,
    postAddRivalFriends: Array<{
      friendCode: string;
      userName?: string | null;
      rating?: number | null;
      awakeningCount?: number | null;
    }>,
    snapshotTime = new Date(Date.now() + 5_000),
  ) => {
    const attempt = deps.attemptRows.get(attemptId);
    if (!attempt?.dxnetJobId) {
      throw new Error(`Attempt ${attemptId} has no dxnetJobId`);
    }
    const job = deps.jobRows.get(attempt.dxnetJobId)!;
    const preSnap = deps.botSnapshots.get(deps.botFriendCode);
    if (preSnap) {
      deps.attemptRows.set(attemptId, {
        ...attempt,
        botUserFriendCode: deps.botFriendCode,
        beforeFriendCodes: preSnap.friends.map((f) => f.friendCode),
      });
    }

    await deps.sdgbDispatcher.addRival({
      botCabinetUserId: deps.botCabinetUserId,
      targetCabinetUserId: attempt.cabinetUserId,
    });
    await deps.workerBotsController.reportBotStatus({
      bots: [
        {
          friendCode: deps.botFriendCode,
          available: true,
          friendCount: postAddRivalFriends.length,
          friendsUpdatedAt: snapshotTime.toISOString(),
          friends: postAddRivalFriends,
        },
      ],
    } as never);

    job.botUserFriendCode = deps.botFriendCode;
    job.cabinetFriendshipStatus = 'ready';
    job.status = 'completed';
    job.result = { friendsUpdatedAt: snapshotTime.toISOString() };
    job.updatedAt = snapshotTime.toISOString();
  };
}
