import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  getCompletedPlateTileBadge,
  getUncompletedScoreLabel,
  getUncompletedStatusBadge,
  isPlateEntryCompleted,
} from "../src/components/PlateGridView.model.ts";
import {
  getAvailablePlansForVersion,
  VERSION_VISUAL_META,
} from "../src/constants/plateAssets.ts";
import { buildDifficultyBreakdown } from "../src/pages/score/versionScores.model.ts";
import type { MusicRow } from "../src/types/music.ts";

describe("PlateGridView model & version plate metadata", () => {
  it("evaluates completion accurately across bazhe/jiang/ji/shen/wuwu", () => {
    const score = { score: "100.5200%", fc: "ap+", fs: "fdx" };
    assert.equal(isPlateEntryCompleted({ score }, "bazhe"), true);
    assert.equal(isPlateEntryCompleted({ score }, "jiang"), true);
    assert.equal(isPlateEntryCompleted({ score }, "ji"), true);
    assert.equal(isPlateEntryCompleted({ score }, "shen"), true);
    assert.equal(isPlateEntryCompleted({ score }, "wuwu"), true);

    const partial = { score: "99.6400%", fc: "fc+", fs: "fs+" };
    assert.equal(isPlateEntryCompleted({ score: partial }, "bazhe"), true);
    assert.equal(isPlateEntryCompleted({ score: partial }, "jiang"), false);
    assert.equal(isPlateEntryCompleted({ score: partial }, "ji"), true);
    assert.equal(isPlateEntryCompleted({ score: partial }, "shen"), false);
    assert.equal(isPlateEntryCompleted({ score: partial }, "wuwu"), false);
  });

  it("upgrades completed tile badges when player exceeds target tier", () => {
    const sss = getCompletedPlateTileBadge(
      { score: { score: "100.1200%", fc: null, fs: null } },
      "jiang",
    );
    assert.equal(sss?.alt, "SSS");
    assert.equal(sss?.exceeded, false);

    const sssp = getCompletedPlateTileBadge(
      { score: { score: "100.6800%", fc: null, fs: null } },
      "jiang",
    );
    assert.equal(sssp?.alt, "SSS+");
    assert.equal(sssp?.exceeded, true);

    const apInJi = getCompletedPlateTileBadge(
      { score: { score: "100.8000%", fc: "ap+", fs: null } },
      "ji",
    );
    assert.equal(apInJi?.alt, "AP+");
    assert.equal(apInJi?.exceeded, true);

    const fdxp = getCompletedPlateTileBadge(
      { score: { score: "100.0000%", fc: null, fs: "fsdp" } },
      "wuwu",
    );
    assert.equal(fdxp?.alt, "FDX+");
    assert.equal(fdxp?.exceeded, true);
  });

  it("shows exact percentage for uncompleted rate plans and FC/FS icons for uncompleted lamp plans", () => {
    const entry = { score: { score: "99.6412%", fc: "fc+", fs: "fs+" } };
    assert.equal(getUncompletedScoreLabel(entry, "jiang"), "99.64%");
    assert.equal(getUncompletedScoreLabel(entry, "shen"), null);

    const shenPartial = getUncompletedStatusBadge(entry, "shen");
    assert.equal(shenPartial?.alt, "FC+");
    assert.equal(getUncompletedStatusBadge(entry, "jiang"), null);

    const wuwuPartial = getUncompletedStatusBadge(entry, "wuwu");
    assert.equal(wuwuPartial?.alt, "FS+");

    const empty = { score: { score: "98.0000%", fc: null, fs: null } };
    assert.equal(getUncompletedStatusBadge(empty, "shen"), null);
    assert.equal(getUncompletedStatusBadge(empty, "wuwu"), null);
  });

  it("orders difficulty breakdown descending from MAS/Re:M down to BAS", () => {
    const mockMusic = { id: "1", title: "Test", type: "dx", charts: [] } as MusicRow;
    const entries = [0, 1, 2, 3, 4].map((chartIndex) => ({
      music: mockMusic,
      chart: {},
      chartIndex,
      score: chartIndex >= 3 ? { musicId: "1", chartIndex, type: "dx", score: "100.5%" } : undefined,
    }));

    const standard = buildDifficultyBreakdown("舞萌DX 2025", entries, "jiang");
    assert.deepEqual(
      standard.map((d) => [d.label, d.completed, d.total]),
      [
        ["MAS", 1, 1],
        ["其他", 0, 3],
      ],
    );

    const mai = buildDifficultyBreakdown("__mai__", entries, "jiang");
    assert.deepEqual(
      mai.map((d) => [d.label, d.completed, d.total]),
      [
        ["Re:M", 1, 1],
        ["MAS", 1, 1],
        ["其他", 0, 3],
      ],
    );
  });

  it("exposes correct plate availability and merged CN dual-plate definitions", () => {
    assert.deepEqual(getAvailablePlansForVersion("maimai"), ["ji", "shen", "wuwu"]);
    assert.deepEqual(getAvailablePlansForVersion("__mai__"), [
      "bazhe",
      "jiang",
      "ji",
      "shen",
      "wuwu",
    ]);
    assert.equal(VERSION_VISUAL_META["舞萌DX 2023"].series.length, 2);
    assert.equal(VERSION_VISUAL_META["舞萌DX 2024"].series.length, 2);
    assert.equal(VERSION_VISUAL_META["finale"].logoId, 19900);
    assert.equal(VERSION_VISUAL_META["maimai"].logoId, 10000);
  });
});
