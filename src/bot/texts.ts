import { displayName, esc, fmtDate, plural } from '../util.js';
import type { Channel, Giveaway, Participant, Prize } from '../domain/types.js';

export const refLink = (bot: string, code: string) => `https://t.me/${bot}?start=${code}`;
export const participateUrl = (bot: string, id: number) => `https://t.me/${bot}?start=g_${id}`;
const tickets = (n: number) => `${n} ${plural(n, 'билет', 'билета', 'билетов')}`;

/** Делит длинный текст по строкам под лимит Telegram. Теги у нас не пересекают границы строк. */
export function splitHtml(text: string, limit = 4000): string[] {
  const out: string[] = [];
  let cur = '';
  for (const line of text.split('\n')) {
    if (cur && cur.length + line.length + 1 > limit) { out.push(cur); cur = line; }
    else cur = cur ? cur + '\n' + line : line;
  }
  out.push(cur);
  return out;
}

export const statusNote = (g: Giveaway) =>
  g.status === 'finished' ? '🏁 Розыгрыш завершён' : g.status === 'cancelled' ? '❌ Розыгрыш отменён'
    : g.is_paused ? '⏸ Розыгрыш приостановлен' : g.ends_at <= new Date() ? '🏁 Приём участников закончен' : '';

const organizerNote = (g: Giveaway) => g.assignment
  ? [`📌 ${g.assignment.place} место — выбор организатора. Если у назначенного участника нет действующих билетов, место разыгрывается случайно.`]
  : [];

export function giveawayText(g: Giveaway, prizes: Prize[], tz: string, winners: any[] = []) {
  const lines = [`🎁 <b>${esc(g.title)}</b>`, ...organizerNote(g)];
  if (statusNote(g)) lines.push(statusNote(g));
  if (g.description) lines.push('', esc(g.description));
  if (prizes.length) {
    lines.push('', '<b>Призы</b>');
    for (const p of prizes.slice(0, 20)) lines.push(`${p.place}. ${esc(p.title.slice(0, 100))}${p.description ? ' — ' + esc(p.description.slice(0, 100)) : ''}`);
    if (prizes.length > 20) lines.push(`…и ещё ${prizes.length - 20}`);
  }
  lines.push('', `📅 До ${fmtDate(g.ends_at, tz)}`);
  if (g.results_published_at && winners.length) lines.push('', '🏆 <b>Победители</b>', ...winners.slice(0, 20).map(winnerLine));
  return lines.join('\n');
}

/** Пост в канал. Если текст длиннее лимита, сначала сокращается описание, затем список призов. */
export function announceText(g: Giveaway, prizes: Prize[], channels: Channel[], tz: string, limit: number): string {
  const build = (description: string, shown: number) => [
    `🎁 <b>${esc(g.title)}</b>`, ...organizerNote(g), ...(description ? ['', esc(description)] : []),
    '', '<b>Призы</b>', ...prizes.slice(0, shown).map((p) => `${medal(p.place)} ${esc(p.title.slice(0, 100))}`), ...(prizes.length > shown ? [`…и ещё ${prizes.length - shown}`] : []),
    '', '<b>Как участвовать</b>',
    `1. Подпишитесь на ${channels.length > 1 ? 'каналы' : 'канал'} ${channels.map((c) => `<a href="${esc(c.url)}">${esc(c.title)}</a>`).join(', ')}`,
    '2. Нажмите «Участвовать» и подтвердите подписку в боте',
    ...(!g.tickets_per_referral ? [] : [g.base_tickets ? `3. Приглашайте друзей: +${tickets(g.tickets_per_referral)} за каждого` : `3. Пригласите друзей: ${tickets(g.tickets_per_referral)} за каждого. Без приглашений билетов нет`]),
    '', `📅 До ${fmtDate(g.ends_at, tz)}`,
  ].join('\n');
  let shown = Math.min(20, prizes.length);
  while (shown > 1 && build('', shown).length > limit) shown--;
  let d = g.description.trim();
  while (d && build(d, shown).length > limit) d = d.length < 20 ? '' : d.slice(0, Math.floor(d.length * 0.9)).replace(/\s+\S*$/, '').replace(/…?$/, '…');
  return build(d, shown);
}

/** Предупреждение о поддельных администраторах. Без указанного ника не показывается. */
const scamNote = (contact: string | null) => contact ? `\n\n⚠️ <b>Не ведитесь на мошенников!</b>\nОригинальный аккаунт администратора: @${esc(contact)}` : '';

export const replacementText = (g: Giveaway, w: any, contact: string | null) => `🔄 <b>Розыгрыш «${esc(g.title)}»: новый победитель</b>\n\n${winnerTag(w)} — ${esc(w.prize)}\n\nВыбран случайно среди билетов этого розыгрыша. Поздравляем!${scamNote(contact)}`;

