import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  IOS_SPLASH_CONFIG,
  buildIosSplashAssets,
  computeIosSplashHash,
} from "../scripts/iosSplash.ts";

const FRONTEND_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test("computeIosSplashHash is deterministic and reacts to generator version or logo changes", async () => {
  const logo = await readFile(
    path.join(FRONTEND_ROOT, IOS_SPLASH_CONFIG.sourceImageRelativePath),
  );
  const hashA = computeIosSplashHash(logo, "2.0.0");
  const hashB = computeIosSplashHash(logo, "2.0.0");
  const hashVersionBump = computeIosSplashHash(logo, "2.1.0");
  const hashLogoChange = computeIosSplashHash(
    Buffer.concat([logo, Buffer.from([1])]),
    "2.0.0",
  );

  assert.equal(hashA.length, 8);
  assert.equal(hashA, hashB);
  assert.notEqual(hashA, hashVersionBump);
  assert.notEqual(hashA, hashLogoChange);
});

test("buildIosSplashAssets generates light/dark CDN-backed PNGs for modern iPhones and hits cache on rebuild", async () => {
  const cacheDir = await mkdtemp(path.join(tmpdir(), "msh-ios-splash-test-"));
  try {
    const cdnBaseUrl = "https://cdn.maiscorehub.bakapiano.com";
    const first = await buildIosSplashAssets({
      rootDir: FRONTEND_ROOT,
      cdnBaseUrl,
      cacheDir,
    });

    assert.equal(first.cacheHit, false);
    assert.ok(first.deviceCount >= 50, `expected >=50 Apple devices, got ${first.deviceCount}`);
    assert.ok(first.files.length >= 60, `expected >=60 splash PNGs, got ${first.files.length}`);
    assert.equal(first.links.length, first.files.length);

    const fileMap = new Map(first.files.map((f) => [f.fileName, f.buffer]));
    let lightCount = 0;
    let darkCount = 0;

    for (const link of first.links) {
      assert.equal(link.rel, "apple-touch-startup-image");
      assert.ok(
        link.href.startsWith(`${cdnBaseUrl}/assets/apple-splash-`),
        `unexpected href: ${link.href}`,
      );
      assert.ok(
        link.href.endsWith(`-${first.hash}.png`),
        `expected hash suffix -${first.hash}.png in ${link.href}`,
      );
      const fileName = link.href.slice(`${cdnBaseUrl}/assets/`.length);
      const buf = fileMap.get(fileName);
      assert.ok(buf, `missing emitted PNG for ${fileName}`);
      assert.deepEqual(
        buf.subarray(0, 8),
        PNG_MAGIC,
        `invalid PNG header for ${fileName}`,
      );

      if (link.media.includes("prefers-color-scheme: dark")) {
        darkCount += 1;
      } else {
        lightCount += 1;
      }
    }

    assert.equal(lightCount, darkCount, "expected balanced light and dark splash links");

    // Verify modern iPhone 16 Pro / 17 Pro (402x874@3x) and Pro Max (440x956@3x) are covered.
    const hasPro16Or17 = first.links.some(
      (link) =>
        link.media.includes("device-width: 402px") &&
        link.media.includes("device-height: 874px") &&
        link.media.includes("-webkit-device-pixel-ratio: 3") &&
        link.media.includes("orientation: portrait"),
    );
    const hasProMax16Or17 = first.links.some(
      (link) =>
        link.media.includes("device-width: 440px") &&
        link.media.includes("device-height: 956px") &&
        link.media.includes("-webkit-device-pixel-ratio: 3") &&
        link.media.includes("orientation: portrait"),
    );
    assert.ok(hasPro16Or17, "expected iPhone 16 Pro / 17 Pro splash screen media query");
    assert.ok(hasProMax16Or17, "expected iPhone 16 Pro Max / 17 Pro Max splash screen media query");

    // Second build with the same cacheDir should be a pure cache hit with relative href when cdnBaseUrl="".
    const second = await buildIosSplashAssets({
      rootDir: FRONTEND_ROOT,
      cdnBaseUrl: "",
      cacheDir,
    });
    assert.equal(second.cacheHit, true);
    assert.equal(second.hash, first.hash);
    assert.equal(second.files.length, first.files.length);
    assert.ok(
      second.links.every((link) => link.href.startsWith("/assets/apple-splash-")),
      "expected relative /assets/ href when cdnBaseUrl is empty",
    );
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});
