import { afterAll, beforeEach, expect, test } from 'vitest';
import { hashEntries, pickWinners } from '../src/domain/algorithm.js';
import { drawProtocol, startDraw } from '../src/domain/draw.js';
import { giveawayAction, publishResults } from '../src/domain/giveaways.js';
import { getRank, leaderboard } from '../src/domain/participants.js';
import { scanFraud } from '../src/domain/antifraud.js';
import { getSettings } from '../src/domain/settings.js';
import { CHANNEL, OWNER, setup, type H } from './helpers.js';

let h: H;
beforeEach(async () => { await h?.db.close(); h = await setup(); });
afterAll(() => h.db.close());

test('без подписки участие не подтверждается и билетов нет', async () => {
  const g = await h.giveaway();
  await h.start(1);
  expect(h.tg.last(1).text).toContain('Подпишитесь');
  await h.press(1, 'c:' + g);
  expect(h.tg.last(1).text).toContain('не найдена');
  expect(await h.p(g, 1)).toMatchObject({ status: 'pending', tickets: 0 });
  await h.press(1, 'l:' + g); // ссылку до подписки не показываем
  expect(h.tg.last(1).text).not.toContain('t.me/NovaGiveawayBot');
});

test('приглашение: билет даётся один раз, повторный старт ничего не меняет', async () => {
  const g = await h.giveaway();
  await h.join(1, g);
  const code = await h.code(g, 1);
  await h.start(2, code);
  expect((await h.p(g, 1)).tickets).toBe(1); // только открыл ссылку
  h.tg.members.add(2);
  await h.press(2, 'c:' + g);
  expect(await h.p(g, 1)).toMatchObject({ tickets: 2, confirmed_referrals: 1 });
  for (let i = 0; i < 3; i++) { await h.start(2, code); await h.press(2, 'c:' + g); }
  expect((await h.p(g, 1)).tickets).toBe(2);
  expect((await h.p(g, 2)).tickets).toBe(1);
  await h.worker.drain();
  expect(h.tg.to(1).filter((m) => m.text.includes('Приглашение подтверждено'))).toHaveLength(1);
  expect(h.tg.last(1).text).toContain('Всего билетов: 2');
});

test('одновременные запросы не дают двойного начисления', async () => {
  const g = await h.giveaway();
  await h.join(1, g);
  const code = await h.code(g, 1);
  const ids = Array.from({ length: 40 }, (_, i) => i + 2);
  await Promise.all(ids.flatMap((id) => [h.start(id, code), h.start(id, code), h.start(id, code)]));
  expect(await h.p(g, 1)).toMatchObject({ tickets: 1, confirmed_referrals: 0 });
  await Promise.all(ids.flatMap((id) => [h.membership(id, true), h.start(id, code), h.press(id, 'c:' + g)]));
  expect(await h.p(g, 1)).toMatchObject({ tickets: 41, confirmed_referrals: 40 });
  expect((await h.db.one('select count(*) n from tickets where kind=$1', ['base']))!.n).toBe(41);
  expect(await h.consistent()).toBe(true);
});

test('встречные подписки и отписки в цепочке приглашений не ломают счётчики и не блокируют друг друга', async () => {
  const g = await h.giveaway();
  await h.join(1, g);
  for (let i = 2; i <= 20; i++) await h.join(i, g, await h.code(g, i - 1));
  const jobs: Promise<unknown>[] = [];
  for (let r = 0; r < 15; r++) for (let i = 1; i <= 20; i++) jobs.push(h.db.query('select set_subscription($1,$2,$3)', [g, i, Math.random() > 0.5]));
  await Promise.all(jobs);
  expect(await h.consistent()).toBe(true);
  for (let i = 1; i <= 20; i++) await h.db.query('select set_subscription($1,$2,true)', [g, i]);
  expect((await h.db.one('select sum(tickets) s from participants'))!.s).toBe(39);
});

test('пригласившего нельзя сменить, себя пригласить нельзя, попытки в журнале', async () => {
  const g = await h.giveaway();
  await h.join(1, g); await h.join(5, g);
  await h.join(2, g, await h.code(g, 1));
  await h.start(2, await h.code(g, 5));
  await h.start(1, await h.code(g, 1));
  expect((await h.db.one('select inviter_id from referrals where invitee_id=2'))!.inviter_id).toBe(1);
  expect((await h.p(g, 5)).tickets).toBe(1);
  const ev = await h.db.rows('select kind from suspicious_events order by kind');
  expect(ev.map((e) => e.kind)).toEqual(['referrer_change', 'self_referral']);
  expect((await h.db.rows('select 1 from users where needs_review')).length).toBe(0); // слабый признак сам по себе не помечает
  await expect(h.db.query('insert into referrals (giveaway_id, inviter_id, invitee_id) values ($1,1,1)', [g])).rejects.toThrow();
});

