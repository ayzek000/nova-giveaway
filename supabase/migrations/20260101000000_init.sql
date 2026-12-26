-- Nova Giveaway: схема данных.
-- Приложение ходит в БД напрямую (роль владельца). Публичный API Supabase
-- (роли anon/authenticated) к этим таблицам доступа не имеет: см. конец файла.

create table users (
  id               bigint primary key,                 -- Telegram ID
  username         text,
  first_name       text,
  last_name        text,
  language_code    text,
  source           text not null default 'direct',     -- direct | referral | src:<метка>
  first_inviter_id bigint references users(id) on delete restrict,
  bot_blocked      boolean not null default false,
  needs_review     boolean not null default false,
  review_reason    text,
  created_at       timestamptz not null default now(),
  last_seen_at     timestamptz not null default now()
);
create index users_username_idx on users (lower(username));
create index users_review_idx on users (id) where needs_review;

create table admins (
  user_id     bigint primary key,                      -- Telegram ID
  name        text not null default '',
  role        text not null check (role in ('owner','admin')),
  permissions text[] not null default '{}',            -- moderation | giveaways | draw | broadcast
  active      boolean not null default true,
  created_by  bigint,
  created_at  timestamptz not null default now()
);

create table admin_login_tokens (
  token_hash text primary key,
  admin_id   bigint not null references admins(user_id) on delete cascade,
  expires_at timestamptz not null,
  used_at    timestamptz
);
create table admin_sessions (
  token_hash text primary key,
  admin_id   bigint not null references admins(user_id) on delete cascade,
  csrf       text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);

create table giveaways (
  id                      bigint generated always as identity primary key,
  title                   text not null,
  description             text not null default '',
  rules                   text not null default '',
  banner                  text,                        -- URL или Telegram file_id
  starts_at               timestamptz not null,
  ends_at                 timestamptz not null,
  status                  text not null default 'draft'
                          check (status in ('draft','scheduled','active','finished','cancelled')),
  is_paused               boolean not null default false,
  base_tickets            int not null default 1 check (base_tickets between 0 and 1000),
  tickets_per_referral    int not null default 1 check (tickets_per_referral between 0 and 1000),
  one_prize_per_user      boolean not null default true,
  referral_new_users_only boolean not null default true,
  reminder_sent_at        timestamptz,
  finished_at             timestamptz,
  results_published_at    timestamptz,
  deleted_at              timestamptz,                 -- мягкое удаление
  created_by              bigint,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  check (ends_at > starts_at)
);
create index giveaways_status_idx on giveaways (status) where deleted_at is null;

create table giveaway_channels (                       -- несколько каналов поддерживаются сразу
  giveaway_id bigint not null references giveaways(id) on delete restrict,
  chat_id     bigint not null,
  title       text not null,
  url         text not null,
  position    int not null default 0,
  primary key (giveaway_id, chat_id)
);
create index giveaway_channels_chat_idx on giveaway_channels (chat_id);

create table prizes (
  id          bigint generated always as identity primary key,
  giveaway_id bigint not null references giveaways(id) on delete restrict,
  place       int not null check (place > 0),
  title       text not null,
  description text not null default '',
  unique (giveaway_id, place)
);

-- Участие. status вычисляется самой БД, рассинхронизировать его невозможно.
create table participants (
  giveaway_id        bigint not null references giveaways(id) on delete restrict,
  user_id            bigint not null references users(id) on delete restrict,
  subscribed         boolean not null default false,
  confirmed_at       timestamptz,                      -- первое выполнение условий
  moderation         text not null default 'none' check (moderation in ('none','restricted','disqualified')),
  moderation_reason  text,
  restricted_until   timestamptz,
  status             text not null generated always as (
                       case when moderation <> 'none' then moderation
                            when confirmed_at is null then 'pending'
                            when subscribed then 'active'
                            else 'inactive' end) stored,
  source             text not null default 'direct',
  tickets            int not null default 0 check (tickets >= 0),            -- = сумма активных строк tickets
  confirmed_referrals int not null default 0 check (confirmed_referrals >= 0), -- = число referrals.confirmed
  last_referral_at   timestamptz not null default 'infinity',                -- кто раньше набрал, тот выше
  checked_at         timestamptz,
  created_at         timestamptz not null default now(),
  primary key (giveaway_id, user_id)
);
create index participants_user_idx on participants (user_id);
create index participants_rank_idx on participants
  (giveaway_id, confirmed_referrals desc, last_referral_at, user_id) where status = 'active';
