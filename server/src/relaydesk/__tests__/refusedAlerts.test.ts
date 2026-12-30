import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRefusalAlerts, REFUSAL_ALERT_INTERVAL_MS, type RefusedEvent } from '../refusedAlerts.js';

const exit: RefusedEvent = {
  externalId: 'event-1',
  signalId: 'signal-a',
  signalName: 'Example Alerts — High Risk',
  callerName: 'Example Alerts',
  isEntry: false,
  code: '22008',
};

const send = vi.fn<(summary: string) => Promise<void>>(async () => undefined);

describe('createRefusalAlerts', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    send.mockClear();
  });
  afterEach(() => vi.useRealTimers());

  it('sends one alert that names each event, and warns only about exits that an exit may be missed', () => {
    const unknown = { ...exit, externalId: 'event-3', signalId: null, signalName: null, callerName: null };
    createRefusalAlerts({ send })([exit, { ...exit, externalId: 'event-2', isEntry: true }, unknown]);

    expect(send).toHaveBeenCalledOnce();
    const [first, second, third] = send.mock.calls[0]?.[0].split('\n') ?? [];
    expect(first).toMatch(/event-1 from Caller "Example Alerts", feed "Example Alerts — High Risk" \(signal-a\)\. Error code 22008\./);
    expect(first).toContain('an exit may have been missed');
    expect(second).toContain('event-2');
    expect(second).not.toContain('exit');
    expect(third).toContain('event-3 from no Caller, no feed named');
  });

  it('sends the first at once and collects the ones that follow, so that a long run does not flood', () => {
    const report = createRefusalAlerts({ send });
    for (const externalId of ['first', 'second', 'third']) report([{ ...exit, externalId }]);
    expect(send).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(REFUSAL_ALERT_INTERVAL_MS);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0]).toMatch(/second.*\n.*third/);

    vi.advanceTimersByTime(REFUSAL_ALERT_INTERVAL_MS);
    expect(send).toHaveBeenCalledTimes(2);
    report([exit]);
    expect(send).toHaveBeenCalledTimes(3);
  });
});
