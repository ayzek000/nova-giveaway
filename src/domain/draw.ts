import { randomBytes } from 'node:crypto';
import type { Api } from 'grammy';
import type { Db, Q } from '../db.js';
import { mapLimit, type Pacer } from '../util.js';
import { algorithmVersion, hashEntries, pickWinners, type Entry } from './algorithm.js';
import { audit } from './audit.js';
import { enqueue } from './jobs.js';
import { ChannelConfigError, getChannels, refreshSubscription } from './subscriptions.js';
import { assignmentList, UserError, type Giveaway, type PrizeAssignments } from './types.js';

// pg сериализует JS-массивы как массивы PostgreSQL. Для jsonb передаём JSON явно.
const assignmentJson = (value?: PrizeAssignments) => value ? JSON.stringify(value) : null;

export async function assignPrize(db: Db, gid: number, actor: number, target: string | null, place: number | null, expected?: number | null) {
  await db.tx(async (q) => {
    const g = (await q.query(`select assignment, one_prize_per_user from giveaways where id=$1 and deleted_at is null
      and status='active' and ends_at > clock_timestamp() for update`, [gid])).rows[0];
    if (!g) throw new UserError('Назначение доступно только до окончания активного розыгрыша');
    const current = assignmentList(g.assignment);
    // Старая форма снятия не указывает место. При двух назначениях она неоднозначна.
    if (place === null) {
      if (current.length !== 1) throw new UserError('Уточните место. Обновите страницу');
      place = current[0]!.place;
      target = null;
    }
    const previous = current.find(a => a.place === place);
    if (expected !== undefined && expected !== (previous?.user_id ?? null))
      throw new UserError('Назначение изменилось. Обновите страницу и проверьте участника');
    const next = current.filter(a => a.place !== place);
    if (target === null) {
      if (!previous) throw new UserError('За этим местом никто не закреплён');
    } else {
      if (!Number.isInteger(place) || place < 1 || place > 100 ||
          !(await q.query('select 1 from prizes where giveaway_id=$1 and place=$2', [gid, place])).rowCount)
        throw new UserError('Выберите призовое место');
      if (next.length >= 2) throw new UserError('Уже закреплены два места. Сначала снимите одно назначение');
      const key = target.trim();
      if (!key) throw new UserError('Укажите участника');
      const matches = (await q.query(`select u.id, p.status, p.tickets from participants p join users u on u.id=p.user_id
        where p.giveaway_id=$1 and (u.id::text=$2 or lower('@' || u.username)=lower($2))`, [gid, key])).rows;
      if (matches.length !== 1) throw new UserError('Участник не найден или имя неоднозначно. Укажите Telegram ID');
      const user = matches[0]!;
      if (user.status !== 'active' || !user.tickets) throw new UserError('Нужен активный участник с билетами');
      if (g.one_prize_per_user && next.some(a => a.user_id === user.id))
        throw new UserError('Участнику уже назначено другое место. Действует правило «Один человек — один приз»');
      next.push({ place, user_id: user.id });
      next.sort((a, b) => a.place - b.place);
    }
    const assignment: PrizeAssignments = next.length === 2 ? [next[0]!, next[1]!] : next[0] ?? null;
    const saved = await q.query('update giveaways set assignment=$2, updated_at=now() where id=$1 and ends_at > clock_timestamp()', [gid, assignmentJson(assignment)]);
    if (!saved.rowCount) throw new UserError('Розыгрыш окончен');
    await audit(q, actor, 'giveaway.assignment', 'giveaway:' + gid, { before: g.assignment, assignment });
  });
}

/** Вызывается под блокировкой розыгрыша. Проверка подписок попадает в очередь той же транзакцией. */
export async function queueDraw(q: Q, g: Giveaway, actor: number, drawNo: number, reason: string, automatic: boolean) {
  const id = (await q.query(`insert into draws (giveaway_id, draw_no, algorithm_version, reason, started_by, assignment, auto_publish_pending)
    values ($1,$2,$3,$4,$5,$6,$7) returning id`,
    [g.id, drawNo, algorithmVersion(g.assignment), reason.trim() || null, actor, assignmentJson(g.assignment), automatic])).rows[0].id as number;
  await enqueue(q, 'draw_step', { draw_id: id }, { priority: 5 });
  return id;
}

