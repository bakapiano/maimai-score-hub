import {
  ARTIST_ALIASES,
  calcDxStars,
  CHARTER_ALIASES,
  detectIsCollabCharter,
  parseChartNotesBreakdown,
  SCORE_VIEW_LEVEL_RANK,
  SONG_COLLECTION_MAP,
  type ScoreViewDifficulty,
  type ScoreViewFilter,
  type ScoreViewPlateGoal,
  type ScoreViewSortBy,
  type ScoreViewSortOrder,
} from "@maimai-score-hub/shared";

import type { MusicChartPayload, MusicRow } from "../types/music";
import type { SyncScore } from "../types/syncScore";
import {
  normalizeScoreSearch,
  type ResolvedSongQuery,
  type ScoreSearchEngine,
} from "./scoreSearch.ts";

export const DIFFICULTY_BY_INDEX: Readonly<Record<number, ScoreViewDifficulty>> = {
  0: "Basic",
  1: "Advanced",
  2: "Expert",
  3: "Master",
  4: "Re:Master",
  10: "Utage",
};

export type UnifiedChartRow = {
  key: string;
  musicId: string;
  title: string;
  artist: string;
  normArtist?: string;
  category: string;
  version: string;
  bpm: number | null;
  isNew: boolean;
  chartIndex: number;
  difficulty: ScoreViewDifficulty;
  chartType: "STANDARD" | "DX";
  level: string | null;
  detailLevel: number | null;
  charter: string;
  normCharter?: string;
  isCollabCharter: boolean;
  tapCount: number;
  holdCount: number;
  slideCount: number;
  touchCount: number;
  breakCount: number;
  totalNotes: number;
  maxDxScore: number;
  played: boolean;
  score: number | null;
  scoreText: string;
  dxScore: number;
  dxPercent: number | null;
  dxStars: number | null;
  fc: "none" | "fc" | "fcp" | "ap" | "app";
  fs: "none" | "fs" | "fsp" | "fdx" | "fdxp";
  rating: number;
  playCount: number | null;
  rawMusic?: MusicRow;
  rawChart?: MusicChartPayload;
  rawScore?: SyncScore;
};

export type ResolvedCharterQuery = {
  query: string;
  canonical: string | null;
  patterns: string[];
};

export type ResolvedArtistQuery = {
  query: string;
  canonical: string | null;
  patterns: string[];
  wordBoundary?: boolean;
};

export type ScoreViewEvaluationResult = {
  rows: UnifiedChartRow[];
  totalBeforeLimit: number;
  resolvedSongs: ResolvedSongQuery[];
  resolvedCharters: ResolvedCharterQuery[];
  resolvedExcludeCharters: ResolvedCharterQuery[];
  resolvedArtist: ResolvedArtistQuery | null;
};

function parseScorePercent(score: SyncScore): number {
  const raw = score.score;
  if (!raw) {return 0;}
  const val = parseFloat(String(raw).replace("%", ""));
  return Number.isFinite(val) ? val : 0;
}

function normalizeFc(val: string | null | undefined): UnifiedChartRow["fc"] {
  const v = String(val ?? "").trim().toLowerCase().replace("+", "p");
  if (v === "fc" || v === "fcp" || v === "ap" || v === "app") {return v;}
  return "none";
}

function normalizeFs(val: string | null | undefined): UnifiedChartRow["fs"] {
  const v = String(val ?? "").trim().toLowerCase().replace("+", "p");
  if (v === "fs" || v === "fsp" || v === "fdx" || v === "fdxp") {return v;}
  if (v === "fsd") {return "fdx";}
  if (v === "fsdp") {return "fdxp";}
  return "none";
}

function normalizeChartType(type: string | null | undefined): "STANDARD" | "DX" {
  return String(type ?? "").trim().toUpperCase() === "DX" ? "DX" : "STANDARD";
}

function extractCharter(chart: MusicChartPayload | undefined): string {
  if (!chart) {return "";}
  if (typeof chart.charter === "string" && chart.charter.trim()) {
    return chart.charter.trim();
  }
  if (
    chart.notes &&
    typeof chart.notes === "object" &&
    "charter" in chart.notes &&
    typeof (chart.notes as { charter?: unknown }).charter === "string"
  ) {
    return ((chart.notes as { charter: string }).charter || "").trim();
  }
  return "";
}

