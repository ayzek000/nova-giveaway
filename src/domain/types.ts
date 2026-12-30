export type GiveawayStatus = 'draft' | 'scheduled' | 'active' | 'finished' | 'cancelled';
export interface Assignment { place: number; user_id: number }
/** Старые розыгрыши и протоколы хранят одиночное назначение объектом. */
export type PrizeAssignments = Assignment | [Assignment, Assignment] | null;
export const assignmentList = (value?: PrizeAssignments): Assignment[] =>
  Array.isArray(value) ? [...value].sort((a, b) => a.place - b.place) : value ? [value] : [];
export interface Giveaway {
  auto_results_by: number | null;
  assignment?: PrizeAssignments;
  id: number; title: string; description: string; rules: string; banner: string | null;
  starts_at: Date; ends_at: Date; status: GiveawayStatus; is_paused: boolean;
  base_tickets: number; tickets_per_referral: number; bonus_every: number; bonus_tickets: number; one_prize_per_user: boolean; referral_new_users_only: boolean; referral_new_subs_only: boolean; block_subscribed: boolean;
  reminder_sent_at: Date | null; finished_at: Date | null; results_published_at: Date | null;
  announced_at: Date | null; announce_count: number; claim_hours: number;
  created_at: Date;
}
export interface Channel { giveaway_id: number; chat_id: number; title: string; url: string; position: number }
export interface Prize { id: number; giveaway_id: number; place: number; title: string; description: string }
export type ParticipantStatus = 'pending' | 'active' | 'inactive' | 'restricted' | 'disqualified';
export interface Participant {
  giveaway_id: number; user_id: number; subscribed: boolean; confirmed_at: Date | null; status: ParticipantStatus;
  moderation: string; moderation_reason: string | null; restricted_until: Date | null; source: string;
  tickets: number; confirmed_referrals: number; last_referral_at: Date; checked_at: Date | null; created_at: Date;
  /** пришёл по ссылке друга, хотя уже был подписан на канал */
  barred: boolean;
}
export interface Admin { user_id: number; name: string; role: 'owner' | 'admin'; permissions: string[]; active: boolean }
export const PERMISSIONS = {
  moderation: 'Модерация участников',
  giveaways: 'Управление розыгрышами',
  draw: 'Выбор победителей и публикация',
  broadcast: 'Рассылки',
} as const;
export type Permission = keyof typeof PERMISSIONS;
export const can = (a: Admin, p: Permission) => a.role === 'owner' || a.permissions.includes(p);

/** Ошибка, текст которой можно показать администратору. */
export class UserError extends Error {}
