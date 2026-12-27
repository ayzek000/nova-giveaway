// Нагрузочный тест: 10 000 регистраций по ссылкам, 1 000 одновременно, затем выбор победителей.
// Telegram поддельный (задержка 80 мс), база настоящая. База с именем *test* будет очищена.
import { setup, OWNER } from '../tests/helpers.js';
import { giveawayAction } from '../src/domain/giveaways.js';
import { startDraw } from '../src/domain/draw.js';
import { mapLimit, sleep } from '../src/util.js';

const USERS = 10_000, CONCURRENT = 1_000;
const h = await setup();
h.bot.api.config.use(async (prev, m, p, s) => { await sleep(80); return prev(m, p, s); });
const g = await h.giveaway({ referral_new_subs_only: false });
const inviters = Array.from({ length: 200 }, (_, i) => i + 1);
for (const i of inviters) await h.join(i, g);
const codes = (await h.db.rows('select code from referral_links')).map((r) => r.code as string);

const times: number[] = [];
let errors = 0;
const t0 = Date.now();
await mapLimit(Array.from({ length: USERS }, (_, i) => 1000 + i), CONCURRENT, async (id) => {
  h.tg.members.add(id);
  const t = Date.now();
  try { await h.start(id, codes[id % codes.length]!); } catch (e: any) { if (!errors++) console.error(e?.error ?? e); }
  times.push(Date.now() - t);
});
const sec = (Date.now() - t0) / 1000;
times.sort((a, b) => a - b);
const q = (p: number) => times[Math.floor(times.length * p)];
console.log(`${USERS} регистраций, одновременно ${CONCURRENT}: ${sec.toFixed(1)} с, ${Math.round(USERS / sec)} в секунду`);
console.log(`время ответа: медиана ${q(0.5)} мс, 95% ${q(0.95)} мс, максимум ${times.at(-1)} мс; ошибок ${errors}`);
const s = (await h.db.one(`select sum(tickets) t, sum(confirmed_referrals) r, count(*) n from participants`))!;
console.log(`участников ${s.n}, приглашений ${s.r} (ожидалось ${USERS}), билетов ${s.t} (ожидалось ${USERS * 2 + inviters.length}), счётчики сходятся: ${await h.consistent()}`);
let t = Date.now(); await h.worker.drain(); console.log(`очередь уведомлений: ${Math.round((Date.now() - t) / 1000)} с без лимита Telegram`);
await giveawayAction(h.db, OWNER, g, 'finish');
t = Date.now(); await startDraw(h.db, g, OWNER, ''); await h.worker.drain();
const d = (await h.db.one('select * from draws'))!;
console.log(`выбор победителей: ${d.status}, ${d.entries_count} участников, ${d.total_tickets} билетов, ${((Date.now() - t) / 1000).toFixed(1)} с без лимита Telegram`);
await h.db.close();
process.exit(errors || Number(s.r) !== USERS ? 1 : 0);