test('отписка снимает билет у пригласившего, возврат восстанавливает', async () => {
  const g = await h.giveaway();
  await h.join(1, g);
  await h.join(2, g, await h.code(g, 1));
  await h.membership(2, false);
  expect((await h.p(g, 2)).status).toBe('inactive');
  expect(await h.p(g, 1)).toMatchObject({ tickets: 1, confirmed_referrals: 0 });
  await h.membership(2, true);
  expect((await h.p(g, 2)).status).toBe('active');
  expect(await h.p(g, 1)).toMatchObject({ tickets: 2, confirmed_referrals: 1 });
  expect((await h.db.rows(`select 1 from tickets where kind='referral'`)).length).toBe(1);
});

test('подписка из канала подтверждает участие без нажатия кнопки', async () => {
  const g = await h.giveaway();
  await h.start(1);
  await h.membership(1, true);
  expect((await h.p(g, 1)).status).toBe('active');
  await h.worker.drain();
  expect(h.tg.last(1).text).toContain('вы участвуете');
});

test('сбой канала не наказывает участников и сообщает администратору', async () => {
  const g = await h.giveaway();
  await h.join(1, g);
  h.tg.fail = (m) => (m === 'getChatMember' ? { code: 400, description: 'Bad Request: member list is inaccessible' } : undefined);
  await h.db.query(`update participants set checked_at = now() - interval '2 days'`);
  await h.worker.recheck();
  await h.start(2);
  expect((await h.p(g, 1)).status).toBe('active');
  expect(h.tg.last(2).text).toContain('не получается проверить');
  await h.worker.drain();
  expect(h.tg.last(OWNER).text).toContain('Проблема с каналом');
});

test('перепроверка находит отписавшихся, даже если событие пропущено', async () => {
  const g = await h.giveaway();
  await h.join(1, g);
  h.tg.members.delete(1);
  await h.db.query(`update participants set checked_at = now() - interval '2 days'`);
  await h.worker.recheck();
  expect((await h.p(g, 1)).status).toBe('inactive');
});

test('второй розыгрыш: свои ссылки; старые участники не засчитываются как новые', async () => {
  const a = await h.giveaway();
  await h.join(1, a); await h.join(2, a);
  await giveawayAction(h.db, OWNER, a, 'finish');
  const b = await h.giveaway({ title: 'Второй' });
  await h.start(1); await h.start(2, await h.code(b, 1)); await h.join(3, b, await h.code(b, 1));
  expect(await h.code(a, 1)).not.toBe(await h.code(b, 1));
  expect(await h.p(b, 1)).toMatchObject({ tickets: 2, confirmed_referrals: 1 });
  expect((await h.db.one('select status, reason from referrals where giveaway_id=$1 and invitee_id=2', [b]))).toMatchObject({ status: 'rejected', reason: 'existing_user' });
  expect((await h.p(a, 1)).tickets).toBe(1);
});

test('пауза и завершение останавливают регистрацию и начисления', async () => {
  const g = await h.giveaway();
  await h.join(1, g);
  const code = await h.code(g, 1);
  await h.start(2, code); // не подписан
  await giveawayAction(h.db, OWNER, g, 'pause');
  await h.start(3, code); h.tg.members.add(2); await h.press(2, 'c:' + g);
  expect((await h.p(g, 1)).tickets).toBe(1);
  expect(await h.db.one('select 1 from participants where user_id=3')).toBeUndefined();
  await giveawayAction(h.db, OWNER, g, 'resume');
  await h.press(2, 'c:' + g);
  expect((await h.p(g, 1)).tickets).toBe(2);
  // перешедший во время паузы не теряет пригласившего
  await h.join(3, g, code);
  expect((await h.p(g, 1)).tickets).toBe(3);
  await h.start(4, code);
  await giveawayAction(h.db, OWNER, g, 'finish');
  await h.membership(4, true);
  expect((await h.p(g, 1)).tickets).toBe(3);
});

test('модерация: дисквалификация, срок ограничения, восстановление, журнал', async () => {
  const g = await h.giveaway();
  await h.join(1, g); await h.join(2, g, await h.code(g, 1));
  await h.db.query(`select moderate_participant($1,2,'disqualified','накрутка',null,$2)`, [g, OWNER]);
  expect((await h.p(g, 1)).tickets).toBe(1);
  await h.press(2, 'm:' + g);
  expect(h.tg.last(2).text).toContain('накрутка');
  await h.db.query(`select moderate_participant($1,2,'restricted','проверка',now() - interval '1 second',$2)`, [g, OWNER]);
  await h.worker.schedule();
  expect((await h.p(g, 2)).status).toBe('active');
  expect((await h.p(g, 1)).tickets).toBe(2);
  expect((await h.db.rows(`select action from audit_log where target='user:2' order by id`)).map((r) => r.action)).toEqual(['participant.disqualify', 'participant.restrict', 'participant.restore']);
  await expect(h.db.query('delete from audit_log')).rejects.toThrow('append-only');
});

