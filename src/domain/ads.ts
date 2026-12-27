import type { Db } from '../db.js';
import { newRefCode } from '../util.js';
import { audit } from './audit.js';
import { UserError } from './types.js';

export interface AdLink { id: number; giveaway_id: number; title: string; code: string }
export interface SourceRow { label: string; ad?: AdLink; came: number; subscribed: number; active: number; friends: number }

export const findAd = (db: Db, code: string) => db.one<AdLink>('select * from ad_links where code = $1', [code]);

export async function createAd(db: Db, actor: number, giveawayId: number, raw: string) {
  const title = raw.trim().replace(/\s+/g, ' ');
  if (!title || title.length > 60) throw new UserError('Название ссылки: от 1 до 60 символов');
  await db.tx(async (q) => {
    const g = (await q.query('select status from giveaways where id = $1 and deleted_at is null for update', [giveawayId])).rows[0];
    if (!g || !['draft', 'scheduled', 'active'].includes(g.status)) throw new UserError('Ссылку можно создать до окончания розыгрыша');
    if ((await q.query('select count(*) n from ad_links where giveaway_id = $1', [giveawayId])).rows[0].n >= 100) throw new UserError('Не больше 100 ссылок на розыгрыш');
    const r = await q.query('insert into ad_links (giveaway_id, title, code, created_by) values ($1,$2,$3,$4) on conflict (giveaway_id, lower(title)) do nothing', [giveawayId, title, newRefCode(), actor]);
    if (!r.rowCount) throw new UserError(`Ссылка «${title}» уже есть`);
    await audit(q, actor, 'ad.create', 'giveaway:' + giveawayId, { title });
  });
}

/** Удалить можно только ссылку, по которой никто не пришёл: иначе потеряется статистика. */
export async function deleteAd(db: Db, actor: number, giveawayId: number, id: number) {
  await db.tx(async (q) => {
    const r = await q.query(`delete from ad_links a where id = $1 and giveaway_id = $2
      and not exists (select 1 from participants where giveaway_id = $2 and source = 'ad:' || a.id) returning title`, [id, giveawayId]);
    if (!r.rowCount) throw new UserError('По этой ссылке уже пришли люди, удалить её нельзя');
    await audit(q, actor, 'ad.delete', 'giveaway:' + giveawayId, { title: r.rows[0].title });
  });
}

const SOURCES: Record<string, string> = { direct: 'Сами нашли бота', referral: 'По ссылкам друзей', 'src:announce': 'Анонс в канале' };
export const sourceLabel = (s: string) => SOURCES[s] ?? (s.startsWith('src:') ? 'Метка ' + s.slice(4) : 'Рекламная ссылка');

/** Откуда пришли участники: сначала рекламные ссылки (и пустые тоже), затем остальное. */
export async function sourceReport(db: Db, giveawayId: number): Promise<SourceRow[]> {
  const [ads, rows] = await Promise.all([
    db.rows<AdLink>('select * from ad_links where giveaway_id = $1 order by id', [giveawayId]),
    db.rows(`select source, count(*) came, count(confirmed_at) subscribed, count(*) filter (where status = 'active') active,
      sum(confirmed_referrals) friends from participants where giveaway_id = $1 group by source order by count(*) desc`, [giveawayId])]);
  const stat = (r: any) => ({ came: Number(r?.came ?? 0), subscribed: Number(r?.subscribed ?? 0), active: Number(r?.active ?? 0), friends: Number(r?.friends ?? 0) });
  const known = new Set(ads.map((a) => 'ad:' + a.id));
  return [...ads.map((ad) => ({ label: ad.title, ad, ...stat(rows.find((r) => r.source === 'ad:' + ad.id)) })).sort((a, b) => b.came - a.came),
    ...rows.filter((r) => !known.has(r.source)).map((r) => ({ label: sourceLabel(r.source), ...stat(r) }))];
}
