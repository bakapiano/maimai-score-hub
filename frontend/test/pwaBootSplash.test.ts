import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BRAND_LOGO_DATA_URI } from "../src/components/brandLogoDataUri.ts";

const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const faviconWebp = readFileSync(
  new URL("../public/favicon.webp", import.meta.url),
);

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
  assert.match(indexHtml, /<meta\s+name="color-scheme"\s+content="light dark"\s*\/>/);
  assert.match(
    indexHtml,
    /html\.msh-standalone\s+#msh-boot-splash\s*\{[^}]*animation:\s*none;[^}]*opacity:\s*1;/s,
  );
  assert.match(
    indexHtml,
    /@media\s*\(display-mode:\s*standalone\)[\s\S]*?#msh-boot-splash\s*\{[^}]*animation:\s*none;[^}]*opacity:\s*1;/,
  );
});

test("index.html includes CDN entry asset origin fallback, RUM beacon telemetry, and retry UI", () => {
  assert.match(
    indexHtml,
    /https:\/\/cdn\.maiscorehub\.bakapiano\.com\/assets\//,
  );
  assert.match(indexHtml, /cdn_boot_asset_fallback/);
  assert.match(indexHtml, /\/api\/v1\/observability\/rum/);
  assert.match(indexHtml, /页面资源加载失败/);
  assert.match(indexHtml, /刷新重试/);
});
