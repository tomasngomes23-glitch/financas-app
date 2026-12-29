'use strict';
/* Finanças — PWA estática. Os dados vivem num repo GitHub (privado) como JSON:
 *   config.json        secções, tipos, pessoas, despesas fixas recorrentes
 *   data/AAAA-MM.json  movimentos de cada mês
 * Login = token GitHub (fine-grained, só com acesso ao repo de dados).
 * Nada fica guardado no dispositivo além das credenciais (localStorage) e cache. */

// ---------- utils ----------
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const eur = n => new Intl.NumberFormat('pt-PT', { style: 'currency', currency: 'EUR' }).format(n || 0);
const ymOf = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
const shiftMonth = (m, n) => { const [y, mo] = m.split('-').map(Number); return ymOf(new Date(y, mo - 1 + n, 1)); };
const monthLabel = m => { const [y, mo] = m.split('-').map(Number); return new Date(y, mo - 1, 1).toLocaleDateString('pt-PT', { month: 'long', year: 'numeric' }); };
const todayStr = () => { const d = new Date(); return `${ymOf(d)}-${String(d.getDate()).padStart(2, '0')}`; };
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const sum = (arr, f = x => x.amount) => arr.reduce((a, x) => a + (+f(x) || 0), 0);
const parseAmount = s => parseFloat(String(s).replace(',', '.')) || 0;

const DEFAULT_CONFIG = {
  people: [],
  sections: ['Casa', 'Alimentação', 'Transportes', 'Saúde', 'Lazer', 'Subscrições', 'Poupança', 'Outros', 'Salário'],
  types: ['Fixa', 'Variável', 'Pontual'],
  recurring: []
};

// ---------- estado ----------
const LS = 'financas.login';
let S = JSON.parse(localStorage.getItem(LS) || 'null'); // {repo, branch, token, who}
const state = { tab: 'resumo', month: ymOf(new Date()), config: null, months: {}, filter: { q: '', section: '', type: '' }, busy: 0 };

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
  state.config = normConfig(await mutate('config.json', DEFAULT_CONFIG, fn, msg));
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
const refresh = () => run(async () => { await loadConfig(); await loadMonth(state.month); });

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
      await loadConfig(); await loadMonth(state.month);
    } catch (e) { S = null; localStorage.removeItem(LS); throw e; } // volta sempre ao ecrã de login em caso de erro
  }, 'Sessão iniciada');
}
function logout() {
  if (!confirm('Terminar sessão neste dispositivo?')) return;
  localStorage.removeItem(LS); S = null; state.config = null; state.months = {}; render();
}

// ---------- views ----------
function setupView() {
  return `<div class="setup card">
    <h1>💶 Finanças</h1>
    <p class="muted small">Entra com o repo de dados e o teu token do GitHub. Fica só guardado neste dispositivo.</p>
    <form data-form="login">
      <label>Repo de dados (dono/nome)</label><input name="repo" placeholder="tomas/financas-dados" autocapitalize="off" autocomplete="off">
      <label>Token GitHub (fine-grained, Contents: read/write)</label><input name="token" type="password" autocomplete="off">
      <label>O teu nome</label><input name="who" placeholder="Tomás">
      <p><button class="btn primary" style="width:100%" ${state.busy ? 'disabled' : ''}>${state.busy ? '<span class="spin"></span> A entrar…' : 'Entrar'}</button></p>
    </form>
  </div>`;
}

function shell() {
  const tabs = [['resumo', '📊', 'Resumo'], ['mov', '🧾', 'Movimentos'], ['fixas', '🔁', 'Fixas'], ['def', '⚙️', 'Definições']];
  let body = '';
  if (!state.config) body = '<p class="muted" style="text-align:center;margin-top:40px"><span class="spin"></span> A carregar…</p>';
  else body = ({ resumo: viewResumo, mov: viewMov, fixas: viewFixas, def: viewDef })[state.tab]();
  return `<header class="top"><div class="title">💶 Finanças ${state.busy ? '<span class="spin"></span>' : ''}</div>
      <div class="row"><span class="small muted">${esc(S.who)}</span><button class="btn icon" data-act="refresh" title="Atualizar">⟳</button></div></header>
    ${body}
    ${state.tab === 'mov' || state.tab === 'resumo' ? '<button class="fab" data-act="add" aria-label="Novo movimento">+</button>' : ''}
    <nav class="tabs">${tabs.map(([k, i, l]) => `<button class="${state.tab === k ? 'on' : ''}" data-tab="${k}"><span>${i}</span>${l}</button>`).join('')}</nav>`;
}

