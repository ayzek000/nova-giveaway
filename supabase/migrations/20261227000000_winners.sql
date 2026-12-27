-- Анонс, срок ответа победителя, выдача призов, замена одного победителя.
-- Только добавления: прежняя версия приложения продолжает работать с этой схемой.

alter table giveaways
  add column announced_at   timestamptz,
  add column announce_count int not null default 0,
  add column claim_hours    int not null default 48 check (claim_hours between 0 and 720);  -- 0 = без срока

-- Замены победителей. Исходный результат в winners не меняется.
create table winner_replacements (
  id           bigint generated always as identity primary key,
  draw_id      bigint not null,
  place        int not null,
  old_user_id  bigint not null references users(id) on delete restrict,
  new_user_id  bigint not null references users(id) on delete restrict,
  tickets      int not null,
  seed         text not null,
  excluded     bigint[] not null,                      -- кто из списка билетов не участвовал в замене
  entries_hash text not null,                          -- контрольная сумма списка без исключённых
  reason       text not null,
  created_by   bigint not null,
  created_at   timestamptz not null default now(),
  foreign key (draw_id, place) references winners on delete restrict
);
create index winner_replacements_place_idx on winner_replacements (draw_id, place, id desc);
create trigger winner_replacements_immutable before update or delete on winner_replacements
  for each row execute function forbid_change();

-- Кто владеет призом сейчас: последняя замена либо исходный победитель.
create view current_winners with (security_invoker = true) as
  select w.draw_id, w.giveaway_id, w.place, w.prize_id,
         coalesce(r.new_user_id, w.user_id) user_id, coalesce(r.tickets, w.tickets) tickets, r.id is not null replaced
    from winners w
    join draws d on d.id = w.draw_id and d.status = 'completed'
    left join lateral (select id, new_user_id, tickets from winner_replacements r
                        where r.draw_id = w.draw_id and r.place = w.place order by r.id desc limit 1) r on true;

-- Ответ победителя и выдача приза. Строка появляется, когда победителю сообщили о выигрыше.
create table prize_claims (
  draw_id      bigint not null,
  place        int not null,
  user_id      bigint not null references users(id) on delete restrict,
  deadline_at  timestamptz,
  responded_at timestamptz,
  expired_at   timestamptz,                            -- администраторам сообщено, что срок вышел
  delivered_at timestamptz,
  delivered_by bigint,
  created_at   timestamptz not null default now(),
  primary key (draw_id, place, user_id),
  foreign key (draw_id, place) references winners on delete restrict
);
create index prize_claims_waiting_idx on prize_claims (deadline_at)
  where responded_at is null and delivered_at is null and expired_at is null;

-- уже опубликованные итоги: без срока, но с возможностью отметить выдачу
insert into prize_claims (draw_id, place, user_id)
  select w.draw_id, w.place, w.user_id from current_winners w
    join giveaways g on g.id = w.giveaway_id where g.results_published_at is not null;

do $$
declare t text; r text;
begin
  alter table winner_replacements enable row level security;
  alter table prize_claims enable row level security;
  foreach t in array array['winner_replacements','prize_claims','current_winners'] loop
    foreach r in array array['anon','authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        execute format('revoke all on table %I from %I', t, r);
      end if;
    end loop;
  end loop;
end $$;
