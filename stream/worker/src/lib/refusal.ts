// What yt-dlp prints when YouTube refuses the address it is asked from (the same signs as speech/source.py REFUSALS).
const SIGNS = ["Sign in to confirm", "not a bot", "HTTP Error 429", "Too Many Requests"];

/** Whether an error text says YouTube refused the lookup itself: asking again soon only makes that worse. */
export const isRefusal = (text: string | null | undefined): boolean => !!text && SIGNS.some((sign) => text.includes(sign));
