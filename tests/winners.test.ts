import { gunzipSync } from 'node:zlib';
import { afterAll, beforeEach, expect, test } from 'vitest';
import { announceText } from '../src/bot/texts.js';
import { Db } from '../src/db.js';
import { hashEntries, pickWinners } from '../src/domain/algorithm.js';
import { createBackup, NOT_COPIED, restoreBackup } from '../src/domain/backup.js';
import { assignPrize, currentWinners, drawProtocol, startDraw } from '../src/domain/draw.js';
import { getGiveaway, getPrizes, giveawayAction, publishAnnounce, publishResults, setAutoResults } from '../src/domain/giveaways.js';
import { replaceWinner, setDelivered } from '../src/domain/prizes.js';
import { saveContact } from '../src/domain/settings.js';
import { getChannels } from '../src/domain/subscriptions.js';
import { migrate } from '../src/migrate.js';
import { CHANNEL, cfg, OWNER, setup, type H } from './helpers.js';

let h: H;
beforeEach(async () => { await h?.db.close(); h = await setup(); });
afterAll(() => h.db.close());

async function finished(n: number, o = {}, publish = true) {
  const g = await h.giveaway(o);
  for (let i = 1; i <= n; i++) await h.join(i, g);
  await giveawayAction(h.db, OWNER, g, 'finish');
  await startDraw(h.db, g, OWNER, '');
  await h.worker.drain();
  if (publish) { await publishResults(h.db, h.bot.api, OWNER, g); await h.worker.drain(); }
  return g;
}
const replace = (g: number, place: number, old: number, announce = true) => replaceWinner(h.db, h.bot.api, OWNER, g, place, old, { reason: 'не ответил', announce });

test('анонс: пост с кнопкой, двойное нажатие, кнопка ведёт в нужный розыгрыш', async () => {
  const a = await h.giveaway({ title: 'Первый <1>' }), b = await h.giveaway({ title: 'Второй' });
  const say = (seen: number) => publishAnnounce(h.db, h.bot.api, 'NovaGiveawayBot', cfg.TIMEZONE, OWNER, a, seen);
  const r = await Promise.allSettled([say(0), say(0)]);
  expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(h.tg.to(CHANNEL)).toHaveLength(1);
  const post = h.tg.last(CHANNEL);
  expect(post.text).toContain('Первый &lt;1&gt;');
  expect(post.text).toContain('Приз 2');
  expect(post.kb.inline_keyboard[0][0].url).toBe(`https://t.me/NovaGiveawayBot?start=g_${a}`);
  await say(1); // осознанное напоминание
  expect(h.tg.to(CHANNEL)).toHaveLength(2);
  h.tg.fail = (m) => (m === 'sendMessage' ? { code: 403, description: 'Forbidden: no rights' } : undefined);
  await expect(say(2)).rejects.toThrow('право бота');
  h.tg.fail = undefined;
  expect((await getGiveaway(h.db, a))!.announce_count).toBe(2);

  await h.start(1, 'g_' + a);
  expect((await h.p(a, 1)).source).toBe('src:announce');
  expect(await h.p(b, 1)).toBeUndefined();
  const draft = await h.giveaway({ title: 'СЕКРЕТ' }, false);
  await h.start(2, 'g_' + draft); await h.start(2, 'g_999999');
  expect(JSON.stringify(h.tg.to(2))).not.toContain('СЕКРЕТ');
  expect(await h.db.rows('select 1 from participants where user_id = 2')).toHaveLength(0);
});

test('анонс укладывается в лимит подписи к картинке', async () => {
  const g = await h.giveaway({ banner: 'https://x.test/a.png', description: 'Очень <длинное> описание & текст. '.repeat(70), prizes: Array.from({ length: 40 }, (_, i) => ({ title: 'Приз ' + i + 'я'.repeat(120), description: '' })) });
  const text = announceText((await getGiveaway(h.db, g))!, await getPrizes(h.db, g), await getChannels(h.db, g), cfg.TIMEZONE, 1000);
  expect(text.length).toBeLessThanOrEqual(1000);
  expect(text).toContain('Как участвовать');
  await publishAnnounce(h.db, h.bot.api, 'NovaGiveawayBot', cfg.TIMEZONE, OWNER, g, 0);
  expect(h.tg.last(CHANNEL).method).toBe('sendPhoto');
});

