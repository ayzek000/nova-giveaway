import { afterAll, beforeEach, expect, test } from 'vitest';
import { checkText, fill, GROUPS, loadTexts, sample, saveText, t, TEXTS, textDef } from '../src/bot/templates.js';
import { giveawayText, menuText, resultsText, rulesText } from '../src/bot/texts.js';
import { createLoginToken, saveAdmin } from '../src/domain/admins.js';
import { getGiveaway, getPrizes, publishAnnounce } from '../src/domain/giveaways.js';
import { createServer } from '../src/web/server.js';
import { cfg, CHANNEL, OWNER, setup, type H } from './helpers.js';

let h: H, app: Awaited<ReturnType<typeof createServer>>;
beforeEach(async () => { await app?.close(); await h?.db.close(); h = await setup(); app = await createServer(cfg, h.db, h.bot, h.log); });
afterAll(async () => { await app.close(); await h.db.close(); });
async function signIn(id: number) {
  const r = await app.inject({ method: 'POST', url: '/login', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: 'token=' + await createLoginToken(h.db, id) });
  const cookies = { sid: r.cookies.find((c) => c.name === 'sid')!.value };
  const get = (url: string) => app.inject({ url, cookies });
  const csrf = (await get('/')).body.match(/name="_csrf" value="([^"]+)"/)![1]!;
  const post = (url: string, text = '') => app.inject({ method: 'POST', url, cookies, headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: new URLSearchParams({ _csrf: csrf, text }).toString() });
  return { get, post };
}
const ann = textDef('announce')!, btn = textDef('btn_rules')!;

test('каталог: стандартные тексты проходят свою же проверку и открываются в панели', async () => {
  expect(new Set(TEXTS.map((d) => d.key)).size).toBe(TEXTS.length);
  const s = await signIn(OWNER);
  for (const d of TEXTS) {
    expect(checkText(d, d.def), d.key).toBe(d.def);
    expect(GROUPS.map((g) => g[0])).toContain(d.group);
    expect(sample(d, d.def), d.key).not.toMatch(/[{}]/);
    expect(sample(d, d.def).length, d.key).toBeLessThan(d.key === 'announce' ? 1000 : 4000);
    expect((await s.get('/texts/' + d.key)).statusCode, d.key).toBe(200);
  }
  expect((await s.get('/texts')).body).toContain('Анонс розыгрыша');
});

test('подстановка: пустое значение убирает строку, чужие скобки не раскрываются', () => {
  expect(fill('А {друг}\n🎯 {бонус}\n\n\nБ', { друг: '{бонус}', бонус: '' })).toBe('А {бонус}\n\nБ');
  expect(fill('$& {друг}', { друг: '$1' })).toBe('$& $1');
});

test('проверка: то, что Telegram не примет, сохранить нельзя', () => {
  const base = '{призы} {канал} ';
  for (const [text, why] of [['', 'пустым'], ['{призы}', '{канал}'], [base + '{друг}', 'нет подстановки'], [base + '{', 'скобка'], [base + '<b>x', 'закройте'], [base + '<b>x\ny</b>', 'закройте'],
    [base + '<b><i>x</b></i>', 'не на своём'], [base + '<script>x</script>', 'не поддерживает'], [base + '<b onclick="x">x</b>', 'уберите'], [base + '<a href="javascript:x">x</a>', 'ссылка'],
    [base + '<a href="https://a.uz">{название}</a>', 'внутри ссылки'], [base + '5 < 6', 'знаки'], [base + '<b', 'знаки'], ['x'.repeat(900), 'длинно']] as const)
    expect(() => checkText(ann, text), text.slice(0, 60)).toThrow(why);
  expect(checkText(ann, base + 'A & B &amp; <a href="https://t.me/x?a=1&b=2">c</a>')).toBe(base + 'A &amp; B &amp; <a href="https://t.me/x?a=1&amp;b=2">c</a>');
  expect(() => checkText(btn, 'две\nстроки')).toThrow('одна строка');
  expect(checkText(btn, '<3 Правила & всё')).toBe('<3 Правила & всё');
  expect(checkText(textDef('who_counts')!, '')).toBe('');
});

