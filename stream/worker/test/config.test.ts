import { expect, test } from "vitest";

import { attachment, loadConfig } from "../src/config";

const base = { PG_HOST: "h", PG_DATABASE: "d", PG_USER: "u", PG_PASSWORD: "p", API_SHARED_SECRET: "s" };

test("empty or blank values count as unset and take the defaults", () => {
  const c = loadConfig({ ...base, FIBER_URL: "", BOX_INGEST_TOKEN: "  ", BOX_ID: "", GIT_SHA: " ", MAX_SLOTS: "" });
  expect(c).toMatchObject({ BOX_ID: "monash", GIT_SHA: "dev", MAX_SLOTS: 3 });
  expect(c.FIBER_URL).toBeUndefined();
  expect(c.BOX_INGEST_TOKEN).toBeUndefined();
});

test("set values are kept", () => {
  const c = loadConfig({ ...base, FIBER_URL: "https://fiber.example", BOX_INGEST_TOKEN: "t", BOX_ID: "b1", GIT_SHA: "abc", MAX_SLOTS: "5" });
  expect(c).toMatchObject({ FIBER_URL: "https://fiber.example", BOX_INGEST_TOKEN: "t", BOX_ID: "b1", GIT_SHA: "abc", MAX_SLOTS: 5 });
});

test("a malformed FIBER_URL is still refused", () => {
  expect(() => loadConfig({ ...base, FIBER_URL: "nope" })).toThrow(/FIBER_URL/);
});

test("attachment says which of the two settings is missing", () => {
  const of = (env: Record<string, string>) => attachment(loadConfig({ ...base, ...env }));
  expect(of({ FIBER_URL: "", BOX_INGEST_TOKEN: "" })).toEqual({ attached: false, missing: ["FIBER_URL", "BOX_INGEST_TOKEN"] });
  expect(of({ FIBER_URL: "https://f.example", BOX_INGEST_TOKEN: "" })).toEqual({ attached: false, missing: ["BOX_INGEST_TOKEN"] });
  expect(of({ FIBER_URL: "", BOX_INGEST_TOKEN: "t" })).toEqual({ attached: false, missing: ["FIBER_URL"] });
  expect(of({ FIBER_URL: "https://f.example", BOX_INGEST_TOKEN: "t" })).toEqual({ attached: true, missing: [] });
});
