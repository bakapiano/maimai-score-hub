import {
  OAUTH_SCOPES,
  type OAuthClientDefinition,
  type OAuthScope,
} from './oauth.types';

const VALID_SCOPE_SET = new Set<string>(OAUTH_SCOPES);

export const BUILTIN_OAUTH_CLIENTS: readonly OAuthClientDefinition[] = [
  {
    clientId: 'b50-studio',
    name: 'B50 Studio',
    description: '舞萌 DX B50 谱面视频生成器',
    homepageUrl: 'https://b50.bakapiano.com/',
    publicClient: true,
    allowedScopes: ['scores:read', 'profile:read'],
    redirectUris: [
      'https://b50.bakapiano.com/',
      'https://b50.bakapiano.com/oauth/callback',
      'https://bakapiano.github.io/maimai-b50-video-template/',
    ],
    allowLoopbackRedirect: true,
  },
];

function isValidOAuthScope(scope: string): scope is OAuthScope {
  return VALID_SCOPE_SET.has(scope);
}

/**
 * RFC 8252 §7.3 loopback redirect URI validation:
 * strict `http` scheme, `127.0.0.1` or `localhost` host, explicit valid port,
 * no credentials, and no fragment.
 */
export function isValidLoopbackRedirectUri(rawUri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'http:') {
    return false;
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return false;
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    return false;
  }
  if (!parsed.port || !/^\d{1,5}$/.test(parsed.port)) {
    return false;
  }
  const port = Number(parsed.port);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function isAllowedRedirectUri(
  client: OAuthClientDefinition,
  rawUri: string,
): boolean {
  if (!rawUri || typeof rawUri !== 'string') {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return false;
  }

  if (parsed.hash) {
    return false;
  }

  if (client.redirectUris.includes(rawUri)) {
    return true;
  }

  if (client.allowLoopbackRedirect && isValidLoopbackRedirectUri(rawUri)) {
    return true;
  }

  return false;
}

function parseExtraClientDefinition(
  item: unknown,
): OAuthClientDefinition | null {
  if (!item || typeof item !== 'object') {
    return null;
  }
  const rec = item as Record<string, unknown>;
  const clientId = typeof rec.clientId === 'string' ? rec.clientId.trim() : '';
  const name = typeof rec.name === 'string' ? rec.name.trim() : '';
  if (!clientId || !name) {
    return null;
  }

  const allowedScopes: OAuthScope[] = Array.isArray(rec.allowedScopes)
    ? rec.allowedScopes.filter(
        (s): s is OAuthScope => typeof s === 'string' && isValidOAuthScope(s),
      )
    : ['scores:read', 'profile:read'];

  const redirectUris = Array.isArray(rec.redirectUris)
    ? rec.redirectUris.filter(
        (u): u is string => typeof u === 'string' && u.trim().length > 0,
      )
    : [];

  if (!allowedScopes.length || !redirectUris.length) {
    return null;
  }

  return {
    clientId,
    name,
    description:
      typeof rec.description === 'string' ? rec.description.trim() : '',
    homepageUrl:
      typeof rec.homepageUrl === 'string' ? rec.homepageUrl.trim() : undefined,
    publicClient: true,
    allowedScopes,
    redirectUris,
    allowLoopbackRedirect: Boolean(rec.allowLoopbackRedirect),
  };
}

export function loadOAuthClients(
  env: Record<string, string | undefined> = process.env,
): OAuthClientDefinition[] {
  const extraB50Redirects = (env.OAUTH_B50_STUDIO_EXTRA_REDIRECT_URIS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  const clients: OAuthClientDefinition[] = BUILTIN_OAUTH_CLIENTS.map((c) => {
    if (c.clientId === 'b50-studio' && extraB50Redirects.length > 0) {
      return {
        ...c,
        redirectUris: [...new Set([...c.redirectUris, ...extraB50Redirects])],
      };
    }
    return c;
  });

  const rawExtraJson = env.OAUTH_EXTRA_CLIENTS_JSON?.trim();
  if (!rawExtraJson) {
    return clients;
  }

  try {
    const parsed = JSON.parse(rawExtraJson) as unknown;
    if (!Array.isArray(parsed)) {
      return clients;
    }
    for (const item of parsed) {
      const def = parseExtraClientDefinition(item);
      if (!def) {
        continue;
      }
      const existingIdx = clients.findIndex((c) => c.clientId === def.clientId);
      if (existingIdx >= 0) {
        clients[existingIdx] = def;
      } else {
        clients.push(def);
      }
    }
  } catch {
    // Ignore malformed env override; built-in clients remain active.
  }

  return clients;
}

export function collectRegisteredOAuthWebOrigins(
  env: Record<string, string | undefined> = process.env,
): Set<string> {
  const origins = new Set<string>();
  for (const client of loadOAuthClients(env)) {
    for (const uri of client.redirectUris) {
      try {
        origins.add(new URL(uri).origin);
      } catch {
        // Ignore invalid redirect URI entries.
      }
    }
    if (client.homepageUrl) {
      try {
        origins.add(new URL(client.homepageUrl).origin);
      } catch {
        // Ignore invalid homepage URLs.
      }
    }
  }
  return origins;
}
