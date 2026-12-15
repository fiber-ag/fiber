import { MemoryGraphView } from "@/components/MemoryGraphView";
import { memoryGraph } from "@/lib/memory-graph";

export const dynamic = "force-dynamic";

/** Everything Fiber remembers, as one graph: claims, who said them, what they name, and what the agents learned. */
export default async function MemoryPage() {
  const graph = await memoryGraph();
  return (
    <div data-fill className="flex h-full flex-col gap-4">
      <div>
        <h1 className="text-[30px] leading-tight font-light tracking-tight text-ink">Memory</h1>
        <p className="mt-1 max-w-2xl text-[13px] text-ink-soft">
          Live claims from the last 14 days and the people, tokens and organizations they name, the events they point to, and the lessons the agents keep.
          Each disc is a topic the graph falls into on its own; click one, or pick it from the list, to fly in. Hover a node
          to light its links, drag to move, scroll to zoom, click for details.
        </p>
      </div>
      <MemoryGraphView graph={graph} />
    </div>
  );
}