const monthNav = () => `<div class="monthnav"><button class="btn icon" data-act="prev">‹</button><div class="m">${monthLabel(state.month)}</div><button class="btn icon" data-act="next">›</button></div>`;
const monthTx = () => state.months[state.month];

function viewResumo() {
  const tx = monthTx();
  if (!tx) { loadMonth(state.month).then(render); return monthNav() + '<p class="muted" style="text-align:center"><span class="spin"></span></p>'; }
  const inc = sum(tx.filter(t => t.kind === 'receita')), expTx = tx.filter(t => t.kind !== 'receita'), exp = sum(expTx), bal = inc - exp;
  const group = (list, key) => { const m = {}; list.forEach(t => m[t[key] || '—'] = (m[t[key] || '—'] || 0) + t.amount); return Object.entries(m).sort((a, b) => b[1] - a[1]); };
  const bySec = group(expTx, 'section'), byType = group(expTx, 'type'), byWho = group(expTx, 'who');
  const max = bySec[0]?.[1] || 1;
  const colors = ['#0f766e', '#d97706', '#6366f1', '#db2777', '#0891b2'];
  return `${monthNav()}
  <div class="grid3">
    <div class="stat"><span class="muted small">Receitas</span><b class="pos">${eur(inc)}</b></div>
    <div class="stat"><span class="muted small">Despesas</span><b class="neg">${eur(exp)}</b></div>
    <div class="stat"><span class="muted small">Saldo</span><b class="${bal < 0 ? 'neg' : 'pos'}">${eur(bal)}</b></div>
  </div>
  ${!tx.length ? '<p class="muted" style="text-align:center;margin-top:30px">Sem movimentos neste mês.</p>' : `
  <h2>Por tipo</h2><div class="card">
    <div class="split">${byType.map(([k, v], i) => `<i style="width:${v / exp * 100}%;background:${colors[i % 5]}"></i>`).join('')}</div>
    ${byType.map(([k, v], i) => `<div class="row between small" style="margin-top:6px"><span><span style="color:${colors[i % 5]}">●</span> ${esc(k)}</span><span>${eur(v)} <span class="muted">(${Math.round(v / exp * 100)}%)</span></span></div>`).join('')}
  </div>
  <h2>Por secção</h2><div class="card">
    ${bySec.map(([k, v]) => `<div style="margin-bottom:10px"><div class="row between"><span>${esc(k)}</span><b>${eur(v)}</b></div><div class="bar exp"><i style="width:${v / max * 100}%"></i></div></div>`).join('')}
  </div>
  <h2>Por pessoa</h2><div class="card">
    ${byWho.map(([k, v]) => `<div class="row between" style="padding:3px 0"><span>${esc(k)}</span><b>${eur(v)}</b></div>`).join('')}
  </div>`}`;
}

function viewMov() {
  const tx = monthTx();
  if (!tx) { loadMonth(state.month).then(render); return monthNav() + '<p class="muted" style="text-align:center"><span class="spin"></span></p>'; }
  const f = state.filter, c = state.config;
  const list = tx.filter(t => (!f.section || t.section === f.section) && (!f.type || t.type === f.type) &&
    (!f.q || (t.description + ' ' + (t.notes || '') + ' ' + t.who).toLowerCase().includes(f.q.toLowerCase()))).slice().reverse();
  const opt = (arr, sel, all) => `<option value="">${all}</option>` + arr.map(x => `<option ${x === sel ? 'selected' : ''}>${esc(x)}</option>`).join('');
  return `${monthNav()}
  <div class="filters"><input data-filter="q" placeholder="Pesquisar…" value="${esc(f.q)}">
    <select data-filter="section">${opt(c.sections, f.section, 'Secção')}</select>
    <select data-filter="type">${opt(c.types, f.type, 'Tipo')}</select></div>
  <div class="card" style="padding:4px 12px">
    ${list.length ? list.map(t => `<div class="tx" data-edit="${esc(t.id)}">
      <div class="d"><b>${t.date.slice(8)}</b>${new Date(t.date).toLocaleDateString('pt-PT', { month: 'short' })}</div>
      <div class="grow"><div class="t">${esc(t.description || t.section)}</div>
        <div class="small"><span class="tag ${t.type === 'Fixa' ? 'fixa' : ''}">${esc(t.type)}</span><span class="tag">${esc(t.section)}</span><span class="muted">${esc(t.who)}</span></div></div>
      <div class="amt ${t.kind === 'receita' ? 'pos' : ''}">${t.kind === 'receita' ? '+' : '−'}${eur(t.amount)}</div></div>`).join('')
      : '<p class="muted" style="text-align:center">Nada para mostrar.</p>'}
  </div>`;
}

