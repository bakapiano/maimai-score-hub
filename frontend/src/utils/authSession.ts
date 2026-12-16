import { apiUrl } from "../api/baseUrl";
import { coordinateSessionRefresh } from "./authRefreshCoordinator";
import {
  decodeJwtPayload,
  isLegacyAccessToken,
  shouldProactivelyRefresh,
  type DecodedAccessTokenPayload,
} from "./jwtPayload";
import { clearSettingsSecurityCache } from "./settingsSecurityCache";

export {
  decodeJwtPayload,
  isLegacyAccessToken,
  shouldProactivelyRefresh,
  type DecodedAccessTokenPayload,
};

export const ACCESS_TOKEN_KEY = "netbot_token";
export const REFRESH_TOKEN_KEY = "netbot_refresh_token";

type SessionListener = (nextAccessToken: string | null) => void;

const listeners = new Set<SessionListener>();
let inFlightRefresh: Promise<string | null> | null = null;

function notifyListeners(nextAccessToken: string | null) {
  listeners.forEach((listener) => {
    try {
      listener(nextAccessToken);
    } catch {
      // Ignore subscriber errors.
    }
  });
}

export function subscribeSessionTokens(listener: SessionListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function readAccessToken(): string | null {
  try {
    return localStorage.getItem(ACCESS_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function readRefreshToken(): string | null {
  try {
    return localStorage.getItem(REFRESH_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function persistSessionTokens(
  token: string | null,
  refreshToken?: string | null,
) {
  try {
    if (token) {
      localStorage.setItem(ACCESS_TOKEN_KEY, token);
    } else {
      localStorage.removeItem(ACCESS_TOKEN_KEY);
    }
    if (refreshToken !== undefined) {
      if (refreshToken) {
        localStorage.setItem(REFRESH_TOKEN_KEY, refreshToken);
      } else {
        localStorage.removeItem(REFRESH_TOKEN_KEY);
      }
    } else if (!token) {
      localStorage.removeItem(REFRESH_TOKEN_KEY);
    }
  } catch {
    // localStorage may be unavailable.
  }
}

export function clearStoredSessionTokens() {
  try {
    localStorage.removeItem(ACCESS_TOKEN_KEY);
    localStorage.removeItem(REFRESH_TOKEN_KEY);
  } catch {
    // localStorage may be unavailable.
  }
  clearSettingsSecurityCache();
}

async function performRefresh(): Promise<string | null> {
  return coordinateSessionRefresh({
    readAccessToken,
    readRefreshToken,
    persistSessionTokens,
    clearStoredSessionTokens,
    notifyListeners,
    isLegacyAccessToken,
    refreshUrl: apiUrl("/auth/refresh"),
    upgradeUrl: apiUrl("/auth/upgrade"),
  });
}

export function refreshSessionTokens(): Promise<string | null> {
  if (!inFlightRefresh) {
    inFlightRefresh = performRefresh().finally(() => {
      inFlightRefresh = null;
    });
  }
  return inFlightRefresh;
}

export async function revokeCurrentSession(): Promise<void> {
  const refreshToken = readRefreshToken();
  const accessToken = readAccessToken();
  clearStoredSessionTokens();
  notifyListeners(null);

  if (!refreshToken && !accessToken) {
    return;
  }

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (accessToken) {
      headers.Authorization = `Bearer ${accessToken}`;
    }
    await fetch(apiUrl("/auth/logout"), {
      method: "POST",
      headers,
      body: JSON.stringify(refreshToken ? { refreshToken } : {}),
    });
  } catch {
    // Best-effort revocation; local session is already cleared.
  }
}
