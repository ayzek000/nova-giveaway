import { GrammyError, InputFile, type Api } from 'grammy';
import type { Logger } from 'pino';
import type { Config } from '../config.js';
import type { Db } from '../db.js';
import { loadTexts, t } from '../bot/templates.js';
import { contactUrl, notification } from '../bot/texts.js';
import { createBackup } from '../domain/backup.js';
import { drawStep, failDraw } from '../domain/draw.js';
import { giveawayAction, getGiveaway, isAccepting, publishResults, stopAutoPublish } from '../domain/giveaways.js';
import { claimJobs, enqueue, enqueueBackup, finishJob, requeueStuck, retryJob, type Job } from '../domain/jobs.js';
import { getParticipant, nudgePending } from '../domain/participants.js';
import { expireClaims, remindClaims } from '../domain/prizes.js';
import { alertChannelProblem, ChannelConfigError, getChannels, refreshSubscription } from '../domain/subscriptions.js';
import { getContact, getSettings } from '../domain/settings.js';
import { scanFraud } from '../domain/antifraud.js';
import { UserError, type Channel, type Giveaway } from '../domain/types.js';
import { displayName, esc, localTime, mapLimit, Pacer, sleep } from '../util.js';

const MAX_ATTEMPTS = 6;
/** Копия делается раз в сутки после этого часа по местному времени. */
const BACKUP_HOUR = 4;
/** Напоминание о подписке не срочное: ночью не беспокоим. Часы по местному времени. */
const DAY = { from: 10, to: 22 };
type Button = { text: string; callback_data: string } | { text: string; url: string };
/** Лимит Telegram на файл от бота 50 МБ. */
const MAX_FILE = 49 * 1024 * 1024;
/** Уведомления о приглашениях приходят пачками; в один чат Telegram пускает ~1 сообщение в секунду. */
const MERGED = new Set(['referral_confirmed', 'referral_revoked', 'referral_rejected']);
const MERGE_GAP_MS = 3000;

/** Фоновые задачи: очередь сообщений, перепроверка подписок, расписание. Запускать в одном экземпляре. */
export class Worker {
  private stopping = false;
  private lastSent = new Map<number, number>();
  private inflight = new Set<Promise<void>>();
  private loops: Promise<void>[] = [];
  /** Лимит Telegram ~30 сообщений/с на бота; оставляем запас ответам пользователям. */
  readonly messages: Pacer;
  readonly checks: Pacer;
  constructor(private db: Db, private api: Api, private cfg: Config, private log: Logger, rate = { messages: 22, checks: 20 }) {
    this.messages = new Pacer(rate.messages);
    this.checks = new Pacer(rate.checks);
  }

  start() {
    this.loops = [this.queueLoop(), this.every(30_000, () => this.schedule()), this.every(60_000, () => this.recheck()),
      this.every(60_000, async () => scanFraud(this.db, await getSettings(this.db))), this.every(3_600_000, () => this.cleanup())];
  }
  async stop() { this.stopping = true; await Promise.all(this.loops); await Promise.all(this.inflight); }

  private async every(ms: number, fn: () => Promise<unknown>) {
    while (!this.stopping) {
      try { await fn(); } catch (e: any) { this.log.error({ err: e?.message }, 'ошибка фоновой задачи'); }
      for (let t = 0; t < ms && !this.stopping; t += 500) await sleep(500);
    }
  }

  private async queueLoop() {
    while (!this.stopping) {
      try {
        const free = 40 - this.inflight.size;
        const jobs = free > 0 ? await claimJobs(this.db, free) : [];
        for (const j of jobs) {
          const p: Promise<void> = this.run(j).catch((e) => this.log.error({ err: e?.message, job: j.id }, 'сбой очереди')).finally(() => this.inflight.delete(p));
          this.inflight.add(p);
        }
        if (!jobs.length) await (this.inflight.size ? Promise.race([sleep(500), ...this.inflight]) : sleep(500));
      } catch (e: any) { this.log.error({ err: e?.message }, 'очередь недоступна'); await sleep(3000); }
    }
  }

