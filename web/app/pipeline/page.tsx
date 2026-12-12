import Link from "next/link";
import { PipelineDiagram } from "@/components/PipelineDiagram";
import { PIPELINES, pickPipeline } from "@/lib/pipelines";
import { xLive } from "@/lib/x-live";

export const dynamic = "force-dynamic";

const LIVE_TIMEOUT_MS = 5_000;

async function loadXLive() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        console.error("xLive timed out after 5s");
        resolve(undefined);
      }, LIVE_TIMEOUT_MS);
    });
    return await Promise.race([
      xLive().catch((e) => {
        console.error(e);
        return undefined;
      }),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** How data moves through one of Fiber's pipelines, as a diagram: each process and the data it hands on. */
export default async function PipelinePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = (await searchParams).section;
  const pipeline = pickPipeline(typeof raw === "string" ? raw : undefined);
  const live = pipeline.id === "x" ? await loadXLive() : undefined;

  return (
    <div data-full data-fill className="flex h-full min-h-[600px] flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-[26px] leading-tight font-light tracking-[-0.02em] text-ink sm:text-[28px]">Pipeline</h1>
          <p className="mt-1 max-w-[680px] text-[13.5px] leading-relaxed text-ink-soft">{pipeline.summary}</p>
        </div>
        <nav className="flex gap-1 border-b border-line" aria-label="Pipelines">
          {PIPELINES.map((p) => (
            <Link
              key={p.id}
              href={`/pipeline?section=${p.id}`}
              aria-current={p.id === pipeline.id ? "page" : undefined}
              className={`-mb-px border-b-2 px-3 py-2 text-[13px] font-medium ${p.id === pipeline.id ? "border-accent text-ink" : "border-transparent text-ink-soft hover:text-ink"}`}
            >
              {p.label}
            </Link>
          ))}
        </nav>
      </div>
      <PipelineDiagram key={pipeline.id} pipeline={pipeline} live={live} />
    </div>
  );
}
