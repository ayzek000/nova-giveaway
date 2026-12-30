import { randomBytes } from 'node:crypto';
import type { Api } from 'grammy';
import type { Db, Q } from '../db.js';
import { replacementText } from '../bot/texts.js';
import { hashEntries, pickWinners, type Entry } from './algorithm.js';
import { audit } from './audit.js';
import { enqueue } from './jobs.js';
import { getContact } from './settings.js';
import { ChannelConfigError, checkMembership, getChannels } from './subscriptions.js';
import { UserError, type Giveaway } from './types.js';

/** Начинает отсчёт срока ответа. Вызывается, когда победителю отправляют уведомление. */
export const openClaims = (q: Q, drawId: number, claimHours: number, place: number | null = null) =>
  q.query(`insert into prize_claims (draw_id, place, user_id, deadline_at)
    select draw_id, place, user_id, case when $2::int > 0 then now() + make_interval(hours => $2::int) end
      from current_winners where draw_id = $1 and ($3::int is null or place = $3) on conflict do nothing`, [drawId, claimHours, place]);

/** Победитель нажал «Я на связи». null: приз за ним уже не закреплён. */
export async function respond(db: Db, giveawayId: number, userId: number): Promise<{ place: number; title: string }[] | null> {
  return db.tx(async (q) => {
    // розыгрыш блокируется общим порядком с заменой: ответ и замена не разойдутся
    await q.query('select 1 from giveaways where id = $1 for update', [giveawayId]);
    const mine = (await q.query(`select w.draw_id, w.place, p.title, c.responded_at from current_winners w join prizes p on p.id = w.prize_id
      join prize_claims c on c.draw_id = w.draw_id and c.place = w.place and c.user_id = w.user_id where w.giveaway_id = $1 and w.user_id = $2 order by w.place`, [giveawayId, userId])).rows;
    if (!mine.length) return null;
    const fresh = mine.filter((m) => !m.responded_at).map((m) => m.place as number);
    if (fresh.length) {
      await q.query('update prize_claims set responded_at = now() where draw_id = $1 and user_id = $2 and place = any($3::int[])', [mine[0].draw_id, userId, fresh]);
      await enqueue(q, 'admin_alert', { type: 'draw_reply', giveaway_id: giveawayId, user_id: userId }, { priority: 1 });
    }
    return mine;
  });
}

export async function setDelivered(db: Db, actor: number, giveawayId: number, place: number, userId: number, delivered: boolean) {
  await db.tx(async (q) => {
    await q.query('select 1 from giveaways where id = $1 for update', [giveawayId]);
    const r = await q.query(`update prize_claims c set delivered_at = case when $4 then now() end, delivered_by = case when $4 then $5::bigint end
      from current_winners w where w.giveaway_id = $1 and w.place = $2 and w.user_id = $3
       and c.draw_id = w.draw_id and c.place = w.place and c.user_id = w.user_id and (c.delivered_at is null) = $4`, [giveawayId, place, userId, delivered, actor]);
    if (!r.rowCount) throw new UserError('Данные изменились. Обновите страницу и проверьте победителя');
    await audit(q, actor, delivered ? 'prize.deliver' : 'prize.undeliver', 'giveaway:' + giveawayId, { place, user_id: userId });
  });
}

/** Сколько кандидатов подряд проверить на подписку, прежде чем посоветовать полный выбор. */
const MAX_CHECKS = 50;

/**
 * Меняет победителя одного места. Новый выбирается случайно из того же списка билетов,
 * кроме действующих и прежних победителей, отстранённых и отписавшихся.
 */
