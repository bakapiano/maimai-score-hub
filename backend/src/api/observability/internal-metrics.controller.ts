import {
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  Header,
  Injectable,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request } from 'express';
import { timingSafeEqual } from 'node:crypto';

import {
  API_SHARED_SECRET_ENV,
  API_SHARED_SECRET_HEADER,
  LEGACY_ADMIN_PASSWORD_ENV,
} from '../../common/guards/shared-secret.guard';
import { MetricsService } from '../../modules/observability/services/metrics.service';

export const METRICS_SCRAPE_TOKEN_ENV = 'METRICS_SCRAPE_TOKEN';

@Injectable()
export class MetricsScrapeGuard implements CanActivate {
  constructor(private readonly config: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const scrapeToken = this.config
      .get<string>(METRICS_SCRAPE_TOKEN_ENV)
      ?.trim();
    const apiSecret = (
      this.config.get<string>(API_SHARED_SECRET_ENV) ||
      this.config.get<string>(LEGACY_ADMIN_PASSWORD_ENV)
    )?.trim();

    if (!scrapeToken && !apiSecret) {
      throw new UnauthorizedException('Metrics scrape auth is not configured');
    }

    const bearer = extractBearer(req);
    if (bearer && scrapeToken && safeEqual(bearer, scrapeToken)) {
      return true;
    }

    const secretHeader = extractHeader(
      req,
      API_SHARED_SECRET_HEADER,
      'X-API-Secret',
    );
    if (secretHeader && apiSecret && safeEqual(secretHeader, apiSecret)) {
      return true;
    }

    throw new UnauthorizedException('Invalid metrics scrape credentials');
  }
}

@Controller('internal')
@UseGuards(MetricsScrapeGuard)
export class InternalMetricsController {
  constructor(private readonly metrics: MetricsService) {}

  @Get('metrics')
  @Header('Cache-Control', 'no-store')
  @Header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8')
  async getMetrics(): Promise<string> {
    return this.metrics.getMetricsText();
  }
}

function extractBearer(req: Request): string | null {
  const header = extractHeader(req, 'authorization', 'Authorization');
  if (!header || !header.toLowerCase().startsWith('bearer ')) {
    return null;
  }
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

function extractHeader(
  req: Request,
  lowerName: string,
  altName: string,
): string | null {
  const raw: unknown = req.headers[lowerName] ?? req.headers[altName];
  const value = Array.isArray(raw) ? (raw[0] as unknown) : raw;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
