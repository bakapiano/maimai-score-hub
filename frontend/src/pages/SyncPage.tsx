import {
  Alert,
  Badge,
  Box,
  Button,
  Divider,
  Group,
  Loader,
  Progress,
  SimpleGrid,
  Stack,
  Switch,
  Text,
  Tooltip,
} from "@mantine/core";
import {
  IconChartBar,
  IconCloudUpload,
  IconClock,
  IconAlertTriangle,
  IconLogin,
  IconQrcode,
  IconRefresh,
  IconSend,
} from "@tabler/icons-react";
import { notifications } from "@mantine/notifications";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CabinetScoreJob,
  JobRecentStats,
  JobResponse as JobStatus,
} from "@maimai-score-hub/shared";

import { getStatistics } from "../api/appClient";
import { fetchLatestSync } from "../api/syncLatest";
import { PAGE_CARD_GAP } from "../theme";
import {
  createCabinetScoreJob,
  getActiveCabinetScoreJob,
} from "../api/cabinetScoreJobClient";
import {
  JobApiError,
  createJob,
  getActiveJobByFriendCode,
  getFriendshipStatus,
  verifyJob,
} from "../api/jobClient";
import { ProfileCard } from "../components/ProfileCard";
import { CabinetBindingCard } from "../components/CabinetBindingCard";
import { AppCard } from "../components/AppCard";
import { ProberUpdateCard } from "../components/ProberUpdateCard";
import {
  SyncMethodSelector,
  type SyncMethod,
} from "../components/SyncMethodSelector";
import { QrCredentialInput } from "../components/QrCredentialInput";
import { ScoreOcrImport } from "../features/score-ocr/ScoreOcrImport";
import { AndroidLocalUpdatePanel } from "../features/android-update/AndroidLocalUpdatePanel";
import { getAndroidUpdateBridge } from "../features/android-update/androidUpdateBridge";
import { useAndroidUpdateAvailability } from "../features/android-update/useAndroidUpdateAvailability";
import { SyncMetric } from "../components/SyncMetric";
import { SyncStatusSummary } from "../components/SyncStatusSummary";
import { FriendRequestAcceptanceAlert } from "../components/FriendRequestVerification";
import { recordAnalyticsEvent } from "../utils/observability";
import {
  formatDxnetErrorMessage,
  formatUserFacingError,
} from "../utils/errorMessages";
import { type AuthProfile, useAuth } from "../providers/AuthContext";
import { useMusic } from "../providers/MusicContext";
import { useNavigate } from "react-router-dom";
import {
  hasExistingDxnetScores,
  selectDxnetDifficulties,
} from "../utils/dxnetDifficultySelection";
import {
  useCabinetJobPolling,
  useDxnetJobPolling,
} from "../hooks/useSyncJobPolling";
import { useAttendanceCalendar } from "../hooks/useAttendanceCalendar";
import { ScoreHistoryHeatmap } from "./score/ScoreHistoryHeatmap";
import {
  getCachedActiveJobs,
  getCachedDxnetStats,
  getCachedLastSyncMemory,
  invalidateCachedActiveJobs,
  isRunningDxnetJob,
  setCachedActiveJobs,
  setCachedDxnetStats,
  setCachedLastSyncMemory,
  type LatestSyncPayload,
  type SyncPageLastSyncInfo,
} from "./syncPageCache";
import {
  formatSyncElapsedTime,
  formatSyncRelativeDate,
  readCachedLastSyncSummary,
  readCachedLastSyncWhenIdle,
  rememberLastSync,
} from "./syncPageStorage";

type UserProfileResponse = AuthProfile;

type LastSyncInfo = SyncPageLastSyncInfo;

const DXNET_LOW_SUCCESS_RATE_THRESHOLD = 60;
const DXNET_STATS_MIN_TERMINAL_COUNT = 10;

const DIFFICULTY_NAMES: Record<number, string> = {
  0: "BASIC",
  1: "ADVANCED",
  2: "EXPERT",
  3: "MASTER",
  4: "Re:MASTER",
  10: "宴会场",
};

function exportStatusColor(status: string) {
  return status === "success"
    ? "green"
    : status === "skipped"
      ? "yellow"
      : status === "pending" || status === "processing"
        ? "blue"
        : "red";
}

function exportStatusLabel(status: string, message?: string) {
  const base =
    status === "success"
      ? "自动导出成功"
      : status === "skipped"
        ? "已跳过自动导出"
        : status === "pending" || status === "processing"
          ? "正在自动导出"
          : "自动导出失败";
  return message ? `${base}：${message}` : base;
}

function settledValue<T>(result: PromiseSettledResult<T>): T | null {
  return result.status === "fulfilled" ? result.value : null;
}

/**
 * Section heading used at the top level of SyncPage. Keeps the visual
 * rhythm consistent across "同步成绩 / 二维码绑定 /
 * 更新查分器" without each section reinventing its own title row.
 */
function SectionHeader({
  icon,
  title,
}: {
  icon: React.ReactNode;
  title: string;
}) {
  return (
    <Group gap="xs" align="center">
      <Box
        style={{
          width: 28,
          height: 28,
          borderRadius: 7,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          background: "var(--mantine-color-gray-light)",
          color: "var(--mantine-color-gray-light-color)",
        }}
      >
        {icon}
      </Box>
      <Text fw={700} size="md" style={{ lineHeight: 1.2 }}>
        {title}
      </Text>
    </Group>
  );
}

