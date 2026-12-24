import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActionIcon,
  Badge,
  Box,
  Button,
  Group,
  Paper,
  SegmentedControl,
  Select,
  Stack,
  Text,
  TextInput,
  UnstyledButton,
} from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { IconCheck, IconSearch, IconTrash, IconX } from "@tabler/icons-react";
import {
  ARTIST_ALIASES,
  CHARTER_ALIASES,
  normalizeScoreViewPlate,
  SCORE_VIEW_LEVEL_ORDER,
  SONG_COLLECTIONS,
  type ScoreViewChartType,
  type ScoreViewDifficulty,
  type ScoreViewFcStatus,
  type ScoreViewFilter,
  type ScoreViewFsStatus,
} from "@maimai-score-hub/shared";

import { getVersionDisplayName } from "../../constants/versions";

type SubTabKey = "common" | "meta" | "plate" | "creator" | "display";
type ClickMode = "include" | "exclude";

export type ColumnToggleOption = {
  key: string;
  label: string;
  checked: boolean;
  disabled: boolean;
  onToggle: (next: boolean) => void;
};

export type AllScoresFilterPanelProps = {
  filter: ScoreViewFilter;
  onChange: (next: ScoreViewFilter) => void;
  availableCategories: string[];
  availableVersions: string[];
  availableArtists: string[];
  availableCharters: string[];
  totalMatchedBeforeLimit: number;
  filteredCount: number;
  columnOptions: ColumnToggleOption[];
  onReset: () => void;
  onClose: () => void;
};

const DIFF_META: readonly {
  id: ScoreViewDifficulty;
  cn: string;
  label: string;
  color: string;
}[] = [
  { id: "Basic", cn: "绿", label: "Basic", color: "#6fe163" },
  { id: "Advanced", cn: "黄", label: "Advanced", color: "#f8df3a" },
  { id: "Expert", cn: "红", label: "Expert", color: "#ff5a66" },
  { id: "Master", cn: "紫", label: "Master", color: "#9f51dc" },
  { id: "Re:Master", cn: "白", label: "Re:Master", color: "#c28ef2" },
  { id: "Utage", cn: "宴", label: "Utage", color: "#ff66aa" },
];

const HOT_LEVELS = [
  "9",
  "9+",
  "10",
  "10+",
  "11",
  "11+",
  "12",
  "12+",
  "13",
  "13+",
  "14",
  "14+",
  "15",
] as const;
const HOT_LEVEL_SET = new Set<string>(HOT_LEVELS);
const OTHER_LEVEL_OPTIONS = SCORE_VIEW_LEVEL_ORDER.filter(
  (l) => !HOT_LEVEL_SET.has(l),
).map((l) => ({ value: l, label: l }));

const SCORE_PRESETS: readonly {
  id: string;
  label: string;
  patch: Partial<ScoreViewFilter>;
  matches: (f: ScoreViewFilter) => boolean;
}[] = [
  {
    id: "lt100",
    label: "未鸟 (<100%)",
    patch: { scoreMin: undefined, scoreMax: undefined, scoreMaxExclusive: 100 },
    matches: (f) =>
      f.scoreMin == null && f.scoreMax == null && f.scoreMaxExclusive === 100,
  },
  {
    id: "lt1005",
    label: "未鸟加 (<100.5%)",
    patch: { scoreMin: undefined, scoreMax: undefined, scoreMaxExclusive: 100.5 },
    matches: (f) =>
      f.scoreMin == null && f.scoreMax == null && f.scoreMaxExclusive === 100.5,
  },
  {
    id: "lt101",
    label: "未理论 (<101%)",
    patch: { scoreMin: undefined, scoreMax: undefined, scoreMaxExclusive: 101 },
    matches: (f) =>
      f.scoreMin == null && f.scoreMax == null && f.scoreMaxExclusive === 101,
  },
  {
    id: "s",
    label: "S (≥97%)",
    patch: { scoreMin: 97, scoreMax: undefined, scoreMaxExclusive: undefined },
    matches: (f) =>
      f.scoreMin === 97 && f.scoreMax == null && f.scoreMaxExclusive == null,
  },
  {
    id: "sp",
    label: "S+ (≥98%)",
    patch: { scoreMin: 98, scoreMax: undefined, scoreMaxExclusive: undefined },
    matches: (f) =>
      f.scoreMin === 98 && f.scoreMax == null && f.scoreMaxExclusive == null,
  },
  {
    id: "ss",
    label: "SS (≥99%)",
    patch: { scoreMin: 99, scoreMax: undefined, scoreMaxExclusive: undefined },
    matches: (f) =>
      f.scoreMin === 99 && f.scoreMax == null && f.scoreMaxExclusive == null,
  },
  {
    id: "ssp",
    label: "SS+ (≥99.5%)",
    patch: { scoreMin: 99.5, scoreMax: undefined, scoreMaxExclusive: undefined },
    matches: (f) =>
      f.scoreMin === 99.5 && f.scoreMax == null && f.scoreMaxExclusive == null,
  },
  {
    id: "sss",
    label: "SSS / 鸟 (≥100%)",
    patch: { scoreMin: 100, scoreMax: undefined, scoreMaxExclusive: undefined },
    matches: (f) =>
      f.scoreMin === 100 && f.scoreMax == null && f.scoreMaxExclusive == null,
  },
  {
    id: "sssp",
    label: "SSS+ / 鸟加 (≥100.5%)",
    patch: { scoreMin: 100.5, scoreMax: undefined, scoreMaxExclusive: undefined },
    matches: (f) =>
      f.scoreMin === 100.5 && f.scoreMax == null && f.scoreMaxExclusive == null,
  },
  {
    id: "theory",
    label: "已理论 (101%)",
    patch: { scoreMin: 101, scoreMax: undefined, scoreMaxExclusive: undefined },
    matches: (f) =>
      f.scoreMin === 101 && f.scoreMax == null && f.scoreMaxExclusive == null,
  },
];

const FC_OPTIONS: readonly { value: ScoreViewFcStatus; label: string }[] = [
  { value: "none", label: "无 FC" },
  { value: "fc", label: "FC" },
  { value: "fcp", label: "FC+" },
  { value: "ap", label: "AP" },
  { value: "app", label: "AP+" },
];

const FS_OPTIONS: readonly { value: ScoreViewFsStatus; label: string }[] = [
  { value: "none", label: "无 FS" },
  { value: "fs", label: "FS" },
  { value: "fsp", label: "FS+" },
  { value: "fdx", label: "FDX" },
  { value: "fdxp", label: "FDX+" },
];

