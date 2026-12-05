import type { Metadata } from "next";
import { Geist, Geist_Mono, Unbounded } from "next/font/google";
import Image from "next/image";
import Link from "next/link";
import { connection } from "next/server";
import { LabelCount } from "@/components/LabelCount";
import { Nav } from "@/components/Nav";
import { labelCount } from "@/lib/queries";
import "./globals.css";

// Unbounded for the brand, Geist for reading, Geist Mono for figures.
const sans = Geist({ subsets: ["latin"], variable: "--font-geist-sans" });
const mono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono" });
const display = Unbounded({ subsets: ["latin"], weight: ["400", "500"], variable: "--font-unbounded" });

export const metadata: Metadata = {
  title: "Fiber",
  description: "Market intelligence terminal",
};


export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The label counter is read per request, never baked into a prerendered page.
  await connection();
  const labelled = await labelCount();
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable} ${display.variable}`} suppressHydrationWarning>
      <body className="min-h-dvh font-sans">
        <div className="mx-auto flex max-w-[1280px] flex-col lg:flex-row">
          <header className="sticky top-0 z-30 flex h-[53px] items-center gap-3 border-b border-line bg-bg/85 px-3 backdrop-blur lg:h-dvh lg:w-[88px] lg:shrink-0 lg:flex-col lg:items-start lg:gap-2 lg:border-b-0 lg:bg-bg lg:px-3 lg:py-2 xl:w-[260px]">
            <Link href="/" title="Fiber" className="flex items-center gap-2 rounded-full p-2.5 font-display text-[18px] font-medium tracking-tight hover:bg-sunk">
              <Image src="/fiber-logo.png" alt="" width={28} height={28} priority />
              <span className="lg:hidden xl:inline">Fiber</span>
            </Link>
            <div className="ml-auto lg:ml-0">
              <Nav />
            </div>
            <div className="hidden px-2.5 pb-3 lg:mt-auto lg:block">
              <LabelCount initial={labelled} />
            </div>
          </header>
          <main className="min-w-0 flex-1 px-4 py-6 sm:px-6 [&:has(>[data-bleed])]:p-0">{children}</main>
        </div>
      </body>
    </html>
  );
}