test('изменённые тексты и кнопки видят участники; сброс возвращает прежние', async () => {
  const g = await h.giveaway({ title: 'Ёлка <1>' });
  await saveText(h.db, OWNER, 'subscribe', '🔥 Ждём в <b>{название}</b>!');
  await saveText(h.db, OWNER, 'welcome', '🥳 Ура! {билеты}');
  await saveText(h.db, OWNER, 'btn_rules', '⚖️ Условия');
  await saveText(h.db, OWNER, 'btn_participate', '🔥 Хочу приз');
  await saveText(h.db, OWNER, 'announce', '🔥 {название}: {призы}\n{канал}');
  await h.start(1);
  expect(h.tg.last(1).text).toBe('🔥 Ждём в <b>Ёлка &lt;1&gt;</b>!');
  expect(JSON.stringify(h.tg.last(1).kb)).toContain('⚖️ Условия');
  h.tg.members.add(1); await h.press(1, 'c:' + g);
  expect(h.tg.last(1).text).toBe('🥳 Ура! 1 билет');
  await publishAnnounce(h.db, h.bot.api, 'NovaGiveawayBot', cfg.TIMEZONE, OWNER, g, 0);
  expect(h.tg.last(CHANNEL).text).toContain('🔥 Ёлка');
  expect(h.tg.last(CHANNEL).kb.inline_keyboard[0][0].text).toBe('🔥 Хочу приз');
  await saveText(h.db, OWNER, 'btn_rules', null);
  expect(t('btn_rules')).toBe('📜 Правила');
  await loadTexts(h.db); // как после перезапуска
  expect(t('btn_participate')).toBe('🔥 Хочу приз');
  expect(await h.db.rows(`select 1 from audit_log where action like 'text.%'`)).toHaveLength(6);
});

test('выбор организатора виден всегда, даже если тексты переписали', async () => {
  const id = await h.giveaway();
  await h.join(1, id);
  const g = { ...(await getGiveaway(h.db, id))!, assignment: { place: 1, user_id: 1 } };
  for (const k of ['menu', 'giveaway']) await saveText(h.db, OWNER, k, 'Привет');
  await saveText(h.db, OWNER, 'rules', '{свои_правила}\nВсё честно');
  await saveText(h.db, OWNER, 'results', 'Итоги\n{победители}');
  await saveText(h.db, OWNER, 'line_winner', '{победитель}');
  const p = await h.p(id, 1) as any;
  for (const x of [menuText(g, p, cfg.TIMEZONE), giveawayText(g, await getPrizes(h.db, id), cfg.TIMEZONE), rulesText(g)]) expect(x).toContain('1 место — выбор организатора');
  expect(resultsText(g, [{ place: 1, user_id: 1, username: 'u1', prize: 'П', entries_count: 1, total_tickets: 1 }], null)).toBe('Итоги\n@u1 (выбор организатора)');
});

test('панель: просмотр не сохраняет, ошибка не теряет набранное, образец приходит владельцу, чужим закрыто', async () => {
  const s = await signIn(OWNER), url = '/texts/unknown';
  const seen = await s.post(url + '/preview', '🎄 <b>Новый</b> вид');
  expect(seen.body).toContain('🎄 <b>Новый</b> вид');
  expect(seen.body).toContain('Ещё не сохранено');
  expect(t('unknown')).toContain('/menu');
  const bad = await s.post(url, 'Моё <b>сообщение');
  expect(bad.statusCode).toBe(400);
  expect(bad.body).toContain('Моё &lt;b&gt;сообщение');
  await s.post(url + '/sample', '🎄 Образец');
  expect(h.tg.last(OWNER).text).toBe('🎄 Образец');
  expect((await s.post(url, '🎄 Жмите /menu')).statusCode).toBe(303);
  await h.bot.handleUpdate(h.msg(5, 'привет'));
  expect(h.tg.last(5).text).toBe('🎄 Жмите /menu');
  await s.post(url + '/reset');
  expect(t('unknown')).toBe('Откройте меню командой /menu');
  await saveAdmin(h.db, OWNER, [OWNER], { user_id: 905, name: 'Помощник', role: 'admin', permissions: ['giveaways', 'broadcast'], active: true });
  const m = await signIn(905);
  for (const u of ['/texts', url]) expect((await m.get(u)).statusCode).toBe(403);
  for (const u of [url, url + '/preview', url + '/sample', url + '/reset']) expect((await m.post(u, 'x')).statusCode).toBe(403);
});