const DX_STAR_VALUES = [0, 1, 2, 3, 4, 5] as const;

const MULTI_SONG_COLLECTIONS = SONG_COLLECTIONS.filter(
  (c) => c.musicIds.length > 1,
);

const PLATE_PRESETS = [
  "霸者",
  "辉将",
  "辉将确认",
  "辉极",
  "辉神",
  "舞将",
  "舞将确认",
  "舞极",
  "舞神",
  "舞舞舞",
  "真极",
  "真神",
  "超将",
  "檄将",
  "橙将",
  "晓将",
  "桃将",
  "樱将",
  "紫将",
  "堇将",
  "白将",
  "雪将",
  "熊将",
  "爽将",
  "宙将",
  "祭将",
  "双将",
  "镜将",
  "彩将",
].map((name) => ({ value: name, label: name }));

const HOT_ARTISTS = [
  { value: "sasakure.UK", label: "sasakure.UK" },
  { value: "大国奏音", label: "大国奏音" },
  { value: "打打だいず", label: "打打だいず" },
  { value: "t+pazolite", label: "t+pazolite" },
  { value: "cosMo@暴走P", label: "cosMo@暴走P" },
  { value: "森羅万象", label: "森羅万象" },
  { value: "かめりあ", label: "かめりあ" },
  { value: "削除", label: "削除" },
] as const;

const HOT_CHARTERS = [
  { value: "翠楼屋", label: "翠楼屋" },
  { value: "サファ太", label: "沙发太" },
  { value: "はっぴー", label: "狗哥" },
  { value: "隅田川星人", label: "川哥" },
  { value: "Luxizhel", label: "泸溪河" },
  { value: "小鳥遊さん", label: "小鸟游" },
  { value: "Jack", label: "Jack" },
  { value: "某S氏", label: "某S氏" },
] as const;

const TOP_LIMIT_PRESETS = [10, 20, 35, 50] as const;

/**
 * Zero-lag numeric input: echoes keystrokes immediately via local draft state,
 * then commits parsed numbers after a brief debounce (or immediately on Enter/Blur).
 */
type DebouncedNumberFieldProps = {
  value: number | undefined;
  onCommit: (next: number | undefined) => void;
  placeholder?: string;
  min?: number;
  max?: number;
  integer?: boolean;
  width?: number;
  ariaLabel?: string;
};

const DebouncedNumberField = memo(function DebouncedNumberField({
  value,
  onCommit,
  placeholder,
  min,
  max,
  integer,
  width = 74,
  ariaLabel,
}: DebouncedNumberFieldProps) {
  const [draft, setDraft] = useState(value != null ? String(value) : "");
  const timerRef = useRef<number | null>(null);
  const focusedRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current) {
      setDraft(value != null ? String(value) : "");
    }
  }, [value]);

  useEffect(() => {
    return () => {
      if (timerRef.current != null) {window.clearTimeout(timerRef.current);}
    };
  }, []);

  const parseAndCommit = useCallback(
    (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        onCommit(undefined);
        return;
      }
      const parsed = integer ? Number.parseInt(trimmed, 10) : Number(trimmed);
      if (!Number.isFinite(parsed)) {return;}
      let clamped = parsed;
      if (min != null && clamped < min) {clamped = min;}
      if (max != null && clamped > max) {clamped = max;}
      if (integer) {clamped = Math.round(clamped);}
      onCommit(clamped);
    },
    [integer, min, max, onCommit],
  );

  const scheduleCommit = useCallback(
    (raw: string) => {
      if (timerRef.current != null) {window.clearTimeout(timerRef.current);}
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        parseAndCommit(raw);
      }, 180);
    },
    [parseAndCommit],
  );

  return (
    <input
      type="text"
      inputMode={integer ? "numeric" : "decimal"}
      aria-label={ariaLabel ?? placeholder}
      placeholder={placeholder}
      value={draft}
      onFocus={() => {
        focusedRef.current = true;
      }}
      onBlur={() => {
        focusedRef.current = false;
        if (timerRef.current != null) {
          window.clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        parseAndCommit(draft);
      }}
      onChange={(e) => {
        const next = e.currentTarget.value;
        setDraft(next);
        scheduleCommit(next);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          if (timerRef.current != null) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
          }
          parseAndCommit(draft);
        }
      }}
      style={{
        width,
        height: 28,
        padding: "0 8px",
        borderRadius: 6,
        border: "1px solid var(--mantine-color-default-border)",
        backgroundColor: "var(--mantine-color-body)",
        color: "var(--mantine-color-text)",
        fontSize: 12,
        fontVariantNumeric: "tabular-nums",
        outline: "none",
      }}
    />
  );
});

/**
 * Crisp 30px one-click pill toggle button (Fitts's Law friendly, zero Mantine overhead).
 * Supports 3 visual states: neutral, selected (blue), excluded (red strikethrough).
 */
type PillChipProps = {
  label: string;
  state: "idle" | "included" | "excluded";
  dotColor?: string;
  onClick: () => void;
  onRightClick?: () => void;
};

const PillChip = memo(function PillChip({
  label,
  state,
  dotColor,
  onClick,
  onRightClick,
}: PillChipProps) {
  const isInc = state === "included";
  const isExc = state === "excluded";

  return (
    <UnstyledButton
      onClick={onClick}
      onContextMenu={
        onRightClick
          ? (e) => {
              e.preventDefault();
              onRightClick();
            }
          : undefined
      }
      title={onRightClick ? "左键按当前模式切换，右键直接排除" : undefined}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        height: 28,
        padding: "0 10px",
        borderRadius: 7,
        fontSize: 12,
        fontWeight: isInc || isExc ? 600 : 500,
        lineHeight: 1,
        border: `1px solid ${
          isInc
            ? "var(--mantine-color-blue-5)"
            : isExc
              ? "var(--mantine-color-red-5)"
              : "var(--mantine-color-default-border)"
        }`,
        backgroundColor: isInc
          ? "var(--mantine-color-blue-light)"
          : isExc
            ? "var(--mantine-color-red-light)"
            : "var(--mantine-color-body)",
        color: isInc
          ? "var(--mantine-color-blue-light-color)"
          : isExc
            ? "var(--mantine-color-red-light-color)"
            : "var(--mantine-color-text)",
        textDecoration: isExc ? "line-through" : "none",
        transition: "border-color 100ms ease, background-color 100ms ease",
        userSelect: "none",
        whiteSpace: "nowrap",
      }}
    >
      {dotColor && (
        <span
          style={{
            width: 8,
            height: 8,
            borderRadius: "50%",
            backgroundColor: dotColor,
            flexShrink: 0,
          }}
        />
      )}
      <span>{label}</span>
    </UnstyledButton>
  );
});

