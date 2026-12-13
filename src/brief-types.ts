export type BriefItem = { text: string; claims: string[] };
export type Brief = {
  /** The story's short name, written onto `stories.title`; briefs before story-brief v4 have none. */
  title?: string;
  question?: string;
  headline: string;
  timeline: (BriefItem & { date: string })[];
  /** `point` is a verbatim span of `text` the page highlights; briefs before story-brief v2 have none. */
  views: (BriefItem & { stance: 'bullish' | 'bearish' | 'neutral'; point?: string })[];
  open_questions: BriefItem[];
};
