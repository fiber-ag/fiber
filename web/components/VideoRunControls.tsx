"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

async function post(url: string, body: unknown): Promise<{ error: string | null; data: Record<string, unknown> | null }> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return res.ok ? { error: null, data } : { error: typeof data?.error === "string" ? data.error : `HTTP ${res.status}`, data: null };
}

const ADDED: Record<string, string> = {
  queued: "Queued.",
  requeued: "Queued again with three fresh tries.",
  already_fetched: "Already transcribed: nothing to do.",
  rerun: "Queued to run again. The new transcript shows here when the run is done, and the old run's claims are replaced then.",
};

export function VideoAddForm() {
  const router = useRouter();
  const [url, setUrl] = useState("");
  const [images, setImages] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    const r = await post("/api/videos", { url, images });
    setBusy(false);
    setNote(r.error ? { text: r.error === "not a YouTube video URL" ? "That is not a link to one YouTube video." : r.error, bad: true } : { text: ADDED[String(r.data?.result)] ?? "Queued.", bad: false });
    if (!r.error) {
      setUrl("");
      setImages(false);
      router.refresh();
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-3 text-[13px]" data-video-add>
      <label htmlFor="video-url" className="sr-only">
        YouTube link
      </label>
      <input
        id="video-url"
        type="url"
        inputMode="url"
        placeholder="https://www.youtube.com/watch?v=..."
        value={url}
        onChange={(e) => setUrl(e.target.value)}
        className="min-w-0 flex-1 basis-64 rounded-md border border-line bg-bg px-2 py-1.5 text-[14px]"
      />
      <label className="inline-flex items-center gap-1.5 whitespace-nowrap text-ink-soft" title="Reads on-screen name captions to name speakers. For news programmes; slower.">
        <input type="checkbox" checked={images} onChange={(e) => setImages(e.target.checked)} />
        Analyse the picture
      </label>
      <button type="submit" disabled={busy || !url.trim()} className="rounded-md border border-line px-3 py-1.5 font-semibold disabled:opacity-50">
        Add
      </button>
      {note && (
        <span role="status" className={`w-full ${note.bad ? "text-bear" : "text-ink-soft"}`}>
          {note.text}
        </span>
      )}
    </form>
  );
}

/** Queues a failed or cancelled run for the GPU box again, with three fresh tries; with rerun, a finished one too. */
export function VideoQueue({ videoId, label, rerun = false, images: asked = false }: { videoId: string; label: string; rerun?: boolean; images?: boolean }) {
  const router = useRouter();
  const [images, setImages] = useState(asked);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; bad: boolean } | null>(null);

  async function queue() {
    setBusy(true);
    if (rerun && !window.confirm("Run this video again? Its claims are replaced by the new run's when it is done.")) {
      setBusy(false);
      return;
    }
    const r = await post("/api/videos", { url: `https://www.youtube.com/watch?v=${videoId}`, images, ...(rerun ? { rerun } : {}) });
    setBusy(false);
    setNote(r.error ? { text: r.error, bad: true } : { text: ADDED[String(r.data?.result)] ?? "Queued.", bad: false });
    if (!r.error) router.refresh();
  }

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px]" data-video-queue>
      <button type="button" disabled={busy} onClick={queue} className="rounded-md border border-line px-3 py-1.5 font-semibold disabled:opacity-50">
        {label}
      </button>
      <label className="inline-flex items-center gap-1.5 whitespace-nowrap text-ink-soft" title="Reads on-screen name captions to name speakers. For news programmes; slower.">
        <input type="checkbox" checked={images} onChange={(e) => setImages(e.target.checked)} />
        Analyse the picture
      </label>
      {note && (
        <span role="status" className={`w-full ${note.bad ? "text-bear" : "text-ink-soft"}`}>
          {note.text}
        </span>
      )}
    </div>
  );
}

/** One click on a failed or cancelled run in a list: queues it again as it was asked for, with three fresh tries. */
export function VideoRetry({ videoId, images }: { videoId: string; images: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function retry() {
    setBusy(true);
    setError((await post("/api/videos", { url: `https://www.youtube.com/watch?v=${videoId}`, images })).error);
    setBusy(false);
    router.refresh();
  }

  return (
    <span className="inline-flex items-center gap-2" data-video-retry>
      {error && <span className="text-[12px] text-bear">{error}</span>}
      <button type="button" disabled={busy} onClick={retry} className="text-[13px] text-accent hover:underline disabled:opacity-50">
        Try again
      </button>
    </span>
  );
}

export function VideoCancel({ videoId, running }: { videoId: string; running: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function cancel() {
    if (running && !window.confirm("This run is in progress. Cancelling stops it and drops what it has transcribed so far.")) return;
    setBusy(true);
    setError((await post(`/api/videos/${encodeURIComponent(videoId)}/cancel`, {})).error);
    setBusy(false);
    router.refresh();
  }

  return (
    <span className="inline-flex items-center gap-2">
      {error && <span className="text-[12px] text-bear">{error}</span>}
      <button type="button" disabled={busy} onClick={cancel} className="text-[13px] text-accent hover:underline disabled:opacity-50">
        Cancel
      </button>
    </span>
  );
}

/** Deletes a cancelled or failed run that never gave a transcript, so it leaves the videos page; `then` is where to go after. */
export function VideoRemove({ videoId, then }: { videoId: string; then?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove() {
    if (!window.confirm("Remove this video from Fiber? It can be added again from its link.")) return;
    setBusy(true);
    const r = await post(`/api/videos/${encodeURIComponent(videoId)}/remove`, {});
    setBusy(false);
    setError(r.error);
    if (r.error) return;
    if (then) router.push(then);
    else router.refresh();
  }

  return (
    <span className="inline-flex items-center gap-2" data-video-remove>
      {error && <span className="text-[12px] text-bear">{error}</span>}
      <button type="button" disabled={busy} onClick={remove} className="text-[13px] text-bear hover:underline disabled:opacity-50">
        Remove
      </button>
    </span>
  );
}

/** Reloads the server-rendered list while a run is waiting or running; the box reports every 15 s. */
export function VideoRunsRefresh({ everyS = 15 }: { everyS?: number }) {
  const router = useRouter();
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, everyS * 1000);
    return () => clearInterval(timer);
  }, [router, everyS]);
  return null;
}
