import { GrammyError, type Api } from 'grammy';
import type { Db } from '../db.js';
import type { Channel } from './types.js';
import { enqueue } from './jobs.js';

/** Канал недоступен боту. Это проблема настройки, а не участника: наказывать за неё нельзя. */
export class ChannelConfigError extends Error {}

const MEMBER = new Set(['creator', 'administrator', 'member']);
export const isMember = (m: { status: string; is_member?: boolean }) =>
  MEMBER.has(m.status) || (m.status === 'restricted' && m.is_member === true);

export const getChannels = (db: Db, giveawayId: number) =>
  db.rows<Channel>('select * from giveaway_channels where giveaway_id = $1 order by position', [giveawayId]);

export const saveSubscription = (db: Db, userId: number, chatId: number, member: boolean) =>
  db.query(`insert into subscriptions (user_id, chat_id, is_member) values ($1,$2,$3)
    on conflict (user_id, chat_id) do update set is_member = excluded.is_member, checked_at = now(),
      changed_at = case when subscriptions.is_member <> excluded.is_member then now() else subscriptions.changed_at end`,
    [userId, chatId, member]);

/** Спрашивает Telegram, состоит ли пользователь во всех каналах. Сбой сети = исключение, а не «не подписан». */
export async function checkMembership(db: Db, api: Api, userId: number, channels: Channel[]): Promise<boolean> {
  if (!channels.length) throw new ChannelConfigError('у розыгрыша нет обязательного канала');
  const res = await Promise.all(channels.map(async (c) => {
    let member: boolean;
    try {
      member = isMember(await api.getChatMember(c.chat_id, userId));
    } catch (e) {
      if (!(e instanceof GrammyError)) throw e;
      const d = e.description.toLowerCase();
      if (e.error_code === 400 && /user not found|participant_id_invalid|user_id_invalid|member not found/.test(d)) member = false;
      else if (e.error_code === 400 || e.error_code === 403) throw new ChannelConfigError(`канал «${c.title}»: ${e.description}`);
      else throw e;
    }
    await saveSubscription(db, userId, c.chat_id, member);
    return member;
  }));
  return res.every(Boolean);
}

export interface SubResult { before: string; after: string; first: boolean; accepting: boolean }

export async function applySubscription(db: Db, giveawayId: number, userId: number, subscribed: boolean): Promise<SubResult | null> {
  const r: SubResult | null = (await db.one('select set_subscription($1,$2,$3) r', [giveawayId, userId, subscribed]))!.r;
  // при запрете на участие подписка есть, а участия нет: поздравлять не с чем
  return r && { ...r, first: r.first && r.after === 'active' };
}

/** Был ли приглашённый новым для канала. Вызывать до зачёта подписки. */
export const noteEntry = (db: Db, giveawayId: number, userId: number, fresh: boolean) =>
  db.query('select note_entry($1,$2,$3)', [giveawayId, userId, fresh]);

export async function refreshSubscription(db: Db, api: Api, giveawayId: number, userId: number, channels?: Channel[]) {
  const member = await checkMembership(db, api, userId, channels ?? await getChannels(db, giveawayId));
  await noteEntry(db, giveawayId, userId, !member);
  return { member, result: await applySubscription(db, giveawayId, userId, member) };
}

export const alertChannelProblem = (db: Db, message: string) =>
  enqueue(db, 'admin_alert', { type: 'channel', message }, { priority: 1, dedupe: `alert:channel:${message}:${new Date().toISOString().slice(0, 13)}` });
