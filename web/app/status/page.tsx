import { StatusBadge } from "@/components/StatusBadge";
import { SpeechSources } from "@/components/SpeechSources";
import { formatAgo } from "@/lib/format";
import { SOURCE_GROUP_LABEL } from "@/lib/sources";
import { llmCost, sourceStatus, speechHealth, streamSessions } from "@/lib/status";

export const dynamic = "force-dynamic";

const n = (x: number) => x.toLocaleString("en-US");
const usd = (x: number, digits = 3) => `$${x.toFixed(digits)}`;

function Ago({ iso }: { iso: string | null }) {
  if (!iso) return <span className="text-ink-faint">never</span>;
  return (
    <time dateTime={iso} title={new Date(iso).toUTCString()} suppressHydrationWarning>
      {formatAgo(iso, Date.now())}
    </time>
  );
}

function Section({ title, children, note }: { title: string; children: React.ReactNode; note?: React.ReactNode }) {
  return (
    <section className="space-y-3">
      <div>
        <h2 className="text-[13px] font-semibold tracking-wider text-ink-faint uppercase">{title}</h2>
        {note && <p className="mt-1 text-[13px] text-ink-faint">{note}</p>}
      </div>
      <div className="overflow-x-auto rounded-xl border border-line bg-bg">{children}</div>
    </section>
  );
}

const th = "px-3 py-2 text-left text-[12px] font-semibold whitespace-nowrap text-ink-faint";
const td = "px-3 py-2 whitespace-nowrap";
const num = `${td} text-right tabular-nums`;

export default async function StatusPage() {
  const [sources, sessions, speech, cost] = await Promise.all([sourceStatus(), streamSessions(), speechHealth(), llmCost(24)]);
  const extractCalls = cost.rows.filter((r) => r.step === "extract").reduce((a, r) => a + r.calls, 0);

  return (
    <div className="space-y-8" data-status-page>
      <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">Status</h1>

      <Section title="Speech service">
        <p className="p-4 text-[14px]" data-speech={speech.ok ? "up" : "down"}>
          {speech.ok ? (
            <>
              <span className="font-semibold text-bull">Reachable</span> at {speech.host}: profile {speech.profile}, {speech.asr} on {speech.device},{" "}
              {speech.activeSessions} live of {speech.capacity ?? "?"} it can carry.
            </>
          ) : (
            <>
              <span className="font-semibold text-bear">Unreachable</span> at {speech.host}: {speech.error}
            </>
          )}
        </p>
      </Section>

      <SpeechSources />

      <Section title="Streams" note="Live while the transcript keeps arriving: a session marked live with no segment for 3 minutes shows Reconnecting.">
        {sessions.length === 0 ? (
          <p className="p-4 text-[14px] text-ink-soft">No sessions in the last 24 h.</p>
        ) : (
          <table className="w-full text-[14px]">
            <thead className="border-b border-line">
              <tr>
                <th className={th}>Source</th>
                <th className={th}>State</th>
                <th className={th}>Started</th>
                <th className={th}>Last segment</th>
                <th className={th}>Video</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {sessions.map((s) => (
                <tr key={s.id}>
                  <td className={`${td} font-medium`}>{s.source}</td>
                  <td className={td}>
                    <StatusBadge session={s} />
                  </td>
                  <td className={td}>
                    <Ago iso={s.startedAt} />
                  </td>
                  <td className={td}>
                    <Ago iso={s.lastSegmentAt} />
                  </td>
                  <td className={td}>
                    <a href={`https://www.youtube.com/watch?v=${s.videoId}`} target="_blank" rel="noreferrer" className="text-accent hover:underline">
                      {s.videoId}
                    </a>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>

      <Section
        title="LLM, last 24 h"
        note={
          <>
            {n(cost.triagedIn)} items triaged in, {n(cost.repeats)} repeat stories skipped, gate {n(cost.gateYes)} yes / {n(cost.gateNo)} no.{" "}
            {n(cost.ok)} ok signals ({n(cost.major)} major), {cost.ok ? usd(cost.total / cost.ok, 4) : "-"} per ok signal. Same numbers as{" "}
            <code>fiber cost --hours 24</code>.
          </>
        }
      >
        <table className="w-full text-[14px]" data-llm-calls={cost.calls} data-extract-calls={extractCalls}>
          <thead className="border-b border-line">
            <tr>
              <th className={th}>Step</th>
              <th className={th}>Model</th>
              <th className={`${th} text-right`}>Calls</th>
              <th className={`${th} text-right`}>Errors</th>
              <th className={`${th} text-right`}>Cost</th>
              <th className={`${th} text-right`}>Fresh in</th>
              <th className={`${th} text-right`}>Cache write</th>
              <th className={`${th} text-right`}>Cache read</th>
              <th className={`${th} text-right`}>Output</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {cost.rows.map((r) => (
              <tr key={`${r.step}-${r.model}`}>
                <td className={`${td} font-medium`}>{r.step}</td>
                <td className={td}>{r.model}</td>
                <td className={num}>{n(r.calls)}</td>
                <td className={`${num} ${r.errors ? "text-bear" : ""}`}>{n(r.errors)}</td>
                <td className={num}>{usd(r.cost)}</td>
                <td className={num}>{n(r.fresh)}</td>
                <td className={num}>{n(r.cacheWrite)}</td>
                <td className={num}>{n(r.cacheRead)}</td>
                <td className={num}>{n(r.output)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot className="border-t border-line font-semibold">
            <tr>
              <td className={td}>Total</td>
              <td className={td} />
              <td className={num}>{n(cost.calls)}</td>
              <td className={td} />
              <td className={num}>{usd(cost.total)}</td>
              <td className={td} colSpan={4} />
            </tr>
          </tfoot>
        </table>
      </Section>

      <Section title="Sources" note="Pending: triaged in, not a repeat story, not screened out by the gate, and not yet extracted (an item stops after 3 failed tries).">
        <table className="w-full text-[14px]">
          <thead className="border-b border-line">
            <tr>
              <th className={th}>Source</th>
              <th className={th}>Group</th>
              <th className={th}>Last poll</th>
              <th className={th}>Last new item</th>
              <th className={`${th} text-right`}>Items 24 h</th>
              <th className={`${th} text-right`}>Triaged in</th>
              <th className={th}>Extract</th>
              <th className={`${th} text-right`}>Pending</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {sources.map((s) => (
              <tr key={s.id} data-source={s.id}>
                <td className={`${td} font-medium`}>
                  {s.name}
                  <span className="ml-1.5 text-[12px] font-normal text-ink-faint">{s.id}</span>
                </td>
                <td className={`${td} text-ink-soft`}>{SOURCE_GROUP_LABEL[s.group]}</td>
                <td className={td} title={s.pollError ?? undefined}>
                  {s.kind === "stream" ? <span className="text-ink-faint">watched</span> : <Ago iso={s.polledAt} />}
                  {s.pollError && <span className="ml-1.5 text-bear">failed</span>}
                </td>
                <td className={td}>
                  <Ago iso={s.lastItemAt} />
                </td>
                <td className={num}>{n(s.items24h)}</td>
                <td className={num}>{n(s.in24h)}</td>
                <td className={`${td} text-ink-soft`}>{s.kind === "treasury" ? "none" : s.policy}</td>
                <td className={`${num} ${s.pending ? "font-semibold" : "text-ink-faint"}`}>{n(s.pending)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </div>
  );
}