export function buildUnifiedChartRows(
  musics: readonly MusicRow[],
  scores: readonly SyncScore[],
): UnifiedChartRow[] {
  const scoreByKey = new Map<string, SyncScore>();
  for (const s of scores) {
    scoreByKey.set(`${s.musicId}_${s.chartIndex}`, s);
  }

  const consumed = new Set<string>();
  const rows: UnifiedChartRow[] = [];

  for (const m of musics) {
    const mid = String(m.id);
    const isUtageMusic =
      m.category === "宴会場" ||
      m.category === "宴会场" ||
      String(m.type ?? "").toUpperCase() === "UTAGE" ||
      Number(mid) >= 100000;
    const charts = m.charts ?? [];

    charts.forEach((chart, idx) => {
      const chartIndex = isUtageMusic ? 10 : idx;
      const key = `${mid}_${chartIndex}`;
      const scoreObj = scoreByKey.get(key);
      if (scoreObj) {consumed.add(key);}

      const notes = parseChartNotesBreakdown(chart.notes);
      const maxDxScore = notes.totalNotes > 0 ? notes.totalNotes * 3 : 0;
      const played = Boolean(scoreObj);
      const scoreNum = scoreObj ? parseScorePercent(scoreObj) : null;
      const dxScore = scoreObj ? Number(scoreObj.dxScore ?? 0) || 0 : 0;
      const dxPercent =
        played && maxDxScore > 0
          ? Number(((dxScore / maxDxScore) * 100).toFixed(2))
          : null;
      const dxStars = played ? calcDxStars(dxPercent) : null;
      const charter = extractCharter(chart);

      rows.push({
        key,
        musicId: mid,
        title: m.title || `#${mid}`,
        artist: m.artist ?? "",
        normArtist: normalizeScoreSearch(m.artist ?? ""),
        category: m.category ?? "",
        version: m.version ?? "",
        bpm: m.bpm != null && Number.isFinite(Number(m.bpm)) ? Number(m.bpm) : null,
        isNew: Boolean(scoreObj?.isNew ?? m.isNew ?? false),
        chartIndex,
        difficulty: DIFFICULTY_BY_INDEX[chartIndex] ?? "Master",
        chartType: normalizeChartType(scoreObj?.type ?? m.type),
        level: chart.level != null ? String(chart.level) : null,
        detailLevel: typeof chart.detailLevel === "number" ? chart.detailLevel : null,
        charter,
        normCharter: normalizeScoreSearch(charter),
        isCollabCharter: detectIsCollabCharter(charter),
        ...notes,
        maxDxScore,
        played,
        score: scoreNum,
        scoreText:
          scoreObj?.score ?? (scoreNum != null ? `${scoreNum.toFixed(4)}%` : "未游玩"),
        dxScore,
        dxPercent,
        dxStars,
        fc: scoreObj ? normalizeFc(scoreObj.fc) : "none",
        fs: scoreObj ? normalizeFs(scoreObj.fs) : "none",
        rating:
          scoreObj && typeof scoreObj.rating === "number" ? scoreObj.rating : 0,
        playCount:
          scoreObj && typeof scoreObj.playCount === "number"
            ? scoreObj.playCount
            : played
              ? null
              : 0,
        rawMusic: m,
        rawChart: chart,
        rawScore: scoreObj,
      });
    });
  }

  // Keep any legacy user scores for songs removed from current catalog
  for (const s of scores) {
    const key = `${s.musicId}_${s.chartIndex}`;
    if (consumed.has(key)) {continue;}
    const scoreNum = parseScorePercent(s);
    rows.push({
      key,
      musicId: String(s.musicId),
      title: `#${s.musicId}`,
      artist: "",
      category: "",
      version: "",
      bpm: null,
      isNew: Boolean(s.isNew),
      chartIndex: s.chartIndex,
      difficulty: DIFFICULTY_BY_INDEX[s.chartIndex] ?? "Master",
      chartType: normalizeChartType(s.type),
      level: null,
      detailLevel: null,
      charter: "",
      isCollabCharter: false,
      tapCount: 0,
      holdCount: 0,
      slideCount: 0,
      touchCount: 0,
      breakCount: 0,
      totalNotes: 0,
      maxDxScore: 0,
      played: true,
      score: scoreNum,
      scoreText: s.score ?? `${scoreNum.toFixed(4)}%`,
      dxScore: Number(s.dxScore ?? 0) || 0,
      dxPercent: null,
      dxStars: null,
      fc: normalizeFc(s.fc),
      fs: normalizeFs(s.fs),
      rating: typeof s.rating === "number" ? s.rating : 0,
      playCount: typeof s.playCount === "number" ? s.playCount : null,
      rawScore: s,
    });
  }

  return rows;
}

