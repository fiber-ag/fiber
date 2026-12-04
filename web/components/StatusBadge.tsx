import { minutesAgo } from "@/lib/live";
import type { StreamSnapshot } from "@/lib/types";

/** Live only while the transcript keeps arriving (see lib/live.ts); a live session gone quiet is Reconnecting. */
export function StatusBadge({ session }: { session: Pick<StreamSnapshot["session"], "state" | "lastSegmentAt"> }) {
  if (session.state === "live") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-sunk px-2.5 py-0.5 text-[13px] font-semibold text-live" data-live-state="live">
        <LiveDot />
        Live
      </span>
    );
  }
  if (session.state === "reconnecting") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-sunk px-2.5 py-0.5 text-[13px] font-semibold text-warn" data-live-state="reconnecting">
        <span className="size-2 rounded-full bg-warn" />
        Reconnecting
        <span className="font-normal text-ink-faint" suppressHydrationWarning>
          {session.lastSegmentAt ? `· last update ${minutesAgo(session.lastSegmentAt, Date.now())}` : "· no transcript yet"}
        </span>
      </span>
    );
  }
  return (
    <span className="rounded-full bg-sunk px-2.5 py-0.5 text-[13px] font-semibold text-ink-soft" data-live-state={session.state}>
      {session.state === "starting" ? "Starting" : "Ended"}
    </span>
  );
}

function LiveDot() {
  return (
    <span className="relative flex size-2">
      <span className="absolute inline-flex size-full animate-ping rounded-full bg-live opacity-70" />
      <span className="relative inline-flex size-2 rounded-full bg-live" />
    </span>
  );
}
