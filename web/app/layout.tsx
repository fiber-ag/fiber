import type { Metadata } from "next";
import { Schibsted_Grotesk } from "next/font/google";
import Link from "next/link";
import { connection } from "next/server";
import { LabelCount } from "@/components/LabelCount";
import { Nav } from "@/components/Nav";
import { ThemeToggle } from "@/components/ThemeToggle";
import { labelCount } from "@/lib/queries";
import "./globals.css";

const font = Schibsted_Grotesk({ subsets: ["latin"], variable: "--font-schibsted" });

export const metadata: Metadata = {
  title: "Fiber",
  description: "Market intelligence terminal",
};

// Runs before paint so a stored theme never flashes the other one.
const themeScript = `try{var t=localStorage.getItem("theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}`;

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The label counter is read per request, never baked into a prerendered page.
  await connection();
  const labelled = await labelCount();
  return (
    <html lang="en" className={font.variable} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="min-h-dvh font-sans">
        <header className="sticky top-0 z-20 border-b border-line bg-bg/90 backdrop-blur">
          <div className="mx-auto flex h-[60px] max-w-[1352px] items-center gap-4 px-4 sm:px-6">
            <Link href="/" className="text-[17px] font-semibold tracking-tight">
              Fiber
            </Link>
            <Nav />
            <div className="ml-auto flex items-center gap-3">
              <LabelCount initial={labelled} />
              <ThemeToggle />
            </div>
          </div>
        </header>
        <main className="mx-auto max-w-[1352px] px-4 py-6 sm:px-6">{children}</main>
        <footer className="mx-auto max-w-[1352px] px-4 pb-8 text-xs text-ink-faint sm:px-6">
          Market data from{" "}
          <a href="https://www.coingecko.com/" className="hover:underline">
            CoinGecko
          </a>
          . Moves are what the market did after a claim, not what the claim caused.
        </footer>
      </body>
    </html>
  );
}
