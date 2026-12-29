import { displayName, esc, fmtDate, plural } from '../util.js';
import { t } from './templates.js';
import type { Channel, Giveaway, Participant, Prize } from '../domain/types.js';

export const refLink = (bot: string, code: string) => `https://t.me/${bot}?start=${code}`;
export const participateUrl = (bot: string, id: number) => `https://t.me/${bot}?start=g_${id}`;
const tickets = (n: number) => `${n} ${plural(n, 'билет', 'билета', 'билетов')}`;

/** Чат с администратором: победителю не нужно набирать ник, а значит, нельзя ошибиться. */
export const contactUrl = (contact: string, g: Giveaway) => `https://t.me/${contact}?text=${encodeURIComponent(t('greeting', { название: g.title }))}`;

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

export const statusNote = (g: Giveaway) =>
  g.status === 'finished' ? t('status_finished') || 'Розыгрыш завершён' : g.status === 'cancelled' ? t('status_cancelled') || 'Розыгрыш отменён'
    : g.is_paused ? t('status_paused') || 'Розыгрыш приостановлен' : g.ends_at <= new Date() ? t('status_ended') || 'Приём участников закончен' : '';

const medal = (n: number) => ['🥇', '🥈', '🥉'][n - 1] ?? n + '.';
const paid = (g: Giveaway) => g.tickets_per_referral > 0 || hasBonus(g);
const scam = (contact: string | null) => contact ? t('scam', { админ: esc(contact) }) : '';
const channelNames = (channels: Channel[]) => (channels.length > 1 ? 'каналы ' : 'канал ') + channels.map((c) => `«${esc(c.title)}»`).join(', ');
const base = (g: Giveaway, tz: string) => ({
  название: esc(g.title), дата: fmtDate(g.ends_at, tz), организатор: '', статус: statusNote(g),
  за_участие: g.base_tickets ? tickets(g.base_tickets) : '', за_друга: g.tickets_per_referral ? tickets(g.tickets_per_referral) : '', бонус: hasBonus(g) ? bonus(g) : '',
  награда: rewards(g), кто_считается: paid(g) && g.referral_new_subs_only ? t('who_counts') : '', без_друзей: g.base_tickets ? '' : t('no_base'),
});
const prizeList = (prizes: Prize[], shown: number, details: boolean) => [
  ...prizes.slice(0, shown).map((p) => `${medal(p.place)} ${esc(p.title.slice(0, 100))}${details && p.description ? ' — ' + esc(p.description.slice(0, 100)) : ''}`),
  ...(prizes.length > shown ? [`…и ещё ${prizes.length - shown}`] : [])].join('\n');
/** Если текст длиннее лимита, сначала сокращается описание, затем список призов. */
function fit(g: Giveaway, prizes: Prize[], limit: number, build: (description: string, shown: number) => string): string {
  let shown = Math.min(20, prizes.length);
  while (shown > 1 && build('', shown).length > limit) shown--;
  let d = g.description.trim();
  while (d && build(d, shown).length > limit) d = d.length < 20 ? '' : d.slice(0, Math.floor(d.length * 0.9)).replace(/\s+\S*$/, '').replace(/…?$/, '…');
  return build(d, shown);
}

export function giveawayText(g: Giveaway, prizes: Prize[], tz: string, winners: any[] = []) {
  const won = g.results_published_at && winners.length ? t('winners_block', { список: winners.slice(0, 20).map(winnerLine).join('\n') }) : '';
  return fit(g, prizes, 4000, (d, shown) => t(statusNote(g) ? 'giveaway_closed' : 'giveaway',
    { ...base(g, tz), описание: esc(d), призы: prizeList(prizes, shown, true), победители: won }));
}

/** Пост в канал. */
export const announceText = (g: Giveaway, prizes: Prize[], channels: Channel[], tz: string, limit: number) =>
  fit(g, prizes, limit, (d, shown) => t('announce', { ...base(g, tz), описание: esc(d), призы: prizeList(prizes, shown, false),
    канал: `${channels.length > 1 ? 'каналы' : 'канал'} ${channels.map((c) => `<a href="${esc(c.url)}">${esc(c.title)}</a>`).join(', ')}` }));

export const replacementText = (g: Giveaway, w: any, contact: string | null) =>
  t('replacement', { название: esc(g.title), победитель: winnerTag(w), приз: esc(w.prize), мошенники: scam(contact) });

const winnerLine = (w: any) => `${w.place}. ${esc(displayName({ ...w, id: w.user_id }))} — ${esc(w.prize)}`;

export const subscribeText = (g: Giveaway, channels: Channel[], tz: string, retry = false) => retry
  ? t('subscribe_retry', { название: esc(g.title), канал: channelNames(channels) })
  : t('subscribe', { ...base(g, tz), канал: channelNames(channels) });
export const barredText = (g: Giveaway, channels: Channel[]) => t('barred', { название: esc(g.title), канал: channelNames(channels) });

export const menuText = (g: Giveaway, p: Participant, tz: string, welcome = false) => t(statusNote(g) ? 'menu_closed' : welcome ? 'welcome' : 'menu', {
  ...base(g, tz), билеты: tickets(p.tickets), число: String(p.tickets), до_бонуса: hasBonus(g) ? String(g.bonus_every - p.confirmed_referrals % g.bonus_every) : '' });

export const linkText = (g: Giveaway, link: string) =>
  t('link', { название: esc(g.title), ссылка: esc(link), награда: rewards(g), предупреждение: g.referral_new_subs_only ? t('link_warning') : '' });
export const shareText = (g: Giveaway) => t('share', { название: g.title });

