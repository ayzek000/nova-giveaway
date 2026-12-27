-- Билет только за нового подписчика канала: друг, подписанный ещё до перехода по ссылке, не засчитывается.
-- Только добавления: прежняя версия приложения продолжает работать с этой схемой.
alter table giveaways add column referral_new_subs_only boolean not null default true;
-- true: при входе не был подписан; false: уже был; null: проверить ещё не удалось
alter table referrals add column fresh boolean;
update referrals set fresh = true where status <> 'rejected';

-- Запоминает, был ли приглашённый подписан в момент входа. Решает первая успешная проверка, повторные ничего не меняют.
create function note_entry(p_giveaway bigint, p_user bigint, p_fresh boolean) returns void language plpgsql as $$
declare r referrals; v_on boolean;
begin
  select * into r from referrals where giveaway_id = p_giveaway and invitee_id = p_user and fresh is null for no key update;
  if not found then return; end if;
  select referral_new_subs_only into v_on from giveaways where id = p_giveaway;
  update referrals set fresh = p_fresh where id = r.id;
  if p_fresh or not v_on or r.status <> 'pending' then return; end if;
  update referrals set status = 'rejected', reason = 'already_subscribed' where id = r.id;
  insert into jobs (kind, payload, dedupe_key)
  values ('notify', jsonb_build_object('type','referral_rejected','user_id',r.inviter_id,'giveaway_id',p_giveaway,'invitee_id',p_user), 'ref_rejected:' || r.id)
  on conflict (dedupe_key) do nothing;
end $$;

do $$
declare r text;
begin
  revoke all on function note_entry(bigint, bigint, boolean) from public;
  foreach r in array array['anon','authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function note_entry(bigint, bigint, boolean) from %I', r);
    end if;
  end loop;
end $$;
