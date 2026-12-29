import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { FeedChange } from '../callerDirectory.js';
import { reportFeedChanges } from '../feedAlerts.js';

const send = vi.fn<(summary: string) => Promise<void>>(async () => undefined);
const renamed = { kind: 'renamed', signalId: 'a', oldName: 'Example Alerts', newName: 'Example Alerts (Testing)' } as const;

const alertFor = (...changes: FeedChange[]): string => {
  reportFeedChanges(changes, { send });
  return send.mock.calls.at(-1)?.[0] ?? '';
};

describe('reportFeedChanges', () => {
  beforeEach(() => {
    send.mockClear();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    return () => vi.restoreAllMocks();
  });

  it('says that a test name blocks buys and not exits', () => {
    const alert = alertFor({ ...renamed, effect: 'buys_blocked' });

    expect(alert).toContain('"Example Alerts" is now "Example Alerts (Testing)" (a)');
    expect(alert).toMatch(/nothing is bought .* Exits from its Caller still count/);
  });

  it('says which Caller a new feed got, and when that is doubtful', () => {
    const added = { kind: 'added', signalId: 'b', signalName: 'Example Alerts (High Risk)', isLabelInCallerName: true } as const;

    expect(alertFor({ ...added, callerName: 'Example Alerts (High Risk)' })).toMatch(/belongs to the Caller .* may belong to another/);
    expect(alertFor({ ...added, callerName: null, isLabelInCallerName: false })).toContain('has no Caller');
  });

  it('says that a message from an unknown feed may be an exit', () => {
    expect(alertFor({ kind: 'message_from_unknown', signalId: 'c' })).toMatch(/UNKNOWN FEED.*may be an exit.*c/);
  });

  it('sends one alert for everything found in one read', () => {
    alertFor({ ...renamed, effect: 'kept_caller' }, { kind: 'message_from_unknown', signalId: 'c' });

    expect(send).toHaveBeenCalledOnce();
  });
});