type MatrixRowProps = {
  label: string;
  children: React.ReactNode;
  noBorder?: boolean;
  stacked?: boolean;
};

function MatrixRow({ label, children, noBorder, stacked }: MatrixRowProps) {
  return (
    <Box
      style={{
        display: stacked ? "flex" : "grid",
        flexDirection: stacked ? "column" : undefined,
        gridTemplateColumns: stacked ? undefined : "74px minmax(0, 1fr)",
        alignItems: stacked ? "stretch" : "start",
        gap: stacked ? 6 : 10,
        padding: "7px 0",
        borderBottom: noBorder
          ? "none"
          : "1px dashed var(--mantine-color-default-border)",
      }}
    >
      <Text
        size="xs"
        fw={600}
        c="dimmed"
        pt={stacked ? 0 : 5}
        style={{ whiteSpace: "nowrap" }}
      >
        {label}
      </Text>
      <Box style={{ minWidth: 0 }}>{children}</Box>
    </Box>
  );
}

type SearchSuggestion = {
  value: string;
  label: string;
  searchKey: string;
};

/**
 * Lightweight zero-lag searchable picker (max 8 dropdown suggestions, supports free text input).
 */
type CreatorSearchInputProps = {
  placeholder: string;
  value?: string;
  suggestions: readonly SearchSuggestion[];
  onSubmitValue: (value: string) => void;
  onClear?: () => void;
  commitOnChange?: boolean;
  width?: number;
};

const CreatorSearchInput = memo(function CreatorSearchInput({
  placeholder,
  value,
  suggestions,
  onSubmitValue,
  onClear,
  commitOnChange = false,
  width = 210,
}: CreatorSearchInputProps) {
  const [draft, setDraft] = useState(value ?? "");
  const [open, setOpen] = useState(false);
  const timerRef = useRef<number | null>(null);
  const focusedRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current && value !== undefined) {
      setDraft(value);
    }
  }, [value]);

  useEffect(() => {
    return () => {
      if (timerRef.current != null) {window.clearTimeout(timerRef.current);}
    };
  }, []);

  const matches = useMemo(() => {
    const q = draft.trim().toLowerCase();
    if (!q) {return [];}
    const out: SearchSuggestion[] = [];
    for (const item of suggestions) {
      if (item.searchKey.includes(q)) {
        out.push(item);
        if (out.length >= 8) {break;}
      }
    }
    return out;
  }, [draft, suggestions]);

  const commit = useCallback(
    (raw: string) => {
      const trimmed = raw.trim();
      if (!trimmed) {
        onClear?.();
        return;
      }
      onSubmitValue(trimmed);
    },
    [onClear, onSubmitValue],
  );

  return (
    <Box pos="relative" style={{ width, flexShrink: 0 }}>
      <TextInput
        size="xs"
        radius="sm"
        placeholder={placeholder}
        leftSection={<IconSearch size={13} />}
        rightSection={
          draft ? (
            <ActionIcon
              size={18}
              variant="transparent"
              color="gray"
              aria-label="清空输入"
              onMouseDown={(e) => {
                e.preventDefault();
                if (timerRef.current != null) {
                  window.clearTimeout(timerRef.current);
                  timerRef.current = null;
                }
                setDraft("");
                onClear?.();
              }}
            >
              <IconX size={12} />
            </ActionIcon>
          ) : undefined
        }
        value={draft}
        onFocus={() => {
          focusedRef.current = true;
          setOpen(true);
        }}
        onBlur={() => {
          focusedRef.current = false;
          setOpen(false);
          if (commitOnChange) {
            if (timerRef.current != null) {
              window.clearTimeout(timerRef.current);
              timerRef.current = null;
            }
            commit(draft);
          }
        }}
        onChange={(e) => {
          const next = e.currentTarget.value;
          setDraft(next);
          setOpen(true);
          if (commitOnChange) {
            if (timerRef.current != null) {window.clearTimeout(timerRef.current);}
            timerRef.current = window.setTimeout(() => {
              timerRef.current = null;
              commit(next);
            }, 220);
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            if (timerRef.current != null) {
              window.clearTimeout(timerRef.current);
              timerRef.current = null;
            }
            const firstExact = matches[0];
            const picked =
              firstExact &&
              firstExact.value.toLowerCase() === draft.trim().toLowerCase()
                ? firstExact.value
                : draft.trim();
            if (picked) {
              commit(picked);
              if (!commitOnChange) {setDraft("");}
              setOpen(false);
            }
          }
        }}
      />
      {open && matches.length > 0 && (
        <Paper
          withBorder
          shadow="sm"
          radius="sm"
          p={4}
          style={{
            position: "absolute",
            top: "calc(100% + 4px)",
            left: 0,
            right: 0,
            zIndex: 40,
            maxHeight: 220,
            overflowY: "auto",
          }}
        >
          <Stack gap={2}>
            {matches.map((item) => (
              <UnstyledButton
                key={item.value}
                onMouseDown={(e) => {
                  e.preventDefault();
                  if (timerRef.current != null) {
                    window.clearTimeout(timerRef.current);
                    timerRef.current = null;
                  }
                  onSubmitValue(item.value);
                  setDraft(commitOnChange ? item.value : "");
                  setOpen(false);
                }}
                style={{
                  padding: "5px 8px",
                  borderRadius: 5,
                  fontSize: 12,
                  textAlign: "left",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor =
                    "var(--mantine-color-default-hover)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = "transparent";
                }}
              >
                <Text size="xs" lineClamp={1}>
                  {item.label}
                </Text>
              </UnstyledButton>
            ))}
          </Stack>
        </Paper>
      )}
    </Box>
  );
});

