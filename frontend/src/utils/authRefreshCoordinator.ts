type WebLockManager = {
  request: <T>(name: string, callback: () => Promise<T>) => Promise<T>;
};

const REFRESH_LOCK_NAME = "msh-auth-refresh";

export type RefreshCoordinatorDeps = {
  readAccessToken: () => string | null;
  readRefreshToken: () => string | null;
  persistSessionTokens: (token: string | null, refreshToken?: string | null) => void;
  clearStoredSessionTokens: () => void;
  notifyListeners: (nextAccessToken: string | null) => void;
  isLegacyAccessToken: (token: string | null | undefined) => boolean;
  refreshUrl: string;
  upgradeUrl: string;
};

function withCrossTabRefreshLock<T>(task: () => Promise<T>): Promise<T> {
  const locks = (
    globalThis as { navigator?: { locks?: WebLockManager } }
  ).navigator?.locks;
  if (locks && typeof locks.request === "function") {
    return locks.request(REFRESH_LOCK_NAME, task);
  }
  return task();
}

async function parseTokenPairResponse(
  res: Response,
): Promise<{ token: string; refreshToken: string } | null> {
  const body = (await res.json()) as {
    token?: string;
    refreshToken?: string;
  };
  if (body.token && body.refreshToken) {
    return { token: body.token, refreshToken: body.refreshToken };
  }
  return null;
}

async function runRefreshWithToken(
  refreshToken: string,
  deps: RefreshCoordinatorDeps,
): Promise<string | null> {
  try {
    const res = await fetch(deps.refreshUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refreshToken }),
    });
    if (res.ok) {
      const pair = await parseTokenPairResponse(res);
      if (!pair) {
        return null;
      }
      deps.persistSessionTokens(pair.token, pair.refreshToken);
      deps.notifyListeners(pair.token);
      return pair.token;
    }
    if (res.status === 401 || res.status === 403) {
      const latestRefreshToken = deps.readRefreshToken();
      const latestAccessToken = deps.readAccessToken();
      if (
        latestRefreshToken &&
        latestRefreshToken !== refreshToken &&
        latestAccessToken
      ) {
        deps.notifyListeners(latestAccessToken);
        return latestAccessToken;
      }
      deps.clearStoredSessionTokens();
      deps.notifyListeners(null);
    }
    return null;
  } catch {
    return null;
  }
}

async function runLegacyTokenUpgrade(
  accessToken: string,
  deps: RefreshCoordinatorDeps,
): Promise<string | null> {
  try {
    const res = await fetch(deps.upgradeUrl, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
      return null;
    }
    const pair = await parseTokenPairResponse(res);
    if (!pair) {
      return null;
    }
    deps.persistSessionTokens(pair.token, pair.refreshToken);
    deps.notifyListeners(pair.token);
    return pair.token;
  } catch {
    return null;
  }
}

export function coordinateSessionRefresh(
  deps: RefreshCoordinatorDeps,
): Promise<string | null> {
  const initialRefreshToken = deps.readRefreshToken();
  const initialAccessToken = deps.readAccessToken();

  return withCrossTabRefreshLock(async () => {
    const refreshToken = deps.readRefreshToken();
    const accessToken = deps.readAccessToken();

    if (
      initialRefreshToken &&
      refreshToken &&
      refreshToken !== initialRefreshToken &&
      accessToken &&
      accessToken !== initialAccessToken
    ) {
      deps.notifyListeners(accessToken);
      return accessToken;
    }

    if (refreshToken) {
      return runRefreshWithToken(refreshToken, deps);
    }

    if (accessToken && deps.isLegacyAccessToken(accessToken)) {
      return runLegacyTokenUpgrade(accessToken, deps);
    }

    return null;
  });
}
