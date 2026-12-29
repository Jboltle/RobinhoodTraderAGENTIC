/**
 * The fixtures are placeholders: field names follow the capture tooling, the
 * values are invented. Replace each file with a sanitized capture of the same
 * kind; a test that then fails is a real difference in RelayDesk's shape.
 */
import { describe, expect, it } from 'vitest';

import { defaultSettings } from '../../shared/types.js';
import { checkRisk, NO_TRADES_YET } from '../../trader/pipeline/riskFilter.js';
import commentary from '../__fixtures__/commentary.placeholder.json' with { type: 'json' };
import entry from '../__fixtures__/entry.placeholder.json' with { type: 'json' };
import exit from '../__fixtures__/exit.placeholder.json' with { type: 'json' };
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
      ticker: 'CRWV',
      orderType: 'limit',
      limitPrice: 4.25,
      sizeHint: null,
      positionSize: null,
      option: { optionType: 'call', strike: 60, expiration: '2027-01-15' },
      confidence: 1,
      rationale: 'RelayDesk entry from Placeholder Caller: CRWV 60C 2027-01-15 at $4.25',
    });
  });

  it('returns the idempotency key and the Caller beside the callout', () => {
    expect(mapToCallout({ ...entry, id: 42, signalId: 7 }).alert).toMatchObject({
      id: '42',
      signalId: '7',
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
    expect(risk).toMatchObject({ allow: true, assetType: 'option', orderType: 'limit', limitPrice: 4.25 });
  });
});

describe('mapRelayDeskAlertToCallout — incomplete or contradictory entries', () => {
  it.each([
    ['no contract', { contract: null }, 'contract'],
    ['an unreadable contract', { contract: 'CRWV 60C 1/15' }, 'unreadable contract'],
    ['a multi-leg contract', { contract: 'CRWV 2027-01-15 60 CALL / 70 CALL' }, 'unreadable contract'],
    ['a date that does not exist', { contract: 'CRWV 2027-02-30 60 CALL' }, 'expiration'],
    ['a zero strike', { contract: 'CRWV 2027-01-15 0 CALL' }, 'strike'],
    ['a symbol that contradicts the contract', { symbol: 'NVDA' }, 'contradicts contract ticker CRWV'],
    ['a direction that contradicts the contract', { direction: 'put' }, 'contradicts contract type call'],
    ['a direction that is neither call nor put', { direction: 'long' }, 'direction'],
    ['no signal to attribute it to', { signalId: null }, 'signalId'],
    ['a zero price', { alertPrice: 0 }, 'alertPrice'],
    ['a price sent as text', { alertPrice: '4.25' }, 'alertPrice'],
  ])('fails an entry with %s', (_case, override, reason) => {
    expect(mapRelayDeskAlertToCallout({ ...entry, ...override })).toEqual({
      disposition: 'failed',
      reason: expect.stringContaining(reason),
    });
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
      reason: 'unsupported event type exit names a contract',
    });
  });

  it('never assumes an item without an event type is an entry', () => {
    expect(mapRelayDeskAlertToCallout({ ...entry, eventType: undefined }).disposition).toBe('failed');
  });

  it.each([null, undefined, 'entry', [], {}, { ...entry, id: '' }])('fails malformed input %j', (raw) => {
    expect(mapRelayDeskAlertToCallout(raw).disposition).toBe('failed');
  });
});
