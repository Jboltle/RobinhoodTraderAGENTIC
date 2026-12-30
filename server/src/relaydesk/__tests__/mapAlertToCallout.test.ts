/**
 * Every fixture value is invented, in the shape observed on Dec 29, 2026
 * (docs/research/relaydesk-signal-shape.md).
 */
import { describe, expect, it } from 'vitest';

import { CalloutSchema, defaultSettings } from '../../shared/types.js';
import { checkRisk, NO_TRADES_YET } from '../../trader/pipeline/riskFilter.js';
import commentary from '../__fixtures__/commentary.placeholder.json' with { type: 'json' };
import entry from '../__fixtures__/entry.placeholder.json' with { type: 'json' };
import management from '../__fixtures__/management.placeholder.json' with { type: 'json' };
import { mapRelayDeskAlertToCallout } from '../mapAlertToCallout.js';

/** A guess: every exit observed is a text message, never an event of its own. */
const structuredExit = { ...entry, id: 'signal:placeholder-exit', eventType: 'exit' };

const DURING_MARKET_HOURS = new Date('2026-12-29T15:30:00Z');

function mapToCallout(raw: unknown) {
  const verdict = mapRelayDeskAlertToCallout(raw);
  if (verdict.disposition !== 'callout' || verdict.kind !== 'entry') throw new Error('expected an entry');
  return verdict;
}

describe('mapRelayDeskAlertToCallout — entries', () => {
  it('maps a complete entry to a limit buy of the named contract', () => {
    expect(mapToCallout(entry).callout).toEqual({
      isCallout: true,
      assetType: 'option',
      action: 'buy',
      isAddition: false,
      ticker: 'XYZ',
      orderType: 'limit',
      limitPrice: 1.25,
      sizeHint: null,
      positionSize: null,
      option: { optionType: 'call', strike: 100, expiration: '2027-03-19' },
      isRisky: false,
      riskLabel: null,
      confidence: 1,
      rationale: 'RelayDesk entry from Placeholder Caller: XYZ 100C 2027-03-19 at $1.25',
    });
  });

  it('returns the idempotency key and the event time beside the callout, and no signalId to mistake for the Caller', () => {
    expect(mapToCallout(entry).alert).not.toHaveProperty('signalId');
    expect(mapToCallout(entry).alert).toMatchObject({
      id: 'signal:placeholder-entry',
      signalName: 'Placeholder Caller',
      occurredAt: '2026-01-05T15:30:00.000Z',
    });
  });

  it('reads a put with a fractional strike, whatever the casing', () => {
    const { callout } = mapToCallout({
      ...entry,
      symbol: 'spy',
      contract: 'spy 2026-12-31 612.5 put',
      direction: 'PUT',
    });
    expect(callout.ticker).toBe('SPY');
    expect(callout.option).toEqual({ optionType: 'put', strike: 612.5, expiration: '2026-12-31' });
  });

  it.each([
    ['1.25', 1.25],
    ['3', 3],
    ['0.01', 0.01],
    ['12.50', 12.5],
  ])('reads the price string %j as %d', (alertPrice, limitPrice) => {
    expect(mapToCallout({ ...entry, alertPrice }).callout).toMatchObject({ orderType: 'limit', limitPrice });
  });

  it.each([
    ['the day the alert fired', '2026-01-05T15:30:00.000Z'],
    ['still that day in New York, though already the next in UTC', '2026-01-06T04:59:59.000Z'],
  ])('keeps a contract expiring %s', (_case, occurredAt) => {
    const contract = 'XYZ 2026-01-05 100 CALL';
    expect(mapToCallout({ ...entry, contract, occurredAt }).callout.option?.expiration).toBe('2026-01-05');
  });

  it('takes the option type from the contract when direction is absent', () => {
    expect(mapToCallout({ ...entry, direction: null }).callout.option?.optionType).toBe('call');
  });

  it.each([null, undefined, 7])('maps an entry whose signalId is %j: the Caller is on the stored event', (signalId) => {
    expect(mapToCallout({ ...entry, signalId }).callout.ticker).toBe('XYZ');
  });

  it('ignores sizes in the alert', () => {
    const { callout } = mapToCallout({ ...entry, shares: 100, contracts: 10, quantity: 5, amountUsd: '500' });
    expect(callout).toMatchObject({ sizeHint: null, positionSize: null });
  });

  it.each([
    ['Placeholder Caller — High Risk', true, 'High Risk'],
    ['Placeholder Caller - HIGH RISK', true, 'High Risk'],
    ['Placeholder Caller — High-Risk', true, 'High Risk'],
    ['Placeholder Caller — Speculative', true, 'Speculative'],
    ['speculative placeholder', true, 'Speculative'],
    ['Placeholder Caller', false, null],
    ['Risk Placeholder', false, null],
  ])('reads a signal named %j as risky: %s, labelled %j', (signalName, isRisky, riskLabel) => {
    expect(mapToCallout({ ...entry, signalName }).callout).toMatchObject({ isRisky, riskLabel });
  });

  it.each([null, undefined, '', '  '])(
    'never returns a buy for a feed named %j, which belongs to no Caller',
    (signalName) => {
      expect(mapRelayDeskAlertToCallout({ ...entry, signalName })).toEqual({
        disposition: 'failed',
        code: 'missing_caller',
        reason: 'entry does not name its feed, so it belongs to no Caller and nobody may buy it',
      });
    }
  );

  it.each([
    ['names no contract', { contract: null }],
    ['has an unreadable price', { alertPrice: 'free' }],
    ['is not labelled like other entries', { reasonCode: 'management' }],
  ])('reports the missing feed name first when the entry also %s', (_case, fault) => {
    const verdict = mapRelayDeskAlertToCallout({ ...entry, signalName: null, ...fault });
    expect(verdict).toMatchObject({ disposition: 'failed', code: 'missing_caller' });
  });

  it('produces a callout the existing risk check accepts at the strictest confidence', () => {
    const settings = { ...defaultSettings(), minConfidence: 1, tradingEnabled: true, entryPct: 1 };
    const risk = checkRisk(mapToCallout(entry).callout, settings, NO_TRADES_YET, DURING_MARKET_HOURS);
    expect(risk).toMatchObject({ allow: true, assetType: 'option', orderType: 'limit', limitPrice: 1.25 });
  });
});

