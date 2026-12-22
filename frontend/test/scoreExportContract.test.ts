import assert from "node:assert/strict";
import test from "node:test";
import { ScoreHistoryExportQuerySchema } from "@maimai-score-hub/shared";

import {
  appendExportDeliveryUrl,
  buildHistoryScoreExportPath,
} from "../src/utils/scoreExportUrl.ts";

test("history score export URL built by frontend satisfies strict backend ScoreHistoryExportQuerySchema", () => {
  const basePath = buildHistoryScoreExportPath({
    selectedDay: "2026-12-22",
    start: 1797890400000,
    end: 1797976800000,
    timeZone: "Asia/Shanghai",
    dayStartHour: 6,
    keyChangesOnly: false,
  });
  const fullPath = appendExportDeliveryUrl(basePath);
  const parsedUrl = new URL(fullPath, "https://api.maiscorehub.bakapiano.com");
  const queryObj = Object.fromEntries(parsedUrl.searchParams.entries());

  const validated = ScoreHistoryExportQuerySchema.parse(queryObj);
  assert.equal(validated.date, "2026-12-22");
  assert.equal(validated.start, 1797890400000);
  assert.equal(validated.end, 1797976800000);
  assert.equal(validated.timeZone, "Asia/Shanghai");
  assert.equal(validated.dayStartHour, 6);
  assert.equal(validated.keyChangesOnly, false);
  assert.equal(validated.delivery, "url");
});

test("appendExportDeliveryUrl handles paths with and without existing query parameters", () => {
  assert.equal(
    appendExportDeliveryUrl("/me/score-exports/best50"),
    "/me/score-exports/best50?delivery=url",
  );
  assert.equal(
    appendExportDeliveryUrl("/me/score-exports/level?level=14%2B"),
    "/me/score-exports/level?level=14%2B&delivery=url",
  );
});
