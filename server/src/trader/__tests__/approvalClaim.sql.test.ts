/**
 * Opt-in: the claim an approval takes, in the real SQL and from two trader
 * databases at once. Needs a throwaway local database with the schema, set up
 * as accountOwnership.sql.test.ts describes, and takes the same variable:
 *
 *   ACCOUNT_OWNERSHIP_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:54877/ownership_test \
 *     npx vitest run src/trader/__tests__/approvalClaim.sql.test.ts
 */
import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Decision, SubmittedOrder } from '../../shared/types.js';
import { createTraderDb, type ApprovalOutcome, type TraderDb } from '../db.js';

const DATABASE_URL = process.env.ACCOUNT_OWNERSHIP_TEST_DATABASE_URL?.trim() ?? '';
const RUN = DATABASE_URL !== '';

const THIS_MACHINE = new Set(['localhost', '127.0.0.1']);
if (RUN && !THIS_MACHINE.has(new URL(DATABASE_URL).hostname)) {
  throw new Error('ACCOUNT_OWNERSHIP_TEST_DATABASE_URL must point at a throwaway database on this machine');
}

vi.mock('../../shared/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/config.js')>();
  return {
    ...actual,
    config: { ...actual.config, supabaseDbUrl: process.env.ACCOUNT_OWNERSHIP_TEST_DATABASE_URL?.trim() ?? '' },
  };
});

const APPROVED_AT = '2030-03-11T15:00:00.000Z';
const ORDER: SubmittedOrder = {
  symbol: 'XYZ',
  side: 'buy',
  assetType: 'equity',
  quantity: 2,
  orderType: 'limit',
  limitPrice: 20,
  option: null,
  orderId: null,
  status: null,
};
const REJECTED: ApprovalOutcome = {
  kind: 'rejected',
  code: null,
  reason: 'Rejected',
  order: ORDER,
  approvedAt: APPROVED_AT,
};

describe.skipIf(!RUN)('claiming a pending trade, in the real SQL', () => {
  const email = `claim-${randomUUID()}@approval.test`;
  let sql: postgres.Sql;
  let processes: [TraderDb, TraderDb];
  let userId: string;
  let accountId: string;
  let messageId: string;

  beforeAll(async () => {
    sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    processes = [createTraderDb(), createTraderDb()];
    await sql`insert into public.allowed_emails (email) values (${email})`;
    userId = (await processes[0].userForSignIn(email))!.id;
    accountId = (await processes[0].getSelectedAccount(userId))!.id;
  });

  afterAll(async () => {
    await sql`delete from public.users where id = ${userId}`;
    await sql`delete from public.allowed_emails where email = ${email}`;
    await sql.end();
  });

  beforeEach(async () => {
    messageId = `message-${randomUUID()}`;
    await processes[0].recordDecision(accountId, {
      at: APPROVED_AT,
      messageId,
      kind: 'pending_approval',
      code: null,
      reason: 'held',
      ticker: 'XYZ',
      action: 'buy',
      order: ORDER,
    });
  });

  const stored = async (): Promise<Decision> =>
    (await processes[1].decisionsByMessageId(accountId, [messageId])).get(messageId)!;
  const claim = (db: TraderDb) => 
    db.claimPendingApproval(accountId, messageId, { ...ORDER, approvalId: randomUUID() }, APPROVED_AT);

  it('gives the trade to one of many approves, and leaves its order state unknown', async () => {
    const claims = await Promise.all(Array.from({ length: 10 }, (_, i) => claim(processes[i % 2]!)));

    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await stored()).toMatchObject({ kind: 'sending', code: null, order: ORDER });
    expect(await processes[1].resolvePendingApproval(accountId, messageId, REJECTED)).toBe(false);
  });

  it('records the answer for the claimed trade', async () => {
    await claim(processes[0]);
    const order = { ...ORDER, orderId: 'order-1', status: 'queued' };
    await processes[0].settleSending(accountId, messageId, {
      kind: 'submitted',
      code: null,
      reason: 'sent',
      order: { orderId: 'order-1', status: 'queued' },
    });

    expect(await stored()).toMatchObject({ kind: 'submitted', code: null, reason: 'sent', order });
  });

  it('cannot take a trade that was rejected first', async () => {
    expect(await processes[1].resolvePendingApproval(accountId, messageId, REJECTED)).toBe(true);

    expect(await claim(processes[0])).toBeNull();
    expect((await stored()).kind).toBe('rejected');
  });
});
