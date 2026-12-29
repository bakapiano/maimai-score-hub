import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { HtmlTagDescriptor, Plugin } from "vite";
import {
  AllAppleDeviceNames,
  combinePresetAndAppleSplashScreens,
} from "@vite-pwa/assets-generator/config";
import { instructions } from "@vite-pwa/assets-generator/api/instructions";

export const IOS_SPLASH_CONFIG = {
  lightBackground: "#ffffff",
  darkBackground: "#1a1b1e",
  padding: 0.75,
  sourceImageRelativePath: "public/ios-splash-logo.png",
  pngQuality: 90,
  pngCompressionLevel: 9,
  schemaVersion: 2,
} as const;

export type IosSplashLinkDescriptor = {
  rel: "apple-touch-startup-image";
  media: string;
  href: string;
};

export type IosSplashAssetFile = {
  fileName: string;
  buffer: Buffer;
};

export type IosSplashBuildResult = {
  hash: string;
  generatorVersion: string;
  deviceCount: number;
  cacheHit: boolean;
  links: IosSplashLinkDescriptor[];
  files: IosSplashAssetFile[];
};

const MAX_SHARP_CONCURRENCY = 6;

async function readGeneratorVersion(rootDir: string): Promise<string> {
  const pkgPath = path.join(
    rootDir,
    "node_modules",
    "@vite-pwa",
    "assets-generator",
    "package.json",
  );
  const raw = await readFile(pkgPath, "utf8");
  const parsed = JSON.parse(raw) as { version?: string };
  if (!parsed.version) {
    throw new Error(`Missing version in ${pkgPath}`);
  }
  return parsed.version;
}

export function computeIosSplashHash(
  logoBuffer: Buffer,
  generatorVersion: string,
): string {
  return createHash("sha256")
    .update(logoBuffer)
    .update("\0")
    .update(generatorVersion)
    .update("\0")
    .update(JSON.stringify(IOS_SPLASH_CONFIG))
    .digest("hex")
    .slice(0, 8);
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    const info = await stat(targetPath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function run(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index]);
    }
  }

  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    () => run(),
  );
  await Promise.all(runners);
  return results;
}

export async function buildIosSplashAssets(options: {
  rootDir: string;
  cdnBaseUrl: string;
  cacheDir?: string;
}): Promise<IosSplashBuildResult> {
  const logoPath = path.join(
    options.rootDir,
    IOS_SPLASH_CONFIG.sourceImageRelativePath,
  );
  const [logoBuffer, generatorVersion] = await Promise.all([
    readFile(logoPath),
    readGeneratorVersion(options.rootDir),
  ]);

  const hash = computeIosSplashHash(logoBuffer, generatorVersion);
  const normalizedCdn = options.cdnBaseUrl.replace(/\/+$/, "");
  const basePath = normalizedCdn ? `${normalizedCdn}/assets/` : "/assets/";

  const preset = combinePresetAndAppleSplashScreens(
    {
      transparent: { sizes: [], favicons: [] },
      maskable: { sizes: [] },
      apple: { sizes: [] },
    },
    {
      padding: IOS_SPLASH_CONFIG.padding,
      resizeOptions: {
        fit: "contain",
        background: IOS_SPLASH_CONFIG.lightBackground,
      },
      darkResizeOptions: {
        fit: "contain",
        background: IOS_SPLASH_CONFIG.darkBackground,
      },
      png: {
        compressionLevel: IOS_SPLASH_CONFIG.pngCompressionLevel,
        quality: IOS_SPLASH_CONFIG.pngQuality,
      },
      linkMediaOptions: {
        log: false,
        addMediaScreen: true,
        basePath,
        xhtml: false,
      },
      name: (landscape, size, dark) =>
        `apple-splash-${landscape ? "landscape" : "portrait"}-${dark ? "dark-" : ""}${size.width}x${size.height}-${hash}.png`,
    },
  );

  const built = await instructions({
    imageResolver: async () => logoBuffer,
    imageName: path.basename(logoPath),
    resolveSvgName: (name) => name,
    preset,
    htmlLinks: { xhtml: false, includeId: false },
    basePath,
  });

  const entries = Object.values(built.appleSplashScreen);
  const links: IosSplashLinkDescriptor[] = entries.map((entry) => {
    const linkObject = entry.linkObject;
    if (!linkObject) {
      throw new Error(`Missing HTML link descriptor for ${entry.name}`);
    }
    return {
      rel: "apple-touch-startup-image",
      media: linkObject.media ?? "",
      href: linkObject.href,
    };
  });

  const cacheRoot =
    options.cacheDir ??
    path.join(options.rootDir, "node_modules", ".cache", "msh-ios-splash");
  const versionCacheDir = path.join(cacheRoot, hash);

  const cacheChecks = await Promise.all(
    entries.map((entry) => fileExists(path.join(versionCacheDir, entry.name))),
  );
  const cacheHit = entries.length > 0 && cacheChecks.every(Boolean);

  let files: IosSplashAssetFile[];
  if (cacheHit) {
    files = await Promise.all(
      entries.map(async (entry) => ({
        fileName: entry.name,
        buffer: await readFile(path.join(versionCacheDir, entry.name)),
      })),
    );
  } else {
    await mkdir(versionCacheDir, { recursive: true });
    files = await mapWithConcurrency(
      entries,
      MAX_SHARP_CONCURRENCY,
      async (entry) => {
        const buffer = await entry.buffer();
        await writeFile(path.join(versionCacheDir, entry.name), buffer);
        return { fileName: entry.name, buffer };
      },
    );
  }

  return {
    hash,
    generatorVersion,
    deviceCount: AllAppleDeviceNames.length,
    cacheHit,
    links,
    files,
  };
}

export function iosSplashPlugin(options: { cdnBaseUrl: string }): Plugin {
  let rootDir = process.cwd();
  let buildPromise: Promise<IosSplashBuildResult> | null = null;

  return {
    name: "msh-ios-splash",
    apply: "build",
    configResolved(config) {
      rootDir = config.root;
    },
    buildStart() {
      buildPromise = buildIosSplashAssets({
        rootDir,
        cdnBaseUrl: options.cdnBaseUrl,
      });
    },
    async generateBundle() {
      const result = await (buildPromise ??
        buildIosSplashAssets({
          rootDir,
          cdnBaseUrl: options.cdnBaseUrl,
        }));
      for (const file of result.files) {
        this.emitFile({
          type: "asset",
          fileName: `assets/${file.fileName}`,
          source: file.buffer,
        });
      }
      this.info(
        `iOS splash screens ready: ${result.files.length} PNGs (${result.deviceCount} Apple devices, @vite-pwa/assets-generator@${result.generatorVersion}, hash=${result.hash}, cache=${result.cacheHit ? "hit" : "miss"})`,
      );
    },
    async transformIndexHtml() {
      const result = await (buildPromise ??
        buildIosSplashAssets({
          rootDir,
          cdnBaseUrl: options.cdnBaseUrl,
        }));
      return result.links.map<HtmlTagDescriptor>((link) => ({
        tag: "link",
        attrs: {
          rel: link.rel,
          media: link.media,
          href: link.href,
        },
        injectTo: "head",
      }));
    },
  };
}
