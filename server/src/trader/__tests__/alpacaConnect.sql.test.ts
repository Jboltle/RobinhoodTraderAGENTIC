/**
 * Opt-in: POST /api/alpaca/connect while the viewed account already holds saved
 * credentials (connected Robinhood). Needs migrations through credentials_key_version
 * and the paired-credentials check used on callout-trader.
 *
 *   ALPACA_CONNECT_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:54877/alpaca_connect_test \
 *     npx vitest run src/trader/__tests__/alpacaConnect.sql.test.ts
 *
 * Fails on 441ab32 (ensureAlpaca copies key version without credentials). Passes with #55.
 */
import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import postgres from 'postgres';
import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from 'vitest';

import { VIEWED_ACCOUNT_HEADER } from '../auth.js';
import { hashPassword } from '../credentials.js';
import { createTraderDb, ensureTraderSchema, type TraderDb } from '../db.js';
import { TraderEvents } from '../events.js';
import type { RobinhoodMcpClient } from '../robinhood/mcpClient.js';
import { buildServer } from '../server.js';
import { makeFakeBroker, makeFakeRegistry } from './harness.js';

const DATABASE_URL = process.env.ALPACA_CONNECT_TEST_DATABASE_URL?.trim() ?? '';
const RUN = DATABASE_URL !== '';

const THIS_MACHINE = new Set(['localhost', '127.0.0.1']);
if (RUN && !THIS_MACHINE.has(new URL(DATABASE_URL).hostname)) {
  throw new Error('ALPACA_CONNECT_TEST_DATABASE_URL must point at a throwaway database on this machine');
}

vi.mock('../../shared/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/config.js')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      supabaseDbUrl: process.env.ALPACA_CONNECT_TEST_DATABASE_URL?.trim() ?? '',
      rhTokensVaultKey: '01234567890123456789012345678901',
    },
  };
});

const ALPACA_REMOTE = {
  id: `alpaca-${randomUUID()}`,
  account_number: 'PA123456',
  buying_power: '1000',
  portfolio_value: '1000',
  cash: '1000',
};

describe.skipIf(!RUN)('POST /api/alpaca/connect with a connected Robinhood viewed account', () => {
  const email = `alpaca-connect-${randomUUID()}@schema.test`;
  const token = randomUUID();
  let sql: postgres.Sql;
  let db: TraderDb;
  let app: FastifyInstance;
  let userId: string;
  let robinhoodAccountId: string;

  beforeAll(async () => {
    sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    db = createTraderDb();
    const broker = makeFakeBroker();
    const brokers = makeFakeRegistry(
      () => ({ session: { ensureReady: async () => undefined } as unknown as RobinhoodMcpClient, broker }),
      'immediate',
      ['alpaca', 'robinhood']
    );
    app = buildServer({ db, events: new TraderEvents(), brokers, executionMode: 'approval', alpaca: null });

    await sql`alter table public.accounts drop constraint if exists accounts_credentials_have_key_version`;
    await sql`alter table public.accounts
      add constraint accounts_credentials_have_key_version
      check ((credentials is null) = (credentials_key_version is null))`;

    await sql`insert into public.allowed_emails (email) values (${email})`;
    userId = (await db.userForSignIn(email))!.id;
    const password = await hashPassword('correct horse battery');
    await db.setPassword(userId, password);
    const checked = (await db.findPassword(email))!;
    await db.createSession(checked, token, new Date(Date.now() + 60_000));

    const [rh] = await sql<{ id: string }[]>`
      select id from public.accounts
      where user_id = ${userId} and adapter = 'robinhood'
      limit 1`;
    robinhoodAccountId = rh!.id;
    await sql`
      update public.accounts
      set credentials = 'ciphertext', credentials_key_version = 1,
          needs_reconnect = false, disconnected_at = null
      where id = ${robinhoodAccountId}`;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(async () => {
    await ensureTraderSchema();
    await sql`delete from public.users where id = ${userId}`;
    await sql`delete from public.allowed_emails where email = ${email}`;
    await app.close();
    await sql.end();
  });

  it('saves Alpaca paper keys without violating the credentials pair rule', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(ALPACA_REMOTE, { status: 200 }))
    );

    const response = await app.inject({
      method: 'POST',
      url: '/api/alpaca/connect',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        [VIEWED_ACCOUNT_HEADER]: robinhoodAccountId,
      },
      payload: { apiKey: 'PKTEST', apiSecret: 'secret-test' },
    });

    expect(response.statusCode).toBe(200);
    const [paper] = await sql<{ credentials: string | null; credentials_key_version: number | null }[]>`
      select credentials, credentials_key_version
      from public.accounts
      where user_id = ${userId} and adapter = 'alpaca'`;
    expect(paper).toBeDefined();
    expect(paper!.credentials).not.toBeNull();
    expect(paper!.credentials_key_version).toBe(1);
    const stored = await db.getAlpacaCredentials(
      (await sql<{ id: string }[]>`select id from public.accounts where user_id = ${userId} and adapter = 'alpaca'`)[0]!.id
    );
    expect(stored).toEqual({ apiKey: 'PKTEST', apiSecret: 'secret-test', paper: true });
  });
});
