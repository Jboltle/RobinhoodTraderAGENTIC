-- Daily loss limit, per account. Once today's realized loss reaches either
-- threshold the account opens no new positions until tomorrow; exits keep
-- running. The percent is of the day's starting buying power. NULL = that side
-- is off. Mirrors maxDailyLossPct / maxDailyLossUsd in TradeSettingsSchema
-- (server/src/shared/types.ts).
--
-- Additive only: the running trader ignores the new columns, so apply this
-- before deploying the code that reads them.
alter table public.accounts
  add column if not exists max_daily_loss_pct numeric
    check (max_daily_loss_pct is null or (max_daily_loss_pct >= 0 and max_daily_loss_pct <= 100)),
  add column if not exists max_daily_loss_usd numeric
    check (max_daily_loss_usd is null or max_daily_loss_usd >= 0);
