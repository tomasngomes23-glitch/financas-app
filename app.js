'use strict';
/* Finanças — PWA estática. Os dados vivem num repo GitHub (privado) como JSON:
 *   config.json        secções, tipos, pessoas, despesas fixas recorrentes
 *   data/AAAA-MM.json  movimentos de cada mês
 * Login = token GitHub (fine-grained, só com acesso ao repo de dados).
 * Nada fica guardado no dispositivo além das credenciais (localStorage) e cache. */

const APP_VERSION = 'v7';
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
const parseAmount = s => parseFloat(String(s).replace(',', '.')) || 0;

const DEFAULT_CONFIG = {
  people: [],
  sections: ['Casa', 'Alimentação', 'Transportes', 'Saúde', 'Lazer', 'Subscrições', 'Poupança', 'Outros', 'Salário'],
  types: ['Fixa', 'Variável', 'Pontual'],
  recurring: [],
  currencies: ['EUR'],
  rates: {}, // taxas manuais: unidades da moeda por 1 EUR
  rules: [], // [{match:'continente', section, type}] — categorização automática por comerciante
  cards: {} // {'Nordea Visa': {currency:'SEK'}} — moeda por defeito de cada cartão do Wallet
};

// ---------- estado ----------
const LS = 'financas.login';
let S = JSON.parse(localStorage.getItem(LS) || 'null'); // {repo, branch, token, who}
const state = { tab: 'resumo', month: ymOf(new Date()), period: { mode: 'month', weekStart: null, year: new Date().getFullYear(), from: '', to: '' }, enter: false, config: null, months: {}, filter: { q: '', section: '', type: '', review: false }, busy: 0, missingRate: new Set() };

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
      date: localDate(d.date), section: rule?.section || 'Outros', type: rule?.type || 'Variável', who: d.who || S.who, notes: card ? 'Cartão: ' + card : '', auto: true, review: !rule, updated: new Date().toISOString() } });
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
const refresh = () => run(async () => { await loadConfig(); await loadRates(); try { await processInbox(); } catch (e) { console.error(e); toast(e.message, true); } await loadMonth(state.month); });

