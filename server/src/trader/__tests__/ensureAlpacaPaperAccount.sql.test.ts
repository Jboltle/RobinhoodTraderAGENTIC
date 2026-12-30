/**
 * Opt-in: ensureAlpacaPaperAccount on a database from supabase/migrations, including
 * the credentials_key_version column and the paired-credentials check RelayDesk uses.
 *
 *   ENSURE_ALPACA_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:54877/ensure_alpaca_test \
 *     npx vitest run src/trader/__tests__/ensureAlpacaPaperAccount.sql.test.ts
 */
import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createTraderDb, type TraderDb } from '../db.js';

const DATABASE_URL = process.env.ENSURE_ALPACA_TEST_DATABASE_URL?.trim() ?? '';
const RUN = DATABASE_URL !== '';

const THIS_MACHINE = new Set(['localhost', '127.0.0.1']);
if (RUN && !THIS_MACHINE.has(new URL(DATABASE_URL).hostname)) {
  throw new Error('ENSURE_ALPACA_TEST_DATABASE_URL must point at a throwaway database on this machine');
}

vi.mock('../../shared/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../shared/config.js')>();
  return {
    ...actual,
    config: { ...actual.config, supabaseDbUrl: process.env.ENSURE_ALPACA_TEST_DATABASE_URL?.trim() ?? '' },
  };
});

describe.skipIf(!RUN)('ensureAlpacaPaperAccount when the viewed account is already connected', () => {
  const email = `alpaca-ensure-${randomUUID()}@schema.test`;
  let sql: postgres.Sql;
  let db: TraderDb;
  let userId: string;
  let robinhoodAccountId: string;

  beforeAll(async () => {
    sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
    db = createTraderDb();
    await sql`alter table public.accounts drop constraint if exists accounts_credentials_have_key_version`;
    await sql`alter table public.accounts
      add constraint accounts_credentials_have_key_version
      check ((credentials is null) = (credentials_key_version is null))`;
    await sql`insert into public.allowed_emails (email) values (${email})`;
    userId = (await db.userForSignIn(email))!.id;
    const [rh] = await sql<{ id: string }[]>`
      select id from public.accounts
      where user_id = ${userId} and adapter = 'robinhood'
      limit 1`;
    robinhoodAccountId = rh!.id;
    await sql`
      update public.accounts
      set credentials = 'ciphertext', credentials_key_version = 1, needs_reconnect = false, disconnected_at = null
      where id = ${robinhoodAccountId}`;
  });

  afterAll(async () => {
    await sql`delete from public.users where id = ${userId}`;
    await sql`delete from public.allowed_emails where email = ${email}`;
    await sql.end();
  });

  it('creates a paper row with credentials and version both null, not copied from the template', async () => {
    const paperExternal = randomUUID();
    const account = await db.ensureAlpacaPaperAccount(userId, robinhoodAccountId, {
      externalAccountId: paperExternal,
      accountNumber: 'PA123',
    });
    expect(account.adapter).toBe('alpaca');
    const [row] = await sql<{ credentials: string | null; credentials_key_version: number | null }[]>`
      select credentials, credentials_key_version
      from public.accounts
      where id = ${account.id}`;
    expect(row).toMatchObject({ credentials: null, credentials_key_version: null });

    await sql`delete from public.accounts where id = ${account.id}`;
  });
});