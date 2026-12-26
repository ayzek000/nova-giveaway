import { createHmac } from 'node:crypto';
import { sha256 } from '../util.js';

export const ALGORITHM_VERSION = 'nova-draw-v1';
export interface Entry { user_id: number; tickets: number }
export interface Pick { place: number; user_id: number; tickets: number }

/** Каноническая запись списка: «id:билеты», по возрастанию id, по строке на участника. */
export const canonicalEntries = (entries: Entry[]) =>
  [...entries].sort((a, b) => a.user_id - b.user_id).map((e) => `${e.user_id}:${e.tickets}`).join('\n');
export const hashEntries = (entries: Entry[]) => sha256(canonicalEntries(entries));

/**
 * Взвешенный выбор: каждый билет имеет равный шанс.
 * Источник случайности: seed (32 байта из crypto.randomBytes), числа из него выводятся
 * через HMAC-SHA256, поэтому, зная seed и список, результат может повторить кто угодно.
 * Отбрасывание значений выше кратного total убирает смещение остатка от деления.
 */
export function pickWinners(o: { seed: string; giveawayId: number; drawNo: number; entries: Entry[]; places: number; onePrizePerUser: boolean }): Pick[] {
  const pool = [...o.entries].sort((a, b) => a.user_id - b.user_id);
  const hash = hashEntries(pool);
  const key = Buffer.from(o.seed, 'hex');
  const RANGE = 1n << 128n;
  let total = pool.reduce((s, e) => s + e.tickets, 0);
  const out: Pick[] = [];
  for (let place = 1; place <= o.places && total > 0; place++) {
    const t = BigInt(total);
    const limit = RANGE - (RANGE % t);
    let n: bigint;
    for (let i = 0; ; i++) {
      const h = createHmac('sha256', key).update([ALGORITHM_VERSION, o.giveawayId, o.drawNo, hash, place, i].join('|')).digest('hex');
      n = BigInt('0x' + h.slice(0, 32));
      if (n < limit) break;
    }
    let ticket = Number(n % t);
    const idx = pool.findIndex((e) => (ticket -= e.tickets) < 0);
    const w = pool[idx]!;
    out.push({ place, user_id: w.user_id, tickets: w.tickets });
    if (o.onePrizePerUser) { pool.splice(idx, 1); total -= w.tickets; }
  }
  return out;
}
