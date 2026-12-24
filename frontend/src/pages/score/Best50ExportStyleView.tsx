import { type CSSProperties, useMemo, useState } from "react";

import type { MusicChartPayload, MusicRow } from "../../types/music";
import type { SyncScore } from "../../types/syncScore";
import { getCoverUrl } from "../../components/MusicScoreCard";
import classes from "./Best50ExportStyleView.module.css";
import {
  markImageSrcLoaded,
  useDeferredVisibleSrc,
} from "../../utils/deferredImage";

const ASSET_BASE = "/mai/pic";

const LEVEL_COLORS: Record<number, string> = {
  0: "#6fe163",
  1: "#f8df3a",
  2: "#fc4255",
  3: "#9a15ff",
  4: "#dc9fff",
  10: "#ff69b4",
};

const ID_COLORS: Record<number, string> = {
  0: "#81d955",
  1: "#f5bd15",
  2: "#ff818d",
  3: "#9f51dc",
  4: "#8a00e2",
  10: "#d63384",
};

const FC_ASSET: Record<string, string> = {
  fc: "UI_MSS_MBase_Icon_FC.png",
  "fc+": "UI_MSS_MBase_Icon_FCp.png",
  fcp: "UI_MSS_MBase_Icon_FCp.png",
  ap: "UI_MSS_MBase_Icon_AP.png",
  "ap+": "UI_MSS_MBase_Icon_APp.png",
  app: "UI_MSS_MBase_Icon_APp.png",
};

const FS_ASSET: Record<string, string> = {
  fs: "UI_MSS_MBase_Icon_FS.png",
  "fs+": "UI_MSS_MBase_Icon_FSp.png",
  fsp: "UI_MSS_MBase_Icon_FSp.png",
  fdx: "UI_MSS_MBase_Icon_FSD.png",
  "fdx+": "UI_MSS_MBase_Icon_FSDp.png",
  fdxp: "UI_MSS_MBase_Icon_FSDp.png",
  fsd: "UI_MSS_MBase_Icon_FSD.png",
  "fsd+": "UI_MSS_MBase_Icon_FSDp.png",
  fsdp: "UI_MSS_MBase_Icon_FSDp.png",
};

const RANK_ASSET: Record<string, string> = {
  "SSS+": "UI_TTR_Rank_SSSp.png",
  SSS: "UI_TTR_Rank_SSS.png",
  "SS+": "UI_TTR_Rank_SSp.png",
  SS: "UI_TTR_Rank_SS.png",
  "S+": "UI_TTR_Rank_Sp.png",
  S: "UI_TTR_Rank_S.png",
  AAA: "UI_TTR_Rank_AAA.png",
  AA: "UI_TTR_Rank_AA.png",
  A: "UI_TTR_Rank_A.png",
  BBB: "UI_TTR_Rank_BBB.png",
  BB: "UI_TTR_Rank_BB.png",
  B: "UI_TTR_Rank_B.png",
  C: "UI_TTR_Rank_C.png",
  D: "UI_TTR_Rank_D.png",
};

type ChartLookup = MusicChartPayload & {
  musicId: string;
  chartIndex: number;
};

type RatingSummaryLike = {
  newTop: SyncScore[];
  oldTop: SyncScore[];
  newSum: number;
  oldSum: number;
  totalSum: number;
};

type Props = {
  ratingSummary: RatingSummaryLike;
  musicMap: Map<string, MusicRow>;
  chartMap: Map<number, ChartLookup>;
  onScoreClick: (score: SyncScore, ranking: number, isNew: boolean) => void;
};

type ExportCard = {
  score?: SyncScore;
  ranking: number;
  isNew: boolean;
  musicId: string;
  chartIndex: number;
  type: string;
  scoreText: string | null;
  dxScoreText: string | null;
  dxStar: number | null;
  rating: number | null;
  fc: string | null;
  fs: string | null;
  title: string;
  detailLevelText: string;
  played?: boolean;
};

