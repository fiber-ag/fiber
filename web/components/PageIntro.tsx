import { Halftone } from "./Halftone";

export type Fact = { label: string; value: React.ReactNode };

/**
 * A page's title block: a halftone figure, a small section label, a large light title, and a row of facts split by
 * hairlines (date, type, version and the like).
 */
export function PageIntro({ section, title, facts, art = true }: { section: string; title: string; facts: Fact[]; art?: boolean }) {
  return (
    <header className="pt-8">
      {art && <Halftone className="mx-auto h-auto w-full max-w-[520px] opacity-90" />}
      <p className="mt-6 flex items-center gap-2 text-[13.5px] text-ink-faint">
        <span className="size-1.5 rounded-full bg-ink-faint" aria-hidden />
        {section}
      </p>
      <h1 className="mt-2 text-[34px] leading-[1.15] font-light tracking-tight text-ink sm:text-[38px]">{title}</h1>
      {facts.length > 0 && (
        <dl className="mt-7 grid grid-cols-2 border-y border-line sm:grid-cols-4">
          {facts.map((f, i) => (
            <div key={f.label} className={`py-3 sm:px-5 ${i % 4 === 0 ? "sm:pl-0" : "sm:border-l sm:border-line"} ${i % 2 === 1 ? "pl-4" : ""}`}>
              <dt className="text-[12.5px] text-ink-faint">{f.label}</dt>
              <dd className="mt-0.5 text-[14.5px] text-ink tabular-nums">{f.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </header>
  );
}
