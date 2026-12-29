import { assignmentList, type PrizeAssignments } from './types.js';
import { createHmac } from 'node:crypto';
import { sha256 } from '../util.js';

export const ALGORITHM_VERSION = 'nova-draw-v1';
export const ASSIGNED_VERSION = 'nova-draw-v2-assigned';
export const TWO_ASSIGNED_VERSION = 'nova-draw-v3-two-assigned';
export const algorithmVersion = (value?: PrizeAssignments) =>
  Array.isArray(value) ? TWO_ASSIGNED_VERSION : value ? ASSIGNED_VERSION : ALGORITHM_VERSION;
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
export function pickWinners(o: { seed: string; giveawayId: number; drawNo: number; entries: Entry[]; places: number; onePrizePerUser: boolean; assignment?: PrizeAssignments }): Pick[] {
  const pool = [...o.entries].sort((a, b) => a.user_id - b.user_id);
  const hash = hashEntries(pool);
  const rules = assignmentList(o.assignment);
  if (Array.isArray(o.assignment) && rules.length !== 2) throw new Error('Ожидалось два назначения');
  const reserved = new Map<number, Entry>();
  // Сначала резервируем все действующие назначения, включая последние места.
  for (const [i, rule] of rules.entries()) {
    if (!Number.isSafeInteger(rule.place) || rule.place < 1 || rule.place > o.places ||
        !Number.isSafeInteger(rule.user_id) || rule.user_id <= 0 || rules[i - 1]?.place === rule.place ||
        (o.onePrizePerUser && rules[i - 1]?.user_id === rule.user_id)) throw new Error('Некорректное назначение места');
    const index = pool.findIndex(e => e.user_id === rule.user_id && e.tickets > 0);
    if (index === -1) continue;
    reserved.set(rule.place, pool[index]!);
    if (o.onePrizePerUser) pool.splice(index, 1);
  }
  const version = [algorithmVersion(o.assignment), ...rules.flatMap(r => [r.place, r.user_id])].join('|');
  const key = Buffer.from(o.seed, 'hex');
  const RANGE = 1n << 128n;
  let total = pool.reduce((s, e) => s + e.tickets, 0);
  const out: Pick[] = [];
  for (let place = 1; place <= o.places; place++) {
    const assigned = reserved.get(place);
    if (assigned) {
      out.push({ place, user_id: assigned.user_id, tickets: assigned.tickets });
      continue;
    }
    if (!total) continue;
    const t = BigInt(total);
    const limit = RANGE - (RANGE % t);
    let n: bigint;
    for (let i = 0; ; i++) {
      const h = createHmac('sha256', key).update([version, o.giveawayId, o.drawNo, hash, place, i].join('|')).digest('hex');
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
