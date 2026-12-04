import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  STANDALONE_DISPLAY_MODE_QUERY,
  isStandalone,
} from "../src/providers/pwaInstallContext.ts";

const manifestJson = JSON.parse(
  readFileSync(
    new URL("../public/manifest.webmanifest", import.meta.url),
    "utf8",
  ),
) as {
  display?: string;
  display_override?: string[];
  theme_color?: string;
};

const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const indexCss = readFileSync(
  new URL("../src/index.css", import.meta.url),
  "utf8",
);

test("manifest enables desktop window-controls-overlay with standalone fallback", () => {
  assert.equal(manifestJson.display, "standalone");
  assert.deepEqual(manifestJson.display_override, [
    "window-controls-overlay",
    "standalone",
  ]);
  assert.equal(manifestJson.theme_color, "#ffffff");
});

test("boot splash and install detection recognize window-controls-overlay mode", () => {
  assert.match(indexHtml, /\(display-mode:\s*window-controls-overlay\)/);
  assert.match(
    STANDALONE_DISPLAY_MODE_QUERY,
    /\(display-mode:\s*window-controls-overlay\)/,
  );

  const originalWindow = globalThis.window;
  const originalNavigator = globalThis.navigator;
  try {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        matchMedia: (query: string) => ({
          matches: query.includes("window-controls-overlay"),
        }),
      },
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {},
    });
    assert.equal(isStandalone(), true);
  } finally {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
    });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: originalNavigator,
    });
  }
});

test("index.css adapts header height, safe titlebar insets, and drag regions for WCO", () => {
  assert.match(indexCss, /@media\s*\(display-mode:\s*window-controls-overlay\)/);
  assert.match(indexCss, /env\(titlebar-area-height,\s*40px\)/);
  assert.match(indexCss, /env\(titlebar-area-x,\s*0px\)/);
  assert.match(indexCss, /env\(titlebar-area-width,\s*100vw\)/);
  assert.match(indexCss, /-webkit-app-region:\s*drag;/);
  assert.match(indexCss, /-webkit-app-region:\s*no-drag;/);
});
