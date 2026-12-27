-- Чёрный список: человек исключается из текущих и всех будущих розыгрышей.
-- Только добавления: прежняя версия приложения продолжает работать с этой схемой.
alter table users add column banned_at timestamptz, add column ban_reason text;
create index users_banned_idx on users (banned_at) where banned_at is not null;

-- Срабатывает при любой регистрации. register_participant уже держит строку users,
-- поэтому добавление в список и одновременная регистрация не разойдутся.
create function apply_blacklist() returns trigger language plpgsql as $$
declare v_reason text;
begin
  if current_setting('nova.restore', true) = 'on' then return new; end if;  -- копия восстанавливается как есть
  select ban_reason into v_reason from users where id = new.user_id and banned_at is not null;
  if found then new.moderation := 'disqualified'; new.moderation_reason := v_reason; end if;
  return new;
end $$;
create trigger participants_blacklist before insert on participants for each row execute function apply_blacklist();

do $$
declare r text;
begin
  revoke all on function apply_blacklist() from public;
  foreach r in array array['anon','authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function apply_blacklist() from %I', r);
    end if;
  end loop;
end $$;