function getSyncStatusView({
  lastSync,
  loading,
  syncStatus,
}: {
  lastSync: LastSyncInfo | null;
  loading: boolean;
  syncStatus: JobStatus | null;
}) {
  if (loading) {
    return { color: "gray", label: "加载中", text: null };
  }
  if (!syncStatus) {
    return lastSync
      ? {
          color: "green",
          label: `上次更新 ${formatSyncElapsedTime(
            lastSync.lastMergedAt ?? lastSync.updatedAt,
          )}`,
          text: null,
        }
      : { color: "gray", label: "未同步", text: null };
  }
  if (syncStatus.status === "completed") {
    return { color: "green", label: "已完成", text: null };
  }
  if (syncStatus.status === "failed" || syncStatus.status === "canceled") {
    return { color: "red", label: "同步失败", text: null };
  }
  if (syncStatus.status === "queued") {
    return { color: "gray", label: "排队中", text: null };
  }
  return {
    color: "blue",
    label: "同步中",
    text: "正在从 maimai DX NET 更新成绩",
  };
}

function getSyncStageText(syncStatus: JobStatus | null) {
  if (!syncStatus) {
    return "等待开始";
  }
  if (syncStatus.stage === "send_request") {
    return "发送好友申请";
  }
  if (syncStatus.stage === "wait_acceptance") {
    return "等待好友确认";
  }
  if (syncStatus.stage === "update_score") {
    return "更新成绩";
  }
  if (syncStatus.status === "queued") {
    return "排队中";
  }
  if (syncStatus.status === "completed") {
    return "已完成";
  }
  if (syncStatus.status === "failed") {
    return "失败";
  }
  if (syncStatus.status === "canceled") {
    return "已取消";
  }
  return "同步中";
}

function getCabinetSyncStatusView(job: CabinetScoreJob | null) {
  if (!job) {
    return {
      color: "gray",
      label: "等待二维码",
      text: null,
    };
  }
  if (job.cleanupStatus === "pending") {
    return {
      color: "orange",
      label: "清理中",
      text: "正在退出机台会话",
    };
  }
  if (job.cleanupStatus === "unconfirmed") {
    return {
      color: "red",
      label: "等待会话释放",
      text: "暂未确认会话退出，请稍后重试",
    };
  }
  if (job.status === "completed") {
    return { color: "green", label: "已完成", text: null };
  }
  if (job.status === "failed") {
    return { color: "red", label: "同步失败", text: null };
  }
  if (job.status === "queued") {
    return { color: "gray", label: "排队中", text: null };
  }
  return { color: "blue", label: "同步中", text: "正在读取完整机台成绩" };
}

function getCabinetStageText(job: CabinetScoreJob | null) {
  const labels: Record<CabinetScoreJob["stage"], string> = {
    queued: "排队中",
    qr_auth: "验证二维码",
    preview: "检查登录状态",
    login: "登录机台服务",
    get_music: "读取完整成绩",
    logout: "安全退出",
    cleanup: "清理登录状态",
    persist: "保存成绩",
  };
  return job ? labels[job.stage] : "等待开始";
}

function getSyncProgress(syncStatus: JobStatus | null) {
  if (!syncStatus?.scoreProgress) {
    return null;
  }
  const { completedDiffs, totalDiffs } = syncStatus.scoreProgress;
  const percent =
    totalDiffs > 0 ? (completedDiffs.length / totalDiffs) * 100 : 0;
  return { completedDiffs, totalDiffs, percent };
}

function usesEmbeddedUpdateFlow(syncMethod: SyncMethod) {
  return syncMethod === "image_ocr" || syncMethod === "android_local";
}

function usesBackendSyncControls(syncMethod: SyncMethod) {
  return syncMethod === "dxnet_bot" || syncMethod === "cabinet_qr";
}

function getSyncPageViewState(input: {
  syncMethod: SyncMethod;
  cabinetStatus: CabinetScoreJob | null;
  syncStatus: JobStatus | null;
  cabinetSyncing: boolean;
  dxnetSyncing: boolean;
  hasCabinetUserId: boolean;
  dxnetStats: JobRecentStats | null;
  lastSync: LastSyncInfo | null;
  pageLoading: boolean;
}) {
  const isCabinet = input.syncMethod === "cabinet_qr";
  const dxnetTerminalCount =
    (input.dxnetStats?.completedCount ?? 0) +
    (input.dxnetStats?.failedCount ?? 0);
  return {
    syncStatusView: isCabinet
      ? getCabinetSyncStatusView(input.cabinetStatus)
      : getSyncStatusView({
          lastSync: input.lastSync,
          loading: input.pageLoading,
          syncStatus: input.syncStatus,
        }),
    syncStageText: isCabinet
      ? getCabinetStageText(input.cabinetStatus)
      : getSyncStageText(input.syncStatus),
    effectiveSyncJobStatus: isCabinet
      ? input.cabinetStatus?.status
      : input.syncStatus?.status,
    selectedSyncing: isCabinet
      ? input.cabinetSyncing
      : input.dxnetSyncing,
    cabinetBindingRequired: isCabinet && !input.hasCabinetUserId,
    dxnetTerminalCount,
    dxnetSuccessRate: input.dxnetStats?.successRate ?? 0,
    showDxnetHealthWarning:
      input.dxnetStats !== null &&
      dxnetTerminalCount >= DXNET_STATS_MIN_TERMINAL_COUNT &&
      input.dxnetStats.successRate < DXNET_LOW_SUCCESS_RATE_THRESHOLD,
  };
}

