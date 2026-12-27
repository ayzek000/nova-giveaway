import { esc } from '../util.js';

export class Raw { constructor(readonly s: string) {} }
export type V = Raw | string | number | null | undefined | false | V[];
const str = (v: V): string => Array.isArray(v) ? v.map(str).join('') : v instanceof Raw ? v.s : v === null || v === undefined || v === false ? '' : esc(v);
/** Шаблон с автоматическим экранированием: вставить чужой HTML случайно нельзя. */
export const html = (parts: TemplateStringsArray, ...vals: V[]) => new Raw(parts.reduce((a, p, i) => a + p + (i < vals.length ? str(vals[i]!) : ''), ''));

const CSS = `
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--fg:#1b1f27;--mut:#667085;--line:#e3e6eb;--acc:#3b5bdb;--accfg:#fff;--bad:#c92a2a;--ok:#2b8a3e;--warn:#a65f00;--soft:#eef1fb}
@media(prefers-color-scheme:dark){:root{--bg:#12151b;--card:#1a1e26;--fg:#e6e9ef;--mut:#98a2b3;--line:#2b313c;--acc:#7c93f5;--accfg:#0f1320;--bad:#ff8787;--ok:#69db7c;--warn:#ffc078;--soft:#232a3d}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--acc);text-decoration:none}a:hover{text-decoration:underline}
header{background:var(--card);border-bottom:1px solid var(--line);padding:0 20px;display:flex;gap:4px;align-items:center;flex-wrap:wrap}
header b{margin-right:16px;padding:14px 0}header nav{display:flex;flex-wrap:wrap;flex:1}header nav a{padding:14px 10px;color:var(--mut)}header nav a.on{color:var(--fg);box-shadow:inset 0 -2px var(--acc)}
main{max-width:1120px;margin:0 auto;padding:24px 20px 60px}h1{font-size:24px;margin:0 0 4px;line-height:1.25;overflow-wrap:anywhere}h2{font-size:17px;margin:0 0 12px}
.top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:20px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px;margin-bottom:16px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:12px;margin-bottom:16px}.tile{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 16px}.tile span{display:block;color:var(--mut);font-size:13px}.tile strong{font-size:26px;font-weight:600;font-variant-numeric:tabular-nums}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:16px;align-items:start}.cols .card{margin:0}.cols{margin-bottom:16px}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%}th{text-align:left;color:var(--mut);font-weight:500;font-size:13px}th,td{padding:8px 10px 8px 0;border-bottom:1px solid var(--line);vertical-align:top}tr:last-child td{border-bottom:0}td.n,th.n{text-align:right;font-variant-numeric:tabular-nums;padding-right:16px}
label{display:block;margin-bottom:14px;font-weight:500}label small,.mut{color:var(--mut);font-weight:400}label small{display:block;max-width:80ch;margin-top:2px}.tile small{display:block;color:var(--mut);font-size:12px;line-height:1.35;margin-top:4px}.two label{display:flex;flex-direction:column}.two label input:not([type=checkbox]){margin-top:auto}.two label small{margin-bottom:4px}button.sec:hover,.btn.sec:hover{filter:none;background:var(--soft)}.m{display:none}.act{min-width:170px}.act details{margin-top:6px;max-width:340px}.help{margin:12px 0}[hidden]{display:none!important}button.small{padding:5px 11px;font-size:14px}button:disabled{opacity:.35;cursor:default}.item{display:grid;gap:8px;align-items:center;margin-bottom:10px}.item input{margin:0!important}.item.one{grid-template-columns:1fr auto}.item.prize{grid-template-columns:28px 3fr 2fr auto}.num{font-weight:600;text-align:center;color:var(--mut)}.btns{display:flex;gap:6px}.note{margin:12px 0 0}.tools{margin:-4px 0 14px}.next{border-color:var(--acc);display:flex;gap:16px;justify-content:space-between;align-items:center;flex-wrap:wrap}.next h2{margin:0 0 4px}.next p{margin:0}.next>div{flex:1 1 300px}details.card{margin-top:0}.help dl{margin-top:10px}
input:not([type=checkbox]),select,textarea{width:100%;margin-top:4px;padding:9px 11px;border:1px solid var(--line);border-radius:7px;background:var(--bg);color:inherit;font:inherit}textarea{min-height:96px;resize:vertical}
input:focus-visible,select:focus-visible,textarea:focus-visible,button:focus-visible,a:focus-visible,summary:focus-visible{outline:2px solid var(--acc);outline-offset:1px}
label.chk{display:flex;gap:9px;align-items:flex-start;font-weight:400}label.chk input{margin:5px 0 0}
button,.btn{display:inline-block;border:1px solid var(--acc);background:var(--acc);color:var(--accfg);padding:8px 14px;border-radius:7px;font:inherit;font-weight:500;cursor:pointer}.btn:hover{text-decoration:none}button:hover,.btn:hover{filter:brightness(1.08)}button.sec,.btn.sec{background:none;color:var(--fg);border-color:var(--line)}button.bad{background:none;border-color:var(--bad);color:var(--bad)}
.row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}.two{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:0 16px}
.badge{display:inline-block;padding:1px 9px;border-radius:99px;font-size:13px;background:var(--soft);color:var(--mut);white-space:nowrap}.badge.ok{color:var(--ok)}.badge.bad{color:var(--bad)}.badge.warn{color:var(--warn)}
.flash{padding:11px 15px;border-radius:8px;margin-bottom:16px;background:var(--soft);border:1px solid var(--line)}.flash.err{color:var(--bad)}
details{margin-top:10px}summary{cursor:pointer;color:var(--acc)}details form{padding:12px 0 0}dl{display:grid;grid-template-columns:minmax(130px,auto) 1fr;gap:6px 16px;margin:0}dt{color:var(--mut)}dd{margin:0;overflow-wrap:anywhere}
code{font-size:13px;overflow-wrap:anywhere}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;margin:0;max-width:560px}.pre{white-space:pre-wrap;overflow-wrap:anywhere}.login{max-width:400px;margin:12vh auto}form{margin:0}p{margin:0 0 12px}.pages{margin-top:14px}
@media(max-width:960px){header{justify-content:space-between;padding-top:6px}header b{padding:6px 0}header nav{order:3;flex:0 0 100%;flex-wrap:nowrap;overflow-x:auto}header nav a{white-space:nowrap;padding:10px}}
@media(max-width:640px){.m{display:inline;color:var(--mut)}.win,.win tbody,.win tr,.win td{display:block}.win tr:has(th){display:none}.win tr{padding:10px 0;border-bottom:1px solid var(--line)}.win td,.win td.n{border:0;padding:2px 0;text-align:left}.win .act details{max-width:none}.item.prize{grid-template-columns:28px 1fr auto;padding-bottom:10px;border-bottom:1px solid var(--line)}.item.prize input[name=prize_desc]{grid-column:2/4;grid-row:2}main{padding:18px 14px 50px}header{padding:0 14px}}`;

export interface Page { title: string; body: Raw; nav?: { href: string; label: string }[]; path?: string; csrf?: string; flash?: { ok?: string; err?: string } | undefined; refresh?: number }
export const layout = (p: Page) => '<!doctype html>' + html`<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
${p.refresh ? html`<meta http-equiv="refresh" content="${p.refresh}">` : ''}<title>${p.title} · Nova Giveaway</title><style>${new Raw(CSS)}</style></head><body>
${p.nav ? html`<header><b>Nova Giveaway</b><nav>${p.nav.map((n) => html`<a href="${n.href}" class="${(n.href === '/' ? p.path === '/' : p.path?.startsWith(n.href)) ? 'on' : ''}">${n.label}</a>`)}</nav><form method="post" action="/logout"><input type="hidden" name="_csrf" value="${p.csrf}"><button class="sec">Выйти</button></form></header>` : ''}
<main>${p.flash?.ok ? html`<div class="flash" role="status">${p.flash.ok}</div>` : ''}${p.flash?.err ? html`<div class="flash err" role="alert">${p.flash.err}</div>` : ''}${p.body}</main>${p.nav ? html`<script src="/panel.js" defer></script>` : ''}</body></html>`.s;
