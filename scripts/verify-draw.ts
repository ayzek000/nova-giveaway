// Независимая проверка протокола: npm run verify-draw -- draw-1.json
import { readFileSync } from 'node:fs';
import { hashEntries, pickWinners } from '../src/domain/algorithm.js';

const file = process.argv[2];
if (!file) { console.error('Укажите файл протокола'); process.exit(2); }
const p = JSON.parse(readFileSync(file, 'utf8'));
const hashOk = hashEntries(p.entries) === p.entries_hash;
const picks = pickWinners({ seed: p.seed, giveawayId: p.giveaway_id, drawNo: p.draw_no, entries: p.entries, places: p.places, onePrizePerUser: p.one_prize_per_user });
const same = JSON.stringify(picks) === JSON.stringify(p.winners.map((w: any) => ({ place: w.place, user_id: w.user_id, tickets: w.tickets })));
console.log(`Контрольная сумма списка: ${hashOk ? 'совпадает' : 'НЕ СОВПАДАЕТ'}`);
console.log(`Победители: ${same ? 'совпадают' : 'НЕ СОВПАДАЮТ'}`);
process.exit(hashOk && same ? 0 : 1);
