import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { PrefsProvider } from "@/components/Prefs";
import { NavigationShell } from "@/components/VoicesNav";
import { readPrefs } from "@/lib/prefs-server";
import "./globals.css";

// Geist for reading and titles, Geist Mono for figures.
const sans = Geist({ subsets: ["latin"], variable: "--font-geist-sans" });
const mono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono" });

export const metadata: Metadata = {
  title: "Fiber",
  description: "Explore the stories people are talking about, compare their opinions and find the original sources.",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const prefs = await readPrefs();
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`} suppressHydrationWarning>
      <body className="min-h-dvh font-sans">
        <PrefsProvider initial={prefs}>
          <NavigationShell>{children}</NavigationShell>
        </PrefsProvider>
      </body>
    </html>
  );
}
