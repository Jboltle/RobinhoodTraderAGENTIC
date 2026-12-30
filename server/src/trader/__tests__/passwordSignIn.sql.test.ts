/**
 * The password sign-in schema change. The database tests are opt-in and run
 * against a real Postgres: a throwaway local database with the schema, set up
 * as accountOwnership.sql.test.ts describes. Give them one of their own: they
 * undo the change first, to start from the database as it was before.
 *
 *   PASSWORD_SIGN_IN_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:54877/password_test \
 *     npx vitest run src/trader/__tests__/passwordSignIn.sql.test.ts
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import type { FastifyInstance } from 'fastify';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { hashPassword, hashSessionToken } from '../credentials.js';
import { createTraderDb, ensureTraderSchema, type TraderDb } from '../db.js';
import { applyStartupSchema } from '../db/startupSchema.js';
import { TraderEvents } from '../events.js';
import { sweepMaxLoss } from '../maxLoss.js';
import type { RobinhoodMcpClient } from '../robinhood/mcpClient.js';
import { buildServer } from '../server.js';
import { equityPosition, makeFakeBroker, makeFakeRegistry } from './harness.js';

const DATABASE_URL = process.env.PASSWORD_SIGN_IN_TEST_DATABASE_URL?.trim() ?? '';
const RUN = DATABASE_URL !== '';

const THIS_MACHINE = new Set(['localhost', '127.0.0.1']);
if (RUN && !THIS_MACHINE.has(new URL(DATABASE_URL).hostname)) {
  throw new Error('PASSWORD_SIGN_IN_TEST_DATABASE_URL must point at a throwaway database on this machine');
}

vi.mock('../../shared/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/config.js')>();
  return {
    ...actual,
    config: { ...actual.config, supabaseDbUrl: process.env.PASSWORD_SIGN_IN_TEST_DATABASE_URL?.trim() ?? '', rhTokensVaultKey: '01234567890123456789012345678901' },
  };
});

const MIGRATION = '20261229220000_password_sign_in';
const HOUR_MS = 60 * 60 * 1000;
const PASSWORD = 'correct horse battery';
const ALPACA_ACCOUNT = randomUUID();
const KEYS = { apiKey: 'PKTEST', apiSecret: 'secret-test', paper: true };
const REGULAR_HOURS = new Date('2026-09-08T14:30:00.000Z');

const statementOnly = (sql: string): string =>
  sql.replace(/--.*$/gm, '').replace(/;\s*$/, '').replace(/\s+/g, ' ').trim();

it('boot makes the same change as the migration file, so either may run first', async () => {
  const unsafe = vi.fn().mockResolvedValue([]);
  await applyStartupSchema({ unsafe } as unknown as postgres.Sql);

  const file = readFileSync(new URL(`../../../../supabase/migrations/${MIGRATION}.sql`, import.meta.url), 'utf8');
  expect(unsafe.mock.calls.map(([sql]) => statementOnly(sql as string))).toContain(statementOnly(file));
});

describe('a database that is not answering when the trader boots', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('is waited for, so a restart comes back with Max Loss on', async () => {
    const unsafe = vi.fn().mockRejectedValueOnce(new Error('the database system is starting up')).mockResolvedValue([]);
    const booted = applyStartupSchema({ unsafe } as unknown as postgres.Sql);
    await vi.runAllTimersAsync();
    await expect(booted).resolves.toBeUndefined();
  });

  it('is waited for as long as it takes, since every exit costs one of the restarts the platform allows', async () => {
    const unsafe = vi.fn().mockRejectedValue(new Error('no permission'));
    const settled = vi.fn();
    void applyStartupSchema({ unsafe } as unknown as postgres.Sql).then(settled, settled);

    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(settled).not.toHaveBeenCalled();

    unsafe.mockResolvedValue([]);
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(settled).toHaveBeenCalledWith(undefined);
  });
});

describe.skipIf(!RUN)('a database from before password sign-in', () => {
  const email = `password-${randomUUID()}@schema.test`;
  const oldToken = randomUUID();
  const broker = makeFakeBroker({ positions: [equityPosition('XYZ', 10, 100)], equityMark: 40 });
  const brokers = makeFakeRegistry(
    () => ({ session: { ensureReady: async () => undefined } as unknown as RobinhoodMcpClient, broker }),
    'immediate',
    ['alpaca', 'robinhood']
  );
  let sql: postgres.Sql;
  let db: TraderDb;
  let app: FastifyInstance;
  let userId: string;

  /** The insert the code before this change signs a browser in with. */
  const insertSessionTheOldWay = (token: string) => sql`
    insert into public.sessions (token_hash, user_id, expires_at)
    values (${hashSessionToken(token)}, ${userId}, now() + interval '30 days')`;

  const sessionCount = async (): Promise<number> =>
    (await sql`select 1 from public.sessions where user_id = ${userId}`).length;

  const statusWith = async (token: string): Promise<number> =>
    (await app.inject({ method: 'GET', url: '/api/accounts', headers: { authorization: `Bearer ${token}` } })).statusCode;

  const signIn = (password: string) =>
    app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } });

  beforeAll(async () => {
    sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    db = createTraderDb();
    app = buildServer({ db, events: new TraderEvents(), brokers, executionMode: 'immediate', alpaca: null });
    await sql`alter table public.sessions drop column if exists password_id`;
    await sql`drop table if exists public.user_passwords`;
    await sql`insert into public.allowed_emails (email) values (${email})`;
    userId = (await db.userForSignIn(email))!.id;
    await sql`
      insert into public.accounts
        (user_id, adapter, institution, external_account_id, label, is_paper, adapter_data, max_loss_pct)
      values
        (${userId}, 'alpaca', 'alpaca-paper', ${ALPACA_ACCOUNT}, 'Alpaca Paper', true, ${sql.json({})}, 50)`;
    await insertSessionTheOldWay(oldToken);
  });

  afterAll(async () => {
    await ensureTraderSchema();
    await sql`delete from public.users where id = ${userId}`;
    await sql`delete from public.allowed_emails where email = ${email}`;
    await app.close();
    await sql.end();
  });

  it('loses every session it held, and only then', async () => {
    expect(await statusWith(oldToken)).toBe(200);
    await ensureTraderSchema();
    expect(await statusWith(oldToken)).toBe(401);
    expect(await sessionCount()).toBe(0);
  });

  it('refuses a session made without a password, so the previous version cannot sign anyone in', async () => {
    await expect(insertSessionTheOldWay(randomUUID())).rejects.toThrow(/password_id/);
  });

  it('signs nobody in until a password is set, and Max Loss still sells with nobody signed in', async () => {
    expect((await signIn(PASSWORD)).statusCode).toBe(401);
    expect(await sessionCount()).toBe(0);

    await db.adoptAlpacaKeys(ALPACA_ACCOUNT, KEYS);
    await sweepMaxLoss(
      {
        db,
        brokers,
        events: new TraderEvents(),
        enqueue: (_accountId, scan) => scan(),
        now: () => REGULAR_HOURS,
      },
      new Map()
    );
    expect(broker.placeOrder).toHaveBeenCalledOnce();
    expect(broker.placeOrder.mock.calls[0]![0]).toMatchObject({ side: 'sell', quantity: 10 });
  });

  it('a set password signs in, a restart keeps the session, a reset ends it', async () => {
    await db.setPassword(userId, await hashPassword(PASSWORD));
    const { token } = (await signIn(PASSWORD)).json() as { token: string };
    expect(await statusWith(token)).toBe(200);

    await ensureTraderSchema();
    expect(await statusWith(token)).toBe(200);

    const checked = (await db.findPassword(email))!;
    await db.setPassword(userId, await hashPassword('a different password'));
    expect(await statusWith(token)).toBe(401);
    expect(await sessionCount()).toBe(0);
    expect((await signIn(PASSWORD)).statusCode).toBe(401);
    // A sign-in that had already checked the old password comes too late.
    await expect(db.createSession(checked, randomUUID(), new Date(Date.now() + 60_000))).rejects.toThrow();
    expect(await sessionCount()).toBe(0);
  });
});