function viewFixas() {
  const rec = state.config.recurring;
  const tot = sum(rec.filter(r => r.kind !== 'receita'));
  return `<div class="card"><div class="row between"><div><b>Despesas/receitas fixas</b><div class="small muted">Total mensal de despesas: ${eur(tot)}</div></div>
    <button class="btn primary" data-act="addrec">+ Nova</button></div></div>
    <div class="card" style="padding:4px 12px">
    ${rec.length ? rec.map(r => `<div class="tx" data-editrec="${esc(r.id)}">
      <div class="d"><b>${String(r.day).padStart(2, '0')}</b>dia</div>
      <div class="grow"><div class="t">${esc(r.description)}</div><div class="small"><span class="tag">${esc(r.section)}</span><span class="muted">${esc(r.who || '')}</span></div></div>
      <div class="amt ${r.kind === 'receita' ? 'pos' : ''}">${r.kind === 'receita' ? '+' : '−'}${eur(r.amount)}</div></div>`).join('')
      : '<p class="muted" style="text-align:center">Ainda não há fixas (renda, internet, salário…).</p>'}
    </div>
    <button class="btn primary" style="width:100%" data-act="genrec" ${rec.length ? '' : 'disabled'}>Gerar fixas de ${monthLabel(state.month)}</button>
    <p class="small muted">Só cria as que ainda não existem nesse mês — podes carregar as vezes que quiseres (também é seguro se a outra pessoa o fizer ao mesmo tempo).</p>
    ${monthNav()}`;
}

function chips(key) {
  return `<div class="chips">${state.config[key].map((x, i) => `<span class="chip">${esc(x)}<button data-del="${key}:${i}" aria-label="Remover">×</button></span>`).join('')}</div>
  <div class="row" style="margin-top:8px"><input data-newval="${key}" placeholder="Adicionar…"><button class="btn" data-addval="${key}">+</button></div>`;
}
function viewDef() {
  return `<div class="card"><b>Secções</b><div class="small muted" style="margin-bottom:8px">Casa, Carro, Lazer…</div>${chips('sections')}</div>
  <div class="card"><b>Tipos</b><div class="small muted" style="margin-bottom:8px">Fixa, Variável…</div>${chips('types')}</div>
  <div class="card"><b>Pessoas</b><div class="small muted" style="margin-bottom:8px">Quem aparece nos movimentos</div>${chips('people')}</div>
  <div class="card"><b>Backup / Importar</b><div class="small muted" style="margin-bottom:8px">Os dados já estão no git; isto serve para levar para outro lado ou carregar histórico.</div>
    <div class="row"><button class="btn" data-act="export">⬇ Exportar tudo</button><label class="btn" style="margin:0;color:var(--text)">⬆ Importar<input type="file" accept=".json" data-import hidden></label></div></div>
  <div class="card"><div class="small muted">Repo: <code>${esc(S.repo)}</code> · ramo <code>${esc(S.branch)}</code></div>
    <p><button class="btn danger" data-act="logout">Terminar sessão</button></p></div>`;
}

