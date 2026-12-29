// Независимая проверка протокола: npm run verify-draw -- draw-1.json
import { readFileSync } from 'node:fs';
import { algorithmVersion, hashEntries, pickWinners } from '../src/domain/algorithm.js';
import { assignmentList } from '../src/domain/types.js';

const file = process.argv[2];
if (!file) { console.error('Укажите файл протокола'); process.exit(2); }
const p = JSON.parse(readFileSync(file, 'utf8'));
if (p.algorithm_version !== algorithmVersion(p.assignment)) throw new Error('Версия протокола не соответствует назначению');
for (const a of assignmentList(p.assignment)) console.log(`Выбор организатора: место ${a.place}, ID ${a.user_id}. При отсутствии билетов действует случайный выбор.`);
const hashOk = hashEntries(p.entries) === p.entries_hash;
const picks = pickWinners({ seed: p.seed, assignment: p.assignment, giveawayId: p.giveaway_id, drawNo: p.draw_no, entries: p.entries, places: p.places, onePrizePerUser: p.one_prize_per_user });
const same = JSON.stringify(picks) === JSON.stringify(p.winners.map((w: any) => ({ place: w.place, user_id: w.user_id, tickets: w.tickets })));
const replOk = (p.replacements ?? []).every((r: any) => {
  const out = new Set(r.excluded), pool = p.entries.filter((e: any) => !out.has(e.user_id));
  return hashEntries(pool) === r.entries_hash && pickWinners({ seed: r.seed, giveawayId: p.giveaway_id, drawNo: p.draw_no, entries: pool, places: 1, onePrizePerUser: true })[0]?.user_id === r.new_user_id;
});
console.log(`Контрольная сумма списка: ${hashOk ? 'совпадает' : 'НЕ СОВПАДАЕТ'}`);
console.log(`Победители: ${same ? 'совпадают' : 'НЕ СОВПАДАЮТ'}`);
if (p.replacements?.length) console.log(`Замены (${p.replacements.length}): ${replOk ? 'совпадают' : 'НЕ СОВПАДАЮТ'}`);
process.exit(hashOk && same && replOk ? 0 : 1);
