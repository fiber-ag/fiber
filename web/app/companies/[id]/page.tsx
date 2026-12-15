import { redirect } from "next/navigation";

type Props = { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> };

/** Companies and assets share the topic page; old links land on the matching tab. */
export default async function CompanyPage({ params, searchParams }: Props) {
  const [{ id }, sp] = await Promise.all([params, searchParams]);
  const q = new URLSearchParams();
  if (typeof sp.mint === "string") q.set("mint", sp.mint);
  else if (sp.view === "discussion") q.set("tab", "latest");
  redirect(`/topics/${encodeURIComponent(decodeURIComponent(id))}${q.size ? `?${q}` : ""}`);
}
