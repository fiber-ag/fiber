import { inspectSolanaMint } from "@/lib/solana";
import { isSolanaAddress } from "@/lib/solana-parse";

export async function GET(req: Request) {
  const mint = new URL(req.url).searchParams.get("mint")?.trim() ?? "";
  if (!isSolanaAddress(mint)) {
    return Response.json({ error: "Enter a valid Solana base58 mint address (32 to 44 characters)." }, { status: 400 });
  }
  try {
    const result = await inspectSolanaMint(mint);
    if (!result) {
      return Response.json({ error: `No CoinGecko Solana pool or token found for ${mint}.` }, { status: 404 });
    }
    return Response.json(result);
  } catch {
    return Response.json({ error: "CoinGecko onchain data is temporarily unavailable." }, { status: 502 });
  }
}
