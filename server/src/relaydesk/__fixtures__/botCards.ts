/**
 * Every full-exit and trim card layout seen in the capture, line for line.
 *
 * Only the layout and the few words the reader depends on are the bots' own.
 * Names, contracts, numbers, links, labels and notes are invented. All of them are about
 * XYZ 100C (or 100P) expiring 2026-01-16.
 */

interface CardFacts {
  readonly ticker?: string;
  readonly type?: 'Call' | 'Put';
  readonly gain?: string;
}

const lines = (...text: readonly string[]): string => text.join('\n');

const ROLE = '<@&100000000000000001>';
const BOARD_LINK = '[Example Board →](https://example.com/board)';
const STOP_NOTE =
  '🔒 **Stop moved to break-even.** Trim filled at $1.25 (+25%, high so far +31%). The other 12 now stopped at $1.00 — whatever happens, this can no longer hurt.';

const heading = (label: string, { ticker = 'XYZ', type = 'Call', gain = '+25%' }: CardFacts): string =>
  `${label} ${gain} — ${ticker} 100${type.charAt(0)} · Jan 16`;

const soldAll = (facts: CardFacts, ...details: readonly string[]): string =>
  lines(
    ROLE,
    heading('🏁 SOLD ALL', facts),
    `Fully out of **${facts.ticker ?? 'XYZ'} Jan 16 '26 100 ${facts.type ?? 'Call'}**.`,
    BOARD_LINK,
    'From → to',
    '`$1.00 → $1.25`',
    'Result',
    `\`${facts.gain ?? '+25%'}\``,
    ...details
  );

const BEST_FILL = ['Top fill', '`$1.40`'];
const DAY_RESULT = ['Example', '`+12% ($340)`'];
const LOSING_DAY_RESULT = ['Example', '`-12% ($340)`'];
const STOP_MOVED = ['Exit', '🛡️ Stop moved to break-even'];

export const SOLD_ALL_CARDS: Record<string, string> = {
  'a gain': soldAll({}, ...DAY_RESULT),
  'a gain, with the best fill': soldAll({}, ...BEST_FILL, ...DAY_RESULT),
  'a gain, with the best fill and a moved stop': soldAll({}, ...BEST_FILL, ...DAY_RESULT, ...STOP_MOVED),
  'a loss': soldAll({ gain: '-40%' }, ...DAY_RESULT),
  'a loss on a losing day': soldAll({ gain: '-40%' }, ...LOSING_DAY_RESULT),
  'a loss, with the best fill': soldAll({ gain: '-40%' }, ...BEST_FILL, ...DAY_RESULT),
  'a loss, with the best fill and a moved stop': soldAll({ gain: '-40%' }, ...BEST_FILL, ...DAY_RESULT, ...STOP_MOVED),
};

export const SOLD_ALL_PUT_CARD = soldAll({ type: 'Put' }, ...BEST_FILL, ...DAY_RESULT);

const trim = (facts: CardFacts, sold: readonly string[], result = 'Gain'): string =>
  lines(heading('✂️ TRIM', facts), ...sold, BOARD_LINK, 'Entry', '`$1.00`', 'Exit', '`$1.25`', result, '`+$75`');

const ONE_FILL = 'Sold **3 of 15** @ **$1.25** · **12** still running.';
const SEVERAL_FILLS = [
  'Sold **3 of 15** · avg **$1.25** · **12** still running',
  '```',
  '2 × $1.20 +20%',
  '1 × $1.35 +35%',
  '```',
];

export const TRIM_CARDS: Record<string, string> = {
  'one fill': trim({}, [ONE_FILL]),
  'several fills': trim({}, SEVERAL_FILLS),
  'one fill and a moved stop': trim({}, [ONE_FILL, '', STOP_NOTE]),
  'several fills and a moved stop': trim({}, [...SEVERAL_FILLS, '', STOP_NOTE]),
};

export const CLOSING_TRIM_CARDS: Record<string, string> = {
  'a gain': trim({}, ['Sold **15 of 15** @ **$1.25** · **position closed**.']),
  'a loss': trim({ gain: '-40%' }, ['Sold **15 of 15** @ **$0.60** · **position closed**.'], 'Result'),
};

const update = (notes: readonly string[], facts: CardFacts = {}): string =>
  lines(
    heading('🚀', facts),
    '**$1.00 → $1.25** · +25.0% (+$25.00/contract)',
    '**Close or trim & set SL to breakeven.**',
    BOARD_LINK,
    '',
    '**Notes:**',
    ...notes
  );

const RISK_NOTE = '⚠️ Lotto Trade — RISKY';
/** A Caller may hold a call and a put as a pair. Each card is about the contract in its heading only. */
const SHARED_PLAN = '🔗 Matched with the 95P — both halves now run the joint plan.';
const OWN_PLAN =
  '🔗 Matched with the 95P — this half follows the joint plan; the 95P keeps its own exits (it has already trimmed).';

