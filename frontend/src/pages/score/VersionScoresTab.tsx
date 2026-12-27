import {
  Box,
  Button,
  Group,
  SimpleGrid,
  Stack,
  Switch,
  Text,
  Title,
} from "@mantine/core";
import { IconChevronDown, IconDownload } from "@tabler/icons-react";
import type { MusicRow } from "../../types/music";
import { type ReactNode, useMemo, useState, useTransition } from "react";

import { type DetailedMusicScoreCardProps } from "../../components/MusicScoreCard";
import { PlateGridView } from "../../components/PlateGridView";
import { isPlateEntryCompleted } from "../../components/PlateGridView.model";
import {
  DesktopFilterCard,
  MobileFilterModalButton,
} from "../../components/ResponsiveFilterPanel";
import { type PlatePlan } from "../../constants/platePlan";
import {
  getAvailablePlansForVersion,
  getVersionVisualMeta,
  type PlateDefinition,
} from "../../constants/plateAssets";
import { ScoreDetailModal } from "../../components/ScoreDetailModal";
import { ScoreGridSkeleton } from "../../components/LoadingPlaceholders";
import type { SyncScore } from "../../types/syncScore";
import { notifications } from "@mantine/notifications";
import { downloadScoreExport } from "../../utils/downloadScoreExport";
import { recordAnalyticsEvent } from "../../utils/observability";
import { useAuth } from "../../providers/AuthContext";
import { useMusic } from "../../providers/MusicContext";
import { getRatingFloors } from "../../utils/ratingFloors";
import { buildScoreDetailFromEntry } from "../../utils/scoreDetail";
import { VersionPlateModal } from "./VersionPlateSelector";
import { PlateSummaryCard } from "./PlateSummaryCard";
import {
  buildAllVersionBuckets,
  buildMaiBucket,
  buildProgressByPlan,
  buildSelectorOptions,
  buildVersionBuckets,
  getAllPlateEligibleEntries,
  getVisibleVersionLevels,
  mergeVersionBuckets,
  type ChartEntry,
  type LevelGroup,
  type VersionBucket,
} from "./versionScores.model";

const VERSION_FILTER_CACHE_KEY = "score_version_filter_settings_v2";

type VersionFilterSettings = {
  platePlan: PlatePlan;
  showAllLevels: boolean;
  hideCompleted: boolean;
};

const DEFAULT_VERSION_FILTER_SETTINGS: VersionFilterSettings = {
  platePlan: "jiang",
  showAllLevels: false,
  hideCompleted: false,
};

type VersionScoresTabProps = {
  musics: MusicRow[];
  scores: SyncScore[];
  lastSyncAt: string | null;
  loading: boolean;
};

function readVersionFilterSettings(): VersionFilterSettings {
  if (typeof window === "undefined") {
    return DEFAULT_VERSION_FILTER_SETTINGS;
  }
  try {
    const raw = window.localStorage.getItem(VERSION_FILTER_CACHE_KEY);
    if (!raw) {
      return DEFAULT_VERSION_FILTER_SETTINGS;
    }
    const parsed = JSON.parse(raw) as Partial<VersionFilterSettings>;
    const validPlatePlans: PlatePlan[] = [
      "bazhe",
      "jiang",
      "ji",
      "shen",
      "wuwu",
    ];
    return {
      platePlan: validPlatePlans.includes(parsed.platePlan as PlatePlan)
        ? (parsed.platePlan as PlatePlan)
        : DEFAULT_VERSION_FILTER_SETTINGS.platePlan,
      showAllLevels:
        typeof parsed.showAllLevels === "boolean"
          ? parsed.showAllLevels
          : DEFAULT_VERSION_FILTER_SETTINGS.showAllLevels,
      hideCompleted:
        typeof parsed.hideCompleted === "boolean"
          ? parsed.hideCompleted
          : DEFAULT_VERSION_FILTER_SETTINGS.hideCompleted,
    };
  } catch {
    return DEFAULT_VERSION_FILTER_SETTINGS;
  }
}

function writeVersionFilterSettings(settings: VersionFilterSettings) {
  if (typeof window === "undefined") {
    return;
  }
  try {
    window.localStorage.setItem(
      VERSION_FILTER_CACHE_KEY,
      JSON.stringify(settings),
    );
  } catch {
    // Ignore storage quota/private-mode failures.
  }
}

function VersionFilterContent({
  settings,
  onChange,
}: {
  settings: VersionFilterSettings;
  onChange: (patch: Partial<VersionFilterSettings>) => void;
}) {
  return (
    <Stack gap="sm">
      <Text size="xs" fw={600} c="dimmed">
        网格筛选
      </Text>
      <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
        <Switch
          size="sm"
          label="显示全部等级"
          checked={settings.showAllLevels}
          onChange={(event) =>
            onChange({ showAllLevels: event.currentTarget.checked })
          }
        />
        <Switch
          size="sm"
          label="隐藏已达成谱面"
          checked={settings.hideCompleted}
          onChange={(event) =>
            onChange({ hideCompleted: event.currentTarget.checked })
          }
        />
      </SimpleGrid>
    </Stack>
  );
}

