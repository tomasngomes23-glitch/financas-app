'use strict';
/* Finanças — PWA estática. Os dados vivem num repo GitHub (privado) como JSON:
 *   config.json        secções, tipos, pessoas, despesas fixas recorrentes
 *   data/AAAA-MM.json  movimentos de cada mês
 * Login = token GitHub (fine-grained, só com acesso ao repo de dados).
 * Nada fica guardado no dispositivo além das credenciais (localStorage) e cache. */

const APP_VERSION = 'v25';
// ---------- utils ----------
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n, cur) => new Intl.NumberFormat('pt-PT', { style: 'currency', currency: cur || 'EUR' }).format(n || 0);
const eur = n => money(n, viewCur()); // formata na moeda de visualização (usar só com valores já convertidos)
const ymOf = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
const shiftMonth = (m, n) => { const [y, mo] = m.split('-').map(Number); return ymOf(new Date(y, mo - 1 + n, 1)); };
const cap1 = s => s.charAt(0).toUpperCase() + s.slice(1);
const monthLabel = m => { const [y, mo] = m.split('-').map(Number); return cap1(new Date(y, mo - 1, 1).toLocaleDateString('pt-PT', { month: 'long', year: 'numeric' })); };
const todayStr = () => { const d = new Date(); return `${ymOf(d)}-${String(d.getDate()).padStart(2, '0')}`; };
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const sum = (arr, f = x => conv(x)) => arr.reduce((a, x) => a + (+f(x) || 0), 0);
const parseAmount = s => { // aceita «2 200 000», «2.200.000,50», «2,200,000.50», «12,5»
  let v = String(s).replace(/[\s\u00a0\u202f]/g, '');
  const c = v.lastIndexOf(','), d = v.lastIndexOf('.');
  if (c >= 0 && d >= 0) v = c > d ? v.replace(/\./g, '').replace(',', '.') : v.replace(/,/g, '');
  else if (c >= 0) v = (v.match(/,/g) || []).length > 1 ? v.replace(/,/g, '') : v.replace(',', '.');
  else if ((v.match(/\./g) || []).length > 1) v = v.replace(/\./g, '');
  return parseFloat(v) || 0;
};

const DEFAULT_CONFIG = {
  people: [],
  sections: ['Casa', 'Alimentação', 'Transportes', 'Saúde', 'Lazer', 'Subscrições', 'Poupança', 'Outros', 'Salário'],
  types: ['Fixa', 'Variável', 'Pontual'],
  recurring: [],
  currencies: ['EUR'],
  rates: {}, // taxas manuais: unidades da moeda por 1 EUR
  rules: [], // [{match:'continente', section, type}] — categorização automática por comerciante
  cards: {}, // {'Nordea Visa': {currency:'SEK'}} — moeda por defeito de cada cartão do Wallet
  accounts: [], // contas: [{id,name,currency,opening,openDate}] — saldo = opening + movimentos ligados à conta desde openDate
  loan: null // empréstimo da casa: {name,currency,principal,start,rate,payment,entries:[{id,date,balance,rate}]}
};

// ---------- estado ----------
const LS = 'financas.login';
let S = JSON.parse(localStorage.getItem(LS) || 'null'); // {repo, branch, token, who}
const state = { transfers: [], tab: 'resumo', month: ymOf(new Date()), period: { mode: 'month', weekStart: null, year: new Date().getFullYear(), from: '', to: '' }, enter: true, config: null, months: {}, filter: { q: '', section: '', type: '', review: false }, busy: 0, missingRate: new Set() };

// ---------- moedas & câmbio ----------
const LSV = 'financas.view', LSR = 'financas.rates', LSL = 'financas.lastcur';
let fx = JSON.parse(localStorage.getItem(LSR) || 'null') || { t: 0, perEUR: {} }; // cache das taxas automáticas
const rateOf = c => c === 'EUR' ? 1 : (+state.config?.rates?.[c] > 0 ? +state.config.rates[c] : fx.perEUR[c]); // unidades por 1 EUR
const autoRate = c => fx.perEUR[c];
function viewCur() { const cs = state.config?.currencies || ['EUR'], v = localStorage.getItem(LSV); return cs.includes(v) ? v : cs[0]; }
function convert(a, from, to) {
  from ||= 'EUR'; if (from === to) return a;
  const rf = rateOf(from), rt = rateOf(to);
  if (!rf || !rt) { state.missingRate.add(!rf ? from : to); return a; }
  return a / rf * rt;
}
const conv = t => convert(+t.amount || 0, t.currency, viewCur());
async function loadRates() {
  if (Date.now() - fx.t < 12 * 3600e3 && Object.keys(fx.perEUR).length) return;
  try {
    const r = await fetch('https://api.frankfurter.dev/v1/latest?base=EUR');
    if (!r.ok) throw 0;
    fx = { t: Date.now(), perEUR: (await r.json()).rates || {} };
    localStorage.setItem(LSR, JSON.stringify(fx));
  } catch { /* sem rede para câmbios: usa cache/manuais */ }
}

// ---------- GitHub API ----------
const b64e = s => btoa(unescape(encodeURIComponent(s)));
const b64d = s => decodeURIComponent(escape(atob(s.replace(/\n/g, ''))));

async function api(path, opts = {}) {
  const url = `https://api.github.com/repos/${S.repo}${path ? '/' + path : ''}`; // sem '/' final: o GitHub redireciona e o browser bloqueia
  const r = await fetch(url, {
    cache: 'no-store',
    ...opts,
    headers: { Authorization: `Bearer ${S.token}`, Accept: 'application/vnd.github+json', ...(opts.body ? { 'Content-Type': 'application/json' } : {}) }
  });
  return r;
}
async function readFile(path) {
  const r = await api(`contents/${path}?ref=${S.branch}&t=${Date.now()}`);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`GitHub ${r.status}: ${(await r.json().catch(() => ({}))).message || ''}`);
  const j = await r.json();
  return { data: JSON.parse(b64d(j.content)), sha: j.sha };
}
async function writeFile(path, obj, sha, message) {
  const r = await api(`contents/${path}`, {
    method: 'PUT',
    body: JSON.stringify({ message, content: b64e(JSON.stringify(obj, null, 1)), branch: S.branch, ...(sha ? { sha } : {}) })
  });
  if (r.status === 409 || r.status === 422) { const e = new Error('conflito'); e.conflict = true; throw e; }
  if (!r.ok) throw new Error(`GitHub ${r.status}: ${(await r.json().catch(() => ({}))).message || ''}`);
}
async function listMonths() {
  const r = await api(`contents/data?ref=${S.branch}&t=${Date.now()}`);
  if (r.status === 404) return [];
  if (!r.ok) throw new Error('GitHub ' + r.status);
  return (await r.json()).map(f => f.name.replace('.json', '')).filter(n => /^\d{4}-\d{2}$/.test(n)).sort();
}

// fila: as escritas são sequenciais para não se atropelarem
let chain = Promise.resolve();
const enqueue = fn => { const p = chain.then(fn); chain = p.catch(() => {}); return p; };

// Cada escrita relê o ficheiro mais recente, aplica a alteração e grava.
// Se a outra pessoa gravou entretanto (conflito), repete — por isso nunca se perdem edições.
async function mutate(path, fallback, fn, msg) {
  return enqueue(async () => {
    for (let i = 0; i < 5; i++) {
      const cur = await readFile(path);
      const data = cur ? cur.data : structuredClone(fallback);
      fn(data);
      try { await writeFile(path, data, cur?.sha, `${S.who}: ${msg}`); return data; }
      catch (e) { if (!e.conflict) throw e; }
    }
    throw new Error('Demasiados conflitos — tenta outra vez');
  });
}
const sortTx = a => a.sort((x, y) => (x.date + x.id < y.date + y.id ? -1 : 1));
async function mutateMonth(m, fn, msg) {
  const d = await mutate(`data/${m}.json`, { transactions: [] }, data => { data.transactions ||= []; fn(data.transactions); sortTx(data.transactions); }, msg);
  state.months[m] = d.transactions;
}
async function mutateConfig(fn, msg) {
  // configs antigas (sem campos novos como 'currencies') são completadas antes de aplicar a alteração
  state.config = normConfig(await mutate('config.json', DEFAULT_CONFIG, c => { for (const k in DEFAULT_CONFIG) c[k] ??= structuredClone(DEFAULT_CONFIG[k]); fn(c); }, msg));
}
const normConfig = c => ({ ...structuredClone(DEFAULT_CONFIG), ...c });

// ---------- feedback ----------
let toastT;
function toast(msg, err) { const t = $('#toast'); t.textContent = msg; t.className = 'show' + (err ? ' err' : ''); clearTimeout(toastT); toastT = setTimeout(() => t.className = '', err ? 4500 : 1800); }
async function run(fn, okMsg) {
  state.busy++; render();
  try { const r = await fn(); if (okMsg) toast(okMsg); return r; }
  catch (e) { console.error(e); toast(e.message || 'Erro', true); }
  finally { state.busy--; render(); }
}

// ---------- inbox: movimentos enviados pelo Atalho do Apple Wallet ----------
const CUR_HINTS = [[/SEK|\bkr\b|:-/i, 'SEK'], [/EUR|€/i, 'EUR'], [/USD|\$/i, 'USD'], [/GBP|£/i, 'GBP'], [/NOK/i, 'NOK'], [/DKK/i, 'DKK'], [/CHF/i, 'CHF']];
function parseWalletAmount(v) {
  if (typeof v === 'number') return { amount: Math.abs(v), currency: null };
  const t = String(v ?? ''), cur = (CUR_HINTS.find(([re]) => re.test(t)) || [])[1] || null;
  let n = t.replace(/[^\d.,]/g, '');
  const lc = n.lastIndexOf(','), ld = n.lastIndexOf('.');
  if (lc >= 0 && ld >= 0) n = lc > ld ? n.replace(/\./g, '').replace(',', '.') : n.replace(/,/g, '');
  else if (lc >= 0) n = n.replace(',', '.');
  return { amount: Math.abs(parseFloat(n)) || 0, currency: cur };
}
const localDate = v => { const d = v ? new Date(v) : new Date(); return isNaN(d) ? todayStr() : dstr(d); };
function applyRule(merchant) { const m = String(merchant || '').toLowerCase(); return (state.config.rules || []).find(r => r.match && m.includes(r.match)); }
async function processInbox() {
  const r = await api(`contents/inbox?ref=${S.branch}&t=${Date.now()}`);
  if (r.status === 404) return;
  if (!r.ok) throw new Error('Inbox: GitHub ' + r.status);
  const files = (await r.json()).filter(f => f.type === 'file' && /\.json$/i.test(f.name));
  if (!files.length) return;
  const items = [], bad = [], newCards = {};
  for (const f of files) {
    let fr; try { fr = await readFile(`inbox/${f.name}`); } catch { bad.push(f.name); continue; }
    if (!fr) continue;
    const d = fr.data, id = 'wl-' + f.name.replace(/\.json$/i, '');
    const { amount, currency: hint } = parseWalletAmount(d.amount);
    if (!amount) { bad.push(f.name); continue; }
    const card = String(d.card || '').trim(), cardCur = state.config.cards?.[card]?.currency;
    const currency = d.currency || hint || cardCur || state.config.currencies[0];
    if (card && !state.config.cards?.[card]) newCards[card] = { currency };
    const rule = applyRule(d.merchant);
    items.push({ file: f.name, sha: fr.sha, tx: { id, kind: 'despesa', currency, amount, description: String(d.merchant || 'Apple Pay').trim(), merchant: String(d.merchant || '').trim(),
      date: localDate(d.date), section: rule?.section || 'Outros', type: rule?.type || 'Variável', who: d.who || S.who, notes: card ? 'Cartão: ' + card : '', account: matchAccount(card), auto: true, review: !rule, updated: new Date().toISOString() } });
  }
  const byM = {}; items.forEach(i => (byM[i.tx.date.slice(0, 7)] ||= []).push(i.tx));
  for (const [m, arr] of Object.entries(byM)) // ids determinísticos: se o outro telemóvel processar ao mesmo tempo, não duplica
    await mutateMonth(m, a => arr.forEach(t => { if (!a.some(x => x.id === t.id)) a.push(t); }), `wallet: ${arr.length} movimento(s)`);
  if (Object.keys(newCards).length) await mutateConfig(c => { c.cards ||= {}; Object.entries(newCards).forEach(([k, v]) => { if (!c.cards[k]) c.cards[k] = v; }); }, 'novos cartões');
  for (const i of items) await enqueue(async () => { await api(`contents/inbox/${i.file}`, { method: 'DELETE', body: JSON.stringify({ message: `${S.who}: processado ${i.file}`, sha: i.sha, branch: S.branch }) }); });
  if (items.length) toast(`${items.length} movimento${items.length > 1 ? 's' : ''} do Apple Pay`);
  if (bad.length) toast(`${bad.length} item(ns) inválido(s) na inbox`, true);
}

// ---------- carregamento ----------
async function loadConfig() {
  const r = await readFile('config.json');
  state.config = normConfig(r ? r.data : {});
  if (!r) await mutateConfig(c => Object.assign(c, DEFAULT_CONFIG, { people: [S.who] }), 'config inicial');
  if (!state.config.people.includes(S.who)) await mutateConfig(c => { c.people ||= []; if (!c.people.includes(S.who)) c.people.push(S.who); }, 'novo utilizador');
}
async function loadMonth(m) {
  const r = await readFile(`data/${m}.json`);
  state.months[m] = r ? (r.data.transactions || []) : [];
}
const refresh = () => run(async () => { loadT212(); await loadConfig(); await loadTransfers().catch(e => console.error(e)); await loadRates(); try { await processInbox(); } catch (e) { console.error(e); toast(e.message, true); } await loadMonth(state.month); await autoRec(); });

// ---------- login ----------
async function doLogin(form) {
  let repo = form.repo.value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
  const token = form.token.value.replace(/[^\x21-\x7e]/g, ''), who = form.who.value.trim();
  if (!token || !who) return toast('Escreve o teu nome e cola o token', true);
  if (repo && !/^[\w.-]+\/[\w.-]+$/.test(repo)) return toast('O repo tem de ser no formato dono/nome', true);
  await run(async () => {
    try {
      // sem repo escrito: é o «financas-dados» do dono do token
      if (!repo) {
        const u = await fetch('https://api.github.com/user', { headers: { Authorization: 'Bearer ' + token } });
        if (!u.ok) throw new Error(u.status === 401 ? 'Token inválido ou expirado' : 'Erro GitHub ' + u.status);
        repo = (await u.json()).login + '/financas-dados';
      }
      S = { repo, token, who, branch: 'main' };
      let r;
      try { r = await api(''); }
      catch (e) { throw new Error('Falha de rede: ' + e.message + ' — verifica net, VPN/empresa ou bloqueador de anúncios.'); }
      if (!r.ok) throw new Error(r.status === 404 || r.status === 401 ? 'Repo/token inválidos (ou token sem acesso a este repo)' : 'Erro GitHub ' + r.status);
      const j = await r.json();
      if (!j.permissions?.push) throw new Error('O token não tem permissão de escrita (Contents: Read and write)');
      S.branch = j.default_branch || 'main';
      localStorage.setItem(LS, JSON.stringify(S));
      await loadConfig(); await loadRates(); await loadMonth(state.month);
    } catch (e) { S = null; localStorage.removeItem(LS); throw e; } // volta sempre ao ecrã de login em caso de erro
  }, 'Sessão iniciada');
}
function logout() {
  if (!confirm('Terminar sessão neste dispositivo?')) return;
  localStorage.removeItem(LS); S = null; state.config = null; state.months = {}; state.t212 = null; render();
}

