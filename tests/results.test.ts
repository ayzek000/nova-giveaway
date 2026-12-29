import { expect, test } from 'vitest';
import { checkText, sample, textDef } from '../src/bot/templates.js';
import { resultsText, splitHtml } from '../src/bot/texts.js';
import type { Giveaway } from '../src/domain/types.js';

const giveaway = { title: '🎄 NOVA NEW YEAR GIVEAWAY 🎅' } as Giveaway;
const winners = ['Telegram Premium на 12 месяцев 💎', '250 ⭐️ Telegram Stars', '200 ⭐️ Telegram Stars', '150 ⭐️ Telegram Stars', '100 ⭐️ Telegram Stars']
  .map((prize, i) => ({ prize, place: i + 1, username: 'username' + (i + 1), user_id: i + 1, entries_count: 181, total_tickets: 388 }));

test('пять новогодних призов совпадают с образцом в редакторе и помещаются в один пост', () => {
  const post = resultsText(giveaway, winners, 'nova_admin');
  const template = textDef('results_new_year')!;
  expect(post).toBe(sample(template, checkText(template, template.def)));
  expect(splitHtml(post)).toEqual([post]);
  expect(post).toContain('🎅 <b>5 МЕСТО — @username5</b>\n└ ⭐️ 100 Telegram Stars');
  expect(post).toContain('«✅ Я на связи»');
});

test('новогодний пост использует фактические данные, экранирует текст и скрывает пустой контакт', () => {
  const winner = { ...winners[0], username: null, first_name: 'Анна <3', prize: 'A & B', entries_count: 42, total_tickets: 97 };
  const post = resultsText(giveaway, [winner], null);
  expect(post).toContain('<a href="tg://user?id=1">Анна &lt;3</a>');
  expect(post).toContain('└ A &amp; B');
  expect(post).toContain('Участников — <b>42</b>');
  expect(post).toContain('Билетов — <b>97</b>');
  expect(post).toContain('Призовых мест — <b>1</b>');
  expect(post).toContain('ОСТОРОЖНО, МОШЕННИКИ!');
  expect(post).not.toContain('Официальный администратор');
  expect(post).not.toMatch(/[{}]/);
});

test('остальные розыгрыши сохраняют обычный шаблон и исходное название приза', () => {
  const post = resultsText({ ...giveaway, title: 'NOVA GIVEAWAY' }, winners, 'nova_admin');
  expect(post).toContain('Итоги розыгрыша «NOVA GIVEAWAY»');
  expect(post).toContain('🥈 @username2 — 250 ⭐️ Telegram Stars');
  expect(post).not.toContain('С наступающим');
});
