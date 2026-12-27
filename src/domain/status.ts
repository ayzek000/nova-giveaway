import { GrammyError, type Api } from 'grammy';
import type { Config } from '../config.js';
import type { Db } from '../db.js';
import { getContact } from './settings.js';

export interface Check { state: 'ok' | 'warn' | 'bad'; title: string; text: string }

/** Живая проверка: спрашивает Telegram сейчас, а не показывает сохранённое. */
export async function checkAll(cfg: Config, db: Db, api: Api, botId: number): Promise<Check[]> {
  const ask = async (title: string, fn: () => Promise<Check | Check[]>): Promise<Check[]> => {
    try { return [await fn()].flat(); }
    catch (e) { return [{ state: 'bad', title, text: e instanceof GrammyError ? `Telegram ответил: ${e.description}` : 'Telegram не ответил. Обновите страницу через минуту.' }]; }
  };
  const channels = await db.rows(`select distinct on (c.chat_id) c.chat_id, c.title from giveaway_channels c join giveaways g on g.id = c.giveaway_id
    where g.deleted_at is null and (g.status in ('draft','scheduled','active') or (g.status = 'finished' and g.results_published_at is null)) order by c.chat_id`);
  const [contact, jobs, backup, tg] = await Promise.all([
    getContact(db),
    db.one(`select count(*) filter (where status = 'queued') queued, count(*) filter (where status = 'queued' and run_at < now() - interval '15 minutes') stuck,
      count(*) filter (where status = 'failed' and finished_at > now() - interval '24 hours' and coalesce(last_error,'') !~* 'blocked|deactivated|chat not found') failed from jobs`),
    db.one(`select max(finished_at) at, max(finished_at) > now() - interval '26 hours' fresh from jobs where kind = 'backup' and status = 'done'`),
    Promise.all([
      ask('Связь с Telegram', async () => {
        if (cfg.BOT_MODE !== 'webhook') { await api.getMe(); return { state: 'ok', title: 'Связь с Telegram', text: 'Бот отвечает.' }; }
        const w = await api.getWebhookInfo();
        if (!w.url) return { state: 'bad', title: 'Связь с Telegram', text: 'Webhook не установлен, бот не получает сообщения. Перезапустите сервис на Railway и проверьте, что бот не запущен где-то ещё.' };
        const recent = w.last_error_date && Date.now() / 1000 - w.last_error_date < 3600;
        return recent || w.pending_update_count > 100
          ? { state: 'warn', title: 'Связь с Telegram', text: `Ждут обработки: ${w.pending_update_count}.${recent ? ` За последний час была ошибка: ${w.last_error_message}` : ''}` }
          : { state: 'ok', title: 'Связь с Telegram', text: 'Бот получает сообщения.' };
      }),
      ...channels.map((c) => ask(`Канал «${c.title}»`, async () => {
        const m: any = await api.getChatMember(c.chat_id, botId), title = `Канал «${c.title}»`;
        if (m.status !== 'administrator') return { state: 'bad', title, text: 'Бот не администратор канала: проверка подписки не работает. Добавьте его администратором.' };
        if (m.can_post_messages === false) return { state: 'bad', title, text: 'Нет права «Публикация сообщений»: анонс и итоги не выйдут. Включите его в настройках канала.' };
        return { state: 'ok', title, text: 'Бот администратор, может проверять подписку и публиковать.' };
      })),
    ])]);
  return [...tg.flat(),
    ...(channels.length ? [] : [{ state: 'warn', title: 'Канал', text: 'Нет незаконченных розыгрышей с каналом, проверять нечего.' } as Check]),
    jobs!.stuck > 0 ? { state: 'bad', title: 'Отправка сообщений', text: `Застряли в очереди дольше 15 минут: ${jobs!.stuck}. Во время большой рассылки это нормально, иначе перезапустите сервис.` }
      : jobs!.failed > 0 ? { state: 'warn', title: 'Отправка сообщений', text: `Не отправлено из-за ошибок за сутки: ${jobs!.failed}. Те, кто заблокировал бота, сюда не входят.` }
      : { state: 'ok', title: 'Отправка сообщений', text: `Работает. Сейчас в очереди: ${jobs!.queued}.` },
    backup!.fresh ? { state: 'ok', title: 'Резервная копия', text: 'Последняя отправлена владельцу меньше суток назад.' }
      : { state: 'warn', title: 'Резервная копия', text: `${backup!.at ? 'Последняя старше суток' : 'Ещё ни одной'}. Запросите её в «Настройках».` },
    contact ? { state: 'ok', title: 'Ник администратора', text: `Победители увидят @${contact}. Проверьте, что это ваш аккаунт.` }
      : { state: 'warn', title: 'Ник администратора', text: 'Не указан: в итогах не будет предупреждения о мошенниках, у победителя не будет кнопки связи. Укажите в «Настройках».' }];
}
