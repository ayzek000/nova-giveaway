import { Bot, GrammyError, InlineKeyboard, type Context } from 'grammy';
import { autoRetry } from '@grammyjs/auto-retry';
import type { BotConfig } from 'grammy';
import type { Logger } from 'pino';
import type { Config } from '../config.js';
import type { Db } from '../db.js';
import { createLoginToken, getAdmin } from '../domain/admins.js';
import { findAd } from '../domain/ads.js';
import { currentWinners } from '../domain/draw.js';
import { activeGiveaways, getGiveaway, getPrizes, isAccepting } from '../domain/giveaways.js';
import { enqueue } from '../domain/jobs.js';
import { getContact } from '../domain/settings.js';
import { respond } from '../domain/prizes.js';
import { getParticipant, liftBar, referralStats, register } from '../domain/participants.js';
import { noteEntry, alertChannelProblem, applySubscription, ChannelConfigError, getChannels, isMember, refreshSubscription, saveSubscription } from '../domain/subscriptions.js';
import type { Giveaway } from '../domain/types.js';
import { esc, RateLimiter } from '../util.js';
import { t } from './templates.js';
import * as T from './texts.js';

export const ALLOWED_UPDATES = ['message', 'callback_query', 'chat_member', 'my_chat_member'] as const;
type P = NonNullable<Awaited<ReturnType<typeof getParticipant>>>;

