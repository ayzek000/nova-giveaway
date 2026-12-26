-- После восстановления из копии: права anon/authenticated в копию не входят,
-- а Supabase выдаёт их новым таблицам и функциям сам. RLS из копии восстанавливается.
do $$ declare r text; begin
  foreach r in array array['anon','authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on all tables in schema public from %I', r);
      execute format('revoke all on all functions in schema public from %I', r);
    end if;
  end loop;
  revoke all on all functions in schema public from public;
end $$;