create index participants_check_idx on participants (giveaway_id, checked_at);

create table referral_links (
  code        text primary key,
  giveaway_id bigint not null,
  user_id     bigint not null,
  created_at  timestamptz not null default now(),
  unique (giveaway_id, user_id),
  foreign key (giveaway_id, user_id) references participants on delete restrict
);

create table referrals (
  id           bigint generated always as identity primary key,
  giveaway_id  bigint not null,
  inviter_id   bigint not null,
  invitee_id   bigint not null,
  -- pending: условия не выполнены; confirmed: засчитано; revoked: снято; rejected: не подлежит зачёту
  status       text not null default 'pending' check (status in ('pending','confirmed','revoked','rejected')),
  reason       text,
  created_at   timestamptz not null default now(),
  confirmed_at timestamptz,
  revoked_at   timestamptz,
  check (inviter_id <> invitee_id),
  unique (giveaway_id, invitee_id),                    -- один приглашённый = одно приглашение
  foreign key (giveaway_id, inviter_id) references participants on delete restrict,
  foreign key (giveaway_id, invitee_id) references participants on delete restrict
);
create index referrals_inviter_idx on referrals (giveaway_id, inviter_id, status);
create index referrals_created_idx on referrals (created_at);

-- Реестр билетов. Новые способы начисления (промокоды, бонусы) = новые значения kind.
create table tickets (
  id          bigint generated always as identity primary key,
  giveaway_id bigint not null,
  user_id     bigint not null,
  kind        text not null check (kind in ('base','referral','promo','bonus')),
  amount      int not null check (amount > 0),
  referral_id bigint references referrals(id) on delete restrict,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  check ((kind = 'referral') = (referral_id is not null)),
  foreign key (giveaway_id, user_id) references participants on delete restrict
);
create unique index tickets_base_once on tickets (giveaway_id, user_id) where kind = 'base';
create unique index tickets_referral_once on tickets (referral_id) where referral_id is not null;
create index tickets_user_idx on tickets (giveaway_id, user_id);

create table subscriptions (
  user_id    bigint not null references users(id) on delete restrict,
  chat_id    bigint not null,
  is_member  boolean not null,
  checked_at timestamptz not null default now(),
  changed_at timestamptz not null default now(),
  primary key (user_id, chat_id)
);

create table draws (
  id                bigint generated always as identity primary key,
  giveaway_id       bigint not null references giveaways(id) on delete restrict,
  draw_no           int not null,
  status            text not null default 'verifying'
                    check (status in ('verifying','completed','failed','superseded')),
  algorithm_version text not null,
  seed              text,
  entries_hash      text,
  total_tickets     bigint,
  entries_count     int,
  one_prize_per_user boolean,
  reason            text,                              -- причина повторного выбора
  error             text,
  started_by        bigint not null,
  started_at        timestamptz not null default now(),
  completed_at      timestamptz,
  unique (giveaway_id, draw_no)
);
create unique index draws_one_running on draws (giveaway_id) where status = 'verifying';
create unique index draws_one_current on draws (giveaway_id) where status = 'completed';

create table draw_entries (
  draw_id bigint not null references draws(id) on delete restrict,
  user_id bigint not null references users(id) on delete restrict,
  tickets int not null check (tickets > 0),
  primary key (draw_id, user_id)
);

create table winners (
  draw_id     bigint not null references draws(id) on delete restrict,
  giveaway_id bigint not null references giveaways(id) on delete restrict,
  place       int not null,
  prize_id    bigint not null references prizes(id) on delete restrict,
  user_id     bigint not null references users(id) on delete restrict,
  tickets     int not null,
  created_at  timestamptz not null default now(),
  primary key (draw_id, place)
);

