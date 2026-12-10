import type {
  AuthSessionSummary,
  PasskeySummary,
} from "@maimai-score-hub/shared";

import { usersApi } from "../api/appClient";
import {
  SETTINGS_SECURITY_HOVER_TTL_MS,
  createScopedDedupeLoader,
  isPasskeysCacheFresh,
  isSessionsCacheFresh,
  writeCachedPasskeys,
  writeCachedSessions,
} from "./settingsSecurityCache";

export const fetchPasskeys = createScopedDedupeLoader<PasskeySummary>(
  async (token) => {
    const res = await usersApi.listPasskeys({
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.status === 200 && Array.isArray(res.body)) {
      return {
        ok: true,
        status: res.status,
        items: res.body as PasskeySummary[],
      };
    }
    return { ok: false, status: res.status, body: res.body };
  },
  writeCachedPasskeys,
);

export const fetchSessions = createScopedDedupeLoader<AuthSessionSummary>(
  async (token) => {
    const res = await usersApi.listSessions({
      headers: { authorization: `Bearer ${token}` },
    });
    if (res.status === 200 && Array.isArray(res.body)) {
      return {
        ok: true,
        status: res.status,
        items: res.body as AuthSessionSummary[],
      };
    }
    return { ok: false, status: res.status, body: res.body };
  },
  writeCachedSessions,
);

export async function prefetchSettingsSecurityData(
  token: string,
  options?: { ttlMs?: number },
): Promise<void> {
  if (!token) {
    return;
  }
  const ttlMs = options?.ttlMs ?? SETTINGS_SECURITY_HOVER_TTL_MS;
  const tasks: Promise<unknown>[] = [];

  if (!isPasskeysCacheFresh(token, ttlMs)) {
    tasks.push(fetchPasskeys(token).catch(() => undefined));
  }
  if (!isSessionsCacheFresh(token, ttlMs)) {
    tasks.push(fetchSessions(token).catch(() => undefined));
  }

  if (tasks.length > 0) {
    await Promise.all(tasks);
  }
}