export function resolveCharterQuery(
  rawQuery: string,
  searchEngine?: ScoreSearchEngine | null,
): ResolvedCharterQuery {
  const q = rawQuery.trim();
  const nq = normalizeScoreSearch(q);
  if (!nq) {return { query: q, canonical: null, patterns: [] };}

  for (const entry of CHARTER_ALIASES) {
    const allNames = [entry.canonical, ...entry.aliases].map(normalizeScoreSearch);
    if (allNames.includes(nq)) {
      return {
        query: q,
        canonical: entry.canonical,
        patterns: entry.matchPatterns.map(normalizeScoreSearch),
      };
    }
  }

  if (nq.length >= 2) {
    for (const entry of CHARTER_ALIASES) {
      const allNames = [entry.canonical, ...entry.aliases].map(normalizeScoreSearch);
      if (allNames.some((n) => n.includes(nq) || (n.length >= 2 && nq.includes(n)))) {
        return {
          query: q,
          canonical: entry.canonical,
          patterns: entry.matchPatterns.map(normalizeScoreSearch),
        };
      }
    }
  }

  if (nq.length >= 3 && searchEngine) {
    let best: (typeof CHARTER_ALIASES)[number] | null = null;
    let bestSim = 0;
    for (const entry of CHARTER_ALIASES) {
      for (const name of [entry.canonical, ...entry.aliases]) {
        const sim = searchEngine.similarityBetween(nq, name);
        if (sim > bestSim) {
          bestSim = sim;
          best = entry;
        }
      }
    }
    if (best && bestSim >= 0.65) {
      return {
        query: q,
        canonical: best.canonical,
        patterns: best.matchPatterns.map(normalizeScoreSearch),
      };
    }
  }

  return { query: q, canonical: null, patterns: [nq] };
}

export function resolveArtistQuery(
  rawQuery: string,
  searchEngine?: ScoreSearchEngine | null,
): ResolvedArtistQuery {
  const q = rawQuery.trim();
  const nq = normalizeScoreSearch(q);
  if (!nq) {return { query: q, canonical: null, patterns: [] };}

  for (const entry of ARTIST_ALIASES) {
    const allNames = [entry.canonical, ...entry.aliases].map(normalizeScoreSearch);
    if (allNames.includes(nq)) {
      return {
        query: q,
        canonical: entry.canonical,
        patterns: entry.matchPatterns.map(normalizeScoreSearch),
        wordBoundary: entry.wordBoundary,
      };
    }
  }

  if (nq.length >= 2) {
    for (const entry of ARTIST_ALIASES) {
      const allNames = [entry.canonical, ...entry.aliases].map(normalizeScoreSearch);
      if (allNames.some((n) => n.includes(nq) || (n.length >= 2 && nq.includes(n)))) {
        return {
          query: q,
          canonical: entry.canonical,
          patterns: entry.matchPatterns.map(normalizeScoreSearch),
          wordBoundary: entry.wordBoundary,
        };
      }
    }
  }

  if (nq.length >= 3 && searchEngine) {
    let best: (typeof ARTIST_ALIASES)[number] | null = null;
    let bestSim = 0;
    for (const entry of ARTIST_ALIASES) {
      for (const name of [entry.canonical, ...entry.aliases]) {
        const sim = searchEngine.similarityBetween(nq, name);
        if (sim > bestSim) {
          bestSim = sim;
          best = entry;
        }
      }
    }
    if (best && bestSim >= 0.65) {
      return {
        query: q,
        canonical: best.canonical,
        patterns: best.matchPatterns.map(normalizeScoreSearch),
        wordBoundary: best.wordBoundary,
      };
    }
  }

  return {
    query: q,
    canonical: null,
    patterns: [nq],
    wordBoundary: /^[a-z0-9]{1,2}$/i.test(nq),
  };
}

function matchesArtistPattern(
  normArtist: string,
  pattern: string,
  wordBoundary?: boolean,
): boolean {
  if (!pattern) {return false;}
  if (wordBoundary && /^[a-z0-9]+$/i.test(pattern)) {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "i").test(normArtist);
  }
  return normArtist.includes(pattern);
}

