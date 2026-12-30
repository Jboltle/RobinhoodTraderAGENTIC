/**
 * Every name, contract and price is invented. The cards copy the layouts the
 * Discord parser already reads (FORMAT_TEMPLATES in trader/pipeline/parseCallout.ts).
 */
import { describe, expect, it } from 'vitest';

import {
  CLOSING_TRIM_CARDS,
  DOUBTFUL_TRIM_NOTES,
  DOUBTFUL_UPDATE_CARDS,
  HARMLESS_TRIM_NOTES,
  PAIR_NOTE_ALONE,
  PAIRED_UPDATE_CARDS,
  SOLD_ALL_CARDS,
  SOLD_ALL_PUT_CARD,
  TRIM_CARDS,
  trimmingCard,
  WORD_TICKER_CARDS,
} from '../__fixtures__/botCards.js';
import { MISLEADING_MESSAGES } from '../__fixtures__/misleadingMessages.js';
import type { MessageReading } from '../messageReading.js';
import { readMessage } from '../readMessage.js';

const AT = new Date('2026-01-05T15:30:00.000Z');

const read = (text: string, options: { at?: Date; isTruncated?: boolean; isRecap?: boolean } = {}): MessageReading =>
  readMessage({
    text,
    occurredAt: options.at ?? AT,
    isTruncated: options.isTruncated ?? false,
    isRecap: options.isRecap ?? false,
  });

const contract = (ticker: string, strike: number, optionType: 'call' | 'put', expiration: string) => ({
  kind: 'contract',
  ticker,
  option: { optionType, strike, expiration },
});
const XYZ_CALL = contract('XYZ', 100, 'call', '2026-01-16');
const XYZ = { kind: 'ticker', ticker: 'XYZ' };

