import { GrammyError, type Api } from 'grammy';
import type { Db, Q } from '../db.js';
import { t } from '../bot/templates.js';
import { announceText, participateUrl, splitHtml, resultsText } from '../bot/texts.js';
import { audit } from './audit.js';
import { getAdmin } from './admins.js';
import { currentWinners, queueDraw } from './draw.js';
import { enqueue } from './jobs.js';
import { openClaims } from './prizes.js';
import { getContact } from './settings.js';
import { isMember } from './subscriptions.js';
import { can, UserError, type Channel, type Giveaway, type Prize } from './types.js';

export const getGiveaway = (db: Db, id: number) =>
  db.one<Giveaway>('select * from giveaways where id = $1 and deleted_at is null', [id]);
export const getPrizes = (db: Db, id: number) =>
  db.rows<Prize>('select * from prizes where giveaway_id = $1 order by place', [id]);
export const activeGiveaways = (db: Db) =>
  db.rows<Giveaway>(`select * from giveaways where status = 'active' and deleted_at is null and starts_at <= now() and ends_at > now() order by ends_at`);
export const isAccepting = (g: Giveaway) =>
  g.status === 'active' && !g.is_paused && g.starts_at <= new Date() && g.ends_at > new Date();

export interface GiveawayInput {
  title: string; description: string; rules: string; banner: string | null;
  /** Локальное время в часовом поясе TIMEZONE, формат YYYY-MM-DDTHH:MM */
  starts_at: string; ends_at: string;
  channels: string[]; prizes: { title: string; description: string }[];
  base_tickets: number; tickets_per_referral: number;
  /** За каждые bonus_every друзей ещё bonus_tickets билетов; 0 и 0 = без бонуса */
  bonus_every: number; bonus_tickets: number;
  one_prize_per_user: boolean; referral_new_users_only: boolean; referral_new_subs_only: boolean; block_subscribed: boolean;
  /** Сколько часов победитель может отвечать; 0 = без срока */
  claim_hours: number;
}

/** Находит канал и убеждается, что бот в нём администратор: иначе проверка подписки не работает. */
export async function resolveChannel(api: Api, ref: string, botId: number): Promise<Omit<Channel, 'giveaway_id' | 'position'>> {
  const s = ref.trim();
  const name = s.match(/^(?:https?:\/\/)?t\.me\/([A-Za-z]\w{3,})\/?$/)?.[1] ?? s.match(/^@?([A-Za-z]\w{3,})$/)?.[1];
  const target = /^-100\d+$/.test(s) ? Number(s) : name ? '@' + name : null;
  if (!target) throw new UserError(`Не удалось распознать канал «${s}». Укажите @username или числовой ID вида -100…`);
  try {
    const chat = await api.getChat(target);
    if (chat.type !== 'channel' && chat.type !== 'supergroup') throw new UserError(`«${s}» не является каналом`);
    const me = await api.getChatMember(chat.id, botId);
    if (!isMember(me) || me.status !== 'administrator') throw new UserError(`Добавьте бота администратором в канал «${chat.title}»`);
    const url = chat.username ? 'https://t.me/' + chat.username
      : chat.invite_link ?? (await api.createChatInviteLink(chat.id, { name: 'Nova Giveaway' })).invite_link;
    return { chat_id: chat.id, title: chat.title, url };
  } catch (e) {
    if (e instanceof GrammyError) throw new UserError(`Канал «${s}» недоступен боту (${e.description}). Проверьте адрес и сделайте бота администратором канала`);
    throw e;
  }
}

function validate(i: GiveawayInput) {
  if (!i.title.trim()) throw new UserError('Укажите название');
  if (i.title.length > 200) throw new UserError('Название длиннее 200 символов');
  if (i.description.length > 2500 || i.rules.length > 2500) throw new UserError('Описание или правила (до 2500 символов) слишком длинные для Telegram');
  const empty = i.prizes.findIndex((p) => !p.title);
  if (empty >= 0) throw new UserError(`Приз ${empty + 1}: заполнено только пояснение, укажите сам приз`);
  if (i.prizes.length > 100) throw new UserError('Не больше 100 призовых мест');
  for (const d of [i.starts_at, i.ends_at]) if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(d)) throw new UserError('Укажите даты начала и окончания');
  if (i.ends_at <= i.starts_at) throw new UserError('Дата окончания должна быть позже даты начала');
  for (const n of [i.base_tickets, i.tickets_per_referral]) if (!Number.isInteger(n) || n < 0 || n > 1000) throw new UserError('Количество билетов: целое число от 0 до 1000');
  for (const n of [i.bonus_every, i.bonus_tickets]) if (!Number.isInteger(n) || n < 0 || n > 1000) throw new UserError('Бонус: целые числа от 0 до 1000');
  if (!i.bonus_every !== !i.bonus_tickets) throw new UserError('Бонус: заполните оба поля, число друзей и число билетов, либо поставьте в обоих 0');
  if (i.bonus_every === 1) throw new UserError('Бонус начинается с 2 друзей. Чтобы давать больше за каждого, увеличьте «Билетов за каждого друга»');
  if (!Number.isInteger(i.claim_hours) || i.claim_hours < 0 || i.claim_hours > 720) throw new UserError('Срок ответа победителя: от 0 до 720 часов');
}

