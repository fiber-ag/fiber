export function CoinGeckoCredit({ compact = false }: { compact?: boolean }) {
  return (
    <a href="https://www.coingecko.com/" target="_blank" rel="noreferrer"
      className={`inline-flex shrink-0 items-center font-normal text-ink-soft hover:underline ${compact ? "gap-1 text-[11px]" : "gap-1.5 text-xs"}`}>
      <img src="/coingecko.png" alt="" width={compact ? 13 : 16} height={compact ? 13 : 16} className="rounded-full" />
      Powered by CoinGecko
    </a>
  );
}
