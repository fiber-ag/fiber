import Link from "next/link";
import { listTopics, type Topic } from "@/lib/people";

function TopicLinks({ topics }: { topics: Topic[] }) {
  return (
    <ul>
      {topics.map(topic => (
        <li key={topic.id}>
          <Link
            href={`/topics/${encodeURIComponent(topic.id)}?days=7`}
            className="group block px-5 py-2.5 transition-colors hover:bg-surface"
          >
            <span className="block text-xs text-ink-soft">
              {topic.people} {topic.people === 1 ? "voice" : "voices"} · {topic.claims} {topic.claims === 1 ? "statement" : "statements"}
            </span>
            <span className="mt-0.5 block font-semibold tracking-tight wrap-anywhere group-hover:text-accent">{topic.name}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

export async function TrendingTopics() {
  const topics = await listTopics({ days: 7, limit: 10 });
  if (!topics.length) return null;
  return (
    <nav aria-label="Trending topics" className="overflow-hidden rounded-[18px] border border-line bg-white pb-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 px-5 pt-4 pb-1">
        <h2 className="text-xl font-semibold tracking-tight">What’s happening</h2>
        <span className="text-xs text-ink-soft">Past 7 days</span>
      </div>
      <TopicLinks topics={topics.slice(0, 3)} />
      {topics.length > 3 && (
        <details className="group/more">
          <summary className="cursor-pointer list-none px-5 py-2.5 text-sm font-medium text-accent hover:bg-surface [&::-webkit-details-marker]:hidden">
            <span className="group-open/more:hidden">Show more</span>
            <span className="hidden group-open/more:inline">Show less</span>
          </summary>
          <TopicLinks topics={topics.slice(3)} />
        </details>
      )}
    </nav>
  );
}
