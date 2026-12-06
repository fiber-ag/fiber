import { MemoryGraphView } from "@/components/MemoryGraphView";
import { memoryGraph } from "@/lib/memory-graph";

export const dynamic = "force-dynamic";

/** Everything Fiber remembers, as one graph: claims, who said them, what they name, and what the agents learned. */
export default async function MemoryPage() {
  const graph = await memoryGraph();
  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">Memory</h1>
        <p className="mt-1 max-w-2xl text-[13px] text-ink-soft">
          Live claims and the people, tokens and organizations they name, the events they point to, and the lessons the agents keep.
          Hubs are entities; hover a node to light its links, drag to move, scroll to zoom, click for details.
        </p>
      </div>
      <MemoryGraphView graph={graph} />
    </div>
  );
}
