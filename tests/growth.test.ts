import { afterAll, beforeEach, expect, test } from 'vitest';
import { createAd, sourceReport } from '../src/domain/ads.js';
import { currentWinners, startDraw } from '../src/domain/draw.js';
import { giveawayAction, publishResults } from '../src/domain/giveaways.js';
import { saveContact } from '../src/domain/settings.js';
import { OWNER, setup, type H } from './helpers.js';

let h: H;
beforeEach(async () => { await h?.db.close(); h = await setup(); });
afterAll(() => h.db.close());
const DAY = '2026-01-01 12:00', NIGHT = '2026-01-01 03:00';

test('бонус за каждые N друзей: начисляется, снимается при отписке, восстанавливается', async () => {
  const g = await h.giveaway({ bonus_every: 3, bonus_tickets: 2 });
  await h.join(1, g);
  const code = await h.code(g, 1);
  const t = async () => (await h.p(g, 1)).tickets;
  for (const i of [2, 3]) await h.join(i, g, code);
  expect(await t()).toBe(3);
  await h.press(1, 'm:' + g);
  expect(h.tg.last(1).text).toContain('осталось друзей: 1');
  await h.join(4, g, code);
  expect(await t()).toBe(6); // 1 + 3 + бонус 2
  await h.worker.drain();
  // частые уведомления откладываются и объединяются: не ждём паузу, а пропускаем её
  (h.worker as any).lastSent.clear();
  await h.db.query(`update jobs set run_at = now() where status = 'queued'`);
  await h.worker.drain();
  expect(h.tg.to(1).some((m) => m.text.includes('Бонус за друзей: +2 билета'))).toBe(true);
  await h.press(1, 't:' + g);
  expect(h.tg.last(1).text).toContain('Бонус: 2');
  await h.membership(4, false);
  expect(await t()).toBe(3);
  await h.membership(4, true);
  expect(await t()).toBe(6);
  for (const i of [5, 6, 7]) await h.join(i, g, code);
  expect(await t()).toBe(11); // 1 + 6 + 4
  expect(await h.db.rows(`select 1 from tickets where kind = 'bonus'`)).toHaveLength(1);
  expect(await h.consistent()).toBe(true);
});

test('бонус при одновременных подписках и отписках не расходится со счётчиками', async () => {
  const g = await h.giveaway({ bonus_every: 5, bonus_tickets: 3 });
  await h.join(1, g);
  const code = await h.code(g, 1), ids = Array.from({ length: 23 }, (_, i) => 10 + i);
  await Promise.all(ids.map((i) => h.join(i, g, code)));
  expect((await h.p(g, 1)).tickets).toBe(1 + 23 + 12);
  await Promise.all(ids.slice(0, 9).map((i) => h.membership(i, false)));
  expect((await h.p(g, 1)).tickets).toBe(1 + 14 + 6);
  expect(await h.consistent()).toBe(true);
});

test('бонус: неполная настройка не сохраняется', async () => {
  await expect(h.giveaway({ bonus_every: 5 })).rejects.toThrow('оба поля');
  await expect(h.giveaway({ bonus_every: 1, bonus_tickets: 1 })).rejects.toThrow('с 2 друзей');
});

test('неподписавшемуся одно напоминание, днём и только если он всё ещё не подписан', async () => {
  const g = await h.giveaway();
  for (const i of [1, 2, 3]) await h.start(i);
  await h.join(4, g);
  const nudges = () => h.tg.sent.filter((m) => m.text.includes('пока не участвуете')).map((m) => m.chat);
  await h.worker.schedule(DAY); await h.worker.drain();
  expect(nudges()).toEqual([]); // ещё рано
  await h.db.query(`update participants set created_at = now() - interval '4 hours'`);
  await h.db.query('update users set bot_blocked = true where id = 3');
  h.tg.members.add(2); // подписался, но событие потерялось
  await h.worker.schedule(NIGHT); await h.worker.drain();
  expect(nudges()).toEqual([]);
  await h.worker.schedule(DAY); await h.worker.schedule(DAY); await h.worker.drain();
  expect(nudges()).toEqual([1]);
  expect(h.tg.last(1).kb.inline_keyboard.map((r: any) => r[0].url ?? r[0].callback_data)).toEqual(['https://t.me/novadonat', 'c:' + g]);
  expect((await h.p(g, 2)).status).toBe('active');
  expect(h.tg.last(2).text).toContain('вы участвуете');
});

