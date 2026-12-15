"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

export function PeopleFilter({ q, tab }: { q: string; tab: string }) {
  const router = useRouter();
  const [value, setValue] = useState(q);
  const input = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  // "Clear filter" and tab links change q without typing.
  useEffect(() => {
    if (document.activeElement !== input.current) setValue(q);
  }, [q]);

  const go = (next: string) => {
    clearTimeout(timer.current);
    const params = new URLSearchParams();
    if (tab) params.set("tab", tab);
    if (next.trim()) params.set("q", next.trim());
    router.replace(params.size ? `/people?${params}` : "/people", { scroll: false });
  };

  return (
    <form
      action="/people"
      role="search"
      className="relative w-full sm:ml-auto sm:w-[290px]"
      onSubmit={(e) => {
        e.preventDefault();
        go(value);
      }}
    >
      <input
        ref={input}
        type="search"
        name="q"
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
          clearTimeout(timer.current);
          const next = e.target.value;
          timer.current = setTimeout(() => go(next), 250);
        }}
        autoComplete="off"
        placeholder="Filter by name"
        aria-label="Filter by name"
        className="h-10 w-full rounded-lg border border-line pl-3 pr-11 outline-none focus:border-accent"
      />
      <button
        aria-label="Find people or companies"
        className="absolute inset-y-0 right-0 grid w-10 place-items-center text-ink-soft"
      >
        <svg className="size-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <circle cx="10" cy="10" r="7" />
          <path d="m15 15 6 6" />
        </svg>
      </button>
    </form>
  );
}
