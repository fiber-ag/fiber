import { useId, type CSSProperties } from "react";

// Brush strokes traced along the centerline of fiber-logo.png (208x213): the stem with its hook, then the crossbar.
const STEM = "M54 206 C72 186 84 160 88 138 C93 110 98 80 104 58 C110 40 125 30 142 29 C152 28 160 31 166 36";
const BAR = "M52 134 C58 116 80 104 105 98 C125 93 145 90 160 83";

// label="" hides it from assistive tech, for when the surrounding text already announces loading.
export function LogoSpinner({ size = 56, label = "Loading" }: { size?: number; label?: string }) {
  const id = useId();
  const a11y = label ? { role: "status", "aria-label": label } : { "aria-hidden": true };
  return (
    <span {...a11y} className="logo-spinner" style={{ "--size": `${size}px` } as CSSProperties}>
      <span className="logo-spinner-stage">
        <span className="logo-spinner-ghost" />
        <svg viewBox="0 0 208 213" className="logo-spinner-ink">
          <filter id={`${id}f`}>
            <feTurbulence type="fractalNoise" baseFrequency="0.09" numOctaves="2" />
            <feDisplacementMap in="SourceGraphic" scale="10" />
          </filter>
          <mask id={`${id}m`}>
            <g filter={`url(#${id}f)`} fill="none" stroke="#fff" strokeLinecap="round" strokeWidth="46">
              <path className="logo-brush-stem" d={STEM} pathLength={1} />
              <path className="logo-brush-bar" d={BAR} pathLength={1} />
            </g>
          </mask>
          <image href="/fiber-logo.png" width="208" height="213" mask={`url(#${id}m)`} />
        </svg>
        <span className="logo-spinner-shine" />
      </span>
      <span className="logo-spinner-shadow" />
    </span>
  );
}
