/** Real requests to a local server that redirects: the token must go to RelayDesk's one address and nowhere else. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ActivityClient } from '../activityClient.js';
import { SignalSocket } from '../signalSocket.js';

const REDIRECT_TARGETS = ['/elsewhere', 'http://localhost:PORT/elsewhere'];
const auth = { getIdToken: async () => 'token', refresh: async (_refusedToken: string) => 'token' };

let server: Server;
let localHost: string;
let redirectTarget: string;
let receivedPaths: string[];

beforeEach(async () => {
  vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  receivedPaths = [];
  server = createServer((request, response) => {
    receivedPaths.push(request.url!);
    response.writeHead(307, { location: redirectTarget }).end();
  });
  server.on('upgrade', (request, socket) => {
    receivedPaths.push(request.url!);
    socket.end(`HTTP/1.1 307 Temporary Redirect\r\nLocation: ${redirectTarget}\r\nContent-Length: 0\r\n\r\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  localHost = `127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
  vi.restoreAllMocks();
});

describe.each(REDIRECT_TARGETS)('a redirect to %s', (target) => {
  beforeEach(() => {
    redirectTarget = target.replace('PORT', String((server.address() as AddressInfo).port));
  });

  it('is refused by the activity client', async () => {
    const fetchImpl = (url: unknown, init?: RequestInit): Promise<Response> =>
      fetch(String(url).replace('https://app.relaydesk.io', `http://${localHost}`), init);
    const client = new ActivityClient({ auth, fetchImpl });

    await expect(client.fetchPage(null, new AbortController().signal)).rejects.toThrow();
    expect(receivedPaths).toEqual(['/api/activity']);
  });

  it('is refused by the socket', async () => {
    const shutdown = new AbortController();
    const createSocket = (url: string): WebSocket => {
      const socket = new WebSocket(url.replace('wss://app.relaydesk.io', `ws://${localHost}`));
      socket.addEventListener('close', () => shutdown.abort());
      return socket;
    };
    const ignore = (): void => undefined;
    await new SignalSocket({ auth, requests: { request: ignore }, signals: { announce: async () => undefined }, createSocket }).run(shutdown.signal);

    expect(receivedPaths).toEqual(['/ws']);
  });
});
