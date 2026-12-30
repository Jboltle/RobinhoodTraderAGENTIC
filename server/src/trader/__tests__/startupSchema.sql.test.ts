/**
 * Opt-in: the trader deployed before the unpriced callouts migration was
 * applied, against a real Postgres. Needs a throwaway local database with the
 * schema, set up as accountOwnership.sql.test.ts describes. Give it one of its
 * own: it drops the two columns while it runs.
 *
 *   STARTUP_SCHEMA_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:54877/startup_schema_test \
 *     npx vitest run src/trader/__tests__/startupSchema.sql.test.ts
 */
import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createTraderDb, ensureTraderSchema, type TraderDb } from '../db.js';
import { TraderEvents } from '../events.js';
import { sweepMaxLoss } from '../maxLoss.js';
import type { RobinhoodMcpClient } from '../robinhood/mcpClient.js';
import { equityPosition, makeFakeBroker, makeFakeRegistry } from './harness.js';

const DATABASE_URL = process.env.STARTUP_SCHEMA_TEST_DATABASE_URL?.trim() ?? '';
const RUN = DATABASE_URL !== '';

const THIS_MACHINE = new Set(['localhost', '127.0.0.1']);
if (RUN && !THIS_MACHINE.has(new URL(DATABASE_URL).hostname)) {
  throw new Error('STARTUP_SCHEMA_TEST_DATABASE_URL must point at a throwaway database on this machine');
}

vi.mock('../../shared/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/config.js')>();
  return {
    ...actual,
    config: { ...actual.config, supabaseDbUrl: process.env.STARTUP_SCHEMA_TEST_DATABASE_URL?.trim() ?? '', rhTokensVaultKey: '01234567890123456789012345678901' },
  };
});

const ALPACA_ACCOUNT = randomUUID();
const KEYS = { apiKey: 'PKTEST', apiSecret: 'secret-test', paper: true };
const REGULAR_HOURS = new Date('2026-09-08T14:30:00.000Z');

describe.skipIf(!RUN)('the trader starting before the unpriced callouts migration', () => {
  const email = `startup-${randomUUID()}@schema.test`;
  let sql: postgres.Sql;
  let db: TraderDb;
  let userId: string;
  let accountId: string;

  beforeAll(async () => {
    sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    db = createTraderDb();
    await sql`insert into public.allowed_emails (email) values (${email})`;
    userId = (await db.userForSignIn(email))!.id;
    const [paper] = await sql<{ id: string }[]>`
      insert into public.accounts
        (user_id, adapter, institution, external_account_id, label, is_paper, adapter_data, max_loss_pct, cooldown_seconds)
      values
        (${userId}, 'alpaca', 'alpaca-paper', ${ALPACA_ACCOUNT}, 'Alpaca Paper', true, ${sql.json({})}, 50, 77)
      returning id`;
    accountId = paper!.id;
    await sql`alter table public.accounts drop column buy_unpriced_callouts, drop column slippage_pct`;
  });

  afterAll(async () => {
    await ensureTraderSchema();
    await sql`delete from public.users where id = ${userId}`;
    await sql`delete from public.allowed_emails where email = ${email}`;
    await sql.end();
  });

  const sweepLosingPosition = async () => {
    const broker = makeFakeBroker({ positions: [equityPosition('XYZ', 10, 100)], equityMark: 40 });
    const brokers = makeFakeRegistry(
      () => ({ session: { ensureReady: async () => undefined } as unknown as RobinhoodMcpClient, broker }),
      'immediate',
      ['alpaca']
    );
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
    return broker;
  };

  it('cannot read any account, so Max Loss does not run, until the boot step has', async () => {
    await expect(db.getSettings(accountId)).rejects.toThrow();
    await expect(sweepLosingPosition()).rejects.toThrow();
  });

  it('loads existing settings with the new defaults and runs Max Loss after the boot step, however often it runs', async () => {
    await ensureTraderSchema();
    await ensureTraderSchema();

    expect(await db.getSettings(accountId)).toMatchObject({
      maxLossPct: 50,
      cooldownSeconds: 77,
      buyUnpricedCallouts: false,
      slippagePct: 5,
    });
    await db.adoptAlpacaKeys(ALPACA_ACCOUNT, KEYS);
    const broker = await sweepLosingPosition();
    expect(broker.placeOrder).toHaveBeenCalledOnce();
    expect(broker.placeOrder.mock.calls[0]![0]).toMatchObject({ side: 'sell', quantity: 10 });
  });
});