const INVITE_STATUS: Record<string, string> = { confirmed: '✅', pending: '⏳', revoked: '➖', rejected: '🚫' };
export const invitesText = (s: { total: number; confirmed: number; pending: number; revoked: number; rejected: number }, last: any[]) => t('invites', {
  всего: String(s.total), подтверждены: String(s.confirmed), ждут: String(s.pending), снято: s.revoked ? String(s.revoked) : '', не_засчитаны: s.rejected ? String(s.rejected) : '',
  последние: last.map((r) => `${INVITE_STATUS[r.status]} ${esc(displayName(r))}`).join('\n') || t('no_friends') });

export const ticketsText = (g: Giveaway, p: Participant, own: number, ref: number, extra: number) => t('tickets', {
  число: String(p.tickets), билеты: tickets(p.tickets), организатор: '', участие: String(own), приглашения: String(ref), бонусные: hasBonus(g) || extra ? String(extra) : '' });

export const statsText = (p: Participant, s: { total: number; confirmed: number }, link: string, tz: string) => t('stats', {
  всего: String(s.total), подтверждены: String(s.confirmed), не_подтверждены: String(s.total - s.confirmed), число: String(p.tickets), билеты: tickets(p.tickets),
  регистрация: fmtDate(p.created_at, tz), ссылка: esc(link) });

export function rulesText(g: Giveaway) {
  const friends = !paid(g) ? '' : t('rules_friends', {
    уже_подписан: g.block_subscribed ? t('rule_barred') : g.referral_new_subs_only ? t('rule_subscribed') : '',
    уже_участвовал: t(g.referral_new_users_only ? 'rule_old_no' : 'rule_old_yes') });
  const build = (own: string) => t('rules', { ...base(g, 'UTC'), свои_правила: esc(own), про_друзей: friends,
    про_призы: t(g.one_prize_per_user ? 'rule_one_prize' : 'rule_many_prizes'), часы: g.claim_hours ? String(g.claim_hours) : '' });
  // сообщение Telegram не длиннее 4096 символов
  const room = 4000 - build('').length;
  return build(g.rules.length > room ? g.rules.slice(0, room - 1) + '…' : g.rules);
}

const winnerTag = (w: any) => w.username ? '@' + esc(w.username) : `<a href="tg://user?id=${w.user_id}">${esc(displayName({ ...w, id: w.user_id }))}</a>`;
const newYearMedals = ['🥇', '🥈', '🥉', '🎄', '🎅'];
// В карточке приза значки могут стоять после названия или суммы. Меняем только отображение в посте.
const newYearPrize = (title: string) => title
  .replace(/^(Telegram Premium\b.+?)\s*💎$/i, '💎 $1')
  .replace(/^(\d+)\s*⭐️?\s*(Telegram Stars)$/i, '⭐️ $1 $2');

export function resultsText(g: Giveaway, winners: any[], contact: string | null) {
  const holiday = /\bNOVA\s+NEW\s+YEAR\s+GIVEAWAY\b/i.test(g.title);
  const lines = winners.map(w => holiday
    ? t('line_winner_new_year', { медаль: newYearMedals[w.place - 1] ?? '🎁', место: String(w.place),
        победитель: winnerTag(w), приз: esc(newYearPrize(w.prize)) })
    : t('line_winner', { медаль: medal(w.place), победитель: winnerTag(w), приз: esc(w.prize) }));
  return t(holiday ? 'results_new_year' : 'results', {
    название: esc(g.title), участников: String(winners[0].entries_count), всего_билетов: String(winners[0].total_tickets),
    победители: lines.join(holiday ? '\n\n' : '\n'), мест: String(winners.length),
    кнопка: esc(t('btn_here')), админ: esc(contact), мошенники: scam(contact),
  });
}

const wonList = (prizes: { place: number; title: string }[]) => prizes.map((p) => t('line_place', { место: String(p.place), приз: esc(p.title) })).join('\n');
export const respondedText = (g: Giveaway, prizes: { place: number; title: string }[], contact: string | null) =>
  t('responded', { название: esc(g.title), выигрыш: wonList(prizes), мошенники: scam(contact) });

const NOTES = ['confirmed', 'referral_confirmed', 'referral_rejected', 'referral_revoked', 'unsubscribed', 'reminder', 'winner', 'winner_reminder', 'nudge', 'prize_reassigned', 'results', 'disqualified', 'restricted', 'restored'];
export function notification(type: string, g: Giveaway, d: any, tz: string): string {
  if (!NOTES.includes(type)) throw new Error('неизвестный тип уведомления: ' + type);
  const key = type === 'results' ? 'results_notice' : type === 'winner' && !d.deadline ? 'winner_nolimit' : type.startsWith('referral_') && d.count > 1 ? type + '_many' : type;
  return t(key, { ...base(g, tz), число: String(d.tickets ?? 0), билеты: tickets(d.tickets ?? 0), друг: esc(d.invitee), сколько: String(d.count ?? 1),
    начислено: d.amount ? tickets(d.amount) : '', бонус_сейчас: d.bonus > 0 ? tickets(d.bonus) : '', минус_бонус: d.bonus < 0 ? tickets(-d.bonus) : '',
    выигрыш: d.prizes ? wonList(d.prizes) : '', срок: d.deadline ? fmtDate(d.deadline, tz) : '', мошенники: scam(d.contact ?? null), приз: esc(d.prize),
    канал: d.channels ? channelNames(d.channels) : '', причина: esc(d.reason || (type === 'restricted' ? 'проверка' : 'нарушение правил')) });
}
