import assert from "node:assert/strict";
import test from "node:test";

import { alignImageFilenameWithMime } from "../src/utils/downloadFilename.ts";

test("alignImageFilenameWithMime rewrites extension to match image MIME type", () => {
  assert.equal(
    alignImageFilenameWithMime("best50.png", "image/jpeg"),
    "best50.jpg",
  );
  assert.equal(
    alignImageFilenameWithMime("level-13+.png", "image/jpeg; charset=binary"),
    "level-13+.jpg",
  );
  assert.equal(
    alignImageFilenameWithMime("best50.jpg", "image/png"),
    "best50.png",
  );
  assert.equal(
    alignImageFilenameWithMime("version-prism-jiang", "image/jpeg"),
    "version-prism-jiang.jpg",
  );
  assert.equal(
    alignImageFilenameWithMime("scores.json", "application/json"),
    "scores.json",
  );
  assert.equal(alignImageFilenameWithMime("best50.png", ""), "best50.png");
});
