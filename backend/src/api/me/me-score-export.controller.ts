import {
  BadRequestException,
  Controller,
  Get,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  ScoreHistoryExportQuerySchema,
  type ScoreHistoryExportQuery,
} from '@maimai-score-hub/shared';

import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { AuthGuard } from '../../modules/auth/guards/auth.guard';
import { ScoreExportService } from '../../modules/score-export/services/score-export.service';
import {
  DEFAULT_EXPORT_IMAGE_FORMAT,
  type ExportImageFormat,
  type PlatePlan,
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

function sendExportImage(
  res: Response,
  buffer: Buffer,
  filenameBase: string,
  format: ExportImageFormat,
) {
  const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
  const ext = format === 'png' ? 'png' : 'jpg';
  res.setHeader('Content-Type', mimeType);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${filenameBase}.${ext}"`,
  );
  res.end(buffer);
}

@Controller('me/score-exports')
@UseGuards(AuthGuard)
export class MeScoreExportController {
  constructor(private readonly exporter: ScoreExportService) {}

  @Get('best50')
  async best50(
    @Req() req: AuthedRequest,
    @Res() res: Response,
    @Query('format') format?: string,
  ) {
    const friendCode = requireFriendCode(req);
    const resolvedFormat = parseExportFormat(format);
    const buffer = await this.exporter.generateBest50Image(
      friendCode,
      resolvedFormat,
    );
    sendExportImage(res, buffer, 'best50', resolvedFormat);
  }

  @Get('level')
  async level(
    @Req() req: AuthedRequest,
    @Res() res: Response,
    @Query('level') level?: string,
    @Query('format') format?: string,
  ) {
    const friendCode = requireFriendCode(req);
    const resolvedFormat = parseExportFormat(format);
    const buffer = await this.exporter.generateLevelScoresImage(
      friendCode,
      level,
      resolvedFormat,
    );
    sendExportImage(
      res,
      buffer,
      `level-${sanitizeFilename(level)}`,
      resolvedFormat,
    );
  }

  @Get('version')
  async version(
    @Req() req: AuthedRequest,
    @Res() res: Response,
    @Query('version') version?: string,
    @Query('minLevel') minLevel?: string,
    @Query('plan') plan?: string,
    @Query('format') format?: string,
  ) {
    const friendCode = requireFriendCode(req);
    const resolvedFormat = parseExportFormat(format);
    const minLevelNum = minLevel ? parseFloat(minLevel) : undefined;
    const validPlans = ['jiang', 'ji', 'wuwu', 'shen'];
    const platePlan: PlatePlan = validPlans.includes(plan ?? '')
      ? (plan as PlatePlan)
      : 'jiang';
    const buffer = await this.exporter.generateVersionScoresImage(
      friendCode,
      version,
      minLevelNum,
      platePlan,
      resolvedFormat,
    );
    sendExportImage(
      res,
      buffer,
      `version-${sanitizeFilename(version)}`,
      resolvedFormat,
    );
  }

  @Get('history')
  async history(
    @Req() req: AuthedRequest,
    @Res() res: Response,
    @Query(new ZodValidationPipe(ScoreHistoryExportQuerySchema))
    query: ScoreHistoryExportQuery,
  ) {
    const friendCode = requireFriendCode(req);
    const resolvedFormat = parseExportFormat(query.format);
    const buffer = await this.exporter.generateScoreHistoryImage(
      friendCode,
      query,
      resolvedFormat,
    );
    sendExportImage(res, buffer, `score-history-${query.date}`, resolvedFormat);
  }
}

function sanitizeFilename(value?: string) {
  if (!value) {
    return 'unknown';
  }
  // Only allow ASCII-safe characters for Content-Disposition header
  return value.replace(/[^a-zA-Z0-9\-_]+/g, '_');
}