  /** Обрабатывает всё накопившееся и выходит (для тестов). */
  async drain() { for (;;) { const jobs = await claimJobs(this.db, 40); if (!jobs.length) return; await Promise.all(jobs.map((j) => this.run(j))); } }

  async run(job: Job) {
    try {
      if (job.kind === 'notify' && MERGED.has(job.payload.type)) {
        const id = job.payload.user_id, now = Date.now();
        if (now - (this.lastSent.get(id) ?? 0) < MERGE_GAP_MS) {
          // откладываем вразброс: первая сработавшая задача заберёт с собой остальные
          return void await retryJob(this.db, job.id, 3 + Math.random() * 3, 'объединение уведомлений', false);
        }
        if (this.lastSent.size > 20_000) this.lastSent.clear();
        this.lastSent.set(id, now);
      }
      await this.execute(job);
      await finishJob(this.db, job.id, 'done');
    } catch (e: any) {
      this.lastSent.delete(job.payload.user_id); // сообщение не ушло, пауза не нужна
      if (job.kind === 'publish_results') {
        const message = e instanceof UserError ? e.message : 'Не удалось подтвердить публикацию. Проверьте канал и журнал ошибок.';
        this.log.error({ job: job.id, err: e?.message }, 'ошибка публикации итогов');
        await stopAutoPublish(this.db, job.payload.draw_id, message);
        return void await finishJob(this.db, job.id, 'failed', message);
      }
      if (e instanceof GrammyError) {
        const retryAfter = e.parameters.retry_after;
        if (retryAfter) { this.messages.pause(retryAfter); return void await retryJob(this.db, job.id, retryAfter, e.description, false); }
        if (e.error_code === 403 && job.payload.user_id) await this.db.query('update users set bot_blocked = true where id = $1', [job.payload.user_id]);
        if (e.error_code === 403 || e.error_code === 400) return void await finishJob(this.db, job.id, 'failed', e.description);
      }
      const msg = String(e?.message ?? e).slice(0, 500);
      if (job.attempts >= MAX_ATTEMPTS) {
        await finishJob(this.db, job.id, 'failed', msg);
        this.log.error({ job: job.id, kind: job.kind, err: msg }, 'задача не выполнена');
        if (job.kind === 'draw_step') await failDraw(this.db, job.payload.draw_id, 'Telegram долго не отвечал: ' + msg);
        if (job.kind === 'backup') await enqueue(this.db, 'admin_alert', { type: 'backup_failed', message: msg }, { priority: 1 });
      } else await retryJob(this.db, job.id, Math.min(300, 2 ** job.attempts * 2), msg);
    }
  }

  private async send(userId: number, html: string, buttons: Button[] = []) {
    await this.messages.wait();
    await this.api.sendMessage(userId, html, {
      parse_mode: 'HTML', link_preview_options: { is_disabled: true },
      ...(buttons.length ? { reply_markup: { inline_keyboard: buttons.map((b) => [b]) } } : {}),
    });
  }