export async function saveGiveaway(db: Db, api: Api, botId: number, tz: string, actor: number, id: number | null, i: GiveawayInput): Promise<number> {
  validate(i);
  const before = id ? await getGiveaway(db, id) : undefined;
  if (id && !before) throw new UserError('Розыгрыш не найден');
  const editable = !before || before.status === 'draft' || before.status === 'scheduled';
  if (!editable && before!.status !== 'active') throw new UserError('Завершённый розыгрыш изменить нельзя');
  const channels: Awaited<ReturnType<typeof resolveChannel>>[] = [];
  if (editable) for (const c of i.channels.filter((x) => x.trim())) channels.push(await resolveChannel(api, c, botId));

  return db.tx(async (q) => {
    let gid = id!;
    if (editable) {
      if (!gid) {
        gid = (await q.query(`insert into giveaways (title, starts_at, ends_at, created_by)
          values ($1, $2::timestamp at time zone $4, $3::timestamp at time zone $4, $5) returning id`, [i.title, i.starts_at, i.ends_at, tz, actor])).rows[0].id;
      }
      const r = await q.query(`update giveaways set title=$2, description=$3, rules=$4, banner=$5, starts_at=$6::timestamp at time zone $8,
          ends_at=$7::timestamp at time zone $8, base_tickets=$9, tickets_per_referral=$10, one_prize_per_user=$11,
          referral_new_users_only=$12, claim_hours=$13, bonus_every=$14, bonus_tickets=$15, referral_new_subs_only=$16, block_subscribed=$17, reminder_sent_at=null, updated_at=now() where id=$1 and status in ('draft','scheduled')`,
        [gid, i.title.trim(), i.description, i.rules, i.banner, i.starts_at, i.ends_at, tz, i.base_tickets, i.tickets_per_referral, i.one_prize_per_user, i.referral_new_users_only, i.claim_hours, i.bonus_every, i.bonus_tickets, i.referral_new_subs_only || i.block_subscribed, i.block_subscribed]);
      if (!r.rowCount) throw new UserError('Розыгрыш уже запущен. Обновите страницу');
      await q.query('delete from giveaway_channels where giveaway_id = $1', [gid]);
      for (const [n, c] of channels.entries())
        await q.query('insert into giveaway_channels (giveaway_id, chat_id, title, url, position) values ($1,$2,$3,$4,$5) on conflict do nothing', [gid, c.chat_id, c.title, c.url, n]);
      await q.query('delete from prizes where giveaway_id = $1', [gid]);
      for (const [n, p] of i.prizes.entries())
        await q.query('insert into prizes (giveaway_id, place, title, description) values ($1,$2,$3,$4)', [gid, n + 1, p.title, p.description]);
      if (before?.status === 'scheduled') await assertReady(q, gid);
    } else {
      // Во время розыгрыша условия (призы, каналы, билеты) менять нечестно: доступны только тексты и срок
      const r = await q.query(`update giveaways set title=$2, description=$3, rules=$4, banner=$5, ends_at=$6::timestamp at time zone $7, updated_at=now()
        where id=$1 and status='active' and $6::timestamp at time zone $7 > now()`, [gid, i.title.trim(), i.description, i.rules, i.banner, i.ends_at, tz]);
      if (!r.rowCount) throw new UserError('Дата окончания должна быть в будущем. Чтобы завершить розыгрыш сейчас, используйте кнопку «Завершить»');
    }
    const after = (await q.query('select * from giveaways where id=$1', [gid])).rows[0];
    const changes: Record<string, unknown> = {};
    for (const k of Object.keys(after)) if (k !== 'updated_at' && JSON.stringify((before as any)?.[k]) !== JSON.stringify(after[k])) changes[k] = { from: (before as any)?.[k] ?? null, to: after[k] };
    await audit(q, actor, id ? 'giveaway.update' : 'giveaway.create', 'giveaway:' + gid, { changes, ...(editable ? { prizes: i.prizes, channels: channels.map((c) => c.title) } : {}) });
    return gid;
  });
}

