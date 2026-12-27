/** Скрипт панели. Отдаётся с /panel.js; без него формы тоже работают, но без кнопок удобства. */
export const CLIENT_JS = String.raw`
(() => {
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const renumber = (list) => {
    const rows = $$('.item', list);
    rows.forEach((row, i) => {
      const n = row.querySelector('.num'); if (n) n.textContent = i + 1;
      $$('input', row).forEach((x) => x.setAttribute('aria-label', x.dataset.label + ' ' + (i + 1)));
      const up = row.querySelector('[data-up]'); if (up) up.disabled = i === 0;
    });
    const c = list.querySelector('.count');
    if (c) c.textContent = 'Призовых мест: ' + rows.filter((r) => r.querySelector('input').value.trim()).length;
  };
  const add = (list, after) => {
    const row = list.querySelector('.item').cloneNode(true);
    $$('input', row).forEach((x) => { x.value = ''; });
    const rows = $$('.item', list);
    (after || rows[rows.length - 1]).after(row);
    renumber(list);
    row.querySelector('input').focus();
  };
  $$('[data-list]').forEach((list) => {
    $$('[data-js]', list).forEach((x) => { x.hidden = false; });
    renumber(list);
    list.addEventListener('input', () => renumber(list));
    list.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); add(list, e.target.closest('.item')); }
    });
    list.addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      const row = b.closest('.item');
      if (b.hasAttribute('data-add')) add(list);
      else if (b.hasAttribute('data-up') && row.previousElementSibling) { row.previousElementSibling.before(row); renumber(list); b.focus(); }
      else if (b.hasAttribute('data-del')) {
        if ($$('.item', list).length > 1) { const next = row.nextElementSibling?.matches('.item') ? row.nextElementSibling : row.previousElementSibling; row.remove(); next.querySelector('input').focus(); }
        else $$('input', row).forEach((x) => { x.value = ''; });
        renumber(list);
      }
    });
  });
  // «7 дней»: окончание = начало + срок
  $$('[data-days]').forEach((b) => {
    b.parentElement.hidden = false;
    b.addEventListener('click', () => {
      const f = b.form, s = f.elements.starts_at.value; if (!s) return;
      const d = new Date(s + ':00Z'); d.setUTCDate(d.getUTCDate() + Number(b.dataset.days));
      f.elements.ends_at.value = d.toISOString().slice(0, 16);
    });
  });
  // кнопки оформления текста рассылки
  $$('[data-wrap]').forEach((b) => {
    b.parentElement.hidden = false;
    b.addEventListener('click', () => {
      const t = b.form.elements.text, from = t.selectionStart, to = t.selectionEnd, sel = t.value.slice(from, to) || 'текст';
      let open = '<' + b.dataset.wrap + '>', close = '</' + b.dataset.wrap + '>';
      if (b.dataset.wrap === 'a') {
        const url = prompt('Адрес ссылки', 'https://'); if (!url || url === 'https://') return;
        open = '<a href="' + url.replace(/"/g, '%22') + '">';
      }
      t.setRangeText(open + sel + close, from, to, 'end'); t.focus();
    });
  });
  // эмодзи и подстановки: вставить туда, где стоит курсор
  $$('[data-ins]').forEach((b) => {
    const box = b.closest('[data-tools]'); if (box) box.hidden = false;
    b.disabled = false;
    b.addEventListener('click', () => {
      const t = b.form.elements.text;
      t.setRangeText(b.dataset.ins, t.selectionStart, t.selectionEnd, 'end'); t.focus();
    });
  });
  // не потерять несохранённый текст при уходе со страницы
  $$('form[data-guard]').forEach((f) => {
    let dirty = f.dataset.guard === 'dirty';
    f.addEventListener('input', () => { dirty = true; });
    f.addEventListener('click', (e) => { if (e.target.closest('[data-ins],[data-wrap]')) dirty = true; });
    f.addEventListener('submit', () => { dirty = false; });
    addEventListener('beforeunload', (e) => { if (dirty) e.preventDefault(); });
  });
  $$('[data-copy]').forEach((b) => {
    if (!navigator.clipboard) return;
    b.hidden = false;
    b.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = 'Скопировано'; }
      catch { b.textContent = 'Не вышло, выделите ссылку'; }
      setTimeout(() => { b.textContent = 'Скопировать'; }, 2500);
    });
  });
  // «отметить всех» на странице участников
  $$('[data-all]').forEach((a) => {
    const boxes = $$('input[name=users]'), n = document.querySelector('[data-picked]');
    const sync = () => { const k = boxes.filter((x) => x.checked).length; n.textContent = 'Отмечено: ' + k; a.checked = k > 0 && k === boxes.length; a.indeterminate = k > 0 && k < boxes.length; };
    a.hidden = false;
    a.addEventListener('change', () => { boxes.forEach((x) => { x.checked = a.checked; }); sync(); });
    boxes.forEach((x) => x.addEventListener('change', sync)); sync();
  });
  // срок нужен только для временного ограничения
  $$('select[name=moderation]').forEach((s) => {
    const until = s.form.elements.until.closest('label');
    const sync = () => { until.hidden = s.value !== 'restricted'; };
    s.addEventListener('change', sync); sync();
  });
  // ошибка в свёрнутом блоке: раскрываем, чтобы её было видно
  document.addEventListener('invalid', (e) => { const d = e.target.closest('details'); if (d) d.open = true; }, true);
})();
`;
