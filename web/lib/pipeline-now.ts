import "server-only";
import { open } from "node:fs/promises";
import path from "node:path";

export type Working = { kind: string; id: string; source: string; title: string; since: string };
/** What the pipeline process is doing: arguing episodes, another step (its last line), waiting between passes, or nothing. */
export type PipelineNow =
  | { state: "arguing"; working: Working[] }
  | { state: "step"; step: string; line: string; at: string }
  | { state: "waiting"; at: string }
  | { state: "stopped" };

const LOG_DIR = path.join(process.cwd(), "..", "logs");
const LOGS = ["articles.log", "videos.log", "pipeline.log"].map((f) => path.join(LOG_DIR, f));
const TAIL = 16 * 1024;
// A pipeline that has written nothing for this long is not working on anything, whatever its last line says.
const QUIET_MS = 10 * 60_000;

async function readRecentTail(file: string): Promise<string | null> {
  try {
    const fh = await open(file);
    try {
      const { size, mtimeMs } = await fh.stat();
      if (Date.now() - mtimeMs > QUIET_MS) return null;
      const buf = Buffer.alloc(Math.min(size, TAIL));
      await fh.read(buf, 0, buf.length, size - buf.length);
      return buf.toString("utf8");
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/** Every subject any arguing worker is running right now ("pipeline working" lines with no result line yet), else its current step. */
export async function pipelineNow(): Promise<PipelineNow> {
  const chunks = (await Promise.all(LOGS.map(readRecentTail))).filter((t): t is string => t !== null);
  if (!chunks.length) return { state: "stopped" };
  // A result line names its subject by source and title, the same text its working line ends with.
  const open_ = new Map<string, Working>();
  const lines = chunks
    .flatMap((text) => text.replace(/\x1b\[[0-9;]*m/g, "").split("\n"))
    .filter((l) => /^\S+Z \S/.test(l) && !/^\S+Z > /.test(l))
    .sort();
  for (const line of lines) {
    let m = line.match(/^(\S+Z) pipeline working (\S+) (\S+) (\S+) (.*)$/);
    if (m) {
      open_.set(`${m[4]} ${m[5]}`, { since: m[1], kind: m[2], id: m[3], source: m[4], title: m[5] });
      continue;
    }
    if ((m = line.match(/^\S+Z pipeline (\S+) (.*) -> /))) open_.delete(`${m[1]} ${m[2]}`);
  }
  const working = [...open_.values()].filter((w) => Date.now() - Date.parse(w.since) < QUIET_MS);
  if (working.length) return { state: "arguing", working };
  const last = lines.at(-1)?.match(/^(\S+Z) (.*)$/);
  if (!last) return { state: "stopped" };
  // The pass summary is printed last; the loop then sleeps before the next pass.
  if (/^(pipeline|articles|videos|gate|resolve|stories|story-merge|briefs): /.test(last[2])) return { state: "waiting", at: last[1] };
  return { state: "step", step: last[2].split(" ")[0], line: last[2], at: last[1] };
}
