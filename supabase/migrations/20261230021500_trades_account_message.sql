-- One decision per account per message. The trader's save uses this index.
-- Creating it must not stop the process: a database that cannot take the
-- index yet keeps running, and the next boot tries again.
do $trades_message$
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
$trades_message$;
