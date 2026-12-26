import type { Q } from '../db.js';

export const audit = (q: Q, actor: number | null, action: string, target: string | null, details: object = {}) =>
  q.query('insert into audit_log (actor_id, action, target, details) values ($1,$2,$3,$4)', [actor, action, target, JSON.stringify(details)]);
