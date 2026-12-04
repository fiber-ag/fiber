"use client";

import { useState } from "react";

/**
 * An article's own picture, hotlinked from the publisher (any host, so not through next/image).
 * A picture that fails to load removes itself rather than leaving a broken box.
 */
export function StoryImage({ src, className = "", eager = false }: { src: string; className?: string; eager?: boolean }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <div className={`overflow-hidden rounded-lg bg-sunk ${className}`}>
      <img
        src={src}
        alt=""
        loading={eager ? "eager" : "lazy"}
        referrerPolicy="no-referrer"
        onError={() => setFailed(true)}
        // An image that failed before hydration never fires onError; check once it is in the DOM.
        ref={(img) => {
          if (img?.complete && img.naturalWidth === 0) setFailed(true);
        }}
        className="size-full object-cover"
      />
    </div>
  );
}
