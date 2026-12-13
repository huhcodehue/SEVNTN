// server.js - entry point for a VPS (Node + PM2 + Caddy). On Vercel this file is NOT used: Vercel runs api/index.js.
//
// It serves the static pages from /public and mounts the same API as Vercel, with the same "no session cookie ->
// /login.html" redirects that vercel.json provides.
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const express = require('express');

const api = require('./api/index.js');
const kv = require('./services/kv');
const { TMP_DIR } = require('./services/videoProcessor');
const { conversions, subConversions } = require('./services/queue');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';          // Caddy talks to us on localhost; never expose this port directly
const PUBLIC_DIR = path.join(__dirname, 'public');
const COOKIE_NAME = 'bluebee_session';

const PROTECTED_PAGES = new Set([
  '/', '/index.html', '/dashboard.html', '/posts.html', '/accounts.html', '/team.html',
  '/admin-dashboard.html', '/admin-subadmins.html', '/admin-subadmin-detail.html', '/admin-publishers.html', '/admin-publisher-edit.html', '/admin-editors.html', '/admin-announcements.html'
]);
const hasSessionCookie = (req) => String(req.headers.cookie || '').split(';').some((c) => c.trim().startsWith(`${COOKIE_NAME}=`));

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Security headers. The pages only load their own scripts/styles, so a strict policy is possible.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://*.twimg.com; media-src 'self' blob:; " +
    "connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  next();
});

app.get('/healthz', (req, res) => res.json({ ok: true }));

// Same protection as the redirects in vercel.json
app.use((req, res, next) => {
  if (req.method === 'GET' && PROTECTED_PAGES.has(req.path) && !hasSessionCookie(req)) return res.redirect(302, '/login.html');
  return next();
});

app.use(express.static(PUBLIC_DIR, {
  index: 'index.html',
  setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache')   // always revalidate, so a deploy shows up immediately
}));

app.use(api);

const server = app.listen(PORT, HOST, () => {
  console.log(`[Bluebee] Listening on http://${HOST}:${PORT}  (conversion slots: ${conversions.limit} regular + ${subConversions.limit} subadmin, temp files in ${TMP_DIR})`);
});
// Uploads and conversions can take minutes: don't let Node cut long requests off.
server.requestTimeout = 0;
server.headersTimeout = 65000;
server.keepAliveTimeout = 65000;

/* ---------- housekeeping: remove temp files left behind by a crash or restart ---------- */
const OUR_TEMP = /^(raw|card|thumb)-[0-9a-f]{16}\.(mp4|jpg)$|^[0-9a-f]{32}$/;   // our names + multer's upload names
function cleanTmp(maxAgeMs) {
  let removed = 0;
  try {
    for (const name of fs.readdirSync(TMP_DIR)) {
      if (!OUR_TEMP.test(name)) continue;
      const file = path.join(TMP_DIR, name);
      try {
        if (Date.now() - fs.statSync(file).mtimeMs > maxAgeMs) { fs.unlinkSync(file); removed += 1; }
      } catch { /* in use or already gone */ }
    }
  } catch { /* folder missing */ }
  if (removed) console.log(`[Cleanup] Removed ${removed} old temp file(s)`);
}
cleanTmp(10 * 60 * 1000);                                  // at start: anything older than 10 minutes is a leftover
setInterval(() => cleanTmp(2 * 60 * 60 * 1000), 30 * 60 * 1000).unref();   // then every 30 min: older than 2 hours

/* ---------- graceful shutdown (pm2 restart / reboot): finish running uploads, save data, exit ---------- */
let stopping = false;
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`[Bluebee] ${signal} received, finishing running requests...`);
  server.close(() => { kv.flush(); process.exit(0); });
  setTimeout(() => { kv.flush(); process.exit(0); }, 30000).unref();   // give conversions up to 30s, then go
}
['SIGTERM', 'SIGINT'].forEach((s) => process.on(s, () => shutdown(s)));
