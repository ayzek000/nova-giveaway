import { afterAll, beforeEach, expect, test } from 'vitest';
import { rulesText } from '../src/bot/texts.js';
import { getGiveaway } from '../src/domain/giveaways.js';
import { setup, type H } from './helpers.js';

let h: H;
beforeEach(async () => { await h?.db.close(); h = await setup(); });
afterAll(() => h.db.close());
const ref = (g: number, i: number) => h.db.one('select status, reason, fresh from referrals where giveaway_id = $1 and invitee_id = $2', [g, i]);

test('друг, уже подписанный на канал, участвует сам, но билета пригласившему не даёт', async () => {
  const g = await h.giveaway();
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

test('настройку можно выключить', async () => {
  const g = await h.giveaway({ referral_new_subs_only: false });
  await h.join(1, g);
  h.tg.members.add(2);
  await h.start(2, await h.code(g, 1));
  expect((await h.p(g, 1)).tickets).toBe(2);
  expect(rulesText((await getGiveaway(h.db, g))!)).not.toContain('уже был подписан');
});

test('правила помещаются в сообщение при самых длинных настройках', async () => {
  const g = (await getGiveaway(h.db, await h.giveaway({ bonus_every: 1000, bonus_tickets: 1000, tickets_per_referral: 1000, claim_hours: 720 })))!;
  const own = 'п'.repeat(2500), full = rulesText({ ...g, rules: own, assignment: { place: 100, user_id: 1 } });
  expect(full).toContain(own);
  expect(full.length).toBeLessThanOrEqual(4096);
  expect(rulesText({ ...g, rules: 'п'.repeat(3500) }).length).toBeLessThanOrEqual(4096); // сохранены до нового ограничения
  await h.start(1); await h.press(1, 'u:' + g.id);
  expect(h.tg.last(1).text).toContain('Друг уже был подписан на канал: билета нет');
});