describe('mapRelayDeskAlertToCallout — incomplete or contradictory entries', () => {
  it.each([
    ['an empty contract', { contract: '' }, 'unreadable contract'],
    ['an unreadable contract', { contract: 'XYZ 100C 3/19' }, 'unreadable contract'],
    ['a multi-leg contract', { contract: 'XYZ 2027-03-19 100 CALL / 110 CALL' }, 'unreadable contract'],
    ['a date that does not exist', { contract: 'XYZ 2027-02-30 100 CALL' }, 'expiration'],
    ['a zero strike', { contract: 'XYZ 2027-03-19 0 CALL' }, 'strike'],
    ['a symbol that contradicts the contract', { symbol: 'NVDA' }, 'contradicts contract ticker XYZ'],
    ['a direction that contradicts the contract', { direction: 'put' }, 'contradicts contract type call'],
    ['a direction that is neither call nor put', { direction: 'long' }, 'direction'],
    ['a contract that expired years ago', { contract: 'XYZ 2020-03-20 100 CALL' }, 'expired before the alert'],
    [
      'a contract that expired the day before in New York',
      { contract: 'XYZ 2026-01-05 100 CALL', occurredAt: '2026-01-06T05:00:00.000Z' },
      'expired before the alert',
    ],
    ['an unreadable event time', { occurredAt: 'yesterday' }, 'occurredAt'],
    ['no event time', { occurredAt: null }, 'occurredAt'],
  ])('fails an entry with %s', (_case, override, reason) => {
    expect(mapRelayDeskAlertToCallout({ ...entry, ...override })).toEqual({
      disposition: 'failed',
      code: 'invalid_alert',
      reason: expect.stringContaining(reason),
    });
  });
});