describe('readMessage — bot cards', () => {
  it.each([
    ['a trim card', '✂️ TRIM +25% — XYZ 100C · Jan 16\nSold **3 of 15** @ **$1.069** · **12** still running.', 'trim'],
    ['a trim card at a loss', '✂️ TRIM -15% — XYZ 100C · Jan 16\nSold 3 of 15 @ $0.14', 'trim'],
    [
      'a trim card under a header',
      'EXAMPLE TRADES · LIVE DESK\n✂️ TRIM +25% — XYZ 100C · Jan 16\nSold 3 of 15',
      'trim',
    ],
    ['a trim card on one line', 'EXAMPLE TRADES · LIVE DESK ✂️ TRIM +25% — XYZ 100C · Jan 16 Sold 3 of 15', 'trim'],
    [
      'a trim card that closes the position',
      '✂️ TRIM +25% — XYZ 100C · Jan 16\nSold 15 of 15 · avg $0.76 · **position closed**',
      'full_exit',
    ],
    [
      'a closing card with nothing running',
      '✂️ TRIM +25% — XYZ 100C · Jan 16\nPosition closed · 0 still running',
      'full_exit',
    ],
    [
      'a trim card that sold 15 of 15 without saying it closed',
      '✂️ TRIM +25% — XYZ 100C · Jan 16\nSold 15 of 15',
      'full_exit',
    ],
    [
      'a trim and a sold-all card in one message',
      '✂️ TRIM — XYZ 100C · Jan 16\n🏁 SOLD ALL — XYZ 100C · Jan 16',
      'full_exit',
    ],
    ['an update that adds a full exit', 'Close or Trim & Set SL to BE\nXYZ 100C 2026-01-16\nFully out', 'full_exit'],
    ['a sold-all card', '🏁 SOLD ALL +38% — XYZ 100C · Jan 16', 'full_exit'],
    ['a trimming card', 'Trimming XYZ 100 C 1/16\n**Value:** ***@2.80***', 'trim'],
    ['a trimming card with a dotted date', 'Trimming XYZ 100 C 1.16\nValue: @2.80', 'trim'],
  ])('reads %s', (_case, text, kind) => {
    expect(read(text)).toMatchObject({ kind, target: XYZ_CALL });
  });

  it.each([
    [
      'a gain update',
      '🚀 +10% — XYZ 100C · Jan 16\n$0.395 → $0.445 · +12.7% (+$5.00/contract)\nClose or trim & set SL to breakeven.',
    ],
    ['a one-line gain update', '🚀 +25% — XYZ 100C · Jan 16 Close or trim & set SL to breakeven'],
    [
      'an update with a P/L line',
      '@Pro\nClose or Trim & Set SL to BE\nXYZ 100C 2026-01-16\n0.71  →  0.9   P/L: +26.76% ($19.00)\n@Example - LIVE DASHBOARD',
    ],
    ['an update that adds TRIM', 'Close or Trim & Set SL to BE\nTRIM TRIM\n\nXYZ 100C 2026-01-16'],
    ['an update that adds RUNNERS ONLY', 'Close or Trim & Set SL to BE\nRUNNERS ONLY\n\nXYZ 100C 2026-01-16'],
    ['an update under "Trimming most"', 'Trimming most\n\nClose or Trim & Set SL to BE\nXYZ 100C 2026-01-16'],
  ])('reads %s as its own kind, never as a trim or an exit', (_case, text) => {
    expect(read(text)).toEqual({ kind: 'close_or_trim', target: XYZ_CALL, soldTotal: null });
  });

  it('reads an averaging card, whatever trim targets it lists', () => {
    const card =
      '➕ AVERAGING DOWN — XYZ 100C · 0DTE\nAdded 25 @ $0.295\nNew Avg: `$0.39`\nTrim Targets (new avg):\n25%   $0.488';
    expect(read(card)).toEqual({ kind: 'average' });
  });

  it.each([
    ['✂️ TRIM +25% — XYZ 100C · Jan 16\nSold **3 of 15** · 12 still running', { totalSoldSoFar: 3, totalSize: 15 }],
    ['✂️ TRIM +40% — XYZ 100C · Jan 16\nSold **6 of 15** · 9 still running', { totalSoldSoFar: 6, totalSize: 15 }],
    ['✂️ TRIM +40% — XYZ 100C · Jan 16\nSold 15 of 15 · position closed', { totalSoldSoFar: 15, totalSize: 15 }],
    ['✂️ TRIM +40% — XYZ 100C · Jan 16', null],
  ])('returns the running total in %j as stated', (text, soldTotal) => {
    expect(read(text)).toMatchObject({ soldTotal });
  });

  it.each([
    ['sold more than the total size', '✂️ TRIM +25% — XYZ 100C · Jan 16\nSold 16 of 15'],
    ['sold none', '✂️ TRIM +25% — XYZ 100C · Jan 16\nSold 0 of 15'],
    ['states two totals', '✂️ TRIM +25% — XYZ 100C · Jan 16\nSold 3 of 15\nSold 6 of 15'],
    [
      'closes the position after selling part of it',
      '✂️ TRIM +25% — XYZ 100C · Jan 16\nSold 3 of 15 · position closed',
    ],
    ['sold it all with contracts still running', '✂️ TRIM +25% — XYZ 100C · Jan 16\nSold 15 of 15 · 3 still running'],
    [
      'closes the position with contracts still running',
      '✂️ TRIM +25% — XYZ 100C · Jan 16\nPosition closed · 3 still running',
    ],
    ['sells all with contracts still running', '🏁 SOLD ALL — XYZ 100C · Jan 16\n3 still running'],
    ['names a second contract', '✂️ TRIM — XYZ 100C · Jan 16\nNext up: XYZ 110C'],
    ['names a date that does not exist', '🏁 SOLD ALL — XYZ 100C · Feb 30'],
    ['is an update under a condition', 'If it loses 95:\nClose or Trim & Set SL to BE\nXYZ 100C 2026-01-16'],
  ])('flags a card that %s', (_case, text) => {
    expect(read(text).kind).toBe('unclear');
  });
});

