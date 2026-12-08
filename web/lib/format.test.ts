import assert from "node:assert/strict";
import { test } from "node:test";
import { filterParams, parseFilter } from "./filters.ts";
import { KIND_LABEL, entityHref, formatClock, idType, initials, mergeTurns, speakerFromQuote, streamSpeaker, streamStart, withStart, dayLabel, withoutSpeaker } from "./format.ts";

test("mergeTurns joins consecutive segments from the same speaker", () => {
  const turns = mergeTurns([
    { speaker: "S1", t0: 10.4, text: "Rates are" },
    { speaker: "S1", t0: 12, text: " on hold. " },
    { speaker: "S2", t0: 15.9, text: "Bitcoin is up." },
    { speaker: "S2", t0: 17, text: "   " },
    { speaker: "S1", t0: 20, text: "Thanks." },
    { speaker: null, t0: 22, text: "Music" },
    { speaker: null, t0: 23, text: "plays" },
  ]);
  assert.deepEqual(turns, [
    { speaker: "S1", name: null, t0: 10.4, text: "Rates are on hold." },
    { speaker: "S2", name: null, t0: 15.9, text: "Bitcoin is up." },
    { speaker: "S1", name: null, t0: 20, text: "Thanks." },
    { speaker: null, name: null, t0: 22, text: "Music plays" },
  ]);
});

test("mergeTurns names turns and joins two labels named as the same person", () => {
  const turns = mergeTurns(
    [
      { speaker: "S4", t0: 0, text: "Let's discuss with Moritz Kramer." },
      { speaker: "S11", t0: 5, text: "Thanks." },
      { speaker: "S12", t0: 9, text: "Rates stay high." },
      { speaker: "S4", t0: 14, text: "Absolutely." },
      { speaker: "S2", t0: 18, text: "Next." },
    ],
    { S4: "Stephen Carroll", S11: "Moritz Kramer", S12: "Moritz Kramer" },
  );
  assert.deepEqual(turns, [
    { speaker: "S4", name: "Stephen Carroll", t0: 0, text: "Let's discuss with Moritz Kramer." },
    { speaker: "S11", name: "Moritz Kramer", t0: 5, text: "Thanks. Rates stay high." },
    { speaker: "S4", name: "Stephen Carroll", t0: 14, text: "Absolutely." },
    { speaker: "S2", name: null, t0: 18, text: "Next." },
  ]);
});

test("streamSpeaker shows the transcript name with its role, else the registry person, else the label", () => {
  const kramer = { name: "Moritz Kramer", role: "Chief Economist at LBBW", entityId: null };
  assert.deepEqual(streamSpeaker("Bloomberg Live", "S11", kramer, null), {
    name: "Moritz Kramer", detail: "Chief Economist at LBBW", avatar: "MK", entityId: null, said: true, role: "Chief Economist at LBBW",
  });
  assert.deepEqual(streamSpeaker("Bloomberg Live", "S4", { name: "Stephen", role: null, entityId: null }, null), {
    name: "Stephen", detail: "Bloomberg Live · S4", avatar: "ST", entityId: null, said: true, role: null,
  });
  assert.deepEqual(
    streamSpeaker("Bloomberg Live", "S2", { name: "Michael Saylor", role: null, entityId: "p:michael-saylor" }, { id: "p:michael-saylor", name: "Michael Saylor" }),
    { name: "Michael Saylor", detail: "Bloomberg Live · S2", avatar: "MS", entityId: "p:michael-saylor", said: true, role: null },
  );
  assert.deepEqual(streamSpeaker("Bloomberg Live", "S2", null, { id: "p:michael-saylor", name: "Michael Saylor" }), {
    name: "Michael Saylor", detail: "Bloomberg Live · S2", avatar: "MS", entityId: "p:michael-saylor", said: true, role: null,
  });
  assert.deepEqual(streamSpeaker("Bloomberg Live", "S2", null, null), {
    name: "Bloomberg Live · S2", detail: "Live stream", avatar: "S2", entityId: null, said: false, role: null,
  });
  assert.deepEqual(streamSpeaker("Bloomberg Live", null, null, null), {
    name: "Bloomberg Live", detail: "Live stream", avatar: "BL", entityId: null, said: false, role: null,
  });
});

const body = [
  "[00:00 S1] did, and Putin wants to take advantage there.",
  "[00:02 S2] Compared to the start of the war, Russia has   significantly increased missile attacks.",
  "[01:05 S3] We’re raising the target to $150,000 by year end.",
  "[02:10] Untagged line about ETF flows reaching $1 billion.",
].join("\n");

test("speakerFromQuote finds the line containing the quote, ignoring case, spacing and curly quotes", () => {
  assert.deepEqual(speakerFromQuote(body, "russia has significantly INCREASED missile attacks"), { speaker: "S2", offset: 2 });
  assert.deepEqual(speakerFromQuote(body, "we're raising the target to $150,000"), { speaker: "S3", offset: 65 });
});

test("speakerFromQuote falls back to the opening words when a quote spans lines", () => {
  assert.deepEqual(
    speakerFromQuote(body, "Compared to the start of the war, Russia has significantly increased missile attacks. We're raising"),
    { speaker: "S2", offset: 2 },
  );
});

