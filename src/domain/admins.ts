import type { Db, Q } from '../db.js';
import { randomToken, sha256 } from '../util.js';
import { audit } from './audit.js';
import { UserError, type Admin } from './types.js';

export const getAdmin = async (db: Q, id: number) => (await db.query<Admin>('select * from admins where user_id = $1 and active', [id])).rows[0];

/** Владельцы из OWNER_IDS всегда имеют полный доступ: так панель нельзя «потерять». */
export async function ensureOwners(db: Db, ids: number[]) {
  for (const id of ids)
    await db.query(`insert into admins (user_id, name, role) values ($1, 'Владелец', 'owner')
      on conflict (user_id) do update set role = 'owner', active = true`, [id]);
}

/** Одноразовый вход: ссылка живёт 5 минут и срабатывает один раз. В БД только хэш. */
export async function createLoginToken(db: Db, adminId: number): Promise<string> {
  const t = randomToken();
  await db.query(`insert into admin_login_tokens (token_hash, admin_id, expires_at) values ($1,$2, now() + interval '5 minutes')`, [sha256(t), adminId]);
  return t;
}

export async function login(db: Db, token: string): Promise<string | null> {
  return db.tx(async (q) => {
    const r = (await q.query(`update admin_login_tokens t set used_at = now() from admins a
      where t.token_hash = $1 and t.used_at is null and t.expires_at > now() and a.user_id = t.admin_id and a.active returning t.admin_id`, [sha256(token)])).rows[0];
    if (!r) return null;
    const s = randomToken();
    await q.query(`insert into admin_sessions (token_hash, admin_id, csrf, expires_at) values ($1,$2,$3, now() + interval '12 hours')`, [sha256(s), r.admin_id, randomToken()]);
    await audit(q, r.admin_id, 'admin.login', 'admin:' + r.admin_id);
    return s;
  });
}

export const getSession = (db: Db, token: string) =>
  db.one<Admin & { csrf: string }>(`select a.*, s.csrf from admin_sessions s join admins a on a.user_id = s.admin_id
    where s.token_hash = $1 and s.expires_at > now() and a.active`, [sha256(token)]);
export const logout = (db: Db, token: string) => db.query('delete from admin_sessions where token_hash = $1', [sha256(token)]);

export async function saveAdmin(db: Db, actor: number, owners: number[], a: { user_id: number; name: string; role: 'owner' | 'admin'; permissions: string[]; active: boolean }) {
  if (owners.includes(a.user_id) && (a.role !== 'owner' || !a.active)) throw new UserError('Этот владелец задан в OWNER_IDS, его права меняются только там');
  if (a.user_id === actor && (a.role !== 'owner' || !a.active)) throw new UserError('Нельзя лишить прав самого себя');
  await db.tx(async (q) => {
    const before = (await q.query('select role, permissions, active from admins where user_id = $1', [a.user_id])).rows[0] ?? null;
    await q.query(`insert into admins (user_id, name, role, permissions, active, created_by) values ($1,$2,$3,$4,$5,$6)
      on conflict (user_id) do update set name=excluded.name, role=excluded.role, permissions=excluded.permissions, active=excluded.active`,
      [a.user_id, a.name, a.role, a.permissions, a.active, actor]);
    if (!a.active) await q.query('delete from admin_sessions where admin_id = $1', [a.user_id]);
    await audit(q, actor, 'admin.save', 'admin:' + a.user_id, { before, after: { role: a.role, permissions: a.permissions, active: a.active } });
  });
}
