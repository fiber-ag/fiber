// Everything that knows YouTube's embed and its message protocol.

/** 320x180, 16:9, and it exists for every video. */
export const thumbnailUrl = (videoId: string) => `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`;

export const PLAYER_FRAME_ID = "yt-player";
/** Must match the embed's host, or the frame drops the message. The nocookie host sets no cookies until playback. */
export const PLAYER_ORIGIN = "https://www.youtube-nocookie.com";
export const embedUrl = (videoId: string) => `${PLAYER_ORIGIN}/embed/${videoId}?enablejsapi=1&rel=0`;

/** Seeks the embedded player and starts it; works because the frame was made with enablejsapi=1. Silent with no frame. */
export function seekTo(seconds: number, doc: Document | undefined = globalThis.document): void {
  const target = (doc?.getElementById(PLAYER_FRAME_ID) as HTMLIFrameElement | null | undefined)?.contentWindow;
  if (!target) return;
  const send = (func: string, args: unknown[] = []) => target.postMessage(JSON.stringify({ event: "command", func, args }), PLAYER_ORIGIN);
  send("seekTo", [seconds, true]);
  send("playVideo");
}

export type PlayerInfo = {
  currentTime?: number;
  /** YouTube's states: -1 unstarted, 0 ended, 1 playing, 2 paused, 3 buffering, 5 cued. */
  playerState?: number;
};

/** The time and state in one of the player's messages; null for anything else. */
export function parsePlayerInfo(data: unknown): PlayerInfo | null {
  if (typeof data !== "string") return null;
  let message: { event?: unknown; info?: { currentTime?: unknown; playerState?: unknown } | null };
  try {
    message = JSON.parse(data);
  } catch {
    return null;
  }
  if (message?.event !== "infoDelivery" && message?.event !== "initialDelivery") return null;
  const { currentTime, playerState } = message.info ?? {};
  const info: PlayerInfo = {};
  if (typeof currentTime === "number") info.currentTime = currentTime;
  if (typeof playerState === "number") info.playerState = playerState;
  return info;
}

/**
 * Calls back with the player's own reports of its time and state. The frame reports only to a page that has said it
 * is listening, and may not have loaded yet, so this says so until the first reply. Returns the way to stop. YouTube
 * does not document these messages: if they change, the callback stops firing and the page still works.
 */
export function watchPlayer(onInfo: (info: PlayerInfo) => void, win: Window = window): () => void {
  const frame = win.document.getElementById(PLAYER_FRAME_ID) as HTMLIFrameElement | null;
  if (!frame) return () => {};
  const subscribe = () => frame.contentWindow?.postMessage(JSON.stringify({ event: "listening", id: PLAYER_FRAME_ID, channel: "widget" }), PLAYER_ORIGIN);
  const retry = win.setInterval(subscribe, 500);
  const onMessage = (event: MessageEvent) => {
    if (event.origin !== PLAYER_ORIGIN || event.source !== frame.contentWindow) return;
    win.clearInterval(retry);
    const info = parsePlayerInfo(event.data);
    if (info) onInfo(info);
  };
  win.addEventListener("message", onMessage);
  subscribe();
  return () => {
    win.clearInterval(retry);
    win.removeEventListener("message", onMessage);
  };
}