/** Начинает выбор победителей. Сам выбор идёт в фоне: сначала перепроверка всех подписок. */
export async function startDraw(db: Db, giveawayId: number, actor: number, reason: string): Promise<number> {
  return db.tx(async (q) => {
    const g = (await q.query<Giveaway>('select * from giveaways where id = $1 and deleted_at is null for update', [giveawayId])).rows[0];
    if (!g) throw new UserError('Розыгрыш не найден');
    if (g.status !== 'finished') throw new UserError('Сначала завершите розыгрыш: после этого начисления блокируются');
    const prev = (await q.query('select status, draw_no, auto_publish_pending from draws where giveaway_id = $1 order by draw_no', [giveawayId])).rows;
    if (prev.some((d) => d.status === 'verifying')) throw new UserError('Выбор победителей уже идёт');
    if (prev.some(d => d.auto_publish_pending)) throw new UserError('Дождитесь публикации итогов');
    const isRepeat = prev.some((d) => d.status === 'completed');
    if (isRepeat && (await q.query('select 1 from current_winners join prize_claims using (draw_id, place, user_id) where giveaway_id = $1 and delivered_at is not null limit 1', [giveawayId])).rowCount)
      throw new UserError('Часть призов уже выдана. Замените только нужных победителей или снимите отметки о выдаче');
    if (isRepeat && reason.trim().length < 5) throw new UserError('Для повторного выбора укажите причину');
    const id = await queueDraw(q, g, actor, (prev.at(-1)?.draw_no ?? 0) + 1, reason, false);
    await audit(q, actor, isRepeat ? 'draw.repeat' : 'draw.start', 'giveaway:' + giveawayId, { draw_id: id, reason });
    return id;
  });
}

export async function failDraw(db: Db, drawId: number, error: string) {
  await db.tx(async (q) => {
    const d = (await q.query(`update draws set status = 'failed', auto_publish_pending = false, error = $2 where id = $1 and status = 'verifying' returning giveaway_id`, [drawId, error])).rows[0];
    if (!d) return;
    await audit(q, null, 'draw.failed', 'giveaway:' + d.giveaway_id, { draw_id: drawId, error });
    await enqueue(q, 'admin_alert', { type: 'draw_failed', giveaway_id: d.giveaway_id, message: error }, { priority: 1 });
  });
}

/**
 * Один шаг: перепроверить пачку участников или, если проверены все, выбрать победителей.
 * Возвращает true, когда розыгрыш закончен. Прогресс хранится в БД (checked_at),
 * поэтому после перезапуска процесс продолжается с того же места.
 */
export async function drawStep(db: Db, api: Api, pacer: Pacer, drawId: number, batch = 100): Promise<boolean> {
  const d = await db.one('select * from draws where id = $1', [drawId]);
  if (!d || d.status !== 'verifying') return true;
  const todo = await db.rows(`select user_id from participants where giveaway_id = $1 and status = 'active'
    and (checked_at is null or checked_at < $2) order by user_id limit $3`, [d.giveaway_id, d.started_at, batch]);
  if (todo.length) {
    const channels = await getChannels(db, d.giveaway_id);
    try {
      let error: unknown;
      await mapLimit(todo, 20, async ({ user_id }) => {
        if (error) return;
        try {
          await pacer.wait();
          await refreshSubscription(db, api, d.giveaway_id, user_id, channels);
        } catch (e) { error = e; }
      });
      if (error) throw error;
    } catch (e) {
      if (e instanceof ChannelConfigError) { await failDraw(db, drawId, 'Не удалось проверить подписки: ' + e.message); return true; }
      throw e; // временный сбой: очередь повторит шаг
    }
    return false;
  }
  await finalizeDraw(db, drawId);
  return true;
}

