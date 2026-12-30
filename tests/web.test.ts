import type { FastifyInstance } from 'fastify';
import { afterAll, beforeEach, expect, test } from 'vitest';
import { createServer } from '../src/web/server.js';
import { saveAdmin } from '../src/domain/admins.js';
import { cfg, OWNER, setup, type H } from './helpers.js';

let h: H, app: FastifyInstance;
const close = async () => { await app?.close(); await h?.db.close(); };
beforeEach(async () => { await close(); h = await setup(); app = (await createServer(cfg, h.db, h.bot, h.log)) as any; });
afterAll(close);

type Form = Record<string, string | string[]>;
const form = (o: Form) => ({ payload: new URLSearchParams(Object.entries(o).flatMap(([k, v]) => [v].flat().map((x) => [k, x]))).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
/** Вход по-настоящему: команда /admin в боте, ссылка, кнопка. */
async function signIn(id: number) {
  await h.bot.handleUpdate(h.msg(id, '/admin'));
  const url: string = h.tg.last(id).kb.inline_keyboard[0][0].url;
  const token = new URL(url).searchParams.get('token')!;
  const r = await app.inject({ method: 'POST', url: '/login', ...form({ token }) });
  const cookies = { sid: r.cookies.find((c) => c.name === 'sid')!.value };
  const csrf = (await app.inject({ url: '/', cookies })).body.match(/name="_csrf" value="([^"]+)"/)![1]!;
  return { token, cookies, csrf, post: (url: string, o: Form = {}) => app.inject({ method: 'POST', url, cookies, ...form({ _csrf: csrf, ...o }) }) };
}

test('вход: без сессии нельзя, ссылка одноразовая, посторонний ссылку не получает', async () => {
  for (const url of ['/', '/users', '/giveaways/1', '/audit', '/draws/1']) expect((await app.inject({ url })).headers.location).toBe('/login');
  const s = await signIn(OWNER);
  expect((await app.inject({ url: '/', cookies: s.cookies })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: '/login', ...form({ token: s.token }) })).statusCode).toBe(401);
  await h.bot.handleUpdate(h.msg(77, '/admin'));
  expect(h.tg.to(77).some((m) => JSON.stringify(m).includes('login'))).toBe(false);
});

test.each([1, 2])('подарок за активность виден только в панели после проверки, первое место у %i', async (first) => {
  const id = await h.giveaway({ prizes: Array.from({ length: 5 }, (_, i) => ({ title: 'Приз ' + (i + 1), description: '' })) });
  const url = '/giveaways/' + id, heading = 'Подарок за активность';
  const owner = await signIn(OWNER);
  const page = async (session = owner) => (await app.inject({ url, cookies: session.cookies })).body;
  await h.join(1, id);
  await h.join(2, id, await h.code(id, 1));
  await h.join(3, id, await h.code(id, 1));
  await h.join(4, id, await h.code(id, 2));
  await h.join(5, id);
  await owner.post(url + '/assignment', { target: String(first), place: '1' });
  expect(await page()).not.toContain(heading);
  await owner.post(url + '/action', { action: 'finish', confirm: 'yes' });
  await owner.post(url + '/draw', { confirm: 'yes' });
  expect(await page()).not.toContain(heading);
  await h.worker.drain();
  const candidate = first === 1 ? 2 : 1;
  const card = (await page()).split(heading)[1]?.split('</section>')[0];
  expect(card).toContain(`href="/users/${candidate}">@user${candidate}</a>`);
  expect(card).toContain(first === 1 ? '1 подтверждённое приглашение' : '2 подтверждённых приглашения');
  expect(card).toContain('Участник уже в числе победителей');
  await saveAdmin(h.db, OWNER, [OWNER], { user_id: 901, name: 'Мод', role: 'admin', permissions: ['moderation'], active: true });
  expect(await page(await signIn(901))).not.toContain(heading);
  const winners = () => h.db.rows('select place, user_id from current_winners order by place');
  const before = await winners();
  expect(before).toHaveLength(5);
  expect(before[0]!.user_id).toBe(first);
  await owner.post(url + '/publish');
  await h.worker.drain();
  expect(await winners()).toEqual(before);
  expect(await page()).toContain(heading);
  expect(h.tg.sent.some(m => m.text.includes(heading))).toBe(false);
});