test('победитель отвечает кнопкой, администратор узнаёт один раз', async () => {
  const g = await finished(5);
  const [w] = await currentWinners(h.db, g);
  const m = h.tg.last(w.user_id);
  expect(m.text).toContain('Нажмите кнопку ниже до');
  expect(m.kb.inline_keyboard[0][0].callback_data).toBe('w:' + g);
  await h.press(w.user_id, 'w:' + g); await h.press(w.user_id, 'w:' + g);
  await h.worker.drain();
  expect(h.tg.last(w.user_id).text).toContain('ответ получен');
  expect(h.tg.to(OWNER).filter((x) => x.text.includes('на связи'))).toHaveLength(1);
  const loser = [1, 2, 3, 4, 5].find((i) => ![...m.text].length || i !== w.user_id && h.tg.to(i).every((x) => !x.text.includes('вы выиграли')))!;
  await h.press(loser, 'w:' + g);
  expect(h.tg.last(loser).text).toContain('не закреплён');
});

test('срок вышел: администратору одно сообщение, победитель не меняется сам', async () => {
  const g = await finished(5);
  const before = (await currentWinners(h.db, g)).map((w) => w.user_id);
  await h.press(before[0], 'w:' + g);
  await h.db.query(`update prize_claims set deadline_at = now() - interval '1 minute'`);
  await h.worker.schedule(); await h.worker.schedule(); await h.worker.drain();
  const alerts = h.tg.to(OWNER).filter((x) => x.text.includes('срок ответа вышел'));
  expect(alerts).toHaveLength(1);
  expect(alerts[0]!.text).toContain('Мест: 1 (2)');
  expect((await currentWinners(h.db, g)).map((w) => w.user_id)).toEqual(before);
});

test('замена одного победителя: остальные на месте, отписавшийся не подходит, протокол сходится', async () => {
  const g = await finished(6);
  const [a, b] = await currentWinners(h.db, g);
  const others = [1, 2, 3, 4, 5, 6].filter((i) => i !== a.user_id && i !== b.user_id);
  await h.db.query(`select moderate_participant($1,$2,'disqualified','x',null,$3)`, [g, others[0], OWNER]);
  h.tg.members.delete(others[1]!); h.tg.members.delete(others[2]!); // ушли из канала после выбора
  const uid = await replace(g, 1, a.user_id);
  expect(uid).toBe(others[3]);
  await h.worker.drain();
  const now = await currentWinners(h.db, g);
  expect(now.map((w) => w.user_id)).toEqual([uid, b.user_id]);
  expect(now[0].deadline_at.getTime()).toBeGreaterThan(Date.now() + 47 * 36e5);
  expect(h.tg.to(uid).at(-1)!.text).toContain('вы выиграли');
  expect(h.tg.last(a.user_id).text).toContain('передан другому');
  expect(h.tg.last(CHANNEL).text).toContain('новый победитель');
  await h.press(a.user_id, 'w:' + g);
  expect(h.tg.last(a.user_id).text).toContain('не закреплён');

  const p = (await drawProtocol(h.db, now[0].draw_id))!;
  expect(p.winners.map((w) => w.user_id)).toEqual([a.user_id, b.user_id]); // исходный результат не переписан
  const r = p.replacements[0]!, pool = p.entries.filter((e) => !r.excluded.includes(e.user_id)) as any;
  expect(hashEntries(pool)).toBe(r.entries_hash);
  expect(pickWinners({ seed: r.seed, giveawayId: g, drawNo: p.draw_no, entries: pool, places: 1, onePrizePerUser: true })[0]!.user_id).toBe(uid);
  await expect(h.db.query('update winner_replacements set new_user_id = 1')).rejects.toThrow('append-only');

  await expect(replace(g, 1, a.user_id)).rejects.toThrow('изменились'); // устаревшая страница
  await expect(replace(g, 1, uid)).rejects.toThrow('Заменить некем');
  expect((await currentWinners(h.db, g))[0].user_id).toBe(uid);
});

