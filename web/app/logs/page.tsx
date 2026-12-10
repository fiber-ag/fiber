import { cookies } from "next/headers";
import { LiveLogs } from "@/components/LiveLogs";
import { AdminLogin, AdminLogout } from "@/components/SpeechControls";
import { ADMIN_COOKIE, adminToken, isAdmin } from "@/lib/admin";
import { editable } from "@/lib/profile-edit";

export const dynamic = "force-dynamic";

export default async function LogsPage() {
  const admin = isAdmin((await cookies()).get(ADMIN_COOKIE)?.value);
  const open = editable() || admin;
  return (
    <div data-full data-fill className="flex h-full flex-col gap-4">
      <header className="flex flex-wrap items-baseline justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-semibold tracking-tight">Logs</h1>
          <p className="text-[13px] text-ink-faint">What <code>pnpm start</code> prints, live: the web app and every loop it runs.</p>
        </div>
        {admin && <AdminLogout />}
      </header>
      {open ? (
        <LiveLogs />
      ) : adminToken() ? (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3 text-[13px]">
          <span className="text-ink-soft">Logs can hold hosts, URLs and errors, so they are for the admin only.</span>
          <AdminLogin label="Log in to view" />
        </div>
      ) : (
        <p className="rounded-xl border border-line bg-surface px-4 py-3 text-[13px] text-ink-soft">
          Logs are off on this server: set <code>FIBER_ADMIN_TOKEN</code> in <code>.env</code> and restart the web app.
        </p>
      )}
    </div>
  );
}
