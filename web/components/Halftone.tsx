/**
 * A halftone print of fibres crossing: strands drawn as sine curves, rendered as a grid of ink dots whose size is how
 * close the grid point lies to a strand, fading out toward the edges. Deterministic, so server and client agree.
 */
export function Halftone({ width = 560, height = 210, step = 6, className = "" }: { width?: number; height?: number; step?: number; className?: string }) {
  const strands = [
    { a: 52, f: 1.3, p: 0.0, y: 0.5, w: 15 },
    { a: 38, f: 2.1, p: 1.7, y: 0.46, w: 9 },
    { a: 64, f: 0.9, p: 3.4, y: 0.55, w: 11 },
    { a: 28, f: 3.0, p: 0.6, y: 0.42, w: 6 },
    { a: 46, f: 1.7, p: 4.6, y: 0.6, w: 7 },
  ];
  const dots: string[] = [];
  for (let y = step / 2; y < height; y += step) {
    for (let x = step / 2; x < width; x += step) {
      const t = (x / width) * Math.PI * 2;
      let ink = 0;
      for (const s of strands) {
        const cy = height * s.y + s.a * Math.sin(t * s.f + s.p);
        const d = Math.abs(y - cy);
        ink += Math.exp(-(d * d) / (2 * s.w * s.w));
      }
      // Fade toward the left and right edges, the way the printed figure trails off.
      const edge = Math.sin((x / width) * Math.PI) ** 0.8;
      const r = Math.min(1, ink) * edge * (step * 0.48);
      if (r > 0.35) dots.push(`M${(x + r).toFixed(1)} ${y}a${r.toFixed(2)} ${r.toFixed(2)} 0 1 0 ${(-2 * r).toFixed(2)} 0a${r.toFixed(2)} ${r.toFixed(2)} 0 1 0 ${(2 * r).toFixed(2)} 0`);
    }
  }
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className={className} role="img" aria-label="Fibres crossing, printed as halftone dots">
      <path d={dots.join("")} fill="var(--ink)" />
    </svg>
  );
}
