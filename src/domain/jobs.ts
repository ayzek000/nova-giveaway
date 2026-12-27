import type { Q } from '../db.js';

export interface Job { id: number; kind: string; payload: any; attempts: number; broadcast_id: number | null }

export const enqueue = (q: Q, kind: string, payload: object, o: { dedupe?: string; priority?: number } = {}) =>
  q.query(`insert into jobs (kind, payload, priority, dedupe_key) values ($1,$2,$3,$4) on conflict (dedupe_key) do nothing`,
    [kind, JSON.stringify(payload), o.priority ?? 10, o.dedupe ?? null]);

export async function claimJobs(q: Q, limit: number): Promise<Job[]> {
  const r = await q.query<Job & { priority: number }>(`
    update jobs set status = 'running', locked_at = now(), attempts = attempts + 1
     where id in (select id from jobs where status = 'queued' and run_at <= now()
                  order by priority, id limit $1 for update skip locked)
    returning id, kind, payload, attempts, broadcast_id, priority`, [limit]);
  return r.rows.sort((a, b) => a.priority - b.priority || a.id - b.id);
}

export const finishJob = (q: Q, id: number, status: 'done' | 'failed', error: string | null = null) =>
  q.query(`update jobs set status = $2, finished_at = now(), locked_at = null, last_error = $3 where id = $1`, [id, status, error]);

export const retryJob = (q: Q, id: number, delaySec: number, error: string, countAttempt = true) =>
  q.query(`update jobs set status = 'queued', locked_at = null, run_at = now() + make_interval(secs => $2),
             last_error = $3, attempts = attempts - $4 where id = $1`, [id, delaySec, error, countAttempt ? 0 : 1]);

/** Задачи, зависшие из-за падения процесса, возвращаются в очередь. */
export const requeueStuck = (q: Q) =>
  q.query(`update jobs set status = 'queued', locked_at = null where status = 'running' and locked_at < now() - interval '5 minutes'`);

/** Копия каждому владельцу. Ключ не даёт сделать вторую за тот же период. */
export const enqueueBackup = (q: Q, period: string) =>
  q.query(`insert into jobs (kind, payload, priority, dedupe_key) select 'backup', jsonb_build_object('user_id', user_id), 40, 'backup:' || $1::text || ':' || user_id
    from admins where active and role = 'owner' on conflict (dedupe_key) do nothing`, [period]);
