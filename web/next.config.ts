import type { NextConfig } from "next";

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
    ],
    minimumCacheTTL: 7 * 86_400,
  },
};

export default config;
