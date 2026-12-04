import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { BRAND_LOGO_DATA_URI } from "../src/components/brandLogoDataUri.ts";

const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const faviconWebp = readFileSync(
  new URL("../public/favicon.webp", import.meta.url),
);

function readPngDimensions(fileUrl: URL): { width: number; height: number } {
  const buf = readFileSync(fileUrl);
  assert.equal(
    buf.subarray(0, 8).toString("hex"),
    "89504e470d0a1a0a",
    `expected PNG signature in ${fileUrl.pathname}`,
  );
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

test("inline boot splash logo and BrandLoader share the exact favicon.webp bytes", () => {
  const match = indexHtml.match(
    /<img\s+class="msh-boot-logo"\s+src="(data:image\/webp;base64,[^"]+)"/,
  );
  assert.ok(match, "expected inline data URI on #msh-boot-splash logo");
  assert.equal(match[1], BRAND_LOGO_DATA_URI);

  const raw = Buffer.from(
    BRAND_LOGO_DATA_URI.replace("data:image/webp;base64,", ""),
    "base64",
  );
  assert.deepEqual(raw, faviconWebp);
});

test("standalone PWA boot splash renders immediately without fade-in white flash", () => {
  assert.match(indexHtml, /<html[^>]+class="msh-booting"/);
  assert.match(indexHtml, /html\.msh-standalone\s+#msh-boot-splash\s*\{[^}]*animation:\s*none;[^}]*opacity:\s*1;/s);
  assert.match(
    indexHtml,
    /@media\s*\(display-mode:\s*standalone\)[\s\S]*?#msh-boot-splash\s*\{[^}]*animation:\s*none;[^}]*opacity:\s*1;/,
  );
});

test("every apple-touch-startup-image exists with matching PNG dimensions and light/dark pairs", () => {
  const linkRegex =
    /<link\s+rel="apple-touch-startup-image"\s+media="([^"]+)"\s+href="([^"]+)"\s*\/>/g;
  const entries = [...indexHtml.matchAll(linkRegex)];
  assert.ok(entries.length >= 20, "expected iOS startup images for iPhone and iPad");

  const schemesByViewport = new Map<string, Set<string>>();

  for (const [, media, href] of entries) {
    assert.ok(
      href.startsWith("/splash/apple-splash-"),
      `unexpected splash href: ${href}`,
    );
    const fileUrl = new URL(`../public${href}`, import.meta.url);
    assert.ok(existsSync(fileUrl), `missing splash asset: ${href}`);

    const widthMatch = media.match(/device-width:\s*(\d+)px/);
    const heightMatch = media.match(/device-height:\s*(\d+)px/);
    const dprMatch = media.match(/-webkit-device-pixel-ratio:\s*(\d+)/);
    const orientMatch = media.match(/orientation:\s*(portrait|landscape)/);
    const schemeMatch = media.match(/prefers-color-scheme:\s*(light|dark)/);

    assert.ok(
      widthMatch && heightMatch && dprMatch && orientMatch && schemeMatch,
      `incomplete media query: ${media}`,
    );

    const dw = Number(widthMatch[1]);
    const dh = Number(heightMatch[1]);
    const dpr = Number(dprMatch[1]);
    const orient = orientMatch[1];
    const scheme = schemeMatch[1];

    const expectedWidth = (orient === "portrait" ? dw : dh) * dpr;
    const expectedHeight = (orient === "portrait" ? dh : dw) * dpr;
    const actual = readPngDimensions(fileUrl);

    assert.deepEqual(
      actual,
      { width: expectedWidth, height: expectedHeight },
      `dimension mismatch for ${href}`,
    );

    const key = `${dw}x${dh}@${dpr}-${orient}`;
    const set = schemesByViewport.get(key) ?? new Set<string>();
    set.add(scheme);
    schemesByViewport.set(key, set);
  }

  for (const [viewport, schemes] of schemesByViewport) {
    assert.deepEqual(
      [...schemes].sort(),
      ["dark", "light"],
      `expected both light and dark startup images for ${viewport}`,
    );
  }
});
