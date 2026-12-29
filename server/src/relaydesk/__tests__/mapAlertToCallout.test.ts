/**
 * Every fixture value is invented. All but the exit fixture follow the shape
 * observed on Dec 29, 2026 (docs/research/relaydesk-signal-shape.md). The exit
 * fixture is a guess: no exit or trim has been observed.
 */
import { describe, expect, it } from 'vitest';

import { defaultSettings } from '../../shared/types.js';
import { checkRisk, NO_TRADES_YET } from '../../trader/pipeline/riskFilter.js';
import commentary from '../__fixtures__/commentary.placeholder.json' with { type: 'json' };
import entry from '../__fixtures__/entry.placeholder.json' with { type: 'json' };
import exit from '../__fixtures__/exit.placeholder.json' with { type: 'json' };
import management from '../__fixtures__/management.placeholder.json' with { type: 'json' };
import { mapRelayDeskAlertToCallout } from '../mapAlertToCallout.js';

const DURING_MARKET_HOURS = new Date('2026-12-29T15:30:00Z');

function mapToCallout(raw: unknown) {
  const verdict = mapRelayDeskAlertToCallout(raw);
  if (verdict.disposition !== 'callout') throw new Error(`expected a callout: ${verdict.reason}`);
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
      confidence: 1,
      rationale: 'RelayDesk entry from Placeholder Caller: XYZ 100C 2027-03-19 at $1.25',
    });
  });

  it('returns the idempotency key, the Caller and the event time beside the callout', () => {
    expect(mapToCallout(entry).alert).toMatchObject({
      id: 'signal:placeholder-entry',
      signalId: 'placeholder-signal-1',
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

  it('names the signal id when the signal has no name', () => {
    expect(mapToCallout({ ...entry, signalName: null }).callout.rationale).toContain('placeholder-signal-1');
  });

  it('produces a callout the existing risk check accepts at the strictest confidence', () => {
    const settings = { ...defaultSettings(), minConfidence: 1 };
    const risk = checkRisk(mapToCallout(entry).callout, settings, NO_TRADES_YET, DURING_MARKET_HOURS);
    expect(risk).toMatchObject({ allow: true, assetType: 'option', orderType: 'limit', limitPrice: 1.25 });
  });
});

describe('mapRelayDeskAlertToCallout — incomplete or contradictory entries', () => {
  it.each([
    ['no contract', { contract: null }, 'contract'],
    ['an unreadable contract', { contract: 'XYZ 100C 3/19' }, 'unreadable contract'],
    ['a multi-leg contract', { contract: 'XYZ 2027-03-19 100 CALL / 110 CALL' }, 'unreadable contract'],
    ['a date that does not exist', { contract: 'XYZ 2027-02-30 100 CALL' }, 'expiration'],
    ['a zero strike', { contract: 'XYZ 2027-03-19 0 CALL' }, 'strike'],
    ['a symbol that contradicts the contract', { symbol: 'NVDA' }, 'contradicts contract ticker XYZ'],
    ['a direction that contradicts the contract', { direction: 'put' }, 'contradicts contract type call'],
    ['a direction that is neither call nor put', { direction: 'long' }, 'direction'],
    ['no signal to attribute it to', { signalId: null }, 'signalId'],
    ['a numeric signal id', { signalId: 7 }, 'signalId'],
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
  ])('fails when the price is %s instead of buying at market', (_case, override) => {
    expect(mapRelayDeskAlertToCallout({ ...entry, ...override })).toEqual({
      disposition: 'failed',
      code: 'missing_price',
      reason: 'entry for XYZ 100C 2027-03-19 states no price',
    });
  });

  it('reports a malformed entry as malformed even when its price is missing too', () => {
    expect(mapRelayDeskAlertToCallout({ ...entry, alertPrice: null, contract: 'nope' })).toMatchObject({
      code: 'invalid_alert',
    });
  });
});

describe('mapRelayDeskAlertToCallout — entries labelled unlike any observed entry', () => {
  it.each([
    ['another kind', { kind: 'source_observation' }],
    ['no kind', { kind: undefined }],
    ['a reason code', { reasonCode: 'no_entry_recognized' }],
    ['a differently cased management code', { reasonCode: 'Management' }],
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
    '', ' ', '0', '0.00', '0.001', '0.0000001', '-1.25', '+1.25', '$1.25', '1,250.00', '1.25-1.40', '1.2.5', '.5', '1.',
    ' 1.25', '1.25\n', '1e2', '0x10', 'NaN', 'Infinity', '9'.repeat(400), 1.25, 0, true, ['1.25'],
  ])('fails %j instead of trading at market', (alertPrice) => {
    expect(mapRelayDeskAlertToCallout({ ...entry, alertPrice })).toEqual({
      disposition: 'failed',
      code: 'invalid_alert',
      reason: expect.stringContaining('alertPrice'),
    });
  });
});

describe('mapRelayDeskAlertToCallout — messages about a position already held', () => {
  const MANAGEMENT_VERDICT = {
    disposition: 'failed',
    code: 'management_message',
    reason: 'message about a position the Caller already holds; possible exit, not traded',
  };

  it('fails visibly under its own code, apart from malformed alerts', () => {
    expect(mapRelayDeskAlertToCallout(management)).toEqual(MANAGEMENT_VERDICT);
  });

  it.each([
    ['a complete entry', entry],
    ['an entry with an unreadable price', { ...entry, alertPrice: 'n/a' }],
    ['an exit naming a contract', exit],
  ])('never trades %s labelled management', (_case, item) => {
    expect(mapRelayDeskAlertToCallout({ ...item, reasonCode: 'management' })).toEqual(MANAGEMENT_VERDICT);
  });
});

describe('mapRelayDeskAlertToCallout — everything else', () => {
  it('files commentary as not a callout', () => {
    expect(mapRelayDeskAlertToCallout(commentary)).toEqual({
      disposition: 'not_callout',
      reason: 'commentary that names no symbol or contract',
    });
  });

  it('files commentary that omits symbol and contract the same way', () => {
    const { symbol: _symbol, contract: _contract, ...bare } = commentary;
    expect(mapRelayDeskAlertToCallout(bare).disposition).toBe('not_callout');
  });

  it.each([
    ['an exit naming only the ticker', { ...exit, contract: null }],
    ['a trim naming only the ticker', { ...exit, eventType: 'trim', contract: null }],
    ['an exit naming nothing', { ...exit, symbol: null, contract: null }],
    ['an unknown event with only an alert id', { ...exit, eventType: 'unknown', symbol: null, contract: null }],
    ['a miscased entry with no contract', { ...entry, eventType: 'ENTRY', contract: null }],
    ['commentary naming a ticker', { ...commentary, symbol: 'XYZ' }],
    ['an item with only an id', { id: 'placeholder' }],
  ])('fails %s instead of dropping it', (_case, raw) => {
    expect(mapRelayDeskAlertToCallout(raw)).toMatchObject({ disposition: 'failed', code: 'unsupported_event' });
  });

  it('bounds the reason however long the payload is', () => {
    const verdict = mapRelayDeskAlertToCallout({ ...entry, contract: 'z'.repeat(1_000_000) });
    if (verdict.disposition === 'callout') throw new Error('expected a failure');
    expect(verdict.reason.length).toBeLessThanOrEqual(500);
  });

  it('fails an exit visibly instead of dropping it or buying it', () => {
    expect(mapRelayDeskAlertToCallout(exit)).toEqual({
      disposition: 'failed',
      code: 'unsupported_event',
      reason: 'unsupported event type exit',
    });
  });

  it('never assumes an item without an event type is an entry', () => {
    expect(mapRelayDeskAlertToCallout({ ...entry, eventType: undefined }).disposition).toBe('failed');
  });

  it.each([null, undefined, 'entry', [], {}, { ...entry, id: '' }])('fails malformed input %j', (raw) => {
    expect(mapRelayDeskAlertToCallout(raw)).toMatchObject({ disposition: 'failed', code: 'invalid_alert' });
  });
});
