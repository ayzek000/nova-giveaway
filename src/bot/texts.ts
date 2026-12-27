import { displayName, esc, fmtDate, plural } from '../util.js';
import type { Channel, Giveaway, Participant, Prize } from '../domain/types.js';

export const refLink = (bot: string, code: string) => `https://t.me/${bot}?start=${code}`;
export const participateUrl = (bot: string, id: number) => `https://t.me/${bot}?start=g_${id}`;
const tickets = (n: number) => `${n} ${plural(n, 'билет', 'билета', 'билетов')}`;

/** Чат с администратором: победителю не нужно набирать ник, а значит, нельзя ошибиться. */
export const contactUrl = (contact: string, g: Giveaway) =>
  `https://t.me/${contact}?text=${encodeURIComponent(`Здравствуйте! Пишу по поводу приза в розыгрыше «${g.title}».`)}`;

const hasBonus = (g: Giveaway) => g.bonus_every > 0 && g.bonus_tickets > 0;
const bonus = (g: Giveaway) => `+${tickets(g.bonus_tickets)} за каждые ${g.bonus_every} ${plural(g.bonus_every, 'друга', 'друга', 'друзей')}`;
/** «+1 билет за каждого, ещё +2 билета за каждые 5 друзей» */
const rewards = (g: Giveaway) => [...(g.tickets_per_referral ? [`+${tickets(g.tickets_per_referral)} за каждого`] : []), ...(hasBonus(g) ? [bonus(g)] : [])].join(', ещё ');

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

/** Как получить билеты: одинаково на экране розыгрыша и в правилах. */
const ticketLines = (g: Giveaway) => [
  ...(g.base_tickets ? [`✅ За участие: ${tickets(g.base_tickets)}`] : []),
  ...(g.tickets_per_referral ? [`👥 За каждого друга: +${tickets(g.tickets_per_referral)}`] : []),
  ...(hasBonus(g) ? [`🎯 Бонус: ${bonus(g)}`] : []),
];
/** Кого засчитывать: коротко, для экранов со ссылкой и анонса. */
const whoCounts = (g: Giveaway) => g.referral_new_subs_only ? 'Считаются только друзья, которые ещё не подписаны на канал' : '';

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
    lines.push('', '🏆 <b>Призы</b>');
    for (const p of prizes.slice(0, 20)) lines.push(`${medal(p.place)} ${esc(p.title.slice(0, 100))}${p.description ? ' — ' + esc(p.description.slice(0, 100)) : ''}`);
    if (prizes.length > 20) lines.push(`…и ещё ${prizes.length - 20}`);
  }
  if (!statusNote(g)) lines.push('', '🎟 <b>Билеты</b>', ...ticketLines(g), '🎲 Чем больше билетов, тем выше шанс');
  lines.push('', `📅 До ${fmtDate(g.ends_at, tz)}`);
  if (g.results_published_at && winners.length) lines.push('', '🏆 <b>Победители</b>', ...winners.slice(0, 20).map(winnerLine));
  return lines.join('\n');
}