  private async execute(job: Job) {
    const d = job.payload;
    switch (job.kind) {
      case 'publish_results':
        // Telegram мог принять пост до обрыва процесса. Не дублируем его вслепую.
        if (job.attempts > 1) throw new UserError('Отправка была прервана. Проверьте канал перед повторной публикацией.');
        await this.messages.wait();
        return publishResults(this.db, this.api, d.actor, d.giveaway_id, d.draw_id);
      case 'draw_step':
        if (!(await drawStep(this.db, this.api, this.checks, d.draw_id))) await enqueue(this.db, 'draw_step', d, { priority: 5 });
        return;
      case 'admin_alert': return this.alert(job.id, d);
      case 'backup': return this.backup(d.user_id);
      case 'send': return this.send(d.user_id, d.html);
      case 'broadcast': {
        const b = await this.db.one('select text, status from broadcasts where id = $1', [job.broadcast_id]);
        if (b?.status === 'sending') await this.send(d.user_id, b.text);
        return;
      }
      case 'notify': {
        if (d.type === 'results') return; // старая очередь уведомлений для тех, кто не выиграл
        const g = await getGiveaway(this.db, d.giveaway_id);
        if (!g) return;
        const p = await getParticipant(this.db, g.id, d.user_id);
        const data: any = { ...d, tickets: p?.status === 'active' ? p.tickets : 0 };
        if (d.invitee_id) data.invitee = displayName({ ...(await this.db.one('select * from users where id = $1', [d.invitee_id])), id: undefined });
        if (MERGED.has(d.type)) {
          const same = await this.db.rows(`update jobs set status = 'done', finished_at = now(), last_error = 'объединено' where status = 'queued' and kind = 'notify'
            and payload->>'type' = $1 and payload->>'user_id' = $2 and payload->>'giveaway_id' = $3 returning payload`, [d.type, String(d.user_id), String(g.id)]);
          data.count = 1 + same.length;
          for (const k of ['amount', 'bonus']) data[k] = same.reduce((n, r) => n + (r.payload[k] ?? 0), d[k] ?? 0);
        }
        if (d.type === 'nudge') return this.nudge(g, d.user_id, p?.status);
        const winner = d.type === 'winner' || d.type === 'winner_reminder';
        if (winner) {
          data.prizes = await this.db.rows(`select w.place, p.title, c.deadline_at from current_winners w join prizes p on p.id = w.prize_id
            left join prize_claims c on c.draw_id = w.draw_id and c.place = w.place and c.user_id = w.user_id where w.draw_id = $1 and w.user_id = $2
              and (not $3 or (c.responded_at is null and c.delivered_at is null and c.deadline_at > now())) order by w.place`, [d.draw_id, d.user_id, d.type === 'winner_reminder']);
          if (!data.prizes.length) return; // приз успели передать другому или победитель уже ответил
          data.deadline = data.prizes.map((x: any) => x.deadline_at).filter(Boolean).sort((a: Date, b: Date) => +a - +b)[0];
        }
        if (winner) data.contact = await getContact(this.db);
        if (d.type === 'reminder' && p?.status !== 'active') return;
        return this.send(d.user_id, notification(d.type, g, data, this.cfg.TIMEZONE),
          winner ? [{ text: t('btn_here'), callback_data: 'w:' + g.id }, ...(data.contact ? [{ text: t('btn_contact'), url: contactUrl(data.contact, g) }] : [])]
            : [d.type === 'unsubscribed' ? { text: t('btn_check'), callback_data: 'c:' + g.id } : { text: t('btn_menu'), callback_data: 'm:' + g.id }]);
      }
      default: throw new Error('неизвестный тип задачи: ' + job.kind);
    }
  }

  /** Напоминание подписаться. Сначала проверяем: вдруг человек уже подписан, а событие потерялось. */
  private async nudge(g: Giveaway, userId: number, status?: string) {
    if (status !== 'pending' || !isAccepting(g)) return;
    const channels = await getChannels(this.db, g.id);
    await this.checks.wait();
    try {
      const { member, result } = await refreshSubscription(this.db, this.api, g.id, userId, channels);
      if (member) {
        if (result?.first) await enqueue(this.db, 'notify', { type: 'confirmed', user_id: userId, giveaway_id: g.id }, { dedupe: `confirmed:${g.id}:${userId}`, priority: 5 });
        return;
      }
    } catch (e) {
      if (!(e instanceof ChannelConfigError)) throw e;
      return void await alertChannelProblem(this.db, e.message);
    }
    await this.send(userId, notification('nudge', g, { channels }, this.cfg.TIMEZONE), [
      ...channels.map((c) => ({ text: channels.length > 1 ? t('btn_subscribe_many', { канал: c.title }) : t('btn_subscribe'), url: c.url })),
      { text: t('btn_check'), callback_data: 'c:' + g.id }]);
  }