function AutoExportBadgeItem({
  name,
  item,
}: {
  name: string;
  item: { status: string; message?: string };
}) {
  const isRunning = item.status === "pending" || item.status === "processing";
  const color = exportStatusColor(item.status);
  return (
    <Tooltip
      label={exportStatusLabel(item.status, item.message)}
      openDelay={200}
      withArrow
    >
      <Badge
        variant={isRunning ? "light" : "dot"}
        radius="md"
        size="sm"
        color={color}
        leftSection={isRunning ? <Loader size={10} color={color} /> : undefined}
        style={{ flexShrink: 0, textTransform: "none" }}
      >
        {name}
      </Badge>
    </Tooltip>
  );
}

function AutoExportBadges({
  result,
}: {
  result: LastSyncInfo["autoExportResult"];
}) {
  if (!result) {
    return (
      <Text size="sm" c="dimmed">
        未启用
      </Text>
    );
  }

  return (
    <Group gap={6} wrap="nowrap">
      {result.divingFish && (
        <AutoExportBadgeItem name="水鱼" item={result.divingFish} />
      )}
      {result.lxns && (
        <AutoExportBadgeItem name="落雪" item={result.lxns} />
      )}
    </Group>
  );
}

function DxnetDifficultySwitch({
  isDxnet,
  hasExistingScores,
  checked,
  disabled,
  onChange,
}: {
  isDxnet: boolean;
  hasExistingScores: boolean;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  if (!isDxnet || !hasExistingScores) {
    return null;
  }
  return (
    <Switch
      checked={checked}
      onChange={(event) => onChange(event.currentTarget.checked)}
      disabled={disabled}
      label="更新全部难度"
      description="默认更新全部难度（含绿谱与黄谱），关闭后仅更新红谱及以上"
    />
  );
}

function SyncMethodAlerts({
  syncMethod,
  dxnetError,
  syncStatusError,
  syncStatusErrorCode,
  dxnetSyncing,
  hasCabinetUserId,
  onRetryDxnet,
  onFallbackManualFriend,
  onSwitchToCabinetQr,
  cabinetError,
  cabinetStatusError,
}: {
  syncMethod: SyncMethod;
  dxnetError: string | null;
  syncStatusError?: string | null;
  syncStatusErrorCode?: JobStatus["errorCode"];
  dxnetSyncing: boolean;
  hasCabinetUserId: boolean;
  onRetryDxnet: () => void;
  onFallbackManualFriend: () => void;
  onSwitchToCabinetQr: () => void;
  cabinetError: string | null;
  cabinetStatusError?: CabinetScoreJob["error"] | null;
}) {
  const isFriendLimitReached =
    syncStatusErrorCode === "cabinet_friend_limit_reached";

  return (
    <>
      {syncMethod === "dxnet_bot" && dxnetError && (
        <Alert color="red">{dxnetError}</Alert>
      )}
      {syncMethod === "dxnet_bot" &&
        syncStatusError &&
        (isFriendLimitReached ? (
          <Alert
            color="orange"
            variant="light"
            icon={<IconAlertTriangle size={18} />}
            title="自动加好友失败（好友数可能已满 100 人）"
            radius="md"
          >
            <Stack gap="xs">
              <Text size="sm">
                你的舞萌好友可能已满 100 人，请删除 1 位好友后重试，或改用下方其他方式更新。
              </Text>
              <Group gap="xs" wrap="wrap">
                <Button
                  size="xs"
                  variant="filled"
                  color="orange"
                  disabled={dxnetSyncing}
                  onClick={onRetryDxnet}
                >
                  重试更新
                </Button>
                <Button
                  size="xs"
                  variant="light"
                  color="blue"
                  disabled={dxnetSyncing}
                  onClick={onFallbackManualFriend}
                >
                  改用手动加好友
                </Button>
                {hasCabinetUserId && (
                  <Button
                    size="xs"
                    variant="subtle"
                    color="gray"
                    disabled={dxnetSyncing}
                    onClick={onSwitchToCabinetQr}
                  >
                    改用二维码直接更新
                  </Button>
                )}
              </Group>
            </Stack>
          </Alert>
        ) : (
          <Alert color="red" variant="light" title="错误" radius="md">
            {formatDxnetErrorMessage(syncStatusErrorCode, syncStatusError)}
          </Alert>
        ))}
      {syncMethod === "cabinet_qr" && cabinetError && (
        <Alert color="red">{cabinetError}</Alert>
      )}
      {syncMethod === "cabinet_qr" && cabinetStatusError && (
        <Alert color="red" variant="light" title="错误" radius="md">
          {formatUserFacingError(cabinetStatusError.message, {
            fallback: "二维码同步失败，请稍后重试",
          })}
          {cabinetStatusError.retryAfter
            ? `（${new Date(cabinetStatusError.retryAfter).toLocaleString("zh-CN")} 后可重试）`
            : ""}
        </Alert>
      )}
    </>
  );
}

export default function SyncPage() {
  const {
    token,
    offline,
    setOffline,
    profile,
    profileLoading,
    profileError: authProfileError,
    refreshProfile,
  } = useAuth();
  const {
    musics,
    loading: musicLoading,
    error: musicError,
  } = useMusic();
  const navigate = useNavigate();
  const androidUpdateAvailable = useAndroidUpdateAvailability();
  const attendance = useAttendanceCalendar({
    token,
    offline,
    friendCode: profile?.friendCode,
  });

  // Profile state
  const [profileError, setProfileError] = useState<string | null>(null);

  // Last sync info (hydrate synchronously from memory cache, then localStorage summary)
  const initialLastSync =
    getCachedLastSyncMemory(token) ?? readCachedLastSyncSummary();
  const initialActiveJobs = getCachedActiveJobs(token)?.value ?? null;
  const [lastSync, setLastSync] = useState<LastSyncInfo | null>(
    () => initialLastSync,
  );
  const hasExistingScores = hasExistingDxnetScores(lastSync?.scoreCount);

  // Sync job state
  const [syncMethod, setSyncMethod] = useState<SyncMethod>(() => {
    if (initialActiveJobs?.cabinetJob) {
      return "cabinet_qr";
    }
    const stored =
      typeof window === "undefined"
        ? null
        : window.localStorage.getItem("sync_update_method");
    if (stored === "cabinet_qr" || stored === "image_ocr") {
      return stored;
    }
    return stored === "android_local" && getAndroidUpdateBridge()
      ? stored
      : "dxnet_bot";
  });
  const [syncJobId, setSyncJobId] = useState<string | null>(
    () => initialActiveJobs?.dxnetJob?.id ?? null,
  );
  const [syncStatus, setSyncStatus] = useState<JobStatus | null>(
    () => initialActiveJobs?.dxnetJob ?? null,
  );
  const [cabinetJobId, setCabinetJobId] = useState<string | null>(
    () => initialActiveJobs?.cabinetJob?.id ?? null,
  );
  const [cabinetStatus, setCabinetStatus] = useState<CabinetScoreJob | null>(
    () => initialActiveJobs?.cabinetJob ?? null,
  );
  const [qrText, setQrText] = useState("");
  const [dxnetSyncing, setDxnetSyncing] = useState(() =>
    isRunningDxnetJob(initialActiveJobs?.dxnetJob),
  );
  const [cabinetSyncing, setCabinetSyncing] = useState(() =>
    Boolean(initialActiveJobs?.cabinetJob),
  );
  const [dxnetError, setDxnetError] = useState<string | null>(null);
  const [cabinetError, setCabinetError] = useState<string | null>(null);
  const [dxnetStats, setDxnetStats] = useState<JobRecentStats | null>(
    () => getCachedDxnetStats()?.value ?? null,
  );
  const [syncMethodSwitchCount, setSyncMethodSwitchCount] = useState(0);
  const [updateAllDifficulties, setUpdateAllDifficulties] = useState(() => {
    if (typeof window === "undefined") {
      return true;
    }
    try {
      const stored = window.localStorage.getItem(
        "dxnet_update_all_difficulties_v2",
      );
      if (stored === "0") {
        return false;
      }
      if (stored === "1") {
        return true;
      }
    } catch {
      // Ignore unavailable localStorage.
    }
    return true;
  });
  const latestRequestSeqRef = useRef(0);
  const initialHydrated = Boolean(profile || initialLastSync);
  const hasHydratedRef = useRef(initialHydrated);

  // Only show cold-load spinner when there is neither profile nor lastSync snapshot yet.
  const [loading, setLoading] = useState(!initialHydrated);
  const effectiveProfileError = profileError ?? authProfileError;
  const pageLoading = loading || (profileLoading && !profile);

  // Fetch last sync info
  const loadLastSync = useCallback(
    async (options: { force?: boolean } = {}) => {
      if (!token) {
        return;
      }

      const requestSeq = ++latestRequestSeqRef.current;
      const res = await fetchLatestSync<LatestSyncPayload>(token, options);
      if (requestSeq !== latestRequestSeqRef.current) {
        return;
      }

      const nextLastSync = res.ok ? rememberLastSync(res.data) : null;
      if (res.ok && nextLastSync) {
        setCachedLastSyncMemory(token, nextLastSync);
        setLastSync(nextLastSync);
      } else {
        // Keep the last known sync visible across transient mobile resume
        // failures. A real first-time no-sync user still has no cached value.
        setLastSync((current) => current ?? readCachedLastSyncSummary());
      }
    },
    [token],
  );

  // Fetch profile
  const loadProfile = useCallback(async () => {
    if (!token) {
      return null;
    }

    setProfileError(null);

    try {
      const nextProfile = await refreshProfile({ force: true });
      if (!nextProfile) {
        setProfileError("加载失败");
      }
      return nextProfile;
    } catch (err) {
      setProfileError(err instanceof Error ? err.message : "加载失败");
      return null;
    }
  }, [token, refreshProfile]);

  // Load profile and last sync on mount (SWR: revalidate silently when a snapshot already exists)
  useEffect(() => {
    if (!token) {
      return;
    }

    let cancelled = false;
    const silentRevalidate = hasHydratedRef.current;

    const doLoad = async () => {
      if (!silentRevalidate) {
        setLoading(true);
      }
      setProfileError(null);

      // Kick off independent requests in parallel. Profile and latest sync
      // are memory-cached across quick tab switches.
      const profilePromise = refreshProfile();
      const syncPromise = fetchLatestSync<LatestSyncPayload>(token);

      let loadedProfile: UserProfileResponse | null = null;
      try {
        loadedProfile = await profilePromise;
      } catch (err) {
        if (!cancelled) {
          setProfileError(err instanceof Error ? err.message : "加载失败");
        }
      }
      if (cancelled) {
        return;
      }

      // Revalidate active jobs in the background without blocking initial UI controls
      // once a snapshot exists. Skip if checked within ACTIVE_JOBS_CACHE_TTL_MS with no active job.
      const activeJobsPromise =
        loadedProfile?.friendCode && !getCachedActiveJobs(token)?.fresh
          ? Promise.allSettled([
              getActiveJobByFriendCode(loadedProfile.friendCode, token),
              getActiveCabinetScoreJob(token),
            ]).then(([activeJobResult, cabinetActiveResult]) => {
              if (cancelled) {
                return;
              }
              const cabinetActiveJob =
                settledValue(cabinetActiveResult)?.job ?? null;
              const activeJob = settledValue(activeJobResult)?.job ?? null;
              setCachedActiveJobs(token, {
                dxnetJob: activeJob,
                cabinetJob: cabinetActiveJob,
              });
              if (cabinetActiveJob) {
                setSyncMethod("cabinet_qr");
                setCabinetJobId(cabinetActiveJob.id);
                setCabinetStatus(cabinetActiveJob);
                setCabinetSyncing(true);
              }
              if (activeJob) {
                setSyncJobId(activeJob.id);
                setSyncStatus(activeJob);
                if (isRunningDxnetJob(activeJob)) {
                  setDxnetSyncing(true);
                }
              }
            })
          : null;

      const syncRes = await syncPromise.catch(() => null);
      if (cancelled) {
        return;
      }
      const nextLastSync = syncRes?.ok
        ? rememberLastSync(syncRes.data)
        : null;
      if (syncRes?.ok && nextLastSync) {
        setCachedLastSyncMemory(token, nextLastSync);
        setLastSync(nextLastSync);
      } else {
        const cachedLastSync = await readCachedLastSyncWhenIdle();
        if (cancelled) {
          return;
        }
        setLastSync((current) => current ?? cachedLastSync);
      }

      if (!silentRevalidate && activeJobsPromise) {
        await activeJobsPromise;
        if (cancelled) {
          return;
        }
      }

      hasHydratedRef.current = true;
      setLoading(false);
    };

    void doLoad();

    return () => {
      cancelled = true;
    };
  }, [token, refreshProfile]);

  useEffect(() => {
    window.localStorage.setItem("sync_update_method", syncMethod);
  }, [syncMethod]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        "dxnet_update_all_difficulties_v2",
        updateAllDifficulties ? "1" : "0",
      );
    } catch {
      // Ignore unavailable localStorage.
    }
  }, [updateAllDifficulties]);

  useEffect(() => {
    if (syncMethod !== "dxnet_bot") {
      return;
    }

    const cachedStats = getCachedDxnetStats();
    if (cachedStats?.fresh) {
      return;
    }

    let cancelled = false;

    void getStatistics()
      .then((statistics) => {
        if (!cancelled) {
          setCachedDxnetStats(statistics.dxnetJobs);
          setDxnetStats(statistics.dxnetJobs);
        }
      })
      .catch(() => {
        // Keep last known stats on transient network error.
      });

    return () => {
      cancelled = true;
    };
  }, [syncMethod]);

  const clearPreviousDxnetJob = useCallback(() => {
    setDxnetError(null);
    setSyncJobId(null);
    setSyncStatus(null);
  }, []);

  const clearPreviousCabinetJob = useCallback(() => {
    setCabinetError(null);
    setCabinetJobId(null);
    setCabinetStatus(null);
  }, []);

  const startUpdateScoreJob = useCallback(
    async (friendshipJobId?: string) => {
      if (!token) {
        return;
      }
      clearPreviousDxnetJob();
      const diffsToScrape = selectDxnetDifficulties(
        hasExistingScores,
        updateAllDifficulties,
      );
      const res = await createJob(
        {
          jobType: "update_score",
          ...(friendshipJobId ? { friendshipJobId } : {}),
          ...(diffsToScrape ? { diffsToScrape } : {}),
        },
        token,
      );
      invalidateCachedActiveJobs(token);
      setSyncJobId(res.jobId);
      setSyncStatus(res.job);
    },
    [clearPreviousDxnetJob, hasExistingScores, token, updateAllDifficulties],
  );

  const startFriendshipJob = useCallback(async () => {
    if (!token) {
      return;
    }
    clearPreviousDxnetJob();
    notifications.show({
      title: "需要先成为好友",
      message: "Bot 将先发送好友申请，接受后会自动开始更新成绩",
      color: "blue",
    });
    const res = await createJob({ jobType: "send_friend_request" }, token);
    setSyncJobId(res.jobId);
    setSyncStatus(res.job);
  }, [clearPreviousDxnetJob, token]);

  const startManualFriendshipFallback = useCallback(async () => {
    if (!token || !profile?.friendCode) {
      return;
    }
    clearPreviousDxnetJob();
    setDxnetSyncing(true);
    try {
      await startFriendshipJob();
    } catch (error) {
      setDxnetSyncing(false);
      const message = error instanceof Error ? error.message : "未知错误";
      setDxnetError(`创建手动加好友任务失败: ${message}`);
    }
  }, [clearPreviousDxnetJob, profile?.friendCode, startFriendshipJob, token]);

  const startCabinetSync = useCallback(
    async (payload: string | FormData) => {
      if (!token || !profile?.hasCabinetUserId) {
        return;
      }
      clearPreviousCabinetJob();
      setCabinetSyncing(true);
      try {
        const created = await createCabinetScoreJob(payload, token);
        invalidateCachedActiveJobs(token);
        setCabinetJobId(created.jobId);
        setCabinetStatus(created.job);
        setQrText("");
        recordAnalyticsEvent("sync_started", { method: "cabinet_qr" });
      } catch (error) {
        setCabinetSyncing(false);
        const message =
          error instanceof Error ? error.message : "二维码任务创建失败";
        setCabinetError(message);
      }
    },
    [clearPreviousCabinetJob, profile?.hasCabinetUserId, token],
  );

  // Start sync
  const startSync = useCallback(async () => {
    if (!token) {
      return;
    }
    if (usesEmbeddedUpdateFlow(syncMethod)) {
      return;
    }
    if (syncMethod === "cabinet_qr") {
      const value = qrText.trim();
      if (!value || !profile?.hasCabinetUserId) {
        return;
      }
      await startCabinetSync(value);
      return;
    }
    if (!profile?.friendCode) {
      return;
    }

    clearPreviousDxnetJob();
    setDxnetSyncing(true);
    recordAnalyticsEvent("sync_started", {
      method: "dxnet",
      friendCode: profile.friendCode,
    });

    try {
      const friendship = await getFriendshipStatus(token);
      if (friendship.isFriend || friendship.hasCabinetUserId) {
        await startUpdateScoreJob();
      } else {
        await startFriendshipJob();
      }
    } catch (error) {
      let finalError: unknown = error;
      if (error instanceof JobApiError && error.code === "needs_friendship") {
        try {
          await startFriendshipJob();
          return;
        } catch (fallbackError) {
          finalError = fallbackError;
        }
      }
      setDxnetSyncing(false);
      const errorMessage =
        finalError instanceof Error ? finalError.message : "未知错误";
      setDxnetError(`创建同步任务失败: ${errorMessage}`);
    }
  }, [
    clearPreviousDxnetJob,
    profile,
    qrText,
    startCabinetSync,
    startFriendshipJob,
    startUpdateScoreJob,
    syncMethod,
    token,
  ]);

  useDxnetJobPolling({
    jobId: syncJobId,
    syncing: dxnetSyncing,
    token,
    deadlineAt: syncStatus?.deadlineAt,
    setStatus: setSyncStatus,
    setError: setDxnetError,
    stop: () => setDxnetSyncing(false),
    startScoreJob: startUpdateScoreJob,
    completed: (job) => {
      invalidateCachedActiveJobs(token);
      recordAnalyticsEvent("sync_completed", {
        method: "dxnet",
        jobId: job.id,
        jobType: job.jobType,
      });
      void loadProfile();
      void loadLastSync({ force: true });
      attendance.refresh();
      window.setTimeout(
        () => void loadLastSync({ force: true }).catch(() => undefined),
        3_000,
      );
    },
    failed: (job) => {
      invalidateCachedActiveJobs(token);
      recordAnalyticsEvent("sync_failed", {
        method: "dxnet",
        jobId: job.id,
        jobType: job.jobType,
        status: job.status,
      });
    },
  });

  useCabinetJobPolling({
    jobId: cabinetJobId,
    syncing: cabinetSyncing,
    token,
    createdAt: cabinetStatus?.createdAt,
    setStatus: setCabinetStatus,
    setError: setCabinetError,
    stop: () => setCabinetSyncing(false),
    completed: (job) => {
      invalidateCachedActiveJobs(token);
      recordAnalyticsEvent("sync_completed", {
        jobId: job.id,
        method: "cabinet_qr",
      });
      void loadProfile();
      void loadLastSync({ force: true });
      attendance.refresh();
    },
    failed: (job) => {
      invalidateCachedActiveJobs(token);
      recordAnalyticsEvent("sync_failed", {
        jobId: job.id,
        method: "cabinet_qr",
        errorCode: job.error?.code ?? "",
      });
    },
  });

  const verifySyncJob = async () => {
    if (!syncJobId || !token) {
      throw new Error("同步任务不存在或已过期");
    }

    const res = await verifyJob(syncJobId, token);
    setSyncStatus(res.job);
    setDxnetSyncing(true);
  };

  const progress = getSyncProgress(syncStatus);
  const {
    syncStatusView,
    syncStageText,
    effectiveSyncJobStatus,
    selectedSyncing,
    cabinetBindingRequired,
    dxnetTerminalCount,
    dxnetSuccessRate,
    showDxnetHealthWarning,
  } = getSyncPageViewState({
    syncMethod,
    cabinetStatus,
    syncStatus,
    cabinetSyncing,
    dxnetSyncing,
    hasCabinetUserId: profile?.hasCabinetUserId ?? false,
    dxnetStats,
    lastSync,
    pageLoading,
  });
  return (
    <Box style={{ position: "relative" }}>
      {offline && (
        <Box
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "flex-start",
            paddingTop: 48,
            gap: 12,
            backdropFilter: "blur(4px)",
            backgroundColor:
              "light-dark(rgba(255, 255, 255, 0.45), rgba(20, 21, 23, 0.55))",
            borderRadius: 8,
            zIndex: 10,
          }}
        >
          <Text fw={600} size="lg">
            需要登录
          </Text>
          <Text size="sm" c="dimmed">
            同步数据功能需要登录后才能使用
          </Text>
          <Button
            leftSection={<IconLogin size={16} />}
            onClick={() => {
              setOffline(false);
              navigate("/login", { replace: true });
            }}
          >
            前往登录
          </Button>
        </Box>
      )}
      <Stack gap={PAGE_CARD_GAP} mx="auto" w="100%">
        {/* Profile Section */}

        {effectiveProfileError && (
          <Alert color="red">{effectiveProfileError}</Alert>
        )}

        {pageLoading && !profile?.profile && (
          <AppCard h={160}>
            <Group justify="center" h="100%">
              <Loader size="sm" />
            </Group>
          </AppCard>
        )}

        {profile?.profile && (
          <ProfileCard
            profile={profile.profile}
            footer={
              token && !offline ? (
                <ScoreHistoryHeatmap
                  days={attendance.days}
                  dayStartHour={attendance.dayStartHour}
                  loadedFromTimestamp={attendance.from}
                  embedded
                  readOnly
                  hideFooter
                  onNavigate={() => navigate("/app/scores?tab=history")}
                />
              ) : null
            }
          />
        )}

        {/* Sync Section */}
        <Stack gap="md">
          <Stack gap="xs">
            <AppCard compact>
              <Stack gap="md">
                <SectionHeader
                  icon={<IconCloudUpload size={16} />}
                  title="同步成绩"
                />
                <SyncMethodSelector
                  value={syncMethod}
                  androidAvailable={androidUpdateAvailable}
                  androidPanel={
                    <AndroidLocalUpdatePanel
                      onCompleted={() => {
                        void loadLastSync({ force: true });
                        attendance.refresh();
                      }}
                    />
                  }
                  onChange={(value) => {
                    if (value !== syncMethod) {
                      setSyncMethodSwitchCount((count) => count + 1);
                    }
                    setSyncMethod(value);
                    if (value !== "cabinet_qr") {
                      setQrText("");
                    }
                  }}
                />

                {syncMethod !== "android_local" && (
                  <Stack
                    key={syncMethod}
                    gap="md"
                    className={
                      syncMethodSwitchCount > 0 ? "msh-view-enter" : undefined
                    }
                  >
                    {syncMethod === "dxnet_bot" && showDxnetHealthWarning && (
                  <Alert
                    color="orange"
                    variant="light"
                    icon={<IconAlertTriangle size={18} />}
                    title={`DX Net 近 1 小时成功率仅 ${dxnetSuccessRate.toFixed(1)}%（${dxnetTerminalCount} 个已结束任务），建议改用二维码更新`}
                    radius="md"
                  />
                )}

                {syncMethod === "cabinet_qr" &&
                  (cabinetBindingRequired ? (
                    <Alert color="orange" variant="light">
                      请先在下方完成二维码绑定后再使用。
                    </Alert>
                  ) : (
                    <Stack gap="sm">
                      <QrCredentialInput
                        value={qrText}
                        onChange={setQrText}
                        onFile={(file) => {
                          const form = new FormData();
                          form.append("image", file);
                          void startCabinetSync(form);
                        }}
                        disabled={
                          cabinetSyncing ||
                          pageLoading ||
                          !profile?.hasCabinetUserId
                        }
                      />
                      {cabinetStatus?.progress && (
                        <Text size="sm" c="dimmed">
                          已读取 {cabinetStatus.progress.detailsFetched}{" "}
                          条成绩详情
                        </Text>
                      )}
                    </Stack>
                  ))}

                {syncMethod === "image_ocr" && (
                  <Stack gap="sm">
                    {musicError && musics.length === 0 ? (
                      <Alert color="red">乐曲信息加载失败：{musicError}</Alert>
                    ) : (
                      <ScoreOcrImport
                        musics={musics}
                        disabled={
                          pageLoading || musicLoading || musics.length === 0
                        }
                        onImported={() => {
                          void loadLastSync({ force: true });
                          attendance.refresh();
                        }}
                      />
                    )}
                    {musicLoading && musics.length === 0 && (
                      <Group gap="xs">
                        <Loader size="xs" />
                        <Text size="sm" c="dimmed">
                          正在加载乐曲信息…
                        </Text>
                      </Group>
                    )}
                  </Stack>
                )}

                <DxnetDifficultySwitch
                  isDxnet={syncMethod === "dxnet_bot"}
                  hasExistingScores={hasExistingScores}
                  checked={updateAllDifficulties}
                  disabled={dxnetSyncing || pageLoading}
                  onChange={setUpdateAllDifficulties}
                />

                {usesBackendSyncControls(syncMethod) &&
                  !cabinetBindingRequired && (
                  <SyncStatusSummary
                    color={syncStatusView.color}
                    label={syncStatusView.label}
                    text={syncStatusView.text}
                    badge={effectiveSyncJobStatus ? syncStageText : null}
                    state={
                      pageLoading ||
                      selectedSyncing ||
                      effectiveSyncJobStatus === "queued" ||
                      effectiveSyncJobStatus === "processing"
                        ? "loading"
                        : effectiveSyncJobStatus === "failed" ||
                            effectiveSyncJobStatus === "canceled"
                          ? "failed"
                          : effectiveSyncJobStatus === "completed"
                            ? "completed"
                            : "idle"
                    }
                    action={
                      <Button
                        onClick={startSync}
                        disabled={
                          selectedSyncing ||
                          pageLoading ||
                          (syncMethod === "dxnet_bot"
                            ? !profile?.friendCode
                            : !profile?.hasCabinetUserId || !qrText.trim())
                        }
                        variant="outline"
                        leftSection={
                          selectedSyncing ? undefined : (
                            <IconRefresh size={16} />
                          )
                        }
                        w={{ base: "100%", xs: "auto" }}
                        styles={{ root: { flexShrink: 0 } }}
                      >
                        {selectedSyncing
                          ? syncMethod === "cabinet_qr" || lastSync
                            ? "更新中"
                            : "同步中"
                          : syncMethod === "cabinet_qr" || lastSync
                            ? "更新成绩"
                            : "开始同步"}
                      </Button>
                    }
                  />
                )}

                {syncMethod === "dxnet_bot" &&
                  progress &&
                  syncStatus?.status === "processing" &&
                  syncStatus?.stage === "update_score" && (
                    <Stack gap="xs">
                      <Group justify="space-between" align="center">
                        <Text size="sm" fw={600}>
                          正在更新成绩
                        </Text>
                        <Text size="sm" fw={700} c="blue.7">
                          {Math.round(progress.percent)}%
                        </Text>
                      </Group>
                      <Progress
                        value={progress.percent}
                        animated={dxnetSyncing}
                        size="md"
                        radius="xl"
                        color={progress.percent === 100 ? "green" : "blue"}
                      />
                      {progress.completedDiffs.length > 0 && (
                        <Group gap="xs">
                          {progress.completedDiffs.map((diff) => (
                            <Badge
                              radius="md"
                              key={diff}
                              size="sm"
                              variant="filled"
                              color={
                                diff === 0
                                  ? "green"
                                  : diff === 1
                                    ? "yellow"
                                    : diff === 2
                                      ? "red"
                                      : diff === 3
                                        ? "grape"
                                        : diff === 4
                                          ? "violet"
                                          : "pink"
                              }
                            >
                              {DIFFICULTY_NAMES[diff] ?? `Diff ${diff}`}
                            </Badge>
                          ))}
                        </Group>
                      )}
                    </Stack>
                  )}

                    <SyncMethodAlerts
                      syncMethod={syncMethod}
                      dxnetError={dxnetError}
                      syncStatusError={syncStatus?.error}
                      syncStatusErrorCode={syncStatus?.errorCode}
                      dxnetSyncing={dxnetSyncing}
                      hasCabinetUserId={Boolean(profile?.hasCabinetUserId)}
                      onRetryDxnet={() => {
                        void startSync();
                      }}
                      onFallbackManualFriend={() => {
                        void startManualFriendshipFallback();
                      }}
                      onSwitchToCabinetQr={() => {
                        setSyncMethodSwitchCount((count) => count + 1);
                        setSyncMethod("cabinet_qr");
                      }}
                      cabinetError={cabinetError}
                      cabinetStatusError={cabinetStatus?.error}
                    />
                  </Stack>
                )}

                <Divider />

                <SimpleGrid
                  cols={{ base: 1, sm: 3 }}
                  spacing={{ base: "xs", sm: "md" }}
                >
                  <SyncMetric icon={<IconClock size={18} />} label="最近同步">
                    <Text size="sm" fw={600}>
                      {lastSync
                        ? formatSyncRelativeDate(
                            lastSync.lastMergedAt ?? lastSync.updatedAt,
                          )
                        : "暂无记录"}
                    </Text>
                  </SyncMetric>
                  <SyncMetric
                    icon={<IconChartBar size={18} />}
                    label="成绩记录"
                  >
                    <Text size="sm" fw={600}>
                      {lastSync
                        ? lastSync.scoreCount.toLocaleString("zh-CN")
                        : "-"}
                      {lastSync && (
                        <Text
                          component="span"
                          size="xs"
                          fw={400}
                          c="dimmed"
                          ml={4}
                        >
                          条
                        </Text>
                      )}
                    </Text>
                  </SyncMetric>
                  <SyncMetric icon={<IconSend size={18} />} label="自动导出">
                    <AutoExportBadges result={lastSync?.autoExportResult} />
                  </SyncMetric>
                </SimpleGrid>
              </Stack>
            </AppCard>
          </Stack>

          {dxnetSyncing && syncStatus?.stage === "wait_acceptance" && (
            <FriendRequestAcceptanceAlert
              key={syncJobId}
              friendRequestSentAt={syncStatus.friendRequestSentAt}
              onVerify={verifySyncJob}
              disabled={!syncJobId || !token}
            />
          )}
        </Stack>

        {/* Cabinet QR Section */}
        {token && profile && (
          <Stack gap="md">
            <CabinetBindingCard
              token={token}
              hasCabinetUserId={profile.hasCabinetUserId ?? false}
              autoUpdate={profile.autoUpdate ?? false}
              header={
                <SectionHeader
                  icon={<IconQrcode size={16} />}
                  title="二维码绑定"
                />
              }
              onChanged={() => {
                void loadProfile();
              }}
            />
          </Stack>
        )}
        {/* Token Settings & Export Section */}
        <Stack gap="md">
          <ProberUpdateCard
            token={token}
            profile={profile}
            onProfileChanged={loadProfile}
            header={
              <SectionHeader icon={<IconSend size={16} />} title="更新查分器" />
            }
          />
        </Stack>
      </Stack>
    </Box>
  );
}
