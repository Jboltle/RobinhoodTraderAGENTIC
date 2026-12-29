import { beforeEach, describe, expect, it } from 'vitest';

import { FetchRequests } from '../fetchRequests.js';

let requests: FetchRequests;

beforeEach(() => {
  requests = new FetchRequests();
});

describe('FetchRequests', () => {
  it('wakes whoever waits and gathers every reason into one fetch', () => {
    const wanted = requests.wanted('any');
    requests.request('signal');
    requests.request('signal');
    requests.request('regular_check');

    expect(wanted.aborted).toBe(true);
    expect(requests.take()).toEqual(['signal', 'regular_check']);
    expect(requests.wanted('any').aborted).toBe(false);
  });

  it('keeps a request made after the last was taken', () => {
    requests.request('signal');
    requests.take();
    requests.request('socket_connected');

    expect(requests.take()).toEqual(['socket_connected']);
  });

  it.each([
    ['signal', true],
    ['socket_connected', true],
    ['regular_check', false],
  ] as const)('counts a %s as urgent: %s', (reason, isUrgent) => {
    requests.request(reason);
    expect(requests.wanted('urgent').aborted).toBe(isUrgent);
  });
});
