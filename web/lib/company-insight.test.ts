import assert from "node:assert/strict";
import { test } from "node:test";
import { boards, isCompany, lean, summarize } from "./company-insight.ts";

test("regulators, central banks, government bodies and law firms are not companies", () => {
  const out = [
    ["o:sec", "SEC"], ["o:federal-reserve", "Federal Reserve"], ["o:bank-of-england", "Bank of England"],
    ["o:ecb", "European Central Bank"], ["o:x", "U.S. Food and Drug Administration"], ["o:x", "Labor Department"],
    ["o:doj", "US Department of Justice"], ["o:x", "Bureau of Labor Statistics"], ["o:white-house", "White House"],
    ["o:x", "Pomerantz LLP"], ["o:x", "Rosen Law Firm"], ["o:x", "Faruqi & Faruqi, LLP"], ["o:hagens-berman", "Hagens Berman"],
  ];
  for (const [id, name] of out) assert.equal(isCompany({ id, name }), false, name);
  const kept = ["NVIDIA", "Bank of America", "Coinbase", "Solana Foundation", "CME Group", "Nasdaq", "Strategy", "Trump Media"];
  for (const name of kept) assert.equal(isCompany({ id: "o:x", name }), true, name);
});

test("a lean needs three sided claims and a clear margin", () => {
  assert.equal(lean({ bull: 2, bear: 0, neutral: 9 }), null);
  assert.equal(lean({ bull: 8, bear: 2, neutral: 0 }), "bullish");
  assert.equal(lean({ bull: 1, bear: 5, neutral: 0 }), "bearish");
  assert.equal(lean({ bull: 5, bear: 4, neutral: 0 }), "contested");
});

test("boards rank talk, share growth, bullish lean and contested debate", () => {
  const row = (id: string, d7: number, p7: number, bull = 0, bear = 0) => ({ id, d7, p7, bull, bear, neutral: 0 });
  const b = boards([row("big", 100, 100, 6, 5), row("hot", 30, 5, 9, 1), row("cold", 10, 40, 1, 6), row("quiet", 0, 0)]);
  assert.deepEqual(b.talked.map(r => r.id), ["big", "hot", "cold"]);
  assert.deepEqual(b.heating.map(r => r.id), ["hot"]);
  assert.equal(b.heating[0].heat.toFixed(2), ((30 / 140) / (5 / 145)).toFixed(2));
  assert.deepEqual(b.bullish.map(r => r.id), ["hot"]);
  assert.deepEqual(b.contested.map(r => r.id), ["big"]);
});

test("the summary names the week, the lean and the main story", () => {
  assert.equal(
    summarize({ name: "NVIDIA", d7: 113, people: 37, voices: ["Jensen Huang", "Yieldfield", "Tim Teter"], bull: 13, bear: 49, neutral: 16, story: { title: "SEC probes Nvidia accounting", claims: 14 } }),
    "113 claims this week from 37 people, led by Jensen Huang and Yieldfield. Opinions on NVIDIA lean bearish, 13 bullish to 49 bearish. The main story is “SEC probes Nvidia accounting” with 14 claims.",
  );
  assert.equal(
    summarize({ name: "NYSE", d7: 1, people: 0, voices: [], bull: 0, bear: 0, neutral: 0 }),
    "1 claim this week. Almost nobody has taken a side on NYSE yet.",
  );
});
