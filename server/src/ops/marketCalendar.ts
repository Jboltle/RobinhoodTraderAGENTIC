/** Regular US market sessions, as spans of time. */

const MARKET_TIME_ZONE = 'America/New_York';
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 60 * MS_PER_MINUTE;
const MS_PER_DAY = 24 * MS_PER_HOUR;

const OPEN_MINUTE = 9 * 60 + 30;
const CLOSE_MINUTE = 16 * 60;
const EARLY_CLOSE_MINUTE = 13 * 60;

/** Weekdays the NYSE is closed (nyse.com/markets/hours-calendars). Extend past 2029 when published. */
const HOLIDAYS: ReadonlySet<string> = new Set([
  '2027-01-01',
  '2027-01-18',
  '2027-02-15',
  '2027-03-26',
  '2027-05-31',
  '2027-06-18',
  '2027-07-05',
  '2027-09-06',
  '2027-11-25',
  '2027-12-24',
  '2028-01-17',
  '2028-02-21',
  '2028-04-14',
  '2028-05-29',
  '2028-06-19',
  '2028-07-04',
  '2028-09-04',
  '2028-11-23',
  '2028-12-25',
  '2029-01-01',
  '2029-01-15',
  '2029-02-19',
  '2029-03-30',
  '2029-05-28',
  '2029-06-19',
  '2029-07-04',
  '2029-09-03',
  '2029-11-22',
  '2029-12-25',
]);

/** Days the NYSE closes at 13:00. */
const EARLY_CLOSES: ReadonlySet<string> = new Set([
  '2027-11-26',
  '2028-07-03',
  '2028-11-24',
  '2029-07-03',
  '2029-11-23',
  '2029-12-24',
]);

const dateFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: MARKET_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const hourFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: MARKET_TIME_ZONE,
  hour: '2-digit',
  hourCycle: 'h23',
});

interface Session {
  readonly openMs: number;
  readonly closeMs: number;
}

/** How long the market was open between two instants. Zero when `to` is not after `from`. */
export function marketMsBetween(from: Date, to: Date): number {
  let total = 0;
  const lastDay = utcMidnightOfMarketDate(to);
  for (let day = utcMidnightOfMarketDate(from); day <= lastDay; day += MS_PER_DAY) {
    const session = sessionOn(day);
    if (session === null) continue;
    const start = Math.max(session.openMs, from.getTime());
    const end = Math.min(session.closeMs, to.getTime());
    total += Math.max(0, end - start);
  }
  return total;
}

const utcMidnightOfMarketDate = (at: Date): number => Date.parse(dateFormat.format(at));

function sessionOn(utcMidnight: number): Session | null {
  const isoDate = new Date(utcMidnight).toISOString().slice(0, 10);
  const weekday = new Date(utcMidnight).getUTCDay();
  const isWeekend = weekday === 0 || weekday === 6;
  if (isWeekend || HOLIDAYS.has(isoDate)) return null;

  // Clocks change early on Sundays, so the offset at midday holds for the whole session.
  const middayUtcHour = 17;
  const middayMs = utcMidnight + middayUtcHour * MS_PER_HOUR;
  const marketMidnight = utcMidnight + (middayUtcHour - Number(hourFormat.format(middayMs))) * MS_PER_HOUR;
  const closeMinute = EARLY_CLOSES.has(isoDate) ? EARLY_CLOSE_MINUTE : CLOSE_MINUTE;
  return {
    openMs: marketMidnight + OPEN_MINUTE * MS_PER_MINUTE,
    closeMs: marketMidnight + closeMinute * MS_PER_MINUTE,
  };
}
