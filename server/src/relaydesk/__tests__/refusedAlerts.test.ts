import { describe, expect, it, vi } from 'vitest';

import { reportRefusedEvents, type RefusedEvent } from '../refusedAlerts.js';

const exit: RefusedEvent = {
  externalId: 'event-1',
  signalId: 'signal-a',
  signalName: 'Example Alerts — High Risk',
  callerName: 'Example Alerts',
  isEntry: false,
  code: '22008',
};

describe('reportRefusedEvents', () => {
  it('sends one alert that names each event, and warns only about exits that an exit may be missed', () => {
    const send = vi.fn<(summary: string) => Promise<void>>(async () => undefined);
    const unknown = { ...exit, externalId: 'event-3', signalId: null, signalName: null, callerName: null };
    reportRefusedEvents([exit, { ...exit, externalId: 'event-2', isEntry: true }, unknown], { send });

    expect(send).toHaveBeenCalledOnce();
    const [first, second, third] = send.mock.calls[0]?.[0].split('\n') ?? [];
    expect(first).toMatch(/event-1 from Caller "Example Alerts", feed "Example Alerts — High Risk" \(signal-a\)\. Error code 22008\./);
    expect(first).toContain('an exit may have been missed');
    expect(second).toContain('event-2');
    expect(second).not.toContain('exit');
    expect(third).toContain('event-3 from no Caller, no feed named');
  });
});
