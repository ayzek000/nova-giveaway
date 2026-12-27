import { Api, GrammyError } from 'grammy';
import { pino } from 'pino';
import { createBot } from '../src/bot/bot.js';
import { loadTexts } from '../src/bot/templates.js';
import type { Config } from '../src/config.js';
import { Db } from '../src/db.js';
import { ensureOwners } from '../src/domain/admins.js';
import { saveGiveaway, giveawayAction, type GiveawayInput } from '../src/domain/giveaways.js';
import { migrate } from '../src/migrate.js';
import { Worker } from '../src/worker/worker.js';

export const OWNER = 900, CHANNEL = -1001234567890;
export const cfg: Config = {
  BOT_TOKEN: '123456:' + 'A'.repeat(35), DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5544/nova_test', DATABASE_SSL: 'off',
  DATABASE_CA: undefined, DATABASE_POOL: 20, TELEGRAM_API_ROOT: 'https://api.telegram.org', OWNER_IDS: [OWNER], PUBLIC_URL: 'https://panel.test', BOT_MODE: 'webhook', WEBHOOK_SECRET: 'secret_secret_secret',
  TIMEZONE: 'Asia/Tashkent', PORT: 0, HOST: '127.0.0.1', TRUST_PROXY: false, LOG_LEVEL: 'silent',
};
const botInfo: any = { id: 123456, is_bot: true, first_name: 'Nova', username: 'NovaGiveawayBot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false, has_main_web_app: false };

/** Поддельный Telegram: помнит подписчиков и отправленные сообщения. */
export class FakeTelegram {
  members = new Set<number>();
  sent: { method: string; chat: number; text: string; kb: any }[] = [];
  fail: ((method: string, p: any) => { code: number; description: string; retry_after?: number } | undefined) | undefined;
  calls = 0;
  install(api: Api) {
    api.config.use((async (_prev: any, method: string, p: any) => {
      this.calls++;
      const f = this.fail?.(method, p);
      if (f) return { ok: false, error_code: f.code, description: f.description, parameters: f.retry_after ? { retry_after: f.retry_after } : {} };
      let result: any = true;
      if (method === 'getChatMember') result = p.user_id === botInfo.id ? { status: 'administrator', user: { id: p.user_id } } : { status: this.members.has(p.user_id) ? 'member' : 'left', user: { id: p.user_id } };
      else if (method === 'getChat') result = { id: CHANNEL, type: 'channel', title: 'Nova Donat', username: 'novadonat' };
      else if (/^(send|editMessageText)/.test(method)) { this.sent.push({ method, chat: p.chat_id, text: p.text ?? p.caption ?? '', kb: p.reply_markup }); result = { message_id: 1, date: 0, chat: { id: p.chat_id, type: 'private' }, photo: [{ file_id: 'FILE_ID_FILE_ID_FILE_ID' }] }; }
      return { ok: true, result };
    }) as any);
    return api;
  }
  to(id: number) { return this.sent.filter((s) => s.chat === id); }
  last(id: number) { return this.to(id).at(-1)!; }
}

export async function setup() {
  const db = new Db({ url: cfg.DATABASE_URL, ssl: 'off', max: 20 });
  if (!/test/.test(new URL(cfg.DATABASE_URL).pathname)) throw new Error('тесты очищают базу: имя должно содержать test');
  await db.query('drop schema public cascade; create schema public');
  await migrate(db);
  await ensureOwners(db, [OWNER]);
  await loadTexts(db);
  const tg = new FakeTelegram(), log = pino({ level: process.env.TEST_LOG ?? 'silent' });
  const bot = createBot(cfg, db, log, botInfo);
  tg.install(bot.api);
  const worker = new Worker(db, tg.install(new Api(cfg.BOT_TOKEN)), cfg, log, { messages: 1e6, checks: 1e6 });
  let upd = 1000;
  const user = (id: number) => ({ id, is_bot: false, first_name: 'U' + id, username: 'user' + id });
  const chat = (id: number) => ({ id, type: 'private' as const, first_name: 'U' + id });
  const h = {
    db, tg, bot, worker, log, user,
    msg: (id: number, text: string) => ({ update_id: upd++, message: { message_id: upd, date: 1, chat: chat(id), from: user(id), text, ...(text.startsWith('/') ? { entities: [{ type: 'bot_command' as const, offset: 0, length: text.split(' ')[0]!.length }] } : {}) } }) as any,
    start: (id: number, code = '') => bot.handleUpdate(h.msg(id, ('/start ' + code).trim())),
    press: (id: number, data: string) => bot.handleUpdate({ update_id: upd++, callback_query: { id: String(upd), chat_instance: '1', from: user(id), data, message: { message_id: 1, date: 1, chat: chat(id), text: 'x' } } } as any),
    membership: (id: number, member: boolean) => {
      if (member) tg.members.add(id); else tg.members.delete(id);
      return bot.handleUpdate({ update_id: upd++, chat_member: { chat: { id: CHANNEL, type: 'channel', title: 'Nova Donat' }, from: user(id), date: 1, old_chat_member: { status: 'left', user: user(id) }, new_chat_member: { status: member ? 'member' : 'left', user: user(id) } } } as any);
    },
    /** Регистрация с подпиской, как в жизни: старт, подписка, проверка. */
    join: async (id: number, gid: number, code = '') => { await h.start(id, code); tg.members.add(id); await h.press(id, 'c:' + gid); },
    code: async (gid: number, id: number) => (await db.one('select code from referral_links where giveaway_id=$1 and user_id=$2', [gid, id]))!.code as string,
    p: async (gid: number, id: number) => (await db.one('select * from participants where giveaway_id=$1 and user_id=$2', [gid, id]))!,
    giveaway: async (o: Partial<GiveawayInput> = {}, launch = true) => {
      const t = (d: number) => new Intl.DateTimeFormat('sv-SE', { timeZone: cfg.TIMEZONE, dateStyle: 'short', timeStyle: 'short' }).format(new Date(Date.now() + d * 864e5)).replace(' ', 'T');
      const id = await saveGiveaway(db, bot.api, botInfo.id, cfg.TIMEZONE, OWNER, null, { title: 'Тест', description: '', rules: '', banner: null, starts_at: t(-1), ends_at: t(7), channels: ['@novadonat'], prizes: [{ title: 'Приз 1', description: '' }, { title: 'Приз 2', description: '' }], base_tickets: 1, tickets_per_referral: 1, bonus_every: 0, bonus_tickets: 0, one_prize_per_user: true, referral_new_users_only: true, referral_new_subs_only: true, block_subscribed: true, claim_hours: 48, ...o });
      if (launch) await giveawayAction(db, OWNER, id, 'launch');
      return id;
    },
    /** Инварианты: счётчики участников обязаны совпадать с реестрами. */
    consistent: async () => (await db.rows(`select p.giveaway_id, p.user_id from participants p
      where p.tickets <> (select coalesce(sum(amount),0) from tickets t where t.giveaway_id=p.giveaway_id and t.user_id=p.user_id and t.active)
         or p.confirmed_referrals <> (select count(*) from referrals r where r.giveaway_id=p.giveaway_id and r.inviter_id=p.user_id and r.status='confirmed')`)).length === 0,
  };
  return h;
}
export type H = Awaited<ReturnType<typeof setup>>;
export { GrammyError };
