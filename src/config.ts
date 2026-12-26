import { z } from 'zod';

const bool = z.enum(['true', 'false']).transform((v) => v === 'true');
const schema = z.object({
  BOT_TOKEN: z.string().regex(/^\d+:[\w-]{30,}$/, 'неверный формат токена бота'),
  DATABASE_URL: z.string().refine((s) => /^postgres(ql)?:\/\//.test(s) && URL.canParse(s),
    'строка должна начинаться с postgresql:// (проверьте, что название DATABASE_URL= не вписано дважды, а особые символы в пароле закодированы: $ это %24)')
    .refine((s) => !/\[?YOUR-PASSWORD\]?/.test(s), 'вместо [YOUR-PASSWORD] нужен пароль базы'),
  /** off: локальная БД; require: шифрование; verify: шифрование и проверка сертификата (нужен DATABASE_CA) */
  DATABASE_SSL: z.enum(['off', 'require', 'verify']).default('require'),
  DATABASE_CA: z.string().optional(),
  DATABASE_POOL: z.coerce.number().int().min(2).max(100).default(20),
  /** Собственный сервер Bot API, если используется */
  TELEGRAM_API_ROOT: z.string().url().default('https://api.telegram.org'),
  OWNER_IDS: z.string().transform((s, ctx) => {
    const ids = s.split(',').map((x) => Number(x.trim()));
    if (!ids.length || ids.some((x) => !Number.isSafeInteger(x) || x <= 0)) {
      ctx.addIssue({ code: 'custom', message: 'нужны числовые Telegram ID через запятую' });
      return z.NEVER;
    }
    return ids;
  }),
  /** Внешний адрес панели, например https://giveaway.example.com */
  PUBLIC_URL: z.string().url().transform((s) => s.replace(/\/$/, '')).default('http://localhost:3000'),
  BOT_MODE: z.enum(['polling', 'webhook']).default('polling'),
  WEBHOOK_SECRET: z.string().regex(/^[\w-]{16,256}$/).optional(),
  TIMEZONE: z.string().default('Asia/Tashkent').refine((tz) => {
    try { new Intl.DateTimeFormat('ru', { timeZone: tz }); return true; } catch { return false; }
  }, 'неизвестный часовой пояс'),
  PORT: z.coerce.number().int().default(3000),
  HOST: z.string().default('0.0.0.0'),
  TRUST_PROXY: bool.default(false),
  LOG_LEVEL: z.string().default('info'),
}).superRefine((c, ctx) => {
  if (c.BOT_MODE === 'webhook') {
    if (!c.WEBHOOK_SECRET) ctx.addIssue({ code: 'custom', path: ['WEBHOOK_SECRET'], message: 'обязателен в режиме webhook' });
    if (!c.PUBLIC_URL.startsWith('https://')) ctx.addIssue({ code: 'custom', path: ['PUBLIC_URL'], message: 'для webhook нужен https' });
  }
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // пустая строка в .env = «не задано»
  const r = schema.safeParse(Object.fromEntries(Object.entries(env).filter(([, v]) => v !== '')));
  if (!r.success) {
    // значения не печатаем: среди них секреты
    throw new Error('Ошибка конфигурации:\n' + r.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n'));
  }
  return r.data;
}
