import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  QqBotConsumeBindTicketBodySchema,
  QqBotUpdatePreferencesBodySchema,
  type QqBotConsumeBindTicketBody,
  type QqBotUpdatePreferencesBody,
} from '@maimai-score-hub/shared';
import type { Request } from 'express';

import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { AuthGuard } from '../../modules/auth/guards/auth.guard';
import { DisallowQqBotActorGuard } from '../../modules/auth/guards/disallow-qq-bot-actor.guard';
import { QqBotAuthService } from '../../modules/auth/services/qq-bot-auth.service';

type AuthedRequest = Request & { user?: { sub?: string } };

function userIdFrom(req: AuthedRequest): string {
  const userId = req.user?.sub;
  if (!userId) {
    throw new BadRequestException('No user context');
  }
  return userId;
}

@Controller('me/qq-bot')
@UseGuards(AuthGuard, DisallowQqBotActorGuard)
export class MeQqBotController {
  constructor(private readonly qqBotAuth: QqBotAuthService) {}

  @Get('bindings')
  async listBindings(@Req() req: AuthedRequest) {
    return this.qqBotAuth.listBindingsForUser(userIdFrom(req));
  }

  @Get('bind-ticket/:ticket')
  async inspectBindTicket(
    @Req() req: AuthedRequest,
    @Param('ticket') ticket: string,
  ) {
    return this.qqBotAuth.inspectBindTicket(userIdFrom(req), ticket);
  }

  @Post('bind-ticket')
  @HttpCode(200)
  async consumeBindTicket(
    @Req() req: AuthedRequest,
    @Body(new ZodValidationPipe(QqBotConsumeBindTicketBodySchema))
    body: QqBotConsumeBindTicketBody,
  ) {
    return this.qqBotAuth.consumeBindTicket(userIdFrom(req), body);
  }

  @Patch('bindings/:botAppId')
  @HttpCode(200)
  async updatePreferences(
    @Req() req: AuthedRequest,
    @Param('botAppId') botAppId: string,
    @Body(new ZodValidationPipe(QqBotUpdatePreferencesBodySchema))
    body: QqBotUpdatePreferencesBody,
  ) {
    return this.qqBotAuth.updatePreferencesForUser(
      userIdFrom(req),
      botAppId,
      body,
    );
  }

  @Delete('bindings/:botAppId')
  @HttpCode(200)
  async unbind(@Req() req: AuthedRequest, @Param('botAppId') botAppId: string) {
    return this.qqBotAuth.unbindByUser(userIdFrom(req), botAppId);
  }
}
