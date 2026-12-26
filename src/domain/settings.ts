import type { Db, Q } from '../db.js';

export const SETTINGS = {
  reminder_hours: { def: 24, label: 'За сколько часов до конца напоминать участникам (0 = не напоминать)' },
  recheck_minutes: { def: 360, label: 'Как часто перепроверять подписку участника, минут' },
  burst_count: { def: 20, label: 'Антифрод: приглашений от одного человека за 10 минут, начиная с которых это подозрительно' },
  mass_count: { def: 300, label: 'Антифрод: регистраций за 10 минут по всему боту, начиная с которых уведомлять администратора' },
  churn_percent: { def: 40, label: 'Антифрод: доля отписавшихся среди приглашённых, %' },
  no_username_percent: { def: 85, label: 'Антифрод: доля приглашённых без username, % (слабый признак)' },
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
