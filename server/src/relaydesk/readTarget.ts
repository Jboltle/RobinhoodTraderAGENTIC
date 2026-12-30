/**
 * Which trade a message names: the contract, part of one, or only a ticker.
 * Anything that could mean two trades is a problem to report, never a pick.
 */
import type { OptionContract, OptionType } from '../shared/types.js';
import { newYorkDate } from '../trader/lots.js';

/** What a message says it sells. The trader matches it to the Caller's open trades. */
export type ExitTarget =
  | { readonly kind: 'contract'; readonly ticker: string; readonly option: OptionContract }
  /** Some of strike, type and expiration. Every stated part must match, so "XYZ 100C" never sells an XYZ put. */
  | { readonly kind: 'partial_contract'; readonly ticker: string; readonly stated: Partial<OptionContract> }
  | { readonly kind: 'ticker'; readonly ticker: string };

export type TargetReading = { readonly target: ExitTarget } | { readonly problem: string };

const MS_PER_DAY = 86_400_000;
/** A date without a year this far behind the message means next year. */
const MAX_DAYS_PAST = 30;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Capitalized words that are not tickers. A missing word makes a message unclear, not wrong. */
const NOT_TICKERS = new Set(
  (
    'ADD ADDED ADDING ALERT ALL AM AN AND ARE AT ATH ATL ATM AVG BE BIG BOT BUY BY CALL CALLS CLOSE CLOSED CPI CUT ' +
    'DAILY DAY DCA DESK DOWN DTE EOD EOW EST ET EXIT FED FOMC FOR FREE FROM FULL FULLY GAIN GAINS GDP GG GOT HALF ' +
    'HERE HIGH HIT HOD HOLD HUGE IM IN IS IT ITM IV JUST LFG LIVE LOD LONG LOSS LOTTO LOW MORE MOST MY NEW NFA NICE ' +
    'NOW OF OFF ON ONE ONLY OPEN OR OTM OUT PDT PL PM PNL PROFIT PT PUT PUTS RECAP REST RISK ROI RUN SELL SET SL ' +
    'SO SOLD SOME STILL STOP SWING TAKE THE THIS TO TODAY TOOK TP TRADE TRIM UP UPDATE US VWAP WE WIN WITH YES'
  ).split(' ')
);

export const isTickerWord = (word: string): boolean => !NOT_TICKERS.has(word);

const CASHTAG = /\$([A-Za-z]{1,6})\b/g;
const BARE_TICKER = /(?<![\w$])[A-Z]{2,5}(?![\w%])/g;
/** "out of XYZ", "Trimmed my XYZ": the words may be in any case, the ticker may not. */
const SOLD_TICKER =
  /\b(?:[Oo]ut of|OUT OF|[Cc]los(?:ed|ing)|CLOSED|[Ee]xit(?:ed|ing)?|EXIT(?:ED)?|[Tt]rimm(?:ed|ing)|TRIMMED|[Ss]old|SOLD)\s+(?:(?:my|the|all|half|some|most|of)\s+)*\$?([A-Z]{1,5})\b/g;

/** "XYZ 100C", "$XYZ $97.5p", "XYZ 100 C"; the ticker may be missing. */
const COMPACT_STRIKE =
  /(?:\$?\b([A-Z]{1,6})\s+|\$([A-Za-z]{1,6})\s+)?(?<![\d.])\$?(\d+(?:\.\d+)?)(?:\s?([CP])|([cp]))\b/g;
/** "XYZ 100 calls". Without the ticker, "3 calls" would be a count. */
const SPELLED_STRIKE = /(?:\b([A-Z]{1,6})|\$([A-Za-z]{1,6}))\s+\$?(\d+(?:\.\d+)?)\s?(calls?|puts?)\b/gi;
const TYPE_WORD = /\b(calls|puts)\b/gi;