export type ScoreExportCardEntry = {
  key: string;
  musicId: string;
  chartIndex: number;
  type: string;
  scoreText: string | null;
  dxScoreText: string | null;
  dxStar: number | null;
  rating: number | null;
  fc: string | null;
  fs: string | null;
  title: string;
  detailLevelText: string;
  played: boolean;
};

type Best50ExportStyleCardPreviewProps = {
  score: SyncScore;
  musicMap: Map<string, MusicRow>;
  chartMap: Map<number, ChartLookup>;
};

function asset(filename: string) {
  return `${ASSET_BASE}/${filename}`;
}

function parseScore(score: string | null) {
  if (!score || typeof score !== "string") {return null;}
  const parsed = parseFloat(score.replace("%", ""));
  return Number.isNaN(parsed) ? null : parsed;
}

function getRank(scoreVal: number) {
  if (scoreVal >= 100.5) {return "SSS+";}
  if (scoreVal >= 100) {return "SSS";}
  if (scoreVal >= 99.5) {return "SS+";}
  if (scoreVal >= 99) {return "SS";}
  if (scoreVal >= 98) {return "S+";}
  if (scoreVal >= 97) {return "S";}
  if (scoreVal >= 94) {return "AAA";}
  if (scoreVal >= 90) {return "AA";}
  if (scoreVal >= 80) {return "A";}
  if (scoreVal >= 75) {return "BBB";}
  if (scoreVal >= 70) {return "BB";}
  if (scoreVal >= 60) {return "B";}
  if (scoreVal >= 50) {return "C";}
  return "D";
}

function getRankFromScore(score: string | null) {
  const parsed = parseScore(score);
  return parsed !== null ? getRank(parsed) : null;
}