function VersionScoreBody({
  loading,
  current,
  isPending,
  versionFilterContent,
  visibleLevels,
  hiddenLowLevelCount,
  onExpandAllLevels,
  effectivePlan,
  onCardClick,
}: {
  loading: boolean;
  current: VersionBucket | undefined;
  isPending: boolean;
  versionFilterContent: ReactNode;
  visibleLevels: LevelGroup[];
  hiddenLowLevelCount: number;
  onExpandAllLevels: () => void;
  effectivePlan: PlatePlan;
  onCardClick: (entry: ChartEntry) => void;
}) {
  if (loading) {
    return <ScoreGridSkeleton sections={2} tilesPerSection={10} tileSize={66} />;
  }
  if (!current) {
    return (
      <Text size="sm" c="dimmed">
        暂无数据
      </Text>
    );
  }
  return (
    <Box
      pos="relative"
      mih={200}
      className={isPending ? "msh-view-pending" : undefined}
    >
      <Stack gap="md">
        <DesktopFilterCard>{versionFilterContent}</DesktopFilterCard>
        <div
          key={`${current.versionKey}-${effectivePlan}`}
          className="msh-view-enter"
        >
          <PlateGridView
            levels={visibleLevels}
            plan={effectivePlan}
            onCardClick={onCardClick}
          />
        </div>
        {hiddenLowLevelCount > 0 && (
          <Button
            variant="light"
            color="blue"
            radius="md"
            fullWidth
            rightSection={<IconChevronDown size={16} />}
            onClick={onExpandAllLevels}
          >
            加载全部等级
          </Button>
        )}
      </Stack>
    </Box>
  );
}

