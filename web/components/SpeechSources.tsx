import { cookies } from "next/headers";
import { ADMIN_COOKIE, adminToken, isAdmin } from "@/lib/admin";
import { speechSources, type SpeechSource } from "@/lib/speech-sources";
import { AdminLogin, AdminLogout, SpeechToggle } from "./SpeechControls";

function now(s: SpeechSource): string {
  if (s.running) return "Transcribing now";
  return s.on ? "Waiting to go live" : "Not transcribed";
}

/** Which sources the GPU box transcribes. Anyone sees the state; only an admin gets the switches (`fiber speech on|off` does the same). */
export async function SpeechSources() {
  const [sources, jar] = await Promise.all([speechSources(), cookies()]);
  const enabled = Boolean(adminToken());
  const admin = isAdmin(jar.get(ADMIN_COOKIE)?.value);

  return (
    <div className="space-y-6" data-speech-sources>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-surface px-4 py-3 text-[13px]" data-admin={admin ? "in" : enabled ? "out" : "off"}>
        {admin ? (
          <>
            <span className="text-ink-soft">Signed in as admin: use the switches to turn speech on or off per source, and add video runs below.</span>
            <AdminLogout />
          </>
        ) : enabled ? (
          <>
            <span className="text-ink-soft">Sign in to change which sources the GPU box transcribes, or to add a video run.</span>
            <AdminLogin />
          </>
        ) : (
          <span className="text-ink-soft">
            Switches are off on this server: set <code>FIBER_ADMIN_TOKEN</code> in <code>.env</code> and restart the web app. Meanwhile{" "}
            <code>pnpm fiber speech on|off &lt;source&gt;</code> does the same.
          </span>
        )}
      </div>

      {[sources].map((rows) => {
        if (!rows.length) return null;
        return (
          <section key="stream" className="space-y-3">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <h2 className="text-[13px] font-semibold tracking-wider text-ink-faint uppercase">Live streams</h2>
              <span className="text-[13px] text-ink-faint">
                {rows.filter((s) => s.on).length} of {rows.length} on
              </span>
              <p className="w-full text-[13px] text-ink-faint">Transcribed while the channel is live. A live stream gets a slot before a queued video does.</p>
            </div>
            <ul className="divide-y divide-line rounded-xl border border-line bg-bg">
              {rows.map((s) => (
                <li key={s.id} className="flex items-center gap-4 px-4 py-3" data-speech-source={s.id} data-speech={s.on ? "on" : "off"}>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[14px] font-medium text-ink">{s.name}</div>
                    <div className="truncate text-[12px] text-ink-faint">{s.id}</div>
                  </div>
                  <span className={`hidden text-[13px] sm:inline ${s.running ? "text-live" : "text-ink-soft"}`}>{now(s)}</span>
                  {admin ? (
                    <SpeechToggle id={s.id} name={s.name} on={s.on} />
                  ) : (
                    <span className={`w-9 text-right text-[13px] ${s.on ? "font-semibold text-bull" : "text-ink-faint"}`}>{s.on ? "On" : "Off"}</span>
                  )}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
