-- Trading expansion slot: options (default) vs futures on each account row.
-- Safe to apply while the trader runs: adds columns and relaxes adapter check.

do $expand$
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
$expand$;