test('в панели можно независимо добавить, изменить и снять второе назначение', async () => {
  const gid = await h.giveaway();
  for (const uid of [1, 2, 3]) await h.join(uid, gid);
  const s = await signIn(OWNER);
  const url = '/giveaways/' + gid;
  const page = async () => (await app.inject({ url, cookies: s.cookies })).body;
  const first = { place: 1, user_id: 1 };
  const saved = async () => (await h.db.one('select assignment from giveaways where id=$1', [gid]))!.assignment;
  await s.post(url + '/assignment', { place: '1', target: '@user1' });
  expect(await page()).toContain('Закрепить ещё одно место');
  await s.post(url + '/assignment', { place: '2', target: '2' });
  expect(await saved()).toEqual([first, { place: 2, user_id: 2 }]);
  expect(await page()).toContain('Снять назначение с места №2');
  await s.post(url + '/assignment', { place: '2', expected: '2', target: '@user3' });
  await s.post(url + '/assignment', { place: '2', expected: '2', clear: 'yes' }); // устаревшая форма
  expect(await saved()).toEqual([first, { place: 2, user_id: 3 }]);
  await s.post(url + '/assignment', { place: '2', expected: '3', clear: 'yes' });
  expect(await saved()).toEqual(first);
  await s.post(url + '/assignment', { place: '1', expected: '1', clear: 'yes' });
  expect(await saved()).toBeNull();
});

test('автопубликация включается для одного розыгрыша, в срок получают только канал, победители и админ', async () => {
  const id = await h.giveaway({ title: '🎄 NOVA NEW YEAR GIVEAWAY 🎅' });
  const owner = await signIn(OWNER), url = '/giveaways/' + id;
  const page = async () => (await app.inject({ url, cookies: owner.cookies })).body;
  expect(await page()).toContain('Включить автопубликацию');
  for (const uid of [1, 2, 3, 4, 5]) await h.join(uid, id);
  await owner.post(url + '/auto-results', { enabled: '1' });
  expect(await page()).toContain('Выключить автопубликацию');
  await owner.post(url + '/auto-results', { enabled: '0' });
  expect(await page()).toContain('Включить автопубликацию');
  await owner.post(url + '/auto-results', { enabled: '1' });
  await h.worker.schedule('2026-12-30 02:00');
  expect(await h.db.rows('select * from draws')).toHaveLength(0);
  h.tg.members.delete(5);
  h.tg.sent.length = 0;
  await h.db.query(`update giveaways set ends_at = now() - interval '1 second'`);
  await Promise.all([h.worker.schedule(), h.worker.schedule()]);
  expect(await page()).toContain('После проверки бот сам опубликует итоги');
  await h.worker.drain();
  await h.worker.schedule();
  await h.worker.drain();
  expect(await h.db.rows('select id from draws')).toHaveLength(1);
  const ids = (await h.db.rows('select user_id from current_winners')).map(w => w.user_id);
  expect(ids).toHaveLength(2);
  expect(ids).not.toContain(5);
  expect(h.tg.to(-1001234567890)).toHaveLength(1);
  expect(h.tg.last(-1001234567890).text).toContain('НОВОГОДНИЙ РОЗЫГРЫШ');
  expect(h.tg.sent.filter(m => m.chat > 0 && m.chat !== OWNER).map(m => m.chat).sort()).toEqual(ids.sort());
  for (const uid of ids) {
    expect(h.tg.last(uid).text).toContain('вы выиграли');
    expect(h.tg.last(uid).kb.inline_keyboard[0][0].callback_data).toBe('w:' + id);
  }
  expect(h.tg.sent.filter(m => m.chat !== OWNER).some(m => /организатор/i.test(m.text))).toBe(false);
  expect(h.tg.to(OWNER).some(m => m.text.includes('опубликованы в канале'))).toBe(true);
  expect(await page()).toContain('Итоги опубликованы');
});