/** Пост в канал. Если текст длиннее лимита, сначала сокращается описание, затем список призов. */
export function announceText(g: Giveaway, prizes: Prize[], channels: Channel[], tz: string, limit: number): string {
  const build = (description: string, shown: number) => [
    `🎁 <b>${esc(g.title)}</b>`, ...organizerNote(g), ...(description ? ['', esc(description)] : []),
    '', '🏆 <b>Призы</b>', ...prizes.slice(0, shown).map((p) => `${medal(p.place)} ${esc(p.title.slice(0, 100))}`), ...(prizes.length > shown ? [`…и ещё ${prizes.length - shown}`] : []),
    '', '🚀 <b>Как участвовать</b>',
    `1️⃣ Подпишитесь на ${channels.length > 1 ? 'каналы' : 'канал'} ${channels.map((c) => `<a href="${esc(c.url)}">${esc(c.title)}</a>`).join(', ')}`,
    '2️⃣ Нажмите «Участвовать» и подтвердите подписку в боте',
    ...(!rewards(g) ? [] : [g.base_tickets ? `3️⃣ Приглашайте друзей: ${rewards(g)}` : `3️⃣ Пригласите друзей: ${rewards(g)}. Без приглашений билетов нет`]),
    ...(rewards(g) && whoCounts(g) ? [`🆕 ${whoCounts(g)}`] : []),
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
    ? `🔍 <b>Подписка пока не найдена</b>\n\n1️⃣ Подпишитесь на ${what}\n2️⃣ Нажмите «Проверить подписку» ещё раз`
    : `🎁 <b>${esc(g.title)}</b>${g.assignment ? '\n' + organizerNote(g)[0] : ''}\n\nДо участия два шага:\n1️⃣ Подпишитесь на ${what}\n2️⃣ Нажмите «Проверить подписку»\n\n${g.base_tickets ? `🎟 Сразу получите ${tickets(g.base_tickets)}!` : '🎟 Билеты даются за приглашённых друзей.'}`;
}

export function menuText(g: Giveaway, p: Participant, tz: string, welcome = false) {
  const note = statusNote(g);
  return [
    welcome ? `✅ <b>Вы участвуете!</b>\n${esc(g.title)}` : `🎁 <b>${esc(g.title)}</b>`,
    ...organizerNote(g), ...(note ? [note] : []), '',
    `🎟 У вас ${tickets(p.tickets)}`, `📅 До ${fmtDate(g.ends_at, tz)}`,
    ...(!note && rewards(g) ? ['', `👥 Приглашайте друзей: ${rewards(g)}`, ...(whoCounts(g) ? [`🆕 ${whoCounts(g)}`] : []), '🎲 Больше билетов — выше шанс при случайном выборе'] : []),
    ...(!note && hasBonus(g) ? [`🎯 До следующего бонуса осталось друзей: ${g.bonus_every - p.confirmed_referrals % g.bonus_every}`] : []),
  ].join('\n');
}

export const linkText = (g: Giveaway, link: string) => [
  '🔗 <b>Ваша ссылка для приглашений</b>', '', `<code>${esc(link)}</code>`, '',
  '🚀 <b>Как это работает</b>', '1️⃣ Отправьте ссылку другу', '2️⃣ Друг запускает по ней бота', '3️⃣ Подписывается на канал и нажимает «Проверить подписку»',
  ...(rewards(g) ? [`🎟 Вы получаете: ${rewards(g)}`] : []),
  ...(g.referral_new_subs_only ? ['', '⚠️ Если друг уже подписан на канал, билет за него не начисляется.'] : []),
].join('\n');

const INVITE_STATUS: Record<string, string> = { confirmed: '✅', pending: '⏳', revoked: '➖', rejected: '🚫' };
export function invitesText(s: { total: number; confirmed: number; pending: number; revoked: number; rejected: number }, last: any[]) {
  return ['👥 <b>Мои приглашения</b>', '',
    `📨 Всего приглашено: ${s.total}`, `✅ Подтверждены: ${s.confirmed}`, `⏳ Ещё не подписались: ${s.pending}`,
    ...(s.revoked ? [`➖ Отписались или исключены: ${s.revoked}`] : []),
    ...(s.rejected ? [`🚫 Не засчитаны, уже были в канале или в боте: ${s.rejected}`] : []),
    ...(last.length ? ['', '<b>Последние</b>', ...last.map((r) => `${INVITE_STATUS[r.status]} ${esc(displayName(r))}`)] : ['', 'Пока никого. Отправьте друзьям свою ссылку.']),
  ].join('\n');
}

export const ticketsText = (g: Giveaway, p: Participant, base: number, ref: number, extra: number) => [
  '🎟 <b>Мои билеты</b>', '', `🎫 Всего действует: <b>${p.tickets}</b>`, '', `✅ За участие: ${base}`, `👥 За приглашения: ${ref}`, ...(hasBonus(g) || extra ? [`🎯 Бонус: ${extra}`] : []), '',
  ...organizerNote(g), '🎲 При случайном выборе у каждого допущенного билета равный шанс. 5 билетов — это 5 шансов.',
  '➖ Если приглашённый отпишется от канала, билет за него перестаёт действовать.' + (hasBonus(g) ? ' Бонус тоже пересчитывается.' : ''),
].join('\n');

const medal = (n: number) => ['🥇', '🥈', '🥉'][n - 1] ?? n + '.';
export const statsText = (p: Participant, s: { total: number; confirmed: number; pending: number }, link: string, tz: string) => [
  '📊 <b>ТВОЙ ПРОФИЛЬ</b>', '', `Количество приглашённых: ${s.total}`, `Подтверждённые приглашения: ${s.confirmed}`,
  `Неподтверждённые приглашения: ${s.total - s.confirmed}`, `Твои билеты: ${p.tickets}`,
  `Дата регистрации: ${fmtDate(p.created_at, tz)}`, '', 'Твоя ссылка:', `<code>${esc(link)}</code>`,
].join('\n');

export function rulesText(g: Giveaway) {
  const invites = g.tickets_per_referral > 0 || hasBonus(g);
  const build = (own: string) => [
    '📜 <b>Правила розыгрыша</b>', '', ...(own ? [esc(own), ''] : []),
    '🎟 <b>Как получить билеты</b>', ...ticketLines(g),
    ...(invites ? ['', '👥 <b>Какие друзья засчитываются</b>', '🔗 Друг запустил бота по вашей ссылке и потом подписался на канал',
      ...(g.referral_new_subs_only ? ['🚫 Друг уже был подписан на канал: билета нет'] : []),
      ...(g.referral_new_users_only ? ['🚫 Друг уже участвовал в розыгрышах бота: билета нет'] : []),
      '☝️ Каждый друг считается один раз',
      `➖ Друг отписался: билет снимается${hasBonus(g) ? ', бонус пересчитывается' : ''}`] : []),
    '', '📢 <b>Подписка</b>', 'Оставайтесь в канале до подведения итогов. Без подписки билеты не действуют.',
    '', '🏆 <b>Как выбирают победителей</b>', ...organizerNote(g),
    '🎲 Свободные места разыгрываются случайно, у каждого допущенного билета равный шанс', '📈 Больше билетов — выше шанс: 5 билетов это 5 шансов',
    g.one_prize_per_user ? '🎁 Один участник получает не больше одного приза' : '🎁 Один участник может получить несколько призов',
    ...(g.claim_hours ? [`⏰ Победитель должен ответить боту в течение ${g.claim_hours} ч после сообщения о выигрыше, иначе приз может перейти другому участнику`] : []),
  ].join('\n');
  // сообщение Telegram не длиннее 4096 символов
  const room = 4000 - build('').length;
  return build(g.rules.length > room ? g.rules.slice(0, room - 1) + '…' : g.rules);
}

const winnerTag = (w: any) => w.username ? '@' + esc(w.username) : `<a href="tg://user?id=${w.user_id}">${esc(displayName({ ...w, id: w.user_id }))}</a>`;
export function resultsText(g: Giveaway, winners: any[], contact: string | null) {
  const d = winners[0];
  return [`🏆 <b>Итоги розыгрыша «${esc(g.title)}»</b>`, '', ...winners.map((w) =>
    `${medal(w.place)} ${winnerTag(w)} — ${esc(w.prize)}${g.assignment?.place === w.place && g.assignment?.user_id === w.user_id ? " (выбор организатора)" : ""}`),
    '', 'Поздравляем победителей!', '', `Участников: ${d.entries_count}, билетов: ${d.total_tickets}`].join('\n') + scamNote(contact);
}

export const respondedText = (g: Giveaway, prizes: { place: number; title: string }[], contact: string | null) => [
  '✅ <b>Спасибо, ответ получен!</b>', '', `Розыгрыш «${esc(g.title)}»`, ...prizes.map((p) => `${p.place} место: ${esc(p.title)}`), '',
  'Организатор знает, что вы на связи, и напишет вам, чтобы передать приз.' + (contact ? ' Можно написать ему и самому: кнопка ниже.' : ''),
].join('\n') + scamNote(contact);

export function notification(type: string, g: Giveaway, d: any, tz: string): string {
  const t = `«${esc(g.title)}»`;
  switch (type) {
    case 'confirmed': return `✅ Подписка найдена, вы участвуете в розыгрыше ${t}!\nВаших билетов: ${d.tickets}`;
    case 'referral_confirmed': return (d.count > 1 ? `🎉 Подтверждено приглашений: ${d.count}\n\n` : `🎉 Приглашение подтверждено: ${esc(d.invitee)}\n\n`) +
      (d.amount ? `Начислено: +${tickets(d.amount)}\n` : '') + (d.bonus > 0 ? `🎯 Бонус за друзей: +${tickets(d.bonus)}\n` : '') + `Всего билетов: ${d.tickets}`;
    case 'referral_rejected': return (d.count > 1 ? `🚫 Не засчитано приглашений: ${d.count}. Эти друзья уже были подписаны на канал.` : `🚫 Приглашение не засчитано: ${esc(d.invitee)}\n\nЭтот друг уже был подписан на канал.`) + `\n\n💡 Приглашайте тех, кто ещё не подписан.\n🎟 Ваших билетов: ${d.tickets}`;
    case 'referral_revoked': return (d.count > 1 ? `➖ Больше не действует приглашений: ${d.count}. Участники отписались от канала или исключены.` : `➖ Приглашение ${esc(d.invitee)} больше не действует: участник отписался от канала или исключён.`) + (d.bonus < 0 ? `\nБонус пересчитан: −${tickets(-d.bonus)}` : '') + `\nВаших билетов: ${d.tickets}`;
    case 'unsubscribed': return `⚠️ Вы отписались от канала, поэтому участие в розыгрыше ${t} приостановлено.\n\nПодпишитесь снова до ${fmtDate(g.ends_at, tz)}, и билеты вернутся.`;
    case 'reminder': return `⏰ Розыгрыш ${t} заканчивается ${fmtDate(g.ends_at, tz)}.\n\nУ вас ${tickets(d.tickets)}. Ещё можно пригласить друзей. Не отписывайтесь от канала до подведения итогов.`;
    case 'winner': return `🏆 <b>Поздравляем, вы выиграли!</b>\n\nРозыгрыш ${t}\n${d.prizes.map((p: any) => `${p.place} место: ${esc(p.title)}`).join('\n')}\n\n${d.deadline ? `Нажмите кнопку ниже до ${fmtDate(d.deadline, tz)}. Если не ответить, приз может перейти другому участнику. Организатор свяжется с вами и передаст приз.` : 'Нажмите кнопку ниже, чтобы организатор знал, что вы на связи. Он свяжется с вами и передаст приз.'}${scamNote(d.contact)}`;
    case 'winner_reminder': return `⏰ <b>Вы выиграли, но ещё не ответили!</b>\n\nРозыгрыш ${t}\n${d.prizes.map((p: any) => `${p.place} место: ${esc(p.title)}`).join('\n')}\n\nНажмите «Я на связи» до ${fmtDate(d.deadline, tz)}, иначе приз может перейти другому участнику.${scamNote(d.contact)}`;
    case 'nudge': return `👋 Вы открыли розыгрыш ${t}, но пока не участвуете.\n\nОстался один шаг: подпишитесь на ${d.channels.length > 1 ? 'каналы' : 'канал'} ${d.channels.map((c: Channel) => `«${esc(c.title)}»`).join(', ')} и нажмите «Проверить подписку».\n\n📅 До ${fmtDate(g.ends_at, tz)}`;
    case 'prize_reassigned': return `Приз «${esc(d.prize)}» в розыгрыше ${t} передан другому участнику.\n\nЕсли это ошибка, напишите организатору.`;
    case 'results': return `🏁 Подведены итоги розыгрыша ${t}. Победители объявлены в канале. Спасибо за участие!${scamNote(d.contact)}`;
    case 'disqualified': return `🚫 Вы исключены из розыгрыша ${t}.\nПричина: ${esc(d.reason || 'нарушение правил')}`;
    case 'restricted': return `⏸ Ваше участие в розыгрыше ${t} временно ограничено.\nПричина: ${esc(d.reason || 'проверка')}`;
    case 'restored': return `✅ Ваше участие в розыгрыше ${t} восстановлено.`;
    default: throw new Error('неизвестный тип уведомления: ' + type);
  }
}