test('порядок по приглашениям в панели; в боте рейтинга нет', async () => {
  const g = await h.giveaway();
  for (const i of [1, 2, 3]) await h.join(i, g);
  let id = 100;
  for (const [u, n] of [[2, 3], [3, 1]] as const) for (let i = 0; i < n; i++) await h.join(id++, g, await h.code(g, u));
  expect(await getRank(h.db, g, 2)).toBe(1);
  expect(await getRank(h.db, g, 3)).toBe(2);
  const all = [...(await leaderboard(h.db, g, 0, 4)).rows, ...(await leaderboard(h.db, g, 1, 4)).rows];
  expect(all).toHaveLength(7);
  for (const r of all) expect(await getRank(h.db, g, r.user_id)).toBe(r.rank);
  await h.press(1, `r:${g}:0`); // кнопка из старого сообщения открывает меню
  expect(h.tg.last(1).text).toContain('У вас 1 билет');
  expect(JSON.stringify(h.tg.sent)).not.toMatch(/рейтинг/i);
  await h.press(2, 's:' + g);
  expect(h.tg.last(2).text).toMatch(/Подтверждённые приглашения: 3[\s\S]*Твои билеты: 4/);
});

test('выбор победителей: перепроверка, исключение, протокол, публикация, повтор', async () => {
  const g = await h.giveaway();
  for (let i = 1; i <= 10; i++) await h.join(i, g);
  await h.join(11, g, await h.code(g, 1)); await h.join(12, g, await h.code(g, 1));
  h.tg.members.delete(11); h.tg.members.delete(5); // ушли незаметно для бота
  await h.db.query(`select moderate_participant($1,6,'disqualified','x',null,$2)`, [g, OWNER]);
  await expect(startDraw(h.db, g, OWNER, '')).rejects.toThrow('Сначала завершите');
  await giveawayAction(h.db, OWNER, g, 'finish');
  await startDraw(h.db, g, OWNER, '');
  await expect(startDraw(h.db, g, OWNER, '')).rejects.toThrow('уже идёт');
  await h.worker.drain();
  const d = (await h.db.one('select * from draws'))!;
  expect(d.status).toBe('completed');
  const pr = (await drawProtocol(h.db, d.id))!;
  const ids = pr.entries.map((e) => e.user_id);
  for (const out of [5, 6, 11]) expect(ids).not.toContain(out);
  expect(pr.entries.find((e) => e.user_id === 1)!.tickets).toBe(2); // 12-й остался, 11-й снят
  expect(pr.winners).toHaveLength(2);
  expect(new Set(pr.winners.map((w) => w.user_id)).size).toBe(2);
  expect(hashEntries(pr.entries as any)).toBe(pr.entries_hash);
  expect(pickWinners({ seed: pr.seed, giveawayId: g, drawNo: 1, entries: pr.entries as any, places: 2, onePrizePerUser: true })).toEqual(pr.winners);

  const pub = await Promise.allSettled([publishResults(h.db, h.bot.api, OWNER, g), publishResults(h.db, h.bot.api, OWNER, g)]);
  expect(pub.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(h.tg.to(CHANNEL)).toHaveLength(1);
  await h.worker.drain();
  for (const w of pr.winners) expect(h.tg.last(w.user_id).text).toContain('вы выиграли');

  await expect(startDraw(h.db, g, OWNER, '')).rejects.toThrow('укажите причину');
  await startDraw(h.db, g, OWNER, 'победитель отказался');
  await h.worker.drain();
  expect((await h.db.rows('select status from draws order by draw_no')).map((x) => x.status)).toEqual(['superseded', 'completed']);
  expect((await h.db.rows(`select 1 from audit_log where action='draw.repeat'`))).toHaveLength(1);
  await expect(h.db.query('update winners set user_id = 1')).rejects.toThrow('append-only');
});

test('если канал недоступен, победители не выбираются', async () => {
  const g = await h.giveaway();
  await h.join(1, g);
  await giveawayAction(h.db, OWNER, g, 'finish');
  h.tg.fail = (m) => (m === 'getChatMember' ? { code: 403, description: 'Forbidden: bot is not a member of the channel chat' } : undefined);
  await startDraw(h.db, g, OWNER, '');
  await h.worker.drain();
  expect((await h.db.one('select status from draws'))!.status).toBe('failed');
  expect((await h.p(g, 1)).status).toBe('active');
  h.tg.fail = undefined;
  await startDraw(h.db, g, OWNER, '');
  await h.worker.drain();
  expect(await h.db.rows('select 1 from winners')).toHaveLength(1);
});

test('антифрод: всплеск помечает для проверки, но не блокирует', async () => {
  const g = await h.giveaway();
  await h.join(1, g);
  const code = await h.code(g, 1);
  for (let i = 100; i < 125; i++) await h.join(i, g, code);
  await scanFraud(h.db, await getSettings(h.db));
  await scanFraud(h.db, await getSettings(h.db));
  expect(await h.db.rows(`select 1 from suspicious_events where kind='invite_burst'`)).toHaveLength(1);
  expect((await h.db.one('select needs_review r from users where id=1'))!.r).toBe(true);
  expect(await h.p(g, 1)).toMatchObject({ status: 'active', tickets: 26 });
  await h.worker.drain();
  expect(h.tg.last(OWNER).text).toContain('отмечен для проверки');
});

test('расписание: автозапуск, напоминание один раз, автозавершение', async () => {
  const g = await h.giveaway({ starts_at: '2099-01-01T00:00', ends_at: '2099-02-01T00:00' });
  expect((await h.db.one('select status from giveaways'))!.status).toBe('scheduled');
  await h.db.query(`update giveaways set starts_at = now() - interval '3 days', ends_at = now() + interval '5 hours'`);
  await h.worker.schedule();
  await h.join(1, g);
  await h.db.query('update giveaways set reminder_sent_at = null');
  await h.worker.schedule(); await h.worker.schedule(); await h.worker.drain();
  expect(h.tg.to(1).filter((m) => m.text.includes('заканчивается'))).toHaveLength(1);
  await h.db.query(`update giveaways set ends_at = now() - interval '1 second'`);
  await h.worker.schedule(); await h.worker.drain();
  expect((await h.db.one('select status from giveaways'))!.status).toBe('finished');
  expect(h.tg.to(OWNER).some((m) => m.text.includes('завершён'))).toBe(true); // следом может прийти ночная копия
});

test('очередь: 429 ждёт и не тратит попытку, 403 помечает заблокировавшего', async () => {
  const g = await h.giveaway();
  await h.join(1, g); await h.join(2, g, await h.code(g, 1));
  h.tg.fail = (m) => (m === 'sendMessage' ? { code: 429, description: 'Too Many Requests', retry_after: 1 } : undefined);
  await h.worker.drain();
  expect((await h.db.one('select status, attempts from jobs'))).toMatchObject({ status: 'queued', attempts: 0 });
  h.tg.fail = () => ({ code: 403, description: 'Forbidden: bot was blocked by the user' });
  await new Promise((r) => setTimeout(r, 1200));
  await h.worker.drain();
  expect((await h.db.one('select bot_blocked b from users where id=1'))!.b).toBe(true);
});

test('пачка подтверждений приходит одним-двумя сообщениями, а не потоком', async () => {
  const g = await h.giveaway();
  await h.join(1, g);
  const code = await h.code(g, 1);
  for (let i = 100; i < 130; i++) await h.join(i, g, code);
  await h.worker.drain();
  await h.db.query(`update jobs set run_at = now()`);
  await new Promise((r) => setTimeout(r, 3100));
  // как в жизни: отложенные задачи просыпаются вразброс
  await h.db.query(`update jobs set run_at = now() + interval '1 hour' where status = 'queued' and id <> (select min(id) from jobs where status = 'queued')`);
  await h.worker.drain();
  const got = h.tg.to(1).filter((m) => m.text.startsWith('🎉'));
  expect(got).toHaveLength(2);
  // ничего не потеряно и не посчитано дважды, как бы пачка ни разделилась
  expect(got.reduce((n, m) => n + Number(m.text.match(/Начислено: \+(\d+)/)![1]), 0)).toBe(30);
  expect(await h.db.rows(`select 1 from jobs where status = 'queued'`)).toHaveLength(0);
});

test('публичные роли Supabase не видят данные', async () => {
  await h.giveaway();
  await h.db.query('grant usage on schema public to anon; grant select on all tables in schema public to anon');
  const n = await h.db.tx(async (q) => { await q.query('set local role anon'); return (await q.query('select count(*) n from giveaways')).rows[0].n; });
  expect(n).toBe(0);
  await expect(h.db.tx(async (q) => { await q.query('set local role anon'); await q.query('select set_subscription(1,1,true)'); })).rejects.toThrow('permission denied');
});