export function VersionScoresTab({
  musics,
  scores,
  loading,
}: VersionScoresTabProps) {
  const { token } = useAuth();
  const { musicMap } = useMusic();
  const ratingFloors = useMemo(
    () => getRatingFloors(scores, musicMap),
    [scores, musicMap],
  );
  const [selectedVersion, setSelectedVersion] = useState<string | null>(null);
  const [versionModalOpened, setVersionModalOpened] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [exporting, setExporting] = useState(false);
  const [filterSettings, setFilterSettings] = useState<VersionFilterSettings>(
    () => readVersionFilterSettings(),
  );
  const { platePlan, showAllLevels, hideCompleted } = filterSettings;

  const updateFilterSettings = (patch: Partial<VersionFilterSettings>) => {
    setFilterSettings((current) => {
      const next = { ...current, ...patch };
      writeVersionFilterSettings(next);
      return next;
    });
  };

  const [modalOpened, setModalOpened] = useState(false);
  const [selectedScore, setSelectedScore] =
    useState<DetailedMusicScoreCardProps | null>(null);

  const handleScoreClick = (entry: ChartEntry) => {
    setSelectedScore(buildScoreDetailFromEntry(entry, ratingFloors));
    setModalOpened(true);
  };

  const filteredMusics = useMemo(
    () => musics.filter((m) => m.type !== "utage"),
    [musics],
  );
  const filteredScores = useMemo(
    () => scores.filter((s) => s.type !== "utage"),
    [scores],
  );

  const buckets = useMemo(
    () => buildVersionBuckets(filteredMusics, filteredScores),
    [filteredMusics, filteredScores],
  );
  const mergedBuckets = useMemo(() => mergeVersionBuckets(buckets), [buckets]);
  const maiBucket = useMemo(() => buildMaiBucket(mergedBuckets), [mergedBuckets]);
  const allBuckets = useMemo(
    () => buildAllVersionBuckets(mergedBuckets, maiBucket),
    [mergedBuckets, maiBucket],
  );
  const selectorOptions = useMemo(
    () => buildSelectorOptions(allBuckets),
    [allBuckets],
  );

  const current =
    allBuckets.find((b) => b.versionKey === selectedVersion) ?? allBuckets[0];
  const availablePlans = useMemo(
    () =>
      current
        ? getAvailablePlansForVersion(current.versionKey)
        : (["jiang", "ji", "shen", "wuwu"] as PlatePlan[]),
    [current],
  );
  const effectivePlan: PlatePlan = availablePlans.includes(platePlan)
    ? platePlan
    : availablePlans[0];

  const currentMeta = current
    ? getVersionVisualMeta(current.versionKey)
    : null;
  const activePlates = useMemo(
    () =>
      (currentMeta?.series ?? [])
        .map((s) => s.plates[effectivePlan])
        .filter((d): d is PlateDefinition => Boolean(d)),
    [currentMeta, effectivePlan],
  );

  const currentEligibleEntries = useMemo(
    () => getAllPlateEligibleEntries(current),
    [current],
  );
  const progressByPlan = useMemo(
    () => buildProgressByPlan(availablePlans, currentEligibleEntries),
    [availablePlans, currentEligibleEntries],
  );
  const activeProgress = progressByPlan[effectivePlan] ?? {
    plan: effectivePlan,
    completed: 0,
    total: 0,
  };

  const { visibleLevels, hiddenLowLevelCount } = useMemo(() => {
    const filterDone = (levels: LevelGroup[]) =>
      hideCompleted
        ? levels
            .map((level) => ({
              ...level,
              items: level.items.filter(
                (entry) => !isPlateEntryCompleted(entry, effectivePlan),
              ),
            }))
            .filter((level) => level.items.length > 0)
        : levels;

    const visible = filterDone(
      getVisibleVersionLevels(current, showAllLevels, null),
    );
    if (showAllLevels) {
      return { visibleLevels: visible, hiddenLowLevelCount: 0 };
    }
    const allLevels = filterDone(getVisibleVersionLevels(current, true, null));
    const visibleCount = visible.reduce((sum, lvl) => sum + lvl.items.length, 0);
    const allCount = allLevels.reduce((sum, lvl) => sum + lvl.items.length, 0);
    return {
      visibleLevels: visible,
      hiddenLowLevelCount: Math.max(0, allCount - visibleCount),
    };
  }, [current, hideCompleted, effectivePlan, showAllLevels]);

  const handleExport = async () => {
    if (!token || !current) {
      return;
    }
    const exportPlan = effectivePlan === "bazhe" ? "jiang" : effectivePlan;
    setExporting(true);
    try {
      const params = new URLSearchParams({
        version: current.versionKey,
        plan: exportPlan,
      });
      await downloadScoreExport({
        path: `/me/score-exports/version?${params.toString()}`,
        token,
        fallbackFilename: `version-${current.versionKey}-${exportPlan}.png`,
      });
      recordAnalyticsEvent("version_export", {
        version: current.versionKey,
        plan: exportPlan,
        outcome: "success",
      });
    } catch (err) {
      recordAnalyticsEvent("version_export", {
        version: current.versionKey,
        plan: exportPlan,
        outcome: "failed",
      });
      console.error(err);
      notifications.show({
        title: "导出失败",
        message: err instanceof Error ? err.message : "导出失败",
        color: "red",
      });
    } finally {
      setExporting(false);
    }
  };

  const hasActiveVersionFilter =
    showAllLevels !== DEFAULT_VERSION_FILTER_SETTINGS.showAllLevels ||
    hideCompleted !== DEFAULT_VERSION_FILTER_SETTINGS.hideCompleted;

  const versionFilterContent = (
    <VersionFilterContent
      settings={filterSettings}
      onChange={(patch) =>
        startTransition(() => updateFilterSettings(patch))
      }
    />
  );

  return (
    <Stack gap="md">
      <ScoreDetailModal
        opened={modalOpened}
        onClose={() => setModalOpened(false)}
        scoreData={selectedScore}
      />
      <Group justify="space-between" align="center">
        <Group gap={8} align="center">
          <Title order={4} size="h5">
            按版本查看
          </Title>
        </Group>
        <Group gap="xs" align="center">
          <MobileFilterModalButton active={hasActiveVersionFilter}>
            {versionFilterContent}
          </MobileFilterModalButton>
          <Button
            size="xs"
            variant="default"
            leftSection={<IconDownload size={14} />}
            onClick={handleExport}
            loading={exporting}
            disabled={!token || !current || effectivePlan === "bazhe"}
          >
            导出图片
          </Button>
        </Group>
      </Group>

      {buckets.length > 0 && current && currentMeta && (
        <>
          <VersionPlateModal
            opened={versionModalOpened}
            onClose={() => setVersionModalOpened(false)}
            options={selectorOptions}
            value={current.versionKey}
            onChange={(value) => {
              if (value !== current.versionKey) {
                recordAnalyticsEvent("version_change", { version: value });
              }
              startTransition(() => setSelectedVersion(value));
            }}
          />
          <PlateSummaryCard
            meta={currentMeta}
            onOpenVersionModal={() => setVersionModalOpened(true)}
            plans={availablePlans}
            activePlan={effectivePlan}
            onPlanChange={(nextPlan) => {
              if (nextPlan !== effectivePlan) {
                recordAnalyticsEvent("version_plate_change", { plan: nextPlan });
              }
              startTransition(() =>
                updateFilterSettings({ platePlan: nextPlan }),
              );
            }}
            progressByPlan={progressByPlan}
            activePlates={activePlates}
            activeProgress={activeProgress}
            disabled={isPending}
          />
        </>
      )}

      <VersionScoreBody
        loading={loading}
        current={current}
        isPending={isPending}
        effectivePlan={effectivePlan}
        versionFilterContent={versionFilterContent}
        visibleLevels={visibleLevels}
        hiddenLowLevelCount={hiddenLowLevelCount}
        onExpandAllLevels={() =>
          startTransition(() => updateFilterSettings({ showAllLevels: true }))
        }
        onCardClick={handleScoreClick}
      />
    </Stack>
  );
}
