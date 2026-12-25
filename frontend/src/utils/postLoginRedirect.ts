import { decodeScoreViewShareParam } from "@maimai-score-hub/shared";

const POST_LOGIN_REDIRECT_KEY = "msh_post_login_redirect_v1";

/**
 * Only allow internal `/app/...` or `/oauth/authorize` relative paths to
 * prevent open-redirect attacks.
 */
export function sanitizePostLoginRedirect(value: string | null | undefined): string | null {
  if (!value) {return null;}
  const trimmed = value.trim();
  if (trimmed.startsWith("//") || trimmed.includes("\\")) {
    return null;
  }
  const isAppPath =
    trimmed === "/app" ||
    trimmed.startsWith("/app/") ||
    trimmed.startsWith("/app?");
  const isOAuthAuthorizePath =
    trimmed === "/oauth/authorize" ||
    trimmed.startsWith("/oauth/authorize?");
  if (!isAppPath && !isOAuthAuthorizePath) {
    return null;
  }
  return trimmed;
}

export function savePostLoginRedirect(pathWithSearch: string): void {
  const safe = sanitizePostLoginRedirect(pathWithSearch);
  if (!safe) {return;}
  try {
    sessionStorage.setItem(POST_LOGIN_REDIRECT_KEY, safe);
  } catch {
    // Ignore private-mode storage errors
  }
}

export function readPostLoginRedirect(searchParams?: URLSearchParams | null): string | null {
  const fromQuery = sanitizePostLoginRedirect(searchParams?.get("redirect"));
  if (fromQuery) {
    savePostLoginRedirect(fromQuery);
    return fromQuery;
  }
  try {
    return sanitizePostLoginRedirect(sessionStorage.getItem(POST_LOGIN_REDIRECT_KEY));
  } catch {
    return null;
  }
}

export function clearPostLoginRedirect(): void {
  try {
    sessionStorage.removeItem(POST_LOGIN_REDIRECT_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function consumePostLoginRedirect(
  searchParams?: URLSearchParams | null,
  fallback = "/app",
): string {
  const target = readPostLoginRedirect(searchParams);
  clearPostLoginRedirect();
  return target ?? fallback;
}

/**
 * Extract the shared custom score view title from a pending post-login redirect URL, if any.
 */
export function readPendingSharedViewTitle(
  searchParams?: URLSearchParams | null,
): string | null {
  const redirect = readPostLoginRedirect(searchParams);
  if (!redirect) {return null;}
  try {
    const url = new URL(redirect, "https://local.invalid");
    const rawView = url.searchParams.get("view");
    if (!rawView) {return null;}
    const payload = decodeScoreViewShareParam(rawView);
    return payload?.title ?? null;
  } catch {
    return null;
  }
}
