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

async function allowed(auth) {
  if (!auth.startsWith('Bearer ')) return false;
  const r = await fetch('https://api.github.com/repos/' + DATA_REPO, { headers: { Authorization: auth, 'User-Agent': 'financas-worker', Accept: 'application/vnd.github+json' } });
  return r.ok && (await r.json()).permissions?.push === true;
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'GET') return json(405, { error: 'só leitura' });
    const path = new URL(req.url).pathname;
    try {
      // /teste diz apenas se o Trading 212 aceitou a chave; não mostra dados
      if (path === '/teste') return json(200, { trading212: (await t212('account/summary', env)).status });
      if (!await allowed(req.headers.get('Authorization') || '')) return json(401, { error: 'sem autorização' });
      const [summary, positions] = await Promise.all([t212('account/summary', env), t212('positions', env)]);
      const bad = [summary, positions].find(x => !x.data);
      if (bad) return json(502, { error: 'Trading 212 respondeu ' + bad.status });
      return json(200, { at: new Date(summary.at).toISOString(), summary: summary.data, positions: positions.data });
    } catch { return json(502, { error: 'falha a contactar o serviço' }); }
  }
};
