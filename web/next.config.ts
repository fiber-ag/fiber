import { existsSync } from "node:fs";
import type { NextConfig } from "next";

// One .env at the repo root serves the CLI and the web app; web/.env files still override it.
if (existsSync("../.env")) process.loadEnvFile("../.env");

const config: NextConfig = {
  serverExternalPackages: ["pg"],
  // web/ has its own lockfile beside the backend's; pin the root so Next doesn't pick the parent.
  turbopack: { root: process.cwd() },
  // Entity photos and logos are proxied and cached here rather than hotlinked:
  // a page of direct requests to Wikimedia gets throttled and shows broken images.
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "commons.wikimedia.org", pathname: "/wiki/Special:FilePath/**" },
      { protocol: "https", hostname: "coin-images.coingecko.com" },
      { protocol: "https", hostname: "www.google.com", pathname: "/s2/favicons" },
      { protocol: "https", hostname: "unavatar.io", pathname: "/x/**" },
    ],
    minimumCacheTTL: 7 * 86_400,
  },
};

export default config;
