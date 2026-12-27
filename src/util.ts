import { createHash, randomBytes, randomInt } from 'node:crypto';

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const randomToken = () => randomBytes(32).toString('base64url');

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
export const newRefCode = () => Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

export const esc = (s: unknown) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Равномерно распределяет вызовы: не больше perSecond в секунду на процесс. */
export class Pacer {
  private next = 0;
  constructor(private perSecond: number) {}
  async wait() {
    const now = Date.now();
    const at = Math.max(now, this.next);
    this.next = at + 1000 / this.perSecond;
    if (at > now) await sleep(at - now);
  }
  /** Telegram попросил подождать (429). */
  pause(seconds: number) { this.next = Math.max(this.next, Date.now() + seconds * 1000); }
}

/** Ограничение частоты действий одного пользователя. */
export class RateLimiter {
  private hits = new Map<number, { n: number; reset: number }>();
  constructor(private max: number, private windowMs: number) {}
  allow(id: number): boolean {
    const now = Date.now();
    if (this.hits.size > 50_000) for (const [k, v] of this.hits) if (v.reset < now) this.hits.delete(k);
    const h = this.hits.get(id);
    if (!h || h.reset < now) { this.hits.set(id, { n: 1, reset: now + this.windowMs }); return true; }
    return ++h.n <= this.max;
  }
}

export async function mapLimit<T>(items: T[], limit: number, fn: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) await fn(items[i++]!);
  }));
}

export const displayName = (u: { username?: string | null; first_name?: string | null; last_name?: string | null; id?: number }) =>
  u.username ? '@' + u.username : [u.first_name, u.last_name].filter(Boolean).join(' ') || 'Участник ' + (u.id ?? '');

export function plural(n: number, one: string, few: string, many: string) {
  const a = Math.abs(n) % 100, b = a % 10;
  return a > 10 && a < 20 ? many : b === 1 ? one : b >= 2 && b <= 4 ? few : many;
}

export const fmtDate = (d: Date | string, tz: string) =>
  new Intl.DateTimeFormat('ru-RU', { timeZone: tz, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
    .format(new Date(d));

/** Текущее время в часовом поясе: YYYY-MM-DD HH:MM */
export const localTime = (tz: string, d = new Date()) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz, dateStyle: 'short', timeStyle: 'short' }).format(d);

/** CSV для Excel: точка с запятой и BOM. Апостроф не даёт имени вида «=…» выполниться как формула. */
export const toCsv = (rows: unknown[][]) => '\ufeff' + rows.map((r) => r.map((v) => {
  const s = String(v ?? '');
  return '"' + (typeof v === 'string' && /^[=+\-@\t\r]/.test(s) ? "'" + s : s).replace(/"/g, '""') + '"';
}).join(';')).join('\r\n') + '\r\n';
