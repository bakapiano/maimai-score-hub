import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  CustomViewExportRequestSchema,
  ScoreHistoryExportQuerySchema,
  type CustomViewExportRequest,
  type ScoreHistoryExportQuery,
} from '@maimai-score-hub/shared';

import { ExternalApiCompat } from '../../common/decorators/external-api-compat.decorator';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { AuthGuard } from '../../modules/auth/guards/auth.guard';
import { ScoreExportService } from '../../modules/score-export/services/score-export.service';
import {
  DEFAULT_EXPORT_IMAGE_FORMAT,
  type ExportImageFormat,
  type PlatePlan,
  type ScoreExportDelivery,
} from '../../modules/score-export/score-export.types';

type AuthedRequest = Request & {
  user?: { friendCode?: string; sub?: string };
};

function requireFriendCode(req: AuthedRequest): string {
  const friendCode = req.user?.friendCode;
  if (!friendCode) {
    throw new BadRequestException('Missing friendCode in token');
  }
  return friendCode;
}

function parseExportFormat(format?: string): ExportImageFormat {
  return format?.trim().toLowerCase() === 'png'
    ? 'png'
    : DEFAULT_EXPORT_IMAGE_FORMAT;
}

function sendExportDelivery(
  res: Response,
  delivery: ScoreExportDelivery,
  deliveryMode?: string,
) {
  if (delivery.mode === 'url') {
    if (deliveryMode?.trim().toLowerCase() === 'url') {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ url: delivery.url, filename: delivery.filename });
      return;
    }
    res.redirect(302, delivery.url);
    return;
  }
  res.setHeader('Content-Type', delivery.contentType);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${delivery.filename}"`,
  );
  res.end(delivery.buffer);
}

@Controller('me/score-exports')
@UseGuards(AuthGuard)
export class MeScoreExportController {
  constructor(private readonly exporter: ScoreExportService) {}

  @ExternalApiCompat({
    consumers: ['MaiScore-QQBot/1.0', 'Node scripts'],
    notes:
      'Default returns binary/302 redirect; delivery=url returns JSON { url, filename }',
  })
  @Get('best50')
  async best50(
    @Req() req: AuthedRequest,
    @Res() res: Response,
    @Query('format') format?: string,
    @Query('delivery') deliveryMode?: string,
  ) {
    const friendCode = requireFriendCode(req);
    const resolvedFormat = parseExportFormat(format);
    const ext = resolvedFormat === 'png' ? 'png' : 'jpg';
    const delivery = await this.exporter.deliverBest50Image(
      friendCode,
      resolvedFormat,
      `best50.${ext}`,
    );
    sendExportDelivery(res, delivery, deliveryMode);
  }

  @Get('level')
  async level(
    @Req() req: AuthedRequest,
    @Res() res: Response,
    @Query('level') level?: string,
    @Query('format') format?: string,
    @Query('delivery') deliveryMode?: string,
  ) {
    const friendCode = requireFriendCode(req);
    const resolvedFormat = parseExportFormat(format);
    const ext = resolvedFormat === 'png' ? 'png' : 'jpg';
    const delivery = await this.exporter.deliverLevelScoresImage(
      friendCode,
      level,
      resolvedFormat,
      `level-${sanitizeFilename(level)}.${ext}`,
    );
    sendExportDelivery(res, delivery, deliveryMode);
  }

  @Get('version')
  async version(
    @Req() req: AuthedRequest,
    @Res() res: Response,
    @Query('version') version?: string,
    @Query('minLevel') minLevel?: string,
    @Query('plan') plan?: string,
    @Query('format') format?: string,
    @Query('delivery') deliveryMode?: string,
  ) {
    const friendCode = requireFriendCode(req);
    const resolvedFormat = parseExportFormat(format);
    const minLevelNum = minLevel ? parseFloat(minLevel) : undefined;
    const validPlans = ['jiang', 'ji', 'wuwu', 'shen'];
    const platePlan: PlatePlan = validPlans.includes(plan ?? '')
      ? (plan as PlatePlan)
      : 'jiang';
    const ext = resolvedFormat === 'png' ? 'png' : 'jpg';
    const delivery = await this.exporter.deliverVersionScoresImage(
      friendCode,
      version,
      minLevelNum,
      platePlan,
      resolvedFormat,
      `version-${sanitizeFilename(version)}.${ext}`,
    );
    sendExportDelivery(res, delivery, deliveryMode);
  }

  @Get('history')
  async history(
    @Req() req: AuthedRequest,
    @Res() res: Response,
    @Query(new ZodValidationPipe(ScoreHistoryExportQuerySchema))
    query: ScoreHistoryExportQuery,
    @Query('delivery') deliveryMode?: string,
  ) {
    const friendCode = requireFriendCode(req);
    const resolvedFormat = parseExportFormat(query.format);
    const ext = resolvedFormat === 'png' ? 'png' : 'jpg';
    const delivery = await this.exporter.deliverScoreHistoryImage(
      friendCode,
      query,
      resolvedFormat,
      `score-history-${query.date}.${ext}`,
    );
    sendExportDelivery(res, delivery, query.delivery ?? deliveryMode);
  }

  @Post('custom-view')
  @HttpCode(HttpStatus.OK)
  async customView(
    @Req() req: AuthedRequest,
    @Res() res: Response,
    @Body(new ZodValidationPipe(CustomViewExportRequestSchema))
    body: CustomViewExportRequest,
    @Query('delivery') deliveryMode?: string,
  ) {
    const friendCode = requireFriendCode(req);
    const userId = req.user?.sub || friendCode;
    const resolvedFormat = parseExportFormat(body.format);
    const ext = resolvedFormat === 'png' ? 'png' : 'jpg';
    const delivery = await this.exporter.deliverCustomViewImage(
      friendCode,
      userId,
      body,
      resolvedFormat,
      `custom-view-${sanitizeFilename(body.viewTitle)}.${ext}`,
    );
    sendExportDelivery(res, delivery, body.delivery ?? deliveryMode);
  }
}

function sanitizeFilename(value?: string) {
  if (!value) {
    return 'unknown';
  }
  // Only allow ASCII-safe characters for Content-Disposition header
  return value.replace(/[^a-zA-Z0-9\-_]+/g, '_');
}