/** The four forms of the bot's line, on the card of a call and of a put. */
export const PAIRED_UPDATE_CARDS: Record<string, readonly [type: 'call' | 'put', card: string]> = {
  'a shared plan with a put': ['call', update([SHARED_PLAN])],
  'a shared plan with a call': ['put', update([SHARED_PLAN.replace('95P', '105C')], { type: 'Put' })],
  'its own plan beside a put': ['call', update([OWN_PLAN])],
  'its own plan beside a call': ['put', update([OWN_PLAN.replaceAll('95P', '105C')], { type: 'Put' })],
  'a risk note and a shared plan': ['call', update([RISK_NOTE, SHARED_PLAN])],
  'a risk note and its own plan': ['call', update([RISK_NOTE, OWN_PLAN])],
};

export const PAIR_NOTE_ALONE = OWN_PLAN;

/** Notes that look like the bot's line about the pair, but say something else. */
export const DOUBTFUL_UPDATE_CARDS: Record<string, string> = {
  'a pair note with more after it': update([`${SHARED_PLAN} Sell the 95P first`]),
  'a pair note about two other contracts': update([OWN_PLAN.replace('the 95P keeps', 'the 90P keeps')]),
  'a doubt word added to a shared plan': update([SHARED_PLAN.replace('now run', 'might now run')]),
  "a doubt word in place of one of the bot's": update([OWN_PLAN.replace('half follows', 'should follow')]),
  'a doubt word on the line after it': update([OWN_PLAN, 'Maybe hold this one']),
  'a doubt word before it': update([`Maybe ${SHARED_PLAN}`]),
  'a pair note and no contract of its own': `Close or trim & set SL to breakeven.\n${OWN_PLAN}`,
  'a second contract': update(['Also in the 95P']),
  'a plan of its own': update(['The plan is to sell at $2.00']),
  'a pair note and a condition': update([SHARED_PLAN, 'Only if it holds 95']),
};

/** Tickers that are also words. Their place on the card says which they are. */
export const WORD_TICKER_CARDS: Record<string, readonly [kind: string, card: string]> = {
  'a sold-all card': ['full_exit', soldAll({ ticker: 'NOW' }, ...DAY_RESULT)],
  'a trim card': ['trim', trim({ ticker: 'NOW' }, [ONE_FILL])],
  'a trim card that closes': ['full_exit', trim({ ticker: 'NOW' }, ['Sold **15 of 15** · **position closed**.'])],
  'a trimming card': ['trim', 'Trimming NOW 100 C 1/16\n**Value:** ***@1.25***'],
  'an update': ['close_or_trim', '🚀 +25% — NOW 100C · Jan 16\nClose or trim & set SL to breakeven.'],
  'an update with an ISO date': ['close_or_trim', 'Close or Trim & Set SL to BE\nNOW 100C 2026-01-16'],
};

export const trimmingCard = (notes: string, { value = '@1.25', date = '1/16' } = {}): string =>
  lines(
    ROLE,
    `Trimming XYZ 100 C ${date}`,
    `**Value:** ***${value}***`,
    '',
    `**Notes:** *${notes}*`,
    '',
    '[Example Guide](https://example.com/guide)',
    '',
    '[Example Course](https://example.com/course)'
  );

/** Notes beside a trim that was made: remarks, hopes and questions about what comes next. */
export const HARMLESS_TRIM_NOTES: readonly string[] = [
  '',
  'Bought at $0.80',
  'Bought at $0.80\n\nCoffee time\n\nMaybe 105 next?',
  'Bought at $0.80! \n\nCan somebody bring me lunch?',
  'Bought at $0.80, next I want to see $2.00 on the runners',
  'I want to see $2.00, bought at $0.80',
  'Fast one, as good as I could manage',
  'Trimmed plenty at the first level. I want to leave a few runners and maybe see $2.00\n\nBought at $0.80',
  'Bought at $0.80\n\nMy inbox is full, I will reply to everybody tonight',
  'Bought at $0.80, WELL DONE!!\n\nANYBODY STILL WITH ME?',
  'Bought at $0.80, everybody happy?!',
  'My cousin cant trade XYZ, too fast for him. Bought at $0.80',
  'Bought at $0.80, no more from me until my next level\n\nWell done!',
  'Bought at $0.80, out of principal, risk free runners',
];

/** Notes that take the trim back, make it depend on something, or say more was sold. */
export const DOUBTFUL_TRIM_NOTES: readonly string[] = [
  'Posted as a PUT, wait no, a CALL\n\nBought at $0.80',
  'Bought at $0.80, well done!\n\nI am out of everything now',
  'Fully out of XYZ',
  'All out, risk free runners next time',
  'Out of runners',
  'Out of XYZ, risk free runners next time',
  'Fully out of these, risk free runners next time',
  'Trim here?',
  'Not yet',
  'Did not fill',
  'Never happened',
  "Didn't get it",
  'Should be 105',
  'From yesterday',
  'Ignore this one',
  'Wrong contract',
  'If it hits $2.00',
  'When we see $2.00',
  'I will trim at $2.00',
  'Should I trim here?',
  'Trim or hold',
  'Next one is XYZ 105C',
  'Just an idea, maybe later',
  'This is only a plan',
  'Planning this for tomorrow',
  'Watching this one, no trade yet',
  'Might do this later',
  'Not my trade, copied from a friend',
  'Actually a put',
  'Please delete',
  'Waiting for $2.00 first',
];