describe('readMessage — card layouts seen in the capture', () => {
  it.each(Object.entries(SOLD_ALL_CARDS))('sells everything on a SOLD ALL card with %s', (_case, card) => {
    expect(read(card)).toEqual({ kind: 'full_exit', target: XYZ_CALL, soldTotal: null });
  });

  it('sells everything on a SOLD ALL card for a put', () => {
    expect(read(SOLD_ALL_PUT_CARD)).toMatchObject({
      kind: 'full_exit',
      target: contract('XYZ', 100, 'put', '2026-01-16'),
    });
  });

  it.each(Object.entries(TRIM_CARDS))('trims on a TRIM card with %s', (_case, card) => {
    expect(read(card)).toEqual({
      kind: 'trim',
      target: XYZ_CALL,
      soldTotal: { totalSoldSoFar: 3, totalSize: 15 },
    });
  });

  it.each(Object.entries(CLOSING_TRIM_CARDS))('sells everything on a TRIM card that closes with %s', (_case, card) => {
    expect(read(card)).toMatchObject({ kind: 'full_exit', target: XYZ_CALL });
  });

  it.each(Object.entries(PAIRED_UPDATE_CARDS))(
    'reads an update on one half of a pair, with %s, as about that half only',
    (_case, [type, card]) => {
      expect(read(card)).toEqual({
        kind: 'close_or_trim',
        target: contract('XYZ', 100, type, '2026-01-16'),
        soldTotal: null,
      });
    }
  );

  it('sells nothing on "it has already trimmed" alone', () => {
    expect(read(PAIR_NOTE_ALONE)).toMatchObject({ kind: 'unclear' });
  });

  it.each(Object.entries(DOUBTFUL_UPDATE_CARDS))('flags an update with %s', (_case, card) => {
    expect(read(card)).toMatchObject({ kind: 'unclear' });
  });

  it.each(Object.entries(WORD_TICKER_CARDS))('reads a ticker that is also a word on %s', (_case, [kind, card]) => {
    expect(read(card)).toMatchObject({ kind, target: contract('NOW', 100, 'call', '2026-01-16') });
  });

  it.each(HARMLESS_TRIM_NOTES)('trims on a Trimming card with the note %j', (notes) => {
    expect(read(trimmingCard(notes))).toEqual({ kind: 'trim', target: XYZ_CALL, soldTotal: null });
  });

  it.each([
    ['a dashed date and words in the value', { date: '1-16', value: '@around $1.25, there is the first level!!!' }],
    ['a price range', { value: '@1.20-1.30' }],
    ['a gain as the value', { value: '@50%' }],
  ])('trims on a Trimming card with %s', (_case, facts) => {
    expect(read(trimmingCard('Bought at $0.80', facts))).toMatchObject({ kind: 'trim', target: XYZ_CALL });
  });

  it.each(DOUBTFUL_TRIM_NOTES)('flags a Trimming card with the note %j', (notes) => {
    expect(read(trimmingCard(notes))).toMatchObject({ kind: 'unclear' });
  });

  it.each([
    ['a Trimming card with no price, which may be a plan', trimmingCard('I want $2.00', { value: 'soon' })],
    ['a Trimming card with a date that does not exist', trimmingCard('', { date: '13/45' })],
    ['a stop note about another contract', TRIM_CARDS['one fill and a moved stop']?.replace('high so far', 'XYZ 105C')],
    ['a stop note with a plan after it', `${TRIM_CARDS['one fill and a moved stop']}\nMight undo this`],
  ])('flags %s', (_case, card = '') => {
    expect(read(card)).toMatchObject({ kind: 'unclear' });
  });
});

