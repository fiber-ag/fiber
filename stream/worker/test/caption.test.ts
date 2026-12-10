import { afterAll, expect, test } from "vitest";

import { fakeLlm } from "../src/agents/__fakes__/fake-llm";
import { readCaption } from "../src/agents/caption";
import { loadPrompt } from "../src/agents/prompts/registry";
import { closePool } from "../src/db";
import * as captions from "../src/repositories/captions";
import * as sessions from "../src/repositories/sessions";
import { inRollback } from "./db";

afterAll(closePool);

const prompt = loadPrompt("caption", "v1");

async function seed(tx: Parameters<typeof sessions.create>[0], ocrText: string) {
  const s = await sessions.create(tx, { sourceUrl: "https://www.youtube.com/watch?v=QB5BNdBFujE", sourceFile: null, config: {} });
  const frame = await captions.insertFrame(tx, s.id, { t: 75, ocrText, image: Buffer.from("jpeg") });
  return { s, frame: { ...frame, ocrText, jpegB64: "anBlZw==" } };
}

test("empty OCR text makes no call and reads none", async () => {
  await inRollback(async (tx) => {
    const { s, frame } = await seed(tx, "");
    const llm = fakeLlm("{}");
    const result = await readCaption({ db: tx, llm: llm.client, sessionId: s.id, prompt }, frame);
    expect(llm.requests).toHaveLength(0);
    expect(result).toEqual({ call: null, reading: { t: 75, frameId: frame.id, kind: "none", name: null, title: null, text: null } });
  });
});

test("a person answer returns the name and title and stores one reading with the call id", async () => {
  await inRollback(async (tx) => {
    const { s, frame } = await seed(tx, "CATHIE WOOD CEO, ARK INVEST");
    const llm = fakeLlm(JSON.stringify({ kind: "person", name: "Cathie Wood", title: "CEO, Ark Invest", text: "CATHIE WOOD\nCEO, ARK INVEST" }));
    const result = await readCaption({ db: tx, llm: llm.client, sessionId: s.id, prompt }, frame);
    expect(llm.requests[0]).toMatchObject({ model: "sonnet", user: `caption frame ${frame.id} at 01:15; local OCR read: "CATHIE WOOD CEO, ARK INVEST"`, images: [{ mediaType: "image/jpeg", data: "anBlZw==" }] });
    expect(result.call).toMatchObject({ step: "caption", prompt_version: "v1", error: null });
    expect(result.reading).toEqual({ t: 75, frameId: frame.id, kind: "person", name: "Cathie Wood", title: "CEO, Ark Invest", text: "CATHIE WOOD\nCEO, ARK INVEST" });
    const { rows } = await tx.query<{ call_id: string; kind: string; name: string }>(`select call_id, kind, name from caption_readings where session_id = $1`, [s.id]);
    expect(rows.map((r) => [Number(r.call_id), r.kind, r.name])).toEqual([[result.call!.id, "person", "Cathie Wood"]]);
  });
});
