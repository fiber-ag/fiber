import "server-only";
import { tail } from "./logs.ts";

export type WorkerId = "gate" | "articles" | "videos" | "resolve" | "stories";
export type Working = { kind: string; id: string; source: string; title: string; since: string };
export type WorkerSnapshot = { passStartedAt: number | null; lastSignalAt: number | null; working: Working[]; failed: boolean; held?: number };

const WORKERS: WorkerId[] = ["gate", "articles", "videos", "resolve", "stories"];
const STAMPED = /^(\d{4}-\d\d-\d\dT[\d:.]+Z) (.*)$/;

function snapshot(worker: WorkerId, lines: string[]): WorkerSnapshot {
  const state: WorkerSnapshot = { passStartedAt: null, lastSignalAt: null, working: [], failed: false };
  const working = new Map<string, Working>();
  const arguing = worker === "articles" || worker === "videos";
  const command = arguing ? `argue ${worker}` : worker;
  const restart = new RegExp(`^> node .*src/cli\\.ts ${command}(?: |$)`);
  const summary = worker === "stories"
    ? /^(stories: \d+ calls,|stories: held, \d+ episodes|story-merge: (?:\d+ pairs,|skipped, ran within 24h)|briefs: \d+ calls,)/
    : new RegExp(`^${worker}: \\d+ ${worker === "resolve" ? "pairs" : "episodes"},`);
  const prefix = worker === "stories" ? /^(?:stories|story-merge|briefs): / : new RegExp(`^${worker}: `);
  const end = () => { state.passStartedAt = null; delete state.held; working.clear(); };
  const start = (at: number) => { end(); state.passStartedAt = at; state.failed = false; };

  for (const line of lines) {
    const stamped = STAMPED.exec(line);
    if (!stamped) continue;
    const at = Date.parse(stamped[1]);
    if (!Number.isFinite(at)) continue;
    const text = stamped[2].trim();
    if (text.startsWith("> node ") && !restart.test(text)) {
      end();
      state.failed = false;
      state.lastSignalAt = null;
      continue;
    }
    if (text === `worker ${worker} started` || restart.test(text)) {
      start(at);
    } else if (
      (worker === "stories" && /^(story claim \d+|story-merge \d+:\d+|story-brief \d+@\d+) -> /.test(text)) ||
      (worker === "resolve" && /^(resolve \d+:\d+|events claim \d+) -> /.test(text))
    ) {
      state.passStartedAt ??= at;
      if (text.includes(" -> ERROR")) state.failed = true;
    } else if (summary.test(text)) {
      if (state.passStartedAt === null) state.failed = false;
      if (worker !== "stories" || /^(briefs:|stories: held,)/.test(text)) end();
      else state.passStartedAt ??= at;
      const held = /^stories: held, (\d+) episodes/.exec(text);
      if (held) state.held = Number(held[1]);
      if (/\b[1-9]\d* errors\b/.test(text)) state.failed = true;
    } else {
      const subject = arguing && /^pipeline working (\S+) (\S+) (\S+) (.*)$/.exec(text);
      const result = arguing && /^pipeline (?:result (episode|window) (\S+) )?(\S+) (.*) -> (.*)$/.exec(text);
      if (subject) {
        if (state.passStartedAt === null) start(at);
        const [, kind, id, source, title] = subject;
        working.set(`${kind} ${id}`, { kind, id, source, title, since: stamped[1] });
      } else if (result) {
        if (state.passStartedAt === null) start(at);
        const [, kind, id, source, title, outcome] = result;
        if (id) working.delete(`${kind} ${id}`);
        else {
          const legacy = [...working.entries()].find(([, item]) => item.source === source && item.title === title);
          if (legacy) working.delete(legacy[0]);
        }
        if (/^ERROR\b/.test(outcome)) state.failed = true;
      } else if (prefix.test(text) || /^(?:Error|TypeError|RangeError|SyntaxError|ReferenceError|AggregateError):/.test(text) || (state.lastSignalAt !== null && /ELIFECYCLE.*Command failed/.test(text)) || (arguing && /^pipeline halted:/.test(text))) {
        state.failed = true;
        end();
      } else if ((worker === "gate" || arguing) && /^pipeline (?:topics|promote):/.test(text)) {
        state.failed = true;
      } else if ((arguing && /^(?:streams:|reextract )/.test(text)) || (worker === "resolve" && /^embed:/.test(text))) {
        if (/-> ERROR\b|\b[1-9]\d* errors\b/.test(text) || (worker === "resolve" && !/^embed: \d+ claims$/.test(text))) state.failed = true;
      } else {
        continue;
      }
    }
    state.lastSignalAt = at;
  }
  state.working = [...working.values()];
  return state;
}

export async function pipelineNow(): Promise<Record<WorkerId, WorkerSnapshot>> {
  const entries = await Promise.all(WORKERS.map(async (worker) => [worker, snapshot(worker, (await tail(worker)).lines)] as const));
  return Object.fromEntries(entries) as Record<WorkerId, WorkerSnapshot>;
}