// ---------- login ----------
async function doLogin(form) {
  const repo = form.repo.value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
  const token = form.token.value.replace(/[^\x21-\x7e]/g, ''), who = form.who.value.trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !token || !who) return toast('Preenche tudo (repo no formato dono/nome)', true);
  S = { repo, token, who, branch: 'main' };
  await run(async () => {
    try {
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
  localStorage.removeItem(LS); S = null; state.config = null; state.months = {}; render();
}

// ---------- ícones & helpers visuais ----------
const ICONS = {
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
  coins: '<circle cx="8" cy="8" r="6"/><path d="M18.09 10.37A6 6 0 1 1 10.34 18"/><path d="M7 6h1v4"/><path d="m16.71 13.88.7.71-2.82 2.82"/>'
};
const ic = (n, cls = '') => `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[n]}</svg>`;
const PALETTE = ['#0d9488', '#6366f1', '#f59e0b', '#ec4899', '#0ea5e9', '#84cc16', '#8b5cf6', '#f97316', '#14b8a6', '#ef4444'];
const TYPE_COLORS = ['#6366f1', '#f59e0b', '#0ea5e9', '#ec4899', '#84cc16'];
const colorOf = s => {
  const c = state.config;
  if (c) for (const k of ['sections', 'people']) { const i = c[k].indexOf(s); if (i >= 0) return PALETTE[i % PALETTE.length]; }
  let h = 0; for (const ch of String(s || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return PALETTE[h % PALETTE.length];
};
const typeColor = k => { const i = (state.config?.types || []).indexOf(k); return i >= 0 ? TYPE_COLORS[i % TYPE_COLORS.length] : colorOf(k); };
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
  loadMonth(m).then(() => { if ((state.tab === 'resumo' || state.tab === 'mov') && periodTx()) state.enter = true; render(); }).catch(e => toast(e.message || 'Erro a carregar', true)).finally(() => loadingM.delete(m));
}

// ---------- views ----------
function setupView() {
  return `<div class="login">
    <div class="login-hero"><div class="logo">€</div><h1>Finanças</h1><p>As contas a dois, num só sítio.</p></div>
    <div class="card login-card">
      <form data-form="login" autocomplete="off">
        <label for="f-repo">Repo de dados</label>
        <input id="f-repo" name="repo" value="tomasngomes23-glitch/financas-dados" placeholder="utilizador/financas-dados" autocapitalize="off" spellcheck="false">
        <label for="f-token">Token do GitHub</label>
        <input id="f-token" name="token" type="password" placeholder="github_pat_…" autocomplete="off">
        <p class="hint">Precisa de <b>Contents · Read and write</b>. <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noopener">Criar token ↗</a></p>
        <label for="f-who">O teu nome</label>
        <input id="f-who" name="who" placeholder="Ex.: Tomás">
        <button class="btn primary block lg" style="margin-top:20px" ${state.busy ? 'disabled' : ''}>${state.busy ? '<span class="spin"></span> A entrar…' : 'Entrar'}</button>
      </form>
      <p class="fine">O token fica guardado apenas neste dispositivo.</p>
    </div></div>`;
}

function shell() {
  const tabs = [['resumo', 'chart', 'Resumo'], ['mov', 'list', 'Movimentos'], ['fixas', 'repeat', 'Fixas'], ['def', 'sliders', 'Definições']];
  const titles = { resumo: 'Resumo', mov: 'Movimentos', fixas: 'Fixas', def: 'Definições' };
  state.missingRate.clear();
  const body = !state.config ? skeleton() : ({ resumo: viewResumo, mov: viewMov, fixas: viewFixas, def: viewDef })[state.tab]();
  return `<header class="top">
      <div class="who">${avatar(S.who, 'md')}<div><div class="hi">Olá, ${esc(S.who)}</div><h1 class="ttl">${titles[state.tab]}</h1></div></div>
      <div class="row" style="gap:8px">${state.config?.currencies.length > 1 ? `<select class="cur" data-viewcur aria-label="Moeda de visualização">${state.config.currencies.map(c => `<option ${c === viewCur() ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>` : ''}
      <button class="icon-btn ${state.busy ? 'spinning' : ''}" data-act="refresh" aria-label="Atualizar">${ic('refresh')}</button></div>
    </header>
    ${state.missingRate.size ? `<div class="warn">${ic('zap')}<span>Sem taxa de câmbio para <b>${[...state.missingRate].map(esc).join(', ')}</b> — os totais podem estar errados. Define-a em Definições › Moedas.</span></div>` : ''}
    <main class="${state.enter ? 'enter' : ''}">${body}</main>
    ${state.config && (state.tab === 'mov' || state.tab === 'resumo') ? `<button class="fab" data-act="add" aria-label="Novo movimento">${ic('plus')}</button>` : ''}
    <nav class="tabs" aria-label="Navegação">${tabs.map(([k, i, l]) => `<button class="${state.tab === k ? 'on' : ''}" data-tab="${k}" ${state.tab === k ? 'aria-current="page"' : ''}>${ic(i)}<span>${l}</span></button>`).join('')}</nav>`;
}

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

function evoChart(tx, r) {
  const days = Math.round((pd(r.to) - pd(r.from)) / 864e5) + 1, byMonth = days > 62;
  const keys = byMonth ? periodMonths(r) : Array.from({ length: days }, (_, i) => addDays(r.from, i));
  const vals = Object.fromEntries(keys.map(k => [k, 0]));
  tx.filter(t => t.kind !== 'receita').forEach(t => { vals[byMonth ? t.date.slice(0, 7) : t.date] += conv(t); });
  const arr = keys.map(k => vals[k]), max = Math.max(...arr, 1), n = keys.length;
  const lab = k => byMonth ? cap1(new Date(k + '-01T00:00:00').toLocaleDateString('pt-PT', { month: 'short' })) : shortDate(k);
  const bars = keys.map((k, i) => `<i class="eb ${arr[i] === max ? 'mx' : ''}" style="height:${arr[i] ? Math.max(arr[i] / max * 100, 4) : 2}%" title="${esc(lab(k))}: ${eur(arr[i])}"></i>`).join('');
  const avg = sum(arr, x => x) / (byMonth ? n : days);
  return `<section class="card"><div class="card-h"><h2>${byMonth ? 'Gastos por mês' : 'Gastos por dia'}</h2><span class="small muted">média ${eur(avg)}/${byMonth ? 'mês' : 'dia'}</span></div>
    <div class="evo ${n <= 12 ? 'few' : ''}" role="img" aria-label="Evolução das despesas">${bars}</div>
    <div class="evo-l"><span>${lab(keys[0])}</span><span>máx. ${eur(max)}</span><span>${lab(keys[n - 1])}</span></div></section>`;
}

function donut(items, total) {
  let acc = 0;
  const segs = items.map(([k, v]) => {
    const p = v / total * 100;
    const s = `<circle r="15.9155" cx="21" cy="21" fill="none" stroke="${colorOf(k)}" stroke-width="5" stroke-dasharray="${p} ${100 - p}" stroke-dashoffset="${25 - acc}"/>`;
    acc += p; return s;
  }).join('');
  return `<svg viewBox="0 0 42 42" class="donut" role="img" aria-label="Despesas por secção"><circle r="15.9155" cx="21" cy="21" fill="none" stroke="var(--track)" stroke-width="5"/>${segs}<text x="21" y="20.3" text-anchor="middle" class="d-l">Total</text><text x="21" y="25.8" text-anchor="middle" class="d-v">${eur(total)}</text></svg>`;
}

function viewResumo() {
  const r = periodRange(), tx = periodTx();
  if (!tx) return periodBar() + skeleton();
  const inc = sum(tx.filter(t => t.kind === 'receita')), expTx = tx.filter(t => t.kind !== 'receita'), exp = sum(expTx), bal = inc - exp;
  const pct = inc ? Math.min(100, Math.round(exp / inc * 100)) : (exp ? 100 : 0);
  const group = (list, key) => { const m = {}; list.forEach(t => m[t[key] || '—'] = (m[t[key] || '—'] || 0) + conv(t)); return Object.entries(m).sort((a, b) => b[1] - a[1]); };
  const hero = `<section class="hero">
    <div class="hero-l">Saldo ${r.noun === 'mês' || r.noun === 'ano' ? 'do ' + r.noun : r.noun === 'semana' ? 'da semana' : 'do período'}</div>
    <div class="hero-v ${bal < 0 ? 'neg' : ''}" data-v="${bal}">${eur(bal)}</div>
    <div class="hero-bar" role="img" aria-label="${pct}% das receitas gasto"><i style="width:${pct}%"></i></div>
    <div class="hero-s">${inc ? `Gastaste ${pct}% do que recebeste` : (exp ? 'Sem receitas registadas neste período' : 'Ainda sem movimentos')}</div>
    <div class="hero-cols">
      <div class="hc"><span class="hd in">${ic('arrowDown')}</span><div><small>Receitas</small><b>${eur(inc)}</b></div></div>
      <div class="hc"><span class="hd out">${ic('arrowUp')}</span><div><small>Despesas</small><b>${eur(exp)}</b></div></div>
    </div></section>`;
  if (!tx.length) return periodBar() + hero + empty('inbox', 'Sem movimentos neste período', 'Carrega no + para adicionar o primeiro, ou gera as despesas fixas no separador Fixas.');
  if (exp <= 0) return periodBar() + hero;
  const bySec = group(expTx, 'section'), byType = group(expTx, 'type'), byWho = group(expTx, 'who');
  const whoMax = byWho[0]?.[1] || 1;
  return `${periodBar()}${hero}${evoChart(tx, r)}
  <section class="card"><div class="card-h"><h2>Fixas vs variáveis</h2></div>
    <div class="split" role="img" aria-label="Distribuição por tipo">${byType.map(([k, v]) => `<i style="width:${v / exp * 100}%;background:${typeColor(k)}"></i>`).join('')}</div>
    <div class="legend">${byType.map(([k, v]) => `<div class="lg"><span class="sw" style="--c:${typeColor(k)}"></span><span class="grow">${esc(k)}</span><b>${eur(v)}</b><span class="pc">${Math.round(v / exp * 100)}%</span></div>`).join('')}</div>
  </section>
  <section class="card"><div class="card-h"><h2>Por secção</h2></div>
    <div class="sec-wrap">${donut(bySec, exp)}
    <div class="legend grow">${bySec.map(([k, v]) => `<div class="lg"><span class="sw" style="--c:${colorOf(k)}"></span><span class="grow">${esc(k)}</span><b>${eur(v)}</b><span class="pc">${Math.round(v / exp * 100)}%</span></div>`).join('')}</div></div>
  </section>
  <section class="card"><div class="card-h"><h2>Por pessoa</h2></div>
    ${byWho.map(([k, v]) => `<div class="person">${avatar(k)}<div class="grow"><div class="row between"><span>${esc(k)}</span><b class="num">${eur(v)}</b></div><div class="bar"><i style="width:${v / whoMax * 100}%;background:${colorOf(k)}"></i></div></div></div>`).join('')}
  </section>`;
}

function viewMov() {
  const tx = periodTx();
  if (!tx) return periodBar() + skeleton();
  const f = state.filter, c = state.config;
  const nRev = tx.filter(t => t.review).length;
  const list = tx.filter(t => (!f.review || t.review) && (!f.section || t.section === f.section) && (!f.type || t.type === f.type) &&
    (!f.q || (t.description + ' ' + (t.notes || '') + ' ' + t.who + ' ' + t.section).toLowerCase().includes(f.q.toLowerCase())));
  const groups = {}; list.forEach(t => (groups[t.date] ||= []).push(t));
  const days = Object.keys(groups).sort().reverse();
  const opt = (arr, cur, all) => `<option value="">${all}</option>` + arr.map(x => `<option ${x === cur ? 'selected' : ''}>${esc(x)}</option>`).join('');
  const row = t => `<button type="button" class="tx" data-edit="${esc(t.id)}">
      <span class="tico" style="--c:${colorOf(t.section)}">${esc(initial(t.section))}</span>
      <span class="tmain"><span class="t">${esc(t.description || t.section)}</span><span class="tmeta">${t.review ? '<b class="rev">Rever</b> · ' : ''}${esc(t.section)} · ${esc(t.type)} · ${esc(t.who)}${t.auto ? ' · ' + ic('zap', 'mini') : ''}</span></span>
      <span class="amt ${t.kind === 'receita' ? 'pos' : ''}">${t.kind === 'receita' ? '+' : '−'}${money(t.amount, t.currency)}${(t.currency || 'EUR') !== viewCur() ? `<small class="conv">≈ ${eur(conv(t))}</small>` : ''}</span></button>`;
  const sIn = sum(list.filter(t => t.kind === 'receita')), sOut = sum(list.filter(t => t.kind !== 'receita'));
  return `${periodBar()}
  <div class="search">${ic('search')}<input data-filter="q" placeholder="Pesquisar movimentos" value="${esc(f.q)}" aria-label="Pesquisar"></div>
  <div class="pills"><select data-filter="section" aria-label="Secção">${opt(c.sections, f.section, 'Todas as secções')}</select>
    <select data-filter="type" aria-label="Tipo">${opt(c.types, f.type, 'Todos os tipos')}</select></div>
  ${nRev ? `<button type="button" class="reviewbar ${f.review ? 'on' : ''}" data-act="review">${ic('zap')}<span><b>${nRev}</b> do Apple Pay por rever${f.review ? ' — a mostrar só estes' : ''}</span></button>` : ''}
  <div class="sumline"><span>${list.length} movimento${list.length === 1 ? '' : 's'}</span><span><b class="neg">−${eur(sOut)}</b> <b class="pos">+${eur(sIn)}</b></span></div>
  ${days.length ? days.map(d => {
    const net = sum(groups[d].filter(t => t.kind === 'receita')) - sum(groups[d].filter(t => t.kind !== 'receita'));
    return `<div class="day-h"><span>${dayLabel(d)}</span><span class="${net > 0 ? 'pos' : ''}">${signedEur(net)}</span></div><div class="card list">${groups[d].map(row).join('')}</div>`;
  }).join('') : empty('inbox', tx.length ? 'Nada encontrado' : 'Sem movimentos', tx.length ? 'Tenta limpar a pesquisa ou os filtros.' : 'Carrega no + para adicionar o primeiro.')}`;
}

function viewFixas() {
  const rec = state.config.recurring;
  const out = sum(rec.filter(r => r.kind !== 'receita')), inn = sum(rec.filter(r => r.kind === 'receita'));
  return `<section class="card"><div class="row between">
      <div><div class="k">Despesas fixas / mês</div><div class="big">${eur(out)}</div>${inn ? `<div class="small muted">Receitas fixas: <span class="pos">${eur(inn)}</span></div>` : ''}</div>
      <button class="btn primary" data-act="addrec">${ic('plus')} Nova</button></div></section>
    ${rec.length ? `<div class="card list">${rec.map(r => `<button type="button" class="tx" data-editrec="${esc(r.id)}">
      <span class="tico day" style="--c:${colorOf(r.section)}"><b>${String(r.day).padStart(2, '0')}</b><small>dia</small></span>
      <span class="tmain"><span class="t">${esc(r.description)}</span><span class="tmeta">${esc(r.section)}${r.who ? ' · ' + esc(r.who) : ''}</span></span>
      <span class="amt ${r.kind === 'receita' ? 'pos' : ''}">${r.kind === 'receita' ? '+' : '−'}${money(r.amount, r.currency)}${(r.currency || 'EUR') !== viewCur() ? `<small class="conv">≈ ${eur(conv(r))}</small>` : ''}</span></button>`).join('')}</div>`
      : empty('repeat', 'Ainda não há fixas', 'Adiciona a renda, internet, salário… e gera-as todos os meses com um toque.')}
    <button class="btn primary block lg" data-act="genrec" ${rec.length ? '' : 'disabled'}>${ic('zap')} Gerar fixas de ${monthLabel(state.month)}</button>
    <p class="fine">Só cria as que ainda não existem nesse mês — é seguro carregar mais do que uma vez.</p>
    <div style="height:12px"></div>${monthNav()}`;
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
  return `<div class="rates"><div class="small muted" style="margin:14px 0 4px">Câmbio (opcional — vazio usa a taxa automática do BCE)</div>${others.map(c => `<div class="rate"><span class="muted">1 EUR =</span>
    <input data-rate="${esc(c)}" inputmode="decimal" aria-label="Taxa ${esc(c)}" placeholder="${autoRate(c) ? nf.format(autoRate(c)) : 'indisponível'}" value="${state.config.rates?.[c] ? esc(state.config.rates[c]) : ''}"><b>${esc(c)}</b></div>`).join('')}</div>`;
}
function walletBlock() {
  const cards = Object.entries(state.config.cards || {}), rules = state.config.rules || [];
  return (cards.length ? `<div class="small muted" style="margin-bottom:6px">Moeda de cada cartão</div>${cards.map(([k, v]) => `<div class="rate"><span class="grow">${esc(k)}</span><select data-card="${esc(k)}" style="width:auto" aria-label="Moeda de ${esc(k)}">${state.config.currencies.map(c => `<option ${c === v.currency ? 'selected' : ''}>${c}</option>`).join('')}</select></div>`).join('')}` : '<p class="small muted">Ainda não chegou nenhum movimento do Wallet.</p>')
    + (rules.length ? `<div class="small muted" style="margin:14px 0 6px">Regras aprendidas</div>${rules.map((r, i) => `<div class="rate"><span class="grow"><b>${esc(r.match)}</b> → ${esc(r.section)}</span><button class="icon-btn flat" data-delrule="${i}" aria-label="Apagar regra ${esc(r.match)}">${ic('x')}</button></div>`).join('')}` : '');
}
function viewDef() {
  const block = (icon, title, sub, inner) => `<section class="card"><div class="card-h"><h2>${ic(icon)} ${title}</h2></div><p class="small muted sub">${sub}</p>${inner}</section>`;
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
const segKind = kind => `<div class="seg" data-seg><button type="button" data-v="despesa" class="${kind !== 'receita' ? 'on neg-on' : ''}">${ic('arrowUp')} Despesa</button><button type="button" data-v="receita" class="${kind === 'receita' ? 'on' : ''}">${ic('arrowDown')} Receita</button></div>`;
const sheetHead = t => `<div class="grab"></div><div class="sheet-h"><h3>${t}</h3><button type="button" class="icon-btn flat" data-act="close" aria-label="Fechar">${ic('x')}</button></div>`;

function txForm(t) {
  const c = state.config, isNew = !t;
  t = t || { kind: 'despesa', date: state.month === ymOf(new Date()) ? todayStr() : state.month + '-01', section: c.sections[0], type: c.types[1] || c.types[0], who: S.who, amount: '', currency: defaultCur() };
  return modal(`<form data-form="tx">${sheetHead(isNew ? 'Novo movimento' : 'Editar movimento')}
    <input type="hidden" name="kind" value="${t.kind}">
    ${segKind(t.kind)}
    <div class="amount-wrap"><span class="cursym">${sym(t.currency || 'EUR')}</span><input class="amount" name="amount" inputmode="decimal" placeholder="0,00" value="${t.amount}" required ${isNew ? 'autofocus' : ''} aria-label="Valor"></div>
    ${curField(t.currency || 'EUR')}
    <label for="t-desc">Descrição</label><input id="t-desc" name="description" value="${esc(t.description || '')}" placeholder="Continente, renda, gasolina…">
    <label for="t-date">Data</label><input id="t-date" type="date" name="date" value="${t.date}" required>
    <label>Secção</label>${pick('section', [...new Set([...c.sections, t.section])], t.section)}
    <label>Tipo</label>${pick('type', [...new Set([...c.types, t.type])], t.type)}
    <label>Quem</label>${pick('who', [...new Set([...c.people, t.who])], t.who)}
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
    <input type="hidden" name="id" value="${r.id || ''}">
    <div class="sheet-actions">${isNew ? '' : `<button type="button" class="btn danger" data-act="delrec" aria-label="Apagar">${ic('trash')}</button>`}
      <button class="btn primary lg grow">${ic('save')} Guardar</button></div></form>`);
}

// ---------- ações ----------
async function saveTx(f) {
  const old = f.oldmonth.value, date = f.date.value, m = date.slice(0, 7), id = f.id.value || uid();
  const tx = { id, kind: f.kind.value, currency: f.currency.value, amount: Math.abs(parseAmount(f.amount.value)), description: f.description.value.trim(), date,
    section: f.section.value, type: f.type.value, who: f.who.value, notes: f.notes.value.trim(), updated: new Date().toISOString() };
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
  $('#dlg')?.close();
  await run(() => mutateConfig(c => { const i = c.recurring.findIndex(x => x.id === r.id); i >= 0 ? c.recurring[i] = r : c.recurring.push(r); }, 'fixa ' + r.description), 'Guardado ✓');
}
async function genRec() {
  const m = state.month, [y, mo] = m.split('-').map(Number), last = new Date(y, mo, 0).getDate();
  let added = 0;
  await run(async () => {
    await mutateMonth(m, a => {
      state.config.recurring.forEach(r => {
        const id = `rec-${r.id}-${m}`; // id determinístico → nunca duplica
        if (a.some(x => x.id === id)) return;
        a.push({ id, recurringId: r.id, kind: r.kind, currency: r.currency || 'EUR', amount: r.amount, description: r.description, date: `${m}-${String(Math.min(r.day, last)).padStart(2, '0')}`,
          section: r.section, type: 'Fixa', who: r.who || S.who, notes: '', updated: new Date().toISOString() });
        added++;
      });
    }, `gerar fixas ${m}`);
  });
  toast(added ? `${added} fixas criadas` : 'Já estava tudo gerado');
}
async function exportAll() {
  await run(async () => {
    const months = await listMonths(), out = { config: state.config, transactions: [] };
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
    }, 'importa config');
    state.months = {}; await loadMonth(state.month);
  }, 'Importado ✓');
}

// ---------- eventos ----------
document.addEventListener('click', e => {
  const t = e.target.closest('[data-tab],[data-act],[data-edit],[data-editrec],[data-del],[data-addval],[data-addcur],[data-delrule],[data-seg] button,[data-pick] button,[data-pmode]');
  if (!t) return;
  if (t.dataset.tab) { state.tab = t.dataset.tab; state.enter = true; return render(); }
  if (t.matches('[data-seg] button')) {
    const form = t.closest('form'); form.kind.value = t.dataset.v;
    t.parentNode.querySelectorAll('button').forEach(b => b.className = '');
    t.className = 'on' + (t.dataset.v === 'despesa' ? ' neg-on' : ''); return;
  }
  if (t.matches('[data-pick] button')) {
    const form = t.closest('form'); form[t.parentNode.dataset.pick].value = t.dataset.val;
    if (t.parentNode.dataset.pick === 'currency') { const sy = form.querySelector('.cursym'); if (sy) sy.textContent = sym(t.dataset.val); }
    t.parentNode.querySelectorAll('button').forEach(b => b.classList.toggle('on', b === t)); return;
  }
  if (t.dataset.addcur) return addCurrency(t.dataset.addcur);
  if (t.dataset.delrule) { const i = +t.dataset.delrule; return run(() => mutateConfig(c => { c.rules.splice(i, 1); }, 'apaga regra')); }
  if (t.dataset.pmode) {
    const p = state.period, prev = periodRange(), td = todayStr(); p.mode = t.dataset.pmode;
    if (p.mode === 'week') p.weekStart = mondayOf(td >= prev.from && td <= prev.to ? td : prev.from);
    if (p.mode === 'year') p.year = +prev.from.slice(0, 4);
    if (p.mode === 'custom') { p.from = prev.from; p.to = prev.to; }
    if (p.mode === 'month') state.month = prev.from.slice(0, 7);
    state.enter = true; return render();
  }
  if (t.dataset.edit) { const x = anyTx().find(x => x.id === t.dataset.edit); return x && txForm(x); }
  if (t.dataset.editrec) return recForm(state.config.recurring.find(x => x.id === t.dataset.editrec));
  if (t.dataset.del) { const [k, i] = t.dataset.del.split(':'); const v = state.config[k][+i]; if (k === 'currencies' && state.config.currencies.length <= 1) return toast('Tem de existir pelo menos uma moeda', true); if (!confirm(`Remover "${v}"? (os movimentos antigos mantêm o valor)`)) return;
    return run(() => mutateConfig(c => { c[k] = c[k].filter(x => x !== v); }, `remove ${v}`)); }
  if (t.dataset.addval) { const k = t.dataset.addval, inp = $(`[data-newval="${k}"]`); let v = inp.value.trim(); if (!v) return;
    if (k === 'currencies') { v = v.toUpperCase(); const ok = /^[A-Z]{3}$/.test(v) && (!Intl.supportedValuesOf || Intl.supportedValuesOf('currency').includes(v)); if (!ok) return toast('Código de moeda inválido (ex.: SEK, USD, GBP)', true); }
    return run(() => mutateConfig(c => { if (!c[k].includes(v)) c[k].push(v); }, `adiciona ${v}`)); }
  switch (t.dataset.act) {
    case 'mprev': state.month = shiftMonth(state.month, -1); return render();
    case 'mnext': state.month = shiftMonth(state.month, 1); return render();
    case 'review': state.filter.review = !state.filter.review; return render();
    case 'prev': case 'next': {
      const d = t.dataset.act === 'prev' ? -1 : 1, p = state.period;
      if (p.mode === 'week') p.weekStart = addDays(periodRange().from, 7 * d);
      else if (p.mode === 'year') p.year += d;
      else state.month = shiftMonth(state.month, d);
      state.enter = true; return render();
    }
    case 'add': return txForm();
    case 'addrec': return recForm();
    case 'refresh': state.months = {}; return refresh();
    case 'close': return $('#dlg')?.close();
    case 'deltx': { const f = $('#dlg form'); return delTx(f.id.value, f.oldmonth.value); }
    case 'delrec': { const id = $('#dlg form').id.value; if (!confirm('Apagar esta fixa? (os movimentos já gerados ficam)')) return;
      $('#dlg')?.close(); return run(() => mutateConfig(c => { c.recurring = c.recurring.filter(x => x.id !== id); }, 'apaga fixa')); }
    case 'genrec': return genRec();
    case 'export': return exportAll();
    case 'logout': return logout();
  }
});
document.addEventListener('submit', e => {
  const f = e.target; if (!f.dataset.form) return; e.preventDefault();
  ({ login: doLogin, tx: saveTx, rec: saveRec })[f.dataset.form](f);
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

// ---------- arranque ----------
function countUp() {
  const el = $('.hero-v'); if (!el || matchMedia('(prefers-reduced-motion:reduce)').matches) return;
  const to = +el.dataset.v, t0 = performance.now();
  const step = t => { const k = Math.min(1, (t - t0) / 650); el.textContent = eur(to * (1 - Math.pow(1 - k, 3))); if (k < 1 && el.isConnected) requestAnimationFrame(step); };
  requestAnimationFrame(step);
}
function render() {
  if (document.activeElement?.closest?.('dialog')) return; // não mexe enquanto há modal aberto
  const enter = state.enter;
  $('#app').innerHTML = S ? shell() : setupView();
  if (enter) { state.enter = false; countUp(); }
}
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
render();
if (S) refresh();
