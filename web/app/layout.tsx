import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { connection } from "next/server";
import { Suspense } from "react";
import { LabelCount } from "@/components/LabelCount";
import { Sidebar } from "@/components/Sidebar";
import { labelCount } from "@/lib/queries";
import "./globals.css";

// Geist for reading and titles, Geist Mono for figures.
const sans = Geist({ subsets: ["latin"], variable: "--font-geist-sans" });
const mono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono" });

export const metadata: Metadata = {
  title: "Fiber",
  description: "Market intelligence terminal",
};


export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // The label counter is read per request, never baked into a prerendered page.
  await connection();
  const labelled = await labelCount();
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`} suppressHydrationWarning>
      <body className="min-h-dvh font-sans">
        <div className="lg:flex">
          <Suspense fallback={<aside className="hidden w-[260px] shrink-0 border-r border-line lg:block" />}>
            <Sidebar
              footer={
                <>
                  <LabelCount initial={labelled} />
                  <p>
                    Prices by{" "}
                    <a href="https://www.coingecko.com/" className="underline decoration-line underline-offset-2 hover:text-ink">
                      CoinGecko
                    </a>
                    . A move is what the market did after a claim, not what the claim caused.
                  </p>
                </>
              }
            />
          </Suspense>
          <main className="mx-auto min-w-0 max-w-[1180px] flex-1 px-4 py-6 sm:px-8 [&:has(>[data-bleed])]:py-0 lg:[&:has(>[data-bleed])]:pr-0">{children}</main>
        </div>
      </body>
    </html>
  );
}
