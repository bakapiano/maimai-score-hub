import {
  HttpException,
  Injectable,
  NestInterceptor,
  Optional,
  type CallHandler,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { catchError, finalize, throwError } from 'rxjs';

import { DauService } from '../services/dau.service';
import {
  MetricsService,
  type HttpCallerType,
} from '../services/metrics.service';

type AuthedRequest = Request & {
  user?: { friendCode?: string };
  traceId?: string;
};

@Injectable()
export class HttpObservabilityInterceptor implements NestInterceptor {
  constructor(
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly dau?: DauService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const http = context.switchToHttp();
    const request = http.getRequest<AuthedRequest>();
    const response = http.getResponse<Response>();
    const path = request.originalUrl || request.url || '';
    const skipped = shouldSkip(path);
    const traceId = getHeader(request, 'x-trace-id') || randomUUID();
    request.traceId = traceId;
    if (!response.headersSent) {
      response.setHeader('X-Trace-Id', traceId);
    }

    const caller = classifyCaller(path, request);
    if (!skipped) {
      this.metrics?.incHttpInFlight(caller);
    }

    const startedAt = performance.now();
    let recorded = false;
    let fallbackErrorStatus: number | null = null;

    const recordOnce = (statusCode: number) => {
      if (skipped || recorded) {
        return;
      }
      recorded = true;
      this.metrics?.decHttpInFlight(caller);
      const durationMs = performance.now() - startedAt;
      const routeTemplate = getRouteTemplate(request);
      const finalCaller = classifyCaller(path, request);
      this.metrics?.recordHttpRequest({
        caller: finalCaller,
        method: request.method,
        route: routeTemplate,
        statusCode,
        durationMs,
      });
      if (request.user?.friendCode) {
        this.dau?.recordActiveUser('site', request.user.friendCode);
      }
    };

    const usesResponseEvents = !skipped && typeof response.once === 'function';
    if (usesResponseEvents) {
      response.once('finish', () => recordOnce(response.statusCode));
      response.once('close', () =>
        recordOnce(response.writableEnded ? response.statusCode : 499),
      );
    }

    return next.handle().pipe(
      catchError((err: unknown) => {
        fallbackErrorStatus =
          err instanceof HttpException ? err.getStatus() : 500;
        return throwError(() => err);
      }),
      finalize(() => {
        if (!usesResponseEvents) {
          recordOnce(fallbackErrorStatus ?? response.statusCode);
        }
      }),
    );
  }
}

function shouldSkip(path: string): boolean {
  return (
    path.includes('/observability/') ||
    path.includes('/internal/metrics') ||
    path.includes('/swagger') ||
    path.endsWith('/health')
  );
}

function classifyCaller(path: string, request: AuthedRequest): HttpCallerType {
  if (path.includes('/admin/') || path.endsWith('/admin')) {
    return 'admin';
  }
  if (path.includes('/workers/') || path.endsWith('/workers')) {
    return 'worker';
  }
  if (
    request.user?.friendCode ||
    path.includes('/me/') ||
    path.endsWith('/me')
  ) {
    return 'user';
  }
  return 'public';
}

function getRouteTemplate(request: AuthedRequest): string {
  const routePath = getExpressRoutePath(request);
  if (typeof routePath === 'string' && routePath) {
    const baseUrl = request.baseUrl || '';
    return `${baseUrl}${routePath}`.replace(/^\/api\/v1/, '/api/v1');
  }
  const path = (request.originalUrl || request.url || '').split('?')[0] || '/';
  return path
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ':id')
    .replace(/\b\d{9,}\b/g, ':id');
}

function getExpressRoutePath(request: Request): string {
  const route = (request as { route?: unknown }).route;
  if (!route || typeof route !== 'object') {
    return '';
  }
  const path = (route as { path?: unknown }).path;
  return typeof path === 'string' ? path : '';
}

function getHeader(request: Request, name: string): string {
  const value = request.headers[name.toLowerCase()];
  if (typeof value === 'string') {
    return value;
  }
  return Array.isArray(value) ? (value[0] ?? '') : '';
}