export async function finalizeDraw(db: Db, drawId: number, seed = randomBytes(32).toString('hex')) {
  await db.tx(async (q) => {
    const gid = (await q.query('select giveaway_id from draws where id = $1', [drawId])).rows[0]?.giveaway_id;
    const g = (await q.query<Giveaway>('select * from giveaways where id = $1 for update', [gid])).rows[0]!;
    const d = (await q.query('select * from draws where id = $1 for update', [drawId])).rows[0];
    if (d.status !== 'verifying') return;
    // билеты берутся из реестра, а не из счётчика: реестр первичен
    const entries = (await q.query<Entry>(`select t.user_id, sum(t.amount)::int tickets from tickets t
      join participants p using (giveaway_id, user_id)
      where t.giveaway_id = $1 and t.active and p.status = 'active' group by t.user_id order by t.user_id`, [gid])).rows;
    const prizes = (await q.query('select id, place from prizes where giveaway_id = $1 order by place', [gid])).rows;
    if (!entries.length) {
      await q.query(`update draws set status = 'failed', auto_publish_pending = false, error = 'Нет участников с действующими билетами' where id = $1`, [drawId]);
      await audit(q, null, 'draw.failed', 'giveaway:' + gid, { draw_id: drawId, error: 'no entries' });
      await enqueue(q, 'admin_alert', { type: 'draw_failed', giveaway_id: gid, message: 'Нет участников с действующими билетами' }, { priority: 1 });
      return;
    }
    const winners = pickWinners({ seed, assignment: d.assignment, giveawayId: gid, drawNo: d.draw_no, entries, places: prizes.length, onePrizePerUser: g.one_prize_per_user });
    await q.query(`update draws set status = 'superseded' where giveaway_id = $1 and status = 'completed'`, [gid]);
    await q.query(`insert into draw_entries (draw_id, user_id, tickets) select $1, * from unnest($2::bigint[], $3::int[])`,
      [drawId, entries.map((e) => e.user_id), entries.map((e) => e.tickets)]);
    for (const w of winners) {
      await q.query('insert into winners (draw_id, giveaway_id, place, prize_id, user_id, tickets) values ($1,$2,$3,$4,$5,$6)',
        [drawId, gid, w.place, prizes[w.place - 1].id, w.user_id, w.tickets]);
    }
    await q.query(`update draws set status = 'completed', completed_at = now(), seed = $2, entries_hash = $3,
      total_tickets = $4, entries_count = $5, one_prize_per_user = $6 where id = $1`,
      [drawId, seed, hashEntries(entries), entries.reduce((s, e) => s + e.tickets, 0), entries.length, g.one_prize_per_user]);
    await q.query('update giveaways set results_published_at = null where id = $1', [gid]);
    await audit(q, null, 'draw.completed', 'giveaway:' + gid, { draw_id: drawId, winners });
    if (d.auto_publish_pending) {
      await enqueue(q, 'publish_results', { giveaway_id: gid, draw_id: drawId, actor: d.started_by }, { priority: 2, dedupe: 'publish:' + drawId });
    } else {
      await enqueue(q, 'admin_alert', { type: 'draw_done', giveaway_id: gid }, { priority: 1 });
    }
  });
}

/** Кому принадлежат призы сейчас, с учётом замен, и что с выдачей. */
export const currentWinners = async (db: Q, giveawayId: number) => (await db.query(`
  select w.place, w.user_id, w.tickets, w.replaced, p.title prize, p.description prize_description, u.username, u.first_name, u.last_name, u.bot_blocked,
         d.id draw_id, d.draw_no, d.entries_hash, d.entries_count, d.total_tickets, d.seed, pt.status participant_status,
         c.user_id is not null claim, c.deadline_at, c.responded_at, c.delivered_at
    from current_winners w join draws d on d.id = w.draw_id
    join prizes p on p.id = w.prize_id join users u on u.id = w.user_id
    left join participants pt on pt.giveaway_id = w.giveaway_id and pt.user_id = w.user_id
    left join prize_claims c on c.draw_id = w.draw_id and c.place = w.place and c.user_id = w.user_id
   where w.giveaway_id = $1 order by w.place`, [giveawayId])).rows;

/** Полный протокол для независимой проверки (scripts/verify-draw.ts). */
export async function drawProtocol(db: Db, drawId: number) {
  const d = await db.one('select * from draws where id = $1', [drawId]);
  if (!d || !d.seed) return null;
  return {
    algorithm_version: d.algorithm_version, assignment: d.assignment, giveaway_id: d.giveaway_id, draw_id: d.id, draw_no: d.draw_no, status: d.status,
    started_at: d.started_at, completed_at: d.completed_at, reason: d.reason, seed: d.seed, entries_hash: d.entries_hash,
    one_prize_per_user: d.one_prize_per_user, total_tickets: d.total_tickets,
    places: (await db.one('select count(*) n from prizes where giveaway_id = $1', [d.giveaway_id]))!.n,
    winners: await db.rows('select place, user_id, tickets from winners where draw_id = $1 order by place', [drawId]),
    replacements: await db.rows('select place, old_user_id, new_user_id, tickets, seed, excluded, entries_hash, reason, created_at from winner_replacements where draw_id = $1 order by id', [drawId]),
    entries: await db.rows('select user_id, tickets from draw_entries where draw_id = $1 order by user_id', [drawId]),
  };
}