test('две замены одновременно не дают двух победителей одному месту', async () => {
  const g = await finished(20);
  const [a, b] = await currentWinners(h.db, g);
  const r = await Promise.allSettled([replace(g, 1, a.user_id), replace(g, 1, a.user_id), replace(g, 2, b.user_id)]);
  const ok = r.filter((x) => x.status === 'fulfilled').length;
  expect(ok).toBeGreaterThanOrEqual(1);
  expect(await h.db.rows('select 1 from winner_replacements')).toHaveLength(ok);
  expect(await h.db.rows('select 1 from winner_replacements where place = 1')).not.toHaveLength(2);
  expect(new Set((await currentWinners(h.db, g)).map((w) => w.user_id)).size).toBe(2);
});

test('ручное завершение не запускает автоитоги, уведомления только победителям, включая старую очередь', async () => {
  const id = await h.giveaway();
  for (const uid of [1, 2, 3, 4]) await h.join(uid, id);
  await setAutoResults(h.db, id, OWNER, true);
  await giveawayAction(h.db, OWNER, id, 'finish');
  await h.worker.schedule();
  expect(await h.db.rows('select * from draws')).toHaveLength(0);
  await startDraw(h.db, id, OWNER, '');
  await h.worker.drain();
  expect(h.tg.to(CHANNEL)).toHaveLength(0);
  const winners = (await currentWinners(h.db, id)).map(w => w.user_id);
  const other = [1, 2, 3, 4].find(uid => !winners.includes(uid))!;
  h.tg.sent.length = 0;
  await publishResults(h.db, h.bot.api, OWNER, id);
  expect(await h.db.rows(`select 1 from jobs where payload->>'type'='results'`)).toHaveLength(0);
  await h.db.query("insert into jobs(kind,payload) values ('notify',$1)", [{ type: 'results', giveaway_id: id, user_id: other }]);
  await h.worker.drain();
  expect(h.tg.sent.map(m => m.chat).sort()).toEqual([CHANNEL, ...winners].sort());
});

test.each(['getChatMember', 'sendMessage'])('автоитоги при сбое %s останавливаются и предупреждают администратора', async method => {
  const id = await h.giveaway();
  await h.join(1, id);
  await setAutoResults(h.db, id, OWNER, true);
  h.tg.sent.length = 0;
  h.tg.fail = (m, p) => m === method && p.chat_id === CHANNEL ? { code: 403, description: 'channel unavailable' } : undefined;
  await h.db.query(`update giveaways set ends_at = now() - interval '1 second'`);
  await h.worker.schedule();
  await h.worker.drain();
  expect(h.tg.to(CHANNEL)).toHaveLength(0);
  expect(h.tg.to(1)).toHaveLength(0);
  expect(h.tg.to(OWNER).some(m => m.text.includes('⚠️'))).toBe(true);
  expect((await getGiveaway(h.db, id))!.results_published_at).toBeNull();
  expect(await h.db.rows('select * from prize_claims')).toHaveLength(0);
  expect(await h.db.one('select status, auto_publish_pending from draws')).toEqual({
    status: method === 'getChatMember' ? 'failed' : 'completed', auto_publish_pending: false });
  if (method === 'sendMessage') {
    h.tg.fail = undefined;
    await publishResults(h.db, h.bot.api, OWNER, id);
    await h.worker.drain();
    expect(h.tg.to(CHANNEL)).toHaveLength(1);
    expect(h.tg.to(1)).toHaveLength(1);
  }
});

test('без действующих билетов автопубликация останавливается, повторный выбор остаётся ручным', async () => {
  const id = await h.giveaway();
  await setAutoResults(h.db, id, OWNER, true);
  await h.db.query(`update giveaways set ends_at = now() - interval '1 second'`);
  await h.worker.schedule();
  await h.worker.drain();
  expect(h.tg.to(CHANNEL)).toHaveLength(0);
  expect(h.tg.to(OWNER).some(m => m.text.includes('Нет участников'))).toBe(true);
  await startDraw(h.db, id, OWNER, 'Повтор после проверки');
  expect((await h.db.one('select auto_publish_pending from draws where draw_no = 2'))!.auto_publish_pending).toBe(false);
});

