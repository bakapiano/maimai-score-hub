import {
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  forwardRef,
} from '@nestjs/common';
import { eq, or } from 'drizzle-orm';

import { isEntityId } from '../../../common/pg/ids';
import { PgService } from '../../../common/pg/pg.service';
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
import { AuthSessionService } from '../../auth/services/auth-session.service';
import { StatsCardService } from '../../stats-card/stats-card.service';
import { ScoreChangeHistoryService } from '../../sync/services/score-change-history.service';
import { SyncService } from '../../sync/services/sync.service';

@Injectable()
export class AccountDeletionService {
  constructor(
    private readonly pg: PgService,
    private readonly statsCards: StatsCardService,
    @Inject(forwardRef(() => AuthSessionService))
    private readonly authSessions: AuthSessionService,
    private readonly syncs: SyncService,
    @Optional() private readonly scoreHistory?: ScoreChangeHistoryService,
  ) {}

  /**
   * Atomically hard-delete the current user and all user/friendCode-owned rows
   * inside one PostgreSQL transaction, then flush Redis/in-memory caches ONLY
   * after commit succeeds:
   *
   * - auth_sessions & passkey_credentials (deleted before `users` so exact
   *   deleted counts are captured prior to ON DELETE CASCADE)
   * - users
   * - stats_card_shares & stats_card_artifacts (deleted in the same tx with
   *   `users` so concurrent requests cannot recreate orphan artifacts)
   * - auto_update_probe_states, auto_update_tasks, qr_login_attempts
   * - sync_states, user_scores, score_changes
   * - jobs, prober_export_jobs, prober_export_states
   *
   * NOT touched (intentional, since they aren't user-specific or auto-expire):
   * - sdgb_jobs (retained for 1d and purged by PgRetentionService)
   * - bot_statuses.friends (rebuilt on next worker tick)
   * - auto_update_runs (per-cron-bucket, not per-user)
   */
  async deleteAccount(userId: string) {
    if (!isEntityId(userId)) {
      throw new NotFoundException('User not found');
    }

    const { friendCode, activeSessionIds, shareIds, counts } =
      await this.pg.withTransaction(
        async (tx) => {
          const [userRow] = await tx
            .select({ friendCode: users.friendCode })
            .from(users)
            .where(eq(users.id, userId))
            .for('update');
          if (!userRow) {
            throw new NotFoundException('User not found');
          }
          const fc = userRow.friendCode;

          // Acquire locks in canonical order: users -> sync_states -> user_scores -> score_changes -> sync_source_receipts
          const syncRes = await tx
            .delete(syncStates)
            .where(eq(syncStates.friendCode, fc));
          await tx.delete(userScores).where(eq(userScores.friendCode, fc));
          const scoreChangeRes = await tx
            .delete(scoreChanges)
            .where(eq(scoreChanges.friendCode, fc));
          await tx
            .delete(syncSourceReceipts)
            .where(eq(syncSourceReceipts.friendCode, fc));

          const deletedSessions = await tx
            .delete(authSessions)
            .where(eq(authSessions.userId, userId))
            .returning({
              id: authSessions.id,
              revokedAt: authSessions.revokedAt,
            });
          const passkeyRes = await tx
            .delete(passkeyCredentials)
            .where(eq(passkeyCredentials.userId, userId));
          await tx
            .delete(miniProgramIdentities)
            .where(eq(miniProgramIdentities.userId, userId));
          await tx
            .delete(autoUpdateFcfsStaged)
            .where(eq(autoUpdateFcfsStaged.friendCode, fc));
          await tx.delete(users).where(eq(users.id, userId));

          const deletedShares = await tx
            .delete(statsCardShares)
            .where(eq(statsCardShares.userId, userId))
            .returning({ id: statsCardShares.id });
          await tx
            .delete(statsCardArtifacts)
            .where(eq(statsCardArtifacts.userId, userId));

          await tx
            .delete(autoUpdateProbeStates)
            .where(eq(autoUpdateProbeStates.friendCode, fc));
          await tx
            .delete(autoUpdateTasks)
            .where(eq(autoUpdateTasks.friendCode, fc));
          await tx
            .delete(qrLoginAttempts)
            .where(
              or(
                eq(qrLoginAttempts.ownerUserId, userId),
                eq(qrLoginAttempts.resolvedFriendCode, fc),
                eq(qrLoginAttempts.expectedFriendCode, fc),
              ),
            );

          const jobRes = await tx.delete(jobs).where(eq(jobs.friendCode, fc));
          const exportJobRes = await tx
            .delete(proberExportJobs)
            .where(eq(proberExportJobs.friendCode, fc));
          const exportStateRes = await tx
            .delete(proberExportStates)
            .where(eq(proberExportStates.friendCode, fc));

          return {
            friendCode: fc,
            activeSessionIds: deletedSessions
              .filter((row) => row.revokedAt === null)
              .map((row) => row.id),
            shareIds: deletedShares.map((row) => row.id),
            counts: {
              syncs: syncRes.rowCount ?? 0,
              scoreChanges: scoreChangeRes.rowCount ?? 0,
              jobs: jobRes.rowCount ?? 0,
              passkeys: passkeyRes.rowCount ?? 0,
              proberExportJobs: exportJobRes.rowCount ?? 0,
              proberExportStates: exportStateRes.rowCount ?? 0,
              sessions: deletedSessions.length,
            },
          };
        },
        { maxAttempts: 3 },
      );

    await Promise.all([
      this.authSessions.markSessionsRevoked(activeSessionIds),
      this.syncs.invalidateLatestCache(friendCode),
      this.scoreHistory?.invalidateCalendarCache(friendCode),
    ]);
    if (shareIds.length > 0) {
      for (const shareId of shareIds) {
        this.statsCards.evictCachedArtifacts(userId, shareId);
      }
    } else {
      this.statsCards.evictCachedArtifacts(userId, null);
    }

    return {
      ok: true as const,
      friendCode,
      deleted: {
        user: 1,
        ...counts,
      },
    };
  }
}