/** "3/4 of", "1/2 off": a share of the position, not a date. */
const FRACTION = /\b\d\/\d\s+off?\b/gi;
const ISO_DATE = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
const NUMERIC_DATE = /(?<![\d/.])(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})(?![\d/])/g;
const YEARLESS_DATE = /(?<![\d/.])(\d{1,2})\/(\d{1,2})(?![\d/])/g;
const NAMED_DATE = new RegExp(
  String.raw`\b(${MONTHS.join('|')})[a-z]*\.?\s?(\d{1,2})(?:st|nd|rd|th)?(?![\d.]|\s?[cp]\b|\s?(?:call|put))(?:,?\s*(?:'(\d{2})|(20\d{2}))\b)?`,
  'gi'
);
const SAME_DAY = /\b0\s?DTE\b/gi;
/** Dates we can't pin to a day. */
const VAGUE_DATE =
  /\b(?:[1-9]\d*\s?DTE|(?:mon|tues|wednes|thurs|fri)days?|fri|tomorrow|(?:this|next) (?:week|month)|eow|week(?:ly|lies)|month(?:ly|lies)|leaps?)\b/i;

/** "Trimming XYZ 100 C 1.16" or "1-16". */
const UNSLASHED_DATE_CARD = /^(\s*Trimming \$?[A-Z]{1,6} \d+(?:\.\d+)? [CP] \d{1,2})[.-](\d{1,2})\s*$/gm;

/** A bare one-letter ticker is too easily a word, so it needs its cashtag. */
const NAMED_TICKER = /^(?:\$([A-Za-z]{1,6})|([A-Z]{2,5}))(?![\w.])/;
/** "1/2" may be a date or half the position. Beside a strike, only the usual fractions are doubtful. */
const COMMON_FRACTION = /(?<![\d/])(?:1\/[234]|2\/3|3\/4)(?![\d/])/;
const SMALL_FRACTION = /(?<![\d/])(?:1\/[2-9]|2\/[3-9]|3\/[4-9]|4\/[5-9])(?![\d/])/;

/** Reads text that must name one trade and nothing else: "XYZ", "$XYZ 100C 1/16", "XYZ puts". */
export function readNamedTrade(text: string, occurredAt: Date): TargetReading {
  const ticker = text.match(NAMED_TICKER);
  if (!ticker || (ticker[2] !== undefined && !isTickerWord(ticker[2])))
    return { problem: 'does not say plainly what was sold' };

  const reading = readTarget(text, occurredAt);
  if ('problem' in reading) return reading;
  const leadingTicker = (ticker[1] ?? ticker[2])?.toUpperCase();
  if (leadingTicker !== reading.target.ticker) return { problem: 'does not say plainly what was sold' };

  const { rest } = extractDates(text, newYorkDate(occurredAt));
  const unread = rest
    .replace(COMPACT_STRIKE, ' ')
    .replace(SPELLED_STRIKE, ' ')
    .replace(NAMED_TICKER, ' ')
    .replace(TYPE_WORD, ' ')
    .replace(/\bexp\b/i, ' ');
  if (unread.trim() !== '') return { problem: 'does not say plainly what was sold' };

  const doubtfulDate = reading.target.kind === 'contract' ? COMMON_FRACTION : SMALL_FRACTION;
  if (doubtfulDate.test(text)) return { problem: 'gives a fraction that may be a date' };
  return reading;
}

export function readTarget(message: string, occurredAt: Date): TargetReading {
  if (VAGUE_DATE.test(message)) return { problem: 'gives a date in words' };

  const { expirations, rest } = extractDates(
    message.replace(UNSLASHED_DATE_CARD, '$1/$2').replace(FRACTION, ' '),
    newYorkDate(occurredAt)
  );
  const [expiration, ...otherExpirations] = expirations;
  if (expiration === null) return { problem: 'names a date that does not exist' };
  if (otherExpirations.length > 0) return { problem: 'names more than one expiration' };

  const strikes = readStrikes(rest);
  const [strike, ...otherStrikes] = new Set(strikes.map((named) => named.strike));
  if (otherStrikes.length > 0) return { problem: 'names more than one strike' };

  const typeWords = [...rest.matchAll(TYPE_WORD)].map(([word]) => toOptionType(word));
  const [optionType, ...otherTypes] = new Set([...strikes.map((named) => named.optionType), ...typeWords]);
  if (otherTypes.length > 0) return { problem: 'names both calls and puts' };

  const [ticker, ...otherTickers] = readTickers(rest);
  if (ticker === undefined) return { problem: 'names no ticker' };
  if (otherTickers.length > 0) return { problem: 'names more than one ticker' };

  return { target: toTarget(ticker, { strike, optionType, expiration }) };
}

