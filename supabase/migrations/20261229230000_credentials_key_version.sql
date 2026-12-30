-- Which key encrypted accounts.credentials. The trader reads this column with
-- every account, and also adds it at boot (server/src/trader/db/startupSchema.ts).
alter table public.accounts
  add column if not exists credentials_key_version smallint
    check (credentials_key_version > 0);