describe('readMessage — text added to a bot card', () => {
  const SOLD_ALL = '🏁 SOLD ALL +25% — XYZ 100C · Jan 16';
  const TRIM = '✂️ TRIM +25% — XYZ 100C · Jan 16\nSold 3 of 15';

  it.each([
    'Sold all 15 contracts @ $1.25',
    'Closed all 15 @ $1.25',
    'Closed out at $1.25',
    'Closed the rest at $1.25',
    'Fully out of XYZ',
    'All out here, nice trade',
    'Stopped out',
    'Closed XYZ',
    'Exited position',
    "I'm out",
    'Sold 15 of 15 · position closed',
  ])('still sells everything when a SOLD ALL card adds %j', (extra) => {
    expect(read(`${SOLD_ALL}\n${extra}`)).toMatchObject({ kind: 'full_exit', target: XYZ_CALL });
  });

  it.each(['Closed some for safety', 'Taking profits here', 'Exited part of it'])(
    'still trims when a TRIM card adds %j',
    (extra) => {
      expect(read(`${TRIM}\n${extra}`)).toMatchObject({ kind: 'trim', target: XYZ_CALL });
    }
  );

  it.each([
    [SOLD_ALL, '3 still running'],
    [SOLD_ALL, 'Holding half'],
    [SOLD_ALL, 'Sold 3 of 15'],
    [SOLD_ALL, 'Not out yet'],
    [SOLD_ALL, 'Fully out of ABC'],
    [SOLD_ALL, 'Closed ABC 50C Jan 16'],
    [SOLD_ALL, 'Closed XYZ 105C'],
    [SOLD_ALL, 'Closed XYZ 100C Jan 23'],
    [TRIM, 'Fully out of XYZ'],
    [TRIM, 'All out here'],
    [TRIM, 'Sold the last 12'],
    [TRIM, 'Closed XYZ'],
    [TRIM, 'Closed ABC'],
  ])('flags %j when it adds %j, which contradicts it or is about another trade', (card, extra) => {
    expect(read(`${card}\n${extra}`)).toMatchObject({ kind: 'unclear' });
  });
});

