// One command for the whole app: the web app plus the poll, pipeline, price and video loops, with prefixed logs.
// A loop that exits is restarted after 10 s; Ctrl-C stops them all.  Usage: pnpm start [task ...]
// Each task's output also goes to logs/<task>.log, which the monitor page shows when you hover a stage.
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';

const TASKS: Record<string, string[]> = {
  // NODE_ENV=production serves the built app (run `pnpm --dir web build` first): editing routes stay off.
  web: process.env.NODE_ENV === 'production' ? ['--dir', 'web', 'start'] : ['web'],
  poll: ['fiber', 'poll'],
  // Receives the GPU box's pushes on 127.0.0.1:3200; Caddy routes fiber.ag/speech/* here.
  speech: ['fiber', 'speech', 'serve'],
  // Independent parallel agent loops sized for a 2 vCPU / 7.8 GB box (~10 peak concurrent calls).
  gate: ['fiber', 'gate', '--concurrency', '3'],
  articles: ['fiber', 'argue', 'articles', '--concurrency', '2'],
  videos: ['fiber', 'argue', 'videos', '--concurrency', '2'],
  resolve: ['fiber', 'resolve', '--concurrency', '2'],
  stories: ['fiber', 'stories', '--concurrency', '1'],
  moves: ['fiber', 'moves', '--watch'],
  // One-shot passes over their own pending queues, rerun every EVERY seconds once they exit cleanly.
  // Review drains all prediction calls for verdicts, plus a disjoint 10/hr sample of non-prediction calls so clean stays fed.
  verdicts: ['fiber', 'videos', 'sync', '--predictions-only'],
  review: ['fiber', 'review', '--predictions-only'],
  'review-sample': ['fiber', 'review', '--non-predictions', '--limit', '10'],
  clean: ['fiber', 'clean'],
  enrich: ['fiber', 'enrich'],
  avatars: ['fiber', 'avatars'],
};
const EVERY: Record<string, number> = { verdicts: 3600, review: 3600, 'review-sample': 3600, clean: 3600, enrich: 3600, avatars: 3600 };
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