// ---------- modal ----------
function modal(html) {
  let d = $('#dlg'); if (d) d.remove();
  d = document.createElement('dialog'); d.id = 'dlg'; d.innerHTML = html; document.body.appendChild(d);
  d.addEventListener('close', () => d.remove()); d.addEventListener('click', e => { if (e.target === d) d.close(); });
  d.showModal(); return d;
}
const sel = (name, arr, cur) => `<select name="${name}">${arr.map(x => `<option ${x === cur ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select>`;

function txForm(t) {
  const c = state.config, isNew = !t;
  t = t || { kind: 'despesa', date: state.month === ymOf(new Date()) ? todayStr() : state.month + '-01', section: c.sections[0], type: c.types[1] || c.types[0], who: S.who, amount: '' };
  const d = modal(`<form data-form="tx"><h3>${isNew ? 'Novo movimento' : 'Editar movimento'}</h3>
    <input type="hidden" name="kind" value="${t.kind}">
    <label>Tipo</label><div class="seg" data-seg><button type="button" data-v="despesa" class="${t.kind !== 'receita' ? 'on neg-on' : ''}">Despesa</button><button type="button" data-v="receita" class="${t.kind === 'receita' ? 'on' : ''}">Receita</button></div>
    <label>Valor (€)</label><input name="amount" inputmode="decimal" value="${t.amount}" required autofocus>
    <label>Descrição</label><input name="description" value="${esc(t.description || '')}" placeholder="Continente, renda, gasolina…">
    <div class="row"><div class="grow"><label>Data</label><input type="date" name="date" value="${t.date}" required></div>
      <div class="grow"><label>Quem</label>${sel('who', [...new Set([...c.people, t.who])], t.who)}</div></div>
    <div class="row"><div class="grow"><label>Secção</label>${sel('section', [...new Set([...c.sections, t.section])], t.section)}</div>
      <div class="grow"><label>Tipo</label>${sel('type', [...new Set([...c.types, t.type])], t.type)}</div></div>
    <label>Notas</label><textarea name="notes" rows="2">${esc(t.notes || '')}</textarea>
    <input type="hidden" name="id" value="${t.id || ''}"><input type="hidden" name="oldmonth" value="${t.date ? t.date.slice(0, 7) : ''}">
    <div class="row between" style="margin-top:14px">${isNew ? '<span></span>' : '<button type="button" class="btn danger" data-act="deltx">Apagar</button>'}
      <div class="row"><button type="button" class="btn" data-act="close">Cancelar</button><button class="btn primary">Guardar</button></div></div></form>`);
  return d;
}

function recForm(r) {
  const c = state.config, isNew = !r;
  r = r || { kind: 'despesa', day: 1, section: c.sections[0], type: 'Fixa', who: S.who, amount: '' };
  modal(`<form data-form="rec"><h3>${isNew ? 'Nova fixa' : 'Editar fixa'}</h3>
    <input type="hidden" name="kind" value="${r.kind}">
    <label>Tipo</label><div class="seg" data-seg><button type="button" data-v="despesa" class="${r.kind !== 'receita' ? 'on neg-on' : ''}">Despesa</button><button type="button" data-v="receita" class="${r.kind === 'receita' ? 'on' : ''}">Receita</button></div>
    <label>Descrição</label><input name="description" value="${esc(r.description || '')}" required placeholder="Renda, internet, salário…">
    <div class="row"><div class="grow"><label>Valor (€)</label><input name="amount" inputmode="decimal" value="${r.amount}" required></div>
      <div class="grow"><label>Dia do mês</label><input name="day" type="number" min="1" max="31" value="${r.day}" required></div></div>
    <div class="row"><div class="grow"><label>Secção</label>${sel('section', [...new Set([...c.sections, r.section])], r.section)}</div>
      <div class="grow"><label>Quem</label>${sel('who', [...new Set([...c.people, r.who])], r.who)}</div></div>
    <input type="hidden" name="id" value="${r.id || ''}">
    <div class="row between" style="margin-top:14px">${isNew ? '<span></span>' : '<button type="button" class="btn danger" data-act="delrec">Apagar</button>'}
      <div class="row"><button type="button" class="btn" data-act="close">Cancelar</button><button class="btn primary">Guardar</button></div></div></form>`);
}

// ---------- ações ----------
async function saveTx(f) {
  const old = f.oldmonth.value, date = f.date.value, m = date.slice(0, 7), id = f.id.value || uid();
  const tx = { id, kind: f.kind.value, amount: Math.abs(parseAmount(f.amount.value)), description: f.description.value.trim(), date,
    section: f.section.value, type: f.type.value, who: f.who.value, notes: f.notes.value.trim(), updated: new Date().toISOString() };
  if (!tx.amount) return toast('Valor inválido', true);
  const label = `${tx.kind} ${tx.description || tx.section} ${tx.amount}€`;
  $('#dlg')?.close();
  await run(async () => {
    if (old && old !== m) await mutateMonth(old, a => { const i = a.findIndex(x => x.id === id); if (i >= 0) a.splice(i, 1); }, 'move ' + id);
    await mutateMonth(m, a => { const i = a.findIndex(x => x.id === id); i >= 0 ? a[i] = tx : a.push(tx); }, label);
    if (m !== state.month && !state.months[state.month]) await loadMonth(state.month);
  }, 'Guardado ✓');
}
async function delTx(id, m) {
  if (!confirm('Apagar este movimento?')) return;
  $('#dlg')?.close();
  await run(() => mutateMonth(m, a => { const i = a.findIndex(x => x.id === id); if (i >= 0) a.splice(i, 1); }, 'apaga ' + id), 'Apagado');
}
async function saveRec(f) {
  const r = { id: f.id.value || uid(), kind: f.kind.value, description: f.description.value.trim(), amount: Math.abs(parseAmount(f.amount.value)),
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
        a.push({ id, recurringId: r.id, kind: r.kind, amount: r.amount, description: r.description, date: `${m}-${String(Math.min(r.day, last)).padStart(2, '0')}`,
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
    txs.forEach(t => { if (!t.date) return; t.id ||= uid(); t.amount = Math.abs(+t.amount || 0); t.kind ||= 'despesa'; (byM[t.date.slice(0, 7)] ||= []).push(t); });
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
  const t = e.target.closest('[data-tab],[data-act],[data-edit],[data-editrec],[data-del],[data-addval],[data-seg] button');
  if (!t) return;
  if (t.dataset.tab) { state.tab = t.dataset.tab; return render(); }
  if (t.matches('[data-seg] button')) {
    const form = t.closest('form'); form.kind.value = t.dataset.v;
    t.parentNode.querySelectorAll('button').forEach(b => b.className = '');
    t.className = 'on' + (t.dataset.v === 'despesa' ? ' neg-on' : ''); return;
  }
  if (t.dataset.edit) { const x = monthTx().find(x => x.id === t.dataset.edit); return x && txForm(x); }
  if (t.dataset.editrec) return recForm(state.config.recurring.find(x => x.id === t.dataset.editrec));
  if (t.dataset.del) { const [k, i] = t.dataset.del.split(':'); const v = state.config[k][+i]; if (!confirm(`Remover "${v}"? (os movimentos antigos mantêm o valor)`)) return;
    return run(() => mutateConfig(c => { c[k] = c[k].filter(x => x !== v); }, `remove ${v}`)); }
  if (t.dataset.addval) { const k = t.dataset.addval, inp = $(`[data-newval="${k}"]`), v = inp.value.trim(); if (!v) return;
    return run(() => mutateConfig(c => { if (!c[k].includes(v)) c[k].push(v); }, `adiciona ${v}`)); }
  switch (t.dataset.act) {
    case 'prev': state.month = shiftMonth(state.month, -1); return render();
    case 'next': state.month = shiftMonth(state.month, 1); return render();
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
document.addEventListener('change', e => { if (e.target.matches('[data-import]') && e.target.files[0]) { importFile(e.target.files[0]); e.target.value = ''; } });
document.addEventListener('visibilitychange', () => { if (!document.hidden && S && state.config && !state.busy) { state.months = {}; refresh(); } });

// ---------- arranque ----------
function render() {
  const keep = document.activeElement?.matches?.('[data-filter]') || document.activeElement?.closest?.('dialog');
  if (keep && document.activeElement.closest('dialog')) return; // não mexe enquanto há modal aberto
  $('#app').innerHTML = S ? shell() : setupView();
}
if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
render();
if (S) refresh();
