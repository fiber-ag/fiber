import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { PrefsProvider } from "@/components/Prefs";
import { Sidebar } from "@/components/Sidebar";
import { NavigationShell } from "@/components/VoicesNav";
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
          <NavigationShell sidebar={<Sidebar following={following} stories={storyRefs} />}>
            {children}
          </NavigationShell>
        </PrefsProvider>
      </body>
    </html>
  );
}
