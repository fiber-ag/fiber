import { parseFilter } from "@/lib/filters";
import { signalsAfter } from "@/lib/queries";
import { scopeFrom } from "@/lib/scope";

export const dynamic = "force-dynamic";

const POLL_MS = 3000;

function startId(raw: string | null): number {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

export async function GET(req: Request) {
  const p = new URL(req.url).searchParams;
  const filter = parseFilter(p);
  const scope = scopeFrom(p);
  // EventSource resends the last delivered id on reconnect, which beats the page's original high-water mark.
  let after = Math.max(startId(p.get("after")), startId(req.headers.get("last-event-id")));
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
          const rows = await signalsAfter(after, filter, scope);
          if (closed) return;
          let chunk = rows.map((s) => `id: ${s.id}\ndata: ${JSON.stringify(s)}\n\n`).join("");
          if (!chunk) chunk = ": ping\n\n";
          controller.enqueue(enc.encode(chunk));
          after = rows.at(-1)?.id ?? after;
        } catch (err) {
          console.error("signals stream poll failed", err);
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
