// One command for the whole app: the web app plus the poll, pipeline, price and video loops, with prefixed logs.
// A loop that exits is restarted after 10 s; Ctrl-C stops them all.  Usage: pnpm start [task ...]
// `pnpm dev` runs each task through this script in its own turbo pane.
// Each task's output also goes to logs/<task>.log, which the monitor page shows when you hover a stage.
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';

const TASKS: Record<string, string[]> = {
  // NODE_ENV=production serves the built app (run `pnpm --dir web build` first): editing routes stay off.
  web: process.env.NODE_ENV === 'production' ? ['--dir', 'web', 'start'] : ['web'],
  poll: ['fiber', 'poll'],
  // Receives the GPU box's pushes on 127.0.0.1:3200; Caddy routes fiber.ag/speech/* here.
  speech: ['fiber', 'speech', 'serve'],
  // Small passes, so an article that arrives mid-backlog is argued within a pass or two, not after the whole backlog.
  pipeline: ['fiber', 'pipeline', '--limit', '20', '--concurrency', '4'],
  moves: ['fiber', 'moves', '--watch'],
  // New uploads, 10 captions from 2026 on (paced inside), then review and verdicts. A YouTube block exits 0 and waits its hour.
  videos: ['fiber', 'videos', 'sync', '--limit', '10', '--with-speaker', '--since', '2026-01-01'],
  // One-shot passes over their own pending queues, rerun every EVERY seconds once they exit cleanly.
  classify: ['fiber', 'classify'],
  review: ['fiber', 'review'],
  clean: ['fiber', 'clean'],
  enrich: ['fiber', 'enrich'],
  avatars: ['fiber', 'avatars', '--limit', '10'],
};
const EVERY: Record<string, number> = { classify: 60, review: 3600, clean: 3600, enrich: 3600, avatars: 3600, videos: 3600 };
const COLORS = [36, 33, 35, 32, 34, 31, 96, 93];
const children = new Map<string, ChildProcess>();
let stopping = false;
const LOGS = new URL('../logs/', import.meta.url);
mkdirSync(LOGS, { recursive: true });
// ponytail: truncated each start, unbounded while running; rotate if a long run fills the disk.
const picked = process.argv.length > 2 ? process.argv.slice(2) : Object.keys(TASKS);
for (const t of picked) if (!TASKS[t]) throw new Error(`unknown task ${t}; known: ${Object.keys(TASKS).join(', ')}`);
// Only the picked tasks' logs: opening a stream truncates its file.
const files = new Map<string, WriteStream>(picked.map((t) => [t, createWriteStream(new URL(`${t}.log`, LOGS))]));

function prefix(name: string, i: number, stream: NodeJS.ReadableStream) {
  const tag = picked.length === 1 ? '' : `\x1b[${COLORS[i % COLORS.length]}m${name.padEnd(8)}\x1b[0m│ `;
  let rest = '';
  stream.on('data', (chunk) => {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop()!;
    for (const l of lines) {
      process.stdout.write(tag + l + '\n');
      files.get(name)!.write(`${new Date().toISOString()} ${l}\n`);
    }
  });
}

function start(name: string, i: number) {
  const child = spawn('pnpm', TASKS[name], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  children.set(name, child);
  prefix(name, i, child.stdout!);
  prefix(name, i, child.stderr!);
  child.on('exit', (code) => {
    if (stopping) return;
    const wait = code === 0 && EVERY[name] ? EVERY[name] : 10;
    if (!EVERY[name] || code !== 0) console.log(`${name} exited (${code}); restarting in ${wait} s`);
    setTimeout(() => start(name, i), wait * 1000);
  });
}

function stop() {
  if (stopping) return;
  stopping = true;
  // Each child leads its own process group, so this also stops the node processes pnpm started.
  for (const c of children.values()) if (c.pid) try { process.kill(-c.pid, 'SIGTERM'); } catch {}
  setTimeout(() => process.exit(0), 2_000);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

picked.forEach(start);
