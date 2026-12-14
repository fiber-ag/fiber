import { proxyLlmClient } from "./agents/llm-client";
import { createApp } from "./app";
import { attachment, config } from "./config";
import { closePool, getPool } from "./db";
import { captionerFactory } from "./ingest/captioner";
import { namerFactory } from "./ingest/namer";
import { recoverOrphans } from "./ingest/recover";
import { createSessionRunner } from "./ingest/session-runner";
import { settlerFactory } from "./ingest/settler";
import { videoNamerFactory } from "./ingest/video-namer";
import { createVoiceMatcher } from "./ingest/voice-matcher";
import { wsSpeechConnector } from "./ingest/speech-client";
import { childLogger } from "./lib/logger";
import { createShutdown } from "./lib/shutdown";
import { fiberClient } from "./push/fiber-client";
import { buildHeartbeat, speechHealth } from "./push/heartbeat";
import { createPusher, type Pusher } from "./push/pusher";
import { createHub } from "./realtime/hub";
import { speechProbe } from "./schedule/probe";
import { createScheduler, type Scheduler } from "./schedule/scheduler";

const log = childLogger({ module: "api" });

const db = getPool();
const hub = createHub(config.SSE_RING_CAPACITY);
const llm = proxyLlmClient();
// The extractor is not wired: claims are not extracted on the box. Its files stay until the old stack is retired.
const { attached, missing } = attachment(config);
const fiber = attached ? fiberClient({ url: config.FIBER_URL!, token: config.BOX_INGEST_TOKEN! }) : null;
const runner = createSessionRunner({
  db, hub, connect: wsSpeechConnector(config.SPEECH_URL), // The order matters to a video run, whose final runs go one after another: its names are found, its captions are read for who is left (before the last loop), and then its turns settle.
  loops: [namerFactory(llm), videoNamerFactory(llm), settlerFactory()], captioners: captionerFactory(llm),
  // The voices Fiber knows are asked for once per session, when its first voiceprint arrives.
  matchers: fiber ? (ctx) => createVoiceMatcher({ ...ctx, load: () => fiber.voices() }) : undefined,
});

// This process starts with an empty hub and runner, so no row it inherits as live can still be served. The pusher's
// sweep settles and finalises them; the scheduler starts fresh sessions for sources still live.
const orphans = await recoverOrphans(db);
if (orphans > 0) log.info({ count: orphans }, "marked sessions orphaned by a restart as degraded");

let scheduler: Scheduler | null = null;
let pusher: Pusher | null = null;
if (fiber) {
  scheduler = createScheduler({ db, runner, fiber, probe: speechProbe(config.SPEECH_URL), maxSlots: config.MAX_SLOTS });
  pusher = createPusher({
    db, fiber, boxId: config.BOX_ID, isLive: (id) => runner.live().includes(id) || runner.finishing(id),
    heartbeat: buildHeartbeat({ db, runner, scheduler, speechHealth: speechHealth(config.SPEECH_URL), maxSlots: config.MAX_SLOTS, version: config.GIT_SHA }),
  });
} else {
  log.info({ missing }, `${missing.join(" and ")} not set: running unattached, serving only hand-started sessions`);
}

const app = createApp({ db, hub, runner, scheduler, pusher, attached });
const server = app.listen(config.PORT, () => {
  log.info({ port: config.PORT, speech: config.SPEECH_URL, proxy: config.LLM_PROXY_URL, attached }, "api listening");
  pusher?.start();
  scheduler?.start();
});

// The sessions' own state is not touched here, as before: a session left live is degraded by recoverOrphans at the next start.
const shutdown = createShutdown({
  stopScheduler: () => scheduler?.stop(),
  stopPusher: () => pusher?.stop(),
  // Open SSE streams never end by themselves, so they are cut once the server stops accepting.
  closeServer: () => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }),
  closePool,
  exit: (code) => process.exit(code),
});

// on, not once: a second signal while draining must not fall back to the default kill.
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
