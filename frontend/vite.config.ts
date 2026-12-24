import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath, URL } from "node:url";
import { iosSplashPlugin } from "./scripts/iosSplash.ts";

function localGameAssetsPlugin(): Plugin {
  const localAssetsRoot = fileURLToPath(
    new URL("./.cache/game-assets", import.meta.url),
  );
  const mimeByExt: Record<string, string> = {
    ".webp": "image/webp",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
  };
  return {
    name: "msh-local-game-assets",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use("/game-assets", (req, res, next) => {
        const rawPath = (req.url ?? "/").split("?", 1)[0];
        const decoded = decodeURIComponent(rawPath).replace(/^\/+/, "");
        const resolved = path.resolve(localAssetsRoot, decoded);
        if (
          !resolved.startsWith(localAssetsRoot) ||
          !fs.existsSync(resolved) ||
          !fs.statSync(resolved).isFile()
        ) {
          next();
          return;
        }
        const ext = path.extname(resolved).toLowerCase();
        res.setHeader("Content-Type", mimeByExt[ext] ?? "application/octet-stream");
        res.setHeader("Cache-Control", "public, max-age=3600");
        fs.createReadStream(resolved).pipe(res);
      });
    },
  };
}

function resolveAppVersion(): string {
  const fromEnv = (
    process.env.VITE_APP_VERSION ??
    process.env.GITHUB_SHA?.slice(0, 7) ??
    ""
  ).trim();
  if (fromEnv) {
    return fromEnv;
  }
  try {
    const sha = execSync("git rev-parse --short HEAD", {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (sha) {
      return sha;
    }
  } catch {
    // Fallback when building outside a git worktree.
  }
  return "dev";
}

const appVersion = resolveAppVersion();

const apiProxyTarget =
  process.env.FRONTEND_API_PROXY_TARGET ?? "http://127.0.0.1:9050";
const localScoreViewsTarget =
  process.env.FRONTEND_LOCAL_SCORE_VIEWS_TARGET?.trim() || "";
const apiProxyOrigin =
  /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/|$)/.test(apiProxyTarget)
    ? "http://localhost:3001"
    : "https://maiscorehub.bakapiano.com";
const cdnBaseUrl = (
  process.env.VITE_CDN_BASE_URL ?? "https://cdn.maiscorehub.bakapiano.com"
).replace(/\/+$/, "");

// https://vite.dev/config/
export default defineConfig(({ command }) => ({
  plugins: [react(), iosSplashPlugin({ cdnBaseUrl }), localGameAssetsPlugin()],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
  experimental:
    command === "build" && cdnBaseUrl
      ? {
          renderBuiltUrl(filename, { hostType }) {
            if (
              filename.startsWith("assets/") &&
              (hostType === "html" || hostType === "js" || hostType === "css")
            ) {
              return `${cdnBaseUrl}/${filename}`;
            }
            return { relative: true };
          },
        }
      : undefined,
  resolve: {
    alias: {
      "@maimai-score-hub/shared": fileURLToPath(
        new URL("../shared/src/index.ts", import.meta.url),
      ),
      // Avoid loading thousands of icon chunk files in Vite dev mode; let
      // Rollup tree-shake individual icon modules during production builds.
      ...(command === "serve"
        ? {
            "@tabler/icons-react":
              "@tabler/icons-react/dist/esm/icons/index.mjs",
          }
        : {}),
    },
  },
  build: {
    // QQ's embedded browser still reaches production with a Chrome 77 WebView.
    // Keep the entry bundle parseable there so users see the app instead of a
    // blank screen before React and frontend observability can start.
    target: "chrome77",
    cssCodeSplit: false,
    // Emit hidden sourcemaps (no //# sourceMappingURL comment in bundles).
    // Deploy scripts archive .map files locally and strip them from public webroot.
    sourcemap: "hidden",
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) {
            return undefined;
          }
          // Keep React + Mantine + Emotion + Router together in one stable
          // vendor chunk so Rollup never creates a circular init-order edge
          // between React CJS wrappers and Mantine hooks (e.g. useLayoutEffect).
          if (
            id.includes("node_modules/react/") ||
            id.includes("node_modules/react-dom/") ||
            id.includes("node_modules/react-router") ||
            id.includes("node_modules/scheduler/") ||
            id.includes("node_modules/@mantine/") ||
            id.includes("node_modules/@emotion/") ||
            id.includes("node_modules/@floating-ui/") ||
            id.includes("node_modules/@tabler/icons-react/")
          ) {
            return "vendor-ui";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 3001,
    host: "127.0.0.1",
    proxy: {
      "/stats/": {
        target: apiProxyTarget,
        changeOrigin: true,
        rewrite: (path) => "/api/v1" + path,
      },
      "/admin": {
        target: "http://127.0.0.1:3002",
        changeOrigin: true,
      },
      ...(localScoreViewsTarget
        ? {
            "/api/v1/me/score-views": {
              target: localScoreViewsTarget,
              changeOrigin: true,
            },
            "/api/v1/me/score-exports/custom-view": {
              target: localScoreViewsTarget,
              changeOrigin: true,
            },
          }
        : {}),
      "/api": {
        target: apiProxyTarget,
        changeOrigin: true,
        secure: true,
        headers: {
          Origin: apiProxyOrigin,
        },
      },
      "/maimai-mobile/img": {
        target: "https://maimai.wahlap.com",
        changeOrigin: true,
        secure: true,
      },
    },
  },
}));
