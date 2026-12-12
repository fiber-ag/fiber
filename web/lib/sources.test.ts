import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseSourceGroup, sourceGroup, type SourceGroup } from "./sources.ts";
import type { SourceKind } from "./types.ts";

// The registry is what `fiber seed` writes into the sources table, so these are the real rows.
const rows: { id: string; kind: SourceKind; about?: string }[] = JSON.parse(
  readFileSync(new URL("../../registry/sources.json", import.meta.url), "utf8"),
);

test("every registry source falls in its feed group", () => {
  const groups: Record<SourceGroup, string[]> = { crypto: [], macro: [], live: [], treasury: [], videos: [] };
  for (const r of rows) groups[sourceGroup({ kind: r.kind, about: r.about ?? null })].push(r.id);
  for (const g of Object.values(groups)) g.sort();
  assert.deepEqual(groups, {
    crypto: [
      "bankless-yt", "blockworks-yt", "bloomberg-economics", "bloomberg-markets", "businesswire", "coindesk", "coindesk-yt",
      "coingecko-news", "cointelegraph", "decrypt", "esma", "goldman-sachs-yt", "helius", "jupiter-yt", "lightspeed-yt",
      "marketwatch", "nikkei-asia", "prnewswire", "sec-8k", "sec-form4", "solana-foundation-yt", "theblock", "watcherguru", "wsj-markets",
    ],
    macro: ["bea", "bls-cpi", "bls-eci", "bls-empsit", "bls-jolts", "bls-ppi", "boe", "boj", "ecb-press", "fed-press", "fed-speeches", "sec-press"],
    live: [
      "bankless-live", "blockworks-live", "bloomberg-live", "bloomberg-live-channel", "bloomberg-podcasts", "cnbc-international",
      "coindesk-live", "fed-live", "yahoo-finance",
    ],
    treasury: ["coingecko-treasury"],
    videos: ["youtube-links"],
  });
});

test("source param accepts the groups and the old news/live values", () => {
  assert.deepEqual(
    ["crypto", "macro", "live", "treasury", "videos", "news", "stream", "bogus", null].map(parseSourceGroup),
    ["crypto", "macro", "live", "treasury", "videos", "crypto", "live", null, null],
  );
});