test('на паузе и при выключенной настройке о подписке не напоминаем', async () => {
  const g = await h.giveaway();
  await h.start(1);
  await h.db.query(`update participants set created_at = now() - interval '4 hours'`);
  await giveawayAction(h.db, OWNER, g, 'pause');
  await h.worker.schedule(DAY);
  await giveawayAction(h.db, OWNER, g, 'resume');
  await h.db.query(`insert into settings (key, value) values ('nudge_hours', '0')`);
  await h.worker.schedule(DAY);
  expect((await h.p(g, 1)).nudged_at).toBeNull();
});

test('победителю: кнопка администратора и одно напоминание, ответившему не напоминаем', async () => {
  await saveContact(h.db, 'nova_admin');
  const g = await h.giveaway();
  for (const i of [1, 2, 3]) await h.join(i, g);
  await giveawayAction(h.db, OWNER, g, 'finish');
  await startDraw(h.db, g, OWNER, '');
  await h.worker.drain();
  await publishResults(h.db, h.bot.api, OWNER, g);
  await h.worker.drain();
  const [a, b] = (await currentWinners(h.db, g)).map((w) => w.user_id);
  expect(h.tg.last(a).kb.inline_keyboard[1][0].url).toMatch(/^https:\/\/t\.me\/nova_admin\?text=/);
  await h.press(a, 'w:' + g);
  expect(h.tg.last(a).kb.inline_keyboard[0][0].url).toContain('t.me/nova_admin');
  const reminded = () => h.tg.sent.filter((m) => m.text.includes('ещё не ответили')).map((m) => m.chat);
  await h.worker.schedule(DAY); await h.worker.drain();
  expect(reminded()).toEqual([]); // до срока ещё двое суток
  await h.db.query(`update prize_claims set created_at = now() - interval '43 hours', deadline_at = now() + interval '5 hours'`);
  await h.worker.schedule(DAY); await h.worker.schedule(DAY); await h.worker.drain();
  expect(reminded()).toEqual([b]);
  expect(h.tg.last(b).kb.inline_keyboard[0][0].callback_data).toBe('w:' + g);
});

test('короткий срок ответа: напоминание в середине, а не сразу', async () => {
  const g = await h.giveaway({ claim_hours: 4, prizes: [{ title: 'П', description: '' }] });
  await h.join(1, g);
  await giveawayAction(h.db, OWNER, g, 'finish');
  await startDraw(h.db, g, OWNER, ''); await h.worker.drain();
  await publishResults(h.db, h.bot.api, OWNER, g);
  const sent = async () => (await h.db.one('select reminded_at from prize_claims'))!.reminded_at !== null;
  await h.worker.schedule(DAY);
  expect(await sent()).toBe(false);
  await h.db.query(`update prize_claims set created_at = created_at - interval '3 hours', deadline_at = deadline_at - interval '3 hours'`);
  await h.worker.schedule(DAY);
  expect(await sent()).toBe(true);
});

test('рекламные ссылки: источник, конверсия, свой розыгрыш', async () => {
  const other = await h.giveaway({ title: 'Другой' }), g = await h.giveaway({ title: 'Нужный' });
  await createAd(h.db, OWNER, g, ' Блогер  Азиз '); await createAd(h.db, OWNER, g, 'Пустая');
  const code = (await h.db.one(`select code from ad_links where title = 'Блогер Азиз'`))!.code;
  await h.join(1, g, 'a_' + code); await h.start(2, 'a_' + code); await h.start(1, 'a_' + code);
  await h.join(3, g, await h.code(g, 1));
  await h.start(4, 'a_AAAAAAAAAA'); // неизвестная ссылка ничего не ломает
  expect(await h.p(other, 1)).toBeUndefined();
  expect((await sourceReport(h.db, g)).map(({ ad, ...r }) => r)).toEqual([
    { label: 'Блогер Азиз', came: 2, subscribed: 1, active: 1, friends: 1 },
    { label: 'Пустая', came: 0, subscribed: 0, active: 0, friends: 0 },
    { label: 'По ссылкам друзей', came: 1, subscribed: 1, active: 1, friends: 0 },
  ]);
  const draft = await h.giveaway({ title: 'СЕКРЕТ' }, false);
  await createAd(h.db, OWNER, draft, 'Рано');
  await h.start(5, 'a_' + (await h.db.one(`select code from ad_links where title = 'Рано'`))!.code);
  expect(JSON.stringify(h.tg.to(5))).not.toContain('СЕКРЕТ');
});
