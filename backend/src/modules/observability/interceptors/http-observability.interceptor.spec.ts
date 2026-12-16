import {
  BadRequestException,
  type CallHandler,
  type ExecutionContext,
  UnauthorizedException,
} from '@nestjs/common';
import { EventEmitter } from 'node:events';
import { lastValueFrom, of, throwError } from 'rxjs';

import { HttpObservabilityInterceptor } from './http-observability.interceptor';

function makeContext(input: {
  method?: string;
  url?: string;
  routePath?: string;
  baseUrl?: string;
  statusCode?: number;
  withEvents?: boolean;
}) {
  const req = {
    method: input.method ?? 'POST',
    originalUrl: input.url ?? '/api/v1/auth/password-login',
    url: input.url ?? '/api/v1/auth/password-login',
    baseUrl: input.baseUrl ?? '/api/v1/auth',
    route: { path: input.routePath ?? '/password-login' },
    headers: {},
  };

  const emitter = new EventEmitter();
  const res = Object.assign(input.withEvents === false ? {} : emitter, {
    statusCode: input.statusCode ?? 200,
    headersSent: false,
    writableEnded: false,
    setHeader: jest.fn(),
  });

  const ctx = {
    getType: () => 'http',
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => res,
    }),
  } as unknown as ExecutionContext;

  return { req, res, emitter, ctx };
}

describe('HttpObservabilityInterceptor', () => {
  it('records final 401 status after ExceptionFilter updates response and emits finish', async () => {
    const metrics = {
      incHttpInFlight: jest.fn(),
      decHttpInFlight: jest.fn(),
      recordHttpRequest: jest.fn(),
    };
    const interceptor = new HttpObservabilityInterceptor(metrics as never);
    const { ctx, res, emitter } = makeContext({ statusCode: 200 });

    const next: CallHandler = {
      handle: () => throwError(() => new UnauthorizedException('bad creds')),
    };

    await expect(
      lastValueFrom(interceptor.intercept(ctx, next)),
    ).rejects.toThrow(UnauthorizedException);

    // Before NestJS ExceptionFilter runs, nothing should have been misrecorded as 200.
    expect(metrics.recordHttpRequest).not.toHaveBeenCalled();

    // Simulate NestJS ExceptionFilter setting statusCode=401 and finishing response.
    res.statusCode = 401;
    res.writableEnded = true;
    emitter.emit('finish');
    emitter.emit('close');

    expect(metrics.decHttpInFlight).toHaveBeenCalledTimes(1);
    expect(metrics.recordHttpRequest).toHaveBeenCalledTimes(1);
    expect(metrics.recordHttpRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'POST',
        route: '/api/v1/auth/password-login',
        statusCode: 401,
      }),
    );
  });

  it('records 500 for unhandled errors when ExceptionFilter writes 500', async () => {
    const metrics = {
      incHttpInFlight: jest.fn(),
      decHttpInFlight: jest.fn(),
      recordHttpRequest: jest.fn(),
    };
    const interceptor = new HttpObservabilityInterceptor(metrics as never);
    const { ctx, res, emitter } = makeContext({ statusCode: 200 });

    const next: CallHandler = {
      handle: () => throwError(() => new Error('boom')),
    };

    await expect(
      lastValueFrom(interceptor.intercept(ctx, next)),
    ).rejects.toThrow('boom');

    res.statusCode = 500;
    res.writableEnded = true;
    emitter.emit('finish');

    expect(metrics.recordHttpRequest).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 500 }),
    );
  });

  it('records 499 when client aborts before response finishes', async () => {
    const metrics = {
      incHttpInFlight: jest.fn(),
      decHttpInFlight: jest.fn(),
      recordHttpRequest: jest.fn(),
    };
    const interceptor = new HttpObservabilityInterceptor(metrics as never);
    const { ctx, res, emitter } = makeContext({
      method: 'GET',
      url: '/api/v1/me/sync/latest',
      baseUrl: '/api/v1/me/sync',
      routePath: '/latest',
      statusCode: 200,
    });

    const next: CallHandler = { handle: () => of({ ok: true }) };
    await lastValueFrom(interceptor.intercept(ctx, next));

    res.writableEnded = false;
    emitter.emit('close');

    expect(metrics.decHttpInFlight).toHaveBeenCalledTimes(1);
    expect(metrics.recordHttpRequest).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 499 }),
    );
  });

  it('falls back to HttpException status when response has no EventEmitter', async () => {
    const metrics = {
      incHttpInFlight: jest.fn(),
      decHttpInFlight: jest.fn(),
      recordHttpRequest: jest.fn(),
    };
    const interceptor = new HttpObservabilityInterceptor(metrics as never);
    const { ctx } = makeContext({ statusCode: 200, withEvents: false });

    const next: CallHandler = {
      handle: () => throwError(() => new BadRequestException('invalid')),
    };

    await expect(
      lastValueFrom(interceptor.intercept(ctx, next)),
    ).rejects.toThrow(BadRequestException);

    expect(metrics.recordHttpRequest).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 400 }),
    );
  });
});
