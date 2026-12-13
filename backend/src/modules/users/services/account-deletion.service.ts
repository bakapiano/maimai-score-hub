import {
  Inject,
  Injectable,
  NotFoundException,
  forwardRef,
} from '@nestjs/common';
import { eq } from 'drizzle-orm';

import { isEntityId } from '../../../common/pg/ids';
import { PgService } from '../../../common/pg/pg.service';
import {
  jobs,
  passkeyCredentials,
  proberExportJobs,
  proberExportStates,
  scoreChanges,
  syncStates,
  userScores,
  users,
} from '../../../common/pg/schema';
import { AuthSessionService } from '../../auth/services/auth-session.service';
import { StatsCardService } from '../../stats-card/stats-card.service';
import { UsersService } from './users.service';

@Injectable()
export class AccountDeletionService {
  constructor(
    private readonly pg: PgService,
    private readonly users: UsersService,
    private readonly statsCards: StatsCardService,
    @Inject(forwardRef(() => AuthSessionService))
    private readonly authSessions: AuthSessionService,
  ) {}

  /**
   * Hard delete the current user and all data joined on friendCode/userId.
   *
   * - users              (this row)
   * - sync_states        (latest sync metadata keyed by friendCode)
   * - user_scores        (normalized per-chart scores keyed by friendCode)
   * - score_changes      (per-chart history keyed by friendCode)
   * - jobs               (every dxnet job)
   * - passkey_credentials & auth_sessions (deleted before users row so exact
   *                       deleted counts are returned before ON DELETE CASCADE)
   * - prober_export_jobs & prober_export_states
   * - stats_card_*       (via StatsCardService)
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

    // Confirm user exists first so we don't touch unrelated tables on invalid id.
    const existing = await this.users.getById(userId);
    const sessionsDeleted = await this.authSessions.deleteAllForUser(userId);
    await this.statsCards.deleteForUser(userId);

    const { friendCode, counts } = await this.pg.withTransaction(async (tx) => {
      const [userRow] = await tx
        .select({ friendCode: users.friendCode })
        .from(users)
        .where(eq(users.id, userId))
        .for('update');
      if (!userRow) {
        throw new NotFoundException('User not found');
      }
      const fc = userRow.friendCode;

      const syncRes = await tx
        .delete(syncStates)
        .where(eq(syncStates.friendCode, fc));
      await tx.delete(userScores).where(eq(userScores.friendCode, fc));
      const scoreChangeRes = await tx
        .delete(scoreChanges)
        .where(eq(scoreChanges.friendCode, fc));
      const jobRes = await tx.delete(jobs).where(eq(jobs.friendCode, fc));
      const passkeyRes = await tx
        .delete(passkeyCredentials)
        .where(eq(passkeyCredentials.userId, userId));
      const exportJobRes = await tx
        .delete(proberExportJobs)
        .where(eq(proberExportJobs.friendCode, fc));
      const exportStateRes = await tx
        .delete(proberExportStates)
        .where(eq(proberExportStates.friendCode, fc));
      await tx.delete(users).where(eq(users.id, userId));

      return {
        friendCode: fc,
        counts: {
          syncs: syncRes.rowCount ?? 0,
          scoreChanges: scoreChangeRes.rowCount ?? 0,
          jobs: jobRes.rowCount ?? 0,
          passkeys: passkeyRes.rowCount ?? 0,
          proberExportJobs: exportJobRes.rowCount ?? 0,
          proberExportStates: exportStateRes.rowCount ?? 0,
        },
      };
    });

    return {
      ok: true as const,
      friendCode: friendCode ?? existing.friendCode,
      deleted: {
        user: 1,
        ...counts,
        sessions: sessionsDeleted,
      },
    };
  }
}