function parseDxScore(value: string | null | undefined) {
  if (value === null || value === undefined) {return null;}
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toFiniteNumber(value: unknown) {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value)
        : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function sumNumericValues(values: unknown[]) {
  let total = 0;
  let found = false;
  for (const value of values) {
    const n = toFiniteNumber(value);
    if (n !== null) {
      total += n;
      found = true;
    }
  }
  return found ? total : null;
}

function getNotesTotal(notes: unknown): number | null {
  if (Array.isArray(notes)) {
    return sumNumericValues(notes);
  }
  if (!notes || typeof notes !== "object") {
    return null;
  }

  const record = notes as Record<string, unknown>;
  const total = toFiniteNumber(record.total);
  if (total !== null) {
    return total;
  }
  if (record.notes !== undefined) {
    const nested = getNotesTotal(record.notes);
    if (nested !== null) {
      return nested;
    }
  }

  return sumNumericValues([
    record.tap,
    record.hold,
    record.slide,
    record.touch,
    record.break,
  ]);
}

function getDxScoreMax(chart: MusicChartPayload | undefined) {
  const total = getNotesTotal(chart?.notes);
  return total !== null ? total * 3 : null;
}

function getDxStar(dxPercent: number) {
  if (dxPercent <= 85) {return 0;}
  if (dxPercent <= 90) {return 1;}
  if (dxPercent <= 93) {return 2;}
  if (dxPercent <= 95) {return 3;}
  if (dxPercent <= 97) {return 4;}
  return 5;
}

function getChartForScore(
  score: SyncScore,
  chartMap: Map<number, ChartLookup>,
) {
  return score.cid !== null && score.cid !== undefined
    ? chartMap.get(score.cid)
    : undefined;
}

function getDetailLevelText(chart: MusicChartPayload | undefined) {
  if (typeof chart?.detailLevel === "number") {
    return chart.detailLevel.toFixed(1);
  }
  return chart?.detailLevel ?? chart?.level ?? "?";
}

function getDxScoreText(score: SyncScore, dxScoreMax: number | null) {
  if (score.dxScore && dxScoreMax) {
    return `${score.dxScore} / ${dxScoreMax}`;
  }
  return score.dxScore ?? null;
}

function getDxStarForScore(dxScore: number | null, dxScoreMax: number | null) {
  if (dxScore === null || dxScoreMax === null || dxScoreMax <= 0) {
    return null;
  }
  return getDxStar((dxScore / dxScoreMax) * 100);
}

function buildCard(
  score: SyncScore,
  idx: number,
  isNew: boolean,
  musicMap: Map<string, MusicRow>,
  chartMap: Map<number, ChartLookup>,
): ExportCard {
  const music = musicMap.get(score.musicId);
  const chart = getChartForScore(score, chartMap);
  const dxScore = parseDxScore(score.dxScore);
  const dxScoreMax = getDxScoreMax(chart);

  return {
    score,
    ranking: idx + 1,
    isNew,
    musicId: score.musicId,
    chartIndex: score.chartIndex,
    type: score.type,
    scoreText: score.score ?? null,
    dxScoreText: getDxScoreText(score, dxScoreMax),
    dxStar: getDxStarForScore(dxScore, dxScoreMax),
    rating: score.rating ?? null,
    fc: score.fc ?? null,
    fs: score.fs ?? null,
    title: music?.title ?? "Unknown Title",
    detailLevelText: String(getDetailLevelText(chart)),
  };
}

function buildCards(
  scores: SyncScore[],
  isNew: boolean,
  musicMap: Map<string, MusicRow>,
  chartMap: Map<number, ChartLookup>,
): ExportCard[] {
  return scores.map((score, idx) =>
    buildCard(score, idx, isNew, musicMap, chartMap),
  );
}

function CoverImage({
  src,
  alt,
  eager = false,
}: {
  src: string;
  alt: string;
  eager?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const [coverRef, deferredSrc, , alreadyLoaded] =
    useDeferredVisibleSrc<HTMLDivElement>(failed ? null : src, {
      disabled: eager,
    });
  const [loadedSrc, setLoadedSrc] = useState<string | null>(() =>
    alreadyLoaded ? src : null,
  );
  const isLoaded = alreadyLoaded || loadedSrc === deferredSrc;

  return (
    <>
      <div
        ref={coverRef}
        className={classes.coverFallback}
        data-failed={failed || undefined}
      >
        {failed ? "No Cover" : null}
      </div>
      {deferredSrc && !failed ? (
        <img
          className={classes.cover}
          data-instant={alreadyLoaded || undefined}
          data-loaded={isLoaded || undefined}
          src={deferredSrc}
          alt={alt}
          loading={eager || alreadyLoaded ? "eager" : "lazy"}
          decoding={alreadyLoaded ? "sync" : "async"}
          referrerPolicy="no-referrer"
          onLoad={() => {
            markImageSrcLoaded(deferredSrc);
            setLoadedSrc(deferredSrc);
          }}
          onError={() => setFailed(true)}
        />
      ) : null}
    </>
  );
}

function ExportCardBadges({ card }: { card: ExportCard }) {
  const rank = getRankFromScore(card.scoreText);
  const rankAsset = rank ? RANK_ASSET[rank] : null;
  const fcAsset = card.fc ? FC_ASSET[card.fc.toLowerCase()] : null;
  const fsAsset = card.fs ? FS_ASSET[card.fs.toLowerCase()] : null;
  const typeAsset = card.type === "dx" ? "DX.png" : "SD.png";

  return (
    <>
      <img className={classes.typeBadge} src={asset(typeAsset)} alt="" />
      {rankAsset ? (
        <img className={classes.rankBadge} src={asset(rankAsset)} alt="" />
      ) : rank ? (
        <div className={`${classes.fallbackBadge} ${classes.rankFallback}`}>
          {rank}
        </div>
      ) : null}
      {fcAsset ? (
        <img className={classes.fcBadge} src={asset(fcAsset)} alt="" />
      ) : card.fc ? (
        <div className={`${classes.fallbackBadge} ${classes.fcFallback}`}>
          {card.fc.toUpperCase()}
        </div>
      ) : null}
      {fsAsset ? (
        <img className={classes.fsBadge} src={asset(fsAsset)} alt="" />
      ) : card.fs ? (
        <div className={`${classes.fallbackBadge} ${classes.fsFallback}`}>
          {card.fs.toUpperCase()}
        </div>
      ) : null}
      {card.dxStar && card.dxStar > 0 ? (
        <img
          className={classes.dxStarIcon}
          src={asset(`UI_GAM_Gauge_DXScoreIcon_0${card.dxStar}.png`)}
          alt=""
        />
      ) : null}
    </>
  );
}

function ExportScoreCard({
  card,
  onClick,
  interactive = true,
  eagerCover = false,
}: {
  card: ExportCard;
  onClick?: () => void;
  interactive?: boolean;
  eagerCover?: boolean;
}) {
  const chartIndex = card.chartIndex;
  const textColor = "#ffffff";
  const isUnplayed = card.played === false;
  const ratingText =
    !isUnplayed && typeof card.rating === "number" ? Math.round(card.rating) : "-";

  const content = (
    <>
      <div
        className={classes.cardBg}
        style={
          {
            "--card-level-color": LEVEL_COLORS[chartIndex] ?? "#888",
          } as CSSProperties
        }
      />
      <CoverImage
        src={getCoverUrl(card.musicId)}
        alt={card.title}
        eager={eagerCover}
      />
      <div
        className={`${classes.cardText} ${classes.cardTitle}`}
        style={{ color: textColor }}
        title={card.title}
      >
        {card.title}
      </div>
      <div
        className={`${classes.cardText} ${classes.scoreText}`}
        style={{ color: textColor }}
      >
        {isUnplayed ? "未游玩" : (card.scoreText ?? "N/A")}
      </div>
      <div
        className={`${classes.cardText} ${classes.detailText}`}
        style={{ color: textColor }}
      >
        {card.detailLevelText} {"\u2192"} {ratingText}
      </div>
      {card.dxScoreText ? (
        <div className={classes.dxScoreText} style={{ color: textColor }}>
          {card.dxScoreText}
        </div>
      ) : null}
      <ExportCardBadges card={card} />
      <div
        className={classes.musicId}
        style={
          {
            "--card-id-color": ID_COLORS[chartIndex] ?? textColor,
          } as CSSProperties
        }
      >
        #{card.musicId}
      </div>
    </>
  );

  if (!interactive) {
    return (
      <div
        className={classes.card}
        style={isUnplayed ? { opacity: 0.78, cursor: "default" } : undefined}
        aria-label={card.title}
      >
        {content}
      </div>
    );
  }

  return (
    <button
      type="button"
      className={classes.card}
      style={isUnplayed ? { opacity: 0.78, cursor: "default" } : undefined}
      onClick={onClick}
      aria-label={card.title}
    >
      {content}
    </button>
  );
}

function CardGrid({
  cards,
  eagerCount = 0,
  onScoreClick,
}: {
  cards: ExportCard[];
  eagerCount?: number;
  onScoreClick: Props["onScoreClick"];
}) {
  return (
    <div className={classes.cardGrid}>
      {cards.map((card, idx) => (
        <ExportScoreCard
          key={`${card.isNew ? "new" : "old"}-${card.musicId}-${card.type}-${card.chartIndex}`}
          card={card}
          eagerCover={idx < eagerCount}
          onClick={() => {
            if (card.score) {onScoreClick(card.score, card.ranking, card.isNew);}
          }}
        />
      ))}
    </div>
  );
}

export function Best50ExportStyleCardPreview({
  score,
  musicMap,
  chartMap,
}: Best50ExportStyleCardPreviewProps) {
  const card = buildCards(
    [score],
    score.isNew === true,
    musicMap,
    chartMap,
  )[0];
  if (!card) {return null;}

  return (
    <div className={classes.singleCardPreview}>
      <ExportScoreCard card={card} interactive={false} eagerCover />
    </div>
  );
}

const PLACEHOLDER_B15_COUNT = 4;
const PLACEHOLDER_B35_COUNT = 8;

function PlaceholderCardGrid({
  count,
  prefix,
}: {
  count: number;
  prefix: string;
}) {
  return (
    <div className={classes.cardGrid} aria-hidden="true">
      {Array.from({ length: count }, (_, idx) => (
        <div key={`${prefix}-placeholder-${idx}`} className={classes.placeholderCard}>
          <span className={classes.placeholderCover} />
          <span className={`${classes.placeholderLine} ${classes.placeholderTitle}`} />
          <span className={`${classes.placeholderLine} ${classes.placeholderScore}`} />
          <span className={`${classes.placeholderLine} ${classes.placeholderMeta}`} />
          <span className={`${classes.placeholderBadge} ${classes.placeholderBadgeA}`} />
          <span className={`${classes.placeholderBadge} ${classes.placeholderBadgeB}`} />
        </div>
      ))}
    </div>
  );
}

export function ScoreExportCardGrid({
  items,
  eagerCount = 12,
  onItemClick,
}: {
  items: ScoreExportCardEntry[];
  eagerCount?: number;
  onItemClick: (item: ScoreExportCardEntry, idx: number) => void;
}) {
  return (
    <div className={classes.view}>
      <div className={classes.cardGridAutoFill}>
        {items.map((item, idx) => (
          <ExportScoreCard
            key={item.key}
            card={{
              ranking: idx + 1,
              isNew: false,
              musicId: item.musicId,
              chartIndex: item.chartIndex,
              type: item.type,
              scoreText: item.scoreText,
              dxScoreText: item.dxScoreText,
              dxStar: item.dxStar,
              rating: item.rating,
              fc: item.fc,
              fs: item.fs,
              title: item.title,
              detailLevelText: item.detailLevelText,
              played: item.played,
            }}
            eagerCover={idx < eagerCount}
            interactive={item.played}
            onClick={() => onItemClick(item, idx)}
          />
        ))}
      </div>
    </div>
  );
}

export function Best50ExportStyleView({
  ratingSummary,
  musicMap,
  chartMap,
  onScoreClick,
}: Props) {
  const newCards = useMemo(
    () => buildCards(ratingSummary.newTop, true, musicMap, chartMap),
    [chartMap, musicMap, ratingSummary.newTop],
  );
  const oldCards = useMemo(
    () => buildCards(ratingSummary.oldTop, false, musicMap, chartMap),
    [chartMap, musicMap, ratingSummary.oldTop],
  );
  const isEmpty = newCards.length === 0 && oldCards.length === 0;

  return (
    <div className={classes.view}>
      <section className={classes.section}>
        <div className={classes.sectionHeader}>
          <div className={classes.sectionTitle}>现版本 Best 15</div>
          <div className={classes.sectionRating}>
            Rating: {ratingSummary.newSum.toFixed(0)}
          </div>
        </div>
        {isEmpty ? (
          <PlaceholderCardGrid count={PLACEHOLDER_B15_COUNT} prefix="b15" />
        ) : (
          <CardGrid
            cards={newCards}
            eagerCount={newCards.length}
            onScoreClick={onScoreClick}
          />
        )}
      </section>

      <section className={classes.section}>
        <div className={classes.sectionHeader}>
          <div className={classes.sectionTitle}>旧版本 Best 35</div>
          <div className={classes.sectionRating}>
            Rating: {ratingSummary.oldSum.toFixed(0)}
          </div>
        </div>
        {isEmpty ? (
          <PlaceholderCardGrid count={PLACEHOLDER_B35_COUNT} prefix="b35" />
        ) : (
          <CardGrid
            cards={oldCards}
            eagerCount={12}
            onScoreClick={onScoreClick}
          />
        )}
      </section>
    </div>
  );
}