test('CSRF и права администратора', async () => {
  const g = await h.giveaway();
  await h.join(1, g);
  await saveAdmin(h.db, OWNER, [OWNER], { user_id: 901, name: 'Мод', role: 'admin', permissions: ['moderation'], active: true });
  const m = await signIn(901), o = await signIn(OWNER);
  expect((await app.inject({ method: 'POST', url: `/giveaways/${g}/action`, cookies: o.cookies, ...form({ action: 'pause' }) })).statusCode).toBe(403);
  expect((await m.post(`/giveaways/${g}/action`, { action: 'pause' })).statusCode).toBe(403);
  for (const u of ['/admins', '/audit', '/settings', '/broadcasts', '/giveaways/new']) expect((await app.inject({ url: u, cookies: m.cookies })).statusCode, u).toBe(403);
  expect((await m.post('/admins', { user_id: '901', name: 'x', role: 'owner', active: 'on' })).statusCode).toBe(403);
  for (const u of [`/giveaways/${g}/auto-results`, `/giveaways/${g}/assignment`, `/giveaways/${g}/announce`, `/giveaways/${g}/ads`, `/giveaways/${g}/ads/delete`, `/giveaways/${g}/winner/replace`, `/giveaways/${g}/winner/delivered`, '/settings/backup']) expect((await m.post(u, { seen: '0' })).statusCode, u).toBe(403);
  await m.post('/users/1/moderate', { giveaway_id: String(g), moderation: 'disqualified', reason: 'накрутка' });
  expect((await h.p(g, 1)).status).toBe('disqualified');
  await saveAdmin(h.db, OWNER, [OWNER], { user_id: 901, name: 'Мод', role: 'admin', permissions: [], active: false });
  expect((await app.inject({ url: '/', cookies: m.cookies })).headers.location).toBe('/login');
});