// ---------- ícones & helpers visuais ----------
const ICONS = {
  calendar: '<rect x="3" y="4" width="18" height="18" rx="4"/><path d="M8 2v4M16 2v4M3 10h18"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  eyeOff: '<path d="M3 3l18 18M10.6 5.1A11 11 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3 3.8M6.6 6.6C3.8 8.4 2 12 2 12s3.5 7 10 7c1.6 0 3-.4 4.300-1M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  chart: '<path d="M3 3v18h18"/><path d="m7 15 4-4 3 3 5-6"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3 6h.01M3 12h.01M3 18h.01"/>',
  repeat: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
  sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  chevL: '<path d="m15 18-6-6 6-6"/>',
  chevR: '<path d="m9 18 6-6-6-6"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>',
  download: '<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>',
  upload: '<path d="M12 21V9M7 14l5-5 5 5M5 3h14"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9"/>',
  arrowDown: '<path d="M12 5v14M19 12l-7 7-7-7"/>',
  arrowUp: '<path d="M12 19V5M5 12l7-7 7 7"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.7 4H7.3a2 2 0 0 0-1.8 1.1z"/>',
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  tag: '<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8z"/><path d="M7.5 7.5h.01"/>',
  save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/>',
  zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
  home: '<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z"/>',
  food: '<path d="M7 2v8M4 2v5a3 3 0 0 0 6 0V2M7 10v12M19 22V2c-3 1-4 5-4 9h4"/>',
  car: '<path d="M5 17H3v-5l2-5h14l2 5v5h-2M7 12h10"/><circle cx="7" cy="17" r="2"/><circle cx="17" cy="17" r="2"/>',
  heart: '<path d="M12 21S3 15 3 8.5A4.5 4.5 0 0 1 12 6a4.5 4.5 0 0 1 9 2.5C21 15 12 21 12 21z"/>',
  ticket: '<path d="M3 7h18v3a2 2 0 0 0 0 4v3H3v-3a2 2 0 0 0 0-4zM14 7v10"/>',
  wallet: '<path d="M20 7H5a2 2 0 0 1 0-4h13v4M3 5v14a2 2 0 0 0 2 2h15V7M16 14h.01"/>',
  coins: '<circle cx="8" cy="8" r="6"/><path d="M18.09 10.37A6 6 0 1 1 10.34 18"/><path d="M7 6h1v4"/><path d="m16.71 13.88.7.71-2.82 2.82"/>'
};
const ic = (n, cls = '') => `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[n]}</svg>`;
const PALETTE = ['#0666eb', '#e23b4a', '#f5a000', '#00a87e', '#8a4dff', '#ff7a45', '#00b4d8', '#e052b3', '#7cb518', '#6b7280'];
const TYPE_COLORS = ['#0666eb', '#f5a000', '#00a87e', '#e23b4a', '#8a4dff'];
const colorOf = s => {
  const c = state.config;
  if (c) for (const k of ['sections', 'people']) { const i = c[k].indexOf(s); if (i >= 0) return PALETTE[i % PALETTE.length]; }
  let h = 0; for (const ch of String(s || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return PALETTE[h % PALETTE.length];
};
const typeColor = k => { const i = (state.config?.types || []).indexOf(k); return i >= 0 ? TYPE_COLORS[i % TYPE_COLORS.length] : colorOf(k); };
const SECTION_ICONS = { casa: 'home', 'alimentação': 'food', transportes: 'car', carro: 'car', 'saúde': 'heart', lazer: 'ticket', 'subscrições': 'repeat', 'poupança': 'wallet', 'salário': 'coins', outros: 'tag' };
const secIcon = s => ic(SECTION_ICONS[String(s || '').toLowerCase()] || 'tag');
const initial = s => (String(s || '?').trim()[0] || '?').toUpperCase();
const avatar = (name, size = '') => `<span class="avatar ${size}" style="--c:${colorOf(name)}">${esc(initial(name))}</span>`;
const dayLabel = d => cap1(new Date(d + 'T00:00:00').toLocaleDateString('pt-PT', { weekday: 'short', day: 'numeric', month: 'short' }));
const skeleton = () => '<div class="skel h"></div><div class="skel"></div><div class="skel"></div>';
const empty = (icon, title, sub) => `<div class="empty">${ic(icon)}<b>${title}</b><span>${sub || ''}</span></div>`;
const signedEur = (n) => (n >= 0 ? '+' : '−') + eur(Math.abs(n));
const loadingM = new Set();
function ensureMonth(m) {
  if (loadingM.has(m)) return;
  loadingM.add(m);
  loadMonth(m).then(() => { if (state.tab === 'cal' || ((state.tab === 'resumo' || state.tab === 'mov') && periodTx())) state.enter = true; render(); }).catch(e => toast(e.message || 'Erro a carregar', true)).finally(() => loadingM.delete(m));
}

const curPick = () => state.config.currencies.length > 1 ? `<select class="cur" data-viewcur aria-label="Moeda de visualização">${state.config.currencies.map(c => `<option ${c === viewCur() ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>` : `<span>${esc(viewCur())}</span>`;
const heroLabel = t => `<div class="h-when"><span class="h-lbl">${t}</span> · ${curPick()}</div>`;
const bigMoney = n => eur(n).replace(/([,.]\d{2}\D*)$/, '<small>$1</small>');

// ---------- views ----------
function setupView() {
  return `<div class="login">
    <div class="login-hero"><img class="applogo" src="apple-touch-icon.png" alt=""><h1>Finanças</h1><p>O teu dinheiro, num só sítio.</p></div>
    <div class="card login-card">
      <form data-form="login" autocomplete="off">
        <label for="f-who">O teu nome</label>
        <input id="f-who" name="who" placeholder="Como te chamas?" autocapitalize="words">
        <label for="f-token">Token do GitHub</label>
        <input id="f-token" name="token" type="password" placeholder="Cola aqui o token" autocomplete="off">
        <p class="hint">Ainda não tens? <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">Criar token ↗</a> com <b>Contents · Read and write</b>.</p>
        <details><summary>Usar outro repositório de dados</summary>
          <input name="repo" aria-label="Repo de dados" placeholder="utilizador/financas-dados" autocapitalize="off" spellcheck="false">
        </details>
        <button class="btn primary block lg" style="margin-top:20px" ${state.busy ? 'disabled' : ''}>${state.busy ? '<span class="spin"></span> A entrar…' : 'Entrar'}</button>
      </form>
      <p class="fine">O token fica guardado apenas neste telemóvel.</p>
    </div></div>`;
}

function shell() {
  const tabs = [['resumo', 'chart', 'Resumo'], ['mov', 'list', 'Movimentos'], null, ['contas', 'wallet', 'Contas'], ['casa', 'home', 'Casa']];
  const isOn = k => k === 'mov' ? ['mov', 'cal', 'fixas'].includes(state.tab) : state.tab === k;
  const titles = { contas: 'Contas', casa: 'Casa', cal: 'Calendário', resumo: 'Resumo', mov: 'Movimentos', fixas: 'Fixas', def: 'Definições' };
  state.missingRate.clear();
  const body = !state.config ? skeleton() : ({ contas: viewContas, casa: viewCasa, cal: viewCal, resumo: viewResumo, mov: viewMov, fixas: viewFixas, def: viewDef })[state.tab]();
  return `<header class="top">
      <button type="button" class="me ${state.tab === 'def' ? 'on' : ''}" data-tab="def" aria-label="Definições">${esc(String(S.who).trim().slice(0, 2).toUpperCase())}</button>
      ${state.tab === 'mov' && state.config
        ? `<div class="search grow">${ic('search')}<input data-filter="q" placeholder="Pesquisar" value="${esc(state.filter.q)}" aria-label="Pesquisar movimentos"></div>`
        : `<button type="button" class="find" data-act="find">${ic('search')}<span>Pesquisar</span></button>`}
      <button class="icon-btn" data-tab="cal" aria-label="Calendário">${ic('calendar')}</button>
      <button class="icon-btn ${state.busy ? 'spinning' : ''}" data-act="refresh" aria-label="Atualizar">${ic('refresh')}</button>
    </header>
    ${state.tab === 'def' ? `<h1 class="ttl">${titles.def}</h1>` : ''}
    ${state.missingRate.size ? `<div class="warn">${ic('zap')}<span>Sem taxa de câmbio para <b>${[...state.missingRate].map(esc).join(', ')}</b> — os totais podem estar errados. Define-a em Definições › Moedas.</span></div>` : ''}
    <main class="${state.enter ? 'enter' : ''}">${body}</main>
    <nav class="tabs" aria-label="Navegação"><div class="pill">${tabs.map(t => !t ? `<div class="mid">${state.config ? `<button class="add" data-act="add" aria-label="Novo movimento">${ic('plus')}</button>` : ''}</div>` : `<button class="${isOn(t[0]) ? 'on' : ''}" data-tab="${t[0]}" ${isOn(t[0]) ? 'aria-current="page"' : ''}>${ic(t[1])}<span>${t[2]}</span></button>`).join('')}</div></nav>`;
}

const viewTog = cur => `<div class="h-modes three" role="tablist">${[['mov', 'list', 'Lista'], ['cal', 'calendar', 'Calendário'], ['fixas', 'repeat', 'Fixas']].map(([k, i, l]) => `<button type="button" class="${cur === k ? 'on' : ''}" data-tab="${k}" aria-pressed="${cur === k}">${ic(i)} ${l}</button>`).join('')}</div>`;
const viewMov = () => viewTog('mov') + viewMovList();
const viewCal = () => viewTog('cal') + viewCalInner();
const viewFixas = () => viewTog('fixas') + viewFixasInner();
const monthNav = () => `<div class="monthnav"><button class="icon-btn flat" data-act="mprev" aria-label="Mês anterior">${ic('chevL')}</button><div class="m">${monthLabel(state.month)}</div><button class="icon-btn flat" data-act="mnext" aria-label="Mês seguinte">${ic('chevR')}</button></div>`;

// ---------- período: semana / mês / ano / datas à escolha ----------
const dstr = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const pd = s => new Date(s + 'T00:00:00');
const addDays = (s, n) => { const d = pd(s); d.setDate(d.getDate() + n); return dstr(d); };
const mondayOf = s => { const d = pd(s); d.setDate(d.getDate() - (d.getDay() + 6) % 7); return dstr(d); };
const lastDay = m => { const [y, mo] = m.split('-').map(Number); return dstr(new Date(y, mo, 0)); };
const shortDate = s => pd(s).toLocaleDateString('pt-PT', { day: 'numeric', month: 'short' });
function periodRange() {
  const p = state.period;
  if (p.mode === 'week') { const from = p.weekStart || mondayOf(todayStr()), to = addDays(from, 6); return { from, to, label: `${shortDate(from)} – ${shortDate(to)}`, noun: 'semana' }; }
  if (p.mode === 'year') return { from: `${p.year}-01-01`, to: `${p.year}-12-31`, label: String(p.year), noun: 'ano' };
  if (p.mode === 'custom') { let from = p.from || `${state.month}-01`, to = p.to || lastDay(state.month); if (from > to) [from, to] = [to, from]; return { from, to, label: `${shortDate(from)} – ${shortDate(to)}`, noun: 'período' }; }
  return { from: `${state.month}-01`, to: lastDay(state.month), label: monthLabel(state.month), noun: 'mês' };
}
function periodMonths(r) { const out = []; let m = r.from.slice(0, 7); const end = r.to.slice(0, 7); while (m <= end && out.length < 120) { out.push(m); m = shiftMonth(m, 1); } return out; }
function periodTx() { // null enquanto faltam meses (e pede-os)
  const r = periodRange(), ms = periodMonths(r), missing = ms.filter(m => !state.months[m]);
  if (missing.length) { missing.forEach(ensureMonth); return null; }
  return ms.flatMap(m => state.months[m]).filter(t => t.date >= r.from && t.date <= r.to);
}
const anyTx = () => Object.values(state.months).flat();
function periodBar() {
  const p = state.period, r = periodRange();
  const modes = [['week', 'Semana'], ['month', 'Mês'], ['year', 'Ano'], ['custom', 'Datas']];
  return `<div class="periods" role="tablist" aria-label="Período">${modes.map(([k, l]) => `<button class="${p.mode === k ? 'on' : ''}" data-pmode="${k}" role="tab" aria-selected="${p.mode === k}">${l}</button>`).join('')}</div>
  ${p.mode === 'custom'
    ? `<div class="daterange"><div><label for="d-from">De</label><input id="d-from" type="date" value="${r.from}" data-prange="from"></div><div><label for="d-to">Até</label><input id="d-to" type="date" value="${r.to}" data-prange="to"></div></div>`
    : `<div class="monthnav"><button class="icon-btn flat" data-act="prev" aria-label="Anterior">${ic('chevL')}</button><div class="m">${esc(r.label)}</div><button class="icon-btn flat" data-act="next" aria-label="Seguinte">${ic('chevR')}</button></div>`}`;
}

const shortNum = v => v >= 1000 ? (v / 1000).toLocaleString('pt-PT', { maximumFractionDigits: 1 }) + 'k' : String(Math.max(1, Math.round(v)));

function viewCalInner() {
  const m = state.month, all = state.months[m];
  if (!all) { ensureMonth(m); return monthNav() + skeleton(); }
  const days = Array.from({ length: +lastDay(m).slice(8) }, (_, i) => `${m}-${String(i + 1).padStart(2, '0')}`);
  const net = list => sum(list.filter(t => t.kind === 'receita')) - sum(list.filter(t => t.kind !== 'receita'));
  const byDay = Object.fromEntries(days.map(k => [k, all.filter(t => t.date === k)]));
  const vals = Object.fromEntries(days.map(k => [k, net(byDay[k])]));
  const inc = sum(all.filter(t => t.kind === 'receita')), exp = sum(all.filter(t => t.kind !== 'receita')), td = todayStr();
  // intensidade separada para positivos e negativos, para o salário não apagar as despesas
  const maxP = Math.max(...Object.values(vals), 1), maxN = Math.max(...Object.values(vals).map(v => -v), 1);
  const sel = days.includes(state.day) ? state.day : days.includes(td) ? td : [...days].reverse().find(k => byDay[k].length) || days[0];
  // pontos: verde = entrou dinheiro, vermelho = saiu (mais forte quanto maior o valor do dia)
  const dayIn = k => sum(byDay[k].filter(t => t.kind === 'receita')), dayOut = k => sum(byDay[k].filter(t => t.kind !== 'receita'));
  const maxIn = Math.max(...days.map(dayIn), 1), maxOut = Math.max(...days.map(dayOut), 1);
  const op = (v, mx) => (0.6 + 0.4 * Math.sqrt(v / mx)).toFixed(2);
  const dots = k => `<i class="dots">${dayIn(k) ? `<u class="in" style="--o:${op(dayIn(k), maxIn)}"></u>` : ''}${dayOut(k) ? `<u class="out" style="--o:${op(dayOut(k), maxOut)}"></u>` : ''}</i>`;
  const longName = k => cap1(pd(k).toLocaleDateString('pt-PT', { weekday: 'long', day: 'numeric', month: 'long' }));
  const cell = k => `<button type="button" class="day ${k === sel ? 'on' : ''} ${k === td ? 'today' : ''}" style="--i:${+k.slice(8)}" data-day="${k}" aria-pressed="${k === sel}" aria-label="${esc(longName(k))}: ${signedEur(vals[k])}"><span>${+k.slice(8)}</span>${dots(k)}</button>`;
  const list = [...byDay[sel]].sort((a, b) => conv(b) - conv(a));
  const stat = (label, v, cls) => `<div class="stat ${cls}"><small>${label}</small><b>${v}</b></div>`;
  return `${monthNav()}
    <div class="stats">${stat('Entrou', '+' + eur(inc), 'in')}${stat('Saiu', '−' + eur(exp), 'out')}${stat('Saldo', signedEur(inc - exp), 'bal')}</div>
    <section class="card calcard"><div class="cal">${['S', 'T', 'Q', 'Q', 'S', 'S', 'D'].map(d => `<i class="wd">${d}</i>`).join('')}${'<i></i>'.repeat((pd(days[0]).getDay() + 6) % 7)}${days.map(cell).join('')}</div><div class="cal-legend"><span><i style="--c:var(--in)"></i>Entrou</span><span><i style="--c:var(--out)"></i>Saiu</span></div></section>
    <section class="card detail" aria-live="polite"><div class="row between"><span class="d-name">${esc(longName(sel))}</span><b class="d-total ${vals[sel] > 0 ? 'pos' : vals[sel] < 0 ? 'neg' : ''}">${signedEur(vals[sel])}</b></div>
    ${list.length ? list.map(txRow).join('') : `<button type="button" class="btn block addday" data-act="add">${ic('plus')} Adicionar neste dia</button>`}</section>`;
}

// topo do Resumo: saldo, evolução do saldo no período (deslizável) e receitas/despesas
function heroCard(r, inc, exp, bal, tx) {
  const p = state.period, td = todayStr();
  const modes = [['week', 'Semana'], ['month', 'Mês'], ['year', 'Ano'], ['custom', 'Datas']];
  const pct = inc ? Math.round(exp / inc * 100) : 0;
  // saldo acumulado ao longo do período, até hoje
  const days = Math.round((pd(r.to) - pd(r.from)) / 864e5) + 1, byMonth = days > 62;
  const keys = (byMonth ? periodMonths(r) : Array.from({ length: days }, (_, i) => addDays(r.from, i))).filter(k => k <= (byMonth ? td.slice(0, 7) : td));
  let acc = 0;
  const vals = keys.map(k => (acc += sum(tx.filter(t => (byMonth ? t.date.slice(0, 7) : t.date) === k), t => (t.kind === 'receita' ? 1 : -1) * conv(t))));
  let chart = '';
  if (keys.length > 1 && tx.length) {
    const lo = Math.min(0, ...vals), span = (Math.max(0, ...vals) - lo) || 1;
    const pts = vals.map((v, i) => [i / (vals.length - 1) * 100, 92 - (v - lo) / span * 82]);
    const line = pts.map(([x, y], i) => { if (!i) return `M${x},${y}`; const [a, b] = pts[i - 1], m = (a + x) / 2; return `C${m},${b} ${m},${y} ${x},${y}`; }).join(' ');
    const name = k => byMonth ? monthLabel(k) : pd(k).toLocaleDateString('pt-PT', { day: 'numeric', month: 'long' });
    const data = keys.map((k, i) => [name(k), bigMoney(vals[i]), +pts[i][0].toFixed(2), +pts[i][1].toFixed(2)]);
    const [ex, ey] = pts[pts.length - 1];
    chart = `<div class="chart" data-scrub="${esc(JSON.stringify(data))}"><svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="Evolução do saldo"><defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:var(--primary)" stop-opacity=".28"/><stop offset="1" style="stop-color:var(--primary)" stop-opacity="0"/></linearGradient></defs>
      <path d="${line} L100,100 L0,100Z" fill="url(#bg)"/><path d="${line}" class="ln" vector-effect="non-scaling-stroke"/></svg><i class="cur-line" style="left:${ex}%"></i><i class="cur-dot" style="left:${ex}%;top:${ey}%"></i></div>
      <div class="axis"><span>${byMonth ? monthLabel(keys[0]) : shortDate(keys[0])}</span><span>${byMonth ? monthLabel(keys.at(-1)) : keys.at(-1) === td ? 'Hoje' : shortDate(keys.at(-1))}</span></div>`;
  }
  const current = td >= r.from && td <= r.to, left = current ? Math.round((pd(r.to) - pd(td)) / 864e5) + 1 : 0;
  const foot = bal < 0 ? `<b class="neg">${eur(-bal)}</b> acima das receitas` : current && inc ? `<b>${eur(bal / left)}</b> por dia até ao fim` : '';
  const qa = (attr, icon, label) => `<button type="button" ${attr}><span class="c">${ic(icon)}</span>${label}</button>`;
  const hero = `<section class="hero main">
      ${heroLabel('Saldo')}
      <div class="hero-v ${bal < 0 ? 'neg' : ''}" data-v="${bal}">${bigMoney(bal)}</div>
      <div class="h-modes">${modes.map(([k, l]) => `<button type="button" class="${p.mode === k ? 'on' : ''}" data-pmode="${k}" aria-pressed="${p.mode === k}">${l}</button>`).join('')}</div>
      ${p.mode === 'custom'
        ? `<div class="daterange"><div><label for="d-from">De</label><input id="d-from" type="date" value="${r.from}" data-prange="from"></div><div><label for="d-to">Até</label><input id="d-to" type="date" value="${r.to}" data-prange="to"></div></div>`
        : `<div class="h-nav"><button type="button" data-act="prev" aria-label="Anterior">${ic('chevL')}</button><b>${esc(r.label)}</b><button type="button" data-act="next" aria-label="Seguinte">${ic('chevR')}</button></div>`}
    </section>
    <div class="qa">${qa('data-act="addin"', 'download', 'Receita')}${qa('data-act="addtransfer"', 'repeat', 'Transferir')}${qa('data-tab="fixas"', 'zap', 'Fixas')}</div>`;
  const last = [...tx].sort((a, b) => (b.date + b.id).localeCompare(a.date + a.id)).slice(0, 3);
  const recent = last.length ? `<div class="card list recent">${last.map(txRow).join('')}<button type="button" class="all" data-tab="mov">Ver tudo</button></div>` : '';
  const totals = tx.length ? `<div class="flow"><div><small><i class="in"></i>Receitas</small><b>${eur(inc)}</b></div><div><small><i class="out"></i>Despesas</small><b>${eur(exp)}</b>${deltaChip(r, exp)}</div></div>` : '';
  const evo = chart || inc ? `<section class="card evo"><div class="card-h"><h2>Evolução do saldo</h2></div>
      ${chart}
      ${inc ? `<div class="meter" role="img" aria-label="${pct}% das receitas gasto"><i style="width:${Math.min(100, pct)}%"></i></div>
      <div class="foot"><span><b>${pct}%</b> gasto</span><span>${foot}</span></div>` : ''}
    </section>` : '';
  return hero + recent + totals + evo;
}

// deslizar o dedo no gráfico mostra o saldo desse dia
function scrub(e) {
  const c = e.target.closest?.('[data-scrub]'); if (!c) return;
  const d = JSON.parse(c.dataset.scrub), box = c.getBoundingClientRect();
  const i = Math.max(0, Math.min(d.length - 1, Math.round((e.clientX - box.left) / box.width * (d.length - 1))));
  const [name, money_, x, y] = d[i], card = $('.hero.main');
  card.querySelector('.h-lbl').textContent = 'Saldo a ' + name;
  card.querySelector('.hero-v').innerHTML = money_;
  c.querySelector('.cur-line').style.left = c.querySelector('.cur-dot').style.left = x + '%';
  c.querySelector('.cur-dot').style.top = y + '%';
  c.classList.add('scrubbing');
}
document.addEventListener('pointerdown', scrub);
document.addEventListener('pointermove', scrub);
function unscrub() {
  document.querySelectorAll('.chart.scrubbing').forEach(c => {
    const d = JSON.parse(c.dataset.scrub), [, , x, y] = d[d.length - 1], card = $('.hero.main'), v = card.querySelector('.hero-v');
    card.querySelector('.h-lbl').textContent = 'Saldo';
    v.innerHTML = bigMoney(+v.dataset.v);
    c.querySelector('.cur-line').style.left = c.querySelector('.cur-dot').style.left = x + '%';
    c.querySelector('.cur-dot').style.top = y + '%';
    c.classList.remove('scrubbing');
  });
}
document.addEventListener('pointerup', unscrub);
document.addEventListener('pointercancel', unscrub);
document.addEventListener('pointerout', e => { const c = e.target.closest?.('.chart'); if (c && !c.contains(e.relatedTarget)) unscrub(); });

function donut(items, total) {
  let acc = 0;
  const segs = items.map(([k, v]) => {
    const p = v / total * 100;
    const g = items.length > 1 ? Math.max(p - 0.9, 0.4) : p;
    const s = `<circle r="15.9155" cx="21" cy="21" fill="none" stroke="${colorOf(k)}" stroke-width="5.5" stroke-dasharray="${g} ${100 - g}" stroke-dashoffset="${25 - acc}"/>`;
    acc += p; return s;
  }).join('');
  return `<svg viewBox="0 0 42 42" class="donut" role="img" aria-label="Despesas por secção"><circle r="15.9155" cx="21" cy="21" fill="none" stroke="var(--track)" stroke-width="5"/>${segs}<text x="21" y="20.3" text-anchor="middle" class="d-l">Total</text><text x="21" y="25.8" text-anchor="middle" class="d-v">${eur(total)}</text></svg>`;
}

const LSH = 'financas.hidden';
const hiddenSecs = () => JSON.parse(localStorage.getItem(LSH) || '[]');
function sectionCard(bySec) {
  const hidden = hiddenSecs(), shown = bySec.filter(([k]) => !hidden.includes(k)), total = sum(shown, x => x[1]);
  return `<section class="card"><div class="card-h"><h2>Por secção</h2>${shown.length < bySec.length ? `<button type="button" class="btn mini" data-act="showall">${ic('eye')} Mostrar tudo</button>` : ''}</div>
    ${donut(total ? shown : [], total)}
    <div class="cats">${bySec.map(([k, v]) => { const off = hidden.includes(k), p = total ? v / total * 100 : 0; return `<button type="button" class="cat ${off ? 'off' : ''}" style="--c:${colorOf(k)}" data-hidesec="${esc(k)}" aria-pressed="${!off}" aria-label="${off ? 'Mostrar' : 'Esconder'} ${esc(k)}"><span class="tico">${secIcon(k)}</span><span class="grow"><span class="row between"><span>${esc(k)}</span><b class="num">${eur(v)}</b></span><span class="row"><span class="bar grow"><i style="width:${off ? 0 : p}%"></i></span><span class="pc">${off ? '–' : Math.round(p) + '%'}</span></span></span>${ic(off ? 'eyeOff' : 'eye', 'eye')}</button>`; }).join('')}</div>
  </section>`;
}

function viewResumo() {
  const r = periodRange(), tx = periodTx();
  if (!tx) return periodBar() + skeleton();
  const inc = sum(tx.filter(t => t.kind === 'receita')), expTx = tx.filter(t => t.kind !== 'receita'), exp = sum(expTx), bal = inc - exp;
  const group = (list, key) => { const m = {}; list.forEach(t => m[t[key] || '—'] = (m[t[key] || '—'] || 0) + conv(t)); return Object.entries(m).sort((a, b) => b[1] - a[1]); };
  const hero = heroCard(r, inc, exp, bal, tx);
  if (!tx.length) return hero + empty('inbox', 'Sem movimentos neste período', 'Carrega no + para adicionar o primeiro, as despesas fixas entram sozinhas no dia.');
  if (exp <= 0) return hero;
  const bySec = group(expTx, 'section'), byType = group(expTx, 'type'), byWho = group(expTx, 'who');
  const whoMax = byWho[0]?.[1] || 1;
  return `${hero}
  <section class="card"><div class="card-h"><h2>Fixas vs variáveis</h2></div>
    <div class="split" role="img" aria-label="Distribuição por tipo">${byType.map(([k, v]) => `<i style="width:${v / exp * 100}%;background:${typeColor(k)}"></i>`).join('')}</div>
    <div class="legend">${byType.map(([k, v]) => `<div class="lg"><span class="sw" style="--c:${typeColor(k)}"></span><span class="grow">${esc(k)}</span><b>${eur(v)}</b><span class="pc">${Math.round(v / exp * 100)}%</span></div>`).join('')}</div>
  </section>
  ${sectionCard(bySec)}
  <section class="card"><div class="card-h"><h2>Por pessoa</h2></div>
    ${byWho.map(([k, v]) => `<div class="person">${avatar(k)}<div class="grow"><div class="row between"><span>${esc(k)}</span><b class="num">${eur(v)}</b></div><div class="bar"><i style="width:${v / whoMax * 100}%;background:${colorOf(k)}"></i></div></div></div>`).join('')}
  </section>`;
}

const txRow = t => `<button type="button" class="tx" data-edit="${esc(t.id)}">
      <span class="tico" style="--c:${colorOf(t.section)}">${secIcon(t.section)}</span>
      <span class="tmain"><span class="t">${esc(t.description || t.section)}</span><span class="tmeta">${t.review ? '<b class="rev">Rever</b> · ' : ''}${esc(t.section)} · ${esc(t.type)} · ${esc(t.who)}${t.auto ? ' · ' + ic('zap', 'mini') : ''}</span></span>
      <span class="amt ${t.kind === 'receita' ? 'pos' : ''}">${t.kind === 'receita' ? '+' : '−'}${money(t.amount, t.currency)}${(t.currency || 'EUR') !== viewCur() ? `<small class="conv">≈ ${eur(conv(t))}</small>` : ''}</span></button>`;

function viewMovList() {
  const tx = periodTx();
  if (!tx) return periodBar() + skeleton();
  const f = state.filter, c = state.config;
  const nRev = tx.filter(t => t.review).length;
  const list = tx.filter(t => (!f.review || t.review) && (!f.section || t.section === f.section) && (!f.type || t.type === f.type) &&
    (!f.q || (t.description + ' ' + (t.notes || '') + ' ' + t.who + ' ' + t.section).toLowerCase().includes(f.q.toLowerCase())));
  const groups = {}; list.forEach(t => (groups[t.date] ||= []).push(t));
  const days = Object.keys(groups).sort().reverse();
  const opt = (arr, cur, all) => `<option value="">${all}</option>` + arr.map(x => `<option ${x === cur ? 'selected' : ''}>${esc(x)}</option>`).join('');
  const sIn = sum(list.filter(t => t.kind === 'receita')), sOut = sum(list.filter(t => t.kind !== 'receita'));
  return `${periodBar()}
  <div class="pills"><select data-filter="section" aria-label="Secção">${opt(c.sections, f.section, 'Todas as secções')}</select>
    <select data-filter="type" aria-label="Tipo">${opt(c.types, f.type, 'Todos os tipos')}</select></div>
  ${nRev ? `<button type="button" class="reviewbar ${f.review ? 'on' : ''}" data-act="review">${ic('zap')}<span><b>${nRev}</b> do Apple Pay por rever${f.review ? ' — a mostrar só estes' : ''}</span></button>` : ''}
  <div class="sumline"><span>${list.length} movimento${list.length === 1 ? '' : 's'}</span><span><b class="neg">−${eur(sOut)}</b> <b class="pos">+${eur(sIn)}</b></span></div>
  ${days.length ? days.map(d => {
    const net = sum(groups[d].filter(t => t.kind === 'receita')) - sum(groups[d].filter(t => t.kind !== 'receita'));
    return `<div class="day-h"><span>${dayLabel(d)}</span><span class="${net > 0 ? 'pos' : ''}">${signedEur(net)}</span></div><div class="card list">${groups[d].map(txRow).join('')}</div>`;
  }).join('') : empty('inbox', tx.length ? 'Nada encontrado' : 'Sem movimentos', tx.length ? 'Tenta limpar a pesquisa ou os filtros.' : 'Carrega no + para adicionar o primeiro.')}`;
}

function viewFixasInner() {
  const rec = state.config.recurring;
  const out = sum(rec.filter(r => r.kind !== 'receita')), inn = sum(rec.filter(r => r.kind === 'receita'));
  return `<section class="card"><div class="row between">
      <div><div class="k">Despesas fixas / mês</div><div class="big">${eur(out)}</div>${inn ? `<div class="small muted">Receitas fixas: <span class="pos">${eur(inn)}</span></div>` : ''}<div class="small muted">Entram sozinhas no dia</div></div>
      <button class="btn primary" data-act="addrec">${ic('plus')} Nova</button></div></section>
    ${rec.length ? `<div class="card list">${rec.map(r => `<button type="button" class="tx" data-editrec="${esc(r.id)}">
      <span class="tico day" style="--c:${colorOf(r.section)}"><b>${String(r.day).padStart(2, '0')}</b><small>dia</small></span>
      <span class="tmain"><span class="t">${esc(r.description)}</span><span class="tmeta">${esc(r.section)}${r.who ? ' · ' + esc(r.who) : ''}</span></span>
      <span class="amt ${r.kind === 'receita' ? 'pos' : ''}">${r.kind === 'receita' ? '+' : '−'}${money(r.amount, r.currency)}${(r.currency || 'EUR') !== viewCur() ? `<small class="conv">≈ ${eur(conv(r))}</small>` : ''}</span></button>`).join('')}</div>`
      : empty('repeat', 'Ainda não há fixas', 'Adiciona a renda, internet, salário… e entram sozinhas todos os meses, no dia.')}`;
}



// ---------- Trading 212 (só leitura, através do nosso Worker) ----------
const T212_URL = 'https://financas-t212.tomasngomes23.workers.dev/';
const T212_REPO = 'tomasngomes23-glitch/financas-dados'; // o Worker só responde a quem tem este repo
let t212Busy = false;
async function loadT212() {
  if (!S || S.repo.toLowerCase() !== T212_REPO || t212Busy) return;
  t212Busy = true;
  try {
    const r = await fetch(T212_URL, { headers: { Authorization: `Bearer ${S.token}` } });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || 'Erro ' + r.status);
    const s = j.summary || {}, c = s.cash || {}, i = s.investments || {};
    const n = v => +v || 0;
    state.t212 = { at: j.at, currency: s.currency || 'EUR', cash: n(c.availableToTrade) + n(c.inPies) + n(c.reservedForOrders),
      invested: n(i.currentValue), cost: n(i.totalCost), pl: n(i.unrealizedProfitLoss),
      history: j.history || [], positions: (j.positions || []).map(p => ({ ticker: p.instrument?.ticker || p.ticker, cost: n(p.walletImpact?.totalCost), name: p.instrument?.name || p.instrument?.ticker || p.ticker || '?', qty: n(p.quantity),
        value: n(p.walletImpact?.currentValue), pl: n(p.walletImpact?.unrealizedProfitLoss), currency: p.walletImpact?.currency || s.currency || 'EUR' })).sort((a, b) => b.value - a.value) };
    state.t212.total = state.t212.cash + state.t212.invested;
  } catch (e) { console.error(e); state.t212 = { ...(state.t212 || {}), error: e.message || 'Sem ligação' }; }
  finally { t212Busy = false; render(); }
}
const t212Pl = (pl, cur) => `<small class="conv ${pl >= 0 ? 'pos' : 'neg'}">${pl >= 0 ? '+' : '−'}${money(Math.abs(pl), cur)}</small>`;
const hasT212 = () => !!S && S.repo.toLowerCase() === T212_REPO;
const accTabs = () => hasT212() ? `<div class="h-modes three two" role="tablist">${[['cash', 'wallet', 'À ordem'], ['inv', 'chart', 'Investimentos']].map(([k, i, l]) => `<button type="button" class="${(state.accTab || 'cash') === k ? 'on' : ''}" data-acctab="${k}" aria-pressed="${(state.accTab || 'cash') === k}">${ic(i)} ${l}</button>`).join('')}</div>` : '';
// ponto de comparação das 24h: o último com pelo menos 24h; enquanto não houver, o mais antigo (com 1h ou mais)
function dayRef(hist, now) {
  const ref = [...hist].reverse().find(h => now - Date.parse(h.t) >= 24 * 36e5);
  if (ref) return { ref, label: 'Últimas 24h' };
  const first = hist[0];
  if (first && now - Date.parse(first.t) >= 36e5) return { ref: first, label: 'Desde as ' + new Date(first.t).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' }) };
  return null;
}
// variação do preço × quantidade atual, para compras e depósitos não contarem como ganho
function dayChange(p, ref) {
  const was = ref?.p?.[p.ticker];
  return was && was[1] > 0 && p.qty > 0 ? (p.value / p.qty - was[0] / was[1]) * p.qty : null;
}
const INV_RANGES = [['d', '24h', 1], ['w', '1S', 7], ['m', '1M', 31], ['all', 'Tudo', 36500]];
function invChart(t, v) {
  const key = state.invRange || 'm', days = INV_RANGES.find(r => r[0] === key)[2], now = Date.parse(t.at);
  const pts = [...t.history.map(h => ({ t: Date.parse(h.t), v: h.v, c: h.c })).filter(h => h.t < now), { t: now, v: t.invested, c: t.cost }].filter(h => now - h.t <= days * 864e5);
  const tabs = `<div class="h-modes">${INV_RANGES.map(([k, l]) => `<button type="button" class="${k === key ? 'on' : ''}" data-invr="${k}" aria-pressed="${k === key}">${l}</button>`).join('')}</div>`;
  let body = '<p class="hint">O gráfico começa a desenhar-se a partir de agora, com um ponto por hora.</p>';
  if (pts.length > 1) {
    const all = pts.flatMap(h => [h.v, h.c]), lo = Math.min(...all), span = (Math.max(...all) - lo) || 1, from = pts[0].t, dur = (now - from) || 1;
    const line = k => pts.map((h, i) => `${i ? 'L' : 'M'}${((h.t - from) / dur * 100).toFixed(2)},${(94 - (h[k] - lo) / span * 88).toFixed(2)}`).join(' ');
    const when = ms => new Date(ms).toLocaleString('pt-PT', days <= 1 ? { hour: '2-digit', minute: '2-digit' } : { day: 'numeric', month: 'short' });
    body = `<div class="chart"><svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="Evolução do valor investido">
        <path d="${line('c')}" class="cost" vector-effect="non-scaling-stroke"/><path d="${line('v')}" class="ln" vector-effect="non-scaling-stroke"/></svg></div>
      <div class="axis"><span>${when(from)}</span><span>${when(now)}</span></div>
      <div class="cal-legend"><span><i style="--c:var(--primary)"></i>Valor ${eur(v(t.invested))}</span><span><i style="--c:var(--muted)"></i>Investido ${eur(v(t.cost))}</span></div>`;
  }
  return `<section class="card evo"><div class="card-h"><h2>Evolução</h2></div>${tabs}${body}</section>`;
}
function viewInvest() {
  const t = state.t212;
  if (!t) loadT212();
  if (!t || t.total == null) return t?.error ? empty('chart', 'Sem ligação ao Trading 212', esc(t.error) + ' — carrega em atualizar.') : skeleton();
  const v = n => convert(n, t.currency, viewCur());
  const sign = (n, cur) => `${n >= 0 ? '+' : '−'}${money(Math.abs(n), cur)}`;
  const cls = n => n >= 0 ? 'pos' : 'neg';
  const pct = (gain, base) => base > 0 ? ` (${gain >= 0 ? '+' : '−'}${Math.abs(gain / base * 100).toLocaleString('pt-PT', { maximumFractionDigits: 2 })}%)` : '';
  const stat = (label, value, c = '', wide = '') => `<div class="lstat ${wide}"><small>${label}</small><b class="${c}">${value}</b></div>`;
  const now = Date.parse(t.at), day = dayRef(t.history, now);
  const changes = t.positions.map(p => day ? dayChange(p, day.ref) : null);
  const known = changes.filter(x => x != null), dayTotal = known.reduce((a, x) => a + x, 0);
  const time = new Date(t.at).toLocaleTimeString('pt-PT', { hour: '2-digit', minute: '2-digit' });
  return `<section class="hero">${heroLabel('Trading 212')}<div class="hero-v" data-v="${v(t.total)}">${bigMoney(v(t.total))}</div>
      <div class="h-sub">${t.error ? 'Sem ligação, dados das' : 'Atualizado às'} ${time}</div></section>
    <div class="lgrid">
      ${stat('Total investido', eur(v(t.cost)))}${stat('Vale agora', eur(v(t.invested)))}
      ${stat('Ganho / perda total', sign(v(t.pl), viewCur()) + `<em>${pct(t.pl, t.cost)}</em>`, cls(t.pl))}
      ${stat(day?.label || 'Últimas 24h', known.length ? sign(v(dayTotal), viewCur()) + `<em>${pct(dayTotal, t.invested - dayTotal)}</em>` : 'A recolher…', known.length ? cls(dayTotal) : '')}
      ${stat('Dinheiro livre (por investir)', eur(v(t.cash)), '', 'wide')}</div>
    ${invChart(t, v)}
    ${t.positions.length ? `<div class="card list accs inv">${t.positions.map((p, i) => `<div class="tx">${bankLogo(p.name)}
      <span class="tmain"><span class="t">${esc(p.name)}</span><span class="tmeta">Investido ${money(p.cost, p.currency)}</span><span class="tmeta">${p.qty.toLocaleString('pt-PT', { maximumFractionDigits: 4 })} un. · ${t.invested > 0 ? Math.round(p.value / t.invested * 100) : 0}% do total</span></span>
      <span class="amt">${money(p.value, p.currency)}<small class="conv ${cls(p.pl)}">${sign(p.pl, p.currency)}${pct(p.pl, p.cost)}</small><small class="conv">${changes[i] == null ? '' : (day.label === 'Últimas 24h' ? '24h ' : 'hoje ') + `<span class="${cls(changes[i])}">${sign(changes[i], p.currency)}</span>`}</small></span></div>`).join('')}</div>` : empty('chart', 'Sem posições', 'Ainda não há ações nem ETF nesta conta.')}
    <p class="fine">Só leitura. Os valores vêm do Trading 212.</p>`;
}

// ---------- Contas e transferências ----------
const LSA = 'financas.lastacc';
const lastAcc = () => { const l = localStorage.getItem(LSA); return state.config.accounts.some(a => a.id === l) ? l : ''; };
const accById = id => state.config.accounts.find(a => a.id === id);
const matchAccount = card => { const k = String(card || '').trim().toLowerCase(); if (!k) return ''; return state.config.accounts.find(a => a.name.toLowerCase() === k || k.includes(a.name.toLowerCase()))?.id || ''; };
const round2 = n => Math.round(n * 100) / 100;
async function loadTransfers() { const r = await readFile('transfers.json'); state.transfers = r?.data?.items || []; }
// movimentos ligados à conta desde a data de acerto (inclusive) até hoje; assume os meses já carregados
function movesFor(a) {
  const td = todayStr(), ok = d => d >= a.openDate && d <= td;
  let b = 0;
  periodMonths({ from: a.openDate, to: td }).flatMap(m => state.months[m] || []).forEach(t => { if (t.account === a.id && ok(t.date)) b += (t.kind === 'receita' ? 1 : -1) * convert(+t.amount || 0, t.currency, a.currency); });
  (state.transfers || []).forEach(x => { if (!ok(x.date)) return; if (x.from === a.id) b -= +x.amount || 0; if (x.to === a.id) b += +x.toAmount || 0; });
  return b;
}
function accBal(a) { // null enquanto faltam meses (e pede-os)
  const miss = periodMonths({ from: a.openDate, to: todayStr() }).filter(m => !state.months[m]);
  if (miss.length) { prefetch(miss); return null; }
  return round2((+a.opening || 0) + movesFor(a));
}
// logos: ícones de marca (Simple Icons, CC0) sobre a cor da marca; Nordea e CGD são crachás simples
const BANKS = {"trading212":{"k":["trading 212","trading212"],"bg":"#00a7e1","fg":"#fff","t":"212"},"revolut":{"k":["revolut"],"c":"#5b6574","bg":"#0b0d10","fg":"#fff","d":"M20.9133 6.9566C20.9133 3.1208 17.7898 0 13.9503 0H2.424v3.8605h10.9782c1.7376 0 3.177 1.3651 3.2087 3.043.016.84-.2994 1.633-.8878 2.2324-.5886.5998-1.375.9303-2.2144.9303H9.2322a.2756.2756 0 0 0-.2755.2752v3.431c0 .0585.018.1142.052.1612L16.2646 24h5.3114l-7.2727-10.094c3.6625-.1838 6.61-3.2612 6.61-6.9494zM6.8943 5.9229H2.424V24h4.4704z"},"wise":{"k":["wise","transferwise"],"bg":"#9fe870","fg":"#163300","d":"M6.488 7.469 0 15.05h11.585l1.301-3.576H7.922l3.033-3.507.01-.092L8.993 4.48h8.873l-6.878 18.925h4.706L24 .595H2.543l3.945 6.874Z"},"n26":{"k":["n26"],"bg":"#36a18b","fg":"#fff","d":"M0 3.803v1.195h7.436V3.803H0zM12.69 7.29c-2.034 0-3.038 1.252-3.038 2.684 0 .234.027.468.092.728l1.393.135a3.697 3.697 0 0 1-.09-.793c0-1.072.71-1.586 1.598-1.586.866 0 1.507.485 1.507 1.652 0 1.186-.58 1.995-1.464 2.88-.925.923-2.4 2.027-3.112 2.534v1.092h6.135v-1.195h-4.168c.695-.48 1.69-1.279 2.133-1.72.502-.503 1.931-1.794 1.931-3.636 0-1.903-1.24-2.775-2.918-2.775zm8.34 0c-1.976 0-3.454 1.517-3.454 4.916 0 3.017 1.233 4.508 3.356 4.508 1.754 0 3.068-1.198 3.068-3.172 0-1.542-.823-3.066-2.793-3.066-1.1 0-1.884.51-2.281 1.263 0-1.78.62-3.33 2.094-3.33.937 0 1.309.538 1.507 1.422l1.366-.271c-.321-1.527-1.292-2.27-2.864-2.27zM.075 7.389v9.228h1.33v-6.312c0-.56-.013-.898-.039-1.223h.026c.136.372.298.699.539 1.123l3.732 6.412h1.69V7.39H6.04v6.31c0 .56.013.898.04 1.223h-.028a7.252 7.252 0 0 0-.537-1.123L1.783 7.389H.076zm20.817 4.185c1.114 0 1.744.822 1.744 1.992 0 1.256-.717 2.034-1.701 2.034-1.09 0-1.843-1.001-1.973-2.329.33-1.133 1.063-1.697 1.93-1.697zM0 19.008v1.19h7.436v-1.19H0z"},"paypal":{"k":["paypal"],"bg":"#003087","fg":"#fff","d":"M15.607 4.653H8.941L6.645 19.251H1.82L4.862 0h7.995c3.754 0 6.375 2.294 6.473 5.513-.648-.478-2.105-.86-3.722-.86m6.57 5.546c0 3.41-3.01 6.853-6.958 6.853h-2.493L11.595 24H6.74l1.845-11.538h3.592c4.208 0 7.346-3.634 7.153-6.949a5.24 5.24 0 0 1 2.848 4.686M9.653 5.546h6.408c.907 0 1.942.222 2.363.541-.195 2.741-2.655 5.483-6.441 5.483H8.714Z"},"monzo":{"k":["monzo"],"bg":"#14233c","fg":"#ff4f40","d":"M4.244 1.174a.443.443 0 00-.271.13l-3.97 3.97-.001.001c3.884 3.882 8.093 8.092 11.748 11.748v-8.57L4.602 1.305a.443.443 0 00-.358-.131zm15.483 0a.443.443 0 00-.329.13L12.25 8.456v8.568L24 5.275c-1.316-1.322-2.647-2.648-3.97-3.97a.443.443 0 00-.301-.131zM0 5.979l.002 10.955c0 .294.118.577.326.785l4.973 4.976c.28.282.76.083.758-.314V12.037zm23.998.003l-6.06 6.061v10.338c-.004.399.48.6.76.314l4.974-4.976c.208-.208.326-.49.326-.785z"},"klarna":{"k":["klarna"],"bg":"#ffb3c7","fg":"#0b051d","d":"M4.592 2v20H0V2h4.592zm11.46 0c0 4.194-1.583 8.105-4.415 11.068l-.278.283L17.702 22h-5.668l-6.893-9.4 1.779-1.332c2.858-2.14 4.535-5.378 4.637-8.924L11.562 2h4.49zM21.5 17a2.5 2.5 0 110 5 2.5 2.5 0 010-5z"},"nubank":{"k":["nubank"],"bg":"#820ad1","fg":"#fff","d":"M7.2795 5.4336c-1.1815 0-2.1846.4628-2.9432 1.252h-.002c-.0541-.0022-.1074-.002-.162-.002-1.5436 0-2.9925.8835-3.699 2.2559-.3088.5996-.4234 1.2442-.459 1.9003-.0321.589 0 1.1863 0 1.7696v5.6523H3.184s.0022-2.784 0-5.1777c-.0014-1.6112-.0118-3.0471 0-3.3418.056-1.3937.4372-2.3053 1.1484-3.0508 2.3585.0018 3.8852 1.6091 3.9705 4.168.0196.5874.0254 3.7304.0254 3.7304v3.672h3.1678v-4.965c0-1.5007.0127-2.8006-.0918-3.6952-.292-2.5-1.821-4.168-4.1248-4.168zm8.3903.3008l-3.166.0039v4.9648c0 1.5009-.0127 2.8007.0919 3.6953.2921 2.5001 1.821 4.168 4.1248 4.168 1.1815 0 2.1846-.4628 2.9432-1.252.0003-.0003.0016.0004.002 0 .0542.0023.1093.002.164.002 1.5435 0 2.9905-.8835 3.6971-2.2558.3088-.5997.4233-1.2442.459-1.9004.032-.5889 0-1.1862 0-1.7695V5.7383H20.816s-.0022 2.784 0 5.1777c.0015 1.6113.0119 3.047 0 3.3418-.056 1.3935-.4372 2.3053-1.1483 3.0508-2.3586-.0018-3.8853-1.6091-3.9706-4.168-.0196-.5874-.0273-2.0437-.0273-3.7324Z"},"caixabank":{"k":["caixabank"],"bg":"#007eae","fg":"#fff","d":"M4.938 16c.183 0 .315.13.487.1.239.09.212.383.462.455.19.384.312.797.419 1.21-.077.244.129.384.056.608l.072.04a1.8 1.8 0 0 1-.114.716c.038.426-.17.78-.353 1.14-.13.083-.19.314-.372.273-.323.102-.353.584-.748.524-.25.189-.596.083-.895.09-.176-.09-.419-.067-.536-.22a3.3 3.3 0 0 1-.84-.57c-.102-.22-.333-.318-.363-.57.09-.302-.1-.576-.02-.88l-.06-.504.19-.87c.326-.171.235-.561.558-.683.2-.467.683-.566 1.059-.797.14-.03.311.05.422-.08.205-.03.394.179.577.018m1.496-3.682c.202.14.19.422.372.566l.092.622-.456.669c-.573.303-1.431.433-1.967-.054-.304-.269-.383-.664-.304-1.059l.213-.573c.122-.084.28-.103.365-.243.28-.182.645-.14.967-.213.244.08.607-.05.718.282zm14.967-9.766c-.084 1.424-1.253 2.38-1.868 3.584-.266.714-.89 1.14-1.33 1.784-.405.418-.796.87-1.134 1.334.06.333.418.424.618.667.456.27.502.786.896 1.102.232 0 .232.341.487.3.535.577.967 1.173 1.412 1.795a1.3 1.3 0 0 0 .37.607c.355.514.647 1.064 1.01 1.584.055.585.549.979.7 1.526.22.292.312.635.513.926.316.684.524 1.406.9 2.062.069.152-.023.3-.103.41-.14.114-.25-.091-.414-.06a14 14 0 0 1-2.38-1.2c-.79-.638-1.656-1.09-2.43-1.758-.304-.076-.428-.433-.71-.574-.747-.462-1.344-1.131-2.1-1.563-.341-.266-.683-.518-1.028-.79-.266-.027-.354-.331-.607-.422-.563-.342-1.08-.82-1.656-1.14-.05.077 0 .203-.05.282-.383.373-.28.949-.554 1.364-.01.595-.425 1.028-.596 1.556-.475.846-.888 1.712-1.382 2.55-.657.87-1.01 1.919-1.937 2.614-.205.253-.436.383-.686.546-.114-.03-.274-.012-.304-.152-.114-.212.03-.532-.121-.725.132-.297.05-.627.113-.95l-.053-.14c.01-.444.23-.82.14-1.272a3 3 0 0 0 .206-.91 5 5 0 0 0 .303-1.212 1.5 1.5 0 0 0 .153-.836c.098-.265.117-.576.39-.77.039-.17 0-.342.03-.524.27-.827.608-1.625.817-2.471 0-.061-.06-.08-.103-.092-.596-.03-1.15.092-1.705-.06a14 14 0 0 1-2.695-.311c-.348-.07-.774-.027-1.097-.23-.209.009-.452.05-.653-.063-.418-.2-.919-.167-1.329-.391-.315.038-.54-.16-.82-.19-.274.019-.425-.212-.615-.364v-.092c.5-.683 1.31-.876 2.038-1.139.714-.224 1.511-.243 2.26-.395.475-.08.987.05 1.465-.03.858.02 1.682.16 2.532.182.282.038.544.172.828.16l-.01-.122-.8-1.09c-.302-.705-.857-1.302-1.046-2.05-.182-.219-.012-.553-.152-.796-.011-.11.075-.19.13-.282.17-.068.363.05.535-.06.515.12.986.303 1.503.405.53.21 1.078.422 1.556.776.593.425 1.31.698 1.773 1.351.125.114.316.133.475.091.14-.019.17-.19.303-.243.627-.39 1.334-.615 1.948-1.048.255-.25.657-.28.81-.627.189-.09.36-.212.565-.265.353-.247.707-.52 1.09-.72a1.1 1.1 0 0 0 .515-.244c.627-.342 1.284-.627 1.88-1.02.13-.355.524-.27.805-.355.14.034.334.012.395.19z"},"nordea":{"k":["nordea"],"bg":"#00005e","fg":"#fff","t":"N"},"cgd":{"k":["cgd","caixa geral"],"bg":"#0b5cad","fg":"#fff","t":"CGD"}};
const brandCol = n => { const b = bankOf(n); return b ? (b.c || b.bg) : colorOf(n); };
const bankOf = name => { const n = String(name || '').toLowerCase(); return Object.values(BANKS).find(b => b.k.some(k => n.includes(k))); };
function bankLogo(name, sm) {
  const b = bankOf(name), cls = 'logo' + (sm ? ' sm' : '');
  if (!b) return `<span class="${cls}" style="--bg:color-mix(in srgb,${colorOf(name)} 22%,transparent);--fg:color-mix(in srgb,${colorOf(name)} 85%,var(--text))">${esc(initial(name))}</span>`;
  return b.d ? `<span class="${cls}" style="--bg:${b.bg};--fg:${b.fg}"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="${b.d}"/></svg></span>`
    : `<span class="${cls} txt${b.t.length > 1 ? ' long' : ''}" style="--bg:${b.bg};--fg:${b.fg}">${b.t}</span>`;
}
const pickAcc = (name, cur, accs, none) => `<input type="hidden" name="${name}" value="${esc(cur)}"><div class="picks accp" data-pick="${name}">${none ? `<button type="button" data-val="" class="${!cur ? 'on' : ''}">Nenhuma</button>` : ''}${accs.map(a => `<button type="button" data-val="${esc(a.id)}" class="${a.id === cur ? 'on' : ''}" style="--c:${colorOf(a.name)}">${bankLogo(a.name, true)}${esc(a.name)}</button>`).join('')}</div>`;

function viewContas() {
  if (hasT212() && state.accTab === 'inv') return accTabs() + viewInvest();
  const c = state.config, accs = c.accounts;
  if (!accs.length) return accTabs() + `<section class="card">${empty('wallet', 'Ainda não tens contas', 'Adiciona cada conta (Nordea, Revolut, Caixa…) com o dinheiro que tens nela. Os movimentos ligados a uma conta atualizam o saldo.')}
    <button class="btn primary block lg" data-act="addacc">${ic('plus')} Adicionar conta</button></section>`;
  const bals = accs.map(accBal), ready = bals.every(b => b != null);
  const inView = accs.map((a, i) => bals[i] == null ? 0 : convert(bals[i], a.currency, viewCur()));
  const total = ready ? inView.reduce((t, v) => t + v, 0) : null;
  const pos = inView.reduce((t, v) => t + Math.max(v, 0), 0);
  if (hasT212() && !state.t212) loadT212();
  const tv = hasT212() && state.t212?.total != null ? convert(state.t212.total, state.t212.currency, viewCur()) : null;
  const share = i => pos > 0 ? Math.max(inView[i], 0) / pos * 100 : 0;
  const trs = [...(state.transfers || [])].sort((a, b) => (b.date + b.id).localeCompare(a.date + a.id)).slice(0, 8);
  const nm = id => accById(id)?.name || '(conta apagada)';
  const order = accs.map((a, i) => i).sort((x, y) => inView[y] - inView[x]);
  return `${accTabs()}<section class="hero">${heroLabel(hasT212() ? 'Total à ordem' : 'Total em contas')}<div class="hero-v ${total < 0 ? 'neg' : ''}" data-v="${total ?? 0}">${total == null ? '…' : bigMoney(total)}</div>
      <div class="h-sub">${accs.length} conta${accs.length > 1 ? 's' : ''}${new Set(accs.map(a => a.currency)).size > 1 ? ' · ' + [...new Set(accs.map(a => a.currency))].join(' + ') : ''}${total != null && tv != null ? ` · com investimentos: ${eur(total + tv)}` : ''}</div></section>
    <div class="qa"><button type="button" data-act="addtransfer"><span class="c">${ic('repeat')}</span>Transferir</button><button type="button" data-act="addacc"><span class="c">${ic('plus')}</span>Nova conta</button></div>
    ${ready && pos > 0 ? `<section class="card"><div class="card-h"><h2>Onde está o dinheiro</h2></div>
      <div class="dist" role="img" aria-label="Distribuição do dinheiro por conta">${order.filter(i => share(i) > 0).map(i => `<i style="--w:${share(i).toFixed(2)};--c:${brandCol(accs[i].name)}"></i>`).join('')}</div>
      <div class="dleg">${order.filter(i => share(i) > 0).map(i => `<span><i style="--c:${brandCol(accs[i].name)}"></i>${esc(accs[i].name)} <b>${Math.round(share(i))}%</b></span>`).join('')}</div></section>` : ''}
    <div class="card list accs">${accs.map((a, i) => `<button type="button" class="tx" data-editacc="${esc(a.id)}">
      ${bankLogo(a.name)}
      <span class="tmain"><span class="t">${esc(a.name)}</span><span class="tmeta">${esc(a.currency)}${ready && share(i) > 0 ? ' · ' + Math.round(share(i)) + '% do total' : ''}</span></span>
      <span class="amt ${bals[i] < 0 ? 'neg' : ''}">${bals[i] == null ? '…' : money(bals[i], a.currency)}${bals[i] != null && a.currency !== viewCur() ? `<small class="conv">≈ ${eur(inView[i])}</small>` : ''}</span></button>`).join('')}</div>
    ${trs.length ? `<div class="day-h"><span>Transferências</span><span></span></div><div class="card list">${trs.map(x => { const fa = accById(x.from), ta = accById(x.to); return `<button type="button" class="tx" data-edittr="${esc(x.id)}">
      <span class="logos2">${bankLogo(nm(x.from), true)}${bankLogo(nm(x.to), true)}</span>
      <span class="tmain"><span class="t">${esc(nm(x.from))} → ${esc(nm(x.to))}</span><span class="tmeta">${longDate(x.date)}${x.note ? ' · ' + esc(x.note) : ''}</span></span>
      <span class="amt">${money(x.amount, fa?.currency)}${fa && ta && fa.currency !== ta.currency ? `<small class="conv">→ ${money(x.toAmount, ta.currency)}</small>` : ''}</span></button>`; }).join('')}</div>` : ''}`;
}
function accForm(a) {
  const c = state.config, isNew = !a;
  let bal = '';
  if (!isNew) { bal = accBal(a); if (bal == null) return toast('A carregar os movimentos… tenta outra vez num segundo'); }
  a = a || { name: '', currency: c.currencies.includes('EUR') ? 'EUR' : c.currencies[0] };
  modal(`<form data-form="acc">${sheetHead(isNew ? 'Nova conta' : 'Editar conta')}
    <label for="a-n">Nome</label><input id="a-n" name="name" value="${esc(a.name)}" placeholder="Nordea, Revolut, Caixa…" required>
    <label>Moeda</label>${pick('currency', [...new Set([...c.currencies, 'SEK', 'EUR', a.currency])], a.currency)}
    <label>${isNew ? 'Dinheiro que tens agora nesta conta' : 'Saldo atual (corrige se não bater com o banco)'}</label>
    <div class="amount-wrap"><span class="cursym">${sym(a.currency)}</span><input class="amount" name="balance" inputmode="decimal" placeholder="0,00" value="${bal}" required aria-label="Saldo"></div>
    <p class="hint">Os movimentos ligados a esta conta (e as transferências) passam a atualizar o saldo a partir de hoje.</p>
    <input type="hidden" name="id" value="${a.id || ''}"><input type="hidden" name="was" value="${bal}"><input type="hidden" name="wascur" value="${esc(a.currency)}">
    <div class="sheet-actions">${isNew ? '' : `<button type="button" class="btn danger" data-act="delacc" aria-label="Apagar conta">${ic('trash')}</button>`}
      <button class="btn primary lg grow">${ic('save')} Guardar</button></div></form>`);
}
async function saveAcc(f) {
  const name = f.name.value.trim(), cur = f.currency.value, id = f.id.value || uid();
  if (!name) return toast('Dá um nome à conta', true);
  if (f.balance.value.trim() === '') return toast('Indica o saldo', true);
  if (state.config.accounts.some(x => x.id !== id && x.name.toLowerCase() === name.toLowerCase())) return toast('Já existe uma conta com esse nome', true);
  const typed = parseAmount(f.balance.value), isNew = !f.id.value;
  const unchanged = !isNew && cur === f.wascur.value && Math.abs(typed - parseAmount(f.was.value)) < 0.005;
  $('#dlg')?.close();
  await run(async () => {
    const patch = { id, name, currency: cur }, td = todayStr();
    if (!unchanged) { // o valor escrito é a realidade de agora; os movimentos de hoje já lá estão incluídos
      await loadMonth(td.slice(0, 7));
      patch.openDate = td; patch.opening = round2(typed - movesFor({ id, currency: cur, openDate: td }));
    }
    await mutateConfig(c => {
      c.accounts ||= []; const i = c.accounts.findIndex(x => x.id === id);
      i >= 0 ? c.accounts[i] = { ...c.accounts[i], ...patch } : c.accounts.push(patch);
      if (!c.currencies.includes(cur)) c.currencies.push(cur);
    }, `conta ${name}`);
  }, 'Guardado ✓');
}
function transferForm(t) {
  const accs = state.config.accounts;
  if (accs.length < 2) return toast('Precisas de pelo menos 2 contas — adiciona-as no separador Contas', true);
  const isNew = !t;
  t = t || { from: accs[0].id, to: accs[1].id, amount: '', toAmount: '', date: todayStr(), note: '' };
  const fa = accById(t.from) || accs[0], ta = accById(t.to) || accs[1], diff = fa.currency !== ta.currency;
  modal(`<form data-form="transfer"${isNew ? '' : ' data-manual="1"'}>${sheetHead(isNew ? 'Nova transferência' : 'Editar transferência')}
    ${segKind('transferencia', true)}
    <label>Da conta</label>${pickAcc('from', t.from, accs)}
    <label>Para a conta</label>${pickAcc('to', t.to, accs)}
    <div class="amount-wrap"><span class="cursym" data-sf>${sym(fa.currency)}</span><input class="amount" name="amount" inputmode="decimal" placeholder="0,00" value="${t.amount}" required ${isNew ? 'autofocus' : ''} aria-label="Valor"></div>
    <div data-toamt ${diff ? '' : 'hidden'}><label>Valor que chega, em <span data-tc>${esc(ta.currency)}</span></label><input name="toAmount" inputmode="decimal" value="${diff ? t.toAmount : ''}" placeholder="Calculado ao câmbio atual (podes corrigir)"></div>
    <label for="x-d">Data</label><input id="x-d" type="date" name="date" value="${t.date}" required>
    <label for="x-n">Nota</label><input id="x-n" name="note" value="${esc(t.note || '')}" placeholder="Opcional">
    <input type="hidden" name="id" value="${t.id || ''}">
    <div class="sheet-actions">${isNew ? '' : `<button type="button" class="btn danger" data-act="deltr" aria-label="Apagar">${ic('trash')}</button>`}
      <button class="btn primary lg grow">${ic('save')} Guardar</button></div></form>`);
}
function syncTransfer(f) {
  const fa = accById(f.from.value), ta = accById(f.to.value); if (!fa || !ta) return;
  const diff = fa.currency !== ta.currency, box = f.querySelector('[data-toamt]');
  f.querySelector('[data-sf]').textContent = sym(fa.currency); f.querySelector('[data-tc]').textContent = ta.currency; box.hidden = !diff;
  if (diff && f.dataset.manual !== '1') { const v = parseAmount(f.amount.value); f.toAmount.value = v ? round2(convert(v, fa.currency, ta.currency)) : ''; }
}
document.addEventListener('input', e => {
  const f = e.target.closest?.('form[data-form="transfer"]'); if (!f) return;
  if (e.target.name === 'toAmount') f.dataset.manual = e.target.value.trim() ? '1' : '';
  if (e.target.name === 'amount') syncTransfer(f);
});
async function saveTransfer(f) {
  const from = f.from.value, to = f.to.value, fa = accById(from), ta = accById(to), amount = Math.abs(parseAmount(f.amount.value));
  if (from === to) return toast('Escolhe duas contas diferentes', true);
  if (!amount) return toast('Valor inválido', true);
  const toAmount = fa.currency === ta.currency ? amount : (Math.abs(parseAmount(f.toAmount.value)) || round2(convert(amount, fa.currency, ta.currency)));
  const tr = { id: f.id.value || uid(), date: f.date.value, from, to, amount, toAmount, note: f.note.value.trim(), who: S.who };
  $('#dlg')?.close();
  await run(async () => {
    const d = await mutate('transfers.json', { items: [] }, d => { d.items ||= []; const i = d.items.findIndex(x => x.id === tr.id); i >= 0 ? d.items[i] = tr : d.items.push(tr); d.items.sort((a, b) => (a.date + a.id).localeCompare(b.date + b.id)); }, `transferência ${fa.name} → ${ta.name} ${amount}`);
    state.transfers = d.items;
  }, 'Transferido ✓');
}

// ---------- Casa: empréstimo ----------
const money0 = (n, cur) => new Intl.NumberFormat('pt-PT', { style: 'currency', currency: cur || 'SEK', maximumFractionDigits: 0 }).format(n || 0);
const numOrNull = v => (v === '' || v == null || isNaN(+v)) ? null : +v;
const longDate = d => pd(d).toLocaleDateString('pt-PT', { day: 'numeric', month: 'short', year: 'numeric' });
function loanPoints(l) {
  const es = [...(l.entries || [])].sort((a, b) => a.date.localeCompare(b.date));
  const P = +l.principal, bal = e => e.amortized != null && e.amortized !== '' ? Math.max(0, P - +e.amortized) : +e.balance;
  return [{ date: l.start, balance: P }, ...es.map(e => ({ id: e.id, date: e.date, balance: bal(e), rate: e.rate }))];
}
function viewCasa() {
  const l = state.config.loan;
  if (!l) return `<section class="card">${empty('home', 'Empréstimo da casa', 'Regista o valor inicial e vai atualizando quanto já amortizaste. O que falta pagar calcula-se sozinho.')}
    <button class="btn primary block lg" data-act="setloan">${ic('plus')} Configurar empréstimo</button></section>`;
  const cur = l.currency || 'SEK', td = todayStr(), pts = loanPoints(l), last = pts.at(-1), bal = last.balance, P = +l.principal;
  const paid = P - bal, pct = P ? Math.max(0, Math.min(100, paid / P * 100)) : 0;
  const yStart = td.slice(0, 4) + '-01-01', atYear = [...pts].reverse().find(p => p.date <= yStart) || pts[0], paidYear = atYear.balance - bal;
  const rate = numOrNull([...pts].reverse().find(p => numOrNull(p.rate) != null)?.rate) ?? numOrNull(l.rate);
  const interest = rate != null ? bal * rate / 100 / 12 : null, pmt = numOrNull(l.payment);
  const months = (pd(last.date) - pd(l.start)) / 864e5 / 30.4375, avg = months >= 1 && paid > 0 ? paid / months : null;
  // quanto falta: com prestação+taxa usa a fórmula de um empréstimo normal; senão o ritmo médio
  let n = null, basis = '';
  const r = rate != null ? rate / 100 / 12 : 0;
  if (bal <= 0) n = 0;
  else if (pmt && r && pmt > bal * r) { n = -Math.log(1 - r * bal / pmt) / Math.log(1 + r); basis = `com a prestação de ${money0(pmt, cur)}`; }
  else if (pmt && !r) { n = bal / pmt; basis = `com a prestação de ${money0(pmt, cur)}`; }
  else if (avg) { n = bal / avg; basis = 'ao ritmo médio até agora'; }
  const end = n != null ? (() => { const d = new Date(); d.setMonth(d.getMonth() + Math.round(n)); return d.getFullYear(); })() : null;
  const left = n == null ? '' : n < 1 ? 'menos de 1 mês' : n >= 24 ? `${Math.round(n / 12)} anos` : `${Math.round(n)} meses`;
  const other = cur !== viewCur() ? `<div class="lsub">≈ ${eur(convert(bal, cur, viewCur()))}</div>` : '';
  // gráfico só faz sentido com pelo menos 3 pontos
  let chart = '';
  const line = pts.length > 2 ? [...pts, ...(td > last.date ? [{ date: td, balance: bal, synth: 1 }] : [])] : [];
  if (line.length > 2) {
    const t0 = pd(line[0].date).getTime(), span = (pd(line.at(-1).date).getTime() - t0) || 1, mx = Math.max(...line.map(p => p.balance), 1), mn = Math.min(...line.map(p => p.balance)), lo = Math.max(0, mn - (mx - mn) * .2), rg = (mx - lo) || 1;
    const xy = p => [(pd(p.date).getTime() - t0) / span * 100, 8 + (1 - (p.balance - lo) / rg) * 84];
    const path = line.map((p, i) => { const [x, y] = xy(p); return (i ? 'L' : 'M') + x.toFixed(2) + ',' + y.toFixed(2); }).join(' ');
    const dotsHtml = line.length <= 30 ? pts.map(p => { const [x, y] = xy(p); return `<i class="pt" style="left:${x}%;top:${y}%"></i>`; }).join('') : '';
    chart = `<section class="card"><div class="card-h"><h2>A dívida a descer</h2></div><div class="lchart"><svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="Evolução do capital em dívida"><defs><linearGradient id="lg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" style="stop-color:var(--primary)" stop-opacity=".22"/><stop offset="1" style="stop-color:var(--primary)" stop-opacity="0"/></linearGradient></defs>
      <path d="${path} L100,100 L0,100Z" fill="url(#lg)"/><path d="${path}" class="ln" vector-effect="non-scaling-stroke"/></svg>${dotsHtml}</div>
      <div class="axis"><span>${longDate(line[0].date)}</span><span>Hoje</span></div></section>`;
  }
  const rows = pts.slice(1).map((p, i) => ({ ...p, prev: pts[i].balance })).reverse();
  // o que sai por mês, partido em juros e abate à dívida
  const abate = pmt && interest != null ? Math.max(pmt - interest, 0) : avg;
  const month = interest != null && abate != null ? interest + abate : null;
  const row = (dot, label, hint, value) => `<div class="hrow"><i style="--c:${dot}"></i><span><b>${label}</b><small>${hint}</small></span><strong>${value}</strong></div>`;
  return `<section class="lhero"><div class="k">${esc(l.name)} · falta pagar</div><div class="lbig">${money0(bal, cur).replace(/\s?[A-Z]{3}$|\s?[^\d\s.,]+$/, m => `<small>${m.trim()}</small>`).replace('<small>', ' <small>')}</div>${other}</section>
    <section class="card lprogress">
      <div class="lp-top"><span>Já pagaste <b>${money0(paid, cur)}</b></span></div>
      <div class="lprog" role="img" aria-label="${Math.round(pct)}% pago"><i style="width:${Math.max(pct, 1.2)}%"></i></div>
      <p class="hint">${pct.toFixed(1).replace('.', ',')}% de ${money0(P, cur)}${paidYear > 0 && l.start.slice(0, 4) < td.slice(0, 4) ? ` · ${money0(paidYear, cur)} este ano` : ''}</p>
    </section>
    ${month != null ? `<section class="card"><div class="card-h"><h2>Por mês</h2><b class="htotal">≈ ${money0(month, cur)}</b></div>
      <div class="hsplit" aria-hidden="true"><i style="flex:${interest};background:var(--out)"></i><i style="flex:${abate};background:var(--in)"></i></div>
      ${row('var(--out)', 'Juros', `para o banco · taxa de ${String(rate).replace('.', ',')}%`, money0(interest, cur))}
      ${row('var(--in)', 'Abate à dívida', pmt ? 'o que baixa o que deves' : 'média desde o início', money0(abate, cur))}</section>` : ''}
    ${end != null ? `<section class="card hend">${n === 0 ? '<b>Casa paga 🎉</b>' : `<small>A este ritmo acabas de pagar em</small><b>${end}</b><small>daqui a ${left}</small>`}</section>` : ''}
    ${chart}
    <div class="lbtns"><button class="btn primary block lg" data-act="addentry">${ic('plus')} Atualizar o que já paguei</button><button class="btn block" data-act="setloan">${ic('sliders')} Editar empréstimo</button></div>
    ${rows.length ? `<div class="day-h"><span>Histórico</span><span></span></div><div class="card list">${rows.map(p => { const d = p.prev - p.balance, am = P - p.balance; return `<button type="button" class="tx" data-editentry="${esc(p.id)}">
      <span class="tico" style="--c:var(--primary)">${ic('home')}</span>
      <span class="tmain"><span class="t">${money0(am, cur)} amortizado</span><span class="tmeta">${longDate(p.date)} · em dívida ${money0(p.balance, cur)}${numOrNull(p.rate) != null ? ' · ' + String(p.rate).replace('.', ',') + '%' : ''}</span></span>
      <span class="amt">${d ? `<small class="conv ${d > 0 ? 'pos' : 'neg'}">${d > 0 ? '+ ' : '− '}${money0(Math.abs(d), cur)}</small>` : ''}</span></button>`; }).join('')}</div>` : `<p class="fine">Ainda sem atualizações. Carrega em «Atualizar o que já paguei» e indica quanto já amortizaste; o que falta pagar calcula-se sozinho.</p>`}`;
}
function loanForm(l) {
  const c = state.config, isNew = !l;
  l = l || { name: 'Casa', currency: 'SEK', principal: '', start: '', rate: '', payment: '' };
  modal(`<form data-form="loan">${sheetHead(isNew ? 'Configurar empréstimo' : 'Editar empréstimo')}
    <label for="l-name">Nome</label><input id="l-name" name="name" value="${esc(l.name)}" required>
    <label>Moeda</label>${pick('currency', [...new Set([...c.currencies, 'SEK', l.currency])], l.currency)}
    <label for="l-p">Valor inicial do empréstimo</label><input id="l-p" name="principal" inputmode="decimal" value="${l.principal}" placeholder="0" required>
    <label for="l-s">Data de início</label><input id="l-s" type="date" name="start" value="${l.start}" required>
    <label for="l-r">Taxa de juro anual, % (opcional)</label><input id="l-r" name="rate" inputmode="decimal" value="${l.rate ?? ''}" placeholder="Ex.: 3,5">
    <label for="l-m">Prestação mensal (opcional)</label><input id="l-m" name="payment" inputmode="decimal" value="${l.payment ?? ''}" placeholder="Ex.: 9 500">
    <div class="sheet-actions">${isNew ? '' : `<button type="button" class="btn danger" data-act="delloan" aria-label="Apagar empréstimo">${ic('trash')}</button>`}
      <button class="btn primary lg grow">${ic('save')} Guardar</button></div></form>`);
}
async function saveLoan(f) {
  const principal = Math.abs(parseAmount(f.principal.value));
  if (!principal || !f.start.value) return toast('Preenche o valor inicial e a data de início', true);
  const cur = f.currency.value, rate = f.rate.value.trim() === '' ? '' : parseAmount(f.rate.value), payment = f.payment.value.trim() === '' ? '' : Math.abs(parseAmount(f.payment.value));
  $('#dlg')?.close();
  await run(() => mutateConfig(c => {
    c.loan = { ...(c.loan || { entries: [] }), name: f.name.value.trim() || 'Casa', currency: cur, principal, start: f.start.value, rate, payment };
    if (!c.currencies.includes(cur)) c.currencies.push(cur);
  }, 'empréstimo'), 'Guardado ✓');
}
function entryForm(e) {
  const l = state.config.loan, isNew = !e, pts = loanPoints(l), last = pts.at(-1), P = +l.principal;
  const am0 = e ? Math.max(0, P - loanPoints({ ...l, entries: [e] }).at(-1).balance) : Math.max(0, P - last.balance);
  e = e || { date: todayStr(), rate: numOrNull(last.rate) ?? l.rate ?? '' };
  modal(`<form data-form="entry" data-p="${P}" data-cur="${esc(l.currency)}">${sheetHead(isNew ? 'Atualizar amortização' : 'Editar amortização')}
    <label>Total amortizado até agora</label>
    <div class="amount-wrap"><span class="cursym">${sym(l.currency)}</span><input class="amount" name="amortized" inputmode="decimal" value="${am0 || ''}" placeholder="0" required ${isNew ? 'autofocus' : ''} aria-label="Total amortizado"></div>
    <p class="hint" data-left>Em dívida: ${money0(Math.max(0, P - am0), l.currency)}</p>
    <label for="e-d">Data</label><input id="e-d" type="date" name="date" value="${e.date}" required>
    <label for="e-r">Taxa de juro atual, % (opcional)</label><input id="e-r" name="rate" inputmode="decimal" value="${e.rate ?? ''}" placeholder="Ex.: 3,5">
    <input type="hidden" name="id" value="${e.id || ''}">
    <div class="sheet-actions">${isNew ? '' : `<button type="button" class="btn danger" data-act="delentry" aria-label="Apagar">${ic('trash')}</button>`}
      <button class="btn primary lg grow">${ic('save')} Guardar</button></div></form>`);
}
document.addEventListener('input', e => {
  const f = e.target.closest?.('form[data-form="entry"]'); if (!f || e.target.name !== 'amortized') return;
  const P = +f.dataset.p, v = parseAmount(e.target.value);
  f.querySelector('[data-left]').textContent = 'Em dívida: ' + money0(Math.max(0, P - v), f.dataset.cur);
});
async function saveEntry(f) {
  if (f.amortized.value.trim() === '') return toast('Indica quanto já amortizaste', true);
  const am = Math.abs(parseAmount(f.amortized.value)), P = +state.config.loan.principal;
  if (am > P) return toast('O amortizado não pode ser maior que o valor do empréstimo', true);
  const en = { id: f.id.value || uid(), date: f.date.value, amortized: am, rate: f.rate.value.trim() === '' ? '' : parseAmount(f.rate.value) };
  $('#dlg')?.close();
  await run(() => mutateConfig(c => {
    c.loan.entries ||= []; const i = c.loan.entries.findIndex(x => x.id === en.id);
    i >= 0 ? c.loan.entries[i] = en : c.loan.entries.push(en);
    c.loan.entries.sort((a, b) => a.date.localeCompare(b.date));
  }, 'amortização do empréstimo'), 'Guardado ✓');
}

function chips(key, color, noAdd) {
  return `<div class="chips">${state.config[key].map((x, i) => `<span class="chip" style="--c:${color === 'who' ? colorOf(x) : colorOf(x)}"><i class="cdot"></i>${esc(x)}<button data-del="${key}:${i}" aria-label="Remover ${esc(x)}">${ic('x')}</button></span>`).join('')}</div>
  ${noAdd ? '' : `<div class="addrow"><input data-newval="${key}" placeholder="Adicionar…" aria-label="Adicionar a ${key}"><button class="btn" data-addval="${key}" aria-label="Adicionar">${ic('plus')}</button></div>`}`;
}
// sugestões de moedas: toque para adicionar (sem escrever)
const POPULAR = ['SEK', 'USD', 'GBP', 'NOK', 'DKK', 'CHF', 'BRL', 'PLN', 'CAD', 'JPY'];
function curSuggest() {
  const have = state.config.currencies, all = (Intl.supportedValuesOf ? Intl.supportedValuesOf('currency') : POPULAR);
  const name = (() => { try { const dn = new Intl.DisplayNames(['pt-PT'], { type: 'currency' }); return c => dn.of(c); } catch { return c => c; } })();
  const sug = POPULAR.filter(c => !have.includes(c) && all.includes(c));
  const rest = all.filter(c => !have.includes(c) && !sug.includes(c));
  return `<div class="small muted" style="margin:14px 0 8px">Adicionar moeda</div>
  <div class="chips">${sug.map(c => `<button type="button" class="chip add" data-addcur="${c}" title="${esc(name(c))}">${ic('plus')}${c}</button>`).join('')}</div>
  <select data-curpick aria-label="Outras moedas" style="margin-top:10px"><option value="">Outra moeda…</option>${rest.map(c => `<option value="${c}">${c} — ${esc(name(c))}</option>`).join('')}</select>`;
}
function addCurrency(c) { return run(() => mutateConfig(cf => { if (!cf.currencies.includes(c)) cf.currencies.push(c); }, `adiciona moeda ${c}`), `${c} adicionada`); }
function ratesBlock() {
  const others = state.config.currencies.filter(c => c !== 'EUR');
  if (!others.length) return '';
  const nf = new Intl.NumberFormat('pt-PT', { maximumFractionDigits: 4 });
  return `<div class="rates"><div class="small muted" style="margin:14px 0 4px">Câmbio</div>${others.map(c => `<div class="rate"><span class="muted">1 EUR =</span>
    <input data-rate="${esc(c)}" inputmode="decimal" aria-label="Taxa ${esc(c)}" placeholder="${autoRate(c) ? nf.format(autoRate(c)) : 'indisponível'}" value="${state.config.rates?.[c] ? esc(state.config.rates[c]) : ''}"><b>${esc(c)}</b></div>`).join('')}</div>`;
}
function walletBlock() {
  const cards = Object.entries(state.config.cards || {}), rules = state.config.rules || [];
  return (cards.length ? `<div class="small muted" style="margin-bottom:6px">Moeda de cada cartão</div>${cards.map(([k, v]) => `<div class="rate"><span class="grow">${esc(k)}</span><select data-card="${esc(k)}" style="width:auto" aria-label="Moeda de ${esc(k)}">${state.config.currencies.map(c => `<option ${c === v.currency ? 'selected' : ''}>${c}</option>`).join('')}</select></div>`).join('')}` : '<p class="small muted">Ainda não chegou nenhum movimento do Wallet.</p>')
    + (rules.length ? `<div class="small muted" style="margin:14px 0 6px">Regras aprendidas</div>${rules.map((r, i) => `<div class="rate"><span class="grow"><b>${esc(r.match)}</b> → ${esc(r.section)}</span><button class="icon-btn flat" data-delrule="${i}" aria-label="Apagar regra ${esc(r.match)}">${ic('x')}</button></div>`).join('')}` : '');
}
function viewDef() {
  const block = (icon, title, sub, inner) => `<section class="card"><div class="card-h"><h2>${ic(icon)} ${title}</h2></div>${inner}</section>`;
  return `${block('grid', 'Secções', 'Casa, Carro, Lazer… onde gastas.', chips('sections'))}
  ${block('tag', 'Tipos', 'Fixa, Variável, Pontual…', chips('types'))}
  ${block('coins', 'Moedas', 'As moedas que usas ao registar (EUR, SEK…). Os totais são convertidos para a que escolheres no topo.', chips('currencies', null, true) + curSuggest() + ratesBlock())}
  ${block('zap', 'Apple Pay', 'Cartões vistos pelo Atalho do Wallet e as regras que a app aprendeu (comerciante → secção).', walletBlock())}
  ${block('users', 'Pessoas', 'Quem aparece nos movimentos.', chips('people'))}
  ${block('save', 'Backup e importação', 'Os dados já estão no git. Isto serve para levar para outro lado ou carregar histórico.',
    `<div class="row wrap"><button class="btn" data-act="export">${ic('download')} Exportar tudo</button><label class="btn">${ic('upload')} Importar<input type="file" accept=".json" data-import hidden></label></div>`)}
  <section class="card account">${avatar(S.who, 'md')}<div class="grow"><b>${esc(S.who)}</b><div class="small muted mono">${esc(S.repo)} · ${esc(S.branch)} · ${APP_VERSION}</div></div>
    <button class="btn danger" data-act="logout">${ic('logout')} Sair</button></section>`;
}

// ---------- modal (bottom sheet) ----------
function modal(html) {
  let d = $('#dlg'); if (d) d.remove();
  d = document.createElement('dialog'); d.id = 'dlg'; d.innerHTML = html; document.body.appendChild(d);
  d.addEventListener('close', () => d.remove()); d.addEventListener('click', e => { if (e.target === d) d.close(); });
  d.showModal(); return d;
}
const pick = (name, arr, cur) => `<input type="hidden" name="${name}" value="${esc(cur)}"><div class="picks" data-pick="${name}">${arr.map(x => `<button type="button" data-val="${esc(x)}" class="${x === cur ? 'on' : ''}" style="--c:${colorOf(x)}">${esc(x)}</button>`).join('')}</div>`;
const sym = c => new Intl.NumberFormat('pt-PT', { style: 'currency', currency: c }).formatToParts(0).find(p => p.type === 'currency').value;
const defaultCur = () => { const l = localStorage.getItem(LSL); return state.config.currencies.includes(l) ? l : state.config.currencies[0]; };
const curField = cur => (state.config.currencies.length > 1 || cur !== state.config.currencies[0])
  ? `<label>Moeda</label>${pick('currency', [...new Set([...state.config.currencies, cur])], cur)}`
  : `<input type="hidden" name="currency" value="${esc(cur)}">`;
const segKind = (kind, three) => `<div class="seg ${three ? 'three' : ''}" data-seg><button type="button" data-v="despesa" class="${kind === 'despesa' ? 'on neg-on' : ''}">${ic('arrowUp')} Despesa</button><button type="button" data-v="receita" class="${kind === 'receita' ? 'on' : ''}">${ic('arrowDown')} Receita</button>${three ? `<button type="button" data-v="transferencia" class="${kind === 'transferencia' ? 'on tr-on' : ''}">${ic('repeat')} Transferir</button>` : ''}</div>`;
const sheetHead = t => `<div class="grab"></div><div class="sheet-h"><h3>${t}</h3><button type="button" class="icon-btn flat" data-act="close" aria-label="Fechar">${ic('x')}</button></div>`;

function txForm(t, kind) {
  const c = state.config, isNew = !t;
  t = t || { kind: kind || 'despesa', date: state.tab === 'cal' && state.day?.startsWith(state.month) ? state.day : state.month === ymOf(new Date()) ? todayStr() : state.month + '-01', section: c.sections[0], type: c.types[1] || c.types[0], who: S.who, amount: '', currency: defaultCur() };
  return modal(`<form data-form="tx">${sheetHead(isNew ? 'Novo movimento' : 'Editar movimento')}
    <input type="hidden" name="kind" value="${t.kind}">
    ${segKind(t.kind, isNew && state.config.accounts.length >= 2)}
    <div class="amount-wrap"><span class="cursym">${sym(t.currency || 'EUR')}</span><input class="amount" name="amount" inputmode="decimal" placeholder="0,00" value="${t.amount}" required ${isNew ? 'autofocus' : ''} aria-label="Valor"></div>
    ${curField(t.currency || 'EUR')}
    <label for="t-desc">Descrição</label><input id="t-desc" name="description" value="${esc(t.description || '')}" placeholder="Continente, renda, gasolina…">
    <label for="t-date">Data</label><input id="t-date" type="date" name="date" value="${t.date}" required>
    <label>Secção</label>${pick('section', [...new Set([...c.sections, t.section])], t.section)}
    <label>Tipo</label>${pick('type', [...new Set([...c.types, t.type])], t.type)}
    <label>Quem</label>${pick('who', [...new Set([...c.people, t.who])], t.who)}
    ${c.accounts.length ? `<label>Conta</label>${pickAcc('account', isNew ? lastAcc() : (t.account || ''), c.accounts, true)}` : ''}
    <label for="t-notes">Notas</label><textarea id="t-notes" name="notes" rows="2" placeholder="Opcional">${esc(t.notes || '')}</textarea>
    ${t.auto ? `<input type="hidden" name="auto" value="1"><input type="hidden" name="merchant" value="${esc(t.merchant || '')}">
    ${t.merchant ? `<label class="chk"><input type="checkbox" name="remember" checked> Lembrar a secção para «${esc(t.merchant)}»</label>` : ''}` : ''}
    <input type="hidden" name="id" value="${t.id || ''}"><input type="hidden" name="oldmonth" value="${t.date ? t.date.slice(0, 7) : ''}">
    <div class="sheet-actions">${isNew ? '' : `<button type="button" class="btn danger" data-act="deltx" aria-label="Apagar">${ic('trash')}</button>`}
      <button class="btn primary lg grow">${ic('save')} Guardar</button></div></form>`);
}

function recForm(r) {
  const c = state.config, isNew = !r;
  r = r || { kind: 'despesa', day: 1, section: c.sections[0], type: 'Fixa', who: S.who, amount: '', currency: defaultCur() };
  modal(`<form data-form="rec">${sheetHead(isNew ? 'Nova fixa' : 'Editar fixa')}
    <input type="hidden" name="kind" value="${r.kind}">
    ${segKind(r.kind)}
    <div class="amount-wrap"><span class="cursym">${sym(r.currency || 'EUR')}</span><input class="amount" name="amount" inputmode="decimal" placeholder="0,00" value="${r.amount}" required aria-label="Valor"></div>
    ${curField(r.currency || 'EUR')}
    <label for="r-desc">Descrição</label><input id="r-desc" name="description" value="${esc(r.description || '')}" required placeholder="Renda, internet, salário…">
    <label for="r-day">Dia do mês</label><input id="r-day" name="day" type="number" min="1" max="31" value="${r.day}" required>
    <label>Secção</label>${pick('section', [...new Set([...c.sections, r.section])], r.section)}
    <label>Quem</label>${pick('who', [...new Set([...c.people, r.who])], r.who)}
    ${c.accounts.length ? `<label>Sai da conta</label>${pickAcc('account', isNew ? lastAcc() : (r.account || ''), c.accounts, true)}` : ''}
    <input type="hidden" name="id" value="${r.id || ''}">
    <div class="sheet-actions">${isNew ? '' : `<button type="button" class="btn danger" data-act="delrec" aria-label="Apagar">${ic('trash')}</button>`}
      <button class="btn primary lg grow">${ic('save')} Guardar</button></div></form>`);
}

// ---------- ações ----------
async function saveTx(f) {
  const old = f.oldmonth.value, date = f.date.value, m = date.slice(0, 7), id = f.id.value || uid();
  const tx = { id, kind: f.kind.value, currency: f.currency.value, amount: Math.abs(parseAmount(f.amount.value)), description: f.description.value.trim(), date,
    section: f.section.value, type: f.type.value, who: f.who.value, notes: f.notes.value.trim(), updated: new Date().toISOString() };
  if (f.account) { tx.account = f.account.value; if (tx.account) localStorage.setItem(LSA, tx.account); }
  if (!tx.amount) return toast('Valor inválido', true);
  if (f.auto) { tx.auto = true; tx.merchant = f.merchant.value; }
  const rememberKey = f.remember?.checked && tx.merchant ? tx.merchant.toLowerCase() : '';
  localStorage.setItem(LSL, tx.currency);
  const label = `${tx.kind} ${tx.description || tx.section} ${tx.amount}€`;
  $('#dlg')?.close();
  await run(async () => {
    if (old && old !== m) await mutateMonth(old, a => { const i = a.findIndex(x => x.id === id); if (i >= 0) a.splice(i, 1); }, 'move ' + id);
    await mutateMonth(m, a => { const i = a.findIndex(x => x.id === id); i >= 0 ? a[i] = tx : a.push(tx); }, label);
    if (rememberKey) await mutateConfig(c => { c.rules ||= []; const i = c.rules.findIndex(r => r.match === rememberKey); const rule = { match: rememberKey, section: tx.section, type: tx.type }; i >= 0 ? c.rules[i] = rule : c.rules.push(rule); }, `regra ${rememberKey}`);
    if (m !== state.month && !state.months[state.month]) await loadMonth(state.month);
  }, 'Guardado ✓');
}
async function delTx(id, m) {
  if (!confirm('Apagar este movimento?')) return;
  $('#dlg')?.close();
  await run(() => mutateMonth(m, a => { const i = a.findIndex(x => x.id === id); if (i >= 0) a.splice(i, 1); }, 'apaga ' + id), 'Apagado');
}
async function saveRec(f) {
  const r = { id: f.id.value || uid(), kind: f.kind.value, currency: f.currency.value, description: f.description.value.trim(), amount: Math.abs(parseAmount(f.amount.value)),
    day: Math.min(31, Math.max(1, +f.day.value || 1)), section: f.section.value, type: 'Fixa', who: f.who.value };
  if (!r.amount || !r.description) return toast('Preenche descrição e valor', true);
  if (f.account) r.account = f.account.value;
  // fixa nova cujo dia já passou este mês só começa no próximo (para não duplicar o que já registaste)
  const prev = state.config.recurring.find(x => x.id === r.id), td = todayStr();
  r.done = prev ? prev.done : shiftMonth(td.slice(0, 7), r.day < +td.slice(8) ? 0 : -1);
  $('#dlg')?.close();
  await run(() => mutateConfig(c => { const i = c.recurring.findIndex(x => x.id === r.id); i >= 0 ? c.recurring[i] = r : c.recurring.push(r); }, 'fixa ' + r.description).then(autoRec), 'Guardado ✓');
}
// Lança sozinha cada fixa quando chega o seu dia. `done` = último mês já tratado, para não repetir
// (nem voltar a criar um movimento que tenhas apagado) e para apanhar meses em que a app não foi aberta.
async function autoRec() {
  const td = todayStr(), now = td.slice(0, 7), due = new Map(), done = {};
  for (const r of state.config.recurring) {
    if (!r.done) done[r.id] = shiftMonth(now, -1);
    for (let m = r.done ? shiftMonth(r.done, 1) : now; m <= now; m = shiftMonth(m, 1)) {
      const [y, mo] = m.split('-').map(Number), date = `${m}-${String(Math.min(r.day, new Date(y, mo, 0).getDate())).padStart(2, '0')}`;
      if (date > td) break;
      if (!due.has(m)) due.set(m, []);
      due.get(m).push({ r, date }); done[r.id] = m;
    }
  }
  for (const [m, list] of due) await mutateMonth(m, a => {
    for (const { r, date } of list) {
      const id = `rec-${r.id}-${m}`; // id determinístico → nunca duplica
      if (a.some(x => x.id === id)) continue;
      a.push({ id, recurringId: r.id, kind: r.kind, currency: r.currency || 'EUR', amount: r.amount, description: r.description, date,
        section: r.section, type: 'Fixa', who: r.who || S.who, notes: '', account: r.account || '', updated: new Date().toISOString() });
    }
  }, `fixas ${m}`);
  if (Object.keys(done).length) await mutateConfig(c => { c.recurring.forEach(r => { if (done[r.id]) r.done = done[r.id]; }); }, 'fixas em dia');
}
async function exportAll() {
  await run(async () => {
    const months = await listMonths(), out = { config: state.config, transfers: state.transfers || [], transactions: [] };
    for (const m of months) { const r = await readFile(`data/${m}.json`); out.transactions.push(...(r?.data.transactions || [])); }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(out, null, 1)], { type: 'application/json' }));
    a.download = `financas-${todayStr()}.json`; a.click();
  });
}
async function importFile(file) {
  await run(async () => {
    const j = JSON.parse(await file.text());
    const txs = Array.isArray(j) ? j : (j.transactions || []);
    const byM = {};
    txs.forEach(t => { if (!t.date) return; t.id ||= uid(); t.amount = Math.abs(+t.amount || 0); t.kind ||= 'despesa'; t.currency ||= 'EUR'; (byM[t.date.slice(0, 7)] ||= []).push(t); });
    for (const [m, arr] of Object.entries(byM))
      await mutateMonth(m, a => arr.forEach(t => { const i = a.findIndex(x => x.id === t.id); i >= 0 ? a[i] = t : a.push(t); }), `importa ${arr.length} mov.`);
    if (j.config && !Array.isArray(j)) await mutateConfig(c => {
      ['sections', 'types', 'people'].forEach(k => c[k] = [...new Set([...(c[k] || []), ...(j.config[k] || [])])]);
      (j.config.recurring || []).forEach(r => { if (!c.recurring.some(x => x.id === r.id)) c.recurring.push(r); });
      (j.config.accounts || []).forEach(a => { c.accounts ||= []; if (!c.accounts.some(x => x.id === a.id)) c.accounts.push(a); });
    }, 'importa config');
    if (Array.isArray(j.transfers) && j.transfers.length) { const d = await mutate('transfers.json', { items: [] }, d => { d.items ||= []; j.transfers.forEach(x => { if (!d.items.some(y => y.id === x.id)) d.items.push(x); }); }, 'importa transferências'); state.transfers = d.items; }
    state.months = {}; await loadMonth(state.month);
  }, 'Importado ✓');
}

// ---------- eventos ----------

// ---------- comparação com o período anterior ----------
const dayN = (a, b) => Math.round((pd(b) - pd(a)) / 864e5) + 1;
function prevRange(r) {
  const p = state.period, td = todayStr(), cur = td >= r.from && td <= r.to;
  let from;
  if (p.mode === 'month') from = shiftMonth(r.from.slice(0, 7), -1) + '-01';
  else if (p.mode === 'year') from = `${+r.from.slice(0, 4) - 1}-01-01`;
  else if (p.mode === 'week') from = addDays(r.from, -7);
  else from = addDays(r.from, -dayN(r.from, r.to));
  // período em curso: compara com o mesmo número de dias do anterior (senão ficava sempre "melhor")
  let to = addDays(from, (cur ? dayN(r.from, td) : dayN(r.from, r.to)) - 1);
  if (p.mode === 'month') to = to < lastDay(from.slice(0, 7)) ? to : lastDay(from.slice(0, 7));
  return { from, to };
}
const prefetched = new Set();
function prefetch(ms) { ms.filter(m => !state.months[m] && !prefetched.has(m)).forEach(m => { prefetched.add(m); loadMonth(m).then(() => render()).catch(() => {}).finally(() => prefetched.delete(m)); }); }
function deltaChip(r, exp) {
  const pr = prevRange(r), ms = periodMonths(pr);
  if (ms.some(m => !state.months[m])) { prefetch(ms); return ''; }
  const prev = sum(ms.flatMap(m => state.months[m]).filter(t => t.kind !== 'receita' && t.date >= pr.from && t.date <= pr.to));
  if (!(prev > 0) || !exp) return '';
  const pct = Math.round((exp - prev) / prev * 100);
  if (!pct) return '';
  const noun = ({ 'mês': 'mês', semana: 'semana', ano: 'ano' })[r.noun] || 'período';
  return `<em class="dlt ${pct > 0 ? 'bad' : 'good'}" title="${esc(eur(prev))} no ${noun} anterior">${pct > 0 ? '▲' : '▼'} ${Math.abs(pct)}% <span>vs ${noun} anterior</span></em>`;
}

// ---------- deslizar para apagar (com anular) ----------
let sw = null, swipedAt = 0, undoFn = null;
function toastUndo(msg, fn) {
  const t = $('#toast'); t.innerHTML = `${esc(msg)} <button type="button" data-undo>Anular</button>`; t.className = 'show undo'; undoFn = fn;
  clearTimeout(toastT); toastT = setTimeout(() => { t.className = ''; undoFn = null; }, 6500);
}
async function swipeDelete(id) {
  const m = Object.keys(state.months).find(k => state.months[k].some(x => x.id === id));
  if (!m) return render();
  const tx = structuredClone(state.months[m].find(x => x.id === id));
  await run(() => mutateMonth(m, a => { const i = a.findIndex(x => x.id === id); if (i >= 0) a.splice(i, 1); }, 'apaga ' + id));
  toastUndo('Movimento apagado', () => run(() => mutateMonth(m, a => { if (!a.some(x => x.id === id)) a.push(tx); }, 'repõe ' + id), 'Reposto ✓'));
}
document.addEventListener('pointerdown', e => {
  if (e.pointerType !== 'touch') return;
  const row = e.target.closest('.tx[data-edit]');
  sw = row ? { row, x: e.clientX, y: e.clientY, dx: 0, on: false, id: e.pointerId } : null;
});
document.addEventListener('pointermove', e => {
  if (!sw || e.pointerId !== sw.id) return;
  const dx = e.clientX - sw.x, dy = e.clientY - sw.y;
  if (!sw.on) {
    if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { sw = null; return; }
    if (dx < -14 && Math.abs(dx) > Math.abs(dy) * 1.5) { sw.on = true; sw.row.classList.add('swiping'); } else return;
  }
  sw.dx = Math.min(0, dx);
  const k = Math.min(1, -sw.dx / 110);
  sw.row.style.transform = `translateX(${sw.dx}px)`;
  sw.row.style.background = `color-mix(in srgb,var(--out) ${Math.round(k * 24)}%,transparent)`;
  sw.row.classList.toggle('arm', k >= 1);
});
function swipeEnd() {
  if (!sw) return;
  const { row, dx, on } = sw; sw = null;
  if (!on) return;
  swipedAt = Date.now();
  if (dx < -110) { row.classList.add('gone'); row.style.transform = 'translateX(-110%)'; setTimeout(() => swipeDelete(row.dataset.edit), 200); }
  else { row.classList.remove('swiping', 'arm'); row.style.transform = ''; row.style.background = ''; }
}
document.addEventListener('pointerup', swipeEnd);
document.addEventListener('pointercancel', swipeEnd);
// o toque que termina um deslize não pode abrir o movimento
document.addEventListener('click', e => { if (Date.now() - swipedAt < 450) { e.stopPropagation(); e.preventDefault(); } }, true);
document.addEventListener('click', e => {
  if (!e.target.closest?.('[data-undo]') || !undoFn) return;
  const f = undoFn; undoFn = null; $('#toast').className = ''; f();
});

// ---------- puxar para baixo para atualizar (app instalada) ----------
let pt = null;
const standalone = () => navigator.standalone || matchMedia('(display-mode:standalone)').matches;
function ptrEl() { let el = $('#ptr'); if (!el) { el = document.createElement('div'); el.id = 'ptr'; el.innerHTML = ic('refresh'); document.body.append(el); } return el; }
document.addEventListener('touchstart', e => { pt = standalone() && ($('#app')?.scrollTop || 0) <= 0 && e.touches.length === 1 && !document.querySelector('dialog[open]') ? { y: e.touches[0].clientY, d: 0 } : null; }, { passive: true });
document.addEventListener('touchmove', e => {
  if (!pt || sw?.on) return;
  const d = e.touches[0].clientY - pt.y;
  if (d <= 0 || ($('#app')?.scrollTop || 0) > 0) { pt.d = 0; ptrEl().style.opacity = 0; return; }
  pt.d = d;
  const el = ptrEl(); el.className = d > 90 ? 'go' : '';
  el.style.opacity = Math.min(1, d / 70); el.style.transform = `translate(-50%,${Math.min(d, 120) * .55}px) rotate(${d * 3}deg)`;
}, { passive: true });
function ptrEnd() {
  if (!pt) return;
  const go = pt.d > 90 && !state.busy, el = $('#ptr'); pt = null;
  if (el) { el.style.transform = go ? 'translate(-50%,56px)' : ''; el.style.opacity = go ? 1 : 0; el.classList.toggle('spinning', go); if (go) setTimeout(() => { el.style.opacity = 0; el.style.transform = ''; el.classList.remove('spinning'); }, 1200); }
  if (go) refresh();
}
document.addEventListener('touchend', ptrEnd);
document.addEventListener('touchcancel', ptrEnd);

document.addEventListener('click', e => {
  const t = e.target.closest('[data-tab],[data-act],[data-edit],[data-editrec],[data-del],[data-addval],[data-addcur],[data-delrule],[data-seg] button,[data-pick] button,[data-pmode],[data-day],[data-hidesec],[data-editentry],[data-editacc],[data-edittr],[data-acctab],[data-invr]');
  if (!t) return;
  if (t.dataset.tab) { state.tab = t.dataset.tab; state.enter = true; return render(); }
  if (t.matches('[data-seg] button')) {
    const form = t.closest('form');
    if (t.dataset.v === 'transferencia') { if (form.dataset.form === 'transfer') return; $('#dlg')?.close(); return transferForm(); }
    if (form.dataset.form === 'transfer') { $('#dlg')?.close(); return txForm(null, t.dataset.v); }
    form.kind.value = t.dataset.v;
    t.parentNode.querySelectorAll('button').forEach(b => b.className = '');
    t.className = 'on' + (t.dataset.v === 'despesa' ? ' neg-on' : ''); return;
  }
  if (t.matches('[data-pick] button')) {
    const form = t.closest('form'); form[t.parentNode.dataset.pick].value = t.dataset.val;
    if (form.dataset.form === 'transfer') syncTransfer(form);
    if (t.parentNode.dataset.pick === 'currency') { const sy = form.querySelector('.cursym'); if (sy) sy.textContent = sym(t.dataset.val); }
    t.parentNode.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === t)); return;
  }
  if (t.dataset.hidesec !== undefined) { const h = hiddenSecs(), k = t.dataset.hidesec; localStorage.setItem(LSH, JSON.stringify(h.includes(k) ? h.filter(x => x !== k) : [...h, k])); render(); $('.donut')?.closest('.card').classList.add('redraw'); return; }
  if (t.dataset.day) { state.day = t.dataset.day; return render(); }
  if (t.dataset.addcur) return addCurrency(t.dataset.addcur);
  if (t.dataset.delrule) { const i = +t.dataset.delrule; return run(() => mutateConfig(c => { c.rules.splice(i, 1); }, 'apaga regra')); }
  if (t.dataset.pmode) {
    const p = state.period, prev = periodRange(), td = todayStr(); p.mode = t.dataset.pmode;
    if (p.mode === 'week') p.weekStart = mondayOf(td >= prev.from && td <= prev.to ? td : prev.from);
    if (p.mode === 'year') p.year = +prev.from.slice(0, 4);
    if (p.mode === 'custom') { p.from = prev.from; p.to = prev.to; }
    if (p.mode === 'month') state.month = (td >= prev.from && td <= prev.to ? td : prev.from).slice(0, 7);
    state.enter = true; return render();
  }
  if (t.dataset.invr) { state.invRange = t.dataset.invr; return render(); }
  if (t.dataset.acctab) { state.accTab = t.dataset.acctab; state.enter = true; return render(); }
  if (t.dataset.editacc) return accForm(accById(t.dataset.editacc));
  if (t.dataset.edittr) return transferForm((state.transfers || []).find(x => x.id === t.dataset.edittr));
  if (t.dataset.editentry) { const x = state.config.loan?.entries.find(x => x.id === t.dataset.editentry); return x && entryForm(x); }
  if (t.dataset.edit) { const x = anyTx().find(x => x.id === t.dataset.edit); return x && txForm(x); }
  if (t.dataset.editrec) return recForm(state.config.recurring.find(x => x.id === t.dataset.editrec));
  if (t.dataset.del) { const [k, i] = t.dataset.del.split(':'); const v = state.config[k][+i]; if (k === 'currencies' && state.config.currencies.length <= 1) return toast('Tem de existir pelo menos uma moeda', true); if (!confirm(`Remover "${v}"? (os movimentos antigos mantêm o valor)`)) return;
    return run(() => mutateConfig(c => { c[k] = c[k].filter(x => x !== v); }, `remove ${v}`)); }
  if (t.dataset.addval) { const k = t.dataset.addval, inp = $(`[data-newval="${k}"]`); let v = inp.value.trim(); if (!v) return;
    if (k === 'currencies') { v = v.toUpperCase(); const ok = /^[A-Z]{3}$/.test(v) && (!Intl.supportedValuesOf || Intl.supportedValuesOf('currency').includes(v)); if (!ok) return toast('Código de moeda inválido (ex.: SEK, USD, GBP)', true); }
    return run(() => mutateConfig(c => { if (!c[k].includes(v)) c[k].push(v); }, `adiciona ${v}`)); }
  switch (t.dataset.act) {
    case 'mprev': state.month = shiftMonth(state.month, -1); state.enter = true; return render();
    case 'mnext': state.month = shiftMonth(state.month, 1); state.enter = true; return render();
    case 'review': state.filter.review = !state.filter.review; return render();
    case 'prev': case 'next': {
      const d = t.dataset.act === 'prev' ? -1 : 1, p = state.period;
      if (p.mode === 'week') p.weekStart = addDays(periodRange().from, 7 * d);
      else if (p.mode === 'year') p.year += d;
      else state.month = shiftMonth(state.month, d);
      state.enter = true; return render();
    }
    case 'showall': localStorage.removeItem(LSH); return render();
    case 'add': return txForm();
    case 'addin': return txForm(null, 'receita');
    case 'find': state.tab = 'mov'; state.enter = true; render(); return $('[data-filter="q"]')?.focus();
    case 'addrec': return recForm();
    case 'addacc': return accForm();
    case 'addtransfer': return transferForm();
    case 'delacc': { const id = $('#dlg form').id.value; if (!confirm('Apagar esta conta? Os movimentos e transferências ligados ficam, mas deixam de contar para o saldo.')) return; $('#dlg')?.close();
      return run(() => mutateConfig(c => { c.accounts = c.accounts.filter(x => x.id !== id); }, 'apaga conta')); }
    case 'deltr': { const id = $('#dlg form').id.value; if (!confirm('Apagar esta transferência?')) return; $('#dlg')?.close();
      return run(async () => { const d = await mutate('transfers.json', { items: [] }, d => { d.items = (d.items || []).filter(x => x.id !== id); }, 'apaga transferência'); state.transfers = d.items; }); }
    case 'setloan': return loanForm(state.config.loan);
    case 'addentry': return entryForm();
    case 'delentry': { const id = $('#dlg form').id.value; if (!confirm('Apagar esta atualização?')) return; $('#dlg')?.close();
      return run(() => mutateConfig(c => { c.loan.entries = c.loan.entries.filter(x => x.id !== id); }, 'apaga saldo')); }
    case 'delloan': { if (!confirm('Apagar o empréstimo e todo o histórico de saldos?')) return; $('#dlg')?.close();
      return run(() => mutateConfig(c => { c.loan = null; }, 'apaga empréstimo')); }
    case 'refresh': state.months = {}; return refresh();
    case 'close': return $('#dlg')?.close();
    case 'deltx': { const f = $('#dlg form'); return delTx(f.id.value, f.oldmonth.value); }
    case 'delrec': { const id = $('#dlg form').id.value; if (!confirm('Apagar esta fixa? (os movimentos já gerados ficam)')) return;
      $('#dlg')?.close(); return run(() => mutateConfig(c => { c.recurring = c.recurring.filter(x => x.id !== id); }, 'apaga fixa')); }
    case 'export': return exportAll();
    case 'logout': return logout();
  }
});
document.addEventListener('submit', e => {
  const f = e.target; if (!f.dataset.form) return; e.preventDefault();
  ({ login: doLogin, tx: saveTx, rec: saveRec, loan: saveLoan, entry: saveEntry, acc: saveAcc, transfer: saveTransfer })[f.dataset.form](f);
});
document.addEventListener('input', e => {
  const k = e.target.dataset.filter; if (!k) return;
  state.filter[k] = e.target.value; const pos = e.target.selectionStart; render();
  const el = $(`[data-filter="${k}"]`); if (el && k === 'q') { el.focus(); el.setSelectionRange(pos, pos); }
});
document.addEventListener('change', e => {
  if (e.target.matches('[data-card]')) { const k = e.target.dataset.card, v = e.target.value; return run(() => mutateConfig(c => { c.cards[k] = { ...(c.cards[k] || {}), currency: v }; }, `cartão ${k}`)); }
  if (e.target.matches('[data-curpick]')) { if (e.target.value) addCurrency(e.target.value); return; }
  if (e.target.matches('[data-viewcur]')) { localStorage.setItem(LSV, e.target.value); state.enter = true; return render(); }
  if (e.target.matches('[data-rate]')) {
    const c = e.target.dataset.rate, v = parseAmount(e.target.value);
    return run(() => mutateConfig(cf => { cf.rates ||= {}; v > 0 ? cf.rates[c] = v : delete cf.rates[c]; }, `câmbio ${c}`), 'Câmbio guardado');
  }
  if (e.target.dataset.prange) { state.period[e.target.dataset.prange] = e.target.value; return render(); } if (e.target.matches('[data-import]') && e.target.files[0]) { importFile(e.target.files[0]); e.target.value = ''; } });
document.addEventListener('visibilitychange', () => { if (!document.hidden && S && state.config && !state.busy) { state.months = {}; refresh(); } });

// a sombra do topo vive no fundo fixo: acompanha o scroll, mas não desce quando se puxa para baixo
$('#app').addEventListener('scroll', e => $('.silk')?.style.setProperty('--shade', -Math.max(0, e.target.scrollTop) + 'px'), { passive: true });

// ---------- arranque ----------
const still = () => matchMedia('(prefers-reduced-motion:reduce)').matches;
function countUp() {
  if (still()) return;
  document.querySelectorAll('.hero-v,.flow b,.stat b').forEach(el => {
    const final = el.innerHTML, m = el.textContent.match(/^([+−-]?)([\d\s.\u00a0\u202f]+,\d{2})(.*)$/);
    if (!m) return;
    const to = parseFloat(m[2].replace(/[^\d,]/g, '').replace(',', '.')), t0 = performance.now();
    const step = t => {
      if (!el.isConnected || (el.closest('.hero') && $('.chart.scrubbing'))) return;
      const k = Math.min(1, (t - t0) / 900);
      if (k === 1) { el.innerHTML = final; return; }
      const txt = m[1] + (to * (1 - Math.pow(1 - k, 4))).toFixed(2).replace('.', ',') + m[3];
      if (el.classList.contains('hero-v')) el.innerHTML = txt.replace(/(,\d{2}\D*)$/, '<small>$1</small>'); else el.textContent = txt;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}
function reveal() {
  if (still() || !window.IntersectionObserver) return;
  const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { e.target.classList.add('seen'); io.unobserve(e.target); } }), { rootMargin: '0px 0px -60px' });
  document.querySelectorAll('main > .card').forEach(c => { c.classList.add('reveal'); io.observe(c); });
}

function render() {
  if (document.activeElement?.closest?.('dialog')?.open) return; // não mexe enquanto há modal aberto
  const enter = state.enter;
  $('#app').innerHTML = S ? shell() : setupView();
  // a entrada só conta quando já há conteúdo (não no esqueleto de carregamento)
  if (enter && !$('.skel')) { state.enter = false; reveal(); countUp(); }
}
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
render();
if (S) refresh();
