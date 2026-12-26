import type {
  CorsOptions,
  CorsOptionsDelegate,
} from '@nestjs/common/interfaces/external/cors-options.interface';
import type { Request } from 'express';

import { collectRegisteredOAuthWebOrigins } from '../../modules/oauth/oauth.clients';

const OAUTH_CROSS_ORIGIN_PATHS = new Set<string>([
  '/api/v1/oauth/token',
  '/api/v1/oauth/b50',
  '/api/v1/oauth/userinfo',
]);

const PUBLIC_CATALOG_COVER_PATH_RE = /^\/api\/v1\/catalog\/covers\/[^/]+$/;

function normalizeOrigin(origin: string): string {
  return origin.trim().replace(/\/$/, '');
}

function normalizePathname(rawUrl: string | undefined): string {
  if (!rawUrl) {
    return '/';
  }
  const pathOnly = rawUrl.split('?', 1)[0] || '/';
  return pathOnly.length > 1 ? pathOnly.replace(/\/+$/, '') : pathOnly;
}

export function isLoopbackOrigin(origin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' || parsed.username || parsed.password) {
    return false;
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    return false;
  }
  if (parsed.port) {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return false;
    }
  }
  return true;
}

export function isOAuthCrossOriginPath(rawUrl: string | undefined): boolean {
  return OAUTH_CROSS_ORIGIN_PATHS.has(normalizePathname(rawUrl));
}

export function isPublicCatalogCoverPath(rawUrl: string | undefined): boolean {
  return PUBLIC_CATALOG_COVER_PATH_RE.test(normalizePathname(rawUrl));
}

export function createCorsOptionsDelegate(
  allowedWebOrigins: readonly string[],
  env: Record<string, string | undefined> = process.env,
): CorsOptionsDelegate<Request> {
  const defaultAllowed = new Set(allowedWebOrigins.map(normalizeOrigin));
  const oauthAllowed = new Set<string>([
    ...defaultAllowed,
    ...Array.from(collectRegisteredOAuthWebOrigins(env)).map(normalizeOrigin),
  ]);

  return (req, callback) => {
    const rawOrigin = req.headers.origin;
    const origin =
      typeof rawOrigin === 'string' ? normalizeOrigin(rawOrigin) : undefined;
    const reqUrl = req.originalUrl ?? req.url;
    const isOAuthRoute = isOAuthCrossOriginPath(reqUrl);
    const isPublicCoverRoute = isPublicCatalogCoverPath(reqUrl);

    if (!origin) {
      callback(null, {
        origin: true,
        exposedHeaders: ['ETag', 'X-Trace-Id'],
      });
      return;
    }

    if (isPublicCoverRoute) {
      callback(null, {
        origin: '*',
        credentials: false,
        methods: ['GET', 'HEAD', 'OPTIONS'],
        exposedHeaders: ['ETag', 'X-Trace-Id'],
      });
      return;
    }

    if (isOAuthRoute) {
      if (oauthAllowed.has(origin) || isLoopbackOrigin(origin)) {
        const options: CorsOptions = {
          origin: true,
          methods: ['GET', 'POST', 'OPTIONS'],
          allowedHeaders: ['Authorization', 'Content-Type'],
          exposedHeaders: ['ETag', 'X-Trace-Id'],
        };
        callback(null, options);
        return;
      }
      callback(new Error('Origin is not allowed by CORS'), { origin: false });
      return;
    }

    if (defaultAllowed.has(origin)) {
      callback(null, {
        origin: true,
        exposedHeaders: ['ETag', 'X-Trace-Id'],
      });
      return;
    }

    callback(new Error('Origin is not allowed by CORS'), { origin: false });
  };
}
