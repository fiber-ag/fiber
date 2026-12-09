export type BriefItem = { text: string; claims: string[] };
export type Brief = {
  headline: string;
  timeline: (BriefItem & { date: string })[];
  views: (BriefItem & { stance: 'bullish' | 'bearish' | 'neutral' })[];
  open_questions: BriefItem[];
};
