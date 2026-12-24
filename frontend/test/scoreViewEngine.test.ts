import assert from "node:assert/strict";
import test from "node:test";

import { normalizeScoreViewPlate } from "@maimai-score-hub/shared";
import { sanitizePostLoginRedirect } from "../src/utils/postLoginRedirect.ts";
import { buildScoreSearchIndex, ScoreSearchEngine } from "../src/utils/scoreSearch.ts";
import { applyScoreViewFilter, buildUnifiedChartRows } from "../src/utils/scoreViewEngine.ts";

test("sanitizePostLoginRedirect only allows internal /app paths", () => {
  assert.equal(sanitizePostLoginRedirect("/app/scores?tab=all&view=abc"), "/app/scores?tab=all&view=abc");
  assert.equal(sanitizePostLoginRedirect("/app"), "/app");
  assert.equal(sanitizePostLoginRedirect("https://evil.com"), null);
  assert.equal(sanitizePostLoginRedirect("//evil.com/app"), null);
  assert.equal(sanitizePostLoginRedirect("/login"), null);
  assert.equal(sanitizePostLoginRedirect("/app\\evil"), null);
});

test("ScoreSearchEngine resolves 白系 / 白潘 / 紫系 / 白ゆき / 白padora accurately", () => {
  const index = buildScoreSearchIndex([
    { musicId: "834", title: "PANDORA PARADOXXX", type: "STANDARD", aliases: ["潘", "潘多拉"] },
    { musicId: "11663", title: "系ぎて", type: "DX", aliases: ["系", "白系"] },
    { musicId: "587", title: "白ゆき", type: "STANDARD", aliases: ["白雪"] },
  ]);
  const engine = new ScoreSearchEngine(index);

  const baiXi = engine.resolveSongQueryWithDiffPrefix("白系");
  assert.deepEqual([...baiXi.musicIds], ["11663"]);
  assert.equal(baiXi.difficulty, "Re:Master");

  const baiPan = engine.resolveSongQueryWithDiffPrefix("白潘");
  assert.deepEqual([...baiPan.musicIds], ["834"]);
  assert.equal(baiPan.difficulty, "Re:Master");

  const ziXi = engine.resolveSongQueryWithDiffPrefix("紫系");
  assert.deepEqual([...ziXi.musicIds], ["11663"]);
  assert.equal(ziXi.difficulty, "Master");

  const shiroyuki = engine.resolveSongQueryWithDiffPrefix("白ゆき");
  assert.deepEqual([...shiroyuki.musicIds], ["587"]);
  assert.equal(shiroyuki.difficulty, null);

  const baiPadora = engine.resolveSongQueryWithDiffPrefix("白padora");
  assert.deepEqual([...baiPadora.musicIds], ["834"]);
  assert.equal(baiPadora.difficulty, "Re:Master");
});

