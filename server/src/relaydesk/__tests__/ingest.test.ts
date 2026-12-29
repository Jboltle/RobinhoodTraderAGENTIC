import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RelayDeskAuthError } from '../auth.js';
import { LOGIN_REMINDER_INTERVAL_MS, runIngest } from '../ingest.js';

const REJECTED = new RelayDeskAuthError('TOKEN_EXPIRED', 'rejected');

let shutdown: AbortController;
let errorLog: string[];
let socketSignal: AbortSignal | undefined;
const socket = {
  run: vi.fn(async (signal: AbortSignal) => {
    socketSignal = signal;
  }),
};

beforeEach(() => {
  vi.useFakeTimers();
  errorLog = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((line) => {
    errorLog.push(String(line));
    return true;
  });
  shutdown = new AbortController();
});

afterEach(() => {
  shutdown.abort();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('runIngest', () => {
  it('closes the socket and stays up, saying why, when the login is refused for good', async () => {
    const onSettled = vi.fn();
    const running = runIngest({ worker: { run: () => Promise.reject(REJECTED) }, triggers: [socket] }, shutdown.signal);
    void running.finally(onSettled);
    await vi.advanceTimersByTimeAsync(LOGIN_REMINDER_INTERVAL_MS - 1);

    expect(socketSignal?.aborted).toBe(true);
    expect(onSettled).not.toHaveBeenCalled();
    expect(errorLog).toHaveLength(1);
    expect(errorLog[0]).toContain('RELAYDESK_FIREBASE_REFRESH_TOKEN');
    expect(errorLog[0]).toContain('TOKEN_EXPIRED');

    await vi.advanceTimersByTimeAsync(1);
    expect(errorLog).toHaveLength(2);

    shutdown.abort();
    await expect(running).resolves.toBeUndefined();
  });

  it('does not hide any other failure', async () => {
    const worker = { run: () => Promise.reject(new Error('bug')) };
    await expect(runIngest({ worker, triggers: [socket] }, shutdown.signal)).rejects.toThrow('bug');
  });

  it('leaves the socket alone while the worker runs, and ends both on shutdown', async () => {
    const worker = {
      run: (signal: AbortSignal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())),
    };
    const running = runIngest({ worker, triggers: [socket] }, shutdown.signal);
    expect(socketSignal?.aborted).toBe(false);

    shutdown.abort();
    await running;
    expect(socketSignal?.aborted).toBe(true);
    expect(errorLog).toEqual([]);
  });
});
