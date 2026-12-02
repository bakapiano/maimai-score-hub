import { scheduleIdleTask } from "./idle";

// Route chunk loaders
export const loadLoginPage = () => import("../pages/LoginPage");
export const loadHomePage = () => import("../pages/HomePage");
export const loadSyncPage = () => import("../pages/SyncPage");
export const loadScorePage = () => import("../pages/ScorePage");
export const loadSettingsPage = () => import("../pages/SettingsPage");
export const loadAboutPage = () => import("../pages/AboutPage");

// ScorePage non-default tab chunk loaders
export const loadAllScoresTab = () =>
  import("../pages/score/AllScoresTab").then((m) => ({
    default: m.AllScoresTab,
  }));
export const loadLevelScoresTab = () =>
  import("../pages/score/LevelScoresTab").then((m) => ({
    default: m.LevelScoresTab,
  }));
export const loadVersionScoresTab = () =>
  import("../pages/score/VersionScoresTab").then((m) => ({
    default: m.VersionScoresTab,
  }));
export const loadScoreHistoryTab = () =>
  import("../pages/score/ScoreHistoryTab").then((m) => ({
    default: m.ScoreHistoryTab,
  }));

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
        loadHomePage,
        loadScorePage,
        loadSettingsPage,
        loadAboutPage,
        loadAllScoresTab,
        loadLevelScoresTab,
        loadVersionScoresTab,
      ];
      for (const load of loaders) {
        void load().catch(() => {});
      }
    }, 2000);
  }, 2500);

  return () => {
    cancelled = true;
    window.clearTimeout(timer);
    cancelIdle?.();
  };
}
