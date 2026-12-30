/**
 * A dropped database connection may fail the work that was using it, and
 * nothing else: the process stays up and the pool stays usable. Runs the real
 * driver (patches/postgres+3.4.9.patch) against a stand-in server.
 */
import net, { type AddressInfo } from 'node:net';

import postgres from 'postgres';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const QUERY = 'Q';
const PARSE = 'P';
const READY_FOR_QUERY = message('Z', Buffer.from('I'));
const HANDSHAKE = Buffer.concat([message('R', Buffer.alloc(4)), READY_FOR_QUERY]);
const TERMINATED = message('E', Buffer.from('SFATAL\0C57P01\0Mterminating connection\0\0'));
const TYPE_LOOKUP = 'pg_catalog.pg_type';
const SETTLE_MS = 50;
/** Typed as one event so their listeners can be saved and put back alike. */
const ESCAPE_EVENTS = ['uncaughtException', 'unhandledRejection'] as 'uncaughtException'[];

type Drop = (socket: net.Socket) => void;
const close: Drop = (socket) => socket.destroy();
const reset: Drop = (socket) => socket.resetAndDestroy();
const closeWithError: Drop = (socket) => socket.end(TERMINATED);

function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type);
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

const completed = Buffer.concat([message('C', Buffer.from('SELECT 0\0')), READY_FOR_QUERY]);
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

describe('a connection dropped by the server', () => {
  let server: net.Server;
  let sql: postgres.Sql;
  let dropOn: { text: string; drop: Drop } | null;
  let escaped: unknown[];
  let vitestListeners: NodeJS.UncaughtExceptionListener[][];
  const recordEscape = (err: unknown): void => void escaped.push(err);

  beforeEach(async () => {
    dropOn = null;
    escaped = [];
    vitestListeners = ESCAPE_EVENTS.map((event) => process.listeners(event));
    for (const event of ESCAPE_EVENTS) {
      process.removeAllListeners(event);
      process.on(event, recordEscape);
    }
    server = net.createServer((socket) => {
      let started = false;
      socket.on('error', () => {});
      socket.on('data', (data) => {
        if (!started) {
          started = true;
          socket.write(HANDSHAKE);
          return;
        }
        if (dropOn && data.includes(dropOn.text)) {
          const { drop } = dropOn;
          dropOn = null;
          drop(socket);
          return;
        }
        if ([QUERY, PARSE].includes(String.fromCharCode(data[0]!))) socket.write(completed);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    sql = postgres({ host: '127.0.0.1', port, user: 'u', database: 'd', max: 1, prepare: false, backoff: () => 0 });
  });

  afterEach(async () => {
    await sql.end({ timeout: 0 });
    await new Promise((resolve) => server.close(resolve));
    for (const [index, event] of ESCAPE_EVENTS.entries()) {
      process.removeAllListeners(event);
      for (const listener of vitestListeners[index]!) process.on(event, listener);
    }
  });

  it.each([
    ['closed', close],
    ['reset', reset],
  ])('inside a transaction (%s): the transaction fails, later queries work', async (_name, drop) => {
    await sql.unsafe('select 1');
    dropOn = { text: 'select 2', drop };

    await expect(sql.begin((tx) => tx.unsafe('select 2'))).rejects.toThrow();
    await settle();

    expect(escaped).toEqual([]);
    for (let i = 0; i < 3; i += 1) await sql.unsafe('select 3');
  });

  it('closed with an error during a query: the query fails, the next one works', async () => {
    await sql.unsafe('select 1');
    dropOn = { text: 'select 2', drop: closeWithError };

    await expect(sql.unsafe('select 2')).rejects.toThrow();
    await settle();

    expect(escaped).toEqual([]);
    await sql.unsafe('select 3');
  });

  it('reset during a new connection\'s type lookup: the waiting query fails, later ones work', async () => {
    dropOn = { text: TYPE_LOOKUP, drop: reset };

    await expect(sql.unsafe('select 1')).rejects.toThrow();
    await settle();

    expect(escaped).toEqual([]);
    await sql.unsafe('select 2');
  });
});