export async function replaceWinner(db: Db, api: Api, actor: number, giveawayId: number, place: number, oldUserId: number,
  o: { reason: string; announce: boolean }, seed = randomBytes(32).toString('hex')): Promise<number> {
  const reason = o.reason.trim();
  if (reason.length < 5) throw new UserError('Укажите причину замены');
  const stale = () => new UserError('Победители изменились. Обновите страницу и повторите');
  const state = async (q: Q) => {
    const rows = (await q.query(`select w.*, d.draw_no, d.one_prize_per_user, d.auto_publish_pending, c.delivered_at from current_winners w join draws d on d.id = w.draw_id
      left join prize_claims c using (draw_id, place, user_id) where w.giveaway_id = $1 order by w.place`, [giveawayId])).rows;
    const cur = rows.find((w) => w.place === place);
    if (!cur || cur.user_id !== oldUserId) throw stale();
    if (cur.auto_publish_pending) throw new UserError('Дождитесь публикации итогов');
    if (cur.delivered_at) throw new UserError('Приз уже отмечен выданным. Сначала снимите отметку');
    if ((await q.query(`select 1 from draws where giveaway_id = $1 and status = 'verifying'`, [giveawayId])).rowCount) throw new UserError('Идёт повторный выбор победителей');
    const past = (await q.query('select id, old_user_id from winner_replacements where draw_id = $1 order by id', [cur.draw_id])).rows;
    return { rows, cur, past, version: JSON.stringify([rows.map((w) => [w.draw_id, w.place, w.user_id]), past.length]) };
  };

  const { rows, cur, past, version } = await state(db);
  const entries = await db.rows<Entry & { ok: boolean }>(`select e.user_id, e.tickets, p.status = 'active' ok from draw_entries e
    join participants p on p.giveaway_id = $2 and p.user_id = e.user_id where e.draw_id = $1 order by e.user_id`, [cur.draw_id, giveawayId]);
  const excluded = new Set<number>([oldUserId, ...past.map((r) => r.old_user_id as number), ...entries.filter((e) => !e.ok).map((e) => e.user_id),
    ...(cur.one_prize_per_user ? rows.map((w) => w.user_id as number) : [])]);
  const channels = await getChannels(db, giveawayId);

  for (let i = 0; i < MAX_CHECKS; i++) {
    const pool = entries.filter((e) => !excluded.has(e.user_id)).map(({ user_id, tickets }) => ({ user_id, tickets }));
    const pick = pickWinners({ seed, giveawayId, drawNo: cur.draw_no, entries: pool, places: 1, onePrizePerUser: true })[0];
    if (!pick) throw new UserError('Заменить некем: других подписанных участников с билетами нет');
    let member: boolean;
    try { member = await checkMembership(db, api, pick.user_id, channels); }
    catch (e) { if (e instanceof ChannelConfigError) throw new UserError('Не удалось проверить подписку: ' + e.message); throw e; }
    if (!member) { excluded.add(pick.user_id); continue; }

    await db.tx(async (q) => {
      const g = (await q.query<Giveaway>('select * from giveaways where id = $1 for update', [giveawayId])).rows[0]!;
      if ((await state(q)).version !== version) throw stale();
      if (!(await q.query(`select 1 from participants where giveaway_id = $1 and user_id = $2 and status = 'active' for share`, [giveawayId, pick.user_id])).rowCount) throw stale();
      const id = (await q.query(`insert into winner_replacements (draw_id, place, old_user_id, new_user_id, tickets, seed, excluded, entries_hash, reason, created_by)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
        [cur.draw_id, place, oldUserId, pick.user_id, pick.tickets, seed, entries.filter((e) => excluded.has(e.user_id)).map((e) => e.user_id), hashEntries(pool), reason, actor])).rows[0].id;
      await audit(q, actor, 'winner.replace', 'giveaway:' + giveawayId, { draw_id: cur.draw_id, place, from: oldUserId, to: pick.user_id, reason });
      if (!g.results_published_at) return; // до публикации никому ничего не сообщали
      await openClaims(q, cur.draw_id, g.claim_hours, place);
      await enqueue(q, 'notify', { type: 'winner', user_id: pick.user_id, giveaway_id: giveawayId, draw_id: cur.draw_id }, { priority: 5, dedupe: 'winner:replace:' + id });
      const prize = (await q.query('select title from prizes where id = $1', [cur.prize_id])).rows[0].title;
      await enqueue(q, 'notify', { type: 'prize_reassigned', user_id: oldUserId, giveaway_id: giveawayId, prize }, { priority: 5, dedupe: 'reassigned:' + id });
      if (o.announce && channels[0]) {
        const u = (await q.query('select id user_id, username, first_name, last_name from users where id = $1', [pick.user_id])).rows[0];
        await enqueue(q, 'send', { user_id: channels[0].chat_id, html: replacementText(g, { ...u, place, prize }, await getContact(q)) }, { priority: 5, dedupe: 'replacement:' + id });
      }
    });
    return pick.user_id;
  }
  throw new UserError(`${MAX_CHECKS} случайно выбранных участников подряд отписались от канала. Используйте «Выбрать победителей повторно»: он проверит всех`);
}

/** Победители, не ответившие в срок: одно сообщение администраторам на розыгрыш. */
export async function expireClaims(db: Db) {
  await db.tx(async (q) => {
    const rows = (await q.query(`update prize_claims c set expired_at = now() from current_winners w
      where c.draw_id = w.draw_id and c.place = w.place and c.user_id = w.user_id
        and c.responded_at is null and c.delivered_at is null and c.expired_at is null and c.deadline_at <= now()
        and exists (select 1 from giveaways g where g.id = w.giveaway_id and g.deleted_at is null) returning w.giveaway_id, w.place`)).rows;
    for (const id of new Set(rows.map((r) => r.giveaway_id as number)))
      await enqueue(q, 'admin_alert', { type: 'draw_expired', giveaway_id: id, places: rows.filter((r) => r.giveaway_id === id).map((r) => r.place).sort((a, b) => a - b) }, { priority: 1 });
  });
}

/** Напоминает неответившим незадолго до конца срока. При коротком сроке: в его середине. */
export async function remindClaims(db: Db, hours: number) {
  if (hours <= 0) return;
  await db.query(`with due as (update prize_claims c set reminded_at = now() from current_winners w
      where c.draw_id = w.draw_id and c.place = w.place and c.user_id = w.user_id
        and c.responded_at is null and c.delivered_at is null and c.expired_at is null and c.reminded_at is null
        and exists (select 1 from giveaways g where g.id = w.giveaway_id and g.deleted_at is null)
        and c.deadline_at > now() and now() >= c.deadline_at - least(make_interval(hours => $1), (c.deadline_at - c.created_at) / 2)
      returning w.giveaway_id, w.draw_id, w.user_id)
    insert into jobs (kind, payload, priority) select distinct 'notify',
      jsonb_build_object('type','winner_reminder','user_id',user_id,'giveaway_id',giveaway_id,'draw_id',draw_id), 5 from due`, [hours]);
}
