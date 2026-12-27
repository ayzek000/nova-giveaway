import { afterAll, beforeEach, expect, test } from 'vitest';
import { rulesText } from '../src/bot/texts.js';
import { getGiveaway } from '../src/domain/giveaways.js';
import { setup, type H } from './helpers.js';

let h: H;
beforeEach(async () => { await h?.db.close(); h = await setup(); });
afterAll(() => h.db.close());
const ref = (g: number, i: number) => h.db.one('select status, reason, fresh from referrals where giveaway_id = $1 and invitee_id = $2', [g, i]);

test('друг, уже подписанный на канал, участвует сам, но билета пригласившему не даёт', async () => {
  const g = await h.giveaway({ block_subscribed: false });
  await h.join(1, g);
  const code = await h.code(g, 1);
  h.tg.members.add(2);
  await h.start(2, code); await h.start(2, code); await h.press(2, 'c:' + g);
  expect(await ref(g, 2)).toEqual({ status: 'rejected', reason: 'already_subscribed', fresh: false });
  expect(await h.p(g, 2)).toMatchObject({ status: 'active', tickets: 1 });
  expect(await h.p(g, 1)).toMatchObject({ tickets: 1, confirmed_referrals: 0 });
  await h.worker.drain();
  expect(h.tg.last(1).text).toContain('уже был подписан на канал');
  // отписаться и вернуться не поможет
  await h.membership(2, false); await h.membership(2, true);
  expect((await h.p(g, 1)).tickets).toBe(1);
  // новый подписчик засчитывается
  await h.start(3, code); await h.membership(3, true);
  expect(await ref(g, 3)).toMatchObject({ status: 'confirmed', fresh: true });
  expect((await h.p(g, 1)).tickets).toBe(2);
  expect(await h.consistent()).toBe(true);
});

test('Telegram не ответил при входе: решает первая успешная проверка или событие канала', async () => {
  const g = await h.giveaway();
  await h.join(1, g);
  const code = await h.code(g, 1);
  h.tg.fail = (m) => (m === 'getChatMember' ? { code: 400, description: 'Bad Request: chat not found' } : undefined);
  h.tg.members.add(2); h.tg.members.add(4);
  for (const i of [2, 3, 4]) await h.start(i, code);
  expect(await ref(g, 2)).toMatchObject({ status: 'pending', fresh: null });
  h.tg.fail = undefined;
  await h.press(2, 'c:' + g);
  expect((await ref(g, 2))!.status).toBe('rejected');
  await h.membership(3, true); // вступил на глазах у бота
  expect((await ref(g, 3))!.status).toBe('confirmed');
});

test('запрет: уже подписанный по ссылке друга не участвует, из поста в канале может', async () => {
  const g = await h.giveaway();
  await h.join(1, g);
  const code = await h.code(g, 1);
  for (const i of [2, 3]) { h.tg.members.add(i); await h.start(i, code); }
  expect(await ref(g, 2)).toEqual({ status: 'rejected', reason: 'already_subscribed', fresh: false });
  expect(await h.p(g, 2)).toMatchObject({ status: 'pending', barred: true, tickets: 0 });
  expect(h.tg.last(2).text).toContain('только новые подписчики');
  // обойти нельзя: ни повторной проверкой, ни меню, ни отпиской с возвратом
  await h.press(2, 'c:' + g); await h.press(2, 'm:' + g); await h.start(2); await h.start(2, code);
  await h.membership(2, false); await h.membership(2, true);
  expect(await h.p(g, 2)).toMatchObject({ status: 'pending', tickets: 0 });
  await h.worker.drain();
  expect(h.tg.to(2).some((m) => /участвуете/.test(m.text))).toBe(false);
  await h.db.query(`update participants set created_at = now() - interval '9 hours'`);
  await h.worker.schedule('2026-12-27 12:00'); await h.worker.drain();
  expect(h.tg.to(2).some((m) => m.text.includes('пока не участвуете'))).toBe(false); // не зовём туда, куда нельзя
  await h.start(3, 'g_' + g);
  expect(await h.p(g, 3)).toMatchObject({ status: 'active', tickets: 1, barred: false });
  expect((await h.p(g, 1)).tickets).toBe(1);
  await h.start(4, code); await h.membership(4, true); // новый подписчик
  expect((await h.p(g, 1)).tickets).toBe(2);
  expect(await h.consistent()).toBe(true);
});

test('прошлый участник: засчитывается или нет, решает настройка', async () => {
  const a = await h.giveaway({ title: 'А' });
  await h.join(2, a); await h.membership(2, false); await h.join(3, a); await h.membership(3, false);
  const yes = await h.giveaway({ title: 'Б', referral_new_users_only: false }), no = await h.giveaway({ title: 'В' });
  await h.join(1, yes); await h.press(1, 'j:' + no);
  await h.join(2, yes, await h.code(yes, 1)); await h.membership(3, false); await h.join(3, no, await h.code(no, 1));
  expect((await h.p(yes, 1)).tickets).toBe(2);
  expect((await h.p(no, 1)).tickets).toBe(1);
  for (const [g, i] of [[yes, 2], [no, 3]] as const) expect((await h.p(g, i)).status).toBe('active'); // сам участвует в обоих случаях
});

test('настройку можно выключить', async () => {
  const g = await h.giveaway({ referral_new_subs_only: false, block_subscribed: false });
  await h.join(1, g);
  h.tg.members.add(2);
  await h.start(2, await h.code(g, 1));
  expect((await h.p(g, 1)).tickets).toBe(2);
  expect(rulesText((await getGiveaway(h.db, g))!)).not.toContain('уже был подписан');
});

test('правила помещаются в сообщение при самых длинных настройках', async () => {
  const g = (await getGiveaway(h.db, await h.giveaway({ block_subscribed: false, bonus_every: 1000, bonus_tickets: 1000, tickets_per_referral: 1000, claim_hours: 720 })))!;
  const own = 'п'.repeat(2500), full = rulesText({ ...g, rules: own, assignment: { place: 100, user_id: 1 } });
  expect(full).toContain(own);
  expect(full.length).toBeLessThanOrEqual(4096);
  expect(rulesText({ ...g, rules: 'п'.repeat(3500) }).length).toBeLessThanOrEqual(4096); // сохранены до нового ограничения
  await h.start(1); await h.press(1, 'u:' + g.id);
  expect(h.tg.last(1).text).toContain('Друг уже был подписан на канал: билета нет');
});
