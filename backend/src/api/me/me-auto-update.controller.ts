import {
  BadRequestException,
  Controller,
  HttpCode,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';

import { AuthGuard } from '../../modules/auth/guards/auth.guard';
import { AutoUpdateV2ProbeService } from '../../modules/auto-update-v2/services/auto-update-v2-probe.service';
import { UsersService } from '../../modules/users/services/users.service';

type AuthedRequest = Request & { userId?: string };

function extractUserId(req: AuthedRequest): string | undefined {
  const typed = req as unknown as {
    user?: { sub?: unknown };
    userId?: unknown;
  };
  const candidate = typed.user?.sub ?? typed.userId;
  return typeof candidate === 'string' ? candidate : undefined;
}

@Controller('me/auto-update')
@UseGuards(AuthGuard)
export class MeAutoUpdateController {
  constructor(
    private readonly users: UsersService,
    private readonly probeService: AutoUpdateV2ProbeService,
  ) {}

  /**
   * Passive foreground presence heartbeat (Web / MiniProgram / App).
   * Debounced 60s in Redis; triggers async Peek-and-Promote and always returns 204.
   */
  @Post('presence')
  @HttpCode(204)
  async presence(@Req() req: AuthedRequest): Promise<void> {
    const userId = extractUserId(req);
    if (!userId) {
      throw new BadRequestException('No user context');
    }
    const user = await this.users.getById(userId).catch(() => null);
    if (!user?.autoUpdate || !user.friendCode) {
      return;
    }
    void this.probeService
      .triggerOnDemandPeek(user.friendCode, 'passive')
      .catch(() => undefined);
  }
}
