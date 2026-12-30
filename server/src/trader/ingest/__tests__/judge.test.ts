import { describe, expect, it } from 'vitest';

import { LATE_AFTER_MS, MAX_AHEAD_MS, judge, type StoredEvent } from '../judge.js';
import { NOW, entryEvent, messageEvent, secondsAgo, trimEvent } from './events.js';

const LATE_SECONDS = LATE_AFTER_MS / 1_000;
const AHEAD_SECONDS = MAX_AHEAD_MS / 1_000;
const NO_CALLER = { callerId: null };
const TEST_FEED = { callerId: null, isTest: true };
const RENAMED_TO_TEST = { isTest: true };
const SOLD_ALL = 'Fully out of XYZ 100C 3/19';

const verdictOf = (event: StoredEvent) => judge(event, NOW).verdict;

describe('judge: entries', () => {
  it('buys a fresh entry at its stated price', () => {
    expect(judge(entryEvent(), NOW)).toMatchObject({
      verdict: { disposition: 'callout', parse: { action: 'buy', ticker: 'XYZ', orderType: 'limit', limitPrice: 1.25 } },
      isPossibleExit: false,
      soldTotal: null,
    });
  });

  it('keeps an entry without a price as a limit buy that still needs one', () => {
    expect(verdictOf(entryEvent({ alertPrice: null }))).toMatchObject({
      disposition: 'callout',
      parse: { unpriced: true, orderType: 'limit', limitPrice: null },
    });
  });

  it('buys at exactly two minutes and never after', () => {
    expect(verdictOf(entryEvent({}, { occurredAt: secondsAgo(LATE_SECONDS) })).disposition).toBe('callout');
    expect(verdictOf(entryEvent({}, { occurredAt: secondsAgo(LATE_SECONDS + 1) }))).toMatchObject({
      disposition: 'missed',
      reason: expect.stringContaining('too late'),
    });
  });

  it('allows a clock difference of a minute and never trades what is dated further ahead', () => {
    expect(verdictOf(entryEvent({}, { occurredAt: secondsAgo(-AHEAD_SECONDS) })).disposition).toBe('callout');
    expect(verdictOf(entryEvent({}, { occurredAt: secondsAgo(-AHEAD_SECONDS - 1) }))).toMatchObject({
      disposition: 'failed',
      code: 'invalid_time',
      ticker: 'XYZ',
    });
  });

  it.each([
    ['no time', null],
    ['a time that is none', new Date(Number.NaN)],
  ])('never trades an entry with %s', (_case, occurredAt) => {
    const event = { ...entryEvent(), occurredAt };
    expect(verdictOf(event)).toMatchObject({ disposition: 'failed', code: 'invalid_time' });
  });

  it.each([
    ['missing_caller', { signalName: null }],
    ['missing_contract', { contract: null }],
    ['unrecognized_entry', { kind: 'other' }],
    ['invalid_alert', { alertPrice: '0' }],
    ['needs_correction', { state: 'needs_correction' }],
  ])('keeps the ticker of an entry that is %s, for later exits that name only that', (code, raw) => {
    expect(verdictOf(entryEvent({ symbol: ' xyz ', ...raw }))).toMatchObject({ disposition: 'failed', code, ticker: 'XYZ' });
  });

  it.each([null, '', '  ', 7])('has no ticker when the symbol is %j', (symbol) => {
    expect(verdictOf(entryEvent({ symbol, contract: null }))).toMatchObject({ disposition: 'failed', ticker: null });
  });
});

describe('judge: test feeds', () => {
  it.each([
    ['an entry', entryEvent({}, TEST_FEED)],
    ['a malformed entry', entryEvent({ contract: 7 }, TEST_FEED)],
    ['an exit', trimEvent(TEST_FEED)],
    ['anything without a time', entryEvent({}, { ...TEST_FEED, occurredAt: null })],
  ])('ignores %s from a feed that never had a Caller', (_case, event) => {
    expect(judge(event, NOW)).toMatchObject({ verdict: { disposition: 'not_callout' }, isPossibleExit: false });
  });

  it.each([
    ['fresh', entryEvent({}, RENAMED_TO_TEST)],
    ['late', entryEvent({}, { ...RENAMED_TO_TEST, occurredAt: secondsAgo(LATE_SECONDS * 5) })],
    ['malformed', entryEvent({ alertPrice: 'free' }, RENAMED_TO_TEST)],
  ])('buys nothing from a renamed feed: %s entry', (_case, event) => {
    expect(verdictOf(event)).toMatchObject({ disposition: 'failed', code: 'renamed_to_test', ticker: 'XYZ' });
  });

  it('still counts the exits of a renamed feed', () => {
    expect(judge(trimEvent(RENAMED_TO_TEST), NOW)).toMatchObject({ isPossibleExit: true, verdict: { code: 'exit_unmatched' } });
  });
});

