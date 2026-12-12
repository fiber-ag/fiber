import { redirect } from "next/navigation";
import TopicsPage from "./topics/page";

export const dynamic = "force-dynamic";

type Params = Record<string, string | string[] | undefined>;

/** The Following feed's old home-page filters; a link carrying any of them now goes to /following. */
const FOLLOWING_KEYS = ["scope", "kind", "sort", "source"];

/** Home is Topics. Links from when Following was home keep their feed by forwarding to /following. */
export default async function HomePage({ searchParams }: { searchParams: Promise<Params> }) {
  const sp = await searchParams;
  if (FOLLOWING_KEYS.some((k) => sp[k] !== undefined)) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(sp)) for (const x of [v ?? []].flat()) p.append(k, x);
    redirect(`/following?${p}`);
  }
  return TopicsPage({ searchParams: Promise.resolve(sp) });
}
