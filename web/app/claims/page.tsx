import { redirect } from "next/navigation";
import { filterParams, parseFilter } from "@/lib/filters";

/** The old All claims page: its feed is now Following's Everyone scope, and its search is the search page. */
export default async function ClaimsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const filter = parseFilter(await searchParams);
  if (filter.q) redirect(`/search?${filterParams(filter)}`);
  redirect(filter.source ? `/following?scope=everyone&source=${filter.source}` : "/following?scope=everyone");
}
