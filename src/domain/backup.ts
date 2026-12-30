import { createGzip, gunzipSync } from 'node:zlib';
import type { Db, Q } from '../db.js';

const FORMAT = 'nova-backup-1';
/**
 * Порядок важен для внешних ключей. Не копируются входы администраторов (секреты)
 * и очередь отправки: после восстановления старые сообщения не должны уйти второй раз.
 */
const TABLES = ['users', 'admins', 'giveaways', 'giveaway_channels', 'prizes', 'participants', 'referral_links', 'referrals', 'tickets', 'subscriptions',
  'ad_links', 'draws', 'draw_entries', 'winners', 'winner_replacements', 'prize_claims', 'audit_log', 'suspicious_events', 'broadcasts', 'settings'];
export const NOT_COPIED = ['admin_login_tokens', 'admin_sessions', 'jobs', 'processed_updates', 'app_migrations'];
const BATCH = 2000;

const columns = async (q: Q, table: string) => (await q.query(`select column_name c from information_schema.columns
  where table_schema = 'public' and table_name = $1 and is_generated = 'NEVER' order by ordinal_position`, [table])).rows.map((r) => r.c as string);

/** Снимок всех данных на один момент времени: сжатый текст, по строке JSON на запись. */
export async function createBackup(db: Db): Promise<{ file: Buffer; counts: Record<string, number> }> {
  const gz = createGzip(), chunks: Buffer[] = [];
  const done = new Promise<void>((ok, bad) => { gz.on('data', (c) => chunks.push(c)); gz.on('end', ok); gz.on('error', bad); });
  const write = (s: string) => gz.write(s) ? undefined : new Promise<void>((r) => gz.once('drain', r));
  const counts = await db.tx(async (q) => {
    await q.query('set transaction isolation level repeatable read, read only');
    const counts: Record<string, number> = {}, cols: Record<string, string[]> = {};
    for (const t of TABLES) { counts[t] = (await q.query(`select count(*) n from ${t}`)).rows[0].n; cols[t] = await columns(q, t); }
    await write(JSON.stringify({ format: FORMAT, created_at: new Date().toISOString(), counts, columns: cols }) + '\n');
    for (const t of TABLES) {
      await q.query(`declare c no scroll cursor for select row_to_json(x)::text j from (select ${cols[t]!.join(',')} from ${t}) x`);
      for (;;) {
        const rows = (await q.query(`fetch ${BATCH} from c`)).rows;
        if (!rows.length) break;
        await write(rows.map((r) => t + '\t' + r.j + '\n').join(''));
      }
      await q.query('close c');
    }
    return counts;
  });
  gz.end();
  await done;
  return { file: Buffer.concat(chunks), counts };
}

/** Восстанавливает копию в подготовленную (миграции применены), но пустую базу. Всё или ничего. */
export async function restoreBackup(db: Db, file: Buffer): Promise<{ created_at: string; counts: Record<string, number> }> {
  const lines = gunzipSync(file).toString('utf8').split('\n');
  const meta = JSON.parse(lines[0]!);
  if (meta.format !== FORMAT) throw new Error('Это не резервная копия Nova Giveaway');
  const data = new Map<string, string[]>(TABLES.map((t) => [t, []]));
  for (const l of lines.slice(1)) {
    if (!l) continue;
    const i = l.indexOf('\t'), rows = data.get(l.slice(0, i));
    if (!rows) throw new Error('Неизвестная таблица в копии: ' + l.slice(0, i));
    rows.push(l.slice(i + 1));
  }
  await db.tx(async (q) => {
    await q.query(`set local nova.restore = 'on'`);
    for (const t of TABLES) if ((await q.query(`select 1 from ${t} limit 1`)).rowCount) throw new Error(`База не пустая (таблица ${t}). Восстановление возможно только в новую базу`);
    for (const t of TABLES) {
      const rows = data.get(t)!, saved: string[] = meta.columns[t] ?? [];
      if (rows.length !== (meta.counts[t] ?? 0)) throw new Error(`Копия повреждена: таблица ${t}`);
      const now = new Set(await columns(q, t));
      const extra = saved.filter((c) => !now.has(c));
      if (extra.length) throw new Error(`Копия сделана более новой версией программы (${t}: ${extra.join(', ')})`);
      const list = saved.map((c) => `"${c}"`).join(',');
      // пригласивший может идти в списке позже приглашённого, поэтому ссылка ставится вторым шагом
      const values = t === 'users' ? saved.map((c) => c === 'first_inviter_id' ? 'null' : `"${c}"`).join(',') : list;
      for (let i = 0; i < rows.length; i += BATCH)
        await q.query(`insert into ${t} (${list}) overriding system value select ${values} from json_populate_recordset(null::${t}, $1::json)`, [`[${rows.slice(i, i + BATCH).join(',')}]`]);
      if (t === 'users') for (let i = 0; i < rows.length; i += BATCH)
        await q.query(`update users u set first_inviter_id = r.first_inviter_id from json_populate_recordset(null::users, $1::json) r where r.id = u.id and r.first_inviter_id is not null`, [`[${rows.slice(i, i + BATCH).join(',')}]`]);
      if ((await q.query(`select 1 from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = 'id' and is_identity = 'YES'`, [t])).rowCount)
        await q.query(`select setval(pg_get_serial_sequence($1, 'id'), greatest((select max(id) from ${t}), 1), exists (select 1 from ${t}))`, [t]);
    }
    // очереди в копии нет, поэтому незаконченное закрываем: его можно запустить заново из панели
    await q.query(`update draws set status = 'failed', error = 'Прервано: база восстановлена из копии' where status = 'verifying'`);
    await q.query('update draws set auto_publish_pending = false where auto_publish_pending');
    await q.query('update giveaways set auto_results_by = null where auto_results_by is not null');
    await q.query(`update broadcasts set status = 'cancelled' where status = 'sending'`);
  });
  return { created_at: meta.created_at, counts: meta.counts };
}
