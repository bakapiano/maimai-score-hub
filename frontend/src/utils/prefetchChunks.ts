import { scheduleIdleTask } from "./idle.ts";

export const PRELOAD_RELOAD_KEY = "msh_preload_reload_at";
export const PRELOAD_RELOAD_COOLDOWN_MS = 60_000;

export class ChunkLoadError extends Error {
  readonly cause?: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "ChunkLoadError";
    this.cause = cause;
  }
}

let activePrewarmCount = 0;

export function isBackgroundPrewarming(): boolean {
  return activePrewarmCount > 0;
}

export function ensureDefaultExport<T extends { default: unknown }>(
  loader: () => Promise<T>,
  chunkName: string,
): () => Promise<T> {
  return () =>
    loader().then((mod) => {
      if (!mod || mod.default === undefined) {
        throw new ChunkLoadError(
          `Lazy chunk "${chunkName}" resolved without a default export`,
        );
      }
      return mod;
    });
}

export function ensureNamedExport<T extends Record<string, unknown>, K extends keyof T>(
  loader: () => Promise<T>,
  exportName: K,
  chunkName: string,
): () => Promise<{ default: T[K] }> {
  return () =>
    loader().then((mod) => {
      if (!mod || mod[exportName] === undefined) {
        throw new ChunkLoadError(
          `Lazy chunk "${chunkName}" resolved without export "${String(exportName)}"`,
        );
      }
      return { default: mod[exportName] };
    });
}

export type PreloadErrorRecoveryOptions = {
  now?: number;
  isOnline?: boolean;
  isPrewarming?: boolean;
  storage?: Pick<Storage, "getItem" | "setItem"> | null;
  reload?: () => void;
};

/**
 * Handles Vite's `vite:preloadError` event WITHOUT calling `event.preventDefault()`.
 *
 * Calling `event.preventDefault()` causes Vite's `__vitePreload` helper to swallow
 * the rejection and resolve the dynamic import promise to `undefined`, which then
 * crashes `React.lazy` (`Cannot read properties of undefined (reading 'default')`)
 * and `.then((m) => ({ default: m.NamedExport }))` before any reload finishes (or
 * permanently when inside the reload cooldown).
 */
export function handleVitePreloadError(
  options: PreloadErrorRecoveryOptions = {},
): boolean {
  const isOnline =
    options.isOnline ??
    (typeof navigator === "undefined" ? true : navigator.onLine !== false);
  const isPrewarming = options.isPrewarming ?? isBackgroundPrewarming();
  if (!isOnline || isPrewarming) {
    return false;
  }

  const now = options.now ?? Date.now();
  const storage =
    options.storage !== undefined
      ? options.storage
      : typeof sessionStorage !== "undefined"
        ? sessionStorage
        : null;

  if (storage) {
    try {
      const previous = Number(storage.getItem(PRELOAD_RELOAD_KEY) ?? 0);
      if (
        Number.isFinite(previous) &&
        previous > 0 &&
        now - previous < PRELOAD_RELOAD_COOLDOWN_MS
      ) {
        return false;
      }
      storage.setItem(PRELOAD_RELOAD_KEY, String(now));
    } catch {
      // Reload still provides recovery when sessionStorage is unavailable.
    }
  }

  const reload =
    options.reload ??
    (() => {
      if (typeof window !== "undefined") {
        window.location.reload();
      }
    });
  reload();
  return true;
}

// Route chunk loaders
export const loadLoginPage = ensureDefaultExport(
  () => import("../pages/LoginPage"),
  "LoginPage",
);
export const loadSyncPage = ensureDefaultExport(
  () => import("../pages/SyncPage"),
  "SyncPage",
);
export const loadScorePage = ensureDefaultExport(
  () => import("../pages/ScorePage"),
  "ScorePage",
);
export const loadSettingsPage = ensureDefaultExport(
  () => import("../pages/SettingsPage"),
  "SettingsPage",
);
export const loadAboutPage = ensureDefaultExport(
  () => import("../pages/AboutPage"),
  "AboutPage",
);
export const loadOAuthAuthorizePage = ensureDefaultExport(
  () => import("../pages/OAuthAuthorizePage"),
  "OAuthAuthorizePage",
);
export const loadQqBindPage = ensureDefaultExport(
  () => import("../pages/QqBindPage"),
  "QqBindPage",
);

// ScorePage non-default tab chunk loaders
export const loadAllScoresTab = ensureNamedExport(
  () => import("../pages/score/AllScoresTab"),
  "AllScoresTab",
  "AllScoresTab",
);
export const loadLevelScoresTab = ensureNamedExport(
  () => import("../pages/score/LevelScoresTab"),
  "LevelScoresTab",
  "LevelScoresTab",
);
export const loadVersionScoresTab = ensureNamedExport(
  () => import("../pages/score/VersionScoresTab"),
  "VersionScoresTab",
  "VersionScoresTab",
);
export const loadScoreHistoryTab = ensureNamedExport(
  () => import("../pages/score/ScoreHistoryTab"),
  "ScoreHistoryTab",
  "ScoreHistoryTab",
);

let offlineChunksPrewarmed = false;

/**
 * When the user is online inside `/app/*`, quietly pre-fetch the split chunks
 * that are usable in offline mode once the main thread is idle so `sw.js`
 * caches them in CacheStorage before the user ever loses signal.
 */
export function prewarmOfflineUsableChunks(offline: boolean): () => void {
  if (
    offline ||
    offlineChunksPrewarmed ||
    (typeof navigator !== "undefined" && navigator.onLine === false)
  ) {
    return () => {};
  }

  let cancelled = false;
  let cancelIdle: (() => void) | null = null;

  const timer = window.setTimeout(() => {
    if (cancelled) {
      return;
    }
    cancelIdle = scheduleIdleTask(() => {
      if (
        cancelled ||
        (typeof navigator !== "undefined" && navigator.onLine === false)
      ) {
        return;
      }
      offlineChunksPrewarmed = true;
      const loaders: Array<() => Promise<unknown>> = [
        loadScorePage,
        loadSettingsPage,
        loadAboutPage,
        loadAllScoresTab,
        loadLevelScoresTab,
        loadVersionScoresTab,
      ];
      for (const load of loaders) {
        activePrewarmCount += 1;
        void Promise.resolve()
          .then(() => load())
          .catch(() => {})
          .finally(() => {
            activePrewarmCount = Math.max(0, activePrewarmCount - 1);
          });
      }
    }, 2000);
  }, 2500);

  return () => {
    cancelled = true;
    window.clearTimeout(timer);
    cancelIdle?.();
  };
}
