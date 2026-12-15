import Link from "next/link";
import { cookies } from "next/headers";
import { AdminLogout } from "@/components/SpeechControls";
import { ADMIN_COOKIE, adminToken, developerAllowed, isAdmin, safeNextPath } from "@/lib/admin";
import { AdminGateForm } from "./AdminGateForm";

export const dynamic = "force-dynamic";

export default async function AdminPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const rawNext = typeof sp.next === "string" ? sp.next : undefined;
  const next = safeNextPath(rawNext);
  const cookie = (await cookies()).get(ADMIN_COOKIE)?.value;
  const admin = isAdmin(cookie);
  const devOpen = developerAllowed(cookie);

  return (
    <div className="mx-auto flex min-h-[calc(100dvh-var(--header-height)-4rem)] max-w-md flex-col justify-center px-4 py-12">
      <div className="rounded-xl border border-line bg-bg p-7">
        <div className="mb-6 space-y-2">
          <div className="flex size-10 items-center justify-center rounded-lg bg-accent-chip text-accent">
            <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="size-5">
              <rect width="18" height="11" x="3" y="11" rx="2" />
              <path d="M7 11V7a5 5 0 0 1 10 0v4" />
            </svg>
          </div>
          <h1 className="text-[22px] font-semibold tracking-tight text-ink">Developer access</h1>
          <p className="text-[13px] leading-relaxed text-ink-soft">
            {rawNext ? (
              <>
                Sign in with the admin token to open <code className="rounded bg-surface px-1.5 py-0.5 font-mono text-[12px] text-ink">{next}</code>.
              </>
            ) : (
              "Sign in with the admin token to unlock developer tools, pipeline monitors, and live logs."
            )}
          </p>
        </div>

        {admin ? (
          <div className="space-y-4">
            <p className="rounded-lg border border-bull/25 bg-bull/5 px-3 py-2 text-[13px] text-bull">
              Signed in as admin.
            </p>
            <div className="flex items-center justify-between gap-3 text-sm">
              <Link
                href={next}
                className="inline-flex h-10 items-center justify-center rounded-lg bg-accent px-4 font-medium text-white transition-opacity hover:opacity-90"
              >
                Continue to {next}
              </Link>
              <AdminLogout />
            </div>
          </div>
        ) : adminToken() ? (
          <AdminGateForm next={next} />
        ) : devOpen ? (
          <div className="space-y-3 text-[13px] text-ink-soft">
            <p>
              Developer pages are open in local development because <code>FIBER_ADMIN_TOKEN</code> is not set.
            </p>
            <Link href={next} className="inline-block font-medium text-accent hover:underline">
              Continue to {next} →
            </Link>
          </div>
        ) : (
          <p className="rounded-lg border border-line bg-surface px-3 py-2.5 text-[13px] text-ink-soft">
            Admin login is disabled on this server. Set <code>FIBER_ADMIN_TOKEN</code> in <code>.env</code> and restart the web app.
          </p>
        )}
      </div>

      <p className="mt-4 text-center text-[13px] text-ink-faint">
        <Link href="/" className="hover:text-ink hover:underline">
          ← Back to Fiber
        </Link>
      </p>
    </div>
  );
}