test('полный цикл розыгрыша через панель', async () => {
  const s = await signIn(OWNER);
  const f: Form = { title: 'Новый <b>год</b>', description: 'd', rules: '', banner: '', starts_at: '2020-01-01T10:00', ends_at: '2099-01-01T10:00', channel: '@novadonat', prize_title: ['Premium', '', 'Звёзды'], prize_desc: ['год', '', ''], base_tickets: '1', tickets_per_referral: '1', one_prize_per_user: 'on', referral_new_users_only: 'on' };
  const bad = await s.post('/giveaways', { ...f, ends_at: '2019-01-01T10:00' });
  expect(bad.statusCode).toBe(400);
  expect(bad.body).toMatch(/value="Premium"[\s\S]*value="год"[\s\S]*value="Звёзды"/); // введённое не потерялось
  expect((await s.post('/giveaways', { ...f, prize_title: ['', 'B'], prize_desc: ['только пояснение', ''] })).body).toContain('укажите сам приз');
  const url = (await s.post('/giveaways', f)).headers.location as string;
  const id = Number(url.split('/')[2]);
  expect((await h.db.one(`select starts_at from giveaways where id=$1`, [id]))!.starts_at.toISOString()).toBe('2020-01-01T05:00:00.000Z'); // Ташкент, UTC+5
  const page = () => app.inject({ url, cookies: s.cookies }).then((r) => r.body);
  expect(await page()).toContain('Новый &lt;b&gt;год&lt;/b&gt;');
  expect(await page()).toContain('Так будет выглядеть пост');
  await s.post(url + '/announce', { seen: '0' }); // черновик в канал не публикуется
  expect(h.tg.to(-1001234567890)).toHaveLength(0);
  await s.post(url + '/action', { action: 'launch' });
  await s.post(url + '/announce', { sample: '1' });
  expect(h.tg.last(OWNER).text).toContain('Как участвовать');
  await s.post(url + '/announce', { seen: '0' }); await s.post(url + '/announce', { seen: '0' });
  expect(h.tg.to(-1001234567890)).toHaveLength(1);
  await s.post(url + '/ads', { title: 'Блогер <Азиз>' }); await s.post(url + '/ads', { title: 'блогер <азиз>' }); await s.post(url + '/ads', { title: 'Лишняя' });
  const ads = await h.db.rows('select * from ad_links order by id');
  expect(ads).toHaveLength(2);
  await h.join(1, id, 'a_' + ads[0]!.code); await h.join(2, id);
  for (const a of ads) await s.post(url + '/ads/delete', { ad: String(a.id) });
  expect(await h.db.rows('select title from ad_links')).toEqual([{ title: 'Блогер <Азиз>' }]); // со статистикой не удаляется
  expect(await page()).toMatch(/Блогер &lt;Азиз&gt;[\s\S]*start=a_\w{10}[\s\S]*Пришли: <\/span>1</);
  await s.post(url + '/assignment', { target: '@user1', place: '1' });
  expect(await page()).toContain('1 место закреплено');
  await s.post(url, { ...f, title: 'Другое', prize_title: 'Подмена', channel: '' }); // призы идущего розыгрыша не меняются
  expect((await h.db.rows('select title from prizes order by place')).map((p) => p.title)).toEqual(['Premium', 'Звёзды']);
  await s.post(url + '/action', { action: 'finish' }); // без подтверждения
  expect((await h.db.one('select status from giveaways'))!.status).toBe('active');
  await s.post(url + '/action', { action: 'finish', confirm: 'yes' });
  await s.post(url + '/draw', { confirm: 'yes' });
  await h.worker.drain();
  const n = h.tg.to(-1001234567890).length, users = h.tg.to(1).length + h.tg.to(2).length;
  expect(await page()).toMatch(/Предпросмотр итогов[\s\S]*Поздравляем победителей[\s\S]*Опубликовать итоги/);
  expect(await page()).not.toContain('Подарок за активность'); // нет подтверждённых приглашений
  await s.post(url + '/publish', { sample: '1' });
  await h.worker.drain();
  expect(h.tg.last(OWNER).text).toContain('Итоги розыгрыша');
  expect([h.tg.to(-1001234567890).length, h.tg.to(1).length + h.tg.to(2).length]).toEqual([n, users]); // участники ничего не узнали
  expect(await page()).toContain('Ник администратора не указан');
  const st = { reminder_hours: '24', nudge_hours: '3', claim_reminder_hours: '0', recheck_minutes: '360', burst_count: '20', mass_count: '300', churn_percent: '40', no_username_percent: '85' };
  await s.post('/settings', { ...st, contact: '@нова <b>' });
  expect((await h.db.rows(`select 1 from settings`))).toHaveLength(0);
  await s.post('/settings', { ...st, contact: 'https://t.me/nova_admin' });
  expect(await page()).toContain('Оригинальный аккаунт администратора: @nova_admin');
  await h.join(3, id); // опоздавший не участвует и сообщений об итогах не получает
  await s.post(url + '/publish');
  await h.worker.drain();
  for (const to of [-1001234567890, 1, 2]) expect(h.tg.last(to).text, String(to)).toMatch(/Не ведитесь на мошенников[\s\S]*@nova_admin/);
  await h.press(1, 'w:' + id);
  expect(h.tg.last(1).text).toMatch(/ответ получен[\s\S]*@nova_admin/);
  expect(await page()).toContain('Итоги опубликованы');
  const w1 = (await h.db.one('select user_id from current_winners where place = 1'))!.user_id;
  await s.post(url + '/winner/delivered', { place: '1', user_id: String(w1), value: '1' });
  expect(await page()).toContain('Выдано 1 из 2');
  await s.post(url + '/winner/replace', { place: '1', user_id: String(w1), reason: 'не ответил' });
  expect(await h.db.rows('select 1 from winner_replacements')).toHaveLength(0); // приз выдан
  await s.post(url + '/winner/delivered', { place: '1', user_id: String(w1), value: '0' });
  await s.post(url + '/draw', { confirm: 'yes', reason: 'причина' }); // без слова ПОВТОРИТЬ
  expect(await h.db.rows('select 1 from draws')).toHaveLength(1);
  await s.post(url + '/draw', { word: 'повторить', reason: 'причина' });
  expect(await h.db.rows('select 1 from draws')).toHaveLength(2);
  await h.worker.drain();
  for (const u of ['/', '/giveaways', '/users?q=@user1', '/users/1', '/suspicious', '/broadcasts', '/admins', '/audit', '/settings', url + '/participants', '/giveaways/new'])
    expect((await app.inject({ url: u, cookies: s.cookies })).statusCode, u).toBe(200);
  expect((await app.inject({ url: '/draws/1', cookies: s.cookies })).json().winners).toHaveLength(2);
});