  /** Резервная копия уходит владельцу файлом в личный чат. */
  private async backup(userId: number) {
    const { file, counts } = await createBackup(this.db);
    if (file.length > MAX_FILE) throw new Error('копия больше 50 МБ, Telegram её не примет. Делайте копии через scripts/backup.sh');
    const day = localTime(this.cfg.TIMEZONE).slice(0, 10);
    await this.messages.wait();
    await this.api.sendDocument(userId, new InputFile(file, `nova-${day}.jsonl.gz`), { disable_notification: true, parse_mode: 'HTML',
      caption: `💾 Резервная копия за ${day}\nПользователей: ${counts.users}, розыгрышей: ${counts.giveaways}\n\nВнутри данные участников: никому не пересылайте.` });
  }

  /** Раскладывает оповещение по администраторам: каждому своя задача со своими повторами. */
  private async alert(jobId: number, d: any) {
    const g = d.giveaway_id ? await getGiveaway(this.db, d.giveaway_id) : undefined;
    const title = g ? `«${esc(g.title)}»` : '';
    const link = (path: string) => `\n\nПанель: ${this.cfg.PUBLIC_URL}${path}`;
    const html = d.type === 'suspicious' ? `🔎 Участник <code>${d.user_id}</code> отмечен для проверки.\n${esc(d.reason)}${link('/users/' + d.user_id)}`
      : d.type === 'mass' ? `📈 Необычно много регистраций: ${esc(d.message)}${link('/suspicious')}`
      : d.type === 'channel' ? `⚠️ Проблема с каналом: ${esc(d.message)}`
      : d.type === 'finished' ? `🏁 Розыгрыш ${title} завершён, начисления остановлены. Можно выбирать победителей.${link('/giveaways/' + d.giveaway_id)}`
      : d.type === 'draw_done' ? `🏆 Победители розыгрыша ${title} выбраны. Проверьте и опубликуйте итоги.${link('/giveaways/' + d.giveaway_id)}`
      : d.type === 'draw_published' ? `✅ Итоги розыгрыша ${title} опубликованы в канале. Личные уведомления для победителей поставлены в очередь.${link('/giveaways/' + d.giveaway_id)}`
      : d.type === 'draw_publish_failed' ? `⚠️ Автопубликация итогов ${title} остановлена. ${esc(d.message)} Победители сохранены, уведомления не отправлены.${link('/giveaways/' + d.giveaway_id)}`
      : d.type === 'draw_reply' ? `✅ Победитель розыгрыша ${title} на связи: ${await this.contact(d.user_id)}. Можно передавать приз.${link('/giveaways/' + d.giveaway_id)}`
      : d.type === 'draw_expired' ? `⏳ Розыгрыш ${title}: срок ответа вышел, победитель не ответил. Мест: ${d.places.length} (${d.places.slice(0, 20).join(', ')}${d.places.length > 20 ? '…' : ''}). Можно подождать ещё или заменить победителя.${link('/giveaways/' + d.giveaway_id)}`
      : d.type === 'backup_failed' ? `⚠️ Резервная копия не отправлена: ${esc(d.message)}`
      : `⚠️ Выбор победителей ${title} не выполнен: ${esc(d.message)}`;
    const need = ['suspicious', 'mass'].includes(d.type) ? 'moderation' : d.type.startsWith('draw') ? 'draw' : d.type === 'backup_failed' ? 'owner' : 'giveaways';
    for (const a of await this.db.rows(`select user_id from admins where active and (role = 'owner' or $1 = any(permissions))`, [need]))
      await enqueue(this.db, 'send', { user_id: a.user_id, html }, { dedupe: `alert:${jobId}:${a.user_id}`, priority: 1 });
  }

  private async contact(userId: number) {
    const u = await this.db.one('select * from users where id = $1', [userId]);
    return u?.username ? '@' + esc(u.username) : `<a href="tg://user?id=${userId}">${esc(displayName(u ?? { id: userId }))}</a>`;
  }

