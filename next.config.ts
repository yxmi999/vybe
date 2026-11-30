import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";

// Desktop build (desktop/build.mjs sets VYBE_DESKTOP_BUILD=1): a self-contained
// "standalone" server the Electron app runs locally. Its node_modules are
// traced, so the ffmpeg / yt-dlp binaries (spawned, never require()d) must be
// pulled in explicitly. The web/cloud build is unaffected.
const desktopBuild = process.env.VYBE_DESKTOP_BUILD === "1";

const nextConfig: NextConfig = {
  ...(desktopBuild ? { output: "standalone" as const } : {}),
  // Allow other devices on the LAN (e.g. your phone) to load Next.js dev
  // resources. Without this, Next 16 blocks /_next/* + HMR from non-localhost
  // origins, so the page renders but never hydrates and nothing is clickable.
  allowedDevOrigins: ["192.168.100.77", "192.168.100.*", "192.168.*.*"],
  // Rendering reads the bundled video fonts from disk (process.cwd()/
  // public). On serverless hosts public/ is served from the CDN and is NOT in
  // the function bundle unless traced in explicitly — without this, exports
  // would silently fall back to no font / no watermark in production.
  outputFileTracingIncludes: {
    "/api/**/*": [
      "./public/fonts/**/*",
      "./public/sfx/**/*", // built-in sound effects mixed in by the renderer
      ...(desktopBuild ? [
        "./node_modules/@ffmpeg-installer/win32-x64/**/*",
        "./node_modules/yt-dlp-exec/bin/**/*",
      ] : []),
    ],
  },
  // Code that reads files relative to process.cwd() makes the tracer pull in
  // the whole project; keep every server bundle (web and desktop) to what the
  // server needs — and never the developer's own clips, DB or env files.
  // Each Vercel deployment's functions count against Function Storage.
  // These globs also match INSIDE traced packages: "./src/**" stripped
  // node_modules/yt-dlp-exec/src (its main entry), so every route that
  // imports it crashed on Vercel. Never list a folder name packages use for
  // runtime code (src, lib, dist, scripts…).
  outputFileTracingExcludes: {
    "*": [
      "./public/uploads/**", "./desktop/**", "./docs/**",
      "./*.md", "./vybe.db*", "./.env*", "./**/.env", "./.git/**", "./.claude/**",
      "./tsconfig.tsbuildinfo", "./package-lock.json",
    ],
  },
  serverExternalPackages: [
    "yt-dlp-exec",
    "@ffmpeg-installer/ffmpeg",
    "fluent-ffmpeg",
    "@ffmpeg-installer/win32-x64",
    "@ffmpeg-installer/linux-x64",
  ],
  experimental: {
    serverActions: {
      bodySizeLimit: "500mb",
    },
    proxyClientMaxBodySize: "500mb",
  },
};

// Local dev only. This project lives on a spinning hard drive (D:), which also
// holds the Windows pagefile. Turbopack's on-disk dev cache (on by default in
// Next 16) spent ~96 s hammering that disk after the first page compile, and
// once RAM ran short Windows had to page to the same busy disk, so the whole
// PC froze. Skipping the disk cache and capping Turbopack's memory keeps a
// heavy compile from taking the machine down. Builds (Vercel) are unaffected.
const DEV_MEMORY_LIMIT_GB = Number(process.env.TURBOPACK_MEMORY_LIMIT_GB) || 4;

export default function config(phase: string): NextConfig {
  if (phase !== PHASE_DEVELOPMENT_SERVER) return nextConfig;
  return {
    ...nextConfig,
    experimental: {
      ...nextConfig.experimental,
      turbopackFileSystemCacheForDev: false,
      turbopackMemoryLimit: DEV_MEMORY_LIMIT_GB * 1024 ** 3,
    },
  };
}
