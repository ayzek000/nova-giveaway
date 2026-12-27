import type { Db, Q } from '../db.js';
import { UserError } from './types.js';

export const SETTINGS = {
  reminder_hours: { def: 24, min: 0, label: 'Напоминание об окончании, часов', help: 'За сколько часов до конца розыгрыша бот один раз напомнит участникам, сколько у них билетов и что можно позвать ещё друзей. 0 отключает напоминание.' },
  nudge_hours: { def: 3, min: 0, label: 'Напоминание тем, кто не подписался, часов', help: 'Человек открыл бота, но не подписался на канал: через столько часов бот один раз напомнит ему. Ночью не пишет, только с 10:00 до 22:00. 0 отключает напоминание.' },
  claim_reminder_hours: { def: 6, min: 0, label: 'Напоминание победителю, часов', help: 'Если победитель не нажал «Я на связи», бот один раз напомнит ему за столько часов до конца срока ответа. Если весь срок короткий, напомнит в его середине. 0 отключает напоминание.' },
  recheck_minutes: { def: 360, min: 1, label: 'Перепроверка подписки, минут', help: 'Обычно бот узнаёт об отписке сразу. Это запасная проверка на случай, если Telegram не прислал событие. 360 минут = 6 часов. Меньше значение — больше запросов к Telegram; ставить меньше 60 не стоит.' },
  burst_count: { def: 20, min: 1, label: 'Антифрод: всплеск приглашений, человек', help: 'Сколько друзей должно прийти от одного участника за 10 минут, чтобы его отметили для проверки. Если участвуют блогеры, увеличьте до 50–100, иначе будет много ложных отметок.' },
  mass_count: { def: 300, min: 1, label: 'Антифрод: массовые регистрации, человек', help: 'Если за 10 минут во всём боте появится столько новых участников, администраторам придёт сообщение. Никто не отмечается, это только сигнал. Перед большой рекламой увеличьте.' },
  churn_percent: { def: 40, min: 1, label: 'Антифрод: отписавшиеся приглашённые, %', help: 'Участника отметят, если столько процентов его засчитанных друзей ушли из канала. Считается, когда приглашённых не меньше 15, а засчитанных было не меньше 10.' },
  no_username_percent: { def: 85, min: 1, label: 'Антифрод: приглашённые без username, %', help: 'Слабый признак: сам по себе он только записывается в события. Считается от 15 приглашённых.' },
} as const;
export type SettingKey = keyof typeof SETTINGS;
export type Settings = Record<SettingKey, number>;

export async function getSettings(db: Db): Promise<Settings> {
  const rows = await db.rows('select key, value from settings');
  const saved = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return Object.fromEntries(Object.entries(SETTINGS).map(([k, s]) => [k, typeof saved[k] === 'number' ? saved[k] : s.def])) as Settings;
}

export async function saveSettings(q: Q, s: Settings) {
  for (const [k, v] of Object.entries(s)) {
    await q.query(`insert into settings (key, value) values ($1, $2::jsonb)
      on conflict (key) do update set value = excluded.value, updated_at = now()`, [k, JSON.stringify(v)]);
  }
}

/** Ник настоящего администратора для сообщений об итогах, без @. null: не указан. */
export const getContact = async (db: Q): Promise<string | null> =>
  (await db.query(`select value from settings where key = 'contact'`)).rows[0]?.value || null;

/** Принимает @ник, ник или ссылку t.me. Пустая строка убирает предупреждение. */
export function parseContact(raw: string): string {
  const s = raw.trim().replace(/^(?:https?:\/\/)?t\.me\//i, '').replace(/^@/, '').replace(/\/$/, '');
  if (s && !/^[A-Za-z]\w{3,31}$/.test(s)) throw new UserError('Ник администратора: укажите username вида @novadonat_admin (латинские буквы, цифры и _)');
  return s;
}
export const saveContact = (q: Q, contact: string) => q.query(`insert into settings (key, value) values ('contact', $1::jsonb)
  on conflict (key) do update set value = excluded.value, updated_at = now()`, [JSON.stringify(contact)]);
