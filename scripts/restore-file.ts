// Восстановление из файла, который бот прислал в Telegram: npm run restore -- nova-2026-12-27.jsonl.gz
// Пишет в базу из DATABASE_URL. База должна быть новой: непустую скрипт не тронет.
import { readFileSync } from 'node:fs';
import { Db } from '../src/db.js';
import { restoreBackup } from '../src/domain/backup.js';
import { migrate } from '../src/migrate.js';

const file = process.argv[2], url = process.env.DATABASE_URL;
if (!file) { console.error('Укажите файл копии'); process.exit(2); }
if (!url || !URL.canParse(url)) { console.error('DATABASE_URL не задан или записан неверно'); process.exit(2); }
const db = new Db({ url, ssl: (process.env.DATABASE_SSL as any) || 'require', ca: process.env.DATABASE_CA || undefined, max: 2 });
try {
  await migrate(db, console.log);
  const r = await restoreBackup(db, readFileSync(file));
  console.log(`Восстановлено. Копия от ${r.created_at}: пользователей ${r.counts.users}, розыгрышей ${r.counts.giveaways}, билетных записей ${r.counts.tickets}`);
} catch (e: any) { console.error('Не восстановлено: ' + e.message); process.exitCode = 1; }
await db.close();