export function createBot(cfg: Config, db: Db, log: Logger, botInfo?: NonNullable<BotConfig<Context>['botInfo']>) {
  const bot = new Bot(cfg.BOT_TOKEN, { client: { apiRoot: cfg.TELEGRAM_API_ROOT }, ...(botInfo ? { botInfo } : {}) });
  bot.api.config.use(autoRetry({ maxRetryAttempts: 2, maxDelaySeconds: 10 }));
  const actions = new RateLimiter(20, 10_000);
  const checks = new RateLimiter(3, 10_000);
  const tz = cfg.TIMEZONE;

  async function render(ctx: Context, text: string, kb: InlineKeyboard, banner?: string | null) {
    const opts = { parse_mode: 'HTML' as const, reply_markup: kb, link_preview_options: { is_disabled: true } };
    if (banner && text.length <= 1000) {
      try { await ctx.replyWithPhoto(banner, { caption: text, parse_mode: 'HTML', reply_markup: kb }); return; }
      catch (e) { if (!(e instanceof GrammyError) || e.error_code !== 400) throw e; log.warn({ err: e.description }, 'баннер не отправился'); }
    }
    if (ctx.callbackQuery) {
      try { await ctx.editMessageText(text, opts); return; }
      catch (e) {
        if (!(e instanceof GrammyError) || e.error_code !== 400) throw e;
        if (e.description.includes('message is not modified')) return;
        // у сообщения с фото нет текста, старое сообщение нельзя править: отправляем новое
      }
    }
    await ctx.reply(text, opts);
  }

  const menuKb = (id: number) => new InlineKeyboard()
    .text(t('btn_current'), `g:${id}`).row()
    .text(t('btn_link'), `l:${id}`).row()
    .text(t('btn_invites'), `i:${id}`).text(t('btn_tickets'), `t:${id}`).row()
    .text(t('btn_stats'), `s:${id}`).text(t('btn_rules'), `u:${id}`);
  const backKb = (id: number) => new InlineKeyboard().text(t('btn_back'), `m:${id}`);

  async function askSubscribe(ctx: Context, g: Giveaway, retry = false) {
    const channels = await getChannels(db, g.id);
    const kb = new InlineKeyboard();
    for (const c of channels) kb.url(channels.length > 1 ? t('btn_subscribe_many', { канал: c.title }) : t('btn_subscribe'), c.url).row();
    kb.text(t('btn_check'), `c:${g.id}`).row().text(t('btn_rules'), `u:${g.id}`);
    await render(ctx, T.subscribeText(g, channels, tz, retry), kb, retry || ctx.callbackQuery ? null : g.banner);
  }

  /** По ссылке друга участвуют только новые подписчики. */
  async function showBarred(ctx: Context, g: Giveaway) {
    const channels = await getChannels(db, g.id), kb = new InlineKeyboard();
    for (const c of channels) kb.url(channels.length > 1 ? c.title : t('btn_channel'), c.url).row();
    await render(ctx, T.barredText(g, channels), kb.text(t('btn_rules'), `u:${g.id}`));
  }

  const noticeKb = () => new InlineKeyboard().text(t('btn_all'), 'p');
  const showClosed = (ctx: Context, g: Giveaway) => render(ctx, t('closed', { статус: T.statusNote(g) || 'Приём участников закрыт', название: esc(g.title) }), noticeKb());
  async function showMenu(ctx: Context, g: Giveaway, p: P, welcome = false) {
    const kb = menuKb(g.id);
    if ((await activeGiveaways(db)).some((x) => x.id !== g.id)) kb.row().text(t('btn_other'), 'p');
    await render(ctx, T.menuText(g, p, tz, welcome), kb);
  }

  /** Проверяет подписку и показывает следующий экран. */
  async function checkAndShow(ctx: Context, g: Giveaway, explicit: boolean) {
    const uid = ctx.from!.id;
    let p = (await getParticipant(db, g.id, uid))!;
    if (p.moderation !== 'none') return showBlocked(ctx, g, p);
    if (!isAccepting(g)) return p.status === 'active' ? showMenu(ctx, g, p) : showClosed(ctx, g);
    if (p.barred) return showBarred(ctx, g);
    try {
      const { member, result } = await refreshSubscription(db, ctx.api, g.id, uid);
      if (!member) return askSubscribe(ctx, g, explicit);
      p = (await getParticipant(db, g.id, uid))!;
      if (p.barred) return showBarred(ctx, g);
      if (p.status !== 'active') return showClosed(ctx, g);
      return showMenu(ctx, g, p, result!.first);
    } catch (e) {
      if (!(e instanceof ChannelConfigError)) throw e;
      await alertChannelProblem(db, e.message);
      return render(ctx, t('check_failed'),
        new InlineKeyboard().text(t('btn_check'), `c:${g.id}`));
    }
  }

  const showBlocked = (ctx: Context, g: Giveaway, p: P) =>
    render(ctx, T.notification(p.moderation, g, { reason: p.moderation_reason }, tz), new InlineKeyboard().text(t('btn_rules'), `u:${g.id}`));

  async function showList(ctx: Context) {
    const list = await activeGiveaways(db);
    const past = await db.rows<Giveaway>(`select g.* from giveaways g join participants p on p.giveaway_id = g.id
      where p.user_id = $1 and g.status = 'finished' and g.deleted_at is null order by g.finished_at desc limit 5`, [ctx.from!.id]);
    const kb = new InlineKeyboard();
    for (const g of list) kb.text(t('btn_active', { название: g.title.slice(0, 50) }), `j:${g.id}`).row();
    for (const g of past) kb.text(t('btn_past', { название: g.title.slice(0, 50) }), `g:${g.id}`).row();
    await render(ctx, list.length ? t('list') : t('list_empty') + (past.length ? '\n\n' + t('list_past') : ''), kb);
  }

  async function start(ctx: Context, payload: string) {
    const u = ctx.from!;
    // кнопка «Участвовать» из анонса ведёт в конкретный розыгрыш; черновики по номеру не раскрываем
    const asked = payload.match(/^g_(\d{1,15})$/)?.[1];
    // рекламная ссылка: тот же вход, но источник запоминается отдельно
    const adCode = payload.match(/^a_([A-Za-z0-9]{10})$/)?.[1];
    const ad = adCode ? await findAd(db, adCode) : undefined;
    const target = asked || ad ? await getGiveaway(db, ad ? ad.giveaway_id : Number(asked)) : undefined;
    const aimed = target && !['draft', 'scheduled'].includes(target.status) ? target.id : null;
    const source = aimed ? (ad ? 'ad:' + ad.id : 'src:announce') : payload.startsWith('src_') ? 'src:' + payload.slice(4, 44) : null;
    const code = !source && /^[A-Za-z0-9]{10}$/.test(payload) ? payload : null;
    const active = await activeGiveaways(db);
    const only = active.length === 1 ? active[0]!.id : null;
    const r = await register(db, u, { code, source, giveawayId: aimed ?? only });
    if (r.result === 'no_giveaway') return showList(ctx);
    const g = (await getGiveaway(db, r.giveaway_id!))!;
    if (r.result === 'closed') return showClosed(ctx, g);
    if (!code && !aimed && r.result === 'exists' && active.length > 1) return showList(ctx);
    if (aimed) await liftBar(db, g.id, u.id);
    return checkAndShow(ctx, g, false);
  }

  // ─── каналы: мгновенная реакция на подписку и отписку ───
  bot.on('chat_member', async (ctx) => {
    const upd = ctx.chatMember;
    const uid = upd.new_chat_member.user.id;
    const member = isMember(upd.new_chat_member);
    const list = await db.rows(`select p.giveaway_id from participants p join giveaway_channels c using (giveaway_id)
      join giveaways g on g.id = p.giveaway_id where c.chat_id = $1 and p.user_id = $2 and g.status in ('active','finished')`, [upd.chat.id, uid]);
    if (!list.length) return;
    await saveSubscription(db, uid, upd.chat.id, member);
    const changed = isMember(upd.old_chat_member) !== member;
    for (const { giveaway_id } of list) {
      // вступил сейчас: до этого подписан не был; вышел: значит, был подписан раньше
      if (changed) await noteEntry(db, giveaway_id, uid, member);
      if (!member) { await applySubscription(db, giveaway_id, uid, false); continue; }
      const { result } = await refreshSubscription(db, ctx.api, giveaway_id, uid);
      if (result?.first) await enqueue(db, 'notify', { type: 'confirmed', user_id: uid, giveaway_id }, { dedupe: `confirmed:${giveaway_id}:${uid}`, priority: 5 });
    }
  });
  bot.on('my_chat_member', async (ctx) => {
    const { chat, new_chat_member: m } = ctx.myChatMember;
    if (chat.type === 'private') {
      await db.query('update users set bot_blocked = $2 where id = $1', [chat.id, m.status === 'kicked']);
    } else if (m.status !== 'administrator') {
      const used = await db.one(`select 1 from giveaway_channels c join giveaways g on g.id = c.giveaway_id where c.chat_id = $1 and g.status in ('scheduled','active','finished') and g.results_published_at is null`, [chat.id]);
      if (used) await alertChannelProblem(db, `бот больше не администратор канала «${chat.title}», проверка подписки не работает`);
    }
  });

  const priv = bot.chatType('private');
  priv.use(async (ctx, next) => {
    if (actions.allow(ctx.from.id)) return next();
    if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: t('too_fast') });
  });

  priv.command('start', (ctx) => start(ctx, ctx.match.trim()));
  priv.command('menu', (ctx) => start(ctx, ''));
  priv.command('admin', async (ctx) => {
    if (!(await getAdmin(db, ctx.from.id))) return start(ctx, '');
    const url = `${cfg.PUBLIC_URL}/login?token=${await createLoginToken(db, ctx.from.id)}`;
    const text = 'Вход в панель. Ссылка одноразовая и действует 5 минут, никому её не пересылайте.';
    // Telegram не принимает кнопки с http и localhost
    if (url.startsWith('https://')) await ctx.reply(text, { reply_markup: new InlineKeyboard().url('Открыть панель', url), protect_content: true });
    else await ctx.reply(`${text}\n\n${url}`, { link_preview_options: { is_disabled: true }, protect_content: true });
  });
  priv.on('message', (ctx) => ctx.reply(t('unknown'), { parse_mode: 'HTML' }));

  priv.callbackQuery('p', async (ctx) => { await showList(ctx); await ctx.answerCallbackQuery(); });
  priv.callbackQuery(/^([mglitrsucjw]):(\d{1,15})(?::(\d{1,6}))?$/, async (ctx) => {
    const kind = ctx.match[1]!, gid = Number(ctx.match[2]), uid = ctx.from.id;
    if (kind === 'c' && !checks.allow(uid)) return void await ctx.answerCallbackQuery({ text: t('check_wait') });
    // сразу убираем «часики»; если запрос устарел, это не мешает показать экран
    await ctx.answerCallbackQuery().catch(() => {});
    const g = await getGiveaway(db, gid);
    if (!g || g.status === 'draft' || g.status === 'scheduled') return showList(ctx);

    if (kind === 'w') {
      const prizes = await respond(db, gid, uid);
      const contact = await getContact(db), kb = new InlineKeyboard();
      if (contact) kb.url(t('btn_contact'), T.contactUrl(contact, g)).row();
      return render(ctx, prizes ? T.respondedText(g, prizes, contact) : t('claim_lost'), kb.text(t('btn_all'), 'p'));
    }
    if (kind === 'u') return render(ctx, T.rulesText(g), backKb(gid));
    let p = await getParticipant(db, gid, uid);
    if (kind === 'g') {
      const text = T.giveawayText(g, await getPrizes(db, gid), tz, await currentWinners(db, gid));
      return render(ctx, text, p ? backKb(gid) : noticeKb(), g.banner);
    }
    if (!p) {
      const r = await register(db, ctx.from, { giveawayId: gid });
      if (r.result !== 'created' && r.result !== 'exists') return showClosed(ctx, g);
      return checkAndShow(ctx, g, false);
    }
    if (kind === 'c' || kind === 'j') return checkAndShow(ctx, g, kind === 'c');
    if (p.moderation !== 'none') return showBlocked(ctx, g, p);
    if (p.status !== 'active') return checkAndShow(ctx, g, false);

    const link = T.refLink(ctx.me.username!, p.code);
    switch (kind) {
      case 'm':
      case 'r': return showMenu(ctx, g, p); // r: кнопка рейтинга в старых сообщениях
      case 'l': return render(ctx, T.linkText(g, link), new InlineKeyboard()
        .copyText(t('btn_copy'), link).row()
        .url(t('btn_share'), `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(T.shareText(g))}`).row()
        .text(t('btn_back'), `m:${gid}`));
      case 'i': return render(ctx, T.invitesText(await referralStats(db, gid, uid),
        await db.rows(`select r.status, u.username, u.first_name, u.last_name from referrals r join users u on u.id = r.invitee_id
          where r.giveaway_id = $1 and r.inviter_id = $2 order by r.id desc limit 10`, [gid, uid])), backKb(gid));
      case 't': {
        const s = (await db.one(`select coalesce(sum(amount) filter (where kind = 'base'),0) b, coalesce(sum(amount) filter (where kind = 'referral'),0) r, coalesce(sum(amount) filter (where kind = 'bonus'),0) x
          from tickets where giveaway_id = $1 and user_id = $2 and active`, [gid, uid]))!;
        return render(ctx, T.ticketsText(g, p, s.b, s.r, s.x), backKb(gid));
      }
      case 's': return render(ctx, T.statsText(p, await referralStats(db, gid, uid), link, tz), backKb(gid));
    }
  });
  priv.on('callback_query', (ctx) => ctx.answerCallbackQuery());
  return bot;
}

/** 403 «бот заблокирован» не ошибка: просто запоминаем. Остальное пробрасываем. */
export async function safeHandle(db: Db, log: Logger, userId: number | undefined, fn: () => Promise<void>) {
  try { await fn(); } catch (e: any) {
    const err = e?.error ?? e;
    if (err instanceof GrammyError && err.error_code === 403 && userId) {
      await db.query('update users set bot_blocked = true where id = $1', [userId]);
      return;
    }
    log.error({ err: err?.message ?? String(err), userId }, 'ошибка обработки обновления');
    throw err;
  }
}