/** Every ticker the text may be about. */
function readTickers(text: string): Set<string> {
  const explicit = [
    ...[...text.matchAll(CASHTAG)].map(([, ticker = '']) => ticker.toUpperCase()),
    ...readStrikes(text).flatMap(({ ticker }) => ticker ?? []),
  ];
  // Beside a contract or a cashtag, other capitals are mostly headers ("LIVE DESK").
  const others =
    explicit.length > 0
      ? [...text.matchAll(SOLD_TICKER)].map(([, ticker = '']) => ticker)
      : (text.match(BARE_TICKER) ?? []);
  return new Set([...explicit, ...others.filter(isTickerWord)]);
}

interface NamedStrike {
  readonly ticker: string | null;
  readonly strike: number;
  readonly optionType: OptionType;
}

const readStrikes = (text: string): NamedStrike[] =>
  [...text.matchAll(COMPACT_STRIKE), ...text.matchAll(SPELLED_STRIKE)].map(
    ([, word, cashtag, strike, type, lowercaseType]) => {
      const ticker = (cashtag ?? word)?.toUpperCase();
      return {
        ticker: ticker !== undefined && (cashtag !== undefined || isTickerWord(ticker)) ? ticker : null,
        strike: Number(strike),
        optionType: toOptionType(type ?? lowercaseType ?? ''),
      };
    }
  );

const toOptionType = (word: string): OptionType => (word.toLowerCase().startsWith('c') ? 'call' : 'put');

function toTarget(
  ticker: string,
  { strike, optionType, expiration }: { strike?: number; optionType?: OptionType; expiration?: string }
): ExitTarget {
  if (strike !== undefined && optionType !== undefined && expiration !== undefined) {
    return { kind: 'contract', ticker, option: { strike, optionType, expiration } };
  }
  if (strike === undefined && optionType === undefined && expiration === undefined) return { kind: 'ticker', ticker };
  return {
    kind: 'partial_contract',
    ticker,
    stated: {
      ...(strike !== undefined && { strike }),
      ...(optionType !== undefined && { optionType }),
      ...(expiration !== undefined && { expiration }),
    },
  };
}

/** The distinct dates in the text (null for an impossible one), and the text without them. */
function extractDates(text: string, today: string): { expirations: Set<string | null>; rest: string } {
  const expirations = new Set<string | null>();
  const take = (expiration: string | null): string => {
    expirations.add(expiration);
    return ' ';
  };
  const rest = text
    .replace(ISO_DATE, (_match, year: string, month: string, day: string) =>
      take(toDate(Number(year), Number(month), Number(day)))
    )
    .replace(NUMERIC_DATE, (_match, month: string, day: string, year: string) =>
      take(toDate(fullYear(year), Number(month), Number(day)))
    )
    .replace(YEARLESS_DATE, (_match, month: string, day: string) =>
      take(nearestDate(Number(month), Number(day), today))
    )
    .replace(NAMED_DATE, (_match, name: string, day: string, shortYear?: string, longYear?: string) => {
      const month = MONTHS.indexOf(name.toLowerCase()) + 1;
      const year = shortYear ?? longYear;
      return take(
        year === undefined ? nearestDate(month, Number(day), today) : toDate(fullYear(year), month, Number(day))
      );
    })
    .replace(SAME_DAY, () => take(today));
  return { expirations: expirations.has(null) ? new Set([null]) : expirations, rest };
}

const fullYear = (year: string): number => (year.length === 2 ? 2000 + Number(year) : Number(year));

function nearestDate(month: number, day: number, today: string): string | null {
  const thisYear = Number(today.slice(0, 4));
  const date = toDate(thisYear, month, day);
  const isLongPast = date !== null && Date.parse(today) - Date.parse(date) > MAX_DAYS_PAST * MS_PER_DAY;
  return isLongPast ? toDate(thisYear + 1, month, day) : date;
}

function toDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  const isReal = date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return isReal ? date.toISOString().slice(0, 10) : null;
}