test("speakerFromQuote returns a null speaker for untagged lines and null when nothing matches", () => {
  assert.deepEqual(speakerFromQuote(body, "ETF flows reaching $1 billion"), { speaker: null, offset: 130 });
  assert.equal(speakerFromQuote(body, "nothing like this was said"), null);
  assert.equal(speakerFromQuote("plain body without tags", "plain body"), null);
});

test("KIND_LABEL maps every kind to its tag label", () => {
  assert.deepEqual(KIND_LABEL, {
    announcement: "Announcement",
    metric: "Metric",
    roadmap: "Roadmap",
    opinion: "Opinion",
    fact: "Fact",
  });
});

test("formatClock renders mm:ss, and h:mm:ss past an hour", () => {
  assert.equal(formatClock(0), "00:00");
  assert.equal(formatClock(236.38), "03:56");
  assert.equal(formatClock(599.99), "09:59");
  assert.equal(formatClock(3723), "1:02:03");
  assert.equal(formatClock(-5), "00:00");
});

test("stream start offsets are read from and written to the t param", () => {
  assert.equal(streamStart("https://www.youtube.com/watch?v=QB5BNdBFujE&t=90"), 90);
  assert.equal(streamStart("https://www.youtube.com/watch?v=QB5BNdBFujE"), 0);
  assert.equal(withStart("https://www.youtube.com/watch?v=QB5BNdBFujE&t=90", 92.7), "https://www.youtube.com/watch?v=QB5BNdBFujE&t=92");
  assert.equal(withStart("https://www.youtube.com/watch?v=abc", 5), "https://www.youtube.com/watch?v=abc&t=5");
});

test("entity links encode the colon in ids and route by type", () => {
  assert.equal(entityHref({ id: "p:michael-saylor", type: "person" }), "/people/p%3Amichael-saylor");
  assert.equal(entityHref({ id: "cg:bitcoin", type: "asset" }), "/companies/cg%3Abitcoin");
  assert.equal(initials("Michael Saylor"), "MS");
  assert.equal(initials("The Block"), "TB");
  assert.equal(initials("Bitcoin"), "BI");
});

test("parseFilter maps URL params to a filter and drops unknown values", () => {
  assert.deepEqual(parseFilter(new URLSearchParams("kind=metric&major=1&source=macro&all=1&unlabelled=1&q=%20bitcoin%20")), {
    kind: "metric", major: true, source: "macro", all: true, unlabelled: true, q: "bitcoin",
  });
  assert.deepEqual(parseFilter({ kind: "bogus", major: "yes", source: "news", all: "true", q: "  " }), {
    kind: null, major: false, source: "crypto", all: false, unlabelled: false, q: null,
  });
});

test("filterParams writes back what parseFilter reads", () => {
  const f = parseFilter(new URLSearchParams("q=etf&kind=fact&source=treasury&all=1"));
  assert.equal(filterParams(f).toString(), "q=etf&kind=fact&source=treasury&all=1");
  assert.deepEqual(parseFilter(filterParams(f)), f);
});

test("registry id prefixes map to entity types", () => {
  assert.deepEqual(["p:elon-musk", "o:strategy", "cg:bitcoin"].map(idType), ["person", "org", "asset"]);
});

test("dayLabel names today and yesterday, then weekday and date, with the year only when it differs", () => {
  const now = new Date(2026, 11, 5, 9, 0).getTime();
  assert.equal(dayLabel(new Date(2026, 11, 5, 0, 1).toISOString(), now), "Today");
  assert.equal(dayLabel(new Date(2026, 11, 4, 23, 59).toISOString(), now), "Yesterday");
  assert.equal(dayLabel(new Date(2026, 11, 3, 12).toISOString(), now), "Thu, Dec 3");
  assert.equal(dayLabel(new Date(2025, 11, 31, 12).toISOString(), now), "Wed, Dec 31, 2025");
});

test("CoinGecko News articles show the outlet behind them", async () => {
  const { sourceName } = await import("./format.ts");
  assert.equal(sourceName("coingecko-news", "https://cryptobriefing.com/some-story/"), "Crypto Briefing");
  assert.equal(sourceName("coingecko-news", "https://en.coin-turk.com/x"), "Coin-Turk");
  assert.equal(sourceName("coingecko-news", "https://www.newoutlet.io/x"), "newoutlet.io");
  assert.equal(sourceName("coingecko-news"), "CoinGecko News");
  assert.equal(sourceName("decrypt", "https://decrypt.co/x"), "Decrypt");
});

test("withoutSpeaker drops the speaker's own reporting lead and nothing else", () => {
  const moulin = "ECB Governing Council member Emmanuel Moulin says the ECB will probably need to raise its policy rate.";
  assert.equal(withoutSpeaker(moulin, "Emmanuel Moulin"), "The ECB will probably need to raise its policy rate.");
  assert.equal(withoutSpeaker("Powell said that the Fed will cut in December.", "Jerome Powell"), "The Fed will cut in December.");
  assert.equal(withoutSpeaker("Crypto Michael predicts a major XRP rally.", "Crypto Michael"), "Crypto Michael predicts a major XRP rally.");
  assert.equal(withoutSpeaker("Elon Musk says Bitcoin is safe.", "Michael Saylor"), "Elon Musk says Bitcoin is safe.");
  assert.equal(withoutSpeaker("Bitcoin rebounded 16% to $47,267.", null), "Bitcoin rebounded 16% to $47,267.");
  assert.equal(withoutSpeaker("Binance says, without detail, it paid.", "Binance"), "Binance says, without detail, it paid.");
});
