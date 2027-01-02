import { Body, Controller, Optional, Post, UseGuards } from '@nestjs/common';
import {
  ReportBotStatusBodySchema,
  type ReportBotStatusBody,
} from '@maimai-score-hub/shared';

import { BotFriendSnapshotService } from '../../modules/bots/services/bot-friend-snapshot.service';
import { BotFriendshipPoolService } from '../../modules/bots/services/bot-friendship-pool.service';
import { BotStatusService } from '../../modules/bots/services/bot-status.service';
import { UsersService } from '../../modules/users/services/users.service';
import { SharedSecretGuard } from '../../common/guards/shared-secret.guard';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { UpstreamCircuitService } from '../../common/upstream-circuit';

type BotReportEntry = ReportBotStatusBody['bots'][number];
type BotFriendInput = NonNullable<BotReportEntry['friends']>[number];

@Controller('workers/bots')
export class WorkerBotStatusController {
  constructor(
    private readonly botStatusService: BotStatusService,
    private readonly botFriendSnapshotService: BotFriendSnapshotService,
    private readonly usersService: UsersService,
    @Optional() private readonly friendshipPool?: BotFriendshipPoolService,
    @Optional() private readonly upstreamCircuit?: UpstreamCircuitService,
  ) {}

  /** Worker 上报 Bot 状态（X-API-Secret 校验）。 */
  @Post('status')
  @UseGuards(SharedSecretGuard)
  async reportBotStatus(
    @Body(new ZodValidationPipe(ReportBotStatusBodySchema))
    body: ReportBotStatusBody,
  ) {
    const grouped = groupBotReports(body.bots);

    await this.botStatusService.report(grouped.map((entry) => entry.heartbeat));
    if (this.upstreamCircuit) {
      for (const entry of grouped) {
        const health = entry.heartbeat.upstreamHealth;
        if (!health) {
          continue;
        }
        await this.upstreamCircuit
          .recordDxnetHealth({
            state: health.state,
            source: `bot:${entry.friendCode}`,
            reason: health.reason ?? null,
          })
          .catch(() => {});
      }
    }
    // Side-channel: any bot row that included a `friends` array also
    // gets full-overwritten into bot_statuses.friends for the QR-login
    // reverse-map flow. Workers send this opportunistically on every tick.
    // Same friends array also drives user.profile auto-population so QR-
    // login users get an avatar/title/etc without an extra RPC.
    const allFriends: Array<BotFriendInput & { observedAt: Date }> = [];
    for (const entry of grouped) {
      if (!entry.snapshot) {
        continue;
      }
      const { friends, updatedAt } = entry.snapshot;
      const observedAt = updatedAt ?? new Date();
      const applied = await this.botFriendSnapshotService.report(
        entry.friendCode,
        friends.map((f) => ({
          friendCode: f.friendCode,
          userName: f.userName ?? null,
          rating: f.rating ?? null,
          awakeningCount: f.awakeningCount ?? null,
        })),
        observedAt,
      );
      if (applied) {
        if (this.friendshipPool) {
          await this.friendshipPool
            .syncSnapshot(entry.friendCode, friends, observedAt)
            .catch(() => {});
        }
        for (const friend of friends) {
          allFriends.push({ ...friend, observedAt });
        }
      }
    }
    if (allFriends.length > 0) {
      // Best-effort: profile patching shouldn't fail the heartbeat.
      void this.usersService
        .patchProfilesFromFriendList(allFriends)
        .catch(() => {});
    }
    return { ok: true };
  }
}

interface GroupedBotReport {
  friendCode: string;
  heartbeat: BotReportEntry;
  snapshot: {
    friends: BotFriendInput[];
    updatedAt: Date | undefined;
  } | null;
}

interface PendingBotGroup {
  friendCode: string;
  finalHeartbeat: BotReportEntry;
  countMeta: {
    friendCount: number;
    friendsUpdatedAt: string | undefined;
    parsedTs: Date | undefined;
  } | null;
  timestampOnlyMeta: {
    friendsUpdatedAt: string;
    parsedTs: Date | undefined;
  } | null;
  snapshot: {
    friends: BotFriendInput[];
    updatedAt: Date | undefined;
  } | null;
}

function groupBotReports(bots: BotReportEntry[]): GroupedBotReport[] {
  const byFriendCode = new Map<string, PendingBotGroup>();
  for (const bot of bots) {
    const parsedTs = parseDateOrUndefined(bot.friendsUpdatedAt);
    let group = byFriendCode.get(bot.friendCode);
    if (!group) {
      group = {
        friendCode: bot.friendCode,
        finalHeartbeat: bot,
        countMeta: null,
        timestampOnlyMeta: null,
        snapshot: null,
      };
      byFriendCode.set(bot.friendCode, group);
    } else {
      group.finalHeartbeat = bot;
    }

    if (bot.friendCount !== undefined) {
      if (
        !group.countMeta ||
        !shouldKeepPreviousTimestamp(group.countMeta.parsedTs, parsedTs)
      ) {
        group.countMeta = {
          friendCount: bot.friendCount,
          friendsUpdatedAt: bot.friendsUpdatedAt,
          parsedTs,
        };
      }
    } else if (bot.friendsUpdatedAt !== undefined) {
      if (
        !group.timestampOnlyMeta ||
        !shouldKeepPreviousTimestamp(group.timestampOnlyMeta.parsedTs, parsedTs)
      ) {
        group.timestampOnlyMeta = {
          friendsUpdatedAt: bot.friendsUpdatedAt,
          parsedTs,
        };
      }
    }

    if (
      Array.isArray(bot.friends) &&
      (!group.snapshot ||
        !shouldKeepPreviousTimestamp(group.snapshot.updatedAt, parsedTs))
    ) {
      group.snapshot = { friends: bot.friends, updatedAt: parsedTs };
    }
  }

  return [...byFriendCode.values()]
    .sort((a, b) => a.friendCode.localeCompare(b.friendCode))
    .map((group) => {
      const {
        friendCount: _fc,
        friendsUpdatedAt: _fua,
        ...routing
      } = group.finalHeartbeat;
      void _fc;
      void _fua;
      const heartbeat: BotReportEntry = {
        ...routing,
        ...(group.countMeta
          ? {
              friendCount: group.countMeta.friendCount,
              ...(group.countMeta.friendsUpdatedAt !== undefined
                ? { friendsUpdatedAt: group.countMeta.friendsUpdatedAt }
                : {}),
            }
          : group.timestampOnlyMeta
            ? { friendsUpdatedAt: group.timestampOnlyMeta.friendsUpdatedAt }
            : {}),
      };
      return {
        friendCode: group.friendCode,
        heartbeat,
        snapshot: group.snapshot,
      };
    });
}

function shouldKeepPreviousTimestamp(
  prev: Date | undefined,
  next: Date | undefined,
): boolean {
  if (!prev) {
    return false;
  }
  if (!next) {
    return true;
  }
  return prev.getTime() > next.getTime();
}

function parseDateOrUndefined(value: string | undefined): Date | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}
