"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

/** Paste a photo link, a headline and a profile link for one entity; saving pins them and refreshes the list. */
export function ProfilePinForm({ id, headline, url }: { id: string; headline: string | null; url: string | null }) {
  const router = useRouter();
  const [state, setState] = useState<{ busy: boolean; error: string | null; done: boolean }>({ busy: false, error: null, done: false });

  async function save(form: FormData) {
    setState({ busy: true, error: null, done: false });
    const res = await fetch("/api/profile", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id, image: form.get("image"), headline: form.get("headline"), url: form.get("url") }),
    });
    const out = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
    setState({ busy: false, error: res.ok ? null : out.error ?? "failed", done: res.ok });
    if (res.ok) router.refresh();
  }

  const input = "min-w-0 rounded-lg border border-line bg-transparent px-2.5 py-1.5 text-[13px] text-ink outline-none placeholder:text-ink-faint focus:border-ink-faint";
  return (
    <form action={save} className="mt-2 grid gap-2 sm:grid-cols-[1.2fr_1.2fr_1fr_auto]">
      <input name="image" type="url" placeholder="Photo link (right-click the photo → Copy image address)" className={input} />
      <input name="headline" defaultValue={headline ?? ""} placeholder="Headline, e.g. Research Lead, Bloomberg Intelligence" className={input} />
      <input name="url" type="url" defaultValue={url ?? ""} placeholder="Profile link" className={input} />
      <button disabled={state.busy} className="rounded-lg bg-ink px-3 py-1.5 text-[13px] font-medium text-bg disabled:opacity-50">
        {state.busy ? "Saving…" : "Save"}
      </button>
      {state.error && <p className="text-[12px] text-bear sm:col-span-4">{state.error}</p>}
      {state.done && <p className="text-[12px] text-bull sm:col-span-4">Pinned. Undo with fiber revisions / fiber undo.</p>}
    </form>
  );
}