create table audit_log (
  id         bigint generated always as identity primary key,
  actor_id   bigint,                                   -- null = система
  action     text not null,
  target     text,
  details    jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index audit_target_idx on audit_log (target);

create table suspicious_events (
  id          bigint generated always as identity primary key,
  user_id     bigint not null references users(id) on delete restrict,
  giveaway_id bigint references giveaways(id) on delete restrict,
  kind        text not null,
  severity    text not null check (severity in ('low','medium','high')),
  reason      text not null,
  details     jsonb not null default '{}',
  dedupe_key  text unique,
  created_at  timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by bigint
);
create index suspicious_user_idx on suspicious_events (user_id);

create table broadcasts (
  id          bigint generated always as identity primary key,
  giveaway_id bigint references giveaways(id) on delete restrict,  -- null = все пользователи
  text        text not null,
  status      text not null default 'draft' check (status in ('draft','sending','done','cancelled')),
  created_by  bigint not null,
  created_at  timestamptz not null default now(),
  started_at  timestamptz
);

-- Очередь задач (transactional outbox): задача пишется той же транзакцией, что и событие.
create table jobs (
  id           bigint generated always as identity primary key,
  kind         text not null,
  payload      jsonb not null default '{}',
  priority     int not null default 10,                -- меньше = раньше
  status       text not null default 'queued' check (status in ('queued','running','done','failed','cancelled')),
  attempts     int not null default 0,
  run_at       timestamptz not null default now(),
  locked_at    timestamptz,
  last_error   text,
  broadcast_id bigint references broadcasts(id) on delete restrict,
  dedupe_key   text unique,
  created_at   timestamptz not null default now(),
  finished_at  timestamptz
);
create index jobs_ready_idx on jobs (priority, id) where status = 'queued';
create index jobs_merge_idx on jobs ((payload->>'user_id')) where status = 'queued' and kind = 'notify';
create index jobs_broadcast_idx on jobs (broadcast_id, status) where broadcast_id is not null;

create table processed_updates (                       -- защита от повторной обработки webhook
  update_id  bigint primary key,
  attempts   int not null default 1,
  done       boolean not null default false,
  created_at timestamptz not null default now()
);

create table settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now()
);

-- ─────────────────────────── журналы нельзя править ───────────────────────────
create function forbid_change() returns trigger language plpgsql as $$
begin
  raise exception '% is append-only', tg_table_name;
end $$;
create trigger audit_log_immutable before update or delete on audit_log
  for each row execute function forbid_change();
create trigger draw_entries_immutable before update or delete on draw_entries
  for each row execute function forbid_change();
create trigger winners_immutable before update or delete on winners
  for each row execute function forbid_change();

-- ─────────────────────────────── антифрод ─────────────────────────────────────
-- Помечает пользователя для ручной проверки. НИКОГДА не блокирует автоматически.
-- Один слабый (low) признак только пишется в журнал; пометка ставится за medium/high
-- или за три разных слабых признака.
create function log_suspicious(p_user bigint, p_giveaway bigint, p_kind text, p_severity text,
                               p_reason text, p_details jsonb, p_dedupe text) returns boolean
language plpgsql as $$
declare v_id bigint; v_low int; v_flagged boolean;
begin
  insert into suspicious_events (user_id, giveaway_id, kind, severity, reason, details, dedupe_key)
  values (p_user, p_giveaway, p_kind, p_severity, p_reason, coalesce(p_details,'{}'), p_dedupe)
  on conflict (dedupe_key) do nothing returning id into v_id;
  if v_id is null then return false; end if;

  select count(distinct kind) into v_low from suspicious_events
   where user_id = p_user and resolved_at is null;
  if p_severity <> 'low' or v_low >= 3 then
    update users set needs_review = true, review_reason = p_reason
     where id = p_user and not needs_review returning true into v_flagged;
    if v_flagged then
      insert into jobs (kind, payload, dedupe_key)
      values ('admin_alert', jsonb_build_object('type','suspicious','user_id',p_user,'reason',p_reason),
              'alert:suspicious:' || v_id);
    end if;
  end if;
  return true;
end $$;

-- ─────────────────────── ядро: билеты и приглашения ───────────────────────────
create function is_accepting(g giveaways) returns boolean language sql stable as $$
  select g.status = 'active' and not g.is_paused and g.deleted_at is null
     and now() >= g.starts_at and now() < g.ends_at
$$;

-- Приводит билеты к текущему статусу участника p_user. Вызывать только при
-- заблокированной строке участника. Приглашение засчитано <=> приглашённый active.
-- Порядок блокировок всегда «приглашённый -> пригласивший»; граф приглашений
-- ацикличен (пригласить можно, только уже участвуя), поэтому дедлоков нет.
create function apply_state(p_giveaway bigint, p_user bigint) returns void
language plpgsql as $$
declare
  p participants; g giveaways; r referrals; v_delta int;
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
    insert into jobs (kind, payload, dedupe_key)
    values ('notify', jsonb_build_object('type','referral_confirmed','user_id',r.inviter_id,'giveaway_id',p_giveaway,
              'invitee_id',p_user,'amount',v_delta), 'ref_confirmed:' || r.id)
    on conflict (dedupe_key) do nothing;

  elsif p.status <> 'active' and r.status = 'confirmed' then
    update referrals set status = 'revoked', revoked_at = now() where id = r.id;
    update tickets set active = false, updated_at = now()
     where referral_id = r.id and active returning amount into v_delta;
    update participants set confirmed_referrals = confirmed_referrals - 1, tickets = tickets - coalesce(v_delta,0)
     where giveaway_id = p_giveaway and user_id = r.inviter_id;
    insert into jobs (kind, payload, dedupe_key)
    values ('notify', jsonb_build_object('type','referral_revoked','user_id',r.inviter_id,'giveaway_id',p_giveaway,
              'invitee_id',p_user), 'ref_revoked:' || r.id)
    on conflict (dedupe_key) do nothing;
  end if;
