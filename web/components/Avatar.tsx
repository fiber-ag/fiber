"use client";

import Image from "next/image";
import { useEffect, useState } from "react";
import { initials } from "@/lib/format";

type Props = { name: string; image: string | null; fallback?: string; person?: boolean; portrait?: boolean; fallbackClassName?: string; className?: string };

/** A portrait fills a circle; a logo sits inside a white, hairline-bordered tile so marks of any colour and shape read alike. */
export function Avatar({ name, image, fallback, person = true, portrait = false, fallbackClassName, className = "size-10 text-[13px]" }: Props) {
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [image]);
  const shape = portrait ? "" : person ? "rounded-full" : "rounded-lg";
  if (!image || failed) {
    return (
      <div className={fallbackClassName ?? `grid shrink-0 place-items-center font-semibold text-ink-soft ${person ? "bg-sunk" : "border border-line bg-white"} ${shape} ${className}`}>
        {fallback ?? initials(name)}
      </div>
    );
  }
  return (
    <Image
      src={image}
      alt=""
      width={portrait ? 480 : 80}
      height={portrait ? 480 : 80}
      onError={() => setFailed(true)}
      // An image that failed before hydration never fires onError; check once it is in the DOM.
      ref={(img) => {
        if (img?.complete && img.naturalWidth === 0) setFailed(true);
      }}
      className={`shrink-0 ${shape} ${person ? "bg-sunk object-cover" : "border border-line bg-white object-contain p-[0.45em]"} ${className}`}
    />
  );
}
