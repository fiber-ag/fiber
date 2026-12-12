import "server-only";
import { cookies } from "next/headers";
import { PREFS_COOKIE, parsePrefs, type Prefs } from "./prefs.ts";

/** The reader's prefs, from the cookie their browser sent with this request. */
export async function readPrefs(): Promise<Prefs> {
  return parsePrefs((await cookies()).get(PREFS_COOKIE)?.value);
}
