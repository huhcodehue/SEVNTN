// services/kv.js - tiny Redis-style store with three back ends:
//   1. Upstash / Vercel KV over REST        (KV_REST_API_URL + KV_REST_API_TOKEN)  -> use this on Vercel
//   2. In-memory + a JSON file on disk      (DATA_FILE=/var/lib/bluebee/data.json)  -> use this on a single VPS (run ONE process)
//   3. In-memory only                       (nothing set)                           -> local development / tests
const fs = require('fs');
const path = require('path');

// Finds the database credentials. Accepts the usual names AND prefixed ones (Vercel lets you pick a prefix such as
// STORAGE_KV_REST_API_URL / STORAGE_REST_API_URL when you connect an Upstash store).
let conf = null;
function findConf() {
  if (conf) return conf;
  const e = process.env;
  for (const [u, t] of [['KV_REST_API_URL', 'KV_REST_API_TOKEN'], ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']]) {
    if (e[u] && e[t]) return (conf = { url: e[u].replace(/\/+$/, ''), token: e[t] });
  }
  for (const k of Object.keys(e)) {
    const m = k.match(/^(.*?)(KV_REST_API_URL|UPSTASH_REDIS_REST_URL|REST_API_URL)$/);
    if (!m || !e[k]) continue;
    const token = e[m[1] + m[2].replace('URL', 'TOKEN')];
    if (token) return (conf = { url: e[k].replace(/\/+$/, ''), token });
  }
  return null;
}
const url = () => (findConf() || {}).url || '';
const token = () => (findConf() || {}).token || '';
const enabled = () => !!findConf();

// On Vercel every function instance has its OWN memory. Falling back to memory there makes data (users, editors, sessions)
// appear and vanish depending on which instance answers: random "invalid password" and "session ended". So refuse instead.
const NO_DB_MESSAGE = 'The database is not connected. In Vercel, add the Upstash Redis integration to this project (Storage tab) for every environment you use (Production and Preview), then redeploy.';
const mustUseDatabase = () => !!process.env.VERCEL && !enabled();
const mode = () => (enabled() ? 'upstash' : (process.env.DATA_FILE ? 'file' : 'memory'));

async function post(path, body) {
  const res = await fetch(url() + path, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw new Error(`KV request failed (${res.status})${data && data.error ? ': ' + data.error : ''}`);
  return data;
}

const str = (a) => (typeof a === 'number' ? a : String(a));

async function cmd(...args) {
  args = args.map(str);
  if (mustUseDatabase()) throw new Error(NO_DB_MESSAGE);
  if (!enabled()) return mem(args);
  const d = await post('', args);
  if (d && d.error) throw new Error(d.error);
  return d.result;
}

async function pipeline(cmds) {
  if (!cmds.length) return [];
  cmds = cmds.map((c) => c.map(str));
  if (mustUseDatabase()) throw new Error(NO_DB_MESSAGE);
  if (!enabled()) return cmds.map(mem);
  const d = await post('/pipeline', cmds);
  return d.map((x) => { if (x.error) throw new Error(x.error); return x.result; });
}

/* ---------- in-memory store (subset of Redis), optionally persisted to DATA_FILE ---------- */
const store = new Map();
const expiry = new Map();
const DATA_FILE = process.env.DATA_FILE || '';
const WRITE_OPS = new Set(['SET', 'DEL', 'INCR', 'EXPIRE', 'SADD', 'SREM', 'LPUSH', 'LTRIM', 'LREM']);
let dirty = false;
let saveTimer = null;
let lastBackup = 0;

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    const now = Date.now();
    for (const [k, e] of Object.entries(raw.data || {})) {
      const until = raw.exp && raw.exp[k];
      if (until && until <= now) continue;
      store.set(k, e.t === 's' ? new Set(e.v) : e.v);
      if (until) expiry.set(k, until);
    }
    console.log(`[Data] Loaded ${store.size} keys from ${DATA_FILE}`);
  } catch (err) {
    if (err.code !== 'ENOENT') console.error(`[Data] Could not read ${DATA_FILE}: ${err.message}`);
  }
}

