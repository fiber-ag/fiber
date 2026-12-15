export function PlatformLogo({ platform }: { platform: "x" | "youtube" }) {
  return platform === "x" ? (
    <svg aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="currentColor" className="shrink-0 text-ink">
      <path d="M18.9 1.15h3.68l-8.04 9.19L24 22.85h-7.41l-5.8-7.59-6.64 7.59H.47l8.6-9.83L0 1.15h7.6l5.24 6.93 6.06-6.93Zm-1.29 19.5h2.04L6.49 3.24H4.3l13.31 17.41Z" fillRule="evenodd" />
    </svg>
  ) : (
    <svg aria-hidden="true" width="20" height="14" viewBox="0 0 20 14" className="shrink-0">
      <path fill="#ff0033" d="M19.6 2.2A2.5 2.5 0 0 0 17.8.4C16.3 0 10 0 10 0S3.7 0 2.2.4A2.5 2.5 0 0 0 .4 2.2C0 3.7 0 7 0 7s0 3.3.4 4.8a2.5 2.5 0 0 0 1.8 1.8C3.7 14 10 14 10 14s6.3 0 7.8-.4a2.5 2.5 0 0 0 1.8-1.8C20 10.3 20 7 20 7s0-3.3-.4-4.8Z" />
      <path fill="white" d="M8 4v6l5.2-3Z" />
    </svg>
  );
}
