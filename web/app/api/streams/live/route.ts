import { boxOnline } from "@/lib/stream-feed";
import { boxSeen, dbNow, feedAfter, idParam, speakersChangedSince, speakersFor } from "@/lib/streams";

export const dynamic = "force-dynamic";

const POLL_MS = 3000;

/**
 * Server-Sent Events for the streams feed. Every 3 s: `turns` that arrived since the last one sent (with their speakers),
 * `speakers` the box named or merged since the last tick, and `box` with whether the stream box is reporting in.
 */
export async function GET(req: Request) {
  const p = new URL(req.url).searchParams;
  const source = p.get("source") || null;
  // EventSource resends the last delivered id on reconnect, which beats the page's original high-water mark.
  let after = Math.max(idParam(p.get("after")) ?? 0, idParam(req.headers.get("last-event-id")) ?? 0);
  const sinceRaw = p.get("since");
  let since = sinceRaw && !Number.isNaN(Date.parse(sinceRaw)) ? sinceRaw : await dbNow();
  const enc = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const stop = () => {
    closed = true;
    clearInterval(timer);
  };

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let busy = false;
      const tick = async () => {
        if (busy || closed) return;
        busy = true;
        try {
          const [turns, changed, seen] = await Promise.all([feedAfter(source, after), speakersChangedSince(since), boxSeen()]);
          if (closed) return;
          const speakers = [...changed.speakers, ...(await speakersFor(turns.map((t) => t.sessionId)))];
          let chunk = `event: box\ndata: ${JSON.stringify({ online: boxOnline(seen, Date.now()), seenAt: seen })}\n\n`;
          if (speakers.length) chunk += `event: speakers\ndata: ${JSON.stringify(speakers)}\n\n`;
          if (turns.length) chunk += `event: turns\nid: ${turns.at(-1)!.id}\ndata: ${JSON.stringify(turns)}\n\n`;
          controller.enqueue(enc.encode(chunk));
          after = turns.at(-1)?.id ?? after;
          since = changed.now;
        } catch (err) {
          console.error("streams feed poll failed", err);
        } finally {
          busy = false;
        }
      };
      timer = setInterval(tick, POLL_MS);
      void tick();
      req.signal.addEventListener(
        "abort",
        () => {
          stop();
          try {
            controller.close();
          } catch {}
        },
        { once: true },
      );
    },
    cancel: stop,
  });

  return new Response(body, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive" },
  });
}