describe("readMessage — the Caller's own words", () => {
  it.each([
    ['Fully out of $XYZ', 'full_exit'],
    ['All out XYZ 🔥', 'full_exit'],
    ["I'm out of XYZ at -10%", 'full_exit'],
    ['I’m out of XYZ here', 'full_exit'],
    ['Out of XYZ for now', 'full_exit'],
    ['Sold the rest of my $XYZ', 'full_exit'],
    ['Closed XYZ +30%', 'full_exit'],
    ['Exit $XYZ', 'full_exit'],
    ['Stopped out on XYZ', 'full_exit'],
    ['FULLY OUT OF XYZ', 'full_exit'],
    ['Trimmed half XYZ, fully out of XYZ', 'full_exit'],
    ['XYZ - all out', 'full_exit'],
    ['Just closed my XYZ position for a small loss', 'full_exit'],
    ['Sold all my XYZ at 2.50 from 1.25', 'full_exit'],
    ['Fully out of XYZ, great trade!', 'full_exit'],
    ['Trimmed XYZ 50%', 'trim'],
    ['Took half off the table on XYZ', 'trim'],
    ['Trimmed XYZ', 'trim'],
    ['.96 - 1st trim $XYZ', 'trim'],
    ['Sold half my XYZ, holding the rest', 'trim'],
    ['Took some off XYZ', 'trim'],
    ['Sold 3/4 of XYZ', 'trim'],
    ['XYZ runners only', 'trim'],
    ['Trim most of XYZ', 'trim'],
    ['Trimming XYZ here', 'trim'],
  ])('reads %j as a %s of the ticker', (text, kind) => {
    expect(read(text)).toEqual({ kind, target: XYZ, soldTotal: null });
  });

  it('reads "nothing left" as part of a full exit', () => {
    expect(read('Fully out of XYZ, nothing left')).toMatchObject({ kind: 'full_exit', target: XYZ });
  });

  it.each(['Averaged down on XYZ', 'Added more XYZ here', 'New avg on XYZ is 1.75'])(
    'reads %j as averaging',
    (text) => {
      expect(read(text)).toEqual({ kind: 'average' });
    }
  );

  it.each([
    'Good morning everyone',
    'XYZ closed above 100 today',
    'XYZ closed ATH',
    'XYZ closed the gap',
    'Check out XYZ',
    'Took some XYZ calls here',
    'BTO XYZ 100C 1/16 @1.25, trim targets 25% 50%',
    'Watching XYZ into the close',
    'Big sell-off in XYZ',
    'XYZ calls are way out of the money',
    'Still in XYZ',
    '',
    '> Fully out of XYZ\nnice one',
  ])('finds no action in %j', (text) => {
    expect(read(text)).toEqual({ kind: 'no_action' });
  });

  it.each([
    'Might trim XYZ',
    'Trimming XYZ if it hits 5',
    'If XYZ loses 95\nI’m out of XYZ',
    'Will be fully out of XYZ by Friday',
    'Not out of XYZ yet',
    "Haven't trimmed XYZ",
    'Never closed XYZ',
    'Did you trim XYZ?',
    'Trim or hold XYZ',
    'Close/trim XYZ here',
    'Looking to sell half of XYZ',
    'Good spot to trim XYZ',
    'Trim XYZ at 5.00',
    'wen trim XYZ',
    'Sold half XYZ at 2.50, out of XYZ at 3 once it gets there',
  ])('flags %j as conditional, negated or a plan', (text) => {
    expect(read(text)).toMatchObject({ kind: 'unclear' });
  });

  it.each([
    ['a sale of an unstated amount', 'Sold XYZ'],
    ['profit taken', 'Taking profits on XYZ'],
    ["someone else's exit", 'Congrats to everyone fully out of XYZ'],
    ['advice to stay away', 'Stay out of XYZ'],
    ['an exit of one ticker and a trim of another', 'Out of ABC, trimmed XYZ 100C'],
    ['an exit that keeps some', 'Out of XYZ, still holding my 100C'],
    ['an exit of part', 'Closed my XYZ half'],
    ['all but one', 'Sold all but one XYZ'],
    ['everything but one', 'Sold everything but one XYZ'],
    ['an exit besides one contract', 'Fully out of XYZ besides 1 contract'],
    ['an exit leaving two', 'Fully out of XYZ, leaving 2'],
    ['an exit and a new entry in the same ticker', 'Stopped out of XYZ, re-entering XYZ 100C 1/16'],
    ['an exit beside a purchase', 'Bought XYZ 100C 1/16, closed XYZ'],
    ['a plan inside an entry', 'XYZ 100C 1/16 — trim at 25%, exit at 50%'],
    ['a spread', 'Fully out of XYZ 100/105 spread'],
    ['an exit that was only hoped for', 'Fully out of XYZ is what I hoped to say'],
    ['an exit in wording we do not know', 'Dumped XYZ'],
    ['a cut position', 'Cutting XYZ here'],
    ['news of a closed gap', 'Closed XYZ gap'],
    ['a bare "out"', 'im out XYZ'],
    ['an average and a trim', 'Averaged down XYZ then trimmed'],
    ['two tickers', 'Out of XYZ, still in ABC'],
    ['two contracts', 'Trimmed XYZ 100C, XYZ 110C'],
    ['calls and puts', 'Fully out of XYZ calls and puts'],
    ['no ticker', 'All out'],
    ['a lowercase ticker', 'fully out of xyz'],
    ['a date in words', 'Fully out of XYZ weeklies'],
  ])('flags %s', (_case, text) => {
    expect(read(text)).toMatchObject({ kind: 'unclear' });
  });

  it('flags an action in a cut-off message or a recap', () => {
    expect(read('Fully out of XYZ', { isTruncated: true })).toMatchObject({ kind: 'unclear' });
    expect(read('Fully out of XYZ', { isRecap: true })).toMatchObject({ kind: 'unclear' });
    expect(read('DAILY RECAP\nFully out of XYZ')).toMatchObject({ kind: 'unclear' });
  });

  it('never repeats the message in the problem it reports', () => {
    const reading = read('Might trim XYZ, secret-room-words');
    if (reading.kind !== 'unclear') throw new Error('expected an unclear message');
    expect(reading.problem).not.toContain('secret-room-words');
  });
});

