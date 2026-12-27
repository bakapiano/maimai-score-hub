import {
  IconAlertTriangle,
  IconCalendarStar,
  IconChartBar,
  IconHistory,
  IconList,
  IconRefresh,
  IconTrophy,
} from "@tabler/icons-react";
import {
  Anchor,
  Box,
  Button,
  Center,
  Group,
  Stack,
  Tabs,
  Text,
} from "@mantine/core";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  useTransition,
  type MutableRefObject,
} from "react";
import { Link, useSearchParams } from "react-router-dom";

import { AppCard } from "../components/AppCard";
import { BrandLoader } from "../components/BrandLoader";
import {
  flushObservability,
  recordAnalyticsEvent,
} from "../utils/observability";
import { ChunkErrorBoundary } from "../components/ChunkErrorBoundary";
import { Best50Tab } from "./score/Best50Tab";
import type { MusicRow } from "../types/music";
import type { SyncScore } from "../types/syncScore";
import { useAuth } from "../providers/AuthContext";
import { useMusic } from "../providers/MusicContext";
import {
  cacheSyncLatest,
  getCachedProfile,
  getCachedSyncLatest,
  type CachedSyncLatest,
} from "../utils/offlineCache";
import { fetchLatestSync, type LatestSyncResult } from "../api/syncLatest";
import { scheduleIdleTask } from "../utils/idle";
import {
  loadAllScoresTab,
  loadLevelScoresTab,
  loadScoreHistoryTab,
  loadVersionScoresTab,
} from "../utils/prefetchChunks";
import classes from "./ScorePage.module.css";

const AllScoresTab = lazy(loadAllScoresTab);
const LevelScoresTab = lazy(loadLevelScoresTab);
const VersionScoresTab = lazy(loadVersionScoresTab);
const ScoreHistoryTab = lazy(loadScoreHistoryTab);

const SCORE_TABS = ["best", "levels", "versions", "history", "all"] as const;
type ScoreTab = (typeof SCORE_TABS)[number];

const VISIBILITY_REFRESH_COOLDOWN_MS = 30_000;
const MIN_TAB_DWELL_MS = 200;
const MAX_TAB_DWELL_MS = 600_000;

type LatestSyncPayload = {
  id?: string;
  scores?: SyncScore[];
  createdAt?: string;
  updatedAt?: string;
  lastMergedAt?: string;
  scoreUpdatedAt?: string;
  scoreVersion?: number;
};

type HydratedScoreCache = {
  raw: CachedSyncLatest;
  scores: SyncScore[];
  lastSyncAt: string | null;
  scoreVersion: number | null;
  etag: string | null;
};

function parseScoreTab(value: string | null): ScoreTab {
  return SCORE_TABS.includes(value as ScoreTab) ? (value as ScoreTab) : "best";
}

function readLastFriendCode() {
  try {
    return localStorage.getItem("lastFriendCode");
  } catch {
    return null;
  }
}

function isCacheOwnedByCurrentUser(
  offline: boolean,
  friendCode?: string | null,
) {
  if (offline) {
    return true;
  }
  const cachedFriendCode = getCachedProfile()?.friendCode;
  const knownFriendCode = friendCode ?? readLastFriendCode();
  return Boolean(
    cachedFriendCode && knownFriendCode && cachedFriendCode === knownFriendCode,
  );
}

async function readCachedScores(
  offline: boolean,
  friendCode?: string | null,
): Promise<HydratedScoreCache | null> {
  if (!isCacheOwnedByCurrentUser(offline, friendCode)) {
    return null;
  }
  const cached = await getCachedSyncLatest();
  if (!cached) {
    return null;
  }

  return {
    raw: cached,
    scores: Array.isArray(cached.scores) ? (cached.scores as SyncScore[]) : [],
    lastSyncAt:
      cached.lastMergedAt ?? cached.updatedAt ?? cached.createdAt ?? null,
    scoreVersion:
      typeof cached.scoreVersion === "number" ? cached.scoreVersion : null,
    etag: typeof cached.etag === "string" ? cached.etag : null,
  };
}

function resolveLastSyncAt(data: LatestSyncPayload): string | null {
  return data.lastMergedAt ?? data.updatedAt ?? data.createdAt ?? null;
}

