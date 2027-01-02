import { Injectable } from '@nestjs/common';
import { and, eq, isNotNull } from 'drizzle-orm';

import { PgService } from '../../../common/pg/pg.service';
import { autoUpdateProbeStates } from '../../../common/pg/schema';
import { AutoUpdateSchedulerTimingService } from './auto-update-scheduler-timing.service';

const SCHEDULER_VERSION = 'rival-first-v1';

@Injectable()
export class AutoUpdateActivityService {
  constructor(
    private readonly pg: PgService,
    private readonly timing: AutoUpdateSchedulerTimingService,
  ) {}

  async recordActivitySignal(input: {
    friendCode: string;
    at: Date;
  }): Promise<void> {
    await this.pg.db
      .update(autoUpdateProbeStates)
      .set({
        lastAutoUpdateActivityAt: input.at,
        pendingFullUpdateAt: this.nextSettledFullUpdateAt(input.at),
        schedulerVersion: SCHEDULER_VERSION,
      })
      .where(
        and(
          eq(autoUpdateProbeStates.friendCode, input.friendCode),
          eq(autoUpdateProbeStates.enabled, true),
          eq(autoUpdateProbeStates.schedulerVersion, SCHEDULER_VERSION),
        ),
      );
  }

  async clearDxnetFriendCooldown(friendCode: string): Promise<void> {
    await this.pg.db
      .update(autoUpdateProbeStates)
      .set({
        dxnetFriendBlockedUntil: null,
      })
      .where(
        and(
          eq(autoUpdateProbeStates.friendCode, friendCode),
          isNotNull(autoUpdateProbeStates.dxnetFriendBlockedUntil),
        ),
      );
  }

  private nextSettledFullUpdateAt(at: Date): Date {
    return new Date(at.getTime() + this.timing.settledFullUpdateDelayMs);
  }
}