describe('mapRelayDeskAlertToCallout — entries with no price', () => {
  it.each([
    ['null', { alertPrice: null }],
    ['absent', { alertPrice: undefined }],
    ['null beside a high price', { alertPrice: null, alertPriceHigh: '1.90' }],
  ])('passes on an entry whose price is %s, marked unpriced and never at market', (_case, override) => {
    expect(mapToCallout({ ...entry, ...override }).callout).toMatchObject({
      action: 'buy',
      orderType: 'limit',
      limitPrice: null,
      unpriced: true,
      rationale: 'RelayDesk entry from Placeholder Caller: XYZ 100C 2027-03-19 with no stated price',
    });
  });

  it('marks nothing on an entry that states its price', () => {
    expect(mapToCallout(entry).callout).not.toHaveProperty('unpriced');
  });

  it('reports a malformed entry as malformed even when its price is missing too', () => {
    expect(mapRelayDeskAlertToCallout({ ...entry, alertPrice: null, contract: 'nope' })).toMatchObject({
      code: 'invalid_alert',
    });
  });
});

describe('mapRelayDeskAlertToCallout — entries with no contract', () => {
  it.each([
    [
      'nothing at all',
      { symbol: null, contract: null, direction: null, alertPrice: null },
      'entry names no contract, so it does not say what to buy',
    ],
    ['only a symbol', { contract: undefined }, 'entry for XYZ names no contract, so it does not say what to buy'],
  ])('refuses an entry that names %s', (_case, override, reason) => {
    expect(mapRelayDeskAlertToCallout({ ...entry, ...override })).toEqual({
      disposition: 'failed',
      code: 'missing_contract',
      reason,
    });
  });
});

describe('mapRelayDeskAlertToCallout — entries labelled unlike any observed entry', () => {
  it.each([
    ['another kind', { kind: 'source_observation' }],
    ['no kind', { kind: undefined }],
    ['a reason code', { reasonCode: 'no_entry_recognized' }],
    ['the management code', { reasonCode: 'management' }],
    ['another kind and no contract', { kind: 'source_observation', contract: null, symbol: null }],
  ])('fails an entry with %s', (_case, override) => {
    expect(mapRelayDeskAlertToCallout({ ...entry, ...override })).toMatchObject({
      disposition: 'failed',
      code: 'unrecognized_entry',
    });
  });

  it('names the labels it did not recognize', () => {
    const verdict = mapRelayDeskAlertToCallout({ ...entry, kind: 'source_observation', reasonCode: 'other' });
    expect(verdict).toMatchObject({ reason: 'entry has kind source_observation and reason code other' });
  });
});

describe('mapRelayDeskAlertToCallout — prices that are not a plain positive decimal string', () => {
  it.each([
    '',
    ' ',
    '0',
    '0.00',
    '0.001',
    '0.0000001',
    '-1.25',
    '+1.25',
    '$1.25',
    '1,250.00',
    '1.25-1.40',
    '1.2.5',
    '.5',
    '1.',
    ' 1.25',
    '1.25\n',
    '1e2',
    '0x10',
    'NaN',
    'Infinity',
    '9'.repeat(400),
    1.25,
    0,
    true,
    ['1.25'],
  ])('fails %j instead of trading at market', (alertPrice) => {
    expect(mapRelayDeskAlertToCallout({ ...entry, alertPrice })).toEqual({
      disposition: 'failed',
      code: 'invalid_alert',
      reason: expect.stringContaining('alertPrice'),
    });
  });
});

