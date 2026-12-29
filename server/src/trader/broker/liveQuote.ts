/**
 * What counts as a live price for a buy with no stated price. Stricter than
 * getMark, which answers with a last trade or a previous close when that is all
 * there is: good enough to watch a position, not to set what a buy may pay.
 */

/** One quote as a broker reports it. Null where it reports no such figure. */
export interface ReportedQuote {
  readonly bid: number | null;
  readonly ask: number | null;
  /** The broker's own mark, used only when it reports neither bid nor ask. */
  readonly mark: number | null;
  /** When the quote was made, in the broker's own format. */
  readonly quotedAt: string | null;
}

const MAX_QUOTE_AGE_MS = 2 * 60_000;
/** Finer than any price step; drops the float noise that would put $0.15 above itself. */
const MIDPOINT_DECIMALS = 6;

/** Null when the quote is old, one-sided or crossed, or carries no price. */
export function livePrice(quote: ReportedQuote, now: Date = new Date()): number | null {
  if (isOld(quote.quotedAt, now)) return null;
  const { bid, ask, mark } = quote;
  if (bid === null && ask === null) return mark !== null && mark > 0 ? mark : null;
  if (bid === null || ask === null || !(bid > 0) || ask < bid) return null;
  return Number(((bid + ask) / 2).toFixed(MIDPOINT_DECIMALS));
}

/** A time that cannot be read counts as none given. */
function isOld(quotedAt: string | null, now: Date): boolean {
  if (quotedAt === null) return false;
  return now.getTime() - Date.parse(quotedAt) > MAX_QUOTE_AGE_MS;
}
