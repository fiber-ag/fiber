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
        <header className="sticky top-0 z-30 border-b border-line bg-bg/90 backdrop-blur">
          <div className="mx-auto flex h-14 max-w-[1120px] items-center gap-3 px-4">
            <Link href="/" className="flex shrink-0 items-center gap-2 font-display text-[17px] font-medium tracking-tight">
              <Image src="/fiber-logo.png" alt="" width={26} height={26} priority />
              <span className="hidden sm:inline">Fiber</span>
            </Link>
            <div className="ml-auto lg:mx-auto">
              <Nav />
            </div>
            <div className="hidden shrink-0 lg:block">
              <LabelCount initial={labelled} />
            </div>
          </div>
        </header>
        <main className="mx-auto min-w-0 max-w-[1120px] px-4 py-6 sm:px-6 [&:has(>[data-bleed])]:px-4 [&:has(>[data-bleed])]:py-0">{children}</main>
      </body>
    </html>
  );
}