test('замена до публикации никого не уведомляет, в итогах уже новый победитель', async () => {
  const g = await finished(8, {}, false);
  const [a] = await currentWinners(h.db, g);
  await saveContact(h.db, 'nova_admin');
  const n = h.tg.sent.length, uid = await replace(g, 1, a.user_id);
  await h.worker.drain();
  expect(h.tg.sent).toHaveLength(n);
  await publishResults(h.db, h.bot.api, OWNER, g); await h.worker.drain();
  expect(h.tg.last(CHANNEL).text).toContain('@user' + uid);
  expect(h.tg.last(uid).text).toContain('вы выиграли');
  expect(h.tg.sent.slice(n).some(m => m.chat === a.user_id)).toBe(false);
  const [, c] = await currentWinners(h.db, g);
  await replace(g, 2, c.user_id); await h.worker.drain();
  expect(h.tg.last(CHANNEL).text).toMatch(/новый победитель[\s\S]*@nova_admin/);
});

test('приз выдан: заменить и перевыбрать нельзя, пока отметка стоит', async () => {
  const g = await finished(6);
  const [a] = await currentWinners(h.db, g);
  await setDelivered(h.db, OWNER, g, 1, a.user_id, true);
  await expect(setDelivered(h.db, OWNER, g, 1, a.user_id, true)).rejects.toThrow('изменились');
  await expect(replace(g, 1, a.user_id)).rejects.toThrow('выданным');
  await expect(startDraw(h.db, g, OWNER, 'причина')).rejects.toThrow('уже выдана');
  await setDelivered(h.db, OWNER, g, 1, a.user_id, false);
  await replace(g, 1, a.user_id);
  expect((await h.db.rows(`select action from audit_log where action like 'prize.%' or action = 'winner.replace' order by id`)).map((x) => x.action)).toEqual(['prize.deliver', 'prize.undeliver', 'winner.replace']);
});

test('без срока ответа и с несколькими призами одному человеку', async () => {
  const g = await finished(1, { claim_hours: 0, one_prize_per_user: false });
  expect(h.tg.last(1).text).not.toContain('мошенников'); // ник не указан
  expect(h.tg.last(1).text).toMatch(/1 место[\s\S]*2 место/);
  expect(h.tg.last(1).text).not.toContain('кнопку ниже до');
  await h.press(1, 'w:' + g);
  expect(await h.db.rows('select 1 from prize_claims where responded_at is not null')).toHaveLength(2);
});

test('копия раз в сутки, восстановление даёт те же данные и рабочую базу', async () => {
  const g = await finished(12);
  const [a] = await currentWinners(h.db, g);
  await replace(g, 1, a.user_id);
  // пригласивший стоит в таблице позже приглашённого
  await h.db.query('update users set first_inviter_id = 12 where id = 1');
  await h.db.query(`insert into jobs (kind, payload, dedupe_key) select 'backup', jsonb_build_object('user_id', $1::bigint), 'x'`, [OWNER]);
  await h.worker.drain();
  expect(h.tg.last(OWNER)).toMatchObject({ method: 'sendDocument' });

  const { file } = await createBackup(h.db);
  const text = gunzipSync(file).toString();
  expect(text).not.toMatch(/token_hash|csrf/);
  // новая таблица не должна незаметно выпасть из копий
  const saved = Object.keys(JSON.parse(text.split('\n')[0]!).counts);
  const all = (await h.db.rows(`select tablename t from pg_tables where schemaname = 'public'`)).map((r) => r.t);
  expect([...saved, ...NOT_COPIED].sort()).toEqual(all.sort());

  await h.db.query('drop database if exists nova_test_restore'); await h.db.query('create database nova_test_restore');
  const url = new URL(cfg.DATABASE_URL); url.pathname = '/nova_test_restore';
  const db2 = new Db({ url: url.toString(), ssl: 'off', max: 3 });
  try {
    await migrate(db2);
    await expect(restoreBackup(db2, file.subarray(0, file.length - 200))).rejects.toThrow();
    await restoreBackup(db2, file);
    for (const t of saved) {
      const q = `select md5(coalesce(string_agg(x::text, '|' order by x::text), '')) m from ${t} x`;
      expect((await db2.one(q))!.m, t).toBe((await h.db.one(q))!.m);
    }
    await expect(restoreBackup(db2, file)).rejects.toThrow('не пустая');
    expect((await db2.one(`insert into giveaways (title, starts_at, ends_at) values ('после', now(), now() + interval '1 day') returning id`))!.id).toBe(g + 1);
  } finally { await db2.close(); await h.db.query('drop database nova_test_restore'); }
});