end $$;

-- Регистрация: пользователь + участие + ссылка + приглашение одной транзакцией.
create function register_participant(
  p_user bigint, p_username text, p_first text, p_last text, p_lang text,
  p_source text, p_code text, p_giveaway bigint, p_new_code text) returns jsonb
language plpgsql as $$
declare
  v_link referral_links; v_gid bigint; g giveaways; v_prior boolean; v_inserted boolean;
  v_cur_inviter bigint; v_inviter_ok boolean := false; v_exists boolean;
begin
  -- upsert блокирует строку пользователя: параллельные /start одного человека идут по очереди
  insert into users as u (id, username, first_name, last_name, language_code, source)
  values (p_user, p_username, p_first, p_last, p_lang, coalesce(p_source,'direct'))
  on conflict (id) do update set username = excluded.username, first_name = excluded.first_name,
    last_name = excluded.last_name, language_code = excluded.language_code,
    last_seen_at = now(), bot_blocked = false;

  if p_code is not null then
    select * into v_link from referral_links where code = p_code;
  end if;
  v_gid := coalesce(v_link.giveaway_id, p_giveaway);
  if v_gid is null then return jsonb_build_object('result','no_giveaway'); end if;

  select * into g from giveaways where id = v_gid and deleted_at is null for share;
  if not found then return jsonb_build_object('result','no_giveaway'); end if;

  select true into v_exists from participants where giveaway_id = v_gid and user_id = p_user;
  if v_exists then
    if v_link.code is not null then
      select inviter_id into v_cur_inviter from referrals where giveaway_id = v_gid and invitee_id = p_user;
      if v_link.user_id = p_user then
        perform log_suspicious(p_user, v_gid, 'self_referral', 'low', 'Попытка перейти по собственной ссылке',
          '{}', format('self:%s:%s:%s', v_gid, p_user, current_date));
      elsif v_cur_inviter is distinct from v_link.user_id then
        perform log_suspicious(p_user, v_gid, 'referrer_change', 'low', 'Попытка сменить пригласившего',
          jsonb_build_object('current', v_cur_inviter, 'attempted', v_link.user_id),
          format('change:%s:%s:%s', v_gid, p_user, v_link.user_id));
      end if;
    end if;
    return jsonb_build_object('result','exists','giveaway_id',v_gid);
  end if;

  if not is_accepting(g) then return jsonb_build_object('result','closed','giveaway_id',v_gid); end if;

  select exists (select 1 from participants where user_id = p_user) into v_prior;

  insert into participants (giveaway_id, user_id, source)
  values (v_gid, p_user, case when v_link.code is not null then 'referral' else coalesce(p_source,'direct') end);
  insert into referral_links (code, giveaway_id, user_id) values (p_new_code, v_gid, p_user);

  if v_link.code is not null then
    select moderation <> 'disqualified' into v_inviter_ok from participants
     where giveaway_id = v_gid and user_id = v_link.user_id;
    insert into referrals (giveaway_id, inviter_id, invitee_id, status, reason)
    values (v_gid, v_link.user_id, p_user,
      case when not v_inviter_ok or (g.referral_new_users_only and v_prior) then 'rejected' else 'pending' end,
      case when not v_inviter_ok then 'inviter_disqualified'
           when g.referral_new_users_only and v_prior then 'existing_user' end);
    update users set first_inviter_id = v_link.user_id, source = 'referral'
     where id = p_user and first_inviter_id is null and not v_prior;
  end if;
  return jsonb_build_object('result','created','giveaway_id',v_gid);
end $$;

