// Cloudflare Worker: intermediário entre a app e o Trading 212 (só leitura).
// Publicado pela Cloudflare a partir do ramo main (ver wrangler.toml).
// Segredos a criar no Worker: T212_KEY e T212_SECRET. Nunca os escrever neste ficheiro.
const APP_ORIGIN = 'https://tomasngomes23-glitch.github.io';
const DATA_REPO = 'tomasngomes23-glitch/financas-dados'; // só quem tem escrita neste repo vê os dados
const T212 = 'https://live.trading212.com/api/v0/equity/';

const cors = { 'Access-Control-Allow-Origin': APP_ORIGIN, 'Access-Control-Allow-Headers': 'Authorization', 'Access-Control-Allow-Methods': 'GET', 'Vary': 'Origin' };
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

// pequena memória para não ultrapassar o limite de pedidos do Trading 212
const cache = {};
async function t212(path, env) {
  const hit = cache[path];
  if (hit && Date.now() - hit.at < 10000) return hit;
  const r = await fetch(T212 + path, { headers: { Authorization: 'Basic ' + btoa(`${env.T212_KEY}:${env.T212_SECRET}`) } });
  const out = { at: Date.now(), status: r.status, data: r.ok ? await r.json() : null };
  if (r.ok) cache[path] = out;
  return out;
}

// ---------- histórico (para o gráfico e as últimas 24h) ----------
async function fetchAll(env) {
  const [summary, positions] = await Promise.all([t212('account/summary', env), t212('positions', env)]);
  return { summary, positions, bad: [summary, positions].find(x => !x.data) };
}
// um ponto por hora durante 8 dias; antes disso, um por dia (até 2 anos)
export function prune(list, now) {
  const recent = now - 8 * 864e5, old = now - 730 * 864e5, byDay = new Map(), out = [];
  for (const h of list) {
    const t = Date.parse(h.t);
    if (t >= recent) out.push(h); else if (t >= old) byDay.set(h.t.slice(0, 10), h);
  }
  return [...byDay.values(), ...out];
}
async function record(env, data) {
  if (!env.HIST) return [];
  const list = await env.HIST.get('hist', 'json') || [];
  const inv = data.summary.data.investments || {};
  const p = Object.fromEntries((data.positions.data || []).map(x => [x.instrument?.ticker || x.ticker, [x.walletImpact?.currentValue || 0, x.quantity || 0]]));
  const now = Date.now();
  list.push({ t: new Date(now).toISOString(), v: inv.currentValue || 0, c: inv.totalCost || 0, p });
  const next = prune(list, now);
  await env.HIST.put('hist', JSON.stringify(next));
  return next;
}

async function allowed(auth) {
  if (!auth.startsWith('Bearer ')) return false;
  const r = await fetch('https://api.github.com/repos/' + DATA_REPO, { headers: { Authorization: auth, 'User-Agent': 'financas-worker', Accept: 'application/vnd.github+json' } });
  return r.ok && (await r.json()).permissions?.push === true;
}

export default {
  async scheduled(event, env) {
    const data = await fetchAll(env);
    if (!data.bad) await record(env, data);
  },
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'GET') return json(405, { error: 'só leitura' });
    const path = new URL(req.url).pathname;
    try {
      // /teste diz apenas se o Trading 212 aceitou a chave; não mostra dados
      if (path === '/teste') return json(200, { trading212: (await t212('account/summary', env)).status });
      if (!await allowed(req.headers.get('Authorization') || '')) return json(401, { error: 'sem autorização' });
      const data = await fetchAll(env), { summary, positions, bad } = data;
      if (bad) return json(502, { error: 'Trading 212 respondeu ' + bad.status });
      let history = await env.HIST?.get('hist', 'json') || [];
      if (!history.length) history = await record(env, data); // primeiro ponto, sem esperar pela hora certa
      return json(200, { at: new Date(summary.at).toISOString(), summary: summary.data, positions: positions.data, history });
    } catch { return json(502, { error: 'falha a contactar o serviço' }); }
  }
};
