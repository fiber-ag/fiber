import { useId } from "react";

/** Why a stream voice carries a name: hover or focus the mark to read the transcript line it was named from. Below
 *  `sm` the tooltip spans the nearest positioned ancestor (the card header or transcript turn), so it never overflows. */
export function Evidence({ evidence, role }: { evidence: string; role: string | null }) {
  const id = useId();
  return (
    <span className="group inline-flex align-middle sm:relative">
      <button
        type="button"
        aria-describedby={id}
        aria-label="How this speaker was named"
        className="grid size-4 place-items-center rounded-full border border-line text-[10px] font-bold leading-none text-ink-faint hover:border-ink-faint hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
      >
        i
      </button>
      <span
        id={id}
        role="tooltip"
        className="pointer-events-none absolute top-full right-0 left-0 z-30 mt-1.5 hidden rounded-lg border border-line bg-surface p-3 text-left text-[13px] font-normal leading-snug whitespace-normal text-ink-soft shadow-lg group-focus-within:block group-hover:block sm:right-auto sm:w-72"
      >
        <EvidenceText evidence={evidence} role={role} />
      </span>
    </span>
  );
}

export function EvidenceText({ evidence, role }: { evidence: string; role: string | null }) {
  return (
    <>
      Named from the transcript: <q className="text-ink">{evidence}</q>
      {role && <span className="mt-1 block text-ink-faint">Role: {role}</span>}
    </>
  );
}
