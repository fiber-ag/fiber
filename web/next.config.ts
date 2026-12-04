import type { NextConfig } from "next";

const config: NextConfig = {
  serverExternalPackages: ["pg"],
  // web/ has its own lockfile beside the backend's; pin the root so Next doesn't pick the parent.
  turbopack: { root: process.cwd() },
};

export default config;