function isPlateGoalCompleted(row: UnifiedChartRow, goal: ScoreViewPlateGoal): boolean {
  if (!row.played) {return false;}
  switch (goal) {
    case "clear":
      return row.score != null && row.score >= 80.0;
    case "jiang":
      return row.score != null && row.score >= 100.0;
    case "ji":
      return row.fc !== "none";
    case "shen":
      return row.fc === "ap" || row.fc === "app";
    case "wuwu":
      return row.fs === "fdx" || row.fs === "fdxp";
  }
}

export function applyScoreViewFilter(
  charts: readonly UnifiedChartRow[],
  filter: ScoreViewFilter | null,
  options: {
    searchEngine?: ScoreSearchEngine | null;
    uiIncludeUnplayed?: boolean;
    sortBy?: ScoreViewSortBy;
    sortOrder?: ScoreViewSortOrder;
    uiTopLimit?: number | null;
  } = {},
): ScoreViewEvaluationResult {
  const { searchEngine, uiIncludeUnplayed = false } = options;
  const sortBy: ScoreViewSortBy =
    options.sortBy ??
    filter?.sortBy ??
    (filter?.played === false ? "detailLevel" : "rating");
  const sortOrder: ScoreViewSortOrder =
    options.sortOrder ?? filter?.sortOrder ?? "desc";

  if (!filter || filter.unsupported) {
    const base = charts.filter(
      (s) => (uiIncludeUnplayed ? true : s.played) && s.difficulty !== "Utage",
    );
    const sorted = sortRows(base, sortBy, sortOrder);
    const limit = options.uiTopLimit ?? null;
    return {
      rows: limit ? sorted.slice(0, limit) : sorted,
      totalBeforeLimit: sorted.length,
      resolvedSongs: [],
      resolvedCharters: [],
      resolvedExcludeCharters: [],
      resolvedArtist: null,
    };
  }

  const resolvedSongs =
    filter.songQueries?.length && searchEngine
      ? filter.songQueries.map((q) => {
          const res = searchEngine.resolveSongQueryWithDiffPrefix(q);
          // Smart fallback: if LLM put an artist name (not in ARTIST_ALIASES) into songQueries
          // and it matches 0 song titles/aliases, resolve it against catalog artists automatically!
          if (res.musicIds.size === 0) {
            const artistRes = resolveArtistQuery(res.query || q, searchEngine);
            if (artistRes.patterns.length > 0) {
              const matchedIds = new Set<string>();
              const matchedTitles: string[] = [];
              const seenTitles = new Set<string>();
              for (const row of charts) {
                if (matchedIds.has(row.musicId)) {continue;}
                const normArtist = normalizeScoreSearch(row.artist);
                if (
                  artistRes.patterns.some((p) =>
                    matchesArtistPattern(normArtist, p, artistRes.wordBoundary),
                  )
                ) {
                  matchedIds.add(row.musicId);
                  if (!seenTitles.has(row.title)) {
                    seenTitles.add(row.title);
                    matchedTitles.push(row.title);
                  }
                }
              }
              if (matchedIds.size > 0) {
                return {
                  ...res,
                  musicIds: matchedIds,
                  titles: matchedTitles,
                  tier: "artist",
                };
              }
            }
          }
          return res;
        })
      : [];
  const resolvedCharters = filter.charterQueries?.length
    ? filter.charterQueries.map((q) => resolveCharterQuery(q, searchEngine))
    : [];
  const resolvedExcludeCharters = filter.excludeCharterQueries?.length
    ? filter.excludeCharterQueries.map((q) => resolveCharterQuery(q, searchEngine))
    : [];
  const resolvedArtist = filter.artistQuery
    ? resolveArtistQuery(filter.artistQuery, searchEngine)
    : null;

  const collectionMusicIds = new Set<string>();
  if (filter.collections?.length) {
    for (const cid of filter.collections) {
      const col = SONG_COLLECTION_MAP.get(cid);
      if (col) {
        for (const id of col.musicIds) {collectionMusicIds.add(id);}
      }
    }
  }

  const hasSongQueries = resolvedSongs.length > 0;
  const hasCollections = collectionMusicIds.size > 0;
  const plate = filter.plate ?? null;
  const includeUtage =
    Boolean(filter.difficulties?.includes("Utage")) ||
    resolvedSongs.some((r) => r.difficulty === "Utage");
  const minLvIdx =
    filter.levelMin != null ? SCORE_VIEW_LEVEL_RANK.get(filter.levelMin) : undefined;
  const maxLvIdx =
    filter.levelMax != null ? SCORE_VIEW_LEVEL_RANK.get(filter.levelMax) : undefined;

function normalizeCatalogCategory(cat: string): string {
  const clean = cat.trim();
  if (
    clean === "niconico & VOCALOID" ||
    clean === "niconico&VOCALOID" ||
    clean === "niconico＆VOCALOID"
  ) {
    return "niconico＆VOCALOID™";
  }
  if (clean === "音击&中二节奏" || clean === "音击＆中二节奏") {
    return "音击/中二节奏";
  }
  return clean;
}

  const normalizedIncludeCategories = filter.categories?.length
    ? new Set(filter.categories.map(normalizeCatalogCategory))
    : null;
  const normalizedExcludeCategories = filter.excludeCategories?.length
    ? new Set(filter.excludeCategories.map(normalizeCatalogCategory))
    : null;

  const filtered = charts.filter((s) => {
    if (!includeUtage && s.difficulty === "Utage") {return false;}

    if (plate) {
      if (!plate.versions.includes(s.version)) {return false;}
      if (plate.chartTypes?.length && !plate.chartTypes.includes(s.chartType)) {return false;}
      if (!plate.difficulties.includes(s.difficulty)) {return false;}
      if (plate.excludeMusicIds?.includes(s.musicId)) {return false;}
      if (plate.remaining === true && isPlateGoalCompleted(s, plate.goal)) {return false;}
      if (plate.remaining === false && !isPlateGoalCompleted(s, plate.goal)) {return false;}
    }

    if (filter.played === false) {
      if (s.played) {return false;}
    } else if (filter.played === true) {
      if (!s.played) {return false;}
    } else {
      const allowUnplayed = Boolean(
        filter.includeUnplayed ||
          hasSongQueries ||
          hasCollections ||
          plate ||
          uiIncludeUnplayed,
      );
      if (!allowUnplayed && !s.played) {return false;}
    }

    if (hasSongQueries && hasCollections) {
      const matchedSong = resolvedSongs.some(
        (r) =>
          r.musicIds.has(s.musicId) && (!r.difficulty || s.difficulty === r.difficulty),
      );
      if (!matchedSong && !collectionMusicIds.has(s.musicId)) {return false;}
    } else if (hasSongQueries) {
      const matchedSong = resolvedSongs.some(
        (r) =>
          r.musicIds.has(s.musicId) && (!r.difficulty || s.difficulty === r.difficulty),
      );
      if (!matchedSong) {return false;}
    } else if (hasCollections) {
      if (!collectionMusicIds.has(s.musicId)) {return false;}
    }

    if (filter.levels?.length && (!s.level || !filter.levels.includes(s.level))) {
      return false;
    }
    if (minLvIdx !== undefined || maxLvIdx !== undefined) {
      const idx = s.level ? SCORE_VIEW_LEVEL_RANK.get(s.level) : undefined;
      if (idx === undefined) {return false;}
      if (minLvIdx !== undefined && idx < minLvIdx) {return false;}
      if (maxLvIdx !== undefined && idx > maxLvIdx) {return false;}
    }

    if (filter.difficulties?.length && !filter.difficulties.includes(s.difficulty)) {
      return false;
    }
    if (
      filter.excludeDifficulties?.length &&
      filter.excludeDifficulties.includes(s.difficulty)
    ) {
      return false;
    }
    if (filter.chartTypes?.length && !filter.chartTypes.includes(s.chartType)) {
      return false;
    }
    if (
      normalizedIncludeCategories &&
      !normalizedIncludeCategories.has(normalizeCatalogCategory(s.category))
    ) {
      return false;
    }
    if (
      normalizedExcludeCategories &&
      normalizedExcludeCategories.has(normalizeCatalogCategory(s.category))
    ) {
      return false;
    }
    if (filter.musicVersions?.length && !filter.musicVersions.includes(s.version)) {
      return false;
    }
    if (
      filter.excludeMusicVersions?.length &&
      filter.excludeMusicVersions.includes(s.version)
    ) {
      return false;
    }

    if (
      filter.detailLevelMin != null &&
      (s.detailLevel == null || s.detailLevel < filter.detailLevelMin)
    ) {
      return false;
    }
    if (
      filter.detailLevelMax != null &&
      (s.detailLevel == null || s.detailLevel > filter.detailLevelMax)
    ) {
      return false;
    }

    if (filter.scoreMin != null && (s.score == null || s.score < filter.scoreMin)) {
      return false;
    }
    if (filter.scoreMax != null && (s.score == null || s.score > filter.scoreMax)) {
      return false;
    }
    if (
      filter.scoreMaxExclusive != null &&
      s.score != null &&
      s.score >= filter.scoreMaxExclusive
    ) {
      return false;
    }

    if (filter.dxStarsMin != null && (s.dxStars == null || s.dxStars < filter.dxStarsMin)) {
      return false;
    }
    if (filter.dxStarsMax != null && (s.dxStars == null || s.dxStars > filter.dxStarsMax)) {
      return false;
    }
    if (
      filter.dxPercentMin != null &&
      (s.dxPercent == null || s.dxPercent < filter.dxPercentMin)
    ) {
      return false;
    }
    if (
      filter.dxPercentMax != null &&
      (s.dxPercent == null || s.dxPercent > filter.dxPercentMax)
    ) {
      return false;
    }

    if (filter.fcIn?.length && !filter.fcIn.includes(s.fc)) {return false;}
    if (filter.fcNotIn?.length && filter.fcNotIn.includes(s.fc)) {return false;}
    if (filter.fsIn?.length && !filter.fsIn.includes(s.fs)) {return false;}
    if (filter.fsNotIn?.length && filter.fsNotIn.includes(s.fs)) {return false;}
    if (typeof filter.isNew === "boolean" && s.isNew !== filter.isNew) {return false;}

    if (filter.bpmMin != null && (s.bpm == null || s.bpm < filter.bpmMin)) {return false;}
    if (filter.bpmMax != null && (s.bpm == null || s.bpm > filter.bpmMax)) {return false;}
    if (
      filter.playCountMin != null &&
      (s.playCount == null || s.playCount < filter.playCountMin)
    ) {
      return false;
    }
    if (
      filter.playCountMax != null &&
      (s.playCount == null || s.playCount > filter.playCountMax)
    ) {
      return false;
    }
    if (filter.ratingMin != null && s.rating < filter.ratingMin) {return false;}
    if (filter.ratingMax != null && s.rating > filter.ratingMax) {return false;}

    if (filter.totalNotesMin != null && s.totalNotes < filter.totalNotesMin) {return false;}
    if (filter.totalNotesMax != null && s.totalNotes > filter.totalNotesMax) {return false;}
    if (filter.tapCountMin != null && s.tapCount < filter.tapCountMin) {return false;}
    if (filter.tapCountMax != null && s.tapCount > filter.tapCountMax) {return false;}
    if (filter.holdCountMin != null && s.holdCount < filter.holdCountMin) {return false;}
    if (filter.holdCountMax != null && s.holdCount > filter.holdCountMax) {return false;}
    if (filter.slideCountMin != null && s.slideCount < filter.slideCountMin) {return false;}
    if (filter.slideCountMax != null && s.slideCount > filter.slideCountMax) {return false;}
    if (filter.touchCountMin != null && s.touchCount < filter.touchCountMin) {return false;}
    if (filter.touchCountMax != null && s.touchCount > filter.touchCountMax) {return false;}
    if (filter.breakCountMin != null && s.breakCount < filter.breakCountMin) {return false;}
    if (filter.breakCountMax != null && s.breakCount > filter.breakCountMax) {return false;}

    if (
      typeof filter.charterCollab === "boolean" &&
      s.isCollabCharter !== filter.charterCollab
    ) {
      return false;
    }

    if (resolvedCharters.length > 0) {
      const normCharter = s.normCharter ?? normalizeScoreSearch(s.charter);
      const matched =
        filter.charterMatchMode === "all"
          ? resolvedCharters.every((rc) =>
              rc.patterns.some((p) => normCharter.includes(p)),
            )
          : resolvedCharters.some((rc) =>
              rc.patterns.some((p) => normCharter.includes(p)),
            );
      if (!matched) {return false;}
    }

    if (resolvedExcludeCharters.length > 0) {
      const normCharter = s.normCharter ?? normalizeScoreSearch(s.charter);
      if (
        resolvedExcludeCharters.some((rc) =>
          rc.patterns.some((p) => normCharter.includes(p)),
        )
      ) {
        return false;
      }
    }

    if (resolvedArtist && resolvedArtist.patterns.length > 0) {
      const normArtist = s.normArtist ?? normalizeScoreSearch(s.artist);
      if (
        !resolvedArtist.patterns.some((p) =>
          matchesArtistPattern(normArtist, p, resolvedArtist.wordBoundary),
        )
      ) {
        return false;
      }
    }

    return true;
  });

  const sorted = sortRows(filtered, sortBy, sortOrder);
  const effectiveLimit = options.uiTopLimit ?? filter.limit ?? null;
  return {
    rows: effectiveLimit ? sorted.slice(0, effectiveLimit) : sorted,
    totalBeforeLimit: sorted.length,
    resolvedSongs,
    resolvedCharters,
    resolvedExcludeCharters,
    resolvedArtist,
  };
}

