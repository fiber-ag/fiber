/** blocked: YouTube refused the lookup itself (a bot check or a rate limit), which says nothing about the stream. */
export type Probe = (url: string) => Promise<{ live: boolean; video_id: string | null; blocked?: boolean }>;

const PROBE_TIMEOUT_MS = 15_000;

/** speechWsUrl is the speech sessions socket (ws://host:port/sessions); its probe lives beside it over http. */
export function speechProbe(speechWsUrl: string, fetchImpl: typeof fetch = fetch): Probe {
  const base = new URL(speechWsUrl);
  base.protocol = base.protocol === "wss:" ? "https:" : "http:";
  base.pathname = "/probe";
  base.search = "";
  base.hash = "";
  return async (url) => {
    const miss = { live: false, video_id: null };
    try {
      const target = new URL(base);
      target.searchParams.set("url", url);
      const res = await fetchImpl(target, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
      if (res.status !== 200) return miss;
      const body = (await res.json()) as { live?: unknown; video_id?: unknown; blocked?: unknown };
      return { live: body.live === true, video_id: typeof body.video_id === "string" ? body.video_id : null, blocked: body.blocked === true };
    } catch {
      return miss;
    }
  };
}