describe('readMessage — hand-written layouts seen in the capture', () => {
  const PARTIAL_XYZ = { kind: 'partial_contract', ticker: 'XYZ', stated: { strike: 100, optionType: 'call' } };
  const FOOTER = '-# None of this is financial advice';

  it.each([
    ['a trim, its result and most still held', '<@&123> Trim XYZ here\n1.00 - 1.40 ✅ 40%\nHolding most.', 'trim', XYZ],
    ['the same with no space before the check', 'Trim XYZ here\n1.00 - 1.40✅ 40%\nHolding most', 'trim', XYZ],
    ['the same with an average', 'Trim XYZ here\n1.00 (0.90) - 1.40 ✅ 55%\nHolding most.', 'trim', XYZ],
    ['a close and "green is green"', '<@&123> Closed XYZ here\nGreen is green', 'full_exit', XYZ],
    ['a contract closed at a loss', 'Closed $XYZ 100c 1/16 at -30%‼️\n\n<@&123>', 'full_exit', XYZ_CALL],
    ['the last of a contract closed', 'Closed my last $XYZ 100c 1/16 at 80%‼️🔥🔥🔥\n\n<@&123>', 'full_exit', XYZ_CALL],
    ['a contract closed with no percentage', 'Closed $XYZ 100c 1/16‼️', 'full_exit', XYZ_CALL],
    ['a contract stopped out', 'Stopped out of these $XYZ 100c 1/16 at -30%‼️\n\n<@&123>', 'full_exit', XYZ_CALL],
    ['a trimmed strike', `<@&123>\n**XYZ 100C trimmed @ 1.40**\n\n${FOOTER}`, 'trim', PARTIAL_XYZ],
    [
      'a trimmed strike with its gain and runners',
      `<@&123>\n**XYZ 100C trimmed @ 1.40**\n**$1,040 gain 40%**\n**Holding runners 105-110 target**\n\n${FOOTER}`,
      'trim',
      PARTIAL_XYZ,
    ],
  ])('reads %s', (_case, text, kind, target) => {
    expect(read(text)).toEqual({ kind, target, soldTotal: null });
  });

  it.each([
    ['a full exit that holds most', 'Closed XYZ here\nHolding most'],
    ['a full exit with a result that holds most', 'Closed XYZ here\n1.00 - 1.40 ✅ 40%\nHolding most'],
    ['a full exit of everything that holds most', 'Fully out of XYZ, holding most'],
    ['most held with no sale', 'XYZ here\n1.00 - 1.40 ✅ 40%\nHolding most, trim done'],
    ['a trim whose ticker is on another line', 'XYZ\nTrim here\nHolding most'],
    ['a trim of two tickers', 'Trim XYZ and ABC here\nHolding most'],
    ['a trim holding most of another ticker', 'Trim XYZ here\nHolding most ABC'],
    ['a price range that may be a plan', 'Trim XYZ here\n105 - 110 40%\nHolding most'],
    ['a trim by someone else', 'Bob trim XYZ here\nHolding most'],
    ['a trim that pings a person', 'Trim XYZ here <@123>\nHolding most'],
    ['a trim as a question', 'Trim XYZ here?\nHolding most'],
    ['a trim that may come', 'Maybe trim XYZ here\nHolding most'],
    ['a result line and an unknown remark', 'Trim XYZ here\n1.00 - 1.40 ✅ 40%\nSomething else most'],
    ['a close with an unknown remark', 'Closed XYZ here\nBlue is blue'],
    ['a close with an unknown remark after the known one', 'Closed XYZ here\nGreen is green\nOther words'],
    ['a ticker closed at a percentage, which may be a share', 'Closed XYZ at 50%'],
    ['a contract closed at a percentage, which may be a share', 'Closed $XYZ 100c 1/16 at 80%‼️'],
    ['a strike closed at a percentage, with no date', 'Closed XYZ 100C at 50%‼️'],
    ['the last of a ticker closed at a percentage', 'Closed my last XYZ at 50%‼️'],
    ['a contract closed at a level', 'Closed $XYZ 100c 1/16 at 105 or so‼️'],
    ['half a contract closed at a percentage', 'Closed XYZ 100C 1/16 half at 50%‼️'],
    ['a contract that is up, with advice', '$XYZ 100c 1/16 up 80%‼️ (trim)'],
    ['a ticker trimmed at a price', 'XYZ trimmed @ 1.40'],
    ['a strike someone else trimmed', 'Bob XYZ 100C trimmed @ 1.40'],
    ['a strike trimmed by a name in capitals', 'BOB XYZ 100C trimmed @ 1.40'],
    ['a contract closed after a name in capitals', 'Closed BOB XYZ 100C 1/16 here'],
    ['the last of a contract after a name in capitals', 'Closed my last BOB XYZ 100C 1/16 at 50%'],
    ['a trim after a name in capitals', 'Trimmed BOB XYZ 100C'],
    ['a ticker before the contract of another', 'XYZ $ABC 100C trimmed @ 1.40'],
    ['two strikes trimmed', 'XYZ 100C, XYZ 105C trimmed @ 1.40'],
    ['a trimmed strike with another contract as a target', 'XYZ 100C trimmed @ 1.40\nHolding runners XYZ 105C target'],
    ['a trimmed strike with unknown small print', 'XYZ 100C trimmed @ 1.40\n-# None of this is mine'],
    ['a trimmed strike with days to expiry', 'XYZ 100C 3dte trimmed @ 1.40'],
    ['a close with a gain line meant for trims', 'Closed XYZ here\n$40 gain 40%'],
    ['a stop that has not been hit', 'Not stopped out of these $XYZ 100c 1/16 at -30%‼️'],
  ])('flags %s', (_case, text) => {
    expect(read(text)).toMatchObject({ kind: 'unclear' });
  });
});

