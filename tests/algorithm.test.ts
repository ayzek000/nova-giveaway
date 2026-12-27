import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { hashEntries, pickWinners } from '../src/domain/algorithm.js';

const base = { giveawayId: 1, drawNo: 1, places: 1, onePrizePerUser: true };
const entries = [{ user_id: 1, tickets: 1 }, { user_id: 2, tickets: 10 }, { user_id: 3, tickets: 50 }];

test('шансы пропорциональны билетам (пример из ТЗ: 1 / 10 / 50)', () => {
  const N = 61_000, wins: Record<number, number> = { 1: 0, 2: 0, 3: 0 };
  for (let i = 0; i < N; i++) wins[pickWinners({ ...base, seed: randomBytes(32).toString('hex'), entries })[0]!.user_id]!++;
  // хи-квадрат, 2 степени свободы; порог 20.7 = ложное срабатывание раз в ~30 000 запусков
  const chi = entries.reduce((s, e) => { const ex = (N * e.tickets) / 61; return s + (wins[e.user_id]! - ex) ** 2 / ex; }, 0);
  expect(chi).toBeLessThan(20.7);
});
test('результат воспроизводим и не зависит от порядка списка', () => {
  const seed = 'ab'.repeat(32);
  expect(pickWinners({ ...base, seed, entries, places: 3 })).toEqual(pickWinners({ ...base, seed, entries: [...entries].reverse(), places: 3 }));
  expect(hashEntries(entries)).toBe(hashEntries([...entries].reverse()));
});
test('без повторов победителей, даже если призов больше, чем людей', () => {
  const w = pickWinners({ ...base, seed: 'cd'.repeat(32), entries, places: 10 });
  expect(w.map((x) => x.user_id).sort()).toEqual([1, 2, 3]);
});
test('с разрешёнными повторами заполняются все места', () => {
  expect(pickWinners({ ...base, seed: 'cd'.repeat(32), entries, places: 10, onePrizePerUser: false })).toHaveLength(10);
});

test('назначение на позднее место при нехватке участников и при потере билетов', () => {
  const options = { ...base, seed: 'ab'.repeat(32), entries: entries.slice(0, 1), places: 3 };
  expect(pickWinners({ ...options, assignment: { place: 3, user_id: 1 } })).toEqual([{ place: 3, user_id: 1, tickets: 1 }]);
  expect(pickWinners({ ...options, assignment: { place: 1, user_id: 2 } })).toEqual([{ place: 1, user_id: 1, tickets: 1 }]);
});