export const AllScoresFilterPanel = memo(function AllScoresFilterPanel({
  filter,
  onChange,
  availableCategories,
  availableVersions,
  availableArtists,
  availableCharters,
  totalMatchedBeforeLimit,
  filteredCount,
  columnOptions,
  onReset,
  onClose,
}: AllScoresFilterPanelProps) {
  const isMobile = Boolean(useMediaQuery("(max-width: 47.99em)"));
  const [activeTab, setActiveTab] = useState<SubTabKey>("common");
  const [clickMode, setClickMode] = useState<ClickMode>("include");

  // Keep a ref to latest filter so memoized debounced inputs never close over stale filter
  const filterRef = useRef(filter);
  filterRef.current = filter;

  const patch = useCallback(
    (partial: Partial<ScoreViewFilter>) => {
      const next: ScoreViewFilter = {
        ...filterRef.current,
        unsupported: false,
        ...partial,
      };
      (Object.keys(next) as Array<keyof ScoreViewFilter>).forEach((k) => {
        const v = next[k];
        if (v === undefined || (Array.isArray(v) && v.length === 0)) {
          delete next[k];
        }
      });
      onChange(next);
    },
    [onChange],
  );

  // Dual include/exclude toggle helper (respects global clickMode or right-click forceExclude)
  const toggleDualArray = useCallback(
    <T extends string>(
      incKey: keyof ScoreViewFilter,
      excKey: keyof ScoreViewFilter,
      item: T,
      forceExclude = false,
    ) => {
      const mode: ClickMode = forceExclude ? "exclude" : clickMode;
      const curInc = ((filterRef.current[incKey] as T[] | undefined) ?? []).slice();
      const curExc = ((filterRef.current[excKey] as T[] | undefined) ?? []).slice();
      if (mode === "include") {
        const idx = curInc.indexOf(item);
        if (idx >= 0) {curInc.splice(idx, 1);}
        else {
          curInc.push(item);
          const eIdx = curExc.indexOf(item);
          if (eIdx >= 0) {curExc.splice(eIdx, 1);}
        }
      } else {
        const idx = curExc.indexOf(item);
        if (idx >= 0) {curExc.splice(idx, 1);}
        else {
          curExc.push(item);
          const iIdx = curInc.indexOf(item);
          if (iIdx >= 0) {curInc.splice(iIdx, 1);}
        }
      }
      patch({
        [incKey]: curInc.length ? curInc : undefined,
        [excKey]: curExc.length ? curExc : undefined,
      } as Partial<ScoreViewFilter>);
    },
    [clickMode, patch],
  );

  // Build deduplicated searchable suggestions for artists & charters (memoized once on catalog)
  const artistSuggestions = useMemo<SearchSuggestion[]>(() => {
    const seen = new Set<string>();
    const out: SearchSuggestion[] = [];
    for (const entry of ARTIST_ALIASES) {
      seen.add(entry.canonical.toLowerCase());
      const aliasPreview = entry.aliases.slice(0, 3).join("/");
      out.push({
        value: entry.canonical,
        label: aliasPreview ? `${entry.canonical} (${aliasPreview})` : entry.canonical,
        searchKey: [entry.canonical, ...entry.aliases, ...entry.matchPatterns]
          .join(" ")
          .toLowerCase(),
      });
    }
    for (const raw of availableArtists) {
      const key = raw.toLowerCase();
      if (seen.has(key)) {continue;}
      seen.add(key);
      out.push({ value: raw, label: raw, searchKey: key });
    }
    return out;
  }, [availableArtists]);

  const charterSuggestions = useMemo<SearchSuggestion[]>(() => {
    const seen = new Set<string>();
    const out: SearchSuggestion[] = [];
    for (const entry of CHARTER_ALIASES) {
      seen.add(entry.canonical.toLowerCase());
      const aliasPreview = entry.aliases
        .filter((a) => a !== entry.canonical)
        .slice(0, 3)
        .join("/");
      out.push({
        value: entry.canonical,
        label: aliasPreview ? `${entry.canonical} (${aliasPreview})` : entry.canonical,
        searchKey: [entry.canonical, ...entry.aliases, ...entry.matchPatterns]
          .join(" ")
          .toLowerCase(),
      });
    }
    for (const raw of availableCharters) {
      const key = raw.toLowerCase();
      if (seen.has(key)) {continue;}
      seen.add(key);
      out.push({ value: raw, label: raw, searchKey: key });
    }
    return out;
  }, [availableCharters]);

  // Tab badge counts so user never loses track of active filters across tabs
  const tabCounts = useMemo(() => {
    const common =
      (filter.difficulties?.length ?? 0) +
      (filter.excludeDifficulties?.length ?? 0) +
      (filter.chartTypes?.length ?? 0) +
      (filter.levels?.length || filter.levelMin || filter.levelMax ? 1 : 0) +
      (filter.detailLevelMin != null || filter.detailLevelMax != null ? 1 : 0) +
      (filter.scoreMin != null ||
      filter.scoreMax != null ||
      filter.scoreMaxExclusive != null
        ? 1
        : 0) +
      (filter.fcIn?.length ?? 0) +
      (filter.fcNotIn?.length ?? 0) +
      (filter.dxStarsMin != null || filter.dxStarsMax != null ? 1 : 0);

    const meta =
      (filter.categories?.length ?? 0) +
      (filter.excludeCategories?.length ?? 0) +
      (filter.musicVersions?.length ?? 0) +
      (filter.excludeMusicVersions?.length ?? 0) +
      (filter.fsIn?.length ?? 0) +
      (filter.fsNotIn?.length ?? 0);

    const plate = (filter.plate ? 1 : 0) + (filter.collections?.length ?? 0);

    const creator =
      (filter.artistQuery ? 1 : 0) +
      (filter.charterQueries?.length ?? 0) +
      (filter.excludeCharterQueries?.length ?? 0) +
      (typeof filter.charterCollab === "boolean" ? 1 : 0) +
      (filter.totalNotesMin != null ||
      filter.slideCountMin != null ||
      filter.breakCountMin != null ||
      filter.bpmMin != null
        ? 1
        : 0);

    const display = filter.limit != null ? 1 : 0;

    return { common, meta, plate, creator, display };
  }, [filter]);

  const playedMode =
    filter.played === false
      ? "unplayed"
      : filter.played === true
        ? "played"
        : "all";

  const isNewMode =
    filter.isNew === true ? "new" : filter.isNew === false ? "old" : "all";

  const chartTypeMode =
    filter.chartTypes?.length === 1 ? filter.chartTypes[0] : "all";

  const collabMode =
    filter.charterCollab === true
      ? "collab"
      : filter.charterCollab === false
        ? "solo"
        : "all";

  const activeStarValue =
    filter.dxStarsMin != null && filter.dxStarsMin === filter.dxStarsMax
      ? filter.dxStarsMin
      : null;

  const commitDetailMin = useCallback(
    (v: number | undefined) => patch({ detailLevelMin: v }),
    [patch],
  );
  const commitDetailMax = useCallback(
    (v: number | undefined) => patch({ detailLevelMax: v }),
    [patch],
  );
  const commitScoreMin = useCallback(
    (v: number | undefined) => patch({ scoreMin: v }),
    [patch],
  );
  const commitScoreMaxEx = useCallback(
    (v: number | undefined) =>
      patch({ scoreMaxExclusive: v, scoreMax: undefined }),
    [patch],
  );
  const commitTotalNotesMin = useCallback(
    (v: number | undefined) => patch({ totalNotesMin: v }),
    [patch],
  );
  const commitSlideMin = useCallback(
    (v: number | undefined) => patch({ slideCountMin: v }),
    [patch],
  );
  const commitBreakMin = useCallback(
    (v: number | undefined) => patch({ breakCountMin: v }),
    [patch],
  );
  const commitBpmMin = useCallback(
    (v: number | undefined) => patch({ bpmMin: v }),
    [patch],
  );
  const commitLimit = useCallback(
    (v: number | undefined) => patch({ limit: v }),
    [patch],
  );
  const commitArtist = useCallback(
    (v: string) => patch({ artistQuery: v || undefined }),
    [patch],
  );
  const clearArtist = useCallback(() => patch({ artistQuery: undefined }), [patch]);

  const addCharterFromSearch = useCallback(
    (val: string) => {
      const targetKey =
        clickMode === "exclude" ? "excludeCharterQueries" : "charterQueries";
      const otherKey =
        clickMode === "exclude" ? "charterQueries" : "excludeCharterQueries";
      const cur = (filterRef.current[targetKey] ?? []).slice();
      if (!cur.includes(val) && cur.length < 5) {cur.push(val);}
      const other = (filterRef.current[otherKey] ?? []).filter((x) => x !== val);
      patch({
        [targetKey]: cur.length ? cur : undefined,
        [otherKey]: other.length ? other : undefined,
      } as Partial<ScoreViewFilter>);
    },
    [clickMode, patch],
  );

  const subTabs: readonly { key: SubTabKey; label: string; count: number }[] = [
    { key: "common", label: "常用条件", count: tabCounts.common },
    { key: "meta", label: "版本与分类", count: tabCounts.meta },
    { key: "plate", label: "牌子与曲群", count: tabCounts.plate },
    { key: "creator", label: "曲师·谱师·物量", count: tabCounts.creator },
    { key: "display", label: "显示列与截断", count: tabCounts.display },
  ];

  // Ensure any non-hot selected charters/artists remain visible as pills for instant removal
  const extraSelectedCharters = useMemo(() => {
    const hotSet = new Set<string>(HOT_CHARTERS.map((c) => c.value));
    const all = [
      ...(filter.charterQueries ?? []),
      ...(filter.excludeCharterQueries ?? []),
    ];
    return Array.from(new Set(all)).filter((c) => !hotSet.has(c));
  }, [filter.charterQueries, filter.excludeCharterQueries]);

  return (
    <Box
      style={{
        borderRadius: 10,
        border: "1px solid var(--mantine-color-default-border)",
        overflow: "hidden",
        backgroundColor: "var(--mantine-color-body)",
      }}
    >
      {/* Top Sub-Tab Bar + Explicit Include / Exclude Mode Switch */}
      <Group
        justify="space-between"
        align="center"
        gap="xs"
        wrap="wrap"
        px="sm"
        py={7}
        style={{
          backgroundColor: "var(--mantine-color-default-hover)",
          borderBottom: "1px solid var(--mantine-color-default-border)",
        }}
      >
        <Group
          gap={4}
          wrap={isMobile ? "nowrap" : "wrap"}
          style={
            isMobile
              ? { overflowX: "auto", maxWidth: "100%", paddingBottom: 2 }
              : undefined
          }
        >
          {subTabs.map((t) => {
            const active = activeTab === t.key;
            return (
              <UnstyledButton
                key={t.key}
                onClick={() => setActiveTab(t.key)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  height: 28,
                  padding: "0 10px",
                  borderRadius: 7,
                  fontSize: 12,
                  fontWeight: 600,
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                  backgroundColor: active
                    ? "var(--mantine-color-body)"
                    : "transparent",
                  color: active
                    ? "var(--mantine-color-blue-6)"
                    : "var(--mantine-color-dimmed)",
                  boxShadow: active ? "0 1px 2px rgba(0, 0, 0, 0.06)" : "none",
                  transition: "all 100ms ease",
                }}
              >
                <span>{t.label}</span>
                {t.count > 0 && (
                  <Badge
                    size="xs"
                    variant="light"
                    color="blue"
                    radius="xl"
                    px={5}
                    style={{ minWidth: 16, height: 16 }}
                  >
                    {t.count}
                  </Badge>
                )}
              </UnstyledButton>
            );
          })}
        </Group>

        {activeTab !== "display" && activeTab !== "plate" && (
          <Group gap={6} align="center" wrap="nowrap">
            <Text size="xs" c="dimmed">
              点选模式
            </Text>
            <SegmentedControl
              size="xs"
              radius="sm"
              color={clickMode === "exclude" ? "red" : "blue"}
              value={clickMode}
              onChange={(v) => setClickMode(v as ClickMode)}
              data={[
                { value: "include", label: "包含" },
                { value: "exclude", label: "排除" },
              ]}
            />
          </Group>
        )}
      </Group>

      {/* Active Sub-Tab Body (Only 1 lightweight pane mounted at a time!) */}
      <Box px="md" py="xs">
        {/* Pane 1: 常用条件 */}
        {activeTab === "common" && (
          <Box>
            <MatrixRow label="难度" stacked={isMobile}>
              <Group justify="space-between" align="center" gap="xs" wrap="wrap">
                <Group gap={6} wrap="wrap">
                  {DIFF_META.map((d) => {
                    const st = filter.difficulties?.includes(d.id)
                      ? "included"
                      : filter.excludeDifficulties?.includes(d.id)
                        ? "excluded"
                        : "idle";
                    return (
                      <PillChip
                        key={d.id}
                        label={`${d.cn} ${d.label}`}
                        dotColor={d.color}
                        state={st}
                        onClick={() =>
                          toggleDualArray(
                            "difficulties",
                            "excludeDifficulties",
                            d.id,
                          )
                        }
                        onRightClick={() =>
                          toggleDualArray(
                            "difficulties",
                            "excludeDifficulties",
                            d.id,
                            true,
                          )
                        }
                      />
                    );
                  })}
                </Group>
                <SegmentedControl
                  size="xs"
                  radius="sm"
                  value={chartTypeMode}
                  onChange={(v) =>
                    patch({
                      chartTypes:
                        v === "all" ? undefined : [v as ScoreViewChartType],
                    })
                  }
                  data={[
                    { value: "all", label: "全谱型" },
                    { value: "DX", label: "仅 DX" },
                    { value: "STANDARD", label: "仅标准" },
                  ]}
                />
              </Group>
            </MatrixRow>

            <MatrixRow label="等级 / 定数" stacked={isMobile}>
              <Group justify="space-between" align="center" gap="xs" wrap="wrap">
                <Group gap={6} wrap="wrap" align="center">
                  {HOT_LEVELS.map((lv) => {
                    const active = Boolean(filter.levels?.includes(lv));
                    return (
                      <PillChip
                        key={lv}
                        label={lv}
                        state={active ? "included" : "idle"}
                        onClick={() => {
                          const cur = (filterRef.current.levels ?? []).slice();
                          const idx = cur.indexOf(lv);
                          if (idx >= 0) {cur.splice(idx, 1);}
                          else {cur.push(lv);}
                          patch({
                            levels: cur.length ? cur : undefined,
                            levelMin: undefined,
                            levelMax: undefined,
                          });
                        }}
                      />
                    );
                  })}
                  <Select
                    size="xs"
                    radius="sm"
                    placeholder="1~8+"
                    data={OTHER_LEVEL_OPTIONS}
                    value={null}
                    onChange={(v) => {
                      if (!v) {return;}
                      const cur = (filterRef.current.levels ?? []).slice();
                      if (!cur.includes(v)) {cur.push(v);}
                      patch({
                        levels: cur,
                        levelMin: undefined,
                        levelMax: undefined,
                      });
                    }}
                    searchable
                    styles={{ input: { width: 76, height: 28, minHeight: 28 } }}
                  />
                </Group>

                <Group gap={6} align="center" wrap="nowrap">
                  <Text size="xs" c="dimmed">
                    定数
                  </Text>
                  <DebouncedNumberField
                    value={filter.detailLevelMin}
                    onCommit={commitDetailMin}
                    placeholder="下限 13.6"
                    min={1}
                    max={15.9}
                    width={76}
                    ariaLabel="定数下限"
                  />
                  <Text size="xs" c="dimmed">
                    ~
                  </Text>
                  <DebouncedNumberField
                    value={filter.detailLevelMax}
                    onCommit={commitDetailMax}
                    placeholder="上限 14.9"
                    min={1}
                    max={15.9}
                    width={76}
                    ariaLabel="定数上限"
                  />
                </Group>
              </Group>
            </MatrixRow>

            <MatrixRow label="达成率" stacked={isMobile}>
              <Group justify="space-between" align="center" gap="xs" wrap="wrap">
                <Group gap={6} wrap="wrap">
                  {SCORE_PRESETS.map((p) => {
                    const active = p.matches(filter);
                    return (
                      <PillChip
                        key={p.id}
                        label={p.label}
                        state={active ? "included" : "idle"}
                        onClick={() => {
                          if (active) {
                            patch({
                              scoreMin: undefined,
                              scoreMax: undefined,
                              scoreMaxExclusive: undefined,
                            });
                          } else {
                            patch(p.patch);
                          }
                        }}
                      />
                    );
                  })}
                </Group>

                <Group gap={6} align="center" wrap="nowrap">
                  <DebouncedNumberField
                    value={filter.scoreMin}
                    onCommit={commitScoreMin}
                    placeholder="≥ %"
                    min={0}
                    max={101}
                    width={68}
                    ariaLabel="达成率下限"
                  />
                  <Text size="xs" c="dimmed">
                    ~
                  </Text>
                  <DebouncedNumberField
                    value={filter.scoreMaxExclusive}
                    onCommit={commitScoreMaxEx}
                    placeholder="< %"
                    min={0}
                    max={101}
                    width={68}
                    ariaLabel="达成率上限"
                  />
                </Group>
              </Group>
            </MatrixRow>

            <MatrixRow label="FC / DX星" noBorder stacked={isMobile}>
              <Group justify="space-between" align="center" gap="xs" wrap="wrap">
                <Group gap={6} wrap="wrap">
                  {FC_OPTIONS.map((opt) => {
                    const st = filter.fcIn?.includes(opt.value)
                      ? "included"
                      : filter.fcNotIn?.includes(opt.value)
                        ? "excluded"
                        : "idle";
                    return (
                      <PillChip
                        key={opt.value}
                        label={opt.label}
                        state={st}
                        onClick={() =>
                          toggleDualArray("fcIn", "fcNotIn", opt.value)
                        }
                        onRightClick={() =>
                          toggleDualArray("fcIn", "fcNotIn", opt.value, true)
                        }
                      />
                    );
                  })}
                </Group>

                <Group gap={5} wrap="wrap" align="center">
                  <Text size="xs" c="dimmed">
                    DX星 ≥
                  </Text>
                  {DX_STAR_VALUES.map((star) => {
                    const active =
                      (star === 0 && activeStarValue === 0) ||
                      (star > 0 &&
                        filter.dxStarsMin === star &&
                        filter.dxStarsMax == null);
                    return (
                      <PillChip
                        key={star}
                        label={star === 0 ? "0星" : `★${star}`}
                        state={active ? "included" : "idle"}
                        onClick={() => {
                          if (active) {
                            patch({
                              dxStarsMin: undefined,
                              dxStarsMax: undefined,
                            });
                          } else if (star === 0) {
                            patch({ dxStarsMin: 0, dxStarsMax: 0 });
                          } else {
                            patch({ dxStarsMin: star, dxStarsMax: undefined });
                          }
                        }}
                      />
                    );
                  })}
                </Group>
              </Group>
            </MatrixRow>
          </Box>
        )}

        {/* Pane 2: 版本与分类 */}
        {activeTab === "meta" && (
          <Box>
            <MatrixRow label="歌曲分类" stacked={isMobile}>
              <Group gap={6} wrap="wrap">
                {availableCategories.map((cat) => {
                  const st = filter.categories?.includes(cat)
                    ? "included"
                    : filter.excludeCategories?.includes(cat)
                      ? "excluded"
                      : "idle";
                  return (
                    <PillChip
                      key={cat}
                      label={cat}
                      state={st}
                      onClick={() =>
                        toggleDualArray("categories", "excludeCategories", cat)
                      }
                      onRightClick={() =>
                        toggleDualArray(
                          "categories",
                          "excludeCategories",
                          cat,
                          true,
                        )
                      }
                    />
                  );
                })}
              </Group>
            </MatrixRow>

            <MatrixRow label="谱面版本" stacked={isMobile}>
              <Group gap={6} wrap="wrap">
                {availableVersions.map((ver) => {
                  const st = filter.musicVersions?.includes(ver)
                    ? "included"
                    : filter.excludeMusicVersions?.includes(ver)
                      ? "excluded"
                      : "idle";
                  return (
                    <PillChip
                      key={ver}
                      label={getVersionDisplayName(ver)}
                      state={st}
                      onClick={() =>
                        toggleDualArray(
                          "musicVersions",
                          "excludeMusicVersions",
                          ver,
                        )
                      }
                      onRightClick={() =>
                        toggleDualArray(
                          "musicVersions",
                          "excludeMusicVersions",
                          ver,
                          true,
                        )
                      }
                    />
                  );
                })}
              </Group>
            </MatrixRow>

            <MatrixRow label="FS 状态" noBorder stacked={isMobile}>
              <Group gap={6} wrap="wrap">
                {FS_OPTIONS.map((opt) => {
                  const st = filter.fsIn?.includes(opt.value)
                    ? "included"
                    : filter.fsNotIn?.includes(opt.value)
                      ? "excluded"
                      : "idle";
                  return (
                    <PillChip
                      key={opt.value}
                      label={opt.label}
                      state={st}
                      onClick={() =>
                        toggleDualArray("fsIn", "fsNotIn", opt.value)
                      }
                      onRightClick={() =>
                        toggleDualArray("fsIn", "fsNotIn", opt.value, true)
                      }
                    />
                  );
                })}
              </Group>
            </MatrixRow>
          </Box>
        )}

        {/* Pane 3: 牌子与曲群 */}
        {activeTab === "plate" && (
          <Box>
            <MatrixRow label="牌子进度" stacked={isMobile}>
              <Group gap="sm" align="center" wrap="wrap">
                <Select
                  size="xs"
                  radius="sm"
                  placeholder="选择牌子（如 辉将确认 / 舞神 / 霸者）"
                  data={PLATE_PRESETS}
                  value={filter.plate?.name ?? null}
                  onChange={(val) => {
                    if (!val) {
                      patch({ plate: undefined });
                      return;
                    }
                    const normalized = normalizeScoreViewPlate({
                      name: val,
                      remaining: filterRef.current.plate?.remaining ?? true,
                    });
                    patch({ plate: normalized });
                  }}
                  searchable
                  clearable
                  styles={{ input: { width: 220 } }}
                />
                <SegmentedControl
                  size="xs"
                  radius="sm"
                  disabled={!filter.plate}
                  value={
                    filter.plate?.remaining === true
                      ? "remaining"
                      : filter.plate?.remaining === false
                        ? "done"
                        : "all"
                  }
                  onChange={(val) => {
                    if (!filterRef.current.plate) {return;}
                    patch({
                      plate: {
                        ...filterRef.current.plate,
                        remaining:
                          val === "remaining"
                            ? true
                            : val === "done"
                              ? false
                              : undefined,
                      },
                    });
                  }}
                  data={[
                    { value: "remaining", label: "仅剩余未完成" },
                    { value: "done", label: "仅已完成" },
                    { value: "all", label: "全部范围" },
                  ]}
                />
              </Group>
            </MatrixRow>

            <MatrixRow label="固定曲群" noBorder stacked={isMobile}>
              <Group gap={6} wrap="wrap">
                {MULTI_SONG_COLLECTIONS.map((col) => {
                  const active = Boolean(filter.collections?.includes(col.id));
                  return (
                    <PillChip
                      key={col.id}
                      label={col.name}
                      state={active ? "included" : "idle"}
                      onClick={() => {
                        const cur = (filterRef.current.collections ?? []).slice();
                        const idx = cur.indexOf(col.id);
                        if (idx >= 0) {cur.splice(idx, 1);}
                        else {cur.push(col.id);}
                        patch({ collections: cur.length ? cur : undefined });
                      }}
                    />
                  );
                })}
              </Group>
            </MatrixRow>
          </Box>
        )}

        {/* Pane 4: 曲师 · 谱师 · 物量 */}
        {activeTab === "creator" && (
          <Box>
            <MatrixRow label="曲师" stacked={isMobile}>
              <Group gap={8} align="center" wrap="wrap">
                <CreatorSearchInput
                  placeholder="搜曲师/外号或自由输入…"
                  value={filter.artistQuery ?? ""}
                  suggestions={artistSuggestions}
                  onSubmitValue={commitArtist}
                  onClear={clearArtist}
                  commitOnChange
                  width={210}
                />
                <Group gap={6} wrap="wrap">
                  {HOT_ARTISTS.map((a) => {
                    const active = filter.artistQuery === a.value;
                    return (
                      <PillChip
                        key={a.value}
                        label={a.label}
                        state={active ? "included" : "idle"}
                        onClick={() =>
                          patch({
                            artistQuery: active ? undefined : a.value,
                          })
                        }
                      />
                    );
                  })}
                </Group>
              </Group>
            </MatrixRow>

            <MatrixRow label="谱师" stacked={isMobile}>
              <Stack gap={6}>
                <Group
                  justify="space-between"
                  align="center"
                  gap="xs"
                  wrap="wrap"
                >
                  <Group gap={8} align="center" wrap="wrap">
                    <CreatorSearchInput
                      placeholder="搜全曲库谱师/外号，回车添加…"
                      suggestions={charterSuggestions}
                      onSubmitValue={addCharterFromSearch}
                      width={210}
                    />
                    <Group gap={6} wrap="wrap">
                      {HOT_CHARTERS.map((c) => {
                        const st = filter.charterQueries?.includes(c.value)
                          ? "included"
                          : filter.excludeCharterQueries?.includes(c.value)
                            ? "excluded"
                            : "idle";
                        return (
                          <PillChip
                            key={c.value}
                            label={c.label}
                            state={st}
                            onClick={() =>
                              toggleDualArray(
                                "charterQueries",
                                "excludeCharterQueries",
                                c.value,
                              )
                            }
                            onRightClick={() =>
                              toggleDualArray(
                                "charterQueries",
                                "excludeCharterQueries",
                                c.value,
                                true,
                              )
                            }
                          />
                        );
                      })}
                      {extraSelectedCharters.map((c) => {
                        const st = filter.charterQueries?.includes(c)
                          ? "included"
                          : "excluded";
                        return (
                          <PillChip
                            key={c}
                            label={c}
                            state={st}
                            onClick={() =>
                              toggleDualArray(
                                "charterQueries",
                                "excludeCharterQueries",
                                c,
                                st === "excluded",
                              )
                            }
                          />
                        );
                      })}
                    </Group>
                  </Group>

                  <SegmentedControl
                    size="xs"
                    radius="sm"
                    value={collabMode}
                    onChange={(val) =>
                      patch({
                        charterCollab:
                          val === "collab"
                            ? true
                            : val === "solo"
                              ? false
                              : undefined,
                      })
                    }
                    data={[
                      { value: "all", label: "全部" },
                      { value: "solo", label: "仅独写" },
                      { value: "collab", label: "仅合作" },
                    ]}
                  />
                </Group>
              </Stack>
            </MatrixRow>

            <MatrixRow label="物量 / BPM" noBorder stacked={isMobile}>
              <Group gap="md" align="center" wrap="wrap">
                <Group gap={6} align="center" wrap="nowrap">
                  <Text size="xs" c="dimmed">
                    总物量 ≥
                  </Text>
                  <DebouncedNumberField
                    value={filter.totalNotesMin}
                    onCommit={commitTotalNotesMin}
                    placeholder="1000"
                    min={0}
                    max={10000}
                    integer
                    width={72}
                    ariaLabel="总物量下限"
                  />
                </Group>
                <Group gap={6} align="center" wrap="nowrap">
                  <Text size="xs" c="dimmed">
                    星星 ≥
                  </Text>
                  <DebouncedNumberField
                    value={filter.slideCountMin}
                    onCommit={commitSlideMin}
                    placeholder="100"
                    min={0}
                    max={10000}
                    integer
                    width={68}
                    ariaLabel="星星数量下限"
                  />
                </Group>
                <Group gap={6} align="center" wrap="nowrap">
                  <Text size="xs" c="dimmed">
                    绝赞 ≥
                  </Text>
                  <DebouncedNumberField
                    value={filter.breakCountMin}
                    onCommit={commitBreakMin}
                    placeholder="80"
                    min={0}
                    max={10000}
                    integer
                    width={68}
                    ariaLabel="绝赞数量下限"
                  />
                </Group>
                <Group gap={6} align="center" wrap="nowrap">
                  <Text size="xs" c="dimmed">
                    BPM ≥
                  </Text>
                  <DebouncedNumberField
                    value={filter.bpmMin}
                    onCommit={commitBpmMin}
                    placeholder="180"
                    min={0}
                    max={1000}
                    width={68}
                    ariaLabel="BPM下限"
                  />
                </Group>
              </Group>
            </MatrixRow>
          </Box>
        )}

        {/* Pane 5: 显示列与截断 (Unified Adjustable Top [xx]!) */}
        {activeTab === "display" && (
          <Box>
            <MatrixRow label="截断数量" stacked={isMobile}>
              <Group gap="sm" align="center" wrap="wrap">
                <Group gap={6} wrap="wrap">
                  <PillChip
                    label={`全部 (${totalMatchedBeforeLimit})`}
                    state={filter.limit == null ? "included" : "idle"}
                    onClick={() => patch({ limit: undefined })}
                  />
                  {TOP_LIMIT_PRESETS.map((n) => (
                    <PillChip
                      key={n}
                      label={`Top ${n}`}
                      state={filter.limit === n ? "included" : "idle"}
                      onClick={() =>
                        patch({ limit: filter.limit === n ? undefined : n })
                      }
                    />
                  ))}
                </Group>
                <Group gap={6} align="center" wrap="nowrap">
                  <Text size="xs" c="dimmed">
                    自定义 Top
                  </Text>
                  <DebouncedNumberField
                    value={filter.limit}
                    onCommit={commitLimit}
                    placeholder="1~500"
                    min={1}
                    max={500}
                    integer
                    width={72}
                    ariaLabel="自定义截断数量 Top N"
                  />
                </Group>
              </Group>
            </MatrixRow>

            <MatrixRow label="显示列" noBorder stacked={isMobile}>
              <Group gap={6} wrap="wrap">
                {columnOptions.map((col) => (
                  <UnstyledButton
                    key={col.key}
                    disabled={col.disabled}
                    onClick={() => col.onToggle(!col.checked)}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      height: 28,
                      padding: "0 9px",
                      borderRadius: 7,
                      fontSize: 12,
                      fontWeight: col.checked ? 600 : 400,
                      border: `1px solid ${
                        col.checked
                          ? "var(--mantine-color-gray-5)"
                          : "var(--mantine-color-default-border)"
                      }`,
                      backgroundColor: col.checked
                        ? "var(--mantine-color-default-hover)"
                        : "var(--mantine-color-body)",
                      color: col.checked
                        ? "var(--mantine-color-text)"
                        : "var(--mantine-color-dimmed)",
                      opacity: col.disabled ? 0.55 : 1,
                      cursor: col.disabled ? "not-allowed" : "pointer",
                      userSelect: "none",
                    }}
                  >
                    {col.checked && <IconCheck size={12} />}
                    <span>{col.label}</span>
                  </UnstyledButton>
                ))}
              </Group>
            </MatrixRow>
          </Box>
        )}
      </Box>

      {/* Unified Bottom Action Strip (No duplicate controls!) */}
      <Group
        justify="space-between"
        align="center"
        gap="sm"
        wrap="wrap"
        px="md"
        py={8}
        style={{
          backgroundColor: "var(--mantine-color-default-hover)",
          borderTop: "1px solid var(--mantine-color-default-border)",
        }}
      >
        <Group gap="md" align="center" wrap="wrap">
          <Group gap={6} align="center" wrap="nowrap">
            <Text size="xs" c="dimmed">
              游玩
            </Text>
            <SegmentedControl
              size="xs"
              radius="sm"
              value={playedMode}
              onChange={(val) => {
                if (val === "unplayed") {
                  patch({ played: false, includeUnplayed: undefined });
                } else if (val === "played") {
                  patch({ played: true, includeUnplayed: undefined });
                } else {
                  patch({ played: undefined, includeUnplayed: undefined });
                }
              }}
              data={[
                { value: "all", label: "含未游玩" },
                { value: "played", label: "仅已游玩" },
                { value: "unplayed", label: "仅未游玩" },
              ]}
            />
          </Group>

          <Group gap={6} align="center" wrap="nowrap">
            <Text size="xs" c="dimmed">
              新旧歌
            </Text>
            <SegmentedControl
              size="xs"
              radius="sm"
              value={isNewMode}
              onChange={(val) =>
                patch({
                  isNew:
                    val === "new" ? true : val === "old" ? false : undefined,
                })
              }
              data={[
                { value: "all", label: "全部" },
                { value: "new", label: "B15 新歌" },
                { value: "old", label: "B35 旧歌" },
              ]}
            />
          </Group>
        </Group>

        <Group gap={6} align="center" wrap="nowrap">
          <Button
            size="compact-xs"
            variant="subtle"
            color="red"
            leftSection={<IconTrash size={13} />}
            onClick={onReset}
          >
            清空条件
          </Button>
          <Button size="compact-xs" radius="sm" onClick={onClose}>
            完成并收起（{filteredCount} 条）
          </Button>
        </Group>
      </Group>
    </Box>
  );
});