test('баннер загружается файлом', async () => {
  const s = await signIn(OWNER), b = 'XX';
  const field = (n: string, v: string) => `--${b}\r\ncontent-disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`;
  const send = (bytes: Buffer) => app.inject({ method: 'POST', url: '/giveaways', cookies: s.cookies, headers: { 'content-type': 'multipart/form-data; boundary=' + b },
    payload: Buffer.concat([Buffer.from(Object.entries({ _csrf: s.csrf, title: 'Б', starts_at: '2030-01-01T10:00', ends_at: '2030-02-01T10:00' }).map(([k, v]) => field(k, v)).join('') + `--${b}\r\ncontent-disposition: form-data; name="file"; filename="a.png"\r\ncontent-type: image/png\r\n\r\n`), bytes, Buffer.from(`\r\n--${b}--\r\n`)]) });
  expect((await send(Buffer.from('<svg>'))).statusCode).toBe(400);
  expect((await send(Buffer.from('89504e470d0a1a0a', 'hex'))).statusCode).toBe(303);
  expect((await h.db.one('select banner from giveaways'))!.banner).toContain('FILE_ID');
});

test('рассылка: образец, отправка, остановка', async () => {
  const g = await h.giveaway();
  for (let i = 1; i <= 5; i++) await h.join(i, g);
  await h.worker.drain();
  const s = await signIn(OWNER);
  await s.post('/broadcasts', { text: 'Привет', giveaway_id: String(g) });
  expect(h.tg.last(OWNER).text).toBe('Привет');
  await s.post('/broadcasts/1/start'); await s.post('/broadcasts/1/start');
  await h.worker.drain();
  for (let i = 1; i <= 5; i++) expect(h.tg.to(i).filter((m) => m.text === 'Привет')).toHaveLength(1);
  await s.post('/broadcasts', { text: 'Стоп', giveaway_id: '' });
  await s.post('/broadcasts/2/start'); await s.post('/broadcasts/2/cancel');
  await h.worker.drain();
  expect(h.tg.sent.filter((m) => m.text === 'Стоп')).toHaveLength(1); // только образец
});

test('webhook: секрет обязателен, повтор обновления не обрабатывается дважды, сбой повторяется', async () => {
  await h.giveaway();
  const send = (u: any, secret = cfg.WEBHOOK_SECRET!) => app.inject({ method: 'POST', url: '/webhook', payload: u, headers: { 'x-telegram-bot-api-secret-token': secret } });
  const u = h.msg(1, '/start');
  expect((await send(u, 'wrong')).statusCode).toBe(401);
  expect(await h.db.rows('select 1 from users')).toHaveLength(0);
  await Promise.all([send(u), send(u), send(u)]);
  expect(h.tg.to(1)).toHaveLength(1);
  const v = h.msg(2, '/start');
  h.tg.fail = (m) => (m === 'sendMessage' ? { code: 400, description: 'Bad Request: x' } : undefined);
  expect((await send(v)).statusCode).toBe(500);
  h.tg.fail = undefined;
  expect((await send(v)).statusCode).toBe(200);
  expect(h.tg.to(2)).toHaveLength(1);
});
