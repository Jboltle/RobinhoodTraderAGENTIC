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

  it('returns the idempotency key and the Caller beside the callout', () => {
    expect(mapToCallout(entry).alert).toMatchObject({
      id: 'signal:placeholder-entry',
      signalId: 'placeholder-signal-1',
      signalName: 'Placeholder Caller',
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
    ['0.05', 0.05],
    ['12.50', 12.5],
  ])('reads the price string %j as %d', (alertPrice, limitPrice) => {
    expect(mapToCallout({ ...entry, alertPrice }).callout).toMatchObject({ orderType: 'limit', limitPrice });
  });

  it('goes to market when the alert states no price', () => {
    expect(mapToCallout({ ...entry, alertPrice: null }).callout).toMatchObject({
      orderType: 'market',
      limitPrice: null,
    });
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
  ])('fails an entry with %s', (_case, override, reason) => {
    expect(mapRelayDeskAlertToCallout({ ...entry, ...override })).toEqual({
      disposition: 'failed',
      code: 'invalid_alert',
      reason: expect.stringContaining(reason),
    });
  });
});

describe('mapRelayDeskAlertToCallout — prices that are not a plain positive decimal string', () => {
  it.each([
    '', ' ', '0', '0.00', '-1.25', '+1.25', '$1.25', '1,250.00', '1.25-1.40', '1.2.5', '.5', '1.',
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
      reason: 'event type source_message names no contract',
    });
  });

  it('fails an exit visibly instead of dropping it or buying it', () => {
    expect(mapRelayDeskAlertToCallout(exit)).toEqual({
      disposition: 'failed',
      code: 'unsupported_event',
      reason: 'unsupported event type exit names a contract',
    });
  });

  it('never assumes an item without an event type is an entry', () => {
    expect(mapRelayDeskAlertToCallout({ ...entry, eventType: undefined }).disposition).toBe('failed');
  });

  it.each([null, undefined, 'entry', [], {}, { ...entry, id: '' }])('fails malformed input %j', (raw) => {
    expect(mapRelayDeskAlertToCallout(raw)).toMatchObject({ disposition: 'failed', code: 'invalid_alert' });
  });
});
