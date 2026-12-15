"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

export function AdminGateForm({ next }: { next: string }) {
  const router = useRouter();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!token || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error ?? `HTTP ${res.status}`);
        return;
      }
      setToken("");
      router.push(next);
      router.refresh();
    } catch {
      setError("Could not reach the server");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <div className="space-y-1.5">
        <label htmlFor="admin-gate-token" className="block text-[13px] font-medium text-ink">
          Admin token
        </label>
        <input
          id="admin-gate-token"
          type="password"
          autoComplete="current-password"
          autoFocus
          placeholder="Enter FIBER_ADMIN_TOKEN"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          className="h-10 w-full rounded-lg border border-line bg-bg px-3 text-sm text-ink placeholder:text-ink-faint focus:border-accent focus:outline-none"
        />
      </div>
      {error && (
        <p role="alert" className="rounded-lg border border-bear/25 bg-bear/5 px-3 py-2 text-[13px] text-bear">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={!token || busy}
        className="flex h-10 w-full cursor-pointer items-center justify-center rounded-lg bg-accent px-4 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
      >
        {busy ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}
