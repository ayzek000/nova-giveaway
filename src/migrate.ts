import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Db } from './db.js';

const DIR = fileURLToPath(new URL('../supabase/migrations/', import.meta.url));

/** Применяет новые миграции по порядку. Каждая в своей транзакции, параллельный запуск безопасен. */
export async function migrate(db: Db, log: (s: string) => void = () => {}) {
  const files = (await readdir(DIR)).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    await db.tx(async (q) => {
      await q.query('select pg_advisory_xact_lock(727001)');
      await q.query('create table if not exists app_migrations (name text primary key, applied_at timestamptz not null default now())');
      await q.query('alter table app_migrations enable row level security');
      if ((await q.query('select 1 from app_migrations where name = $1', [f])).rowCount) return;
      await q.query(await readFile(DIR + f, 'utf8'));
      await q.query('insert into app_migrations (name) values ($1)', [f]);
      log('применена миграция ' + f);
    });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const url = process.env.DATABASE_URL;
  if (!url || !/^postgres(ql)?:\/\//.test(url) || !URL.canParse(url)) { console.error('DATABASE_URL не задан или записан неверно: строка должна начинаться с postgresql://'); process.exit(1); }
  const db = new Db({ url, ssl: (process.env.DATABASE_SSL as any) || 'require', ca: process.env.DATABASE_CA || undefined, max: 2 });
  await migrate(db, console.log);
  console.log('База данных готова');
  await db.close();
}