const winnerLine = (w: any) => `${w.place}. ${esc(displayName({ ...w, id: w.user_id }))} — ${esc(w.prize)}`;

export function subscribeText(g: Giveaway, channels: Channel[], retry = false) {
  const names = channels.map((c) => `«${esc(c.title)}»`).join(', ');
  const what = channels.length > 1 ? `каналы ${names}` : `канал ${names}`;
  return retry
    ? `Подписка пока не найдена.\n\nПодпишитесь на ${what} и нажмите «Проверить подписку» ещё раз.`
    : `🎁 <b>${esc(g.title)}</b>${g.assignment ? '\n' + organizerNote(g)[0] : ''}\n\nЧтобы участвовать, подпишитесь на ${what}, затем нажмите «Проверить подписку».`;
}

export function menuText(g: Giveaway, p: Participant, tz: string, welcome = false) {
  const note = statusNote(g);
  return [
    welcome ? `✅ <b>Вы участвуете!</b>\n${esc(g.title)}` : `🎁 <b>${esc(g.title)}</b>`,
    ...organizerNote(g), ...(note ? [note] : []), '',
    `🎟 У вас ${tickets(p.tickets)}`, `📅 До ${fmtDate(g.ends_at, tz)}`,
    ...(!note && g.tickets_per_referral ? ['', `Каждый подтверждённый друг: +${tickets(g.tickets_per_referral)}. Больше билетов — выше шанс при случайном выборе.`] : []),
  ].join('\n');
}

export const linkText = (g: Giveaway, link: string) => [
  '🔗 <b>Ваша ссылка для приглашений</b>', '', `<code>${esc(link)}</code>`, '',
  `Друг должен впервые запустить бота по этой ссылке и подписаться на канал. После этого вы получите +${tickets(g.tickets_per_referral)}.`,
].join('\n');

const INVITE_STATUS: Record<string, string> = { confirmed: '✅', pending: '⏳', revoked: '➖', rejected: '🚫' };
export function invitesText(s: { total: number; confirmed: number; pending: number; revoked: number; rejected: number }, last: any[]) {
  return ['👥 <b>Мои приглашения</b>', '',
    `Всего приглашено: ${s.total}`, `✅ Подтверждены: ${s.confirmed}`, `⏳ Ещё не подписались: ${s.pending}`,
    ...(s.revoked ? [`➖ Отписались или исключены: ${s.revoked}`] : []),
    ...(s.rejected ? [`🚫 Не засчитаны, уже были в боте: ${s.rejected}`] : []),
    ...(last.length ? ['', '<b>Последние</b>', ...last.map((r) => `${INVITE_STATUS[r.status]} ${esc(displayName(r))}`)] : ['', 'Пока никого. Отправьте друзьям свою ссылку.']),
  ].join('\n');
}

export const ticketsText = (g: Giveaway, p: Participant, base: number, ref: number) => [
  '🎟 <b>Мои билеты</b>', '', `Действующих билетов: <b>${p.tickets}</b>`, `За участие: ${base}`, `За приглашения: ${ref}`, '',
  ...organizerNote(g), 'При случайном выборе у каждого допущенного билета равный шанс.',
  'Если приглашённый отпишется от канала, билет за него перестаёт действовать.',
].join('\n');

const medal = (n: number) => ['🥇', '🥈', '🥉'][n - 1] ?? n + '.';
export const statsText = (p: Participant, s: { total: number; confirmed: number; pending: number }, link: string, tz: string) => [
  '📊 <b>ТВОЙ ПРОФИЛЬ</b>', '', `Количество приглашённых: ${s.total}`, `Подтверждённые приглашения: ${s.confirmed}`,
  `Неподтверждённые приглашения: ${s.total - s.confirmed}`, `Твои билеты: ${p.tickets}`,
  `Дата регистрации: ${fmtDate(p.created_at, tz)}`, '', 'Твоя ссылка:', `<code>${esc(link)}</code>`,
].join('\n');

export const rulesText = (g: Giveaway) => [
  '📜 <b>Правила розыгрыша</b>', '', ...(g.rules ? [esc(g.rules), ''] : []),
  `• За участие: ${tickets(g.base_tickets)}, за каждого подтверждённого друга: +${g.tickets_per_referral}.`,
  g.referral_new_users_only ? '• Засчитываются только те, кто раньше не участвовал в розыгрышах бота.' : '• Каждый приглашённый засчитывается один раз за розыгрыш.',
  '• Подписка на канал нужна до подведения итогов. Без неё билеты не действуют.',
  ...organizerNote(g), '• Свободные места разыгрываются случайно. У каждого допущенного билета равный шанс.',
  g.one_prize_per_user ? '• Один участник получает не больше одного приза.' : '• Один участник может получить несколько призов.',
  ...(g.claim_hours ? [`• Победитель должен ответить боту в течение ${g.claim_hours} ч после сообщения о выигрыше, иначе приз может перейти другому участнику.`] : []),
].join('\n');

