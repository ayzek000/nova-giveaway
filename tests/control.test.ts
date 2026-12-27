import { afterAll, beforeEach, expect, test } from 'vitest';
import { createLoginToken, saveAdmin } from '../src/domain/admins.js';
import { createBackup, restoreBackup } from '../src/domain/backup.js';
import { giveawayAction, publishResults } from '../src/domain/giveaways.js';
import { ban, moderateMany, unban } from '../src/domain/moderation.js';
import { Db } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { toCsv } from '../src/util.js';
import { createServer } from '../src/web/server.js';
import { cfg, OWNER, setup, type H } from './helpers.js';

let h: H, app: Awaited<ReturnType<typeof createServer>>;
beforeEach(async () => { await app?.close(); await h?.db.close(); h = await setup(); app = await createServer(cfg, h.db, h.bot, h.log); });
afterAll(async () => { await app.close(); await h.db.close(); });
async function signIn(id: number) {
  const r = await app.inject({ method: 'POST', url: '/login', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'token=' + await createLoginToken(h.db, id) });
  const cookies = { sid: r.cookies.find((c) => c.name === 'sid')!.value };
  const get = (url: string) => app.inject({ url, cookies });
  const csrf = (await get('/')).body.match(/name="_csrf" value="([^"]+)"/)![1]!;
  const post = (url: string, d: Record<string, string | string[]> = {}) => {
    const p = new URLSearchParams({ _csrf: csrf });
    for (const [k, v] of Object.entries(d)) for (const x of [v].flat()) p.append(k, x);
    return app.inject({ method: 'POST', url, cookies, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: p.toString() });
  };
  return { get, post };
}

test('чёрный список: исключает сейчас и в новых розыгрышах, снимается обратно', async () => {
  const g = await h.giveaway();
  await h.join(1, g); await h.join(2, g, await h.code(g, 1)); await h.join(3, g);
  await moderateMany(h.db, OWNER, g, [3], 'disqualified', 'другая причина');
  await ban(h.db, OWNER, 2, 'накрутка'); await ban(h.db, OWNER, 3, 'накрутка');
  expect((await h.p(g, 2)).status).toBe('disqualified');
  expect((await h.p(g, 1)).tickets).toBe(1); // билет за исключённого друга снят
  await expect(ban(h.db, OWNER, 2, 'ещё раз')).rejects.toThrow('уже в чёрном');
  await giveawayAction(h.db, OWNER, g, 'finish');
  const g2 = await h.giveaway({ title: 'Второй' });
  await h.join(2, g2);
  expect(await h.p(g2, 2)).toMatchObject({ status: 'disqualified', tickets: 0 });
  expect(h.tg.last(2).text).toContain('накрутка');
  await unban(h.db, OWNER, 2); await unban(h.db, OWNER, 3);
  expect((await h.p(g2, 2)).moderation).toBe('none');
  expect((await h.p(g, 3)).moderation).toBe('disqualified'); // отдельное решение не отменяется
  await h.press(2, 'c:' + g2);
  expect((await h.p(g2, 2)).status).toBe('active');
  expect(await h.consistent()).toBe(true);
});

test('регистрация одновременно с занесением в чёрный список не проскакивает', async () => {
  const a = await h.giveaway({ title: 'А' });
  const ids = Array.from({ length: 15 }, (_, i) => 10 + i);
  for (const i of ids) await h.db.query('insert into users (id) values ($1)', [i]);
  await Promise.all(ids.flatMap((i) => [h.join(i, a), ban(h.db, OWNER, i, 'накрутка')]));
  expect(await h.db.rows(`select 1 from participants where moderation = 'none'`)).toHaveLength(0);
});

test('копия с чёрным списком восстанавливается без изменений', async () => {
  const g = await h.giveaway();
  await h.join(1, g);
  await h.db.query(`update users set banned_at = now(), ban_reason = 'x' where id = 1`); // старое участие осталось чистым
  const { file } = await createBackup(h.db);
  await h.db.query('drop database if exists nova_test_ban'); await h.db.query('create database nova_test_ban');
  const url = new URL(cfg.DATABASE_URL); url.pathname = '/nova_test_ban';
  const db2 = new Db({ url: url.toString(), ssl: 'off', max: 2 });
  try { await migrate(db2); await restoreBackup(db2, file); expect((await db2.one('select moderation m from participants'))!.m).toBe('none'); }
  finally { await db2.close(); await h.db.query('drop database nova_test_ban'); }
});

