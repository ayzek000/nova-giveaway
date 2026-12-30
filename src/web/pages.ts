import { GrammyError, InputFile } from 'grammy';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { saveAdmin } from '../domain/admins.js';
import { createAd, deleteAd, sourceLabel, sourceReport } from '../domain/ads.js';
import { audit } from '../domain/audit.js';
import { assignPrize, currentWinners, drawProtocol, startDraw } from '../domain/draw.js';
import { DELETABLE, copyGiveaway, getGiveaway, getPrizes, giveawayAction, isAccepting, publishAnnounce, publishResults, setAutoResults, sampleAnnounce, sampleResults, saveGiveaway, type Action, type GiveawayInput } from '../domain/giveaways.js';
import { enqueueBackup } from '../domain/jobs.js';
import { ban, moderateMany, unban } from '../domain/moderation.js';
import { checkAll } from '../domain/status.js';
import { replaceWinner, setDelivered } from '../domain/prizes.js';
import { GROUPS, TEXTS, checkText, currentText, isCustom, sample, saveText, setCommands, t as tpl, textDef, type TextDef } from '../bot/templates.js';
import { announceText, resultsText } from '../bot/texts.js';
import { getRank, leaderboard, referralStats } from '../domain/participants.js';
import { getContact, getSettings, parseContact, saveContact, saveSettings, SETTINGS, type Settings } from '../domain/settings.js';
import { getChannels } from '../domain/subscriptions.js';
import { assignmentList, can, PERMISSIONS, UserError, type Giveaway } from '../domain/types.js';
import { displayName, esc, fmtDate, plural, toCsv } from '../util.js';
import { html, Raw, type V } from './html.js';
import type { Ctx } from './server.js';

const G_STATUS: Record<string, [string, string]> = { draft: ['Черновик', ''], scheduled: ['Запланирован', 'warn'], active: ['Активен', 'ok'], finished: ['Завершён', ''], cancelled: ['Отменён', 'bad'] };
const P_STATUS: Record<string, [string, string]> = { pending: ['Не подписан', 'warn'], active: ['Участвует', 'ok'], inactive: ['Отписался', 'warn'], restricted: ['Ограничен', 'bad'], disqualified: ['Дисквалифицирован', 'bad'] };
/** Статус участника; отдельно тот, кто пришёл по ссылке друга, хотя уже был подписан. */
const pStatus = (p: { status: string; barred?: boolean }): [string, string] => p.barred && p.status === 'pending' ? ['Уже был подписан', 'bad'] : P_STATUS[p.status]!;
const REASON: Record<string, string> = { already_subscribed: 'уже был в канале', existing_user: 'уже был в боте', inviter_disqualified: 'пригласивший исключён' };
const R_STATUS: Record<string, [string, string]> = { pending: ['Ожидает', 'warn'], confirmed: ['Засчитано', 'ok'], revoked: ['Снято', 'bad'], rejected: ['Не подлежит зачёту', ''] };
const badge = ([t, c]: [string, string]) => html`<span class="badge ${c}">${t}</span>`;
const gBadge = (g: Giveaway) => g.is_paused ? badge(['Приостановлен', 'warn']) : badge(G_STATUS[g.status]!);
const PERMISSION_HELP: Record<string, string> = {
  moderation: 'Ограничивать, дисквалифицировать и восстанавливать участников, вести чёрный список, выгружать участников в Excel, снимать отметки проверки.',
  giveaways: 'Создавать, менять, запускать, приостанавливать, завершать и отменять розыгрыши. Удаляет только владелец.',
  draw: 'Запускать выбор победителей, в том числе повторный, публиковать итоги в канале, скачивать протокол.',
  broadcast: 'Отправлять сообщения сразу всем пользователям бота и писать отдельным участникам. Давайте только тем, кому доверяете.',
};
const name = (u: any) => displayName({ ...u, id: u.user_id ?? u.id });
const num = (n: number) => Number(n).toLocaleString('ru-RU');
const one = (v: unknown) => (Array.isArray(v) ? String(v[0] ?? '') : typeof v === 'string' ? v : '');
const many = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : []);
const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
const idOf = (v: unknown) => { const n = Number(v); if (!Number.isSafeInteger(n) || n <= 0) throw new UserError('Неверный идентификатор'); return n; };
const paramId = (req: FastifyRequest) => idOf((req.params as any).id);

