import { open, readdir } from "node:fs/promises";
import path from "node:path";

/** `pnpm start` (scripts/start.ts) writes each task's output to logs/<task>.log, one `<ISO time> <text>` per line. */
export const LOGS = path.join(process.cwd(), "..", "logs");
export type LogLine = { task: string; at: string; text: string };

const TASK = /^[a-z][a-z0-9-]*$/;
const ANSI = /\x1b\[[0-9;]*m/g;
const STAMPED = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) (.*)$/;

/** The last `bytes` of a task's log as lines, colors stripped, newest last. A missing file reads as no lines. */
export async function tail(task: string, bytes = 64 * 1024, dir = LOGS): Promise<{ at: string | null; lines: string[] }> {
  if (!TASK.test(task)) return { at: null, lines: [] };
  let fh;
  try {
    fh = await open(path.join(dir, `${task}.log`));
  } catch {
    return { at: null, lines: [] };
  }
  try {
    const { size, mtime } = await fh.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const lines = buf.toString("utf8").replace(ANSI, "").split("\n");
    if (start > 0) lines.shift(); // the first line of a cut tail is partial
    return { at: mtime.toISOString(), lines: lines.filter((l) => l.trim()) };
  } finally {
    await fh.close();
  }
}

export async function tasks(dir = LOGS): Promise<string[]> {
  const files = await readdir(dir).catch(() => [] as string[]);
  return files.flatMap((f) => (f.endsWith(".log") && TASK.test(f.slice(0, -4)) ? [f.slice(0, -4)] : [])).sort();
}

/** Every task's recent lines interleaved by time, as `pnpm start` prints them, newest last. */
export async function merged(limit = 500, dir = LOGS): Promise<LogLine[]> {
  const all = await Promise.all(
    (await tasks(dir)).map(async (task) =>
      // A file written by hand (`pnpm fiber x > logs/x.log`) has no times, so it cannot be placed and is left out.
      (await tail(task, 32 * 1024, dir)).lines.flatMap((l) => {
        const m = STAMPED.exec(l);
        return m ? [{ task, at: m[1], text: m[2] }] : [];
      }),
    ),
  );
  // ISO timestamps sort as strings; the sort is stable, so a task's lines keep their order within a millisecond.
  return all.flat().sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0)).slice(-limit);
}