describe('judge: exits', () => {
  it('flags an exit with the contract and the totals it names, and leaves the ticker empty', () => {
    expect(judge(messageEvent('Sold 10 of 10 XYZ 100C 3/19'), NOW)).toEqual({
      verdict: {
        disposition: 'failed',
        code: 'exit_unmatched',
        reason: 'exit in XYZ that was not matched to a trade, not traded',
        ticker: null,
        exitContract: { symbol: 'XYZ', option: { optionType: 'call', strike: 100, expiration: '2026-03-19' } },
      },
      isPossibleExit: true,
      soldTotal: { totalSoldSoFar: 10, totalSize: 10 },
    });
  });

  it('leaves out what an exit does not say', () => {
    expect(verdictOf(messageEvent('Fully out of XYZ'))).toMatchObject({ exitContract: { symbol: 'XYZ' } });
    expect(verdictOf(messageEvent('Fully out of XYZ 100C'))).toMatchObject({
      exitContract: { symbol: 'XYZ', option: { strike: 100, optionType: 'call' } },
    });
  });

  it.each([
    ['has no Caller', NO_CALLER],
    ['is dated ahead', { occurredAt: secondsAgo(-AHEAD_SECONDS - 1) }],
    ['has no Caller and is dated ahead', { ...NO_CALLER, occurredAt: secondsAgo(-AHEAD_SECONDS - 1) }],
    ['is an hour old', { occurredAt: secondsAgo(3_600) }],
  ])('still tells the holders when the exit %s', (_case, overrides) => {
    expect(judge(messageEvent(SOLD_ALL, overrides), NOW)).toMatchObject({
      isPossibleExit: true,
      verdict: { disposition: 'failed', code: 'exit_unmatched', exitContract: { symbol: 'XYZ' } },
    });
  });

  it('says why an exit was not traded', () => {
    expect(verdictOf(messageEvent(SOLD_ALL, NO_CALLER))).toMatchObject({ reason: expect.stringContaining('no Caller yet') });
    expect(verdictOf(messageEvent(SOLD_ALL, { occurredAt: secondsAgo(-3_600) }))).toMatchObject({
      reason: expect.stringContaining('dated in the future'),
    });
  });

  it('flags an exit marked as needing correction', () => {
    expect(judge(messageEvent(SOLD_ALL, {}, { state: 'needs_correction' }), NOW)).toMatchObject({
      isPossibleExit: true,
      verdict: { code: 'exit_unmatched' },
    });
  });

  it.each([
    ['the contract', { contract: 'XYZ 2027-03-19 100 CALL' }, { symbol: 'XYZ', option: { optionType: 'call', strike: 100, expiration: '2027-03-19' } }],
    ['only the ticker when the contract is unreadable', { contract: 'soon' }, { symbol: 'XYZ' }],
    ['nothing when ticker and contract disagree', { symbol: 'ABC' }, null],
    ['nothing when the ticker is no ticker', { symbol: 'XYZ calls', contract: null }, null],
  ])('reads from a structured exit %s', (_case, raw, exitContract) => {
    expect(judge(entryEvent({ eventType: 'exit', ...raw }), NOW)).toMatchObject({
      isPossibleExit: true,
      verdict: { code: 'exit_unmatched', exitContract, ticker: null },
    });
  });
});

describe('judge: everything else', () => {
  it.each(['placeholder message text', 'Averaged down on XYZ 100C'])('buys nothing on %j', (text) => {
    expect(judge(messageEvent(text), NOW)).toMatchObject({ verdict: { disposition: 'not_callout' }, isPossibleExit: false });
  });

  it('fails a management message without an action, and tells no holder', () => {
    expect(judge(messageEvent('placeholder message text', {}, { reasonCode: 'management' }), NOW)).toMatchObject({
      verdict: { disposition: 'failed', code: 'management_message' },
      isPossibleExit: false,
    });
  });

  it.each([null, undefined, 'text', [], {}, { id: '' }])('fails the payload %j instead of throwing', (raw) => {
    expect(verdictOf({ ...entryEvent(), raw })).toMatchObject({ disposition: 'failed', code: 'invalid_alert' });
  });
});
