-- Runs last. RLS hides rows but does not stop TRUNCATE, and a hosted Supabase
-- project grants every new table to these two roles. Plain Postgres lacks them.
do $$
declare
  api_role text;
begin
  for api_role in select rolname from pg_roles where rolname in ('anon', 'authenticated') loop
    execute format('revoke all on all tables in schema public from %I', api_role);
    execute format('alter default privileges in schema public revoke all on tables from %I', api_role);
  end loop;
end;
$$;
