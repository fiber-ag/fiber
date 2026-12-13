import { Page } from "@/components/Page";

// Shown the moment a link is clicked, while the server renders the next page.
export default function Loading() {
  return (
    <Page>
      <div role="status" aria-label="Loading" className="max-w-[1080px] animate-pulse">
        <div className="mb-5 h-8 w-56 rounded-md bg-line" />
        <div className="space-y-3">
          {[0, 1, 2, 3, 4].map((i) => <div key={i} className="h-20 rounded-xl border border-line bg-bg" />)}
        </div>
      </div>
    </Page>
  );
}