async function assertReady(q: Q, id: number) {
  const r = (await q.query(`select ends_at > now() ok, (select count(*) from prizes where giveaway_id = g.id) p,
    (select count(*) from giveaway_channels where giveaway_id = g.id) c from giveaways g where id = $1`, [id])).rows[0];
  if (!r.ok) throw new UserError('Дата окончания уже прошла');
  if (!r.p) throw new UserError('Добавьте хотя бы один приз');
  if (!r.c) throw new UserError('Укажите обязательный канал');
}

export type Action = 'launch' | 'unschedule' | 'pause' | 'resume' | 'finish' | 'cancel' | 'delete' | 'restore';
/** Идущий розыгрыш сначала завершают или отменяют: участники должны узнать, чем он кончился. */
export const DELETABLE = ['draft', 'scheduled', 'cancelled', 'finished'];

async function mayPublish(q: Q, actor: number) {
  const admin = await getAdmin(q, actor);
  return admin && can(admin, 'draw');
}

export async function setAutoResults(db: Db, id: number, actor: number, enabled: boolean) {
  await db.tx(async q => {
    if (!await mayPublish(q, actor)) throw new UserError('Нет права на публикацию итогов');
    const saved = await q.query(`update giveaways set auto_results_by = $2, updated_at = now()
      where id = $1 and deleted_at is null and status in ('draft','scheduled','active') and ends_at > clock_timestamp()`,
      [id, enabled ? actor : null]);
    if (!saved.rowCount) throw new UserError('Автоматические итоги можно настроить только до окончания розыгрыша');
    await audit(q, actor, 'giveaway.auto_results', 'giveaway:' + id, { enabled });
  });
}

export async function giveawayAction(db: Db, actor: number | null, id: number, action: Action) {
  await db.tx(async (q) => {
    // for update дожидается начислений, которые уже выполняются, и не пускает новые
    const g = (await q.query<Giveaway>(`select * from giveaways where id = $1 and deleted_at is ${action === 'restore' ? 'not null' : 'null'} for update`, [id])).rows[0];
    const scheduledFinish = action === 'finish' && actor === null;
    // Между чтением расписания и блокировкой срок могли перенести или завершить вручную.
    if (scheduledFinish && (g?.status !== 'active' ||
        !(await q.query('select 1 from giveaways where id=$1 and ends_at <= clock_timestamp()', [id])).rowCount)) return;
    if (!g) throw new UserError('Розыгрыш не найден');
    const need = (...s: string[]) => { if (!s.includes(g.status)) throw new UserError('Действие недоступно в текущем статусе розыгрыша'); };
    let set: string;
    switch (action) {
      case 'launch': need('draft'); await assertReady(q, id); set = `status = case when starts_at <= now() then 'active' else 'scheduled' end`; break;
      case 'unschedule': need('scheduled'); set = `status = 'draft'`; break;
      case 'pause': need('active'); set = 'is_paused = true'; break;
      case 'resume': need('active'); set = 'is_paused = false'; break;
      case 'finish': need('active'); set = `status = 'finished', finished_at = now(), is_paused = false, auto_results_by = null`; break;
      case 'cancel': need('draft', 'scheduled', 'active'); set = `status = 'cancelled', is_paused = false`; break;
      case 'delete':
        need(...DELETABLE);
        if ((await q.query(`select 1 from draws where giveaway_id = $1 and (status = 'verifying' or auto_publish_pending)`, [id])).rowCount) throw new UserError('Идёт выбор победителей или публикация. Дождитесь окончания и удалите розыгрыш');
        // удаление прервало бы рассылку итогов: часть людей не узнала бы результат
        if ((await q.query(`select 1 from jobs where kind = 'notify' and status in ('queued','running') and payload->>'giveaway_id' = $1::text and payload->>'type' = 'winner' limit 1`, [id])).rowCount) throw new UserError('Победителям ещё отправляются итоги. Подождите несколько минут и удалите розыгрыш');
        // запланированный возвращается черновиком, чтобы не запуститься сам после восстановления
        set = `deleted_at = now(), auto_results_by = null, status = case when status = 'scheduled' then 'draft' else status end`; break;
      case 'restore': set = 'deleted_at = null'; break;
    }
    await q.query(`update giveaways set ${set}, updated_at = now() where id = $1`, [id]);
    await audit(q, actor, 'giveaway.' + action, 'giveaway:' + id, { from: g.status });
    if (!scheduledFinish) return;
    if (!g.auto_results_by) {
      await enqueue(q, 'admin_alert', { type: 'finished', giveaway_id: id }, { priority: 1, dedupe: 'alert:finished:' + id });
    } else if (!await mayPublish(q, g.auto_results_by)) {
      await enqueue(q, 'admin_alert', { type: 'draw_failed', giveaway_id: id, message: 'У включившего автоматический режим больше нет прав. Запустите выбор вручную.' }, { priority: 1 });
    } else {
      const draw = await queueDraw(q, g, g.auto_results_by, 1, '', true);
      await audit(q, null, 'draw.start', 'giveaway:' + id, { draw_id: draw, automatic: true, enabled_by: g.auto_results_by });
    }
  });
}