function sortRows(
  rows: readonly UnifiedChartRow[],
  sortBy: ScoreViewSortBy,
  sortOrder: ScoreViewSortOrder,
): UnifiedChartRow[] {
  const dir = sortOrder === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const av = a[sortBy];
    const bv = b[sortBy];
    if (av == null && bv == null) {return 0;}
    if (av == null) {return 1;}
    if (bv == null) {return -1;}
    if (typeof av === "string" && typeof bv === "string") {
      return av.localeCompare(bv) * dir;
    }
    const diff = (Number(av) - Number(bv)) * dir;
    if (diff !== 0) {return diff;}
    return (b.score ?? -1) - (a.score ?? -1);
  });
}

const FILTER_KEYWORDS_RE =
  /[><=]|没|未|不|以上|以下|鸟|sss|ss|ap|fc|fs|fdx|星|代|谱|定数|bpm|前\d|top\s*\d|最低|最高|最多|最少|最难|最简|物量|绝赞|长条|触屏|内屏|单键|按键|排|和|跟|与|、|,|，|成绩|打过|游玩|新歌|旧歌|b15|b35|理论|霸者|覇者|剩余|还差|确认|確認|将|极|神|舞舞|kop|潘盒|门曲|合作|独写|自己写|除了|不要|写的歌|曲师|作曲|的歌|的曲/i;