function isSameRenderedSync(
  hasSync: boolean,
  res: LatestSyncResult<LatestSyncPayload>,
  prevVersion: number | null,
  prevSyncAt: string | null,
  nextVersion: number | null,
  nextSyncAt: string | null,
): boolean {
  if (!hasSync) {
    return false;
  }
  if (res.notModified) {
    return true;
  }
  return (
    nextVersion !== null &&
    prevVersion === nextVersion &&
    prevSyncAt === nextSyncAt
  );
}

function cacheSyncLatestWhenIdle(data: CachedSyncLatest) {
  scheduleIdleTask(() => {
    void cacheSyncLatest(data);
  }, 1000);
}

function preloadScoreTab(tab: ScoreTab) {
  if (tab === "levels") {
    void loadLevelScoresTab().catch(() => undefined);
  } else if (tab === "versions") {
    void loadVersionScoresTab().catch(() => undefined);
  } else if (tab === "history") {
    void loadScoreHistoryTab().catch(() => undefined);
  } else if (tab === "all") {
    void loadAllScoresTab().catch(() => undefined);
  }
}

function TabLoadingFallback() {
  return (
    <Center mih="70dvh">
      <BrandLoader compact />
    </Center>
  );
}

function useScoreTab() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [isPending, startTransition] = useTransition();
  const activeTab = parseScoreTab(searchParams.get("tab"));
  const setActiveTab = useCallback(
    (next: string | null) => {
      const tab = parseScoreTab(next);
      startTransition(() => {
        setSearchParams(
          (prev) => {
            const updated = new URLSearchParams(prev);
            if (tab === "best") {
              updated.delete("tab");
            } else {
              updated.set("tab", tab);
            }
            return updated;
          },
          { replace: true },
        );
      });
    },
    [setSearchParams, startTransition],
  );
  return { activeTab, setActiveTab, isPending };
}

function useScoreTabAnalytics(activeTab: ScoreTab) {
  const activeTabRef = useRef<ScoreTab>(activeTab);
  const visibleSinceRef = useRef<number | null>(null);

  const flushDwell = useCallback((tab: ScoreTab, useBeacon = false) => {
    const startedAt = visibleSinceRef.current;
    if (startedAt === null) {
      return;
    }
    visibleSinceRef.current = null;
    const rawMs = Math.round(performance.now() - startedAt);
    if (rawMs < MIN_TAB_DWELL_MS) {
      return;
    }
    recordAnalyticsEvent("score_tab_dwell", {
      tab,
      dwellMs: Math.min(rawMs, MAX_TAB_DWELL_MS),
    });
    if (useBeacon) {
      void flushObservability(true);
    }
  }, []);

  useEffect(() => {
    activeTabRef.current = activeTab;
    recordAnalyticsEvent(`score_tab_${activeTab}`);
    visibleSinceRef.current =
      document.visibilityState === "visible" ? performance.now() : null;
    return () => {
      flushDwell(activeTab);
    };
  }, [activeTab, flushDwell]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        flushDwell(activeTabRef.current, true);
      } else if (visibleSinceRef.current === null) {
        visibleSinceRef.current = performance.now();
      }
    };
    const handlePageHide = () => {
      flushDwell(activeTabRef.current, true);
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pagehide", handlePageHide);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pagehide", handlePageHide);
    };
  }, [flushDwell]);
}

function EmptySyncOverlay({ offline }: { offline: boolean }) {
  return (
    <Box
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        backdropFilter: "blur(2px)",
        backgroundColor:
          "light-dark(rgba(255, 255, 255, 0.45), rgba(20, 21, 23, 0.55))",
        borderRadius: 8,
        zIndex: 1,
      }}
    >
      <Stack align="center" gap="xs">
        {offline ? (
          <Text size="sm" c="dimmed">
            暂无离线缓存的成绩数据
          </Text>
        ) : (
          <Anchor component={Link} to="/app/sync">
            <Group gap={6} align="center">
              <IconRefresh size={16} />
              <span>同步数据以查看成绩</span>
            </Group>
          </Anchor>
        )}
      </Stack>
    </Box>
  );
}