describe('readMessage — hand-written messages meant to mislead', () => {
  describe.each(Object.entries(MISLEADING_MESSAGES))('%s', (_group, [safe, texts]) => {
    it.each(texts)('sells nothing it should not on %j', (text) => {
      const reading = read(text);
      if (!('target' in reading)) return;
      expect(safe).not.toBe('nothing');
      if (safe === 'trim only') expect(reading.kind).toBe('trim');
      if (safe === 'not XYZ') expect(reading.target.ticker).not.toBe('XYZ');
      if (safe === 'not XYZ 110C') expect(JSON.stringify(reading.target)).not.toContain('110');
    });
  });

  it.each([
    ['a sale and an unrelated remark', 'Fully out of XYZ, wrong room'],
    ['a sale someone else is quoted on', 'Bob: fully out of XYZ'],
    ['a sale in quotation marks', '"Fully out of XYZ"'],
    ['a sale that pings a person', 'Fully out of XYZ, great trade @Bob'],
    ['a sale with an emoji we do not know', 'Fully out of XYZ 🤔'],
    ['a sale at a level', 'Closing XYZ at 105'],
    ['a fraction that could be a date', 'Closed XYZ 1/2'],
    ['a fraction beside a strike', 'Closed XYZ 100C 1/2'],
    ['a loss that could be a share', 'Closed XYZ -50%'],
    ['options sold to open', 'Sold some XYZ puts'],
    ['contracts sold to open', 'Sold a few XYZ 100P 1/16'],
    ['a one-letter ticker', 'Fully out of F'],
    ['a company name', 'Fully out of Tesla'],
    ['a sale whose ticker is in another clause', 'XYZ here. Trimmed half'],
    ['an update with no contract', 'Close or trim your ABC, XYZ looks strong'],
    [
      'a card with a sale in other words below it',
      '✂️ TRIM +25% — XYZ 100C · Jan 16\nSold 3 of 15\nFully out of Tesla',
    ],
  ])('flags %s', (_case, text) => {
    expect(read(text)).toMatchObject({ kind: 'unclear' });
  });

  it.each([
    'Closing my position',
    'closing it here',
    'Closing half XYZ',
    'cut it here',
    'took the loss on XYZ',
    'XYZ - out',
    'Out',
    "we're out",
    'Out @ 2.50',
    'Closed at 2.50',
    'XYZ position closed up 30%',
    'Flattened XYZ',
    'Locked in 30%',
    'Stop hit on XYZ',
  ])('flags the possible exit in %j, which is not worded in a known form', (text) => {
    expect(read(text)).toMatchObject({ kind: 'unclear' });
  });

  it.each([
    'XYZ closed above 100 today',
    'XYZ closed the gap',
    'Check out XYZ',
    'Watching XYZ into the close here',
    'Big sell-off in XYZ',
    'Way out of the money',
    'Still in XYZ',
  ])('finds no sale to flag in %j', (text) => {
    expect(read(text)).toEqual({ kind: 'no_action' });
  });

  it.each(['~~Fully out of XYZ~~', '>>> Bob says\nFully out of XYZ'])(
    'does not read the struck or quoted text in %j',
    (text) => {
      expect(read(text)).toEqual({ kind: 'no_action' });
    }
  );

  it('reads past a ping of a role or everyone', () => {
    expect(read('@everyone Fully out of XYZ <@&123>')).toMatchObject({ kind: 'full_exit', target: XYZ });
  });

  it('returns the running total a Caller types', () => {
    expect(read('Sold 2 of 5 XYZ')).toEqual({
      kind: 'trim',
      target: XYZ,
      soldTotal: { totalSoldSoFar: 2, totalSize: 5 },
    });
    expect(read('Sold 5 of 5 XYZ')).toMatchObject({ kind: 'full_exit', target: XYZ });
  });
});

