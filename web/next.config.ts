import { existsSync } from "node:fs";
import type { NextConfig } from "next";

// One .env at the repo root serves the CLI and the web app; web/.env files still override it.
if (existsSync("../.env")) process.loadEnvFile("../.env");

const config: NextConfig = {
  serverExternalPackages: ["pg"],
  // web/ has its own lockfile beside the backend's; pin the root so Next doesn't pick the parent.
  turbopack: { root: process.cwd() },
};

export default config;
