import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import {
  CreateSavedScoreViewSchema,
  ParseScoreViewRequestSchema,
  UpdateSavedScoreViewSchema,
  type CreateSavedScoreViewRequest,
  type ParseScoreViewRequest,
  type UpdateSavedScoreViewRequest,
} from '@maimai-score-hub/shared';

import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { AuthGuard } from '../../modules/auth/guards/auth.guard';
import { ScoreViewsService } from '../../modules/score-views/services/score-views.service';

type AuthedRequest = Request & {
  user?: { sub?: string; friendCode?: string };
};

function requireUserId(req: AuthedRequest): string {
  const userId = req.user?.sub;
  if (!userId) {
    throw new BadRequestException('Missing user identity in token');
  }
  return userId;
}

function resolveClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

@Controller('me/score-views')
@UseGuards(AuthGuard)
export class MeScoreViewsController {
  constructor(private readonly scoreViews: ScoreViewsService) {}

  @Post('parse')
  @HttpCode(HttpStatus.OK)
  async parse(
    @Req() req: AuthedRequest,
    @Body(new ZodValidationPipe(ParseScoreViewRequestSchema))
    body: ParseScoreViewRequest,
  ) {
    const userId = requireUserId(req);
    return this.scoreViews.parseNaturalLanguage(
      userId,
      resolveClientIp(req),
      body.query,
    );
  }

  @Get()
  async list(@Req() req: AuthedRequest) {
    const userId = requireUserId(req);
    const views = await this.scoreViews.listViews(userId);
    return { views };
  }

  @Post()
  async create(
    @Req() req: AuthedRequest,
    @Body(new ZodValidationPipe(CreateSavedScoreViewSchema))
    body: CreateSavedScoreViewRequest,
  ) {
    const userId = requireUserId(req);
    return this.scoreViews.createView(userId, body);
  }

  @Patch(':id')
  async update(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(UpdateSavedScoreViewSchema))
    body: UpdateSavedScoreViewRequest,
  ) {
    const userId = requireUserId(req);
    return this.scoreViews.updateView(userId, id, body);
  }

  @Delete(':id')
  async remove(@Req() req: AuthedRequest, @Param('id') id: string) {
    const userId = requireUserId(req);
    return this.scoreViews.deleteView(userId, id);
  }
}