test("applyScoreViewFilter handles plates, solo/collab charters, note counts, and reverse filters", () => {
  const musics = [
    {
      id: "834",
      title: "PANDORA PARADOXXX",
      type: "standard",
      version: "finale",
      category: "舞萌",
      bpm: 150,
      isNew: false,
      charts: [
        { level: "7+", detailLevel: 7.5, notes: { notes: [100, 10, 10, 5] }, charter: "-" },
        { level: "11", detailLevel: 11.0, notes: { notes: [200, 20, 20, 10] }, charter: "-" },
        { level: "13+", detailLevel: 13.7, notes: { notes: [400, 40, 40, 20] }, charter: "サファ太" },
        { level: "14+", detailLevel: 14.9, notes: { notes: [600, 50, 120, 90] }, charter: "Jack vs サファ太" },
        { level: "15", detailLevel: 15.0, notes: { notes: [900, 100, 200, 142] }, charter: "PANDORA PARADOXXX" },
      ],
    },
    {
      id: "11663",
      title: "系ぎて",
      type: "dx",
      version: "舞萌DX 2024",
      category: "舞萌",
      bpm: 88,
      isNew: false,
      charts: [
        { level: "7", detailLevel: 7.0, notes: { notes: [100, 10, 10, 10, 5] }, charter: "-" },
        { level: "10", detailLevel: 10.0, notes: { notes: [200, 20, 20, 20, 10] }, charter: "-" },
        { level: "13+", detailLevel: 13.8, notes: { notes: [400, 40, 40, 40, 20] }, charter: "サファ太" },
        { level: "14+", detailLevel: 14.7, notes: { notes: [700, 60, 150, 80, 110] }, charter: "サファ太 vs -ZONE- SaFaRi" },
      ],
    },
  ];
  const scores = [
    { musicId: "834", chartIndex: 3, type: "standard", score: "99.2034%", dxScore: "3296", rating: 300, fc: null, fs: null },
    { musicId: "834", chartIndex: 4, type: "standard", score: "97.2407%", dxScore: "3137", rating: 291, fc: null, fs: null },
    { musicId: "11663", chartIndex: 3, type: "dx", score: "99.9045%", dxScore: "3173", rating: 311, fc: null, fs: null },
  ];

  const rows = buildUnifiedChartRows(musics, scores);

  // 辉将确认 -> finale STANDARD Master only (< 100%)
  const huiConfirm = applyScoreViewFilter(rows, {
    plate: normalizeScoreViewPlate({ name: "辉将确认" }),
  });
  assert.deepEqual(
    huiConfirm.rows.map((r) => `${r.musicId}_${r.chartIndex}`),
    ["834_3"],
  );

  // 沙发太 solo only -> includes サファ太 vs -ZONE- SaFaRi, excludes Jack vs サファ太
  const soloSafata = applyScoreViewFilter(rows, {
    charterQueries: ["沙发太"],
    charterCollab: false,
  });
  assert.deepEqual(
    soloSafata.rows.map((r) => `${r.musicId}_${r.chartIndex}`),
    ["11663_3"],
  );

  // Break count >= 100 + reverse version exclude finale
  const highBreak = applyScoreViewFilter(rows, {
    breakCountMin: 100,
    excludeMusicVersions: ["finale"],
  });
  assert.deepEqual(
    highBreak.rows.map((r) => `${r.musicId}_${r.chartIndex}`),
    ["11663_3"],
  );
});

test("resolveArtistQuery handles CN artist aliases (飒飒酷热, 山茶花, tpz) and xi word boundaries", () => {
  const musics: MusicRow[] = [
    {
      id: "101",
      title: "トンデモワンダーズ",
      artist: "sasakure.UK",
      type: "DX",
      category: "niconico & VOCALOID",
      version: "舞萌DX 2022",
      charts: [{ cid: "c1", level: "14", detailLevel: 14.0, notes: [300, 50, 100, 50, 50] }],
    },
    {
      id: "102",
      title: "owl tree",
      artist: "owl＊tree Remixed by Camellia",
      type: "DX",
      category: "舞萌",
      version: "舞萌DX 2023",
      charts: [{ cid: "c2", level: "14+", detailLevel: 14.6, notes: [300, 50, 100, 50, 50] }],
    },
    {
      id: "103",
      title: "FREEDOM DiVE",
      artist: "xi",
      type: "STANDARD",
      category: "其他游戏",
      version: "finale",
      charts: [{ cid: "c3", level: "14+", detailLevel: 14.7, notes: [300, 50, 100, 50, 50] }],
    },
    {
      id: "104",
      title: "Just Be Friends",
      artist: "Dixie Flatline",
      type: "STANDARD",
      category: "niconico & VOCALOID",
      version: "maimai",
      charts: [{ cid: "c4", level: "12", detailLevel: 12.1, notes: [200, 50, 50, 0, 20] }],
    },
  ];
  const rows = buildUnifiedChartRows(musics, []);

  const sasa = applyScoreViewFilter(rows, { artistQuery: "飒飒酷热", includeUnplayed: true });
  assert.deepEqual(sasa.rows.map((r) => r.musicId), ["101"]);
  assert.equal(sasa.resolvedArtist?.canonical, "sasakure.UK");

  const camellia = applyScoreViewFilter(rows, { artistQuery: "山茶花", includeUnplayed: true });
  assert.deepEqual(camellia.rows.map((r) => r.musicId), ["102"]);
  assert.equal(camellia.resolvedArtist?.canonical, "かめりあ");

  const xiRes = applyScoreViewFilter(rows, { artistQuery: "xi", includeUnplayed: true });
  assert.deepEqual(xiRes.rows.map((r) => r.musicId), ["103"]); // Must NOT match Dixie Flatline
});