test('панель: поиск, выгрузка, массовое действие, сообщение, копия, состояние', async () => {
  const s = await signIn(OWNER), g = await h.giveaway({ title: 'Первый', bonus_every: 5, bonus_tickets: 2 });
  for (const i of [1, 2, 3]) await h.join(i, g);
  const url = `/giveaways/${g}/participants`;
  expect((await s.get(url + '?q=user2')).body).toMatch(/Найдено: 1</);
  expect((await s.get(url + `?q=${encodeURIComponent("%' or 1=1")}&status=zzz&sort=constructor`)).body).toMatch(/Найдено: 0</);
  await h.db.query(`update users set username = null, first_name = '=HYPERLINK("x")' where id = 3`);
  const csv = await s.get(url + '.csv?sort=tickets');
  expect(csv.headers['content-type']).toContain('text/csv');
  expect(csv.body.split('\r\n')).toHaveLength(5);
  expect(csv.body).toContain(`"'=HYPERLINK(""x"")`);
  await s.post(url + '/moderate', { users: ['1', '2', '999'], moderation: 'restricted', reason: 'проверка' });
  expect((await h.db.rows(`select user_id from participants where status = 'restricted' order by 1`)).map((r) => r.user_id)).toEqual([1, 2]);
  await s.post('/users/1/message', { text: 'Привет <b>' });
  expect(h.tg.last(1).text).toContain('Привет &lt;b&gt;');
  h.tg.fail = (m, p) => (m === 'sendMessage' && p.chat_id === 1 ? { code: 403, description: 'Forbidden: bot was blocked by the user' } : undefined);
  await s.post('/users/1/message', { text: 'Второе' });
  h.tg.fail = undefined;
  expect(await h.db.rows(`select 1 from audit_log where action = 'user.message'`)).toHaveLength(1);
  await s.post('/users/1/ban', { reason: 'накрутка' });
  expect((await s.get('/users?banned=1')).body).toContain('/users/1"');
  const to = (await s.post(`/giveaways/${g}/copy`)).headers.location as string;
  expect((await s.get(to)).body).toContain('Первый (копия)');
  expect(await h.db.one('select status, bonus_every, assignment, (select count(*) from prizes where giveaway_id = g.id) p from giveaways g where id = $1', [Number(to.split('/')[2])])).toMatchObject({ status: 'draft', bonus_every: 5, assignment: null, p: 2 });
  expect((await s.get('/status')).body).toContain('Канал «Nova Donat»');
  h.tg.fail = (m) => (m === 'getChatMember' ? { code: 400, description: 'Bad Request: chat not found' } : undefined);
  expect((await s.get('/status')).body).toContain('Есть ошибки');
  expect((await s.get('/')).body).toContain('Требует внимания');
});

test('удаление и восстановление розыгрыша', async () => {
  const s = await signIn(OWNER), g = await h.giveaway({ title: 'Лишний' });
  for (const i of [1, 2, 3]) await h.join(i, g);
  const act = (action: string, confirm = 'yes') => s.post(`/giveaways/${g}/action`, { action, confirm });
  const row = () => h.db.one('select status, deleted_at is not null gone from giveaways where id = $1', [g]);
  await act('delete');
  expect(await row()).toMatchObject({ status: 'active', gone: false }); // идущий удалить нельзя
  await act('finish');
  await s.post(`/giveaways/${g}/draw`, { confirm: 'yes' }); await act('delete');
  expect((await row())!.gone).toBe(false); // идёт выбор победителей
  await h.worker.drain();
  await publishResults(h.db, h.bot.api, OWNER, g); await act('delete');
  expect((await row())!.gone).toBe(false); // итоги ещё рассылаются
  await h.worker.drain();
  await act('delete', '');
  expect((await row())!.gone).toBe(false); // без подтверждения
  expect((await s.get('/giveaways')).body).toContain('Не отмечено выданных призов: 2');
  await act('delete');
  expect((await row())!.gone).toBe(true);
  for (const u of ['/', '/giveaways', '/users/1']) expect((await s.get(u)).body, u).not.toContain('Лишний');
  expect((await s.get('/giveaways?deleted=1')).body).toContain('Лишний');
  await h.db.query(`update prize_claims set deadline_at = now() - interval '1 hour'`);
  await h.worker.schedule();
  expect(await h.db.rows('select 1 from prize_claims where expired_at is not null')).toHaveLength(0);
  await act('restore');
  expect(await row()).toMatchObject({ status: 'finished', gone: false });
  await h.worker.schedule();
  expect(await h.db.rows('select 1 from prize_claims where expired_at is not null')).toHaveLength(2);
  // запланированный возвращается черновиком и не запускается сам
  await h.db.query(`update giveaways set status = 'scheduled' where id = $1`, [g]);
  await act('delete'); await act('restore'); await h.worker.schedule();
  expect((await row())!.status).toBe('draft');
  await saveAdmin(h.db, OWNER, [OWNER], { user_id: 902, name: 'Помощник', role: 'admin', permissions: ['giveaways'], active: true });
  const m = await signIn(902);
  for (const action of ['delete', 'restore']) expect((await m.post(`/giveaways/${g}/action`, { action, confirm: 'yes' })).statusCode).toBe(403);
  expect((await m.get('/giveaways?deleted=1')).body).not.toContain('Удалённые');
});

test('новые действия закрыты без прав', async () => {
  const g = await h.giveaway();
  await h.join(1, g);
  await saveAdmin(h.db, OWNER, [OWNER], { user_id: 901, name: 'Гость', role: 'admin', permissions: [], active: true });
  const s = await signIn(901);
  for (const u of [`/giveaways/${g}/copy`, `/giveaways/${g}/participants/moderate`, '/users/1/ban', '/users/1/unban', '/users/1/message']) expect((await s.post(u, { users: '1', reason: 'ааа', text: 'x', moderation: 'restricted' })).statusCode, u).toBe(403);
  expect((await s.get(`/giveaways/${g}/participants.csv`)).statusCode).toBe(403);
  expect((await s.get(`/giveaways/${g}/participants`)).body).not.toContain('Действие с отмеченными');
});

test('CSV экранирует кавычки и формулы', () => {
  expect(toCsv([['a"b', '@x', 5, -1]])).toBe('\ufeff"a""b";"\'@x";"5";"-1"\r\n');
});
