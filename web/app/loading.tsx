export default function Loading() {
  return (
    <div role="status" aria-label="Loading" className="mx-auto max-w-[1080px] animate-pulse p-8">
      <div className="mb-5 h-8 w-56 rounded-md bg-line" />
      <div className="space-y-3">
        {[0, 1, 2, 3, 4].map((i) => <div key={i} className="h-20 rounded-xl border border-line bg-bg" />)}
      </div>
    </div>
  );
}