test('ночная копия ставится один раз в день, о сбое сообщается', async () => {
  await h.db.query(`insert into admins (user_id, role) values (901, 'admin')`);
  await h.worker.schedule(); await h.worker.schedule();
  expect((await h.db.rows(`select 1 from jobs where kind = 'backup'`)).length).toBeLessThanOrEqual(1); // до 4 утра ещё нет
  await h.db.query('delete from jobs');
  await h.db.query(`insert into jobs (kind, payload, attempts) values ('backup', '{"user_id": 900}', 5)`);
  h.tg.fail = (m) => (m === 'sendDocument' ? { code: 500, description: 'Internal' } : undefined);
  await h.worker.drain();
  expect(h.tg.last(OWNER).text).toContain('копия не отправлена');
});

test('назначение привязано к ID, сохраняется при повторном выборе и не видно в посте', async () => {
  const gid = await h.giveaway();
  await h.join(1, gid);
  await h.join(2, gid);
  const set = (key: string, place: number | null) => assignPrize(h.db, gid, OWNER, key, place);
  await expect(set('@unknown', 1)).rejects.toThrow('не найден');
  await expect(set('1', 99)).rejects.toThrow('место');
  await set('1', 1);
  await set('', null);
  expect((await getGiveaway(h.db, gid))!.assignment).toBeNull();
  await set('@USER2', 2);
  await h.db.query("update users set username='renamed' where id=2");
  await giveawayAction(h.db, OWNER, gid, 'finish');
  await expect(set('1', 1)).rejects.toThrow('окончания');
  for (const reason of ['', 'повторный выбор']) {
    const draw = await startDraw(h.db, gid, OWNER, reason);
    await h.worker.drain();
    expect((await drawProtocol(h.db, draw))?.assignment).toEqual({ place: 2, user_id: 2 });
    expect((await currentWinners(h.db, gid)).map(w => w.user_id)).toEqual([1, 2]);
  }
  await publishResults(h.db, h.bot.api, OWNER, gid);
  expect(h.tg.last(CHANNEL).text).not.toContain('выбор организатора');
});

test('два назначения сохраняются в протоколе, при отписке освобождается только одно', async () => {
  const gid = await h.giveaway({ prizes: [1, 2, 3].map(n => ({ title: 'Приз ' + n, description: '' })) });
  for (const id of [1, 2, 3, 4]) await h.join(id, gid);
  const set = (id: number, place: number) => assignPrize(h.db, gid, OWNER, String(id), place);
  await set(2, 2);
  await expect(set(2, 1)).rejects.toThrow('уже назначено');
  await set(1, 1);
  await expect(set(3, 3)).rejects.toThrow('два места');
  const assignment = [{ place: 1, user_id: 1 }, { place: 2, user_id: 2 }];
  await giveawayAction(h.db, OWNER, gid, 'finish');
  for (const reason of ['', 'Перепроверка']) {
    if (reason) h.tg.members.delete(2);
    const draw = await startDraw(h.db, gid, OWNER, reason);
    await h.worker.drain();
    const p = (await drawProtocol(h.db, draw))!;
    expect(p.assignment).toEqual(assignment);
    expect(p.algorithm_version).toBe('nova-draw-v3-two-assigned');
    expect(p.winners).toEqual(pickWinners({ giveawayId: gid, seed: p.seed, drawNo: p.draw_no, entries: p.entries,
      places: p.places, onePrizePerUser: p.one_prize_per_user, assignment: p.assignment }));
    expect(p.winners).toHaveLength(3);
    expect(p.winners[0]!.user_id).toBe(1);
    if (reason) expect(p.winners.map(w => w.user_id)).not.toContain(2);
    else expect(p.winners[1]!.user_id).toBe(2);
  }
});

test('если назначенный участник отписался, место разыгрывается по действующим билетам', async () => {
  const gid = await h.giveaway();
  await h.join(1, gid);
  await h.join(2, gid);
  await assignPrize(h.db, gid, OWNER, '@user1', 1);
  h.tg.members.delete(1);
  await giveawayAction(h.db, OWNER, gid, 'finish');
  await startDraw(h.db, gid, OWNER, '');
  await h.worker.drain();
  expect((await currentWinners(h.db, gid))[0]).toMatchObject({ place: 1, user_id: 2 });
});