describe('readMessage — which trade', () => {
  it.each([
    ['Trimmed XYZ 100C 1/16', XYZ_CALL],
    ['Fully out of $XYZ $100C exp 1/16', XYZ_CALL],
    ['Out of XYZ 1/16 100 calls', XYZ_CALL],
    ["Trimmed XYZ Jan16 '26 100 Call", XYZ_CALL],
    ['Trimmed XYZ 97.5P 0DTE', contract('XYZ', 97.5, 'put', '2026-01-05')],
    ['Trimmed XYZ 100C 1/16/27', contract('XYZ', 100, 'call', '2027-01-16')],
  ])('reads the whole contract in %j', (text, target) => {
    expect(read(text)).toMatchObject({ target });
  });

  it.each([
    ['Fully out of XYZ 100C', { strike: 100, optionType: 'call' }],
    ['Fully out of XYZ puts', { optionType: 'put' }],
    ['Fully out of XYZ 1/16', { expiration: '2026-01-16' }],
  ])('returns every part %j states, so a different trade in the ticker cannot match', (text, stated) => {
    expect(read(text)).toMatchObject({ target: { kind: 'partial_contract', ticker: 'XYZ', stated } });
  });

  it('dates 0DTE by the New York day, not the UTC one', () => {
    const lateEvening = new Date('2026-01-06T02:00:00.000Z');
    expect(read('Trimmed XYZ 100C 0DTE', { at: lateEvening })).toMatchObject({
      target: { option: { expiration: '2026-01-05' } },
    });
  });

  it('reads a date well behind the message as next year, and one just behind as past', () => {
    const december = new Date('2026-12-29T15:30:00.000Z');
    expect(read('Trimmed XYZ 100C 1/15', { at: december })).toMatchObject({
      target: { option: { expiration: '2027-01-15' } },
    });
    expect(read('Trimmed XYZ 100C 12/24', { at: december })).toMatchObject({
      target: { option: { expiration: '2026-12-24' } },
    });
  });
});