describe('mapRelayDeskAlertToCallout — messages', () => {
  const message = (messagePreview: unknown, override = {}) => ({ ...management, messagePreview, ...override });

  it('maps a trim card to the contract it names', () => {
    expect(mapRelayDeskAlertToCallout(management)).toEqual({
      disposition: 'callout',
      kind: 'trim',
      target: {
        kind: 'contract',
        ticker: 'XYZ',
        option: { optionType: 'call', strike: 100, expiration: '2026-03-19' },
      },
      soldTotal: { totalSoldSoFar: 3, totalSize: 15 },
    });
  });

  it('maps a "Close or trim" update to its own kind', () => {
    const update = message('Close or trim & set SL to breakeven\nXYZ 100C 2026-03-19');
    expect(mapRelayDeskAlertToCallout(update)).toMatchObject({ kind: 'close_or_trim', target: { kind: 'contract' } });
  });

  it.each([
    ['Fully out of XYZ', 'full_exit'],
    ['Trimmed half XYZ', 'trim'],
  ])('maps %j to %s of the ticker', (text, kind) => {
    expect(mapRelayDeskAlertToCallout(message(text))).toEqual({
      disposition: 'callout',
      kind,
      target: { kind: 'ticker', ticker: 'XYZ' },
      soldTotal: null,
    });
  });

  it.each(['no_entry_recognized', 'parser_unrecognized', null])(
    'reads exits under reason code %j too',
    (reasonCode) => {
      expect(mapRelayDeskAlertToCallout(message('Fully out of XYZ', { reasonCode }))).toMatchObject({
        kind: 'full_exit',
      });
    }
  );

  it('files an Average as not a callout: followers never copy one', () => {
    expect(mapRelayDeskAlertToCallout(message('Averaged down on XYZ'))).toEqual({
      disposition: 'not_callout',
      kind: 'average',
      reason: 'the Caller averaged into a position; never copied',
    });
  });

  it.each([
    ['a conditional exit', message('Fully out of XYZ if it loses 95')],
    ['a cut-off exit', message('Fully out of XYZ', { messagePreviewTruncated: true })],
    ['an exit in an expiration recap', message('Fully out of XYZ', { reasonCode: 'expiration_recap' })],
  ])('flags %s and sells nothing', (_case, raw) => {
    expect(mapRelayDeskAlertToCallout(raw)).toMatchObject({ disposition: 'failed', code: 'exit_unmatched' });
  });

  it.each(['Letting this one breathe', ''])('flags the management message %j it finds no action in', (text) => {
    expect(mapRelayDeskAlertToCallout(message(text))).toEqual({
      disposition: 'failed',
      code: 'management_message',
      reason:
        'message about a position the Caller already holds, with no action we can read; possible exit, not traded',
    });
  });

  it('files other messages with no action as not a callout', () => {
    expect(mapRelayDeskAlertToCallout(commentary)).toEqual({
      disposition: 'not_callout',
      kind: 'no_action',
      reason: 'message that announces no trade',
    });
  });

  it('reads messages that omit symbol and contract the same way', () => {
    const { symbol: _symbol, contract: _contract, ...bare } = commentary;
    expect(mapRelayDeskAlertToCallout(bare).disposition).toBe('not_callout');
  });

  it.each([
    ['no text', { messagePreview: undefined }, 'messagePreview'],
    ['no word on whether it is cut off', { messagePreviewTruncated: undefined }, 'messagePreviewTruncated'],
    ['an unreadable time', { occurredAt: 'yesterday' }, 'occurredAt'],
  ])('fails a message with %s', (_case, override, reason) => {
    expect(mapRelayDeskAlertToCallout({ ...management, ...override })).toEqual({
      disposition: 'failed',
      code: 'invalid_alert',
      reason: expect.stringContaining(reason),
    });
  });
});

