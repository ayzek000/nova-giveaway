import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { expect, test } from 'vitest';
import { loadConfig } from '../src/config.js';

const local = { ...parseEnv(readFileSync('.env.example', 'utf8')), BOT_TOKEN: '123456:' + 'A'.repeat(35), DATABASE_URL: 'postgresql://u:p%24@h:5432/postgres', OWNER_IDS: '1' } as NodeJS.ProcessEnv;

test('на компьютере: polling и localhost', () => {
  expect(loadConfig(local)).toMatchObject({ BOT_MODE: 'polling', PUBLIC_URL: 'http://localhost:3000', TRUST_PROXY: false });
});
test('тот же .env на Railway: адрес, webhook и секрет подставляются сами', () => {
  const c = loadConfig({ ...local, RAILWAY_PUBLIC_DOMAIN: 'x.up.railway.app' });
  expect(c).toMatchObject({ BOT_MODE: 'webhook', PUBLIC_URL: 'https://x.up.railway.app', TRUST_PROXY: true, PORT: 3000 });
  expect(c.WEBHOOK_SECRET).toMatch(/^[0-9a-f]{64}$/);
  expect(loadConfig({ ...local, RAILWAY_PUBLIC_DOMAIN: 'x.up.railway.app', PUBLIC_URL: 'https://nova.uz' }).PUBLIC_URL).toBe('https://nova.uz');
});
test('ошибка настройки не раскрывает пароль', () => {
  expect(() => loadConfig({ ...local, DATABASE_URL: 'DATABASE_URL=postgresql://u:SECRET@h/p' })).toThrow(/вписано дважды/);
  try { loadConfig({ ...local, DATABASE_URL: 'DATABASE_URL=postgresql://u:SECRET@h/p' }); } catch (e: any) { expect(e.message).not.toContain('SECRET'); }
});
