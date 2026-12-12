"use client";

import { useState } from "react";

/**
 * An article's own picture, hotlinked from the publisher (any host, so not through next/image). Given several, a picture
 * that fails to load gives way to the next; when none loads it shows `fallback`, or removes itself rather than leaving a
 * broken box.
 */
export function StoryImage({ src, className = "", eager = false, fallback = null }: {
  src: string | string[];
  className?: string;
  eager?: boolean;
  fallback?: React.ReactNode;
}) {
  const srcs = [src].flat();
  const [at, setAt] = useState(0);
  if (at >= srcs.length) return fallback;
  const failed = () => setAt((i) => (i === at ? i + 1 : i));
  return (
    <div className={`overflow-hidden rounded-lg bg-sunk ${className}`}>
      <img
        key={srcs[at]}
        src={srcs[at]}
        alt=""
        loading={eager ? "eager" : "lazy"}
        referrerPolicy="no-referrer"
        onError={failed}
        // An image that failed before hydration never fires onError; check once it is in the DOM.
        ref={(img) => {
          if (img?.complete && img.naturalWidth === 0) failed();
        }}
        className="size-full object-cover"
      />
    </div>
  );
}
