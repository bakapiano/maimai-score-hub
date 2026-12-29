import { NotFoundException } from '@nestjs/common';

import {
  authSessions,
  autoUpdateFcfsStaged,
  autoUpdateProbeStates,
  autoUpdateTasks,
  jobs,
  miniProgramIdentities,
  passkeyCredentials,
  proberExportJobs,
  proberExportStates,
  qrLoginAttempts,
  scoreChanges,
  statsCardArtifacts,
  statsCardShares,
  syncSourceReceipts,
  syncStates,
  userScores,
  users,
} from '../../../common/pg/schema';
import { AccountDeletionService } from './account-deletion.service';

const USER_ID = '507f1f77bcf86cd799439011';
const FRIEND_CODE = '123456789012345';

function makeHarness(options?: { userFound?: boolean; failOnTable?: unknown }) {
  const deletedTables: unknown[] = [];
  const callOrder: string[] = [];

  const tx = {
    select: jest.fn(() => ({
      from: jest.fn(() => ({
        where: jest.fn(() => ({
          for: jest.fn().mockImplementation((mode: string) => {
            callOrder.push(`select:users:${mode}`);
            return Promise.resolve(
              options?.userFound === false ? [] : [{ friendCode: FRIEND_CODE }],
            );
          }),
        })),
      })),
    })),
    delete: jest.fn((table: unknown) => ({
      where: jest.fn(() => {
        deletedTables.push(table);
        if (options?.failOnTable && table === options.failOnTable) {
          return Promise.reject(new Error('tx failed'));
        }
        if (table === authSessions) {
          return {
            returning: jest.fn().mockResolvedValue([
              { id: 'sess-active', revokedAt: null },
              { id: 'sess-revoked', revokedAt: new Date() },
            ]),
          };
        }
        if (table === statsCardShares) {
          return {
            returning: jest.fn().mockResolvedValue([{ id: 'share-1' }]),
          };
        }
        return Promise.resolve({ rowCount: 2 });
      }),
    })),
  };

  const pg = {
    withTransaction: jest.fn(
      async (
        fn: (t: typeof tx) => Promise<unknown>,
        _options?: { maxAttempts?: number },
      ) => {
        void _options;
        callOrder.push('tx:begin');
        const result = await fn(tx);
        callOrder.push('tx:commit');
        return result;
      },
    ),
  };

  const statsCards = {
    evictCachedArtifacts: jest.fn(() => {
      callOrder.push('post:statsCards.evict');
    }),
  };

  const authSessionsService = {
    markSessionsRevoked: jest.fn().mockImplementation(() => {
      callOrder.push('post:authSessions.revoke');
      return Promise.resolve();
    }),
  };

  const syncs = {
    invalidateLatestCache: jest.fn().mockImplementation(() => {
      callOrder.push('post:syncs.invalidate');
      return Promise.resolve();
    }),
  };

  const service = new AccountDeletionService(
    pg as never,
    statsCards as never,
    authSessionsService as never,
    syncs as never,
  );

  return {
    service,
    pg,
    deletedTables,
    callOrder,
    statsCards,
    authSessionsService,
    syncs,
  };
}

describe('AccountDeletionService', () => {
  it('deletes all user tables atomically inside one transaction and flushes caches only after commit', async () => {
    const {
      service,
      pg,
      deletedTables,
      callOrder,
      statsCards,
      authSessionsService,
      syncs,
    } = makeHarness();

    const result = await service.deleteAccount(USER_ID);

    expect(pg.withTransaction).toHaveBeenCalledWith(expect.any(Function), {
      maxAttempts: 3,
    });
    expect(result).toEqual({
      ok: true,
      friendCode: FRIEND_CODE,
      deleted: {
        user: 1,
        syncs: 2,
        scoreChanges: 2,
        jobs: 2,
        passkeys: 2,
        proberExportJobs: 2,
        proberExportStates: 2,
        sessions: 2,
      },
    });

    expect(deletedTables).toEqual([
      syncStates,
      userScores,
      scoreChanges,
      syncSourceReceipts,
      authSessions,
      passkeyCredentials,
      miniProgramIdentities,
      autoUpdateFcfsStaged,
      users,
      statsCardShares,
      statsCardArtifacts,
      autoUpdateProbeStates,
      autoUpdateTasks,
      qrLoginAttempts,
      jobs,
      proberExportJobs,
      proberExportStates,
    ]);

    expect(callOrder.slice(0, 3)).toEqual([
      'tx:begin',
      'select:users:update',
      'tx:commit',
    ]);
    expect(authSessionsService.markSessionsRevoked).toHaveBeenCalledWith([
      'sess-active',
    ]);
    expect(statsCards.evictCachedArtifacts).toHaveBeenCalledWith(
      USER_ID,
      'share-1',
    );
    expect(syncs.invalidateLatestCache).toHaveBeenCalledWith(FRIEND_CODE);
  });

  it('does not touch Redis or in-memory caches when the transaction fails', async () => {
    const { service, statsCards, authSessionsService, syncs } = makeHarness({
      failOnTable: jobs,
    });

    await expect(service.deleteAccount(USER_ID)).rejects.toThrow('tx failed');
    expect(authSessionsService.markSessionsRevoked).not.toHaveBeenCalled();
    expect(statsCards.evictCachedArtifacts).not.toHaveBeenCalled();
    expect(syncs.invalidateLatestCache).not.toHaveBeenCalled();
  });

  it('throws NotFoundException without side effects when user is missing or id is invalid', async () => {
    const { service, statsCards, authSessionsService, syncs } = makeHarness({
      userFound: false,
    });

    await expect(service.deleteAccount('not-an-id')).rejects.toThrow(
      NotFoundException,
    );
    await expect(service.deleteAccount(USER_ID)).rejects.toThrow(
      NotFoundException,
    );
    expect(authSessionsService.markSessionsRevoked).not.toHaveBeenCalled();
    expect(statsCards.evictCachedArtifacts).not.toHaveBeenCalled();
    expect(syncs.invalidateLatestCache).not.toHaveBeenCalled();
  });
});
