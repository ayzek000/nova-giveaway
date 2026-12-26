import { run, sequentialize, type RunnerHandle } from '@grammyjs/runner';
import { Api, Bot } from 'grammy';
import { pino } from 'pino';
import { ALLOWED_UPDATES, createBot, safeHandle } from './bot/bot.js';
import { loadConfig } from './config.js';
import { Db } from './db.js';
import { ensureOwners } from './domain/admins.js';
import { createServer } from './web/server.js';
import { Worker } from './worker/worker.js';

let cfg;
try { cfg = loadConfig(); } catch (e: any) { console.error(e.message); process.exit(1); }
const log = pino({ level: cfg.LOG_LEVEL, redact: ['token', '*.token'] });
const db = new Db({ url: cfg.DATABASE_URL, ssl: cfg.DATABASE_SSL, ca: cfg.DATABASE_CA, max: cfg.DATABASE_POOL });

await db.query('select 1 from app_migrations limit 1').catch((e) => {
  log.fatal({ err: e.message }, 'База недоступна или не подготовлена. Проверьте DATABASE_URL и выполните npm run migrate');
  process.exit(1);
});
await ensureOwners(db, cfg.OWNER_IDS);

const bot = createBot(cfg, db, log);
await bot.init();
await bot.api.setMyCommands([{ command: 'start', description: 'Участвовать в розыгрыше' }, { command: 'menu', description: 'Меню' }]);

const app = await createServer(cfg, db, bot, log);
await app.listen({ port: cfg.PORT, host: cfg.HOST });

let runner: RunnerHandle | undefined;
if (cfg.BOT_MODE === 'webhook') {
  await bot.api.setWebhook(cfg.PUBLIC_URL + '/webhook', { secret_token: cfg.WEBHOOK_SECRET!, allowed_updates: ALLOWED_UPDATES, max_connections: 100 });
} else {
  await bot.api.deleteWebhook();
  const outer = new Bot(cfg.BOT_TOKEN, { botInfo: bot.botInfo, client: { apiRoot: cfg.TELEGRAM_API_ROOT } });
  outer.use(sequentialize((ctx) => ctx.from?.id.toString()));
  outer.use((ctx) => safeHandle(db, log, ctx.from?.id, () => bot.handleUpdate(ctx.update)).catch(() => { /* уже в журнале */ }));
  runner = run(outer, { runner: { fetch: { allowed_updates: ALLOWED_UPDATES } }, sink: { concurrency: 200 } });
}
const worker = new Worker(db, new Api(cfg.BOT_TOKEN, { apiRoot: cfg.TELEGRAM_API_ROOT }), cfg, log);
worker.start();
log.info({ bot: bot.botInfo.username, mode: cfg.BOT_MODE, panel: cfg.PUBLIC_URL }, 'Nova Giveaway запущен');

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'остановка');
  setTimeout(() => process.exit(1), 25_000).unref();
  await runner?.stop();
  await app.close();
  await worker.stop();
  await db.close();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (e: any) => log.error({ err: e?.message ?? String(e) }, 'необработанная ошибка'));
