import { createServer, type Server } from "node:net";

import { WebSocketServer } from "ws";
import { afterEach, expect, test } from "vitest";

import { wsSpeechConnector } from "../src/ingest/speech-client";

const start = { session_id: "s1", url: "https://www.youtube.com/watch?v=QB5BNdBFujE", config: {} };
const handlers = { onEvent: async () => undefined, onClose: async () => undefined };
const cleanup: (() => void)[] = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

test("a socket that never opens is closed and rejected after the connect timeout", async () => {
  // Accepts the TCP connection and never answers the websocket upgrade.
  const sockets: { destroy(): void }[] = [];
  const server: Server = createServer((socket) => sockets.push(socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => {
    sockets.forEach((s) => s.destroy());
    server.close();
  });
  const port = (server.address() as { port: number }).port;
  const began = Date.now();
  await expect(wsSpeechConnector(`ws://127.0.0.1:${port}/sessions`, { connectTimeoutMs: 50 })(start, handlers)).rejects.toThrow(/timed out after 50 ms/);
  expect(Date.now() - began).toBeLessThan(5000);
});

test("a speech service that answers connects and the timer is cleared", async () => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  cleanup.push(() => wss.close());
  const got = new Promise<string>((resolve) => wss.on("connection", (ws) => ws.once("message", (m) => resolve(String(m)))));
  const port = (wss.address() as { port: number }).port;
  const link = await wsSpeechConnector(`ws://127.0.0.1:${port}/sessions`, { connectTimeoutMs: 50 })(start, handlers);
  expect(JSON.parse(await got)).toMatchObject({ session_id: "s1" });
  // Past the timeout the link is still usable: nothing closed it.
  await new Promise((r) => setTimeout(r, 120));
  link.close();
});