-- Результат проверки подписки. Идемпотентна.
create function set_subscription(p_giveaway bigint, p_user bigint, p_subscribed boolean) returns jsonb
language plpgsql as $$
declare g giveaways; p participants; v_before text; v_first boolean := false; v_after text;
begin
  select * into g from giveaways where id = p_giveaway for share;
  select * into p from participants where giveaway_id = p_giveaway and user_id = p_user for no key update;
  if not found then return null; end if;
  v_before := p.status;
  update participants set checked_at = clock_timestamp() where giveaway_id = p_giveaway and user_id = p_user;

  if p_subscribed then
    -- новые начисления только пока розыгрыш принимает участников
    if not is_accepting(g) or (p.subscribed and p.confirmed_at is not null) then
      return jsonb_build_object('before',v_before,'after',v_before,'first',false,'accepting',is_accepting(g));
    end if;
    v_first := p.confirmed_at is null;
    update participants set subscribed = true, confirmed_at = coalesce(confirmed_at, now())
     where giveaway_id = p_giveaway and user_id = p_user returning status into v_after;
  else
    -- после подведения итогов состояние заморожено (кроме перепроверки перед новым выбором)
    if not p.subscribed or g.status not in ('active','finished')
       or (g.status = 'finished'
           and exists (select 1 from draws where giveaway_id = g.id and status = 'completed')
           and not exists (select 1 from draws where giveaway_id = g.id and status = 'verifying')) then
      return jsonb_build_object('before',v_before,'after',v_before,'first',false,'accepting',is_accepting(g));
    end if;
    update participants set subscribed = false
     where giveaway_id = p_giveaway and user_id = p_user returning status into v_after;
    if v_before = 'active' and g.status = 'active' then
      insert into jobs (kind, payload, dedupe_key)
      values ('notify', jsonb_build_object('type','unsubscribed','user_id',p_user,'giveaway_id',p_giveaway),
              format('unsub:%s:%s:%s', p_giveaway, p_user, current_date))
      on conflict (dedupe_key) do nothing;
    end if;
  end if;
  perform apply_state(p_giveaway, p_user);
  return jsonb_build_object('before',v_before,'after',v_after,'first',v_first,'accepting',is_accepting(g));
end $$;

create function moderate_participant(p_giveaway bigint, p_user bigint, p_moderation text, p_reason text,
                                     p_until timestamptz, p_actor bigint) returns text
language plpgsql as $$
declare p participants; v_after text;
begin
  perform 1 from giveaways where id = p_giveaway for share;
  select * into p from participants where giveaway_id = p_giveaway and user_id = p_user for no key update;
  if not found then raise exception 'participant not found'; end if;
  if p.moderation = p_moderation and p.restricted_until is not distinct from p_until then return p.status; end if;
  update participants set moderation = p_moderation, moderation_reason = nullif(p_reason,''),
         restricted_until = case when p_moderation = 'restricted' then p_until end
   where giveaway_id = p_giveaway and user_id = p_user returning status into v_after;
  perform apply_state(p_giveaway, p_user);
  insert into audit_log (actor_id, action, target, details)
  values (p_actor, 'participant.' || case p_moderation when 'none' then 'restore' when 'restricted' then 'restrict' else 'disqualify' end,
          'user:' || p_user, jsonb_build_object('giveaway_id',p_giveaway,'reason',p_reason,'until',p_until,
          'before',p.status,'after',v_after));
  insert into jobs (kind, payload) values ('notify', jsonb_build_object('type',
     case p_moderation when 'none' then 'restored' else p_moderation end,
     'user_id',p_user,'giveaway_id',p_giveaway,'reason',p_reason));
  return v_after;
end $$;

-- ─────────────────── закрываем публичный API Supabase ─────────────────────────
do $$
declare t text; f regprocedure; r text;
begin
  foreach t in array array['users','admins','admin_login_tokens','admin_sessions','giveaways','giveaway_channels',
    'prizes','participants','referral_links','referrals','tickets','subscriptions','draws','draw_entries','winners',
    'audit_log','suspicious_events','broadcasts','jobs','processed_updates','settings'] loop
    execute format('alter table %I enable row level security', t);   -- политик нет = доступа нет
    foreach r in array array['anon','authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        execute format('revoke all on table %I from %I', t, r);
      end if;
    end loop;
  end loop;
  foreach f in array array[
    'forbid_change()','log_suspicious(bigint,bigint,text,text,text,jsonb,text)','is_accepting(giveaways)',
    'apply_state(bigint,bigint)','register_participant(bigint,text,text,text,text,text,text,bigint,text)',
    'set_subscription(bigint,bigint,boolean)','moderate_participant(bigint,bigint,text,text,timestamptz,bigint)'
  ]::regprocedure[] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon','authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        execute format('revoke all on function %s from %I', f, r);
      end if;
    end loop;
  end loop;
end $$;
