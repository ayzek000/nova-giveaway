-- Запрет участвовать по ссылке друга тем, кто уже подписан на канал. Включается в каждом розыгрыше отдельно.
-- Только добавления: прежняя версия приложения продолжает работать с этой схемой.
alter table giveaways add column block_subscribed boolean not null default true;
-- true: пришёл по ссылке друга, но уже был подписан. Снимается, если человек сам пришёл из поста в канале
alter table participants add column barred boolean not null default false;

create or replace function note_entry(p_giveaway bigint, p_user bigint, p_fresh boolean) returns void language plpgsql as $$
declare r referrals; g giveaways;
begin
  perform 1 from referrals where giveaway_id = p_giveaway and invitee_id = p_user and fresh is null;
  if not found then return; end if;
  -- порядок блокировок как в set_subscription: сначала участник, затем приглашение
  perform 1 from participants where giveaway_id = p_giveaway and user_id = p_user for no key update;
  select * into r from referrals where giveaway_id = p_giveaway and invitee_id = p_user and fresh is null for no key update;
  if not found then return; end if;
  select * into g from giveaways where id = p_giveaway;
  update referrals set fresh = p_fresh where id = r.id;
  if p_fresh then return; end if;
  if g.block_subscribed then
    update participants set barred = true where giveaway_id = p_giveaway and user_id = p_user and confirmed_at is null;
  end if;
  if r.status <> 'pending' or not (g.block_subscribed or g.referral_new_subs_only) then return; end if;
  update referrals set status = 'rejected', reason = 'already_subscribed' where id = r.id;
  insert into jobs (kind, payload, dedupe_key)
  values ('notify', jsonb_build_object('type','referral_rejected','user_id',r.inviter_id,'giveaway_id',p_giveaway,'invitee_id',p_user), 'ref_rejected:' || r.id)
  on conflict (dedupe_key) do nothing;
end $$;

-- Подтвердить участие, пока действует запрет, нельзя ни одним путём.
create function keep_barred() returns trigger language plpgsql as $$
begin
  new.confirmed_at := null; new.subscribed := false;
  return new;
end $$;
create trigger participants_barred before update on participants for each row
  when (new.barred and old.confirmed_at is null and new.confirmed_at is not null) execute function keep_barred();

do $$
declare r text;
begin
  revoke all on function keep_barred() from public;
  foreach r in array array['anon','authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function keep_barred() from %I', r);
    end if;
  end loop;
end $$;