describe('mapRelayDeskAlertToCallout — items RelayDesk marks as needing correction', () => {
  const marked = (item: object) => ({ ...item, state: 'needs_correction' });

  it.each([
    ['an entry whose fields look complete', entry],
    ['an entry with no contract', { ...entry, contract: null }],
    ['an item of type unknown', { ...entry, eventType: 'unknown', direction: null, alertPrice: null }],
    ['an item with no event type', { ...entry, eventType: undefined }],
    ['a message that announces no trade', commentary],
    ['an Average', { ...management, messagePreview: 'Averaged down on XYZ' }],
  ])('fails %s as needs_correction', (_case, item) => {
    expect(mapRelayDeskAlertToCallout(marked(item))).toEqual({
      disposition: 'failed',
      code: 'needs_correction',
      reason: 'RelayDesk marked this item as needing correction',
    });
  });

  it.each([
    ['a trim', management],
    ['a full exit', { ...management, messagePreview: 'Fully out of XYZ' }],
    [
      'a "Close or trim" update',
      { ...management, messagePreview: 'Close or trim & set SL to BE\nXYZ 100C 2026-03-19' },
    ],
    ['an unclear exit', { ...management, messagePreview: 'Might trim XYZ' }],
    ['a structured exit', structuredExit],
  ])('fails %s as exit_unmatched, so it is checked but never sold', (_case, item) => {
    expect(mapRelayDeskAlertToCallout(marked(item))).toMatchObject({ disposition: 'failed', code: 'exit_unmatched' });
  });

  it('reads the mark in any case', () => {
    expect(mapRelayDeskAlertToCallout({ ...entry, state: ' Needs_Correction ' })).toMatchObject({
      code: 'needs_correction',
    });
  });

  it.each(['no_bots_connected', 'source_message', null, undefined])('trades an entry in state %j', (state) => {
    expect(mapRelayDeskAlertToCallout({ ...entry, state }).disposition).toBe('callout');
  });
});

describe('mapRelayDeskAlertToCallout — everything else', () => {
  it.each([
    ['a structured exit', structuredExit],
    ['a structured exit labelled management', { ...structuredExit, reasonCode: 'management' }],
    ['a structured trim naming only the ticker', { ...structuredExit, eventType: 'trim', contract: null }],
    ['an unknown event', { ...entry, eventType: 'unknown' }],
    ['an item without an event type', { ...entry, eventType: undefined }],
    ['a miscased entry with no contract', { ...entry, eventType: 'ENTRY', contract: null }],
    ['a message with a structured ticker', { ...management, symbol: 'XYZ' }],
    ['a message with a structured contract', { ...management, contract: 'XYZ 2027-03-19 100 CALL' }],
    ['a message of another kind', { ...management, kind: 'signal' }],
    ['an item with only an id', { id: 'placeholder' }],
  ])('fails %s instead of dropping it or trading it', (_case, raw) => {
    expect(mapRelayDeskAlertToCallout(raw)).toMatchObject({ disposition: 'failed', code: 'unsupported_event' });
  });

  it('bounds the reason however long the payload is', () => {
    const verdict = mapRelayDeskAlertToCallout({ ...entry, contract: 'z'.repeat(1_000_000) });
    if (verdict.disposition === 'callout') throw new Error('expected a failure');
    expect(verdict.reason.length).toBeLessThanOrEqual(500);
  });

  it.each([null, undefined, 'entry', [], {}, { ...entry, id: '' }])('fails malformed input %j', (raw) => {
    expect(mapRelayDeskAlertToCallout(raw)).toMatchObject({ disposition: 'failed', code: 'invalid_alert' });
  });
});

describe('CalloutSchema — unpriced', () => {
  const { callout } = mapToCallout({ ...entry, alertPrice: null });

  it.each([
    ['a sell', { action: 'sell' }],
    ['a market order', { orderType: 'market' }],
    ['a priced order', { limitPrice: 1.25 }],
  ])('refuses the mark on %s', (_case, override) => {
    expect(CalloutSchema.safeParse({ ...callout, ...override }).success).toBe(false);
  });
});
