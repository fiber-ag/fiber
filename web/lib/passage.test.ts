import assert from "node:assert/strict";
import { test } from "node:test";
import { isPublicDomain, markQuote, passage, quoteParagraph } from "./passage.ts";

const text = ["Para zero about markets.", "Para one: Fortune 500 companies aren’t driving the AI boom, JPMorgan warns.", "Para two follows.", "Para three.", "Para four.", "Para five ends it."].join("\n\n");

test("quoteParagraph finds the verbatim paragraph, folding curly quotes and case", () => {
  assert.equal(quoteParagraph(text.split("\n\n"), "fortune 500 companies aren't driving the AI boom"), 1);
});

test("quoteParagraph falls back to word overlap, and gives up below the threshold", () => {
  const paras = ["The central bank held rates steady on Tuesday.", "Officials signalled two more hikes before spring."];
  assert.equal(quoteParagraph(paras, "officials signaled two more rate hikes before spring"), 1);
  assert.equal(quoteParagraph(paras, "nothing in common here"), null);
});

test("passage keeps two paragraphs either side of the quote, or everything when full", () => {
  const p = passage(text, "JPMorgan warns", { full: false });
  assert.equal(p.paragraphs.length, 4);
  assert.equal(p.hit, 1);
  assert.equal(p.complete, false);
  assert.deepEqual(passage(text, "JPMorgan warns", { full: true }), { paragraphs: text.split("\n\n"), hit: 1, complete: true });
});

test("passage shows the opening when the quote cannot be placed", () => {
  assert.deepEqual(passage(text, "zzzz qqqq", { full: false }), { paragraphs: text.split("\n\n").slice(0, 3), hit: null, complete: false });
});

test("markQuote splits around the verbatim quote and leaves other text whole", () => {
  assert.deepEqual(markQuote("He said “rates will rise” today.", '"rates will rise"'), [
    { text: "He said ", mark: false },
    { text: "“rates will rise”", mark: true },
    { text: " today.", mark: false },
  ]);
  assert.deepEqual(markQuote("No match here.", "elsewhere"), [{ text: "No match here.", mark: false }]);
});

test("only .gov sources count as public domain", () => {
  assert.equal(isPublicDomain("https://www.sec.gov/newsroom/x"), true);
  assert.equal(isPublicDomain("https://www.marketwatch.com/story/x"), false);
  assert.equal(isPublicDomain("not a url"), false);
});