function ScorePageTabs({
  activeTab,
  setActiveTab,
  isPending,
  scores,
  musics,
  lastSyncAt,
  loading,
  error,
}: {
  activeTab: ScoreTab;
  setActiveTab: (next: string | null) => void;
  isPending: boolean;
  scores: SyncScore[];
  musics: MusicRow[];
  lastSyncAt: string | null;
  loading: boolean;
  error: string | null;
}) {
  const panelClassName = isPending ? "msh-view-pending" : undefined;
  return (
    <Tabs
      value={activeTab}
      onChange={(value) => setActiveTab(value ?? "best")}
      keepMounted={false}
      classNames={{
        root: classes.tabsRoot,
        list: classes.tabsList,
        tab: classes.tab,
      }}
    >
      <Tabs.List>
        <Tabs.Tab value="best" leftSection={<IconTrophy size={16} />}>
          <span className={classes.tabLabelFull}>B50</span>
          <span className={classes.tabLabelShort}>B50</span>
        </Tabs.Tab>
        <Tabs.Tab
          value="levels"
          leftSection={<IconChartBar size={16} />}
          onMouseEnter={() => preloadScoreTab("levels")}
          onFocus={() => preloadScoreTab("levels")}
        >
          <span className={classes.tabLabelFull}>按等级</span>
          <span className={classes.tabLabelShort}>等级</span>
        </Tabs.Tab>
        <Tabs.Tab
          value="versions"
          leftSection={<IconCalendarStar size={16} />}
          onMouseEnter={() => preloadScoreTab("versions")}
          onFocus={() => preloadScoreTab("versions")}
        >
          <span className={classes.tabLabelFull}>按版本</span>
          <span className={classes.tabLabelShort}>版本</span>
        </Tabs.Tab>
        <Tabs.Tab
          value="history"
          leftSection={<IconHistory size={16} />}
          onMouseEnter={() => preloadScoreTab("history")}
          onFocus={() => preloadScoreTab("history")}
        >
          <span className={classes.tabLabelFull}>成绩历史</span>
          <span className={classes.tabLabelShort}>历史</span>
        </Tabs.Tab>
        <Tabs.Tab
          value="all"
          leftSection={<IconList size={16} />}
          onMouseEnter={() => preloadScoreTab("all")}
          onFocus={() => preloadScoreTab("all")}
        >
          <span className={classes.tabLabelFull}>全部成绩</span>
          <span className={classes.tabLabelShort}>全部</span>
        </Tabs.Tab>
      </Tabs.List>

      <Tabs.Panel value="best" pt="md" className={panelClassName}>
        <Best50Tab scores={scores} loading={loading} />
      </Tabs.Panel>

      <Tabs.Panel value="levels" pt="md" className={panelClassName}>
        <ChunkErrorBoundary resetKey={activeTab}>
          <Suspense fallback={<TabLoadingFallback />}>
            <LevelScoresTab
              scores={scores}
              musics={musics}
              lastSyncAt={lastSyncAt}
              loading={loading}
            />
          </Suspense>
        </ChunkErrorBoundary>
      </Tabs.Panel>

      <Tabs.Panel value="versions" pt="md" className={panelClassName}>
        <ChunkErrorBoundary resetKey={activeTab}>
          <Suspense fallback={<TabLoadingFallback />}>
            <VersionScoresTab
              scores={scores}
              musics={musics}
              lastSyncAt={lastSyncAt}
              loading={loading}
            />
          </Suspense>
        </ChunkErrorBoundary>
      </Tabs.Panel>

      <Tabs.Panel value="history" pt="md" className={panelClassName}>
        <ChunkErrorBoundary resetKey={activeTab}>
          <Suspense fallback={<TabLoadingFallback />}>
            <ScoreHistoryTab scores={scores} />
          </Suspense>
        </ChunkErrorBoundary>
      </Tabs.Panel>

      <Tabs.Panel value="all" pt="md" className={panelClassName}>
        <ChunkErrorBoundary resetKey={activeTab}>
          <Suspense fallback={<TabLoadingFallback />}>
            <AllScoresTab scores={scores} loading={loading} error={error} />
          </Suspense>
        </ChunkErrorBoundary>
      </Tabs.Panel>
    </Tabs>
  );
}

