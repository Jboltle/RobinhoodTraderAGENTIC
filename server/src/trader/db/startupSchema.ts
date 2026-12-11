/**
 * Additive schema changes the trader applies to its own database at boot,
 * before anything reads from it. Each statement is idempotent (IF NOT EXISTS),
 * so a restart re-runs it harmlessly, and it matches a file in
 * supabase/migrations/ so the local stack and a fresh clone get the same
 * columns the usual way.
 *
 * Only additive, backward-compatible changes belong here: a column the
 * running code does not read yet. Anything that rewrites or drops data stays a
 * hand-applied migration.
 */
import postgres from 'postgres';
import { createLogger } from '../../shared/logger.js';

const log = createLogger('trader:schema');

/** supabase/migrations/20261204190000_daily_loss_limit.sql */
const STATEMENTS: readonly { readonly name: string; readonly sql: string }[] = [
  {
    name: '20261204190000_daily_loss_limit',
    sql: `alter table public.accounts
  add column if not exists max_daily_loss_pct numeric
    check (max_daily_loss_pct is null or (max_daily_loss_pct >= 0 and max_daily_loss_pct <= 100)),
  add column if not exists max_daily_loss_usd numeric
    check (max_daily_loss_usd is null or max_daily_loss_usd >= 0)`,
  },
];

/** Runs every statement on its own short connection, then closes it. Throws on failure: boot must stop. */
export async function applyStartupSchema(client: postgres.Sql): Promise<void> {
  for (const statement of STATEMENTS) {
    await client.unsafe(statement.sql);
    log.info('schema change applied', { name: statement.name });
  }
}