/** Пост о розыгрыше: в канал либо образцом в личные сообщения. */
async function sendAnnounce(db: Db, api: Api, bot: string, tz: string, g: Giveaway, chatId: number) {
  const prizes = await getPrizes(db, g.id);
  const channels = await db.rows<Channel>('select * from giveaway_channels where giveaway_id = $1 order by position', [g.id]);
  const text = (limit: number) => announceText(g, prizes, channels, tz, limit);
  const o = { parse_mode: 'HTML' as const, reply_markup: { inline_keyboard: [[{ text: t('btn_participate'), url: participateUrl(bot, g.id) }]] } };
  try {
    // подпись к картинке короче обычного сообщения: лимит Telegram 1024 символа
    if (g.banner) await api.sendPhoto(chatId, g.banner, { ...o, caption: text(1000) });
    else await api.sendMessage(chatId, text(4000), { ...o, link_preview_options: { is_disabled: true } });
  } catch (e) {
    if (e instanceof GrammyError) throw new UserError(`Telegram не принял анонс: ${e.description}. Проверьте картинку и право бота публиковать сообщения в канале`);
    throw e;
  }
}
const announceable = async (db: Db, id: number) => {
  const g = await getGiveaway(db, id);
  if (!g) throw new UserError('Розыгрыш не найден');
  if (!isAccepting(g)) throw new UserError('Анонс можно опубликовать, пока розыгрыш идёт и не приостановлен');
  return g;
};
/** Образец доступен и до запуска: проверить пост лучше заранее. */
export async function sampleAnnounce(db: Db, api: Api, bot: string, tz: string, id: number, to: number) {
  const g = await getGiveaway(db, id);
  if (!g || !['draft', 'scheduled', 'active'].includes(g.status)) throw new UserError('Образец доступен до окончания розыгрыша');
  await sendAnnounce(db, api, bot, tz, g, to);
}