const LEVEL_OR_MULTI_FILTER_RE =
  /(?:^|\s)(?:1[0-5]|[7-9])\+(?:\s|$)|(?:^|\s)(?:1[0-5]\.\d|[7-9]\.\d)|\+[\u4e00-\u9fff]|[\u4e00-\u9fff]\+/;

/**
 * Returns true when input looks like a multi-condition / natural-language filter query
 * rather than a single song title / alias / ID search (used to keep Omnibox song suggestions quiet).
 */
export function looksLikeNaturalFilterQuery(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed) {return false;}
  return FILTER_KEYWORDS_RE.test(trimmed) || LEVEL_OR_MULTI_FILTER_RE.test(trimmed);
}

export function tryLocalSongFastPath(
  query: string,
  searchEngine: ScoreSearchEngine | null,
): { filter: ScoreViewFilter; tier: string } | null {
  const trimmed = query.trim();
  if (!trimmed || !searchEngine || FILTER_KEYWORDS_RE.test(trimmed)) {
    return null;
  }
  const resolved = searchEngine.resolveSongQueryWithDiffPrefix(trimmed);
  if (resolved.musicIds.size > 0 && resolved.musicIds.size <= 8) {
    return {
      filter: {
        viewTitle: `搜歌: ${trimmed.slice(0, 14)}`,
        unsupported: false,
        songQueries: [trimmed],
        sortBy: "detailLevel",
        sortOrder: "desc",
      },
      tier: resolved.tier,
    };
  }
  return null;
}