function useVisibilityScoreRefresh(
  token: string | null,
  offline: boolean,
  lastFetchedAtRef: MutableRefObject<number>,
  loadScores: (options?: { force?: boolean }) => Promise<void>,
) {
  useEffect(() => {
    if (!token || offline) {
      return;
    }

    const shouldRefreshNow = () =>
      Date.now() - lastFetchedAtRef.current >= VISIBILITY_REFRESH_COOLDOWN_MS;

    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible" && shouldRefreshNow()) {
        void loadScores({ force: true });
      }
    };
    const refreshFromPageCache = (event: PageTransitionEvent) => {
      if (event.persisted && shouldRefreshNow()) {
        void loadScores({ force: true });
      }
    };

    document.addEventListener("visibilitychange", refreshWhenVisible);
    window.addEventListener("pageshow", refreshFromPageCache);
    return () => {
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      window.removeEventListener("pageshow", refreshFromPageCache);
    };
  }, [lastFetchedAtRef, loadScores, offline, token]);
}

function ScorePageLoading() {
  return (
    <Center
      mih={{
        base: "calc(100dvh - 9rem)",
        sm: "calc(100dvh - 13rem)",
      }}
    >
      <BrandLoader />
    </Center>
  );
}

function useScoreSyncData(
  token: string | null,
  offline: boolean,
  friendCode: string | null,
) {
  const [scores, setScores] = useState<SyncScore[]>([]);
  const [lastSyncAt, setLastSyncAt] = useState<string | null>(null);
  const [loading, setLoading] = useState(() => Boolean(token || offline));
  const [error, setError] = useState<string | null>(null);

  const hasSync = Boolean(lastSyncAt) || scores.length > 0;
  const hasSyncRef = useRef(hasSync);
  const cacheHydratedRef = useRef(false);
  const lastFetchedAtRef = useRef<number>(0);
  const lastVersionRef = useRef<number | null>(null);
  const lastSyncAtRef = useRef<string | null>(null);
  const cachedEtagRef = useRef<string | null>(null);
  const cachedRawRef = useRef<CachedSyncLatest | null>(null);

  useEffect(() => {
    hasSyncRef.current = hasSync;
  }, [hasSync]);

  const applyCachedScores = useCallback(async () => {
    const cached = await readCachedScores(offline, friendCode);
    if (!cached) {
      return false;
    }

    hasSyncRef.current = Boolean(cached.lastSyncAt) || cached.scores.length > 0;
    setScores(cached.scores);
    setLastSyncAt(cached.lastSyncAt);
    lastVersionRef.current = cached.scoreVersion;
    lastSyncAtRef.current = cached.lastSyncAt;
    cachedEtagRef.current = cached.etag;
    cachedRawRef.current = cached.raw;
    return true;
  }, [friendCode, offline]);

  const clearScoresIfEmpty = useCallback(() => {
    if (!hasSyncRef.current) {
      setScores([]);
      setLastSyncAt(null);
    }
  }, []);

  const applyLatestSuccess = useCallback(
    (res: LatestSyncResult<LatestSyncPayload>) => {
      if (!res.data) {
        clearScoresIfEmpty();
        return;
      }

      lastFetchedAtRef.current = Date.now();
      if (res.etag) {
        cachedEtagRef.current = res.etag;
      }

      const data = res.data;
      const nextLastSyncAt = resolveLastSyncAt(data);
      const nextVersion =
        typeof data.scoreVersion === "number" ? data.scoreVersion : null;

      if (
        isSameRenderedSync(
          hasSyncRef.current,
          res,
          lastVersionRef.current,
          lastSyncAtRef.current,
          nextVersion,
          nextLastSyncAt,
        )
      ) {
        return;
      }

      if (Array.isArray(data.scores)) {
        setScores(data.scores);
        const nextCached: CachedSyncLatest = {
          id: data.id,
          etag: res.etag ?? cachedEtagRef.current,
          scores: data.scores,
          createdAt: data.createdAt,
          updatedAt: data.updatedAt,
          lastMergedAt: data.lastMergedAt,
          scoreUpdatedAt: data.scoreUpdatedAt,
          scoreVersion: data.scoreVersion,
        };
        cachedRawRef.current = nextCached;
        cacheSyncLatestWhenIdle(nextCached);
      } else {
        setScores([]);
      }

      setLastSyncAt(nextLastSyncAt);
      lastVersionRef.current = nextVersion;
      lastSyncAtRef.current = nextLastSyncAt;
    },
    [clearScoresIfEmpty],
  );

  const fallbackToCacheOrClear = useCallback(async () => {
    if (!(await applyCachedScores())) {
      clearScoresIfEmpty();
    }
  }, [applyCachedScores, clearScoresIfEmpty]);

  const loadScores = useCallback(
    async (options: { force?: boolean } = {}) => {
      if (!cacheHydratedRef.current) {
        cacheHydratedRef.current = true;
        const hydrated = await applyCachedScores();
        if (hydrated) {
          setLoading(false);
        }
      }

      if (offline) {
        if (!hasSyncRef.current) {
          await fallbackToCacheOrClear();
        }
        setLoading(false);
        return;
      }

      if (!token) {
        setLoading(false);
        return;
      }

      setLoading(!hasSyncRef.current);
      setError(null);

      try {
        const latestRes = await fetchLatestSync<LatestSyncPayload>(token, {
          force: options.force,
          ifNoneMatch: cachedEtagRef.current,
          fallbackData: cachedRawRef.current,
        });

        if (latestRes.status === 200) {
          applyLatestSuccess(latestRes);
          return;
        }
        if (latestRes.status !== 404 && !hasSyncRef.current) {
          setError(`获取成绩失败 (HTTP ${latestRes.status})`);
        }
        await fallbackToCacheOrClear();
      } catch (err) {
        if (!hasSyncRef.current) {
          setError((err as Error)?.message ?? "请求失败");
        }
        await fallbackToCacheOrClear();
      } finally {
        setLoading(false);
      }
    },
    [applyCachedScores, applyLatestSuccess, fallbackToCacheOrClear, offline, token],
  );

  useEffect(() => {
    void loadScores();
  }, [loadScores]);

  useVisibilityScoreRefresh(token, offline, lastFetchedAtRef, loadScores);

  return { scores, lastSyncAt, loading, error, hasSync };
}

