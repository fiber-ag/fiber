import { initials } from "@/lib/format";

type Props = { name: string; image: string | null; fallback?: string; person?: boolean; className?: string };

/** A portrait fills a circle; a logo sits inside a light tile so dark marks stay visible in the dark theme. */
export function Avatar({ name, image, fallback, person = true, className = "size-10 text-[13px]" }: Props) {
  const shape = person ? "rounded-full" : "rounded-lg";
  if (!image) {
    return (
      <div className={`grid shrink-0 place-items-center bg-sunk font-semibold text-ink-soft ${shape} ${className}`}>
        {fallback ?? initials(name)}
      </div>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element -- remote Commons/CoinGecko images of unknown size; next/image would need every host allow-listed
    <img
      src={image}
      alt=""
      loading="lazy"
      className={`shrink-0 ${shape} ${person ? "bg-sunk object-cover" : "bg-white object-contain p-1"} ${className}`}
    />
  );
}