export function summarizeScoreViewFilter(filter: ScoreViewFilter | null): string {
  if (!filter || filter.unsupported) {return "";}
  const parts: string[] = [];
  if (filter.plate) {
    parts.push(
      `${filter.plate.name}${filter.plate.remaining ? "(剩余)" : filter.plate.remaining === false ? "(已完成)" : ""}`,
    );
  }
  if (filter.collections?.length) {
    parts.push(
      filter.collections
        .map((id) => SONG_COLLECTION_MAP.get(id)?.name ?? id)
        .join("/"),
    );
  }
  if (filter.songQueries?.length) {parts.push(`曲目:${filter.songQueries.join(",")}`);}
  if (filter.levels?.length) {parts.push(`Lv.${filter.levels.join("/")}`);}
  if (filter.levelMin || filter.levelMax) {
    parts.push(`Lv.${filter.levelMin ?? ""}~${filter.levelMax ?? ""}`);
  }
  if (filter.detailLevelMin != null || filter.detailLevelMax != null) {
    parts.push(`定数${filter.detailLevelMin ?? ""}~${filter.detailLevelMax ?? ""}`);
  }
  if (filter.difficulties?.length) {parts.push(filter.difficulties.join("/"));}
  if (filter.excludeDifficulties?.length) {
    parts.push(`排除${filter.excludeDifficulties.join("/")}`);
  }
  if (filter.musicVersions?.length) {
    parts.push(
      filter.musicVersions.length > 3
        ? `${filter.musicVersions.length}个版本`
        : filter.musicVersions.join("/"),
    );
  }
  if (filter.excludeMusicVersions?.length) {
    parts.push(`排除${filter.excludeMusicVersions.length}个版本`);
  }
  if (filter.scoreMin != null) {parts.push(`≥${filter.scoreMin}%`);}
  if (filter.scoreMaxExclusive != null) {parts.push(`<${filter.scoreMaxExclusive}%`);}
  if (filter.scoreMax != null) {parts.push(`≤${filter.scoreMax}%`);}
  if (filter.dxStarsMin != null) {parts.push(`DX≥★${filter.dxStarsMin}`);}
  if (filter.dxStarsMax != null) {parts.push(`DX≤★${filter.dxStarsMax}`);}
  if (filter.fcIn?.length) {parts.push(`FC:${filter.fcIn.join("/")}`);}
  if (filter.fcNotIn?.length) {parts.push(`非${filter.fcNotIn.join("/")}`);}
  if (filter.fsIn?.length) {parts.push(`FS:${filter.fsIn.join("/")}`);}
  if (filter.fsNotIn?.length) {parts.push(`非${filter.fsNotIn.join("/")}`);}
  if (filter.charterQueries?.length) {parts.push(`谱师:${filter.charterQueries.join("/")}`);}
  if (filter.charterCollab === true) {parts.push("仅合作谱");}
  if (filter.charterCollab === false) {parts.push("仅独写谱");}
  if (filter.played === false) {parts.push("仅未游玩");}
  if (filter.limit) {parts.push(`Top ${filter.limit}`);}
  return parts.join(" · ");
}

