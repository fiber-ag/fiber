"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

async function post(url: string, body: unknown): Promise<string | null> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (res.ok) return null;
  return ((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `HTTP ${res.status}`;
}

export function SpeechToggle({ id, name, on }: { id: string; name: string; on: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function toggle() {
    setBusy(true);
    setError(await post(`/api/sources/${encodeURIComponent(id)}/speech`, { on: !on }));
    setBusy(false);
    router.refresh();
  }

  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={`Speech for ${name}`}
        disabled={busy}
        onClick={toggle}
        className={`relative h-5 w-9 rounded-full transition-colors disabled:opacity-50 ${on ? "bg-bull" : "bg-line"}`}
      >
        <span className={`absolute top-0.5 left-0.5 size-4 rounded-full bg-bg transition-transform ${on ? "translate-x-4" : ""}`} />
      </button>
      {error && <span className="text-[12px] text-bear">{error}</span>}
    </span>
  );
}

export function AdminLogin({ label = "Log in to switch", next }: { label?: string; next?: string }) {
  const router = useRouter();
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const err = await post("/api/admin/login", { token });
    setError(err);
    if (!err) {
      setToken("");
      if (next) router.push(next);
      router.refresh();
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-wrap items-center gap-2 text-[13px]">
      <label htmlFor="admin-token" className="text-ink-faint">
        Admin token
      </label>
      <input
        id="admin-token"
        type="password"
        autoComplete="current-password"
        value={token}
        onChange={(e) => setToken(e.target.value)}
        className="rounded-md border border-line bg-bg px-2 py-1"
      />
      <button type="submit" disabled={!token} className="rounded-md border border-line px-2.5 py-1 font-semibold disabled:opacity-50">
        {label}
      </button>
      {error && <span className="text-bear">{error}</span>}
    </form>
  );
}

export function AdminLogout() {
  const router = useRouter();
  return (
    <button
      type="button"
      onClick={async () => {
        await post("/api/admin/logout", {});
        router.refresh();
      }}
      className="text-accent hover:underline"
    >
      Log out
    </button>
  );
}
