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

/** supabase/migrations/20261203191500_trading_expansion.sql, 20261204190000_daily_loss_limit.sql, 20261229210000_unpriced_callouts.sql */
const STATEMENTS: readonly { readonly name: string; readonly sql: string }[] = [
  {
    name: '20261203191500_trading_expansion',
    sql: `do $expand$
begin
  set local lock_timeout = '5s';
  lock table public.accounts in access exclusive mode;

  alter table public.accounts
    add column if not exists expansion text not null default 'options';

  alter table public.accounts drop constraint if exists accounts_expansion_check;
  alter table public.accounts
    add constraint accounts_expansion_check
    check (expansion in ('options', 'futures'));

  alter table public.accounts drop constraint if exists accounts_adapter_check;
  alter table public.accounts
    add constraint accounts_adapter_check
    check (adapter in ('robinhood', 'snaptrade', 'alpaca'));
end
$expand$`,
  },
  {
    name: '20261204190000_daily_loss_limit',
    sql: `alter table public.accounts
  add column if not exists max_daily_loss_pct numeric
    check (max_daily_loss_pct is null or (max_daily_loss_pct >= 0 and max_daily_loss_pct <= 100)),
  add column if not exists max_daily_loss_usd numeric
    check (max_daily_loss_usd is null or max_daily_loss_usd >= 0)`,
  },
  {
    name: '20261229210000_unpriced_callouts',
    sql: `alter table public.accounts
  add column if not exists buy_unpriced_callouts boolean not null default false,
  add column if not exists slippage_pct numeric not null default 5
    check (slippage_pct >= 0 and slippage_pct <= 10)`,
  },
];

/** Runs every statement on its own short connection, then closes it. Throws on failure: boot must stop. */
export async function applyStartupSchema(client: postgres.Sql): Promise<void> {
  for (const statement of STATEMENTS) {
    await client.unsafe(statement.sql);
    log.info('schema change applied', { name: statement.name });
  }
}