export type PresetScoreView = {
  id: string;
  name: string;
  queryText: string;
  filter: ScoreViewFilter;
};

export const PRESET_SCORE_VIEWS: readonly PresetScoreView[] = [
  {
    id: "preset-hui-confirm",
    name: "辉将确认",
    queryText: "辉将确认",
    filter: {
      viewTitle: "辉将确认",
      plate: {
        name: "辉将确认",
        remaining: true,
        confirmOnly: true,
        versions: ["finale"],
        chartTypes: ["STANDARD"],
        difficulties: ["Master"],
        goal: "jiang",
      },
      sortBy: "detailLevel",
      sortOrder: "desc",
    },
  },
  {
    id: "preset-kop",
    name: "KoP 决胜曲",
    queryText: "KoP决胜曲紫谱成绩",
    filter: {
      viewTitle: "KoP 决胜曲",
      collections: ["kop_final"],
      difficulties: ["Master"],
      sortBy: "score",
      sortOrder: "desc",
    },
  },
  {
    id: "preset-pandora",
    name: "潘盒曲",
    queryText: "潘盒曲紫白谱成绩",
    filter: {
      viewTitle: "潘盒曲",
      collections: ["pandora_boxxx"],
      difficulties: ["Master", "Re:Master"],
      sortBy: "score",
      sortOrder: "desc",
    },
  },
  {
    id: "preset-doors",
    name: "万花筒门曲",
    queryText: "万花筒门曲紫谱成绩",
    filter: {
      viewTitle: "万花筒门曲",
      collections: ["kaleidxscope_doors"],
      difficulties: ["Master"],
      sortBy: "score",
      sortOrder: "desc",
    },
  },
];
