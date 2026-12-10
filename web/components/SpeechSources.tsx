import { cookies } from "next/headers";
import { ADMIN_COOKIE, adminToken, isAdmin } from "@/lib/admin";
import { speechSources } from "@/lib/speech-sources";
import { AdminLogin, AdminLogout, SpeechToggle } from "./SpeechControls";

const th = "px-3 py-2 text-left text-[12px] font-semibold whitespace-nowrap text-ink-faint";
const td = "px-3 py-2 whitespace-nowrap";

/** Which sources the GPU box transcribes: live streams while they broadcast, YouTube channels' uploads instead of captions.
 *  Anyone sees the state; only an admin gets the switches (`fiber speech on|off` does the same). */
export async function SpeechSources() {
  const [sources, jar] = await Promise.all([speechSources(), cookies()]);
  const enabled = Boolean(adminToken());
  const admin = isAdmin(jar.get(ADMIN_COOKIE)?.value);

  return (
    <section className="space-y-3" data-speech-sources>
      <div>
        <h2 className="text-[13px] font-semibold tracking-wider text-ink-faint uppercase">Speech sources</h2>
        <p className="mt-1 text-[13px] text-ink-faint">
          On: the GPU box transcribes a stream while it is live, or a channel&apos;s new uploads instead of their YouTube captions. Live streams get the GPU
          first. {admin && <AdminLogout />}
        </p>
      </div>
      <div className="overflow-x-auto rounded-xl border border-line bg-bg">
        <table className="w-full text-[14px]">
          <thead className="border-b border-line">
            <tr>
              <th className={th}>Source</th>
              <th className={th}>Kind</th>
              <th className={th}>Speech</th>
              <th className={th}>Now</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {sources.map((s) => (
              <tr key={s.id} data-speech-source={s.id} data-speech={s.on ? "on" : "off"}>
                <td className={`${td} font-medium`}>
                  {s.name}
                  <span className="ml-1.5 text-[12px] font-normal text-ink-faint">{s.id}</span>
                </td>
                <td className={`${td} text-ink-soft`}>{s.kind === "stream" ? "Live stream" : "YouTube channel"}</td>
                <td className={td}>
                  {admin ? <SpeechToggle id={s.id} name={s.name} on={s.on} /> : <span className={s.on ? "font-semibold text-bull" : "text-ink-faint"}>{s.on ? "On" : "Off"}</span>}
                </td>
                <td className={`${td} text-ink-soft`}>
                  {[s.running ? "transcribing" : s.kind === "stream" ? "-" : "", s.kind === "youtube" ? `${s.pending} upload${s.pending === 1 ? "" : "s"} waiting` : ""].filter(Boolean).join(", ")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {enabled && !admin && <AdminLogin />}
      </div>
    </section>
  );
}