  /** Смена статусов по расписанию и напоминания. */
  async schedule(now = localTime(this.cfg.TIMEZONE)) {
    await loadTexts(this.db);
    await requeueStuck(this.db);
    await expireClaims(this.db);
    const hour = Number(now.slice(11, 13));
    if (hour >= BACKUP_HOUR) await enqueueBackup(this.db, now.slice(0, 10));
    for (const g of await this.db.rows(`update giveaways set status = 'active', updated_at = now() where status = 'scheduled' and starts_at <= now() and deleted_at is null returning id`))
      await this.db.query(`insert into audit_log (action, target) values ('giveaway.auto_start', $1)`, ['giveaway:' + g.id]);
    for (const g of await this.db.rows(`select id from giveaways where status = 'active' and ends_at <= now() and deleted_at is null`)) {
      await giveawayAction(this.db, null, g.id, 'finish');
    }
    for (const r of await this.db.rows(`select user_id, giveaway_id from participants where moderation = 'restricted' and restricted_until <= now()`))
      await this.db.query(`select moderate_participant($1,$2,'none','Срок ограничения истёк',null,null)`, [r.giveaway_id, r.user_id]);

    const { reminder_hours, nudge_hours, claim_reminder_hours } = await getSettings(this.db);
    await remindClaims(this.db, claim_reminder_hours);
    if (nudge_hours > 0 && hour >= DAY.from && hour < DAY.to) await nudgePending(this.db, nudge_hours);
    if (reminder_hours > 0) await this.db.tx(async (q) => {
      // короткий розыгрыш не напоминает о себе сразу после старта
      const due = (await q.query(`update giveaways set reminder_sent_at = now() where status = 'active' and not is_paused and reminder_sent_at is null
        and ends_at - make_interval(hours => $1) between starts_at and now() returning id`, [reminder_hours])).rows;
      for (const g of due) await q.query(`insert into jobs (kind, payload, priority, dedupe_key)
        select 'notify', jsonb_build_object('type','reminder','user_id',p.user_id,'giveaway_id',p.giveaway_id), 50, 'reminder:'||p.giveaway_id||':'||p.user_id
          from participants p join users u on u.id = p.user_id and not u.bot_blocked where p.giveaway_id = $1 and p.status = 'active'
        on conflict (dedupe_key) do nothing`, [g.id]);
    });
    await this.db.query(`update broadcasts b set status = 'done' where status = 'sending' and not exists (select 1 from jobs where broadcast_id = b.id and status in ('queued','running'))`);
  }

  /** Страховка на случай пропущенных событий канала: по кругу перепроверяет давно не проверявшихся. */
  async recheck(limit = 500) {
    const { recheck_minutes } = await getSettings(this.db);
    const rows = await this.db.rows(`select p.giveaway_id, p.user_id from participants p join giveaways g on g.id = p.giveaway_id
      where g.status = 'active' and not g.is_paused and p.confirmed_at is not null and p.moderation <> 'disqualified'
        and (p.checked_at is null or p.checked_at < now() - make_interval(mins => $1)) order by p.checked_at nulls first limit $2`, [recheck_minutes, limit]);
    const channels = new Map<number, Channel[]>();
    for (const id of new Set(rows.map((r) => r.giveaway_id as number))) channels.set(id, await getChannels(this.db, id));
    let stop = false;
    await mapLimit(rows, 10, async (r) => {
      if (stop || this.stopping) return;
      await this.checks.wait();
      try { await refreshSubscription(this.db, this.api, r.giveaway_id, r.user_id, channels.get(r.giveaway_id)!); }
      catch (e: any) {
        stop = true; // сбой Telegram или канала: никого не трогаем, попробуем в следующий раз
        if (e instanceof ChannelConfigError) await alertChannelProblem(this.db, e.message);
        else if (e instanceof GrammyError && e.parameters.retry_after) this.checks.pause(e.parameters.retry_after);
        else this.log.warn({ err: e?.message }, 'перепроверка подписок прервана');
      }
    });
  }

  private async cleanup() {
    await this.db.query(`delete from processed_updates where created_at < now() - interval '3 days'`);
    await this.db.query(`delete from admin_login_tokens where expires_at < now() - interval '1 day'`);
    await this.db.query(`delete from admin_sessions where expires_at < now()`);
    // ключи защиты от дублей живут вместе с задачами, поэтому хранятся с запасом
    await this.db.query(`delete from jobs where status in ('done','failed','cancelled') and finished_at < now() - interval '180 days'`);
  }
}
