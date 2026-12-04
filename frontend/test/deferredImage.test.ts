import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_IMAGE_PLACEHOLDER,
  SOFT_LOADING_PLACEHOLDER,
  clearLoadedImageSrcCache,
  isImageSrcLoaded,
  markImageSrcLoaded,
} from "../src/utils/deferredImage.ts";

test("loaded image cache remembers previously loaded cover URLs", () => {
  clearLoadedImageSrcCache();
  assert.equal(isImageSrcLoaded("/covers/1001.jpg"), false);
  assert.equal(isImageSrcLoaded(null), false);
  assert.equal(isImageSrcLoaded(undefined), false);

  markImageSrcLoaded("/covers/1001.jpg");
  assert.equal(isImageSrcLoaded("/covers/1001.jpg"), true);
  assert.equal(isImageSrcLoaded("/covers/1002.jpg"), false);

  clearLoadedImageSrcCache();
  assert.equal(isImageSrcLoaded("/covers/1001.jpg"), false);
});

test("placeholders use soft neutral fills instead of dark charcoal blocks", () => {
  assert.doesNotMatch(SOFT_LOADING_PLACEHOLDER, /#222931|#1f2937/i);
  assert.doesNotMatch(DEFAULT_IMAGE_PLACEHOLDER, /#222931|#1f2937/i);
  assert.match(SOFT_LOADING_PLACEHOLDER, /rgba\(128,128,128/);
});
