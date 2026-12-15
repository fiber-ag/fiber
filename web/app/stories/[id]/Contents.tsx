"use client";

import { useEffect, useRef, useState } from "react";

/** How far below the top of the window a section's top may sit and still count as the one being read. */
const LINE = 140;

/** The story page's contents list; the section under the reading line is marked as the current one. */
export function Contents({ items }: { items: { id: string; label: string }[] }) {
  const [current, setCurrent] = useState<string | undefined>(items[0]?.id);
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const update = () => {
      const atEnd = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
      const passed = items.filter(item => (document.getElementById(item.id)?.getBoundingClientRect().top ?? Infinity) <= LINE);
      setCurrent((atEnd ? items.at(-1) : passed.at(-1) ?? items[0])?.id);
    };
    update();
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
    };
  }, [items]);
  // On a phone the list is a strip that scrolls sideways; keep the current entry in view without moving the page.
  useEffect(() => {
    const strip = nav.current;
    const link = strip?.querySelector<HTMLElement>("[aria-current]");
    if (strip && link) strip.scrollTo({ left: link.offsetLeft - (strip.clientWidth - link.offsetWidth) / 2, behavior: "smooth" });
  }, [current]);
  return (
    <nav ref={nav} aria-label="On this page"
      className="sticky top-[var(--header-height)] z-30 -mx-5 flex gap-2 overflow-x-auto border-b border-line bg-canvas px-5 py-2 text-sm [scrollbar-width:none] sm:-mx-10 sm:px-10 lg:top-24 lg:z-auto lg:mx-0 lg:block lg:overflow-visible lg:border-0 lg:bg-transparent lg:p-0">
      {items.map(item => (
        <a key={item.id} href={`#${item.id}`} aria-current={item.id === current ? "location" : undefined}
          className="shrink-0 rounded-full border border-line bg-bg px-3 py-1 whitespace-nowrap text-ink-soft transition-colors aria-[current]:border-ink aria-[current]:bg-ink aria-[current]:text-bg lg:block lg:rounded-none lg:border-0 lg:border-l-2 lg:bg-transparent lg:py-1.5 lg:pr-0 lg:pl-3.5 lg:whitespace-normal lg:hover:border-accent lg:hover:text-ink lg:aria-[current]:border-accent lg:aria-[current]:bg-transparent lg:aria-[current]:font-semibold lg:aria-[current]:text-ink">
          {item.label}
        </a>
      ))}
    </nav>
  );
}