const winnerTag = (w: any) => w.username ? '@' + esc(w.username) : `<a href="tg://user?id=${w.user_id}">${esc(displayName({ ...w, id: w.user_id }))}</a>`;
export function resultsText(g: Giveaway, winners: any[], contact: string | null) {
  const d = winners[0];
  return [`🏆 <b>Итоги розыгрыша «${esc(g.title)}»</b>`, '', ...winners.map((w) =>
    `${medal(w.place)} ${winnerTag(w)} — ${esc(w.prize)}${g.assignment?.place === w.place && g.assignment?.user_id === w.user_id ? " (выбор организатора)" : ""}`),
    '', 'Поздравляем победителей!', '', `Участников: ${d.entries_count}, билетов: ${d.total_tickets}`,
    `Контрольная сумма списка билетов: <code>${d.entries_hash}</code>`].join('\n') + scamNote(contact);
}

export const respondedText = (g: Giveaway, prizes: { place: number; title: string }[], contact: string | null) => [
  '✅ <b>Спасибо, ответ получен!</b>', '', `Розыгрыш «${esc(g.title)}»`, ...prizes.map((p) => `${p.place} место: ${esc(p.title)}`), '',
  'Организатор знает, что вы на связи, и напишет вам, чтобы передать приз.',
].join('\n') + scamNote(contact);

export function notification(type: string, g: Giveaway, d: any, tz: string): string {
  const t = `«${esc(g.title)}»`;
  switch (type) {
    case 'confirmed': return `✅ Подписка найдена, вы участвуете в розыгрыше ${t}!\nВаших билетов: ${d.tickets}`;
    case 'referral_confirmed': return (d.count > 1 ? `🎉 Подтверждено приглашений: ${d.count}\n\n` : `🎉 Приглашение подтверждено: ${esc(d.invitee)}\n\n`) +
      (d.amount ? `Начислено: +${tickets(d.amount)}\n` : '') + `Всего билетов: ${d.tickets}`;
    case 'referral_revoked': return (d.count > 1 ? `➖ Больше не действует приглашений: ${d.count}. Участники отписались от канала или исключены.` : `➖ Приглашение ${esc(d.invitee)} больше не действует: участник отписался от канала или исключён.`) + `\nВаших билетов: ${d.tickets}`;
    case 'unsubscribed': return `⚠️ Вы отписались от канала, поэтому участие в розыгрыше ${t} приостановлено.\n\nПодпишитесь снова до ${fmtDate(g.ends_at, tz)}, и билеты вернутся.`;
    case 'reminder': return `⏰ Розыгрыш ${t} заканчивается ${fmtDate(g.ends_at, tz)}.\n\nУ вас ${tickets(d.tickets)}. Ещё можно пригласить друзей. Не отписывайтесь от канала до подведения итогов.`;
    case 'winner': return `🏆 <b>Поздравляем, вы выиграли!</b>\n\nРозыгрыш ${t}\n${d.prizes.map((p: any) => `${p.place} место: ${esc(p.title)}`).join('\n')}\n\n${d.deadline ? `Нажмите кнопку ниже до ${fmtDate(d.deadline, tz)}. Если не ответить, приз может перейти другому участнику. Организатор свяжется с вами и передаст приз.` : 'Нажмите кнопку ниже, чтобы организатор знал, что вы на связи. Он свяжется с вами и передаст приз.'}${scamNote(d.contact)}`;
    case 'prize_reassigned': return `Приз «${esc(d.prize)}» в розыгрыше ${t} передан другому участнику.\n\nЕсли это ошибка, напишите организатору.`;
    case 'results': return `🏁 Подведены итоги розыгрыша ${t}. Победители объявлены в канале. Спасибо за участие!${scamNote(d.contact)}`;
    case 'disqualified': return `🚫 Вы исключены из розыгрыша ${t}.\nПричина: ${esc(d.reason || 'нарушение правил')}`;
    case 'restricted': return `⏸ Ваше участие в розыгрыше ${t} временно ограничено.\nПричина: ${esc(d.reason || 'проверка')}`;
    case 'restored': return `✅ Ваше участие в розыгрыше ${t} восстановлено.`;
    default: throw new Error('неизвестный тип уведомления: ' + type);
  }
}
