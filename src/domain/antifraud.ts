import type { Db } from '../db.js';
import { enqueue } from './jobs.js';
import type { Settings } from './settings.js';

/**
 * Поиск аномалий. Только помечает для ручной проверки, никого не блокирует.
 * Telegram ID обозначает аккаунт, а не человека, поэтому система не утверждает,
 * что за разными аккаунтами стоит одно лицо.
 */
export async function scanFraud(db: Db, s: Settings) {
  const log = (r: any, kind: string, sev: string, reason: string, details: object, dedupe: string) =>
    db.query('select log_suspicious($1,$2,$3,$4,$5,$6,$7)', [r.inviter_id, r.giveaway_id, kind, sev, reason, JSON.stringify(details), dedupe]);
  const hour = new Date().toISOString().slice(0, 13);
  const day = hour.slice(0, 10);

  for (const r of await db.rows(`select giveaway_id, inviter_id, count(*) n from referrals
      where created_at > now() - interval '10 minutes' group by 1, 2 having count(*) >= $1`, [s.burst_count])) {
    await log(r, 'invite_burst', 'medium', `Всплеск приглашений: ${r.n} за 10 минут`, { count: r.n }, `burst:${r.giveaway_id}:${r.inviter_id}:${hour}`);
  }
  // остальные признаки считаем только по тем, у кого недавно было движение
  for (const r of await db.rows(`
      select r.giveaway_id, r.inviter_id, count(*) n, count(*) filter (where u.username is null) no_name,
             count(*) filter (where r.status = 'revoked') revoked, count(*) filter (where r.confirmed_at is not null) was_confirmed
        from referrals r join users u on u.id = r.invitee_id join giveaways g on g.id = r.giveaway_id and g.status = 'active'
       where (r.giveaway_id, r.inviter_id) in (select giveaway_id, inviter_id from referrals
              where greatest(created_at, confirmed_at, revoked_at) > now() - interval '1 hour')
       group by 1, 2 having count(*) >= 15`)) {
    const noName = Math.round((r.no_name / r.n) * 100);
    const churn = r.was_confirmed >= 10 ? Math.round((r.revoked / r.was_confirmed) * 100) : 0;
    if (noName >= s.no_username_percent) await log(r, 'no_usernames', 'low', `${noName}% приглашённых без username`, { percent: noName, total: r.n }, `nouser:${r.giveaway_id}:${r.inviter_id}:${day}`);
    if (churn >= s.churn_percent) await log(r, 'invitee_churn', 'medium', `${churn}% приглашённых отписались после зачёта`, { percent: churn, total: r.was_confirmed }, `churn:${r.giveaway_id}:${r.inviter_id}:${day}`);
  }
  const mass = (await db.one(`select count(*) n from participants where created_at > now() - interval '10 minutes'`))!.n;
  if (mass >= s.mass_count) await enqueue(db, 'admin_alert', { type: 'mass', message: `${mass} регистраций за 10 минут` }, { dedupe: 'alert:mass:' + hour });
}
