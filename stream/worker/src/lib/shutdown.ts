import { childLogger } from "./logger";

export interface ShutdownParts {
  /** Each resolves once any pass in flight has finished. */
  stopScheduler: () => Promise<void> | void;
  stopPusher: () => Promise<void> | void;
  /** Resolves once the HTTP server has closed. */
  closeServer: () => Promise<void> | void;
  closePool: () => Promise<void> | void;
  exit: (code: number) => void;
  deadlineMs?: number;
  log?: (message: string, err?: unknown) => void;
}

const defaultLog = (message: string, err?: unknown): void => {
  childLogger({ module: "shutdown" }).error({ err: err instanceof Error ? err.message : err }, message);
};

/**
 * The order is what matters: the loops that write stop first and are awaited, then the server, then the pool they
 * all use. A step that fails is logged and the rest still run; after deadlineMs (20 s) the process exits anyway.
 * Calling the result twice (a second signal) returns the same run.
 */
export function createShutdown(parts: ShutdownParts): () => Promise<void> {
  const log = parts.log ?? defaultLog;
  let run: Promise<void> | null = null;
  const step = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
    try {
      await fn();
    } catch (error) {
      log(`shutdown step failed: ${name}`, error);
    }
  };
  return () => {
    if (run) return run;
    run = new Promise<void>((resolve) => {
      const deadline = setTimeout(() => {
        log("shutdown deadline passed; exiting anyway");
        parts.exit(1);
        resolve();
      }, parts.deadlineMs ?? 20_000);
      void (async () => {
        await Promise.all([step("scheduler", parts.stopScheduler), step("pusher", parts.stopPusher)]);
        await step("server", parts.closeServer);
        await step("pool", parts.closePool);
        clearTimeout(deadline);
        parts.exit(0);
        resolve();
      })();
    });
    return run;
  };
}
