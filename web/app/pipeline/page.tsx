import Link from "next/link";
import { PIPELINES, pickPipeline } from "@/lib/pipelines";
import type { Band, Entity, Field, Step } from "@/lib/pipelines/types";

const BAND: Record<Band, string> = { box: "On the GPU box", https: "Over HTTPS", fiber: "In Fiber" };

/** How data moves through one of Fiber's pipelines: each process, and the shape of the data it hands on. */
export default async function PipelinePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = (await searchParams).section;
  const pipeline = pickPipeline(typeof raw === "string" ? raw : undefined);
  // Consecutive steps of one band sit under one band heading.
  const groups: { band: Band; steps: { step: Step; n: number }[] }[] = [];
  let n = 0;
  for (const step of pipeline.steps) {
    if (step.role === "step") n++;
    const last = groups.at(-1);
    if (last?.band === step.band) last.steps.push({ step, n });
    else groups.push({ band: step.band, steps: [{ step, n }] });
  }

  return (
    <div className="mx-auto max-w-[1080px] pb-16">
      <header>
        <h1 className="text-[22px] font-semibold tracking-tight text-ink">Pipeline</h1>
        <p className="mt-1 max-w-[640px] text-[14px] leading-relaxed text-ink-soft">{pipeline.summary}</p>
      </header>

      <nav className="mt-5 flex gap-5 border-b border-line" aria-label="Pipelines">
        {PIPELINES.map((p) => (
          <Link
            key={p.id}
            href={`/pipeline?section=${p.id}`}
            aria-current={p.id === pipeline.id ? "page" : undefined}
            className={`-mb-px border-b-2 pb-2 text-[14px] font-medium ${p.id === pipeline.id ? "border-ink text-ink" : "border-transparent text-ink-faint hover:text-ink"}`}
          >
            {p.label}
          </Link>
        ))}
      </nav>

      {groups.map((g, gi) => (
        <section key={gi} className="mt-10" aria-label={BAND[g.band]}>
          <h2 className="mb-5 flex items-center gap-3 text-[11px] font-semibold tracking-[0.12em] text-ink-faint uppercase">
            {BAND[g.band]}
            <span className="h-px flex-1 bg-line" />
          </h2>
          <ol>
            {g.steps.map(({ step, n }, si) => (
              <StepRow key={si} step={step} n={n} last={gi === groups.length - 1 && si === g.steps.length - 1} />
            ))}
          </ol>
        </section>
      ))}
    </div>
  );
}

function StepRow({ step, n, last }: { step: Step; n: number; last: boolean }) {
  const edge = step.role !== "step";
  return (
    <li className="relative grid grid-cols-[minmax(0,1fr)] gap-4 pb-8 pl-11 md:grid-cols-[minmax(0,280px)_minmax(0,1fr)] md:gap-8">
      {!last && <span className="absolute top-8 bottom-0 left-[13px] w-px bg-line" aria-hidden />}
      <span
        className={`absolute top-0 left-0 grid size-[27px] place-items-center rounded-full text-[11px] font-semibold tabular-nums ${edge ? "bg-ink text-bg" : "border border-line bg-bg text-ink-soft"}`}
      >
        {step.role === "in" ? "In" : step.role === "out" ? "Out" : n}
      </span>
      <div className="pt-0.5">
        <h3 className="text-[15px] font-semibold text-ink">{step.title}</h3>
        <p className="mt-1 font-mono text-[11.5px] leading-snug text-ink-faint">{step.runs}</p>
        <p className="mt-2 text-[13.5px] leading-relaxed text-ink-soft">{step.does}</p>
      </div>
      <div className="min-w-0 space-y-3">
        {step.produces.map((e, i) => (
          <EntityTable key={i} entity={e} />
        ))}
      </div>
    </li>
  );
}

function EntityTable({ entity: e }: { entity: Entity }) {
  return (
    <div className="h-fit overflow-x-auto rounded-xl border border-line bg-bg">
      <div className="flex items-baseline justify-between gap-3 border-b border-line bg-surface px-3.5 py-2">
        <span className="flex items-baseline gap-2">
          <span className="font-mono text-[13px] font-semibold text-ink">{e.name}</span>
          {e.updates && <span className="text-[11px] text-ink-faint">sets</span>}
        </span>
        <span className="truncate text-[11px] text-ink-faint">{e.where}</span>
      </div>
      <table className="w-full min-w-[520px] table-fixed text-[12.5px]">
        <colgroup>
          <col className="w-10" />
          <col className="w-[30%]" />
          <col className="w-[38%]" />
          <col />
        </colgroup>
        <tbody>
          {e.fields.map((f) => (
            <FieldRow key={f.name} field={f} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function FieldRow({ field: f }: { field: Field }) {
  return (
    <tr className="border-t border-line/60 first:border-t-0">
      <td className="w-10 py-1.5 pl-3.5 align-top font-mono text-[10px] font-semibold text-ink-faint">{f.key === "pk" ? "PK" : f.key === "fk" ? "FK" : ""}</td>
      <td className="truncate py-1.5 pr-4 align-top font-mono text-ink" title={f.name}>{f.name}</td>
      <td className="py-1.5 pr-4 align-top font-mono text-ink-soft">
        {f.type}
        {f.ref && <span className="text-accent"> → {f.ref}</span>}
      </td>
      <td className="py-1.5 pr-3.5 align-top text-[12px] text-ink-faint">{f.note}</td>
    </tr>
  );
}
