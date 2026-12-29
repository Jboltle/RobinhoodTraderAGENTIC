-- Callouts that state no price, per account. buy_unpriced_callouts off skips
-- them; on buys at the live price, paying at most slippage_pct percent above
-- it. Every existing account starts with them skipped. Mirrors
-- buyUnpricedCallouts / slippagePct in TradeSettingsSchema
-- (server/src/shared/types.ts).
--
-- Additive only: the running trader ignores the new columns, so apply this
-- before deploying the code that reads them. The trader also applies it at
-- boot (server/src/trader/db/startupSchema.ts).
alter table public.accounts
  add column if not exists buy_unpriced_callouts boolean not null default false,
  add column if not exists slippage_pct numeric not null default 5
    check (slippage_pct >= 0 and slippage_pct <= 10);
