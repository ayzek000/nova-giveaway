import type { User } from 'grammy/types';
import type { Db } from '../db.js';
import { newRefCode } from '../util.js';
import type { Participant } from './types.js';

export interface RegisterResult { result: 'created' | 'exists' | 'closed' | 'no_giveaway'; giveaway_id?: number }

export async function register(db: Db, u: User, o: { code?: string | null; source?: string | null; giveawayId?: number | null }): Promise<RegisterResult> {
  return (await db.one('select register_participant($1,$2,$3,$4,$5,$6,$7,$8,$9) r',
    [u.id, u.username ?? null, u.first_name ?? null, u.last_name ?? null, u.language_code ?? null,
      o.source ?? null, o.code ?? null, o.giveawayId ?? null, newRefCode()]))!.r;
}

export const getParticipant = (db: Db, gid: number, uid: number) =>
  db.one<Participant & { code: string }>(`select p.*, l.code from participants p join referral_links l using (giveaway_id, user_id)
    where p.giveaway_id = $1 and p.user_id = $2`, [gid, uid]);

/** Человек сам пришёл из поста в канале или по рекламной ссылке: запрет касался только ссылки друга. */
export const liftBar = (db: Db, gid: number, uid: number) =>
  db.query('update participants set barred = false where giveaway_id = $1 and user_id = $2 and barred', [gid, uid]);

/** Место в рейтинге: по числу приглашений, при равенстве выше тот, кто набрал раньше. */
export async function getRank(db: Db, gid: number, uid: number): Promise<number | null> {
  return (await db.one(`select case when me.status = 'active' then 1 + (select count(*) from participants p
      where p.giveaway_id = $1 and p.status = 'active' and (p.confirmed_referrals > me.confirmed_referrals
        or (p.confirmed_referrals = me.confirmed_referrals and (p.last_referral_at, p.user_id) < (me.last_referral_at, me.user_id)))) end r
    from participants me where me.giveaway_id = $1 and me.user_id = $2`, [gid, uid]))?.r ?? null;
}

export async function leaderboard(db: Db, gid: number, page: number, size: number) {
  const total = (await db.one(`select count(*) n from participants where giveaway_id = $1 and status = 'active'`, [gid]))!.n as number;
  const pages = Math.max(1, Math.ceil(total / size));
  const p = Math.min(Math.max(0, page), pages - 1);
  const rows = await db.rows(`select p.user_id, p.confirmed_referrals, u.username, u.first_name, u.last_name
    from participants p join users u on u.id = p.user_id where p.giveaway_id = $1 and p.status = 'active'
    order by p.confirmed_referrals desc, p.last_referral_at, p.user_id limit $2 offset $3`, [gid, size, p * size]);
  return { total, pages, page: p, rows: rows.map((r, i) => ({ ...r, rank: p * size + i + 1 })) as any[] };
}

export async function referralStats(db: Db, gid: number, uid: number) {
  return (await db.one(`select count(*) filter (where status <> 'rejected') total,
      count(*) filter (where status = 'confirmed') confirmed,
      count(*) filter (where status = 'pending') pending,
      count(*) filter (where status = 'revoked') revoked,
      count(*) filter (where status = 'rejected') rejected
    from referrals where giveaway_id = $1 and inviter_id = $2`, [gid, uid])) as
    { total: number; confirmed: number; pending: number; revoked: number; rejected: number };
}

/** Одно напоминание тем, кто открыл бота, но так и не подписался. */
export const nudgePending = (db: Db, hours: number) =>
  db.query(`with due as (update participants p set nudged_at = now() from giveaways g, users u
      where g.id = p.giveaway_id and u.id = p.user_id and is_accepting(g) and not u.bot_blocked
        and p.status = 'pending' and not p.barred and p.nudged_at is null and p.created_at <= now() - make_interval(hours => $1)
      returning p.giveaway_id, p.user_id)
    insert into jobs (kind, payload, priority) select 'notify', jsonb_build_object('type','nudge','user_id',user_id,'giveaway_id',giveaway_id), 50 from due`, [hours]);
