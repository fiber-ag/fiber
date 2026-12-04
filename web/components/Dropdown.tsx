"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";

export type Option<T extends string> = {
  value: T;
  label: string;
  icon?: React.ReactNode;
  /** Right-aligned secondary text, such as a count. */
  hint?: string;
  /** Consecutive options with the same group share one heading. */
  group?: string;
};

type Props<T extends string> = {
  label: string;
  value: T;
  options: Option<T>[];
  onChange: (value: T) => void;
  /** What the closed control shows. */
  children: React.ReactNode;
  searchable?: boolean;
  width?: number;
  /** Which edge of the trigger the menu lines up with; "right" keeps a menu at a container's right edge on screen. */
  align?: "left" | "right";
};

/** Rendering hundreds of rows on every keystroke is wasted work; search narrows past this. */
const MAX_ROWS = 80;

/** A themed listbox: click or Enter opens it, arrows move, Enter picks, Escape or a click outside closes. */
export function Dropdown<T extends string>({ label, value, options, onChange, children, searchable = false, width = 220, align = "left" }: Props<T>) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const id = useId();

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (q ? options.filter((o) => o.label.toLowerCase().includes(q) || o.value.toLowerCase().includes(q)) : options).slice(0, MAX_ROWS);
  }, [options, query]);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  useEffect(() => {
    list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  function show() {
    setQuery("");
    setActive(Math.max(0, options.findIndex((o) => o.value === value)));
    setOpen(true);
  }

  function choose(o: Option<T> | undefined) {
    if (!o) return;
    onChange(o.value);
    setOpen(false);
    trigger.current?.focus();
  }

  function onKey(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown") setActive((i) => Math.min(shown.length - 1, i + 1));
    else if (e.key === "ArrowUp") setActive((i) => Math.max(0, i - 1));
    else if (e.key === "Enter") choose(shown[active]);
    else if (e.key === "Escape") {
      setOpen(false);
      trigger.current?.focus();
    } else return;
    e.preventDefault();
  }

  return (
    // Keys are handled here so they work whether focus sits on the trigger, the search box or the list.
    <div ref={root} className="relative shrink-0" onKeyDown={open ? onKey : undefined}>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={label}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={(e) => {
          if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
            e.preventDefault();
            show();
          }
        }}
        className={`inline-flex items-center gap-1.5 rounded-md px-2 py-1 font-mono text-[12px] font-semibold text-ink hover:bg-sunk ${open ? "bg-sunk" : ""}`}
      >
        {children}
        <svg viewBox="0 0 24 24" className={`size-3.5 text-ink-faint transition-transform ${open ? "rotate-180" : ""}`} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>

      {open && (
        <div
          style={{ width }}
          className={`absolute top-full ${align === "right" ? "right-0" : "left-0"} z-40 mt-1 overflow-hidden rounded-lg border border-line bg-surface shadow-2xl shadow-black/50`}
        >
          {searchable && (
            <div className="flex items-center gap-2 border-b border-line px-2.5">
              <svg viewBox="0 0 24 24" className="size-3.5 shrink-0 text-ink-faint" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <circle cx="11" cy="11" r="7" />
                <path d="M20 20l-3.5-3.5" />
              </svg>
              <input
                autoFocus
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActive(0);
                }}
                placeholder="Search"
                aria-label={`Search ${label.toLowerCase()}`}
                aria-controls={id}
                aria-activedescendant={shown[active] ? `${id}-${active}` : undefined}
                className="h-9 min-w-0 flex-1 bg-transparent font-mono text-[12px] text-ink outline-none placeholder:text-ink-faint"
              />
            </div>
          )}
          <ul
            ref={list}
            id={id}
            role="listbox"
            aria-label={label}
            tabIndex={searchable ? -1 : 0}
            autoFocus={!searchable}
            aria-activedescendant={!searchable && shown[active] ? `${id}-${active}` : undefined}
            className="max-h-72 overflow-y-auto py-1 outline-none"
          >
            {shown.length === 0 && <li className="px-3 py-2 text-[12px] text-ink-faint">No match</li>}
            {shown.map((o, i) => (
              <li key={o.value} role="presentation">
                {o.group && o.group !== shown[i - 1]?.group && (
                  <p className="px-3 pt-2 pb-1 text-[10px] tracking-wider text-ink-faint uppercase">{o.group}</p>
                )}
                <div
                  id={`${id}-${i}`}
                  data-index={i}
                  role="option"
                  aria-selected={o.value === value}
                  onPointerMove={() => setActive(i)}
                  onClick={() => choose(o)}
                  className={`flex cursor-pointer items-center gap-2 px-3 py-1.5 font-mono text-[12px] ${i === active ? "bg-sunk text-ink" : "text-ink-soft"}`}
                >
                  {o.icon}
                  <span className={o.value === value ? "font-semibold text-ink" : ""}>{o.label}</span>
                  {o.hint && <span className="ml-auto text-[11px] text-ink-faint tabular-nums">{o.hint}</span>}
                  {o.value === value && !o.hint && <span className="ml-auto text-accent">✓</span>}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