export function pages(app: FastifyInstance, { cfg, db, bot, view, done, need }: Ctx) {
  const tz = cfg.TIMEZONE;
  const date = (d: Date | null | undefined) => (d ? fmtDate(d, tz) : '—');
  const local = (d: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz, dateStyle: 'short', timeStyle: 'short' }).format(d).replace(' ', 'T');
  const csrf = (req: FastifyRequest) => html`<input type="hidden" name="_csrf" value="${req.admin.csrf}">`;
  const pager = (page: number, pages: number, href: (p: number) => string) => pages > 1 ? html`<div class="row pages">
    ${page > 0 ? html`<a class="btn sec" href="${href(page - 1)}">Назад</a>` : ''}<span class="mut">Страница ${page + 1} из ${pages}</span>${page < pages - 1 ? html`<a class="btn sec" href="${href(page + 1)}">Дальше</a>` : ''}</div>` : '';
  const tile = (label: string, v: number, hint: string) => html`<div class="tile"><span>${label}</span><strong>${num(v)}</strong><small>${hint}</small></div>`;
  const help = (title: string, items: [string, string][]) => html`<details class="help"><summary>${title}</summary><dl>${items.map(([t, d]) => html`<dt>${t}</dt><dd>${d}</dd>`)}</dl></details>`;
  const pageOf = (req: FastifyRequest) => Math.max(0, Math.trunc(Number((req.query as any).page)) || 0);

  /** Новые люди по дням, последние 14 дней. gid = null: весь бот. */
  const growth = async (gid: number | null): Promise<V> => {
    const rows = await db.rows(`select to_char(d, 'DD.MM') as day, coalesce(x.n, 0) as n from generate_series((now() at time zone $1)::date - 13, (now() at time zone $1)::date, '1 day') d
      left join (select (created_at at time zone $1)::date as day, count(*) as n from ${gid ? 'participants where giveaway_id = $2 and' : 'users where $2::bigint is null and'} created_at > now() - interval '15 days' group by 1) x on x.day = d::date order by d`, [tz, gid]);
    const max = Math.max(...rows.map((x) => Number(x.n)));
    if (!max) return '';
    return html`<div class="card"><h2>${gid ? 'Новые участники' : 'Новые пользователи'} по дням</h2><p class="mut">За последние 14 дней. Наведите или нажмите на столбик, чтобы увидеть число.</p>
      <div class="chart" data-max="${num(max)}">${rows.map((x) => html`<div tabindex="0" role="img" aria-label="${x.day}: ${x.n}" data-tip="${x.day}: ${num(x.n)}">${x.n ? html`<i style="height:${Math.max(2, Math.round(x.n / max * 100))}%"></i>` : ''}</div>`)}</div>
      <div class="days" aria-hidden="true">${rows.map((x) => html`<span>${x.day}</span>`)}</div>
      <details><summary>Показать таблицей</summary><table><tr><th>День</th><th class="n">Новых</th></tr>${rows.map((x) => html`<tr><td>${x.day}</td><td class="n">${num(x.n)}</td></tr>`)}</table></details></div>`;
  };

  // ─── обзор ───
  app.get('/', async (req, reply) => {
    const s = (await db.one(`select (select count(*) from users) users,
      (select count(*) from users where created_at > now() - interval '24 hours') new_users,
      (select count(distinct user_id) from participants p join giveaways g on g.id = p.giveaway_id and g.status = 'active' where p.status = 'active') active,
      (select count(*) from referrals where status = 'confirmed') refs,
      (select coalesce(sum(amount),0) from tickets where active) tickets,
      (select count(*) from users where needs_review) flagged,
      (select count(*) from giveaways where status = 'active' and deleted_at is null) giveaways,
      (select count(*) from jobs where status = 'queued') queued,
      (select count(*) from jobs where status = 'failed' and finished_at > now() - interval '24 hours') failed`))!;
    const list = await db.rows<Giveaway & { n: number }>(`select g.*, (select count(*) from participants p where p.giveaway_id = g.id and p.status = 'active') n
      from giveaways g where deleted_at is null and status in ('active','scheduled') order by status, ends_at limit 10`);
    const open = await db.rows(`select g.id, g.title, g.results_published_at is not null published, exists (select 1 from draws where giveaway_id = g.id and status = 'completed') drawn,
      (select count(*) from current_winners w join prize_claims c using (draw_id, place, user_id) where w.giveaway_id = g.id and c.delivered_at is null) waiting
      from giveaways g where g.status = 'finished' and g.deleted_at is null
        and not exists (select 1 from draws d where d.giveaway_id=g.id and (d.status='verifying' or d.auto_publish_pending))
      order by g.id desc limit 20`);
    const todo: [string, string, string][] = [
      ...open.flatMap((g): [string, string, string][] => !g.drawn ? [[`«${g.title}»: выберите победителей`, '/giveaways/' + g.id, 'Выбрать']] : !g.published ? [[`«${g.title}»: итоги не опубликованы`, '/giveaways/' + g.id, 'Проверить']]
        : g.waiting > 0 ? [[`«${g.title}»: не выдано призов: ${g.waiting}`, '/giveaways/' + g.id, 'Открыть']] : []),
      ...(s.flagged > 0 ? [[`Ждут проверки участников: ${num(s.flagged)}`, '/suspicious', 'Проверить'] as [string, string, string]] : []),
      ...(req.admin.role === 'owner' && !(await getContact(db)) ? [['Не указан ник администратора для победителей', '/settings', 'Указать'] as [string, string, string]] : [])];
    return view(req, reply, 'Обзор', html`<div class="top"><h1>Обзор</h1><div class="row"><a class="btn sec" href="/status">Проверить бота</a>${can(req.admin, 'giveaways') ? html`<a class="btn" href="/giveaways/new">Создать розыгрыш</a>` : ''}</div></div>
      ${todo.length ? html`<div class="card"><h2>Требует внимания</h2><ul class="todo">${todo.map(([t, href, b]) => html`<li><span>${t}</span><a class="btn sec" href="${href}">${b}</a></li>`)}</ul></div>` : ''}
      <div class="tiles">${tile('Пользователей', s.users, 'Все, кто хоть раз запустил бота')}${tile('Новых за 24 часа', s.new_users, 'Запустили бота впервые за последние сутки')}${tile('Активных участников', s.active, 'Подписаны на канал и участвуют в идущих розыгрышах')}${tile('Подтверждённых приглашений', s.refs, 'Друзья, которые подписались; за все розыгрыши')}${tile('Действующих билетов', s.tickets, 'За все розыгрыши, без снятых из-за отписки')}${tile('Ждут проверки', s.flagged, 'Отмечены системой, решение за вами в разделе «Проверка»')}${tile('Активных розыгрышей', s.giveaways, 'Идут сейчас, включая приостановленные')}</div>
      <div class="card"><h2>Текущие розыгрыши</h2>${list.length ? html`<div class="scroll"><table><tr><th>Название</th><th>Статус</th><th>Окончание</th><th class="n">Участников</th></tr>
        ${list.map((g) => html`<tr><td><a href="/giveaways/${g.id}">${g.title}</a></td><td>${gBadge(g)}</td><td>${date(g.ends_at)}</td><td class="n">${num(g.n)}</td></tr>`)}</table></div>`
      : html`<p class="mut">Нет активных розыгрышей. ${can(req.admin, 'giveaways') ? html`<a href="/giveaways/new">Создать розыгрыш</a>` : ''}</p>`}</div>
      ${await growth(null)}<p class="mut">Сообщений в очереди: ${num(s.queued)}. Не доставлено за 24 часа: ${num(s.failed)}. Обычно не доставляется тем, кто заблокировал бота.</p>`);
  });

  app.get('/status', async (req, reply) => {
    const list = await checkAll(cfg, db, bot.api, bot.botInfo.id), bad = list.filter((c) => c.state === 'bad').length, warn = list.filter((c) => c.state === 'warn').length;
    const B: Record<string, [string, string]> = { ok: ['✓ Работает', 'ok'], warn: ['! Внимание', 'warn'], bad: ['✕ Ошибка', 'bad'] };
    return view(req, reply, 'Состояние', html`<div class="top"><div><h1>Состояние бота</h1><span class="mut">Проверено только что. Открывайте перед запуском розыгрыша и если что-то работает не так.</span></div><a class="btn sec" href="/status">Проверить снова</a></div>
      <div class="card next"><div><h2>${bad ? 'Есть ошибки' : warn ? 'Работает, но есть замечания' : 'Всё работает'}</h2><p>${bad ? 'Исправьте отмеченное красным, иначе розыгрыш может не сработать.' : warn ? 'Розыгрышу это не мешает, но лучше исправить.' : 'Можно запускать розыгрыш.'}</p></div></div>
      <div class="card checks">${list.map((c) => html`<div><span>${badge(B[c.state]!)}</span><div><b>${c.title}</b><p>${c.text}</p></div></div>`)}</div>`);
  });

  // ─── розыгрыши ───
  const deleteForm = (req: FastifyRequest, g: { id: number; status: string; undelivered: number }) => html`<details><summary>Удалить</summary><form method="post" action="/giveaways/${g.id}/action">${csrf(req)}<input type="hidden" name="action" value="delete">
    <label class="chk"><input type="checkbox" name="confirm" value="yes" required><span>Розыгрыш исчезнет из панели и из бота. ${g.undelivered > 0 ? html`<b>Не отмечено выданных призов: ${num(g.undelivered)}.</b> Напоминания победителям прекратятся. ` : ''}Посты в канале останутся, удалите их сами. Вернуть розыгрыш можно в списке «Удалённые».</span></label><button class="bad">Удалить</button></form></details>`;
  app.get('/giveaways', async (req, reply) => {
    const owner = req.admin.role === 'owner', trash = owner && one((req.query as any).deleted) === '1';
    const list = await db.rows<Giveaway & { n: number; undelivered: number; deleted_at: Date | null }>(`select g.*, (select count(*) from participants p where p.giveaway_id = g.id) n,
      (select count(*) from current_winners w left join prize_claims c using (draw_id, place, user_id) where w.giveaway_id = g.id and c.delivered_at is null) undelivered
      from giveaways g where (deleted_at is not null) = $1 order by ${trash ? 'deleted_at' : 'id'} desc`, [trash]);
    const gone = owner ? Number((await db.one('select count(*) n from giveaways where deleted_at is not null'))!.n) : 0;
    return view(req, reply, trash ? 'Удалённые розыгрыши' : 'Розыгрыши', html`<div class="top"><h1>${trash ? 'Удалённые розыгрыши' : 'Розыгрыши'}</h1><div class="row">${trash ? html`<a class="btn sec" href="/giveaways">Все розыгрыши</a>` : gone ? html`<a class="btn sec" href="/giveaways?deleted=1">Удалённые (${num(gone)})</a>` : ''}${can(req.admin, 'giveaways') && !trash ? html`<a class="btn" href="/giveaways/new">Создать розыгрыш</a>` : ''}</div></div>
      <div class="card">${list.length ? html`<div class="scroll"><table><tr><th>Название</th><th>Статус</th><th>Начало</th><th>Окончание</th><th class="n">Участников</th>${owner ? html`<th>${trash ? 'Удалён' : 'Действия'}</th>` : ''}</tr>
      ${list.map((g) => html`<tr><td>${trash ? g.title : html`<a href="/giveaways/${g.id}">${g.title}</a>`}</td><td>${gBadge(g)}</td><td>${date(g.starts_at)}</td><td>${date(g.ends_at)}</td><td class="n">${num(g.n)}</td>${!owner ? '' : trash
        ? html`<td>${date(g.deleted_at)}<form method="post" action="/giveaways/${g.id}/action">${csrf(req)}<input type="hidden" name="action" value="restore"><button class="sec small">Восстановить</button></form></td>`
        : html`<td class="del">${DELETABLE.includes(g.status) ? deleteForm(req, g) : html`<span class="mut">Сначала завершите или отмените</span>`}</td>`}</tr>`)}</table></div>` : html`<p class="mut">${trash ? 'Удалённых розыгрышей нет.' : 'Розыгрышей пока нет.'}</p>`}${help('Что значат статусы', [['Черновик', 'Участники его не видят, менять можно всё.'], ['Запланирован', 'Запущен, но дата начала ещё не наступила. Начнётся сам.'], ['Активен', 'Бот принимает участников и начисляет билеты.'], ['Приостановлен', 'Новые участники и билеты временно не принимаются, накопленные билеты сохраняются. Дата окончания не сдвигается.'], ['Завершён', 'Приём закрыт, можно выбирать победителей и публиковать итоги.'], ['Отменён', 'Закрыт без победителей, вернуть нельзя.']])}</div>`);
  });

  const parseForm = (b: Record<string, unknown>): GiveawayInput => ({
    title: one(b.title), description: one(b.description).replace(/\r/g, ''), rules: one(b.rules).replace(/\r/g, ''), banner: one(b.banner).trim() || null,
    starts_at: one(b.starts_at).slice(0, 16), ends_at: one(b.ends_at).slice(0, 16), channels: many(b.channel).map((s) => s.trim()).filter(Boolean),
    prizes: many(b.prize_title).map((t, i) => ({ title: t.trim(), description: (many(b.prize_desc)[i] ?? '').trim() })).filter((p) => p.title || p.description),
    base_tickets: Number(one(b.base_tickets) || 1), tickets_per_referral: Number(one(b.tickets_per_referral) || 1),
    bonus_every: Number(one(b.bonus_every) || 0), bonus_tickets: Number(one(b.bonus_tickets) || 0), one_prize_per_user: one(b.one_prize_per_user) === 'on', referral_new_users_only: one(b.referral_old_users) !== 'on', block_subscribed: one(b.block_subscribed) === 'on', referral_new_subs_only: one(b.referral_new_subs_only) === 'on',
    claim_hours: Number(one(b.claim_hours) || 48),
  });
  const form = (req: FastifyRequest, id: number | null, i: GiveawayInput, active: boolean) => html`<div class="top"><h1>${id ? 'Изменить розыгрыш' : 'Новый розыгрыш'}</h1></div>
    ${active ? html`<div class="flash">Розыгрыш идёт. Призы, канал и правила начисления билетов менять нельзя: участники вступали на этих условиях.</div>` : ''}
    <form method="post" enctype="multipart/form-data" action="${id ? `/giveaways/${id}` : '/giveaways'}">${csrf(req)}
    <div class="card"><h2>1. О розыгрыше</h2>
    <label>Название<small>Участники видят его в меню бота, в уведомлениях и в посте с итогами.</small><input name="title" required maxlength="200" value="${i.title}" placeholder="Новогодний розыгрыш Nova Donat"></label>
    <label>Описание<small>Пара предложений о розыгрыше. Призы здесь перечислять не нужно. Можно оставить пустым.</small><textarea name="description" maxlength="2500">${i.description}</textarea></label></div>
    <div class="card"><h2>2. Сроки</h2>
    <div class="two"><label>Начало<small>Если время уже наступило, розыгрыш начнётся сразу после запуска.</small><input type="datetime-local" name="starts_at" required value="${i.starts_at}" ${active ? 'readonly' : ''}></label>
    <label>Окончание<small>Бот сам остановит приём. Победителей вы выберете потом кнопкой.</small><input type="datetime-local" name="ends_at" required value="${i.ends_at}"></label></div>
    <div class="row" hidden><span class="mut">Длительность:</span>${[3, 7, 14, 30].map((d) => html`<button type="button" class="sec small" data-days="${d}">${d} ${d === 3 ? 'дня' : 'дней'}</button>`)}</div>
    <p class="mut note">Время указано по часовому поясу ${tz}.</p></div>
    ${active ? '' : html`<div class="card" data-list><h2>3. Канал для подписки</h2>
    <p class="mut">Без подписки билеты не начисляются. Сначала сделайте бота администратором канала. Итоги выйдут в первом канале из списка.</p>
    ${(i.channels.length ? i.channels : ['']).map((c) => html`<div class="item one"><input name="channel" data-label="Канал" aria-label="Канал" value="${c}" placeholder="@novadonat или ссылка t.me"><button type="button" class="sec small" data-del data-js hidden title="Убрать" aria-label="Убрать канал">✕</button></div>`)}
    <button type="button" class="sec" data-add data-js hidden>+ Добавить ещё канал</button></div>
    <div class="card" data-list><h2>4. Призы</h2>
    <p class="mut">Одна строка — один победитель. Если одинаковых призов несколько, добавьте строку для каждого.</p>
    ${(i.prizes.length ? i.prizes : [{ title: '', description: '' }]).map((p, n) => html`<div class="item prize"><span class="num">${n + 1}</span><input name="prize_title" data-label="Приз, место" aria-label="Приз, место ${n + 1}" value="${p.title}" maxlength="200" placeholder="Приз, например Telegram Premium на год"><input name="prize_desc" data-label="Пояснение, место" aria-label="Пояснение, место ${n + 1}" value="${p.description}" maxlength="300" placeholder="Пояснение, необязательно"><span class="btns"><button type="button" class="sec small" data-up data-js hidden title="Поднять выше" aria-label="Поднять выше">↑</button><button type="button" class="sec small" data-del data-js hidden title="Убрать" aria-label="Убрать приз">✕</button></span></div>`)}
    <div class="row"><button type="button" data-add data-js hidden>+ Добавить приз</button><span class="mut count" aria-live="polite"></span></div></div>`}
    ${active ? '' : html`<div class="card"><h2>5. Кто может участвовать</h2>
    <label class="chk"><input type="checkbox" name="block_subscribed" ${i.block_subscribed ? 'checked' : ''}><span>Уже подписан на канал — по ссылке друга участвовать нельзя<small>Бот проверяет подписку в момент перехода. Такой человек не участвует, и билета за него нет. Подписчики канала участвуют через кнопку под постом. Если выключить, уже подписанный друг сможет участвовать.</small></span></label>
    <label class="chk"><input type="checkbox" name="referral_old_users" ${i.referral_new_users_only ? '' : 'checked'}><span>Участвовал в прошлых розыгрышах — засчитывать снова<small>За такого друга дают билет, как за нового. Участвовать сам он может в любом случае. Если выключить, билет дают только за тех, кто впервые в боте.</small></span></label></div>`}
    <details class="card"><summary>Дополнительно: картинка, правила${active ? '' : ', билеты, срок ответа'}. Можно не менять</summary><br>
    <label>Картинка<small>JPG или PNG до 10 МБ. После сохранения бот пришлёт её вам в Telegram.${i.banner ? ' Сейчас картинка есть, новый файл её заменит.' : ''}</small><input type="file" name="file" accept="image/jpeg,image/png"></label><input type="hidden" name="banner" value="${i.banner ?? ''}">
    ${i.banner ? html`<label class="chk"><input type="checkbox" name="remove_banner"><span>Убрать картинку</span></label>` : ''}
    <label>Ваши правила<small>Например, как и когда выдаются призы. О билетах, подписке и случайном выборе бот напишет сам.</small><textarea name="rules" maxlength="2500">${i.rules}</textarea></label>
    ${active ? '' : html`<div class="two"><label>Билетов за участие<small>За подписку на канал. Обычно 1.</small><input type="number" name="base_tickets" min="0" max="1000" required value="${i.base_tickets}"></label>
    <label>Билетов за каждого друга<small>Когда друг подписался. При 1 и 1 участник с 10 друзьями имеет 11 билетов.</small><input type="number" name="tickets_per_referral" min="0" max="1000" required value="${i.tickets_per_referral}"></label></div>
    <p><b>Бонус за нескольких друзей</b><br><span class="mut">Например, 5 и 2: за каждые 5 подписавшихся друзей участник получает ещё 2 билета сверх обычных. С 10 друзьями это 4 билета. Если друг отпишется, бонус пересчитается. 0 и 0 — без бонуса.</span></p>
    <div class="two"><label>За каждые столько друзей<input type="number" name="bonus_every" min="0" max="1000" required value="${i.bonus_every}"></label>
    <label>Ещё билетов<input type="number" name="bonus_tickets" min="0" max="1000" required value="${i.bonus_tickets}"></label></div>
    <label class="chk"><input type="checkbox" name="one_prize_per_user" ${i.one_prize_per_user ? 'checked' : ''}><span>Один человек — один приз<small>Если выключить, участник с большим числом билетов может выиграть несколько призов.</small></span></label>
    <label class="chk"><input type="checkbox" name="referral_new_subs_only" ${i.referral_new_subs_only ? 'checked' : ''}><span>Не давать билет за друга, который уже был подписан<small>Важно, только если выше разрешено участвовать уже подписанным: сам друг участвует, а пригласивший билета не получает.</small></span></label>
    <label>Срок ответа победителя, часов<small>Победитель нажимает в боте «Я на связи». Если не успел, вы получите сообщение и сможете заменить его: сам бот никого не заменяет. Срок указан в правилах. 0 — без срока.</small><input type="number" name="claim_hours" min="0" max="720" required value="${i.claim_hours}"></label>`}</details>
    <p class="mut">${active ? 'Изменения сразу увидят участники.' : 'Сохранение ничего не запускает: на следующей странице вы всё проверите и нажмёте «Запустить».'}</p>
    <div class="row"><button>Сохранить</button><a class="btn sec" href="${id ? `/giveaways/${id}` : '/giveaways'}">Отмена</a></div></form>`;

  app.get('/giveaways/new', async (req, reply) => {
    need(req, 'giveaways');
    const now = Date.now();
    return view(req, reply, 'Новый розыгрыш', form(req, null, { title: '', description: '', rules: '', banner: null, starts_at: local(new Date(now)), ends_at: local(new Date(now + 14 * 864e5)), channels: [], prizes: [], base_tickets: 1, tickets_per_referral: 1, bonus_every: 0, bonus_tickets: 0, one_prize_per_user: true, referral_new_users_only: false, referral_new_subs_only: true, block_subscribed: true, claim_hours: 48 }, false));
  });
  app.get('/giveaways/:id/edit', async (req, reply) => {
    need(req, 'giveaways');
    const g = await getGiveaway(db, paramId(req));
    if (!g) throw new UserError('Розыгрыш не найден');
    const ch = await getChannels(db, g.id);
    return view(req, reply, 'Изменить розыгрыш', form(req, g.id, { ...g, starts_at: local(g.starts_at), ends_at: local(g.ends_at), channels: ch.map((c) => /^https:\/\/t\.me\/[A-Za-z]\w{3,}$/.test(c.url) ? '@' + c.url.slice(13) : String(c.chat_id)), prizes: await getPrizes(db, g.id) }, g.status === 'active'));
  });
  const save = async (req: FastifyRequest, reply: any, id: number | null) => {
    need(req, 'giveaways');
    const b = body(req);
    const input = parseForm(b);
    if (one(b.remove_banner) === 'on') input.banner = null;
    try {
      if (Buffer.isBuffer(b.file) && b.file.length) {
        const png = b.file.subarray(0, 4).toString('hex') === '89504e47', jpg = b.file.subarray(0, 3).toString('hex') === 'ffd8ff';
        if (!png && !jpg) throw new UserError('Баннер должен быть в формате JPG или PNG');
        try {
          const m = await bot.api.sendPhoto(req.admin.user_id, new InputFile(b.file, png ? 'banner.png' : 'banner.jpg'), { caption: 'Баннер розыгрыша' });
          input.banner = m.photo.at(-1)!.file_id;
        } catch (e) { if (e instanceof GrammyError) throw new UserError('Telegram не принял картинку: ' + e.description); throw e; }
      } else if (input.banner && !/^(https:\/\/\S+|[\w-]{20,})$/.test(input.banner)) throw new UserError('Ссылка на баннер должна начинаться с https://');
      const gid = await saveGiveaway(db, bot.api, bot.botInfo.id, tz, req.admin.user_id, id, input);
      return done(reply, '/giveaways/' + gid, 'Розыгрыш сохранён');
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      const g = id ? await getGiveaway(db, id) : undefined; // введённое не теряется
      return view(req, reply, 'Розыгрыш', form(req, id, input, g?.status === 'active'), { err: e.message, status: 400 });
    }
  };
  app.post('/giveaways', (req, reply) => save(req, reply, null));
  app.post('/giveaways/:id', (req, reply) => save(req, reply, paramId(req)));

  app.get('/giveaways/:id', async (req, reply) => {
    const id = paramId(req);
    const g = await getGiveaway(db, id);
    if (!g) return view(req, reply, 'Не найдено', html`<h1>Розыгрыш не найден</h1>`, { status: 404 });
    const [prizes, channels, winners, draws, sources, top] = await Promise.all([getPrizes(db, id), getChannels(db, id), currentWinners(db, id),
      db.rows('select * from draws where giveaway_id = $1 order by draw_no desc', [id]), sourceReport(db, id), leaderboard(db, id, 0, 10)]);
    const s = (await db.one(`select count(*) total, count(*) filter (where status='active') active, count(*) filter (where status='pending') pending,
      count(*) filter (where status='inactive') inactive, count(*) filter (where status in ('restricted','disqualified')) moderated,
      coalesce(sum(tickets) filter (where status='active'),0) tickets, (select count(*) from referrals where giveaway_id=$1 and status='confirmed') refs from participants where giveaway_id=$1`, [id]))!;
    const contact = await getContact(db);
    const running = draws.find((d) => d.status === 'verifying');
    const checked = running ? (await db.one(`select count(*) n from participants where giveaway_id=$1 and status='active' and checked_at >= $2`, [id, running.started_at]))!.n : 0;
    const act = (action: string, label: string, cls = '') => html`<form method="post" action="/giveaways/${id}/action">${csrf(req)}<input type="hidden" name="action" value="${action}"><button class="${cls}">${label}</button></form>`;
    const confirmAct = (action: string, label: string, warn: string) => html`<details><summary>${label}</summary><form method="post" action="/giveaways/${id}/action">${csrf(req)}<input type="hidden" name="action" value="${action}"><label class="chk"><input type="checkbox" name="confirm" value="yes" required><span>${warn}</span></label><button class="bad">${label}</button></form></details>`;
    const mg = can(req.admin, 'giveaways'), dr = can(req.admin, 'draw');
    const assignments = assignmentList(g.assignment);
    const canAssign = dr && g.status === 'active' && g.ends_at > new Date();
    const available = prizes.filter(p => !assignments.some(a => a.place === p.place));
    const completed = draws.some((d) => d.status === 'completed');
    const publishing = draws.some(d => d.status === 'completed' && d.auto_publish_pending);
    const automatic = !!g.auto_results_by;
    // Подсказка только для панели. Рейтинг уже отсортирован с учётом времени приглашений.
    const first = winners.find(w => w.place === 1);
    const gift = dr && g.status === 'finished' && draws[0]?.status === 'completed' && first?.draw_id === draws[0].id
      ? top.rows.find(r => r.confirmed_referrals > 0 && r.user_id !== first.user_id) : undefined;
    const giftPlaces = gift ? winners.filter(w => w.user_id === gift.user_id).map(w => w.place) : [];
    const won = winners.filter((w) => w.claim), given = won.filter((w) => w.delivered_at).length;
    const late = won.filter((w) => !w.delivered_at && !w.responded_at && w.deadline_at && w.deadline_at <= new Date()).length;
    const answer = (w: any): [string, string] => w.delivered_at ? ['Приз выдан', 'ok'] : w.responded_at ? ['На связи', 'ok'] : !w.deadline_at ? ['Ждём ответа', ''] : w.deadline_at <= new Date() ? ['Не ответил в срок', 'bad'] : [`Ждём до ${date(w.deadline_at)}`, 'warn'];
    const winnerForm = (w: any, what: string, inner: V) => html`<form method="post" action="/giveaways/${id}/winner/${what}">${csrf(req)}<input type="hidden" name="place" value="${w.place}"><input type="hidden" name="user_id" value="${w.user_id}">${inner}</form>`;
    const manage = (w: any) => html`${w.claim ? winnerForm(w, 'delivered', w.delivered_at ? html`<button class="sec small" name="value" value="0">Снять отметку</button>` : html`<button class="small" name="value" value="1">Приз выдан</button>`) : ''}
      ${w.delivered_at ? '' : html`<details><summary>Заменить</summary>${winnerForm(w, 'replace', html`<p class="mut">Бот случайно выберет другого участника из того же списка билетов и проверит его подписку. Остальные победители не изменятся. Отменить замену нельзя.</p>
        <label>Причина<small>Сохранится в журнале и протоколе, участники её не увидят.</small><input name="reason" required minlength="5" maxlength="300" placeholder="Не ответил в срок"></label>
        ${w.claim ? html`<label class="chk"><input type="checkbox" name="announce" checked><span>Написать о новом победителе в канал</span></label>` : ''}<button class="bad">Заменить победителя</button>`)}</details>`}`;
    const showPost = mg && ['draft', 'scheduled', 'active'].includes(g.status) && channels.length && prizes.length;
    const canAnnounce = mg && isAccepting(g) && channels[0];
    const canAd = mg && ['draft', 'scheduled', 'active'].includes(g.status);
    const pct = (n: number, of: number) => of ? html` <span class="mut">(${Math.round(n / of * 100)}%)</span>` : '';
    const missing = [...(channels.length ? [] : ['канал']), ...(prizes.length ? [] : ['призы']), ...(g.ends_at > new Date() ? [] : ['дату окончания в будущем'])];
    const step = (title: string, text: V, button: V = '', done?: number) => html`<div class="card next"><div><h2>${title}</h2><p>${text}</p>${done === undefined ? '' : html`<div class="time" role="img" aria-label="Прошло ${Math.round(Math.min(1, done) * 100)}% срока"><i style="width:${Math.round(Math.min(1, Math.max(0, done)) * 100)}%"></i></div>`}</div>${button}</div>`;
    const next = g.status === 'draft' ? (missing.length
        ? step('Осталось заполнить', `Перед запуском укажите: ${missing.join(', ')}.`, mg ? html`<a class="btn" href="/giveaways/${id}/edit">Заполнить</a>` : '')
        : step('Всё готово к запуску', 'Проверьте условия и призы ниже: после запуска изменить призы, канал и билеты будет нельзя.', mg ? act('launch', 'Запустить') : ''))
      : g.status === 'scheduled' ? step('Ждём начала', `Розыгрыш начнётся сам ${date(g.starts_at)}.`)
      : g.status === 'active' && g.is_paused ? step('Приостановлен', 'Новые участники и билеты не принимаются. Накопленные билеты сохраняются, дата окончания не сдвигается.')
      : g.status === 'active' && automatic ? step('Розыгрыш идёт', 'Когда розыгрыш закончится, бот проверит подписки, выберет победителей и опубликует итоги.')
      : g.status === 'active' ? step('Розыгрыш идёт', `Приём закончится сам ${date(g.ends_at)}. ${g.announced_at ? 'После этого здесь появится кнопка выбора победителей.' : 'Чтобы люди о нём узнали, опубликуйте анонс ниже.'}`, '', (Date.now() - +g.starts_at) / (+g.ends_at - +g.starts_at))
      : running?.auto_publish_pending ? step('Идёт проверка подписок', 'После проверки бот сам опубликует итоги.')
      : publishing ? step('Итоги публикуются', 'После публикации бот отправит личные сообщения победителям.')
      : g.status === 'finished' && !running && !completed ? step('Выберите победителей', 'Приём закончен. Проверьте отмеченных участников, если они есть, затем нажмите кнопку в блоке «Победители».')
      : g.status === 'finished' && completed && !running && !g.results_published_at ? step('Проверьте и опубликуйте итоги', 'Победители выбраны, но участники о них ещё не знают. Проверьте список и предпросмотр ниже, затем нажмите «Опубликовать итоги».')
      : won.length && !running && late ? step('Кто-то не ответил', `Не ответили в срок: ${late}. Можно подождать, написать лично или нажать «Заменить» рядом с победителем.`)
      : won.length && !running && given < won.length ? step('Выдайте призы', `Выдано ${given} из ${won.length}. Когда победитель ответит, свяжитесь с ним, передайте приз и нажмите «Приз выдан».`)
      : won.length && !running ? step('Все призы выданы', 'Розыгрыш полностью закончен.')
      : '';
    return view(req, reply, g.title, html`<div class="top"><div><h1>${g.title}</h1>${gBadge(g)} <span class="mut">${date(g.starts_at)} — ${date(g.finished_at ?? g.ends_at)}</span></div>
      <div class="row">${mg && ['draft', 'scheduled', 'active'].includes(g.status) ? html`<a class="btn sec" href="/giveaways/${id}/edit">Изменить</a>` : ''}
      ${mg && g.status === 'scheduled' ? act('unschedule', 'Вернуть в черновик', 'sec') : ''}
      ${mg && g.status === 'active' ? (g.is_paused ? act('resume', 'Возобновить') : act('pause', 'Приостановить', 'sec')) : ''}
      ${mg ? html`<form method="post" action="/giveaways/${id}/copy">${csrf(req)}<button class="sec" title="Новый черновик с теми же условиями">Создать копию</button></form>` : ''}<a class="btn sec" href="/giveaways/${id}/participants">Участники</a></div></div>
      ${next}
      ${['draft', 'scheduled'].includes(g.status) ? '' : html`<div class="tiles">${tile('Зарегистрировано', s.total, 'Все, кто открыл этот розыгрыш в боте')}${tile('Участвуют', s.active, 'Подписаны, их билеты действуют')}${tile('Не подписались', s.pending, 'Открыли бота, но подписку не подтвердили; билетов нет')}${tile('Отписались', s.inactive, 'Ушли из канала; билеты вернутся, если подпишутся до конца')}${tile('Ограничены', s.moderated, 'Ограничены или дисквалифицированы администратором')}${tile('Приглашений', s.refs, 'Приглашённые друзья, которые сейчас подписаны')}${tile('Билетов в игре', s.tickets, 'Из них случайно выбираются победители')}</div>`}
      ${['draft', 'scheduled', 'active'].includes(g.status) && g.ends_at > new Date() && (dr || automatic) ? html`<div class="card">
        <h2>Автоматическое подведение итогов ${badge(automatic ? ['Включено', 'ok'] : ['Выключено', ''])}</h2>
        <p>Если включить этот режим, ${date(g.ends_at)} бот начнёт проверку подписок. Затем он выберет победителей и без подтверждения опубликует итоги в канале ${channels[0]?.title ?? ''}. Личное сообщение получат только победители.</p>
        <p class="mut">Пауза не меняет срок. Если завершить розыгрыш вручную, итоги тоже нужно будет опубликовать вручную.</p>
        ${dr ? html`<form method="post" action="/giveaways/${id}/auto-results">${csrf(req)}
          <button class="${automatic ? 'sec' : ''}" name="enabled" value="${automatic ? '0' : '1'}">${automatic ? 'Выключить автопубликацию' : 'Включить автопубликацию'}</button>
        </form>` : ''}
      </div>` : ''}
      ${assignments.length || canAssign ? html`<div class="card">
        <h2>Выбор организатора</h2>
        ${canAssign ? html`<p class="mut">Можно закрепить до двух мест. Укажите их в правилах и проверьте ранее опубликованные анонсы. Бот не добавляет эту информацию автоматически. Если у участника не останется действующих билетов, его место разыграется случайно.</p>` : ''}
        ${assignments.map(a => html`<p><strong>${a.place} место закреплено за <a href="/users/${a.user_id}">ID ${a.user_id}</a></strong> · ${prizes.find(p => p.place === a.place)?.title}</p>
          ${canAssign ? html`<div class="row">
            <details><summary>Изменить назначение</summary>
              <form method="post" action="/giveaways/${id}/assignment">${csrf(req)}
                <input type="hidden" name="place" value="${a.place}"><input type="hidden" name="expected" value="${a.user_id}">
                <label>Новый участник<input name="target" placeholder="@username или Telegram ID" required></label>
                <button>Изменить ${a.place} место</button>
              </form>
            </details>
            <form method="post" action="/giveaways/${id}/assignment">${csrf(req)}
              <input type="hidden" name="place" value="${a.place}"><input type="hidden" name="expected" value="${a.user_id}">
              <button class="sec small" name="clear" value="yes">Снять назначение с места №${a.place}</button>
            </form>
          </div>` : ''}`)}
        ${canAssign && assignments.length < 2 && available.length ? html`
          <form method="post" action="/giveaways/${id}/assignment">${csrf(req)}
            <label>Участник<input name="target" placeholder="@username или Telegram ID" required></label>
            <label>Свободное место<select name="place">${available.map(p => html`<option value="${p.place}">${p.place}. ${p.title}</option>`)}</select></label>
            <button>${assignments.length ? 'Закрепить ещё одно место' : 'Закрепить место'}</button>
          </form>
        ` : ''}
      </div>` : ''}
      ${showPost ? html`<div class="card"><h2>Анонс в канал</h2>
        <p class="mut">${canAnnounce ? g.announced_at ? `Опубликован ${date(g.announced_at)}. Ближе к концу розыгрыша можно напомнить о нём ещё раз.` : 'Так пост увидят подписчики. Проверьте его и нажмите «Опубликовать».' : g.is_paused ? 'Розыгрыш приостановлен. Опубликовать анонс можно после возобновления.' : 'Так будет выглядеть пост. Пока его никто не видит: опубликовать можно, когда розыгрыш начнётся.'} Текст, призы и картинка берутся из розыгрыша, изменить их можно кнопкой «Изменить» вверху.${req.admin.role === 'owner' ? html` <a href="/texts/announce">Изменить оформление поста</a>` : ''}</p>
        <div class="post">${g.banner ? /^https:/.test(g.banner) ? html`<span class="mut">[картинка: ${g.banner}]</span>\n\n` : html`<img src="/giveaways/${id}/banner" alt="Картинка розыгрыша">` : ''}${new Raw(announceText(g, prizes, channels, tz, g.banner ? 1000 : 4000))}<span class="fake">${tpl('btn_participate')}</span></div>
        <div class="row">${canAnnounce ? html`<form method="post" action="/giveaways/${id}/announce">${csrf(req)}<input type="hidden" name="seen" value="${g.announce_count}"><button class="${g.announced_at ? 'sec' : ''}">Опубликовать ${g.announced_at ? 'ещё раз ' : ''}в «${channels[0]!.title}»</button></form>` : ''}
        <form method="post" action="/giveaways/${id}/announce">${csrf(req)}<input type="hidden" name="sample" value="1"><button class="sec">Прислать мне образец</button></form></div></div>` : ''}
      ${g.status === 'finished' ? html`<div class="card"><h2>Победители</h2>
        ${running ? html`<p>Идёт перепроверка подписок: ${num(checked)} из ${num(s.active)}. Страница обновляется сама.</p>` : ''}
        ${winners.length ? html`<div class="scroll"><table class="win"><tr><th>Место</th><th>Победитель</th><th>Приз</th><th class="n">Билетов</th>${won.length ? html`<th>Ответ</th>` : ''}${dr && !running && !publishing ? html`<th>Действия</th>` : ''}</tr>
          ${winners.map((w) => html`<tr><td>${w.place}<span class="m"> место</span></td><td><a href="/users/${w.user_id}">${name(w)}</a>${w.replaced ? html` <span class="badge">замена</span>` : ''}${w.bot_blocked ? html` <span class="badge warn">заблокировал бота</span>` : ''}${w.participant_status !== 'active' ? html` ${badge(P_STATUS[w.participant_status]!)}` : ''}</td><td>${w.prize}</td><td class="n"><span class="m">Билетов: </span>${num(w.tickets)}</td>${won.length ? html`<td>${w.claim ? badge(answer(w)) : ''}</td>` : ''}${dr && !running && !publishing ? html`<td class="act">${manage(w)}</td>` : ''}</tr>`)}</table></div>
          ${prizes.length > winners.length ? html`<p class="mut">Участников меньше, чем призов: ${prizes.length - winners.length} мест не разыграно.</p>` : ''}<br>` : ''}
        ${dr && !running && !completed ? html`<p class="mut">Бот проверит подписки и исключит недействительные билеты. После выбора вы сможете проверить список и опубликовать итоги в канале.</p><form method="post" action="/giveaways/${id}/draw">${csrf(req)}<label class="chk"><input type="checkbox" name="confirm" value="yes" required><span>Приём участников окончен, модерация завершена</span></label><button>Выбрать победителей</button></form>` : ''}
        ${dr && completed && !running && !publishing ? html`${g.results_published_at ? html`<p class="mut">Итоги опубликованы ${date(g.results_published_at)}.</p>` : html`<h2>Предпросмотр итогов</h2><p class="mut">Результат пока видят только администраторы. Так будет выглядеть пост в «${channels[0]?.title ?? ''}»:${req.admin.role === 'owner' ? html` <a href="/texts/results">Изменить оформление поста</a>` : ''}</p>
          <div class="post">${new Raw(resultsText(g, winners, contact))}</div>${contact ? '' : html`<p class="mut">⚠️ Ник администратора не указан, поэтому предупреждения о мошенниках в сообщениях не будет. ${req.admin.role === 'owner' ? html`<a href="/settings">Указать в настройках</a>` : 'Его может указать владелец в настройках.'}</p>`}
          <p class="mut">Пост выйдет в канале. Личное сообщение с кнопкой «Я на связи» получат только победители. Отозвать отправку нельзя.</p>
          <div class="row"><form method="post" action="/giveaways/${id}/publish">${csrf(req)}<button>Опубликовать итоги</button></form><form method="post" action="/giveaways/${id}/publish">${csrf(req)}<input type="hidden" name="sample" value="1"><button class="sec">Прислать мне образец</button></form></div>`}
          <details><summary>Выбрать всех победителей заново</summary><form method="post" action="/giveaways/${id}/draw">${csrf(req)}<p>Изменятся сразу все победители. Если проблема с одним, нажмите «Заменить» в его строке. Прежний результат останется в истории, причина попадёт в журнал.${g.results_published_at ? ' Итоги уже опубликованы: новый результат потребует новой публикации.' : ''}</p>
          <label>Причина<input name="reason" required minlength="5"></label><label>Для подтверждения введите слово ПОВТОРИТЬ<input name="word" required autocomplete="off"></label><button class="bad">Выбрать повторно</button></form></details>` : ''}
        ${draws.length ? html`<details><summary>История выборов (${draws.length})</summary><div class="scroll"><table><tr><th>№</th><th>Дата</th><th>Состояние</th><th>Участников / билетов</th><th>Протокол</th></tr>
          ${draws.map((d) => html`<tr><td>${d.draw_no}</td><td>${date(d.completed_at ?? d.started_at)}</td><td>${{ verifying: 'Перепроверка', completed: 'Действует', failed: 'Не выполнен', superseded: 'Заменён' }[d.status as string]}${d.error ? html`<br><span class="mut">${d.error}</span>` : ''}${d.reason ? html`<br><span class="mut">Причина: ${d.reason}</span>` : ''}</td><td>${d.entries_count ? `${num(d.entries_count)} / ${num(d.total_tickets)}` : '—'}</td><td>${d.seed && dr ? html`<a href="/draws/${d.id}">Скачать JSON</a>` : '—'}</td></tr>`)}</table></div></details>` : ''}</div>` : ''}
      ${gift ? html`<section class="card" aria-labelledby="activity-gift">
        <div class="top"><h2 id="activity-gift">Подарок за активность</h2><span class="badge">Только в панели</span></div>
        <p><strong><a href="/users/${gift.user_id}">${name(gift)}</a></strong> · ID ${gift.user_id} · ${num(gift.confirmed_referrals)} ${plural(gift.confirmed_referrals, 'подтверждённое приглашение', 'подтверждённых приглашения', 'подтверждённых приглашений')}</p>
        ${gift.rank > 1 ? html`<p>Лидер по приглашениям занял первое место, поэтому предлагаем следующего участника рейтинга.</p>` : ''}
        ${giftPlaces.length ? html`<p>Участник уже в числе победителей. ${giftPlaces.length === 1 ? 'Занятое место' : 'Занятые места'} — ${giftPlaces.join(', ')}.</p>` : ''}
        <p class="mut">Подарок можно вручить отдельно. Бот не отправляет уведомление о нём и не включает его в публикацию итогов.</p>
      </section>` : ''}
      ${canAd || sources.length ? html`<div class="card"><h2>Реклама: откуда пришли люди</h2>
        <p class="mut">${canAd ? 'Создайте отдельную ссылку для каждого блогера или канала и отправьте ему. Здесь будет видно, сколько людей он привёл.' : 'Сколько участников привёл каждый источник.'}${['draft', 'scheduled'].includes(g.status) ? ' Ссылки начнут работать, когда розыгрыш начнётся.' : ''}</p>
        ${canAd ? html`<form class="row" method="post" action="/giveaways/${id}/ads">${csrf(req)}<input name="title" required maxlength="60" placeholder="Например: блогер Азиз" aria-label="Название ссылки" autocomplete="off" style="flex:1 1 220px;width:auto;margin:0"><button>+ Создать ссылку</button></form><br>` : ''}
        ${sources.length ? html`<table class="win"><tr><th>Источник</th><th class="n">Пришли</th><th class="n">Подписались</th><th class="n">Участвуют</th><th class="n">Их друзья</th></tr>
          ${sources.map((x) => { const link = x.ad ? `https://t.me/${bot.botInfo.username}?start=a_${x.ad.code}` : ''; return html`<tr><td><b>${x.label}</b>${x.ad ? html`<br><code>${link}</code><div class="row"><button type="button" class="sec small" data-copy="${link}" hidden>Скопировать</button>${mg && !x.came ? html`<form method="post" action="/giveaways/${id}/ads/delete">${csrf(req)}<input type="hidden" name="ad" value="${x.ad.id}"><button class="sec small">Удалить</button></form>` : ''}</div>` : ''}</td><td class="n"><span class="m">Пришли: </span>${num(x.came)}</td><td class="n"><span class="m">Подписались: </span>${num(x.subscribed)}${pct(x.subscribed, x.came)}</td><td class="n"><span class="m">Участвуют: </span>${num(x.active)}</td><td class="n"><span class="m">Их друзья: </span>${num(x.friends)}</td></tr>`; })}</table>` : ''}
        ${help('Что значат столбцы', [['Пришли', 'Впервые открыли этот розыгрыш по ссылке. Человек считается один раз, по первой ссылке.'], ['Подписались', 'Подтвердили подписку на канал. Сюда входят и те, кто был подписан раньше: Telegram не сообщает боту, когда человек подписался.'], ['Участвуют', 'Подписаны сейчас. Если число сильно меньше соседнего, люди подписались и ушли.'], ['Их друзья', 'Подтверждённые друзья, которых привели уже эти люди. Сами друзья считаются в строке «По ссылкам друзей».']])}</div>` : ''}
      ${help('Что значат статусы и кнопки', [['Черновик', 'Участники его не видят, менять можно всё.'], ['Запланирован', 'Запущен, но дата начала ещё не наступила. Начнётся сам.'], ['Активен', 'Бот принимает участников и начисляет билеты.'], ['Приостановлен', 'Новые участники и билеты временно не принимаются, накопленные билеты сохраняются. Дата окончания не сдвигается.'], ['Завершён', 'Приём закрыт, можно выбирать победителей и публиковать итоги.'], ['Отменён', 'Закрыт без победителей, вернуть нельзя.'], ['Кнопка «Изменить»', 'В черновике доступны все поля. После старта только название, описание, правила, баннер и дата окончания.'], ['Я на связи', 'Кнопка, которую бот присылает победителю. Если он молчит, бот один раз напомнит до конца срока. Нажал — в столбце «Ответ» появится «На связи», а вам придёт сообщение.'], ['Приз выдан', 'Отметка для вас, чтобы не выдать приз дважды. Участник её не видит. Выданный приз нельзя передать другому, пока отметка не снята.'], ['Заменить', 'Выбирает нового победителя на одно место, если прежний не ответил, отказался или нарушил правила.'], ['Выбрать всех заново', 'Меняет сразу всех победителей. Нужно редко, например если до выбора забыли исключить накрутку.'], ['Протокол JSON', 'Список билетов и случайное число, по которым можно проверить честность выбора. Содержит Telegram ID, целиком не публикуйте.']])}
      ${await growth(id)}
      <div class="cols"><div class="card"><h2>Условия</h2><dl><dt>Канал</dt><dd>${channels.length ? channels.map((c) => html`<a href="${c.url}" rel="noreferrer">${c.title}</a><br>`) : 'не указан'}</dd><dt>Билетов за участие</dt><dd>${g.base_tickets}</dd><dt>За приглашение</dt><dd>${g.tickets_per_referral}</dd><dt>Бонус</dt><dd>${g.bonus_every ? `ещё ${g.bonus_tickets} за каждые ${g.bonus_every} друзей` : 'нет'}</dd><dt>Призов на человека</dt><dd>${g.one_prize_per_user ? 'не больше одного' : 'без ограничений'}</dd><dt>Срок ответа</dt><dd>${g.claim_hours ? `${g.claim_hours} ч после публикации итогов` : 'без срока'}</dd><dt>Кого засчитывать</dt><dd>${[g.referral_new_subs_only && 'только новых подписчиков канала', g.referral_new_users_only && 'только новых для бота'].filter(Boolean).join(', ') || 'всех приглашённых'}</dd><dt>Уже подписанные</dt><dd>${g.block_subscribed ? 'не участвуют по ссылке друга' : 'участвуют'}</dd><dt>Прошлые участники</dt><dd>${g.referral_new_users_only ? 'участвуют, билета за них нет' : 'участвуют и засчитываются'}</dd><dt>Призы</dt><dd>${prizes.length ? prizes.map((p) => html`${p.place}. ${p.title}${p.description ? html` <span class="mut">${p.description}</span>` : ''}<br>`) : 'не указаны'}</dd></dl>
        ${mg && g.status === 'active' ? confirmAct('finish', 'Завершить розыгрыш', 'Остановить регистрацию и начисления. Возобновить их будет нельзя.') : ''}
        ${mg && ['draft', 'scheduled', 'active'].includes(g.status) ? confirmAct('cancel', 'Отменить розыгрыш', 'Отменить без выбора победителей. Вернуть розыгрыш будет нельзя.') : ''}
        ${req.admin.role === 'owner' && DELETABLE.includes(g.status) ? deleteForm(req, { id, status: g.status, undelivered: won.length - given }) : ''}</div>
      <div class="card"><h2>Лучшие по приглашениям</h2>${top.rows.length ? html`<table><tr><th>Место</th><th>Участник</th><th class="n">Приглашений</th></tr>${top.rows.map((r) => html`<tr><td>${r.rank}</td><td><a href="/users/${r.user_id}">${name(r)}</a></td><td class="n">${num(r.confirmed_referrals)}</td></tr>`)}</table>` : html`<p class="mut">Участников пока нет.</p>`}<p><br><a href="/giveaways/${id}/participants">Все участники</a></p></div></div>`, { refresh: running || publishing ? 5 : undefined });
  });

  const SORT: Record<string, [string, string]> = { refs: ['Сначала больше друзей', 'p.confirmed_referrals desc, p.last_referral_at, p.user_id'], tickets: ['Сначала больше билетов', 'p.tickets desc, p.user_id'], new: ['Сначала новые', 'p.created_at desc, p.user_id'] };
  const pick = (req: FastifyRequest) => {
    const v = req.query as Record<string, unknown>, q = one(v.q).trim().replace(/^@/, '').slice(0, 100), status = P_STATUS[one(v.status)] ? one(v.status) : '', source = one(v.source).slice(0, 60), sort = Object.hasOwn(SORT, one(v.sort)) ? one(v.sort) : 'refs';
    return { q, status, source, sort, qs: new URLSearchParams({ q, status, source, sort }).toString(),
      where: `p.giveaway_id = $1 and ($2 = '' or p.status = $2) and ($3 = '' or p.source = $3) and ($4 = '' or u.id::text = $4 or lower(u.username) like $5 or lower(concat_ws(' ', u.first_name, u.last_name)) like $5)`,
      args: [paramId(req), status, source, q, q.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%'] };
  };
  const adNames = async (id: number) => new Map((await db.rows('select id, title from ad_links where giveaway_id = $1', [id])).map((a) => ['ad:' + a.id, a.title as string]));

  app.get('/giveaways/:id/participants', async (req, reply) => {
    const id = paramId(req), size = 50, f = pick(req), mod = can(req.admin, 'moderation');
    const g = await getGiveaway(db, id);
    if (!g) throw new UserError('Розыгрыш не найден');
    const from = `from participants p join users u on u.id = p.user_id where ${f.where}`;
    const [ads, sources, total] = await Promise.all([adNames(id), db.rows('select distinct source from participants where giveaway_id = $1 order by 1', [id]), db.one(`select count(*) n ${from}`, f.args).then((x) => Number(x!.n))]);
    const n = Math.max(1, Math.ceil(total / size)), page = Math.min(pageOf(req), n - 1);
    const rows = await db.rows(`select p.*, u.username, u.first_name, u.last_name, u.needs_review ${from} order by ${SORT[f.sort]![1]} limit $6 offset $7`, [...f.args, size, page * size]);
    const src = (x: string) => ads.get(x) ?? sourceLabel(x);
    return view(req, reply, 'Участники', html`<div class="top"><div><h1>Участники</h1><a href="/giveaways/${id}">← ${g.title}</a></div>${mod ? html`<a class="btn sec" href="/giveaways/${id}/participants.csv?${f.qs}">Скачать для Excel</a>` : ''}</div>
      <div class="card"><form class="row filters"><input name="q" value="${f.q}" placeholder="Имя, username или ID" aria-label="Поиск"><select name="status" aria-label="Статус"><option value="">Все статусы</option>${Object.entries(P_STATUS).map(([k, v]) => html`<option value="${k}" ${k === f.status ? 'selected' : ''}>${v[0]}</option>`)}</select>
        <select name="source" aria-label="Источник"><option value="">Все источники</option>${sources.map((x) => html`<option value="${x.source}" ${x.source === f.source ? 'selected' : ''}>${src(x.source)}</option>`)}</select>
        <select name="sort" aria-label="Порядок">${Object.entries(SORT).map(([k, v]) => html`<option value="${k}" ${k === f.sort ? 'selected' : ''}>${v[0]}</option>`)}</select><button>Показать</button></form>
      <p class="mut">Найдено: ${num(total)}</p>
      ${rows.length ? html`<div class="scroll"><table><tr>${mod ? html`<th class="ck"><input type="checkbox" data-all hidden aria-label="Отметить всех на странице"></th>` : ''}<th>Участник</th><th>Статус</th><th class="n">Приглашений</th><th class="n">Билетов</th><th>Источник</th><th>Регистрация</th></tr>
      ${rows.map((p) => html`<tr>${mod ? html`<td class="ck"><input type="checkbox" name="users" value="${p.user_id}" form="bulk" aria-label="Отметить ${name(p)}"></td>` : ''}<td><a href="/users/${p.user_id}">${name(p)}</a>${p.needs_review ? html` ${badge(['Проверить', 'warn'])}` : ''}</td><td>${badge(pStatus(p))}</td><td class="n">${num(p.confirmed_referrals)}</td><td class="n">${num(p.status === 'active' ? p.tickets : 0)}</td><td>${src(p.source)}</td><td>${date(p.created_at)}</td></tr>`)}</table></div>` : html`<p class="mut">Никого не найдено.</p>`}
      ${pager(page, n, (p) => `/giveaways/${id}/participants?${f.qs}&page=${p}`)}</div>
      ${mod && rows.length ? html`<form class="card" id="bulk" method="post" action="/giveaways/${id}/participants/moderate">${csrf(req)}<h2>Действие с отмеченными</h2><p class="mut"><span data-picked>Отметьте участников галочками в таблице.</span> Каждый получит сообщение с причиной. Решение действует только в этом розыгрыше, его можно отменить.</p>
        <div class="two"><label>Действие<select name="moderation"><option value="restricted">Временно ограничить</option><option value="disqualified">Дисквалифицировать</option><option value="none">Восстановить участие</option></select></label><label>Причина<input name="reason" required maxlength="300" placeholder="Приглашения с поддельных аккаунтов"></label></div><button class="bad">Применить к отмеченным</button></form>` : ''}
      ${help('Что значат статусы и столбцы', [['Участвует', 'Подписан, билеты действуют.'], ['Не подписан', 'Запустил бота, но подписку ещё не подтвердил. Билетов нет.'], ['Уже был подписан', 'Пришёл по ссылке друга, хотя уже был в канале. По такой ссылке участвовать нельзя. В фильтре он среди «Не подписан».'], ['Отписался', 'Участвовал, но ушёл из канала. Билеты вернутся, если подпишется до конца розыгрыша.'], ['Ограничен', 'Временно отстранён администратором, билеты не действуют.'], ['Дисквалифицирован', 'Исключён администратором, но его можно восстановить.'], ['Приглашений', 'Друзья, которые подписались и остаются в канале.'], ['Билетов', 'Действующие сейчас билеты.'], ['Источник', 'Откуда человек впервые пришёл в этот розыгрыш.']])}`);
  });
  app.get('/giveaways/:id/participants.csv', async (req, reply) => {
    need(req, 'moderation');
    const id = paramId(req), f = pick(req), ads = await adNames(id);
    const rows = await db.rows(`select p.*, u.username, u.first_name, u.last_name from participants p join users u on u.id = p.user_id where ${f.where} order by ${SORT[f.sort]![1]}`, f.args);
    await audit(db, req.admin.user_id, 'participants.export', 'giveaway:' + id, { rows: rows.length });
    return reply.header('content-disposition', `attachment; filename="participants-${id}.csv"`).type('text/csv; charset=utf-8').send(toCsv([['Telegram ID', 'Username', 'Имя', 'Статус', 'Приглашений', 'Билетов', 'Источник', 'Регистрация'],
      ...rows.map((p) => [p.user_id, p.username ?? '', [p.first_name, p.last_name].filter(Boolean).join(' '), pStatus(p)[0], p.confirmed_referrals, p.status === 'active' ? p.tickets : 0, ads.get(p.source) ?? sourceLabel(p.source), date(p.created_at)])]));
  });
  app.post('/giveaways/:id/participants/moderate', async (req, reply) => {
    need(req, 'moderation');
    const id = paramId(req), b = body(req);
    const n = await moderateMany(db, req.admin.user_id, id, many(b.users).map(idOf), one(b.moderation), one(b.reason));
    return done(reply, `/giveaways/${id}/participants`, `Готово. Изменено участников: ${n}`);
  });
  app.post('/giveaways/:id/copy', async (req, reply) => {
    need(req, 'giveaways');
    const n = await copyGiveaway(db, req.admin.user_id, paramId(req));
    return done(reply, `/giveaways/${n}/edit`, 'Черновик создан. Проверьте название и сроки, затем сохраните');
  });

  app.post('/giveaways/:id/action', async (req, reply) => {
    const id = paramId(req), a = one(body(req).action) as Action;
    const names: Record<Action, string> = { launch: 'Розыгрыш запущен', unschedule: 'Розыгрыш снова в черновиках', pause: 'Розыгрыш приостановлен', resume: 'Розыгрыш возобновлён', finish: 'Розыгрыш завершён, можно выбирать победителей', cancel: 'Розыгрыш отменён', delete: 'Розыгрыш удалён. Вернуть его можно в списке «Удалённые»', restore: 'Розыгрыш восстановлен' };
    if (!Object.hasOwn(names, a)) throw new UserError('Неизвестное действие');
    need(req, a === 'delete' || a === 'restore' ? 'owner' : 'giveaways');
    if (['finish', 'cancel', 'delete'].includes(a) && one(body(req).confirm) !== 'yes') throw new UserError('Действие не подтверждено');
    await giveawayAction(db, req.admin.user_id, id, a);
    return done(reply, a === 'delete' ? '/giveaways' : '/giveaways/' + id, names[a]);
  });
  app.post('/giveaways/:id/ads', async (req, reply) => {
    need(req, 'giveaways');
    await createAd(db, req.admin.user_id, paramId(req), one(body(req).title));
    return done(reply, '/giveaways/' + paramId(req), 'Ссылка создана. Скопируйте её в блоке «Реклама» и отправьте блогеру');
  });
  app.post('/giveaways/:id/ads/delete', async (req, reply) => {
    need(req, 'giveaways');
    await deleteAd(db, req.admin.user_id, paramId(req), idOf(one(body(req).ad)));
    return done(reply, '/giveaways/' + paramId(req), 'Ссылка удалена');
  });
  app.post('/giveaways/:id/assignment', async (req, reply) => {
    need(req, 'draw');
    const id = paramId(req), b = body(req);
    const clear = one(b.clear) === 'yes';
    await assignPrize(db, id, req.admin.user_id, clear ? null : one(b.target), idOf(one(b.place)), b.expected === undefined ? null : idOf(one(b.expected)));
    return done(reply, '/giveaways/' + id, 'Выбор организатора обновлён');
  });
  app.post('/giveaways/:id/auto-results', async (req, reply) => {
    need(req, 'draw');
    const id = paramId(req), enabled = one(body(req).enabled);
    if (enabled !== '0' && enabled !== '1') throw new UserError('Выберите режим публикации');
    await setAutoResults(db, id, req.admin.user_id, enabled === '1');
    return done(reply, '/giveaways/' + id, enabled === '1' ? 'Автопубликация включена' : 'Автопубликация выключена');
  });
  app.post('/giveaways/:id/draw', async (req, reply) => {
    need(req, 'draw');
    const id = paramId(req), b = body(req);
    const repeat = !!(await db.one(`select 1 from draws where giveaway_id=$1 and status='completed'`, [id]));
    if (repeat ? one(b.word).trim().toUpperCase() !== 'ПОВТОРИТЬ' : one(b.confirm) !== 'yes') throw new UserError('Действие не подтверждено');
    await startDraw(db, id, req.admin.user_id, one(b.reason));
    return done(reply, '/giveaways/' + id, 'Выбор победителей запущен');
  });
  app.post('/giveaways/:id/publish', async (req, reply) => {
    need(req, 'draw');
    if (one(body(req).sample)) {
      await sampleResults(db, bot.api, paramId(req), req.admin.user_id);
      return done(reply, '/giveaways/' + paramId(req), 'Образец отправлен вам в Telegram. Участники его не видят');
    }
    await publishResults(db, bot.api, req.admin.user_id, paramId(req));
    return done(reply, '/giveaways/' + paramId(req), 'Итоги опубликованы, уведомления победителям отправляются');
  });
  // картинка хранится в Telegram; отдаём через сервер, чтобы токен бота не попал в браузер
  app.get('/giveaways/:id/banner', async (req, reply) => {
    const g = await getGiveaway(db, paramId(req));
    if (!g?.banner || /^https:/.test(g.banner)) return reply.code(404).send();
    try {
      const f = await bot.api.getFile(g.banner);
      const r = await fetch(`${cfg.TELEGRAM_API_ROOT}/file/bot${cfg.BOT_TOKEN}/${f.file_path}`, { signal: AbortSignal.timeout(15_000) });
      if (!r.ok) return reply.code(404).send();
      const buf = Buffer.from(await r.arrayBuffer());
      return reply.type(buf.subarray(0, 4).toString('hex') === '89504e47' ? 'image/png' : 'image/jpeg').send(buf);
    } catch { return reply.code(404).send(); } // без картинки страница остаётся рабочей
  });
  app.post('/giveaways/:id/announce', async (req, reply) => {
    need(req, 'giveaways');
    const id = paramId(req), bn = bot.botInfo.username!, b = body(req);
    if (one(b.sample)) {
      await sampleAnnounce(db, bot.api, bn, tz, id, req.admin.user_id);
      return done(reply, '/giveaways/' + id, 'Образец анонса отправлен вам в Telegram');
    }
    await publishAnnounce(db, bot.api, bn, tz, req.admin.user_id, id, Number(one(b.seen)) || 0);
    return done(reply, '/giveaways/' + id, 'Анонс опубликован в канале');
  });
  app.post('/giveaways/:id/winner/delivered', async (req, reply) => {
    need(req, 'draw');
    const id = paramId(req), b = body(req), yes = one(b.value) === '1';
    await setDelivered(db, req.admin.user_id, id, idOf(one(b.place)), idOf(one(b.user_id)), yes);
    return done(reply, '/giveaways/' + id, yes ? 'Отмечено: приз выдан' : 'Отметка снята');
  });
  app.post('/giveaways/:id/winner/replace', async (req, reply) => {
    need(req, 'draw');
    const id = paramId(req), b = body(req), place = idOf(one(b.place));
    const uid = await replaceWinner(db, bot.api, req.admin.user_id, id, place, idOf(one(b.user_id)), { reason: one(b.reason), announce: one(b.announce) === 'on' });
    return done(reply, '/giveaways/' + id, `${place} место: новый победитель ${name(await db.one('select * from users where id = $1', [uid]))}`);
  });
  app.get('/draws/:id', async (req, reply) => {
    need(req, 'draw');
    const p = await drawProtocol(db, paramId(req));
    if (!p) throw new UserError('Протокол не найден');
    return reply.header('content-disposition', `attachment; filename="draw-${p.draw_id}.json"`).type('application/json').send(JSON.stringify(p, null, 1));
  });

  // ─── участники ───
  app.get('/users', async (req, reply) => {
    const q = String((req.query as any).q ?? '').trim().replace(/^@/, ''), banned = one((req.query as any).banned) === '1';
    const like = q.toLowerCase().replace(/[\\%_]/g, '\\$&') + '%';
    const rows = await db.rows(`select u.*, (select count(*) from referrals r where r.inviter_id=u.id and r.status='confirmed') refs from users u
      where (not $3 or u.banned_at is not null) and ($1 = '' or u.id::text = $1 or lower(u.username) like $2 or lower(concat_ws(' ', u.first_name, u.last_name)) like $2) order by u.created_at desc limit 50`, [q, like, banned]);
    return view(req, reply, 'Участники', html`<div class="top"><h1>Участники</h1><form class="row"><input name="q" value="${q}" placeholder="Telegram ID, username или имя" aria-label="Поиск" style="width:280px;margin:0"><button>Найти</button><a class="btn sec" href="${banned ? '/users' : '/users?banned=1'}">${banned ? 'Все участники' : 'Чёрный список'}</a></form></div>
      <div class="card">${rows.length ? html`<div class="scroll"><table><tr><th>Пользователь</th><th>Telegram ID</th><th class="n">Приглашений</th><th>Регистрация</th><th></th></tr>${rows.map((u) => html`<tr><td><a href="/users/${u.id}">${name(u)}</a></td><td>${u.id}</td><td class="n">${num(u.refs)}</td><td>${date(u.created_at)}</td><td>${u.banned_at ? badge(['Чёрный список', 'bad']) : u.needs_review ? badge(['Проверить', 'warn']) : ''}</td></tr>`)}</table></div>${rows.length === 50 ? html`<p class="mut"><br>Показаны последние 50. Уточните поиск.</p>` : ''}` : html`<p class="mut">Никого не найдено.</p>`}</div>`);
  });

  app.get('/users/:id', async (req, reply) => {
    const id = paramId(req);
    const u = await db.one(`select u.*, i.username iu, i.first_name ifn, i.last_name iln, a.title ad from users u left join ad_links a on u.source = 'ad:' || a.id left join users i on i.id = u.first_inviter_id where u.id=$1`, [id]);
    if (!u) return view(req, reply, 'Не найдено', html`<h1>Пользователь не найден</h1>`, { status: 404 });
    const [parts, subs, events, invited, history] = await Promise.all([
      db.rows('select p.*, g.title, l.code from participants p join giveaways g on g.id=p.giveaway_id join referral_links l using (giveaway_id, user_id) where p.user_id=$1 and g.deleted_at is null order by p.giveaway_id desc', [id]),
      db.rows('select s.*, (select title from giveaway_channels c where c.chat_id=s.chat_id limit 1) title from subscriptions s where user_id=$1', [id]),
      db.rows('select * from suspicious_events where user_id=$1 order by id desc limit 50', [id]),
      db.rows('select r.*, g.title, u.username, u.first_name, u.last_name from referrals r join users u on u.id=r.invitee_id join giveaways g on g.id=r.giveaway_id where r.inviter_id=$1 order by r.id desc limit 100', [id]),
      db.rows(`select a.*, ad.name from audit_log a left join admins ad on ad.user_id=a.actor_id where target=$1 order by id desc limit 30`, ['user:' + id])]);
    const mod = can(req.admin, 'moderation');
    const cards: Raw[] = [];
    for (const p of parts) {
      const [r, rank, tk] = await Promise.all([referralStats(db, p.giveaway_id, id), getRank(db, p.giveaway_id, id), db.rows('select kind, count(*) n, sum(amount) s from tickets where giveaway_id=$1 and user_id=$2 and active group by kind', [p.giveaway_id, id])]);
      const T: Record<string, string> = { base: 'за участие', referral: 'за приглашения', promo: 'промокоды', bonus: 'бонусы' };
      cards.push(html`<div class="card"><h2><a href="/giveaways/${p.giveaway_id}">${p.title}</a> ${badge(pStatus(p))}</h2><dl>
        <dt>Билеты</dt><dd>${num(p.status === 'active' ? p.tickets : 0)} ${tk.length ? html`<span class="mut">(${tk.map((t) => `${T[t.kind]}: ${t.s}`).join(', ')}${p.status !== 'active' ? ', не действуют' : ''})</span>` : ''}</dd>
        <dt>Приглашения</dt><dd>${r.total}: засчитано ${r.confirmed}, ожидает ${r.pending}, снято ${r.revoked}${r.rejected ? `; не подлежит зачёту ${r.rejected}` : ''}</dd><dt>Место</dt><dd>${rank ?? '—'}</dd><dt>Код ссылки</dt><dd><code>${p.code}</code></dd><dt>Проверка подписки</dt><dd>${date(p.checked_at)}</dd>
        ${p.moderation !== 'none' ? html`<dt>Причина</dt><dd>${p.moderation_reason}${p.restricted_until ? `, до ${date(p.restricted_until)}` : ''}</dd>` : ''}</dl>
        ${mod ? html`<details><summary>${p.moderation === 'none' ? 'Ограничить участие' : 'Изменить решение'}</summary><form method="post" action="/users/${id}/moderate">${csrf(req)}<input type="hidden" name="giveaway_id" value="${p.giveaway_id}">
          <label>Действие<small>Ограничение временное, например на время проверки. Дисквалификация исключает из розыгрыша. В обоих случаях его билеты и билет у того, кто его пригласил, перестают действовать. Решение касается только этого розыгрыша, его можно отменить.</small><select name="moderation">${p.moderation !== 'none' ? html`<option value="none">Восстановить участие</option>` : ''}<option value="restricted">Временно ограничить</option><option value="disqualified">Дисквалифицировать</option></select></label>
          <label>Причина<small>Бот отправит её участнику, пишите понятно и вежливо. Причина сохранится в журнале. Пример: «Приглашения с поддельных аккаунтов».</small><input name="reason" required maxlength="500"></label><label>Ограничить до<small>Нужно только для временного ограничения: в это время участие вернётся само. Если оставить пустым, снимать придётся вручную. Часовой пояс: ${tz}.</small><input type="datetime-local" name="until"></label><button>Применить</button></form></details>` : ''}</div>`);
    }
    const K: Record<string, string> = { low: '', medium: 'warn', high: 'bad' };
    return view(req, reply, name(u), html`<div class="top"><div><h1>${name(u)}</h1>${u.needs_review ? badge(['Нужна проверка', 'warn']) : ''} ${u.banned_at ? badge(['Чёрный список', 'bad']) : ''}</div></div>
      ${u.needs_review ? html`<div class="card"><h2>Отмечен для проверки</h2><p>${u.review_reason}</p>${mod ? html`<form method="post" action="/users/${id}/approve">${csrf(req)}<button>Подтвердить участие</button> <span class="mut">Снимет отметку и закроет события ниже.</span></form>` : ''}</div>` : ''}
      <div class="cols"><div class="card"><h2>Профиль</h2><dl><dt>Telegram ID</dt><dd>${u.id}</dd><dt>Имя</dt><dd>${[u.first_name, u.last_name].filter(Boolean).join(' ') || '—'}</dd><dt>Username</dt><dd>${u.username ? '@' + u.username : '—'}</dd><dt>Регистрация</dt><dd>${date(u.created_at)}</dd><dt>Источник</dt><dd>${u.ad ? 'реклама: ' + u.ad : sourceLabel(u.source)}</dd><dt>Пригласил</dt><dd>${u.first_inviter_id ? html`<a href="/users/${u.first_inviter_id}">${name({ id: u.first_inviter_id, username: u.iu, first_name: u.ifn, last_name: u.iln })}</a>` : '—'}</dd><dt>Бот</dt><dd>${u.bot_blocked ? 'заблокирован пользователем' : 'доступен'}</dd>
        <dt>Подписка</dt><dd>${subs.length ? subs.map((s) => html`${s.title ?? s.chat_id}: ${s.is_member ? 'да' : 'нет'}, проверено ${date(s.checked_at)}<br>`) : 'не проверялась'}</dd></dl></div>${cards}</div>
      <div class="cols">${can(req.admin, 'broadcast') ? html`<div class="card"><h2>Написать участнику</h2>${u.bot_blocked ? html`<p class="mut">Участник заблокировал бота, сообщение не дойдёт.</p>` : html`<form method="post" action="/users/${id}/message">${csrf(req)}<label>Сообщение<small>Придёт от имени бота. Ответить через бота нельзя, поэтому укажите, куда писать.</small><textarea name="text" required maxlength="3000"></textarea></label><button>Отправить</button></form>`}</div>` : ''}
      ${mod ? html`<div class="card"><h2>Чёрный список</h2>${u.banned_at ? html`<p>В списке с ${date(u.banned_at)}. Причина: ${u.ban_reason}</p><form method="post" action="/users/${id}/unban">${csrf(req)}<button class="sec">Убрать из чёрного списка</button></form>`
        : html`<form method="post" action="/users/${id}/ban">${csrf(req)}<label>Причина<small>Человек будет исключён из текущих розыгрышей и не сможет участвовать в новых. Причину он увидит. Уже выбранных победителей это не меняет. Отменить можно в любой момент.</small><input name="reason" required minlength="3" maxlength="300"></label><button class="bad">Добавить в чёрный список</button></form>`}</div>` : ''}</div>
      ${events.length ? html`<div class="card"><h2>Подозрительные события</h2><div class="scroll"><table>${events.map((e) => html`<tr><td>${date(e.created_at)}</td><td><span class="badge ${K[e.severity]}">${{ low: 'слабый', medium: 'средний', high: 'сильный' }[e.severity as string]}</span></td><td>${e.reason}</td><td class="mut">${e.resolved_at ? 'проверено' : ''}</td></tr>`)}</table></div></div>` : ''}
      <div class="card"><h2>История приглашений</h2>${help('Что значат статусы', [['Засчитано', 'Друг подписан, билет начислен.'], ['Ожидает', 'Друг открыл бота, но ещё не подписался.'], ['Снято', 'Друг отписался или исключён, билет не действует.'], ['Не подлежит зачёту', 'Билет не начислен. Причина указана рядом со статусом.']])}${invited.length ? html`<div class="scroll"><table><tr><th>Приглашённый</th><th>Розыгрыш</th><th>Статус</th><th>Перешёл</th><th>Засчитан</th></tr>${invited.map((r) => html`<tr><td><a href="/users/${r.invitee_id}">${name({ ...r, id: r.invitee_id })}</a></td><td>${r.title}</td><td>${badge(R_STATUS[r.status]!)}${REASON[r.reason] ? html`<br><small class="mut">${REASON[r.reason]}</small>` : ''}</td><td>${date(r.created_at)}</td><td>${date(r.confirmed_at)}</td></tr>`)}</table></div>` : html`<p class="mut">Приглашений нет.</p>`}</div>
      ${history.length ? html`<div class="card"><h2>Действия администраторов</h2><div class="scroll"><table>${history.map((h) => html`<tr><td>${date(h.created_at)}</td><td>${h.name ?? 'Система'}</td><td>${h.action}</td><td>${h.details.reason ?? ''}</td></tr>`)}</table></div></div>` : ''}`);
  });

  app.post('/users/:id/moderate', async (req, reply) => {
    need(req, 'moderation');
    const id = paramId(req), b = body(req), m = one(b.moderation), reason = one(b.reason).trim(), until = one(b.until);
    if (!['none', 'restricted', 'disqualified'].includes(m)) throw new UserError('Неизвестное действие');
    if (!reason) throw new UserError('Укажите причину');
    if (until && !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(until)) throw new UserError('Неверная дата');
    await db.query(`select moderate_participant($1,$2,$3,$4,$5::timestamp at time zone $6,$7)`, [idOf(one(b.giveaway_id)), id, m, reason, m === 'restricted' && until ? until : null, tz, req.admin.user_id]);
    return done(reply, '/users/' + id, m === 'none' ? 'Участие восстановлено' : m === 'restricted' ? 'Участие ограничено' : 'Участник дисквалифицирован');
  });
  app.post('/users/:id/ban', async (req, reply) => {
    need(req, 'moderation');
    await ban(db, req.admin.user_id, paramId(req), one(body(req).reason));
    return done(reply, '/users/' + paramId(req), 'Добавлен в чёрный список');
  });
  app.post('/users/:id/unban', async (req, reply) => {
    need(req, 'moderation');
    await unban(db, req.admin.user_id, paramId(req));
    return done(reply, '/users/' + paramId(req), 'Убран из чёрного списка');
  });
  app.post('/users/:id/message', async (req, reply) => {
    need(req, 'broadcast');
    const id = paramId(req), text = one(body(req).text).replace(/\r/g, '').trim();
    if (!text || text.length > 3000) throw new UserError('Текст сообщения: от 1 до 3000 символов');
    if (!(await db.one('select 1 from users where id = $1', [id]))) throw new UserError('Участник не найден');
    try { await bot.api.sendMessage(id, tpl('personal', { текст: esc(text) }), { parse_mode: 'HTML', link_preview_options: { is_disabled: true } }); }
    catch (e) { if (e instanceof GrammyError) throw new UserError(e.error_code === 403 ? 'Участник заблокировал бота, сообщение не доставлено' : 'Telegram не принял сообщение: ' + e.description); throw e; }
    await audit(db, req.admin.user_id, 'user.message', 'user:' + id, { text });
    return done(reply, '/users/' + id, 'Сообщение отправлено');
  });
  app.post('/users/:id/approve', async (req, reply) => {
    need(req, 'moderation');
    const id = paramId(req);
    await db.tx(async (q) => {
      await q.query('update users set needs_review=false, review_reason=null where id=$1', [id]);
      await q.query('update suspicious_events set resolved_at=now(), resolved_by=$2 where user_id=$1 and resolved_at is null', [id, req.admin.user_id]);
      await audit(q, req.admin.user_id, 'participant.approve', 'user:' + id);
    });
    return done(reply, '/users/' + id, 'Участие подтверждено');
  });

  app.get('/suspicious', async (req, reply) => {
    const flagged = await db.rows('select * from users where needs_review order by id limit 200');
    const ev = await db.rows('select e.*, u.username, u.first_name, u.last_name from suspicious_events e join users u on u.id=e.user_id order by e.id desc limit 100');
    return view(req, reply, 'Проверка', html`<div class="top"><div><h1>Проверка участников</h1><span class="mut">Система только отмечает необычную активность. Решение всегда принимает администратор.</span></div></div>
      <div class="card">${help('За что отмечают и что делать', [['Всплеск приглашений', 'Очень много друзей за 10 минут. Бывает и честно, например после поста блогера. Посмотрите имена приглашённых в профиле.'], ['Массовые отписки', 'Приглашённые подписались и вскоре ушли. Частый признак накрутки, но их билеты уже сняты автоматически.'], ['Много без username', 'Слабый признак: у многих обычных людей username нет.'], ['Своя или чужая ссылка', 'Попытка пригласить себя или сменить пригласившего. Бот её уже отклонил, обычно это случайность.'], ['Если всё в порядке', 'Откройте профиль и нажмите «Подтвердить участие», отметка снимется.'], ['Если это накрутка', 'В профиле откройте «Ограничить участие» и выберите ограничение или дисквалификацию.']])}</div>
      <div class="card"><h2>Ждут решения</h2>${flagged.length ? html`<div class="scroll"><table>${flagged.map((u) => html`<tr><td><a href="/users/${u.id}">${name(u)}</a></td><td>${u.review_reason}</td></tr>`)}</table></div>` : html`<p class="mut">Проверять некого.</p>`}</div>
      <div class="card"><h2>Последние события</h2>${ev.length ? html`<div class="scroll"><table>${ev.map((e) => html`<tr><td>${date(e.created_at)}</td><td><a href="/users/${e.user_id}">${name(e)}</a></td><td>${e.reason}</td><td class="mut">${e.resolved_at ? 'проверено' : ''}</td></tr>`)}</table></div>` : html`<p class="mut">Событий нет.</p>`}</div>`);
  });

  // ─── рассылки ───
  app.get('/broadcasts', async (req, reply) => {
    need(req, 'broadcast');
    const list = await db.rows(`select b.*, g.title, (select count(*) from jobs j where j.broadcast_id=b.id) total, (select count(*) from jobs j where j.broadcast_id=b.id and j.status='done') sent,
      (select count(*) from jobs j where j.broadcast_id=b.id and j.status='failed') failed from broadcasts b left join giveaways g on g.id=b.giveaway_id order by b.id desc limit 50`);
    const gs = await db.rows(`select id, title from giveaways where deleted_at is null and status in ('active','finished','cancelled') order by id desc`);
    const act = (id: number, a: string, label: string, cls = '') => html`<form method="post" action="/broadcasts/${id}/${a}">${csrf(req)}<button class="${cls}">${label}</button></form>`;
    return view(req, reply, 'Рассылки', html`<div class="top"><h1>Рассылки</h1></div>
      <form class="card" method="post" action="/broadcasts">${csrf(req)}<h2>Новая рассылка</h2><label>Получатели<small>Все, кто запускал бота, либо только участники выбранного розыгрыша, подтвердившие подписку. Те, кто заблокировал бота, пропускаются.</small><select name="giveaway_id"><option value="">Все пользователи бота</option>${gs.map((g) => html`<option value="${g.id}">Участники: ${g.title}</option>`)}</select></label>
      <label>Текст<small>Сначала сообщение придёт только вам. Остальным уйдёт, когда нажмёте «Разослать» в истории ниже. Отправленное отозвать нельзя.</small><textarea name="text" required maxlength="4000"></textarea></label><div class="row tools" hidden><button type="button" class="sec small" data-wrap="b"><b>Жирный</b></button><button type="button" class="sec small" data-wrap="i"><i>Курсив</i></button><button type="button" class="sec small" data-wrap="a">Ссылка</button><span class="mut">Выделите слово и нажмите кнопку</span></div><button>Прислать мне образец</button></form>
      <div class="card"><h2>История</h2>${list.length ? html`<div class="scroll"><table><tr><th>Дата</th><th>Получатели</th><th>Текст</th><th>Доставлено</th><th></th></tr>${list.map((b) => html`<tr><td>${date(b.created_at)}</td><td>${b.title ?? 'Все'}</td><td class="pre">${b.text.slice(0, 200)}</td><td>${b.status === 'draft' ? 'Черновик' : html`${num(b.sent)} из ${num(b.total)}${b.failed ? html`<br><span class="mut">не доставлено: ${num(b.failed)}</span>` : ''}`}</td>
      <td>${b.status === 'draft' ? act(b.id, 'start', 'Разослать') : b.status === 'sending' ? act(b.id, 'cancel', 'Остановить', 'bad') : b.status === 'cancelled' ? 'Остановлена' : 'Завершена'}</td></tr>`)}</table></div>` : html`<p class="mut">Рассылок пока не было.</p>`}</div>`, { refresh: list.some((b) => b.status === 'sending') ? 10 : undefined });
  });
  app.post('/broadcasts', async (req, reply) => {
    need(req, 'broadcast');
    const text = one(body(req).text).replace(/\r/g, '').trim(), gid = one(body(req).giveaway_id);
    if (!text || text.length > 4000) throw new UserError('Текст рассылки: от 1 до 4000 символов');
    // образец заодно проверяет разметку: Telegram отклонит ошибочную до массовой отправки
    try { await bot.api.sendMessage(req.admin.user_id, text, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } }); }
    catch (e) { if (e instanceof GrammyError) throw new UserError('Telegram не принял сообщение: ' + e.description); throw e; }
    await db.query('insert into broadcasts (giveaway_id, text, created_by) values ($1,$2,$3)', [gid ? idOf(gid) : null, text, req.admin.user_id]);
    return done(reply, '/broadcasts', 'Образец отправлен вам в Telegram. Если всё верно, нажмите «Разослать»');
  });
  app.post('/broadcasts/:id/start', async (req, reply) => {
    need(req, 'broadcast');
    const id = paramId(req);
    const n = await db.tx(async (q) => {
      const b = (await q.query(`update broadcasts set status='sending', started_at=now() where id=$1 and status='draft' returning *`, [id])).rows[0];
      if (!b) throw new UserError('Рассылка уже запущена');
      const r = await q.query(`insert into jobs (kind, payload, priority, broadcast_id, dedupe_key) select 'broadcast', jsonb_build_object('user_id', u.id), 60, $1::bigint, 'bc:'||$1::bigint||':'||u.id from users u
        where not u.bot_blocked and ($2::bigint is null or exists (select 1 from participants p where p.user_id=u.id and p.giveaway_id=$2 and p.confirmed_at is not null))`, [id, b.giveaway_id]);
      await audit(q, req.admin.user_id, 'broadcast.start', 'broadcast:' + id, { recipients: r.rowCount });
      return r.rowCount ?? 0;
    });
    return done(reply, '/broadcasts', `Рассылка запущена, получателей: ${num(n)}`);
  });
  app.post('/broadcasts/:id/cancel', async (req, reply) => {
    need(req, 'broadcast');
    const id = paramId(req);
    await db.tx(async (q) => {
      await q.query(`update broadcasts set status='cancelled' where id=$1 and status='sending'`, [id]);
      await q.query(`update jobs set status='cancelled', finished_at=now() where broadcast_id=$1 and status='queued'`, [id]);
      await audit(q, req.admin.user_id, 'broadcast.cancel', 'broadcast:' + id);
    });
    return done(reply, '/broadcasts', 'Рассылка остановлена');
  });

  // ─── только владелец ───
  app.get('/admins', async (req, reply) => {
    need(req, 'owner');
    const list = await db.rows('select * from admins order by active desc, role desc, created_at');
    const f = (a?: any) => html`<form method="post" action="/admins">${csrf(req)}<div class="two"><label>Telegram ID<small>Числовой ID, а не @username. Человек узнает его у бота @userinfobot.</small><input name="user_id" required inputmode="numeric" pattern="\\d+" value="${a?.user_id ?? ''}" ${a ? 'readonly' : ''}></label><label>Имя<small>Для вас: так он будет подписан в журнале действий.</small><input name="name" required maxlength="100" value="${a?.name ?? ''}"></label></div>
      <label>Роль<small>Администратор может просматривать данные и делать только то, что отмечено ниже. Владелец может всё, включая настройки, журнал и назначение администраторов, галочки для него не важны.</small><select name="role"><option value="admin">Администратор</option><option value="owner" ${a?.role === 'owner' ? 'selected' : ''}>Владелец (полный доступ)</option></select></label>
      ${Object.entries(PERMISSIONS).map(([k, v]) => html`<label class="chk"><input type="checkbox" name="permissions" value="${k}" ${a?.permissions.includes(k) ? 'checked' : ''}><span>${v}<small>${PERMISSION_HELP[k]}</small></span></label>`)}
      <label class="chk"><input type="checkbox" name="active" ${!a || a.active ? 'checked' : ''}><span>Доступ включён<small>Снимите галочку, чтобы сразу закрыть вход в панель. Запись и история действий сохранятся.</small></span></label><button>Сохранить</button></form>`;
    return view(req, reply, 'Администраторы', html`<div class="top"><div><h1>Администраторы</h1><span class="mut">Чтобы войти, человек отправляет боту /admin и открывает одноразовую ссылку. Пароль не нужен.</span></div></div><div class="card"><h2>Добавить</h2>${f()}</div>
      ${list.map((a) => html`<div class="card"><h2>${a.name} ${badge(a.active ? [a.role === 'owner' ? 'Владелец' : 'Администратор', 'ok'] : ['Отключён', 'bad'])}</h2><span class="mut">ID ${a.user_id}${a.role === 'admin' ? `. Права: ${a.permissions.map((p: string) => (PERMISSIONS as any)[p]).join(', ') || 'только просмотр'}` : ''}</span><details><summary>Изменить</summary>${f(a)}</details></div>`)}`);
  });
  app.post('/admins', async (req, reply) => {
    need(req, 'owner');
    const b = body(req);
    await saveAdmin(db, req.admin.user_id, cfg.OWNER_IDS, { user_id: idOf(one(b.user_id)), name: one(b.name).trim().slice(0, 100), role: one(b.role) === 'owner' ? 'owner' : 'admin', permissions: many(b.permissions).filter((p) => Object.hasOwn(PERMISSIONS, p)), active: one(b.active) === 'on' });
    return done(reply, '/admins', 'Сохранено. Администратор входит командой /admin в боте');
  });
  app.get('/audit', async (req, reply) => {
    need(req, 'owner');
    const page = pageOf(req), rows = await db.rows('select a.*, ad.name from audit_log a left join admins ad on ad.user_id=a.actor_id order by a.id desc limit 51 offset $1', [page * 50]);
    return view(req, reply, 'Журнал', html`<div class="top"><div><h1>Журнал действий</h1><span class="mut">Кто, когда и что сделал в панели, а также события самой системы. Записи нельзя изменить или удалить. Коды в столбце «Действие»: giveaway — розыгрыш, participant — участник, participants — выгрузка в Excel, user — чёрный список и личные сообщения, draw — выбор победителей, winner — замена победителя, prize — выдача приза, ad — рекламная ссылка, backup — резервная копия, results — публикация итогов, broadcast — рассылка, admin — вход и права, settings — настройки.</span></div></div><div class="card"><div class="scroll"><table><tr><th>Дата</th><th>Кто</th><th>Действие</th><th>Объект</th><th>Подробности</th></tr>
      ${rows.slice(0, 50).map((r) => html`<tr><td>${date(r.created_at)}</td><td>${r.name ?? r.actor_id ?? 'Система'}</td><td>${r.action}</td><td>${r.target}</td><td><pre>${Object.keys(r.details).length ? JSON.stringify(r.details).slice(0, 600) : ''}</pre></td></tr>`)}</table></div>${pager(page, rows.length > 50 ? page + 2 : page + 1, (p) => '/audit?page=' + p)}</div>`);
  });
  // ─── тексты бота ───
  const EMOJI = '🎁 🎉 🏆 🥇 🥈 🥉 🎟️ 🎫 🎲 🎯 👥 👤 🔗 📢 📣 🔔 📅 ⏰ ⏳ ✅ ☑️ ❌ 🚫 ⚠️ ❗ ❓ 💡 🆕 🔥 ⚡ ✨ ⭐ 🌟 💎 💰 💸 💳 🎮 🕹️ 👑 🚀 📈 📊 📜 📌 📨 ✉️ 💬 👉 👇 👋 👍 🙌 🤝 🙏 💪 😎 🥳 🤩 😍 ❤️ 💙 💚 💜 🧡 🔵 🟢 🟡 🔴 ▪️ ➖ ➡️ 1️⃣ 2️⃣ 3️⃣ 4️⃣ 5️⃣ 🎄 ❄️ 🎅 ☃️ 🌸 🇺🇿'.split(' ');
  const FORMAT: [string, string, string][] = [['b', 'Ж', 'Жирный'], ['i', 'К', 'Курсив'], ['u', 'П', 'Подчёркнутый'], ['s', 'З', 'Зачёркнутый'], ['a', 'Ссылка', 'Ссылка'], ['code', 'Код', 'Моноширинный, копируется нажатием'], ['tg-spoiler', 'Спойлер', 'Скрытый текст'], ['blockquote', 'Цитата', 'Цитата']];
  const editor = (req: FastifyRequest, reply: any, d: TextDef, text: string, err = '') => {
    let shown = '', bad = err;
    try { shown = sample(d, checkText(d, text)); } catch (e) { if (!(e instanceof UserError)) throw e; bad ||= e.message; }
    const url = '/texts/' + d.key, vars = Object.entries(d.vars), dirty = text !== currentText(d.key);
    return view(req, reply, d.name, html`<div class="top"><div><h1>${d.name}</h1><a href="/texts">← Все тексты</a></div>${isCustom(d.key) ? badge(['Изменён вами', 'ok']) : badge(['Стандартный', ''])}</div>
      <p class="mut">${d.when}</p>
      <div class="edit"><form class="card" method="post" action="${url}" data-guard="${dirty ? 'dirty' : ''}">${csrf(req)}<h2>Текст</h2>
        ${d.plain ? '' : html`<div class="row tools" hidden>${FORMAT.map(([tag, label, title]) => html`<button type="button" class="sec small" data-wrap="${tag}" title="${title}">${label}</button>`)}</div>`}
        ${d.plain ? html`<input name="text" value="${text}" maxlength="${d.max}" aria-label="Текст" autocomplete="off"><br><br>` : html`<textarea name="text" maxlength="${d.max}" aria-label="Текст">${text}</textarea>`}
        <div data-tools hidden><p class="mut">Эмодзи: нажмите, и он вставится туда, где стоит курсор. Все остальные откроются на Windows клавишами Win и точка.</p><div class="emoji">${EMOJI.map((e) => html`<button type="button" data-ins="${e}" aria-label="Вставить ${e}">${e}</button>`)}</div></div>
        <div class="row"><button>Сохранить</button><button class="sec" formaction="${url}/preview">Посмотреть</button>${d.plain ? '' : html`<button class="sec" formaction="${url}/sample">Прислать мне в Telegram</button>`}</div>
        ${vars.length ? html`<br><h2>Подстановки</h2><p class="mut">Бот сам поставит нужное значение. Нажмите, чтобы вставить. Если значения нет, вся строка с подстановкой не показывается.</p>
        <table>${vars.map(([k, [what]]) => html`<tr><td><button type="button" class="sec small" data-ins="{${k}}" disabled>{${k}}</button></td><td>${what}${d.need?.includes(k) ? html` <b>Обязательно.</b>` : ''}</td></tr>`)}</table>` : ''}</form>
      <div><div class="card"><h2>${dirty ? 'Как будет выглядеть' : 'Как выглядит сейчас'}</h2><p class="mut">${vars.length ? 'Данные здесь для примера.' : ''}${dirty && !bad ? ' Ещё не сохранено.' : ''}</p>
        ${err ? html`<p class="mut">Исправьте ошибку, и здесь снова появится предпросмотр.</p>` : bad ? html`<p class="flash err">${bad}</p>` : html`<div class="post">${d.plain ? shown : new Raw(shown || '<span class="mut">Пусто: строка не показывается</span>')}</div>`}</div>
      ${isCustom(d.key) ? html`<form class="card" method="post" action="${url}/reset">${csrf(req)}<h2>Вернуть стандартный</h2><p class="mut">Ваш вариант сотрётся. Прежний текст останется в «Журнале».</p><button class="sec">Вернуть стандартный</button></form>` : ''}</div></div>`, err ? { err, status: 400 } : {});
  };
  const textOf = (req: FastifyRequest) => { const d = textDef(String((req.params as any).key)); if (!d) throw new UserError('Такого текста нет'); return d; };
  const typed = (req: FastifyRequest) => one(body(req).text).replace(/\r/g, '');

  app.get('/texts', async (req, reply) => {
    need(req, 'owner');
    return view(req, reply, 'Тексты бота', html`<div class="top"><div><h1>Тексты бота</h1><span class="mut">Всё, что видят участники: сообщения, посты, кнопки. Действует сразу и во всех розыгрышах. Уже отправленные сообщения не меняются.</span></div></div>
      ${GROUPS.map(([g, about]) => html`<div class="card texts"><h2>${g}</h2><p class="mut">${about}</p>${TEXTS.filter((d) => d.group === g).map((d) => html`<a href="/texts/${d.key}"><span><b>${d.name}</b><small>${d.plain ? currentText(d.key) : d.when}</small></span>${isCustom(d.key) ? badge(['Изменён', 'ok']) : ''}</a>`)}</div>`)}
      <p class="mut">Настройки итогов и победителей задаются в разделе розыгрыша.</p>`);
  });
  app.get('/texts/:key', async (req, reply) => { need(req, 'owner'); const d = textOf(req); return editor(req, reply, d, currentText(d.key)); });
  app.post('/texts/:key/preview', async (req, reply) => { need(req, 'owner'); return editor(req, reply, textOf(req), typed(req)); });
  app.post('/texts/:key/sample', async (req, reply) => {
    need(req, 'owner');
    const d = textOf(req), text = typed(req);
    try {
      const shown = sample(d, checkText(d, text));
      if (!shown) throw new UserError('Текст пустой, отправлять нечего');
      await bot.api.sendMessage(req.admin.user_id, shown, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    } catch (e) {
      if (e instanceof GrammyError) return editor(req, reply, d, text, 'Telegram не принял сообщение: ' + e.description);
      if (e instanceof UserError) return editor(req, reply, d, text, e.message);
      throw e;
    }
    return editor(req, reply, d, text);
  });
  app.post('/texts/:key/reset', async (req, reply) => {
    need(req, 'owner');
    const d = textOf(req);
    await saveText(db, req.admin.user_id, d.key, null);
    if (d.key.startsWith('cmd_')) await setCommands(bot.api).catch(() => { /* обновится при перезапуске */ });
    return done(reply, '/texts/' + d.key, 'Стандартный текст возвращён');
  });
  app.post('/texts/:key', async (req, reply) => {
    need(req, 'owner');
    const d = textOf(req), text = typed(req);
    try { await saveText(db, req.admin.user_id, d.key, text); }
    catch (e) { if (e instanceof UserError) return editor(req, reply, d, text, e.message); throw e; } // набранное не теряется
    if (d.key.startsWith('cmd_')) await setCommands(bot.api).catch(() => { /* обновится при перезапуске */ });
    return done(reply, '/texts/' + d.key, 'Сохранено. Участники уже видят новый текст');
  });

  app.get('/settings', async (req, reply) => {
    need(req, 'owner');
    const s = await getSettings(db);
    const contact = await getContact(db);
    const copies = await db.rows(`select j.status, j.created_at, j.finished_at, j.last_error, coalesce(a.name, j.payload->>'user_id') name from jobs j left join admins a on a.user_id = (j.payload->>'user_id')::bigint where j.kind = 'backup' order by j.id desc limit 7`);
    const field = (k: keyof Settings) => html`<label>${SETTINGS[k].label}<small>${SETTINGS[k].help} По умолчанию: ${SETTINGS[k].def}.</small><input type="number" name="${k}" min="${SETTINGS[k].min}" required value="${s[k]}"></label>`;
    return view(req, reply, 'Настройки', html`<div class="top"><div><h1>Настройки</h1><span class="mut">Действуют на все розыгрыши и применяются в течение пары минут. Если не уверены, оставьте значения по умолчанию. Пороги антифрода только отмечают участника для проверки и никого не блокируют.</span></div></div><form class="card" method="post" action="/settings">${csrf(req)}<label>Ник администратора<small>Бот добавит его к итогам в канале и к личным сообщениям победителям и участникам: «Не ведитесь на мошенников! Оригинальный аккаунт администратора: @ник». Проверьте написание${contact ? html`: <a href="https://t.me/${contact}" target="_blank" rel="noreferrer">открыть @${contact}</a>` : ''}. У победителя также появится кнопка «Написать администратору». Если оставить пустым, не будет ни предупреждения, ни кнопки.</small><input name="contact" maxlength="60" value="${contact ? '@' + contact : ''}" placeholder="@novadonat_admin" autocomplete="off"></label>${field('reminder_hours')}${field('nudge_hours')}${field('claim_reminder_hours')}${field('recheck_minutes')}<details><summary>Пороги антифрода. Обычно менять не нужно</summary><br>${(['burst_count', 'mass_count', 'churn_percent', 'no_username_percent'] as const).map(field)}</details><br><button>Сохранить</button></form>
      <div class="card"><h2>Резервные копии</h2><p class="mut">Каждую ночь после 4:00 бот присылает владельцам файл со всеми данными в личный чат. Храните несколько последних: если с базой что-то случится, розыгрыши и билеты можно будет восстановить. Внутри данные участников, никому файл не пересылайте.</p>
      ${copies.length ? html`<div class="scroll"><table><tr><th>Дата</th><th>Кому</th><th>Состояние</th></tr>${copies.map((c) => html`<tr><td>${date(c.finished_at ?? c.created_at)}</td><td>${c.name}</td><td>${badge(c.status === 'done' ? ['Отправлена', 'ok'] : c.status === 'failed' ? ['Не отправлена', 'bad'] : ['Готовится', 'warn'])}${c.status !== 'done' && c.last_error ? html` <span class="mut">${c.last_error}</span>` : ''}</td></tr>`)}</table></div><br>` : html`<p>Копий ещё не было.</p>`}
      <form method="post" action="/settings/backup">${csrf(req)}<button class="sec">Прислать копию сейчас</button></form></div>`);
  });
  app.post('/settings/backup', async (req, reply) => {
    need(req, 'owner');
    await enqueueBackup(db, new Date().toISOString().slice(0, 16)); // не чаще раза в минуту
    await audit(db, req.admin.user_id, 'backup.request', null);
    return done(reply, '/settings', 'Копия готовится, бот пришлёт её владельцам в течение минуты');
  });
  app.post('/settings', async (req, reply) => {
    need(req, 'owner');
    const b = body(req), before = { ...await getSettings(db), contact: await getContact(db) }, s = {} as Settings, contact = parseContact(one(b.contact));
    for (const k of Object.keys(SETTINGS) as (keyof Settings)[]) {
      const v = Number(one(b[k]));
      if (one(b[k]) === '' || !Number.isInteger(v) || v < SETTINGS[k].min || v > 1_000_000) throw new UserError(`«${SETTINGS[k].label}»: нужно целое число от ${SETTINGS[k].min}`);
      s[k] = v;
    }
    await db.tx(async (q) => { await saveSettings(q, s); await saveContact(q, contact); await audit(q, req.admin.user_id, 'settings.save', null, { before, after: { ...s, contact } }); });
    return done(reply, '/settings', 'Настройки сохранены');
  });
}