export default function ScorePage() {
  const { token, offline, profile } = useAuth();
  const {
    musics,
    loading: musicLoading,
    error: musicError,
    reload: reloadMusics,
    ensureAliasesLoaded,
  } = useMusic();
  const { activeTab, setActiveTab, isPending } = useScoreTab();
  useScoreTabAnalytics(activeTab);
  const { scores, lastSyncAt, loading, error, hasSync } = useScoreSyncData(
    token,
    offline,
    profile?.friendCode ?? null,
  );

  useEffect(() => {
    if (!offline) {
      void ensureAliasesLoaded();
    }
  }, [ensureAliasesLoaded, offline]);

  const initialMusicLoading = musicLoading && musics.length === 0;
  if (loading || initialMusicLoading) {
    return <ScorePageLoading />;
  }

  if (musics.length === 0 && musicError && activeTab !== "history") {
    return (
      <Center mih="50dvh" px="md">
        <AppCard maw={420} w="100%">
          <Stack align="center" gap="sm" py="sm">
            <IconAlertTriangle size={28} color="var(--mantine-color-yellow-5)" />
            <Text fw={600} size="md">
              曲库加载失败
            </Text>
            <Text size="xs" c="dimmed" ta="center">
              可能是网络或 CDN 临时波动导致，你的成绩数据未丢失，请点击下方按钮重试。
            </Text>
            <Text size="xs" c="dimmed" ta="center" style={{ wordBreak: "break-word" }}>
              {musicError}
            </Text>
            <Button
              size="sm"
              variant="light"
              leftSection={<IconRefresh size={15} />}
              onClick={() => {
                recordAnalyticsEvent("music_catalog_retry_click", {
                  tab: activeTab,
                });
                void reloadMusics();
              }}
              loading={musicLoading}
            >
              重新加载曲库
            </Button>
          </Stack>
        </AppCard>
      </Center>
    );
  }

  const showEmptyOverlay = activeTab !== "history" && !hasSync && !error;

  return (
    <Stack gap="md">
      <Box style={{ position: "relative" }}>
        <Box
          style={{
            pointerEvents: showEmptyOverlay ? "none" : "auto",
            filter: showEmptyOverlay ? "blur(1px)" : "none",
            opacity: showEmptyOverlay ? 0.6 : 1,
            transition: "filter 120ms ease, opacity 120ms ease",
          }}
        >
          <ScorePageTabs
            activeTab={activeTab}
            setActiveTab={setActiveTab}
            isPending={isPending}
            scores={scores}
            musics={musics}
            lastSyncAt={lastSyncAt}
            loading={loading}
            error={error}
          />
        </Box>

        {showEmptyOverlay && <EmptySyncOverlay offline={offline} />}
      </Box>
    </Stack>
  );
}
