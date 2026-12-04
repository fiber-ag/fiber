import type { Role } from "@/lib/types";

/** Current jobs as chips ("CEO · Tesla"); the fallback line shows when no role is known. */
export function Roles({ roles, fallback, className = "" }: { roles: Role[]; fallback: string; className?: string }) {
  if (!roles.length) return <p className={`text-ink-soft ${className}`}>{fallback}</p>;
  return (
    <ul className={`flex flex-wrap gap-1.5 ${className}`}>
      {roles.map((r) => (
        <li key={`${r.title}|${r.org}`} className="max-w-full truncate rounded-md bg-sunk px-2 py-0.5 font-medium text-ink-soft">
          {r.title}
          {r.org && <span className="text-ink-faint"> · {r.org}</span>}
        </li>
      ))}
    </ul>
  );
}
