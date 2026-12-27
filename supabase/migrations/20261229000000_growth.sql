-- Бонус за приглашения, рекламные ссылки, напоминания победителям и неподписавшимся.
-- Только добавления: прежняя версия приложения продолжает работать с этой схемой.

alter table giveaways
  add column bonus_every   int not null default 0 check (bonus_every between 0 and 1000),   -- за каждые N друзей; 0 = бонуса нет
  add column bonus_tickets int not null default 0 check (bonus_tickets between 0 and 1000);
alter table participants add column nudged_at timestamptz;      -- напомнили подписаться
alter table prize_claims add column reminded_at timestamptz;    -- напомнили ответить

create index participants_nudge_idx on participants (created_at) where status = 'pending' and nudged_at is null;
create unique index tickets_bonus_once on tickets (giveaway_id, user_id) where kind = 'bonus';

-- participants.source у пришедших по ссылке = 'ad:<id>'
create table ad_links (
  id          bigint generated always as identity primary key,
  giveaway_id bigint not null references giveaways(id) on delete restrict,
  title       text not null,
  code        text not null unique,
  created_by  bigint not null,
  created_at  timestamptz not null default now()
);
create unique index ad_links_title_idx on ad_links (giveaway_id, lower(title));

-- Приводит бонус к числу действующих приглашений и возвращает изменение в билетах.
-- Вызывать только из apply_state: строка участника там уже заблокирована.
create function sync_bonus(p_giveaway bigint, p_user bigint) returns int language plpgsql as $$
declare v_need int; v_have int;
begin
  select case when g.bonus_every > 0 then p.confirmed_referrals / g.bonus_every * g.bonus_tickets else 0 end
    into v_need from participants p join giveaways g on g.id = p.giveaway_id
   where p.giveaway_id = p_giveaway and p.user_id = p_user;
  select coalesce(sum(amount), 0) into v_have from tickets
   where giveaway_id = p_giveaway and user_id = p_user and kind = 'bonus' and active;
  if v_need = v_have then return 0; end if;
  if v_need > 0 then
    insert into tickets (giveaway_id, user_id, kind, amount) values (p_giveaway, p_user, 'bonus', v_need)
    on conflict (giveaway_id, user_id) where kind = 'bonus'
      do update set amount = excluded.amount, active = true, updated_at = now();
  else
    update tickets set active = false, updated_at = now()
     where giveaway_id = p_giveaway and user_id = p_user and kind = 'bonus';
  end if;
  update participants set tickets = tickets + v_need - v_have where giveaway_id = p_giveaway and user_id = p_user;
  return v_need - v_have;
end $$;

-- прежняя функция с добавленным пересчётом бонуса
create or replace function apply_state(p_giveaway bigint, p_user bigint) returns void
language plpgsql as $$
declare
  p participants; g giveaways; r referrals; v_delta int; v_bonus int;
begin
  select * into p from participants where giveaway_id = p_giveaway and user_id = p_user;
  select * into g from giveaways where id = p_giveaway;

  if p.status = 'active' and g.base_tickets > 0 then
    insert into tickets (giveaway_id, user_id, kind, amount)
    values (p_giveaway, p_user, 'base', g.base_tickets)
    on conflict (giveaway_id, user_id) where kind = 'base' do nothing;
    if found then
      update participants set tickets = tickets + g.base_tickets
       where giveaway_id = p_giveaway and user_id = p_user;
    end if;
  end if;

  select * into r from referrals where giveaway_id = p_giveaway and invitee_id = p_user for no key update;
  if not found then return; end if;

  if p.status = 'active' and r.status in ('pending','revoked') then
    update referrals set status = 'confirmed', confirmed_at = coalesce(confirmed_at, now()), revoked_at = null
     where id = r.id;
    v_delta := g.tickets_per_referral;
    if v_delta > 0 then
      insert into tickets (giveaway_id, user_id, kind, amount, referral_id)
      values (p_giveaway, r.inviter_id, 'referral', v_delta, r.id)
      on conflict (referral_id) where referral_id is not null
        do update set active = true, updated_at = now();
    end if;
    update participants set confirmed_referrals = confirmed_referrals + 1, tickets = tickets + v_delta,
           last_referral_at = now()
     where giveaway_id = p_giveaway and user_id = r.inviter_id;
    v_bonus := sync_bonus(p_giveaway, r.inviter_id);
    insert into jobs (kind, payload, dedupe_key)
    values ('notify', jsonb_build_object('type','referral_confirmed','user_id',r.inviter_id,'giveaway_id',p_giveaway,
              'invitee_id',p_user,'amount',v_delta,'bonus',v_bonus), 'ref_confirmed:' || r.id)
    on conflict (dedupe_key) do nothing;

  elsif p.status <> 'active' and r.status = 'confirmed' then
    update referrals set status = 'revoked', revoked_at = now() where id = r.id;
    update tickets set active = false, updated_at = now()
     where referral_id = r.id and active returning amount into v_delta;
    update participants set confirmed_referrals = confirmed_referrals - 1, tickets = tickets - coalesce(v_delta,0)
     where giveaway_id = p_giveaway and user_id = r.inviter_id;
    v_bonus := sync_bonus(p_giveaway, r.inviter_id);
    insert into jobs (kind, payload, dedupe_key)
    values ('notify', jsonb_build_object('type','referral_revoked','user_id',r.inviter_id,'giveaway_id',p_giveaway,
              'invitee_id',p_user,'bonus',v_bonus), 'ref_revoked:' || r.id)
    on conflict (dedupe_key) do nothing;
  end if;
end $$;

do $$
declare r text;
begin
  alter table ad_links enable row level security;
  revoke all on function sync_bonus(bigint, bigint) from public;
  foreach r in array array['anon','authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on table ad_links from %I', r);
      execute format('revoke all on function sync_bonus(bigint, bigint) from %I', r);
    end if;
  end loop;
end $$;
