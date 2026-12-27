import type { Db } from '../db.js';
import { audit } from './audit.js';
import { UserError } from './types.js';

/** Розыгрыши, где решение ещё на что-то влияет: победители не выбраны. */
const OPEN = `g.deleted_at is null and (g.status = 'active' or (g.status = 'finished'
  and not exists (select 1 from draws d where d.giveaway_id = g.id and d.status in ('completed','verifying'))))`;

export async function ban(db: Db, actor: number, userId: number, raw: string) {
  const reason = raw.trim();
  if (reason.length < 3 || reason.length > 300) throw new UserError('Укажите причину: от 3 до 300 символов');
  await db.tx(async (q) => {
    const r = await q.query('update users set banned_at = now(), ban_reason = $2 where id = $1 and banned_at is null', [userId, reason]);
    if (!r.rowCount) throw new UserError('Участник не найден или уже в чёрном списке');
    await q.query(`select moderate_participant(p.giveaway_id, p.user_id, 'disqualified', $2, null, $3) from participants p
      join giveaways g on g.id = p.giveaway_id where p.user_id = $1 and p.moderation <> 'disqualified' and ${OPEN}`, [userId, reason, actor]);
    await audit(q, actor, 'user.ban', 'user:' + userId, { reason });
  });
}

/** Возвращает участие только там, где его снял сам чёрный список. */
export async function unban(db: Db, actor: number, userId: number) {
  await db.tx(async (q) => {
    const u = (await q.query('select ban_reason from users where id = $1 and banned_at is not null for update', [userId])).rows[0];
    if (!u) throw new UserError('Участника нет в чёрном списке');
    await q.query('update users set banned_at = null, ban_reason = null where id = $1', [userId]);
    await q.query(`select moderate_participant(p.giveaway_id, p.user_id, 'none', 'Исключён из чёрного списка', null, $3) from participants p
      join giveaways g on g.id = p.giveaway_id where p.user_id = $1 and p.moderation = 'disqualified' and p.moderation_reason = $2 and ${OPEN}`, [userId, u.ban_reason, actor]);
    await audit(q, actor, 'user.unban', 'user:' + userId);
  });
}

/** Одно решение для нескольких участников. По одному: общая транзакция могла бы заблокировать регистрацию. */
export async function moderateMany(db: Db, actor: number, giveawayId: number, ids: number[], moderation: string, raw: string): Promise<number> {
  const reason = raw.trim();
  if (!['none', 'restricted', 'disqualified'].includes(moderation)) throw new UserError('Неизвестное действие');
  if (!reason) throw new UserError('Укажите причину');
  if (!ids.length) throw new UserError('Отметьте галочками хотя бы одного участника');
  const rows = await db.rows('select user_id from participants where giveaway_id = $1 and user_id = any($2::bigint[]) and moderation <> $3 order by user_id', [giveawayId, ids.slice(0, 200), moderation]);
  for (const r of rows) await db.query('select moderate_participant($1,$2,$3,$4,null,$5)', [giveawayId, r.user_id, moderation, reason, actor]);
  return rows.length;
}
