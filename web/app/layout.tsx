import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { PrefsProvider } from "@/components/Prefs";
import { Sidebar } from "@/components/Sidebar";
import { peopleByIds } from "@/lib/people";
import { readPrefs } from "@/lib/prefs-server";
import { followedStories } from "@/lib/stories";
import "./globals.css";

// Geist for reading and titles, Geist Mono for figures.
const sans = Geist({ subsets: ["latin"], variable: "--font-geist-sans" });
const mono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono" });

export const metadata: Metadata = {
  title: "Fiber",
  description: "Follow the stories people are talking about, compare their opinions and find the original sources.",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const prefs = await readPrefs();
  const [following, stories] = await Promise.all([peopleByIds(prefs.people), followedStories(prefs.stories)]);
  const storyRefs = stories.flatMap((s) => s.from.map((id) => ({ id, name: s.title, href: `/stories/${s.id}` })));
  return (
    <html lang="en" className={`${sans.variable} ${mono.variable}`} suppressHydrationWarning>
      <body className="min-h-dvh font-sans">
        <PrefsProvider initial={prefs}>
          <div className="lg:flex">
            <Sidebar following={following} stories={storyRefs} />
            <main className="mx-auto min-w-0 max-w-[1180px] flex-1 px-4 py-6 sm:px-8 [&:has(>[data-bleed])]:py-0 lg:[&:has(>[data-bleed])]:pr-0 [&:has(>[data-full])]:max-w-none [&:has(>[data-fill])]:h-[calc(100dvh-3rem)] lg:[&:has(>[data-fill])]:h-dvh">{children}</main>
          </div>
        </PrefsProvider>
      </body>
    </html>
  );
}
