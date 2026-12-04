export type SessionStatus = "starting" | "live" | "stopped" | "error";
export type LiveState = "live" | "reconnecting" | "starting" | "ended";

/** A session is on air only while its transcript keeps arriving. */
export const LIVE_WINDOW_MS = 3 * 60_000;

export function liveState(status: SessionStatus, lastSegmentAt: string | null, now: number): LiveState {
  if (status === "stopped" || status === "error") return "ended";
  if (status === "starting") return "starting";
  return lastSegmentAt !== null && now - Date.parse(lastSegmentAt) <= LIVE_WINDOW_MS ? "live" : "reconnecting";
}

export function minutesAgo(iso: string, now: number): string {
  const m = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
  return m < 1 ? "under a minute ago" : m < 120 ? `${m} min ago` : `${Math.floor(m / 60)} h ago`;
}
