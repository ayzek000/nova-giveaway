import { timingSafeEqual } from 'node:crypto';
import Fastify, { LogController, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import type { Bot } from 'grammy';
import type { Logger } from 'pino';
import type { Config } from '../config.js';
import type { Db } from '../db.js';
import { safeHandle } from '../bot/bot.js';
import { getSession, login, logout } from '../domain/admins.js';
import { can, UserError, type Admin, type Permission } from '../domain/types.js';
import { html, layout, type Raw } from './html.js';
import { CLIENT_JS } from './client.js';
import { pages } from './pages.js';

declare module 'fastify' { interface FastifyRequest { admin: Admin & { csrf: string } } }

export interface Ctx {
  cfg: Config; db: Db; bot: Bot;
  view(req: FastifyRequest, reply: FastifyReply, title: string, body: Raw, o?: { refresh?: number | undefined; err?: string; status?: number }): FastifyReply;
  done(reply: FastifyReply, to: string, message: string, err?: boolean): FastifyReply;
  need(req: FastifyRequest, p: Permission | 'owner'): void;
}
class Forbidden extends Error {}

const nav = (a: Admin) => [
  { href: '/', label: 'Обзор' }, { href: '/giveaways', label: 'Розыгрыши' }, { href: '/users', label: 'Участники' }, { href: '/suspicious', label: 'Проверка' },
  ...(can(a, 'broadcast') ? [{ href: '/broadcasts', label: 'Рассылки' }] : []),
  { href: '/status', label: 'Состояние' },
  ...(a.role === 'owner' ? [{ href: '/admins', label: 'Администраторы' }, { href: '/texts', label: 'Тексты бота' }, { href: '/audit', label: 'Журнал' }, { href: '/settings', label: 'Настройки' }] : []),
];
const safeEqual = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export async function createServer(cfg: Config, db: Db, bot: Bot, log: Logger) {
  const app = Fastify({ loggerInstance: log as any, trustProxy: cfg.TRUST_PROXY, bodyLimit: 1024 * 1024, logController: new LogController({ disableRequestLogging: true }) /* в адресах /login есть токены */ });
  const secure = cfg.PUBLIC_URL.startsWith('https://');
  await app.register(cookie);
  await app.register(formbody);
  await app.register(multipart, { attachFieldsToBody: 'keyValues', limits: { fileSize: 10 * 1024 * 1024, files: 1 } });
  await app.register(rateLimit, { max: 300, timeWindow: '1 minute', allowList: (req) => req.url === '/webhook' || req.url === '/health' });

  app.addHook('onSend', async (_req, reply) => {
    reply.headers({
      'content-security-policy': "default-src 'none'; script-src 'self'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store',
      ...(secure ? { 'strict-transport-security': 'max-age=31536000' } : {}),
    });
  });

  app.get('/health', async (_req, reply) => {
    try { await db.query('select 1'); return { ok: true }; } catch { return reply.code(503).send({ ok: false }); }
  });

  app.get('/panel.js', async (_req, reply) => reply.type('text/javascript; charset=utf-8').send(CLIENT_JS));

  // ─── Telegram webhook: подлинность по секрету, повтор по update_id ───
  app.post('/webhook', async (req, reply) => {
    if (cfg.BOT_MODE !== 'webhook' || !safeEqual(String(req.headers['x-telegram-bot-api-secret-token'] ?? ''), cfg.WEBHOOK_SECRET!)) return reply.code(401).send();
    const upd = req.body as any;
    if (!Number.isSafeInteger(upd?.update_id)) return reply.code(400).send();
    // берём обновление, если оно новое либо прошлая попытка сорвалась; после трёх неудач отпускаем
    const claim = await db.one(`insert into processed_updates (update_id) values ($1)
      on conflict (update_id) do update set attempts = processed_updates.attempts + 1, created_at = now()
        where not processed_updates.done and processed_updates.created_at < now() - interval '60 seconds' returning attempts`, [upd.update_id]);
    if (!claim) return { ok: true };
    try {
      const uid = (upd.message ?? upd.callback_query ?? upd.my_chat_member)?.from?.id;
      await safeHandle(db, log, uid, () => bot.handleUpdate(upd));
      await db.query('update processed_updates set done = true where update_id = $1', [upd.update_id]);
      return { ok: true };
    } catch {
      await db.query(`update processed_updates set done = attempts >= 3, created_at = now() - interval '61 seconds' where update_id = $1`, [upd.update_id]).catch(() => {});
      return claim.attempts >= 3 ? { ok: true } : reply.code(500).send();
    }
  });

  // ─── вход ───
  const loginLimit = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };
  const loginPage = (token: string, err?: string) => layout({ title: 'Вход', ...(err ? { flash: { err } } : {}), body: html`<div class="card login"><h1>Nova Giveaway</h1>
    ${token && !err ? html`<p>Вход в панель управления.</p><form method="post" action="/login"><input type="hidden" name="token" value="${token}"><button>Войти</button></form>`
      : html`<p>Отправьте боту команду <code>/admin</code>: он пришлёт одноразовую ссылку для входа.</p>`}</div>` });
  // GET только показывает кнопку: предпросмотр ссылки не сожжёт одноразовый токен
  app.get('/login', loginLimit, async (req, reply) => reply.type('text/html').send(loginPage(String((req.query as any).token ?? ''))));
  app.post('/login', loginLimit, async (req, reply) => {
    const s = await login(db, String((req.body as any)?.token ?? ''));
    if (!s) return reply.code(401).type('text/html').send(loginPage('', 'Ссылка устарела или уже использована'));
    return reply.setCookie('sid', s, { httpOnly: true, sameSite: 'lax', secure, path: '/', maxAge: 12 * 3600 }).redirect('/', 303);
  });

  // ─── панель ───
  await app.register(async (panel) => {
    panel.addHook('preHandler', async (req, reply) => {
      const s = req.cookies.sid ? await getSession(db, req.cookies.sid) : undefined;
      if (!s) return reply.redirect('/login', 303);
      req.admin = s;
      if (req.method !== 'GET' && !safeEqual(String((req.body as any)?._csrf ?? ''), s.csrf)) throw new Forbidden('Сессия формы устарела, обновите страницу');
    });
    const ctx: Ctx = {
      cfg, db, bot,
      view(req, reply, title, body, o = {}) {
        let flash: any;
        if (req.cookies.flash) { try { flash = JSON.parse(req.cookies.flash); } catch { /* чужая кука */ } reply.clearCookie('flash', { path: '/' }); }
        if (o.err) flash = { err: o.err };
        return reply.code(o.status ?? 200).type('text/html').send(layout({ title, body, nav: nav(req.admin), path: req.url, csrf: req.admin.csrf, flash, ...(o.refresh ? { refresh: o.refresh } : {}) }));
      },
      done: (reply, to, message, err = false) => reply.setCookie('flash', JSON.stringify(err ? { err: message.slice(0, 500) } : { ok: message.slice(0, 500) }), { path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: 30 }).redirect(to, 303),
      need(req, p) { if (p === 'owner' ? req.admin.role !== 'owner' : !can(req.admin, p)) throw new Forbidden('Недостаточно прав'); },
    };
    panel.setErrorHandler(async (e: any, req, reply) => {
      const status = e instanceof Forbidden ? 403 : e instanceof UserError ? 400 : e.statusCode && e.statusCode < 500 ? e.statusCode : 500;
      if (status === 500) log.error({ err: e?.message, stack: e?.stack, url: req.url }, 'ошибка панели');
      const text = status === 500 ? 'Внутренняя ошибка. Подробности в журнале сервера.' : e.code === 'FST_REQ_FILE_TOO_LARGE' ? 'Файл больше 10 МБ' : e.message;
      if (!req.admin) return reply.code(status).type('text/html').send(layout({ title: 'Ошибка', flash: { err: text }, body: html`` }));
      if (e instanceof UserError && req.method === 'POST') return ctx.done(reply, backTo(req), text, true);
      return ctx.view(req, reply, 'Ошибка', html`<a href="/">На главную</a>`, { err: text, status });
    });
    panel.post('/logout', async (req, reply) => { await logout(db, req.cookies.sid!); return reply.clearCookie('sid', { path: '/' }).redirect('/login', 303); });
    pages(panel, ctx);
  });
  return app;
}

/** Страница, с которой пришла форма: /giveaways/5/draw -> /giveaways/5 */
const backTo = (req: FastifyRequest) => req.url.match(/^\/(?:giveaways\/\d+\/participants|(?:users|giveaways)\/\d+)/)?.[0] ?? '/' + (req.url.split('/')[1] ?? '').replace(/[^a-z]/g, '');
