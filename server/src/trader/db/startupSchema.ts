/**
 * Additive schema changes the trader applies to its own database at boot,
 * before anything reads from it. Each statement is idempotent (IF NOT EXISTS),
 * so a restart re-runs it harmlessly, and it matches a file in
 * supabase/migrations/ so the local stack and a fresh clone get the same
 * columns the usual way.
 *
 * Only additive, backward-compatible changes belong here: a column the
 * running code does not read yet. Anything that rewrites or drops data stays a
 * hand-applied migration. The one exception is password_sign_in, which ends
 * every session and stops the previous version from starting one: that must
 * hold from the first moment this version serves.
 */
import postgres from 'postgres';
import { createLogger } from '../../shared/logger.js';

const log = createLogger('trader:schema');

/** Inside the minute the supervisor (src/index.ts) gives the trader to answer /health. */
const RETRY_FOR_MS = 45_000;
const RETRY_DELAY_MS = 3_000;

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
  {
    name: '20260924120000_message_claims',
    sql: `alter table public.messages
  add column if not exists claimed_at timestamptz,
  add column if not exists claimed_by text`,
  },
  {
    name: '20261229230000_credentials_key_version',
    sql: `alter table public.accounts
  add column if not exists credentials_key_version smallint
    check (credentials_key_version > 0)`,
  },
  {
    name: '20261230021500_trades_account_message',
    sql: `do $trades_message$
begin
  if to_regclass('public.trades') is null then
    return;
  end if;

  alter table public.trades add column if not exists message_id text;

  if to_regclass('public.trades_account_message_uidx') is not null then
    return;
  end if;

  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'trades' and column_name = 'account_id'
  ) then
    return;
  end if;

  begin
    create unique index trades_account_message_uidx on public.trades (account_id, message_id);
  exception
    when others then
      null;
  end;
end
$trades_message$`,
  },
  {
    name: '20261229220000_password_sign_in',
    sql: `do $password$
begin
  if to_regclass('public.user_passwords') is not null then
    return;
  end if;

  set local lock_timeout = '5s';
  lock table public.sessions in access exclusive mode;

  create table public.user_passwords (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null unique references public.users (id) on delete cascade,
    password_hash text not null,
    set_at timestamptz not null default now()
  );
  alter table public.user_passwords enable row level security;

  delete from public.sessions;
  alter table public.sessions
    add column password_id uuid not null references public.user_passwords (id) on delete cascade;
  create index sessions_password_id_idx on public.sessions (password_id);
end
$password$`,
  },
];

/**
 * Applies every statement, trying again for a while when one fails: a database
 * that is restarting or a lock held for a moment would otherwise end the
 * process, and enough quick exits in a row make the platform give up on it,
 * leaving Max Loss off. Throws once the time is up: boot must stop.
 */
export async function applyStartupSchema(client: postgres.Sql): Promise<void> {
  const deadline = Date.now() + RETRY_FOR_MS;
  for (;;) {
    try {
      return await applyStatements(client);
    } catch (err) {
      if (Date.now() >= deadline) throw err;
      log.warn('schema change failed, trying again', { error: (err as Error).message });
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }
}

async function applyStatements(client: postgres.Sql): Promise<void> {
  for (const statement of STATEMENTS) {
    await client.unsafe(statement.sql);
    log.info('schema change applied', { name: statement.name });
  }
}