function saveNow() {
  if (!DATA_FILE || !dirty) return;
  dirty = false;
  try {
    const now = Date.now();
    const data = {};
    const exp = {};
    for (const [k, v] of store) {
      const until = expiry.get(k);
      if (until && until <= now) continue;
      data[k] = v instanceof Set ? { t: 's', v: [...v] } : { t: Array.isArray(v) ? 'l' : 'k', v };
      if (until) exp[k] = until;
    }
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    if (fs.existsSync(DATA_FILE) && now - lastBackup > 10 * 60000) {   // keep a rolling copy of the previous version
      try { fs.copyFileSync(DATA_FILE, `${DATA_FILE}.bak`); lastBackup = now; } catch { /* ignore */ }
    }
    const tmp = `${DATA_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, data, exp }), { mode: 0o600 });
    fs.renameSync(tmp, DATA_FILE);                                      // atomic: never a half-written file
  } catch (err) {
    dirty = true;
    console.error(`[Data] Could not save ${DATA_FILE}: ${err.message}`);
  }
}

function markDirty(key) {
  if (!DATA_FILE || String(key).startsWith('bb:progress:')) return;   // upload progress is throwaway
  dirty = true;
  if (!saveTimer) saveTimer = setTimeout(() => { saveTimer = null; saveNow(); }, 500);
}

if (DATA_FILE && !enabled()) {
  load();
  process.on('exit', saveNow);   // server.js also calls flush() during a graceful shutdown
} else if (!enabled() && process.env.NODE_ENV === 'production') {
  console.warn('[Data] No KV_REST_API_URL and no DATA_FILE: data is kept in memory only and will be lost on restart.');
}

const alive = (k) => {
  const e = expiry.get(k);
  if (e && e <= Date.now()) { store.delete(k); expiry.delete(k); return false; }
  return store.has(k);
};
const range = (l, s, e) => {
  const n = l.length;
  if (s < 0) s = Math.max(n + s, 0);
  if (e < 0) e = n + e;
  return l.slice(s, e + 1);
};

function mem(args) {
  const result = memExec(args);
  if (WRITE_OPS.has(String(args[0]).toUpperCase())) markDirty(args[1]);
  return result;
}

function memExec(args) {
  const [op, key, ...rest] = args;
  switch (String(op).toUpperCase()) {
    case 'GET': return alive(key) ? store.get(key) : null;
    case 'SET': {
      let nx = false, ex = null;
      for (let i = 1; i < rest.length; i++) {
        const f = String(rest[i]).toUpperCase();
        if (f === 'NX') nx = true; else if (f === 'EX') ex = Number(rest[++i]);
      }
      if (nx && alive(key)) return null;
      store.set(key, String(rest[0]));
      if (ex) expiry.set(key, Date.now() + ex * 1000); else expiry.delete(key);
      return 'OK';
    }
    case 'DEL': {
      let n = 0;
      for (const k of [key, ...rest]) if (alive(k)) { store.delete(k); expiry.delete(k); n++; }
      return n;
    }
    case 'INCR': {
      const n = (alive(key) ? Number(store.get(key)) : 0) + 1;
      store.set(key, String(n));
      return n;
    }
    case 'EXPIRE': if (!alive(key)) return 0; expiry.set(key, Date.now() + Number(rest[0]) * 1000); return 1;
    case 'MGET': return [key, ...rest].map((k) => (alive(k) ? store.get(k) : null));
    case 'SADD': { const s = alive(key) ? store.get(key) : new Set(); rest.forEach((m) => s.add(String(m))); store.set(key, s); return rest.length; }
    case 'SREM': { if (!alive(key)) return 0; const s = store.get(key); let n = 0; rest.forEach((m) => { if (s.delete(String(m))) n++; }); return n; }
    case 'SMEMBERS': return alive(key) ? [...store.get(key)] : [];
    case 'SCARD': return alive(key) ? store.get(key).size : 0;
    case 'LPUSH': { const l = alive(key) ? store.get(key) : []; rest.forEach((v) => l.unshift(String(v))); store.set(key, l); return l.length; }
    case 'LTRIM': if (alive(key)) store.set(key, range(store.get(key), Number(rest[0]), Number(rest[1]))); return 'OK';
    case 'LRANGE': return alive(key) ? range(store.get(key), Number(rest[0]), Number(rest[1])) : [];
    case 'LLEN': return alive(key) ? store.get(key).length : 0;
    case 'LREM': {
      if (!alive(key)) return 0;
      const l = store.get(key); const v = String(rest[1]); let n = 0;
      for (let i = 0; i < l.length && (Number(rest[0]) === 0 || n < Number(rest[0])); ) {
        if (l[i] === v) { l.splice(i, 1); n++; } else i++;
      }
      return n;
    }
    default: throw new Error(`In-memory KV does not support ${op}`);
  }
}

module.exports = { cmd, pipeline, enabled, mode, mustUseDatabase, NO_DB_MESSAGE, flush: saveNow };