/** Пост с итогами только администратору. Участники ничего не получают. */
export async function sampleResults(db: Db, api: Api, id: number, to: number) {
  const g = await getGiveaway(db, id), winners = await currentWinners(db, id);
  if (!g || !winners.length) throw new UserError('Победители ещё не выбраны');
  for (const p of splitHtml(resultsText(g, winners, await getContact(db)))) await api.sendMessage(to, p, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
}

/** seen: сколько анонсов уже было на экране администратора. Двойное нажатие не создаст два поста. */
export async function publishAnnounce(db: Db, api: Api, bot: string, tz: string, actor: number, id: number, seen: number) {
  const g = await announceable(db, id);
  const channel = (await db.one<Channel>('select * from giveaway_channels where giveaway_id = $1 order by position limit 1', [id]))!;
  const claimed = await db.query('update giveaways set announce_count = announce_count + 1, announced_at = now() where id = $1 and announce_count = $2', [id, seen]);
  if (!claimed.rowCount) throw new UserError('Анонс уже опубликован');
  try { await sendAnnounce(db, api, bot, tz, g, channel.chat_id); }
  catch (e) {
    await db.query('update giveaways set announce_count = $2, announced_at = $3 where id = $1', [id, g.announce_count, g.announced_at]);
    if (e instanceof UserError) throw e;
    throw new UserError('Telegram не ответил. Проверьте канал: если анонса там нет, повторите');
  }
  await audit(db, actor, 'giveaway.announce', 'giveaway:' + id, { chat_id: channel.chat_id });
}

/** Блокировка общая с заменами и повторным выбором. Уведомления создаём только после отправки всего поста. */
export async function publishResults(db: Db, api: Api, actor: number, id: number, autoDrawId?: number) {
  await db.tx(async q => {
    const g = (await q.query<Giveaway>('select * from giveaways where id = $1 and deleted_at is null for update', [id])).rows[0];
    if (!g) throw new UserError('Розыгрыш не найден');
    const draw = (await q.query(`select id, auto_publish_pending, started_by from draws where giveaway_id=$1 and status='completed'`, [id])).rows[0];
    if (autoDrawId !== undefined) {
      // Повтор задачи после перезапуска не должен публиковать другой выбор.
      if (!draw?.auto_publish_pending || draw.id !== autoDrawId || g.results_published_at) return;
      if (draw.started_by !== actor || !await mayPublish(q, actor)) throw new UserError('Нет права на автоматическую публикацию');
    } else if (draw?.auto_publish_pending) throw new UserError('Идёт автоматическая публикация');
    if (g.results_published_at) throw new UserError('Итоги уже опубликованы');
    if ((await q.query(`select 1 from draws where giveaway_id = $1 and status = 'verifying'`, [id])).rowCount) throw new UserError('Идёт повторный выбор победителей');
    const winners = await currentWinners(q, id);
    if (!draw || !winners.length) throw new UserError('Победители ещё не выбраны');
    const channel = (await q.query<Channel>('select * from giveaway_channels where giveaway_id = $1 order by position limit 1', [id])).rows[0];
    if (!channel) throw new UserError('Канал не найден');
    const parts = splitHtml(resultsText(g, winners, await getContact(q)));
    try {
      for (const part of parts) await api.sendMessage(channel.chat_id, part, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    } catch (e) {
      const reason = e instanceof GrammyError ? 'Telegram не принял публикацию: ' + e.description : 'Telegram не подтвердил публикацию';
      throw new UserError(reason + '. Проверьте канал перед повторной отправкой.');
    }
    await q.query('update giveaways set results_published_at = clock_timestamp() where id = $1', [id]);
    await openClaims(q, draw.id, g.claim_hours);
    await q.query(`insert into jobs (kind, payload, priority, dedupe_key)
      select 'notify', jsonb_build_object('type','winner','user_id',user_id,'giveaway_id',giveaway_id,'draw_id',draw_id), 5, 'winner:'||draw_id||':'||user_id
        from (select distinct user_id, giveaway_id, draw_id from current_winners where draw_id = $1) w on conflict (dedupe_key) do nothing`, [draw.id]);
    if (autoDrawId !== undefined) {
      await q.query('update draws set auto_publish_pending = false where id=$1', [draw.id]);
      await enqueue(q, 'admin_alert', { type: 'draw_published', giveaway_id: id }, { priority: 1 });
    }
    await audit(q, actor, 'results.publish', 'giveaway:' + id, { draw_id: draw.id, chat_id: channel.chat_id, automatic: autoDrawId !== undefined });
  });
}

/** После неопределённого ответа Telegram администратор проверяет канал перед ручным повтором. */
export async function stopAutoPublish(db: Db, drawId: number, message: string) {
  await db.tx(async q => {
    const row = (await q.query(`update draws set auto_publish_pending = false where id=$1 and status='completed' and auto_publish_pending returning giveaway_id`, [drawId])).rows[0];
    if (!row) return;
    await audit(q, null, 'results.failed', 'giveaway:' + row.giveaway_id, { draw_id: drawId, message });
    await enqueue(q, 'admin_alert', { type: 'draw_publish_failed', giveaway_id: row.giveaway_id, message }, { priority: 1 });
  });
}

/** Новый черновик с теми же условиями и длительностью. Участники, итоги и выбор организатора не переносятся. */
export async function copyGiveaway(db: Db, actor: number, id: number): Promise<number> {
  return db.tx(async (q) => {
    const n = (await q.query(`insert into giveaways (title, description, rules, banner, starts_at, ends_at, base_tickets, tickets_per_referral,
        bonus_every, bonus_tickets, one_prize_per_user, referral_new_users_only, referral_new_subs_only, block_subscribed, claim_hours, created_by)
      select left(title, 190) || ' (копия)', description, rules, banner, date_trunc('minute', now()), date_trunc('minute', now()) + (ends_at - starts_at), base_tickets, tickets_per_referral,
        bonus_every, bonus_tickets, one_prize_per_user, referral_new_users_only, referral_new_subs_only, block_subscribed, claim_hours, $2 from giveaways where id = $1 and deleted_at is null returning id`, [id, actor])).rows[0]?.id;
    if (!n) throw new UserError('Розыгрыш не найден');
    await q.query('insert into giveaway_channels (giveaway_id, chat_id, title, url, position) select $2, chat_id, title, url, position from giveaway_channels where giveaway_id = $1', [id, n]);
    await q.query('insert into prizes (giveaway_id, place, title, description) select $2, place, title, description from prizes where giveaway_id = $1', [id, n]);
    await audit(q, actor, 'giveaway.copy', 'giveaway:' + n, { from: id });
    return n;
  });
}
