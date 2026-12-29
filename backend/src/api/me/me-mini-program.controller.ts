import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  MiniProgramBindBodySchema,
  MiniProgramProviderParamSchema,
  type MiniProgramBindBody,
} from '@maimai-score-hub/shared';
import type { Request } from 'express';

import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { AuthGuard } from '../../modules/auth/guards/auth.guard';
import { DisallowQqBotActorGuard } from '../../modules/auth/guards/disallow-qq-bot-actor.guard';
import { MiniProgramAuthService } from '../../modules/auth/services/mini-program-auth.service';

type AuthedRequest = Request & { user?: { sub?: string } };

function userIdFrom(req: AuthedRequest): string {
  const userId = req.user?.sub;
  if (!userId) {
    throw new BadRequestException('No user context');
  }
  return userId;
}

@Controller('me/miniprogram-bindings')
@UseGuards(AuthGuard, DisallowQqBotActorGuard)
export class MeMiniProgramController {
  constructor(private readonly miniProgramAuth: MiniProgramAuthService) {}

  @Get()
  async list(@Req() req: AuthedRequest) {
    return this.miniProgramAuth.listBindings(userIdFrom(req));
  }

  @Post()
  @HttpCode(200)
  async bind(
    @Req() req: AuthedRequest,
    @Body(new ZodValidationPipe(MiniProgramBindBodySchema))
    body: MiniProgramBindBody,
  ) {
    return this.miniProgramAuth.bindIdentity(userIdFrom(req), body);
  }

  @Delete(':provider')
  @HttpCode(200)
  async unbind(
    @Req() req: AuthedRequest,
    @Param('provider') providerRaw: string,
  ) {
    const parsed = MiniProgramProviderParamSchema.safeParse({
      provider: providerRaw,
    });
    if (!parsed.success) {
      throw new BadRequestException('Invalid mini program provider');
    }
    return this.miniProgramAuth.unbindIdentity(
      userIdFrom(req),
      parsed.data.provider,
    );
  }
}
