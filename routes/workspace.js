// routes/workspace.js - everything a publisher workspace needs (mounted AFTER requireAuth).
//   owner  : manages team, posts with every account, sees all history; manages X accounts unless the super admin switched that off
//            (editors can be allowed, by the super admin, to update the session cookies of their OWN assigned accounts)
//   editor : posts only with the X accounts assigned to them
//   viewer : read-only (dashboard + history of their assigned accounts)
//   super admin "inside" a workspace acts as its owner.
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const { TMP_DIR, downloadVideo, probeVideo, convertToCard, generateThumbnail } = require('../services/videoProcessor');
const { chooseLayout, canPassThrough, describe: describeLayout, MAX_SECONDS, MAX_OUTPUT_BYTES } = require('../services/videoLayout');
const { conversions, subConversions, threadsNow } = require('../services/queue');
const { describeItem } = require('../services/mediaLibrary');
const TwitterClient = require('../services/twitterClient');
const db = require('../services/db');
const auth = require('../services/auth');
const secure = require('../services/secure');
const { assertPublicUrl } = require('../services/urlGuard');

const router = express.Router();
const { requireWorkspace, requireRole } = auth;
const OWNER = requireRole('owner');
const CAN_POST = requireRole('owner', 'editor', 'subadmin');
// Subadmins ("super publishers") may post and manage X accounts, but never see post history / activity: the super admin does.
const NOT_SUBADMIN = (req, res, next) => (req.ctx.role === 'subadmin' ? res.status(403).json({ error: 'Post history is not available for your account.' }) : next());
const isSub = (ctx) => !!(ctx.publisher && ctx.publisher.type === 'subadmin');

/* ---------- helpers ---------- */
const publicAccount = (a) => ({
  id: a.id, label: a.label, username: a.username, adsAccountId: a.adsAccountId,
  hasSession: !!a.cookieEnc, sessionState: a.sessionState || 'unknown',   // 'ok' | 'rejected' (X said 401/403) | 'unknown'
  status: a.status, createdAt: a.createdAt, sessionUpdatedAt: a.sessionUpdatedAt
});
const publicUser = (u) => ({
  id: u.id, name: u.name, email: u.email, role: u.role, status: u.status, accountIds: u.accountIds || [], createdAt: u.createdAt
});
const tmpName = (prefix, ext) => path.join(TMP_DIR, `${prefix}-${crypto.randomBytes(8).toString('hex')}.${ext}`);
const unlinkAll = (list) => list.forEach((p) => { try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch { /* ignore */ } });
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((err) => {
  console.error('[Route]', req.method, req.path, err);
  res.status(500).json({ error: err.message || 'Server error' });
});

// Accounts this user may use. Owner (and super admin inside a workspace) = every account in the workspace.
async function accessibleAccounts(ctx) {
  const all = await db.listAccounts(ctx.publisher.id);
  return ['owner', 'subadmin'].includes(ctx.role) ? all : all.filter((a) => (ctx.user.accountIds || []).includes(a.id));
}
const historyScope = (ctx) => (ctx.role === 'owner' ? null : ctx.user.accountIds || []);

// Resolves + authorises the account named in the request. Sends the error response itself and returns null on failure.
async function resolveAccount(req, res, id) {
  const accounts = await accessibleAccounts(req.ctx);
  if (!id) { res.status(400).json({ error: 'Choose an X account first.' }); return null; }
  const account = accounts.find((a) => a.id === String(id));
  if (!account) { res.status(403).json({ error: 'You do not have access to that X account.' }); return null; }
  if (account.status !== 'active') { res.status(403).json({ error: 'That X account is disabled.' }); return null; }
  return account;
}

// Remember what X last said about an account's saved cookies, so owners and admins can see which accounts need new ones.
async function noteSession(account, state) {
  if (!account || account.sessionState === state) return;
  try { await db.updateAccount(account.id, { sessionState: state, sessionCheckedAt: new Date().toISOString() }); account.sessionState = state; } catch { /* never block the real action */ }
}
const sessionRejected = (err) => !!err && (err.status === 401 || err.status === 403);

function clientFor(account) {
  if (!account.cookieEnc) {
    throw new Error('This X account has no posting session saved yet. Add its auth_token and ct0 cookies on the X Accounts page.');
  }
  let c = null;
  try { c = secure.parseXCookie(secure.decrypt(account.cookieEnc)); } catch { c = null; }
  if (!c) throw new Error('The saved X session could not be read. Save the cookies again on the X Accounts page.');
  return new TwitterClient(c.authToken, c.ct0, account.adsAccountId, c.extra);
}

/* ================= session ================= */
router.get('/session', wrap(async (req, res) => {
  const { user, isSuper, publisher, role } = req.ctx;
  const home = isSuper && !publisher ? '/admin-dashboard.html' : role === 'viewer' ? '/dashboard.html' : '/';
  res.json({
    authenticated: true,
    user: { id: user.id, name: user.name, email: user.email, role: user.role },
    isSuper,
    isSubadmin: req.ctx.role === 'subadmin',
    canViewAccounts: ['owner', 'editor', 'subadmin'].includes(req.ctx.role),   // the X Accounts page + its "Your accounts" list
    canAddAccounts: !!req.ctx.canAddAccounts,                                  // the "Add an X account" section (set by the super admin)
    role,                                   // effective role inside the workspace (owner/editor/viewer) or super_admin
    publisher: publisher ? { id: publisher.id, name: publisher.name, slug: publisher.slug } : null,
    home,
    remainingMs: Number(res.getHeader('X-Session-Remaining-Ms'))
  });
}));
router.post('/session/touch', (req, res) => res.json({ success: true }));

/* ================= announcements ================= */
router.get('/announcements', wrap(async (req, res) => {
  if (req.ctx.isSuper) return res.json({ announcements: [] });
  res.json({ announcements: await db.announcementsFor(req.ctx.user) });
}));
router.post('/announcements/:id/dismiss', wrap(async (req, res) => {
  if (!req.ctx.isSuper) await db.dismissAnnouncement(req.ctx.user.id, String(req.params.id).slice(0, 40));
  res.json({ success: true });
}));

// Everything below needs an active workspace (a real member, or a super admin who has opened one).
router.use(requireWorkspace);

/* ================= the account dropdown in the Composer ================= */
router.get('/me/accounts', wrap(async (req, res) => {
  const accounts = (await accessibleAccounts(req.ctx)).filter((a) => a.status === 'active');
  res.json({ accounts: accounts.map(publicAccount), canPost: ['owner', 'editor', 'subadmin'].includes(req.ctx.role) });
}));

/* ================= X accounts =================
   Visible only when the super admin has switched "X Accounts page" on for the user (Editors page).
   'full'    : owner / super admin inside a workspace - add, edit, disable, delete, set cookies
   'session' : an editor who was given access - may only update the cookies of the accounts assigned to them */
const ACCOUNTS = auth.requireAccountsAccess;
const ADD_ACCOUNTS = auth.requireAddAccounts;
const accountsMode = (ctx) => (['owner', 'subadmin'].includes(ctx.role) ? 'full' : 'session');

router.get('/accounts', ACCOUNTS, wrap(async (req, res) => {
  const mode = accountsMode(req.ctx);
  const accounts = mode === 'full' ? await db.listAccounts(req.ctx.publisher.id) : await accessibleAccounts(req.ctx);
  res.json({ accounts: accounts.map(publicAccount), limit: db.effectiveLimits(req.ctx.publisher).xAccounts, mode, canAdd: !!req.ctx.canAddAccounts, canToggleStatus: req.ctx.role !== 'subadmin' });
}));

function readAccountFields(body, { requireAll }) {
  const out = {};
  const label = String(body.label || '').trim();
  const username = String(body.username || '').trim().replace(/^@/, '');
  const adsAccountId = String(body.adsAccountId || '').trim();
  if (requireAll || body.label !== undefined) { if (!label) return { error: 'Give the account a label.' }; out.label = label; }
  if (body.username !== undefined || requireAll) { if (username && !/^[A-Za-z0-9_]{1,15}$/.test(username)) return { error: 'That X username is not valid.' }; out.username = username; }
  if (requireAll || body.adsAccountId !== undefined) { if (!secure.isAdsAccountId(adsAccountId)) return { error: 'Enter the Ads account ID (letters and numbers, e.g. 18ce55xmjw6).' }; out.adsAccountId = adsAccountId; }
  if (body.cookie) {
    const parsed = secure.parseXCookie(body.cookie);
    if (!parsed) return { error: 'Paste the cookies as: auth_token=…; ct0=…' };
    out.cookieEnc = secure.encrypt(`auth_token=${parsed.authToken}; ct0=${parsed.ct0}${parsed.extra ? '; ' + parsed.extra : ''}`);
    out.sessionUpdatedAt = new Date().toISOString();
    out.sessionState = 'unknown';   // new cookies: not tested yet
  }
  return { out };
}

router.post('/accounts', ACCOUNTS, ADD_ACCOUNTS, wrap(async (req, res) => {
  const pub = req.ctx.publisher;
  const existing = await db.listAccounts(pub.id);
  const max = db.effectiveLimits(pub).xAccounts;
  if (existing.length >= max) return res.status(403).json({ error: `This workspace is limited to ${max} X account${max === 1 ? '' : 's'}.` });
  const { out, error } = readAccountFields(req.body || {}, { requireAll: true });
  if (error) return res.status(400).json({ error });
  const account = await db.createAccount({ publisherId: pub.id, ...out, sub: isSub(req.ctx) });
  // An editor can only post with accounts assigned to them, so the account they add is assigned to them straight away.
  if (req.ctx.role === 'editor') await db.updateUser(req.ctx.user.id, { accountIds: [...new Set([...(req.ctx.user.accountIds || []), account.id])] });
  await db.audit({ sub: isSub(req.ctx), type: 'account.added', publisherId: pub.id, publisherName: pub.name, actor: req.ctx.user.name, detail: account.label });
  res.json({ success: true, account: publicAccount(account) });
}));

router.patch('/accounts/:id', ACCOUNTS, wrap(async (req, res) => {
  const account = await db.getAccount(req.params.id);
  if (!account || account.publisherId !== req.ctx.publisher.id) return res.status(404).json({ error: 'Account not found.' });
  const mode = accountsMode(req.ctx);
  const body = req.body || {};
  if (mode === 'session') {
    // Editors may only replace the session cookies, and only on accounts assigned to them.
    if (!(req.ctx.user.accountIds || []).includes(account.id)) return res.status(403).json({ error: 'You do not have access to that X account.' });
    if (!body.cookie) return res.status(400).json({ error: 'Paste the cookies as: auth_token=…; ct0=…' });
  }
  const { out, error } = readAccountFields(mode === 'session' ? { cookie: body.cookie } : body, { requireAll: false });
  if (error) return res.status(400).json({ error });
  // Suspending / re-enabling an X account is not allowed for subadmins (only owners and the super admin).
  if (mode === 'full' && req.ctx.role !== 'subadmin' && (body.status === 'active' || body.status === 'disabled')) out.status = body.status;
  const next = await db.updateAccount(account.id, out);
  if (out.cookieEnc) await db.audit({ sub: isSub(req.ctx), type: 'account.session_updated', publisherId: req.ctx.publisher.id, publisherName: req.ctx.publisher.name, actor: req.ctx.user.name, detail: account.label });
  res.json({ success: true, account: publicAccount(next) });
}));

router.delete('/accounts/:id', ACCOUNTS, wrap(async (req, res) => {
  if (accountsMode(req.ctx) !== 'full') return res.status(403).json({ error: 'Only the workspace owner can delete X accounts.' });
  const pub = req.ctx.publisher;
  const account = await db.getAccount(req.params.id);
  if (!account || account.publisherId !== pub.id) return res.status(404).json({ error: 'Account not found.' });
  await db.deleteAccount(account.id);
  // Pull the account out of every member's access list. Existing post history is kept.
  const members = await db.listUsers({ publisherId: pub.id });
  await Promise.all(members.filter((m) => (m.accountIds || []).includes(account.id))
    .map((m) => db.updateUser(m.id, { accountIds: m.accountIds.filter((x) => x !== account.id) })));
  await db.audit({ sub: isSub(req.ctx), type: 'account.removed', publisherId: pub.id, publisherName: pub.name, actor: req.ctx.user.name, detail: account.label });
  res.json({ success: true });
}));

/* ================= team (owner) ================= */
router.get('/team', OWNER, wrap(async (req, res) => {
  const pub = req.ctx.publisher;
  const [members, accounts] = await Promise.all([db.listUsers({ publisherId: pub.id }), db.listAccounts(pub.id)]);
  members.sort((a, b) => (a.role === 'owner' ? -1 : b.role === 'owner' ? 1 : String(a.createdAt).localeCompare(String(b.createdAt))));
  res.json({
    members: members.map(publicUser),
    accounts: accounts.map(publicAccount),
    limit: db.effectiveLimits(pub).teamMembers
  });
}));

// Only account ids that really belong to this workspace are kept.
async function cleanAccountIds(pubId, ids) {
  const valid = new Set((await db.listAccounts(pubId)).map((a) => a.id));
  return [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter((id) => valid.has(id));
}

router.post('/team', OWNER, wrap(async (req, res) => {
  const pub = req.ctx.publisher;
  const { name, email, role, password, accountIds } = req.body || {};
  if (!String(name || '').trim()) return res.status(400).json({ error: 'Enter the member\'s name.' });
  if (!secure.isEmail(String(email || '').trim())) return res.status(400).json({ error: 'Enter a valid email address.' });
  if (!['editor', 'viewer'].includes(role)) return res.status(400).json({ error: 'Choose a role: editor or viewer.' });
  const pwProblem = secure.passwordProblem(password);
  if (pwProblem) return res.status(400).json({ error: pwProblem });
  if (db.normEmail(email) === auth.getConfig().email) return res.status(409).json({ error: 'That email address is already in use.' });

  const members = await db.listUsers({ publisherId: pub.id });
  const max = db.effectiveLimits(pub).teamMembers;
  if (members.length >= max) return res.status(403).json({ error: `This workspace is limited to ${max} team members.` });

  try {
    const user = await db.createUser({
      email, name, role, publisherId: pub.id, passwordHash: await auth.hashPassword(password),
      accountIds: role === 'editor' ? await cleanAccountIds(pub.id, accountIds) : []
    });
    await db.audit({ type: 'user.created', publisherId: pub.id, publisherName: pub.name, actor: req.ctx.user.name, detail: `${user.name} (${role})` });
    res.json({ success: true, member: publicUser(user) });
  } catch (err) {
    if (err.code === 'EMAIL_TAKEN') return res.status(409).json({ error: err.message });
    throw err;
  }
}));

async function getMember(req, res) {
  const m = await db.getUser(req.params.id);
  if (!m || m.publisherId !== req.ctx.publisher.id) { res.status(404).json({ error: 'Member not found.' }); return null; }
  if (m.role === 'owner') { res.status(403).json({ error: 'The workspace owner cannot be changed here.' }); return null; }
  return m;
}

router.patch('/team/:id', OWNER, wrap(async (req, res) => {
  const m = await getMember(req, res);
  if (!m) return;
  const { role, accountIds, status, password } = req.body || {};
  const patch = {};
  if (role !== undefined) {
    if (!['editor', 'viewer'].includes(role)) return res.status(400).json({ error: 'Choose a role: editor or viewer.' });
    patch.role = role;
  }
  if (status !== undefined) {
    if (!['active', 'disabled'].includes(status)) return res.status(400).json({ error: 'Invalid status.' });
    patch.status = status;
  }
  if (accountIds !== undefined) patch.accountIds = await cleanAccountIds(req.ctx.publisher.id, accountIds);
  if ((patch.role || m.role) === 'viewer' && patch.accountIds === undefined && patch.role) patch.accountIds = m.accountIds || [];
  if (password) {
    const problem = secure.passwordProblem(password);
    if (problem) return res.status(400).json({ error: problem });
    patch.passwordHash = await auth.hashPassword(password);
  }
  const next = await db.updateUser(m.id, patch);
  res.json({ success: true, member: publicUser(next) });
}));

router.delete('/team/:id', OWNER, wrap(async (req, res) => {
  const m = await getMember(req, res);
  if (!m) return;
  await db.deleteUser(m.id);
  await db.audit({ type: 'user.removed', publisherId: req.ctx.publisher.id, publisherName: req.ctx.publisher.name, actor: req.ctx.user.name, detail: m.name });
  res.json({ success: true });
}));

/* ================= upload progress ================= */
// Progress lives in the shared database, NOT in this process's memory: on Vercel the request doing the upload
// and the request asking "how far along?" usually run on different instances.
const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const progressChains = new Map();
const lastProgress = new Map();
const scale = (p, from, to) => from + (Math.max(0, Math.min(100, Number(p) || 0)) / 100) * (to - from);

function sendProgress(id, status, percent = 0) {
  if (!ID_RE.test(String(id || ''))) return Promise.resolve();
  const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
  const prev = lastProgress.get(id);
  const now = Date.now();
  if (prev && prev.status === status && pct < 100 && pct - prev.pct < 2 && now - prev.at < 400) {
    return progressChains.get(id) || Promise.resolve();
  }
  lastProgress.set(id, { status, pct, at: now });
  const chain = (progressChains.get(id) || Promise.resolve())
    .then(() => db.setProgress(id, { status, percent: pct }))
    .catch((err) => console.warn('[Progress]', err.message));
  progressChains.set(id, chain);
  return chain;
}
async function endProgress(id) {
  await (progressChains.get(id) || Promise.resolve());
  progressChains.delete(id);
  lastProgress.delete(id);
}

router.get('/upload-progress/:id', wrap(async (req, res) => {
  if (!ID_RE.test(String(req.params.id || ''))) return res.status(400).json({ error: 'Invalid upload id' });
  try { return res.json((await db.getProgress(req.params.id)) || {}); } catch { return res.json({}); }
}));

/* ================= media library (per X account) ================= */
// The library is read from X itself (the Ads Media Library of the selected account), page by page, so it always matches what
// really exists there: videos uploaded elsewhere show up, deleted ones disappear, and unusable ones are flagged with a reason.
router.get('/media', wrap(async (req, res) => {
  const account = await resolveAccount(req, res, req.query.accountId);
  if (!account) return;
  let client;
  try { client = clientFor(account); } catch (err) { return res.status(400).json({ error: err.message }); }

  const q = String(req.query.q || '').trim().slice(0, 100);
  const cursor = String(req.query.cursor || '').slice(0, 300) || undefined;
  const count = Math.min(100, Math.max(1, parseInt(req.query.count, 10) || 40));
  try {
    const { items, nextCursor, qApplied } = await client.listMediaLibrary({ count, cursor, q });
    let list = items.filter((r) => !r.deleted && (r.media_type || 'VIDEO') === 'VIDEO').map(describeItem);
    if (q && !qApplied) list = list.filter((m) => `${m.name} ${m.mediaKey}`.toLowerCase().includes(q.toLowerCase()));
    await noteSession(account, 'ok');
    return res.json({ items: list, nextCursor, source: 'x' });
  } catch (err) {
    console.warn('[MediaLibrary] list failed:', err.message);
    if (sessionRejected(err)) {
      await noteSession(account, 'rejected');
      return res.status(502).json({ code: 'session_rejected', error: `X rejected the saved session for "${account.label}" (${err.status}). Its cookies are expired or invalid: update them on the X Accounts page.` });
    }
    return res.status(502).json({ error: `Could not load the Ads Media Library from X. ${err.message}` });
  }
}));

// ---- Limits that depend on where this runs ----
// Vercel kills a request at maxDuration (vercel.json) and rejects bodies over 4.5 MB, so there we keep a time budget (~30s under
// the cap) and a small file limit. On a VPS neither limit exists: set MAX_UPLOAD_MB if you want a file-size cap (default 500).
// FUNCTION_BUDGET_SECONDS overrides the budget anywhere (0 = no budget).
const ON_VERCEL = !!process.env.VERCEL;
const budgetEnv = process.env.FUNCTION_BUDGET_SECONDS;
const BUDGET_MS = budgetEnv !== undefined && budgetEnv !== ''
  ? (Number(budgetEnv) > 0 ? Number(budgetEnv) * 1000 : Infinity)
  : (ON_VERCEL ? 270000 : Infinity);
const MAX_UPLOAD_BYTES = ON_VERCEL ? 4.5 * 1024 * 1024 : (Number(process.env.MAX_UPLOAD_MB) || 500) * 1024 * 1024;
const TOO_SLOW = 'This video is too long to process within the server time limit. Try a shorter video, or compress it first.';

// Shared tail of both upload routes: check it, pick 16:9 or 1:1, convert (a limited number at a time, the rest wait in
// line), push it to X, remember it for THIS account.
async function processVideo({ req, res, account, clientId, rawPath, displayName, temp, startedAt }) {
  const cardPath = tmpName('card', 'mp4');
  const thumbPath = tmpName('thumb', 'jpg');
  temp.push(cardPath, thumbPath);
  const left = () => BUDGET_MS - (Date.now() - startedAt);
  try {
    if (left() < 60000) throw new Error(TOO_SLOW);

    sendProgress(clientId, 'Checking the video', 24);
    const info = await probeVideo(rawPath);
    if (info.durationSec > MAX_SECONDS + 1) {
      throw new Error(`This video is ${Math.ceil(info.durationSec / 60)} minutes long. X allows promoted videos up to 10 minutes.`);
    }
    const layout = chooseLayout(info);   // 16:9 for landscape videos, 1:1 for square / portrait ones

    // Re-encoding is by far the slowest step. If the file already IS a correct card video (H.264 + AAC, exactly 16:9 or 1:1, a size
    // that works) it is uploaded as it is. Anything else is converted, in the lane for this kind of user.
    const originalBytes = fs.statSync(rawPath).size;
    let fastPath = process.env.DISABLE_FAST_PATH !== '1' && canPassThrough(info, layout, originalBytes);   // DISABLE_FAST_PATH=1 turns the skip off
    let uploadPath = fastPath ? rawPath : cardPath;

    const convert = async () => {
      const lane = isSub(req.ctx) ? subConversions : conversions;   // separate lanes: subadmin batches never delay regular users
      await lane.run(async () => {
        if (left() < 60000) throw new Error(TOO_SLOW);
        sendProgress(clientId, `Converting to a ${layout.key} card (0%)`, 25);
        await convertToCard(rawPath, cardPath, {
          layout,
          threads: threadsNow(),
          timeoutMs: left() - 45000,   // leave ~45s for the thumbnail + the upload to X
          onProgress: (pct) => sendProgress(clientId, `Converting to a ${layout.key} card (${Math.round(pct)}%)`, scale(pct, 25, 58))
        });
      }, (ahead) => sendProgress(clientId, `Waiting for a free converter (${ahead} ahead of you)`, 25));
      if (fs.statSync(cardPath).size > MAX_OUTPUT_BYTES) throw new Error('The converted video is over X\'s 500 MB limit. Try a shorter video.');
      uploadPath = cardPath;
    };

    if (fastPath) sendProgress(clientId, `Already a ${layout.key} card video: skipping conversion`, 58);
    else await convert();

    await generateThumbnail(uploadPath, thumbPath);
    if (left() < 25000) throw new Error(TOO_SLOW);
    sendProgress(clientId, 'Video is ready. Starting X upload.', 60);

    const client = clientFor(account);
    const sendToX = () => client.uploadMediaChunked(uploadPath, (p) => {
      const overall = scale(p, 60, 92);
      sendProgress(clientId, `Uploading to X (${Math.round(overall)}%)`, overall);
    });
    let mediaId;
    try {
      mediaId = await sendToX();
    } catch (err) {
      // X took the original file but could not use it: convert it properly and send that instead (once).
      if (!(fastPath && err && err.processingFailed)) throw err;
      fastPath = false;
      sendProgress(clientId, 'X could not use the original file. Converting it instead', 30);
      await convert();
      sendProgress(clientId, 'Video is ready. Starting X upload.', 60);
      mediaId = await sendToX();
    }
    sendProgress(clientId, 'X is processing the video', 94);
    sendProgress(clientId, 'Adding video to the Ads Media Library', 97);
    const added = await client.addToAdsMediaLibrary(mediaId, displayName);
    const libraryWarning = added && added.ok === false ? `Uploaded, but X did not confirm adding it to the Ads Media Library: ${added.error}` : '';
    sendProgress(clientId, 'Video added to the Ads Media Library and selected', 100);

    // Not stored in our database any more (X is the source of truth). The thumbnail only travels back to this browser
    // so the new video can be selected immediately; the library list shows X's own poster image afterwards.
    const record = {
      mediaKey: `13_${mediaId}`, mediaId, name: displayName,
      thumbnail: `data:image/jpeg;base64,${fs.readFileSync(thumbPath).toString('base64')}`,
      meta: describeLayout(layout), shape: layout.key, fastPath,
      validation: { selectable: true, reason: '', warning: '', ratio: layout.key },
      accountId: account.id, by: req.ctx.user.name, createdAt: new Date().toISOString()
    };
    await noteSession(account, 'ok');
    unlinkAll(temp);
    await endProgress(clientId);
    return res.json({ success: true, media: record, warning: libraryWarning || undefined });
  } catch (err) {
    if (sessionRejected(err)) await noteSession(account, 'rejected');
    unlinkAll(temp);
    await endProgress(clientId);
    return res.status(500).json({ error: err.message });
  }
}

router.post('/upload-url', CAN_POST, wrap(async (req, res) => {
  const startedAt = Date.now();
  const { videoUrl, clientId } = req.body || {};
  const account = await resolveAccount(req, res, (req.body || {}).accountId);
  if (!account) return;
  if (!videoUrl) return res.status(400).json({ error: 'Missing video URL' });
  let safeUrl;
  try { safeUrl = await assertPublicUrl(videoUrl); } catch (err) { return res.status(400).json({ error: err.message }); }

  const rawPath = tmpName('raw', 'mp4');
  const temp = [rawPath];
  try {
    sendProgress(clientId, 'Downloading video from URL', 2);
    await downloadVideo(safeUrl, rawPath, (pct) => sendProgress(clientId, 'Downloading video from URL', scale(pct, 2, 22)));
  } catch (err) {
    unlinkAll(temp);
    await endProgress(clientId);
    return res.status(500).json({ error: `Could not download that video: ${err.message}` });
  }
  const displayName = path.basename(new URL(safeUrl).pathname) || 'video.mp4';
  return processVideo({ req, res, account, clientId, rawPath, displayName, temp, startedAt });
}));

const upload = multer({ dest: TMP_DIR, limits: { fileSize: MAX_UPLOAD_BYTES } });
const receiveFile = (req, res, next) => upload.single('video')(req, res, (err) => {
  if (!err) return next();
  const msg = err.code === 'LIMIT_FILE_SIZE'
    ? (ON_VERCEL
      ? 'That file is over 4.5 MB (the Vercel upload limit). Use the URL upload for larger videos.'
      : `That file is over the ${Math.round(MAX_UPLOAD_BYTES / 1048576)} MB upload limit.`)
    : err.message;
  return res.status(400).json({ error: msg });
});

router.post('/upload-file', CAN_POST, receiveFile, wrap(async (req, res) => {
  const startedAt = Date.now();
  if (!req.file) return res.status(400).json({ error: 'No video uploaded.' });
  const temp = [req.file.path];
  const account = await resolveAccount(req, res, req.body && req.body.accountId);
  if (!account) { unlinkAll(temp); return; }
  const displayName = String(req.file.originalname || 'video.mp4').slice(0, 120);
  return processVideo({ req, res, account, clientId: req.body.clientId, rawPath: req.file.path, displayName, temp, startedAt });
}));

/* ================= publish ================= */
const URL_RULE_MESSAGE = 'Your URL needs to start with https:// or http://. Check the address and try again';

router.post('/publish', CAN_POST, wrap(async (req, res) => {
  const { postText, websiteUrl, headline, mediaId } = req.body || {};
  const pub = req.ctx.publisher;
  const account = await resolveAccount(req, res, (req.body || {}).accountId);
  if (!account) return;

  if (!websiteUrl || !headline || !mediaId) return res.status(400).json({ error: 'Missing required card fields: websiteUrl, headline, or mediaId.' });
  if (!/^https?:\/\//i.test(String(websiteUrl).trim())) return res.status(400).json({ error: URL_RULE_MESSAGE });
  if (String(headline).length > 70 || String(postText || '').length > 280) return res.status(400).json({ error: 'Headline is limited to 70 characters and post text to 280.' });

  const limit = db.effectiveLimits(pub).monthlyPosts;
  if ((await db.getMonthlyPostCount(pub.id)) >= limit) {
    return res.status(403).json({ error: `This workspace has reached its monthly limit of ${limit.toLocaleString('en-US')} posts.` });
  }

  let client;
  try { client = clientFor(account); } catch (err) { return res.status(400).json({ error: err.message }); }

  // The chosen video must still exist on X and be a usable shape. A video deleted from the library or with the wrong ratio
  // would only fail later with a confusing card error, so say it plainly now. Network / rate-limit hiccups here never block a post.
  if (!/^\d{5,25}$/.test(String(mediaId))) return res.status(400).json({ error: 'Choose a video from the library.' });
  try {
    const raw = await client.getLibraryItem(`13_${mediaId}`);
    const check = raw && describeItem(raw).validation;
    if (check && !check.selectable) return res.status(400).json({ error: `This video can't be used: ${check.reason}.` });
  } catch (err) {
    if (err.status === 404) return res.status(400).json({ error: 'That video is no longer in this account\'s Ads Media Library. Refresh the library and choose another.' });
  }

  const base = {
    headline, postText, websiteUrl: String(websiteUrl).trim(), mediaId,
    accountId: account.id, accountLabel: account.label, by: req.ctx.user.name
  };
  const log = async (entry, type) => {
    try {
      await db.addPost(pub.id, entry, { sub: isSub(req.ctx) });
      await db.audit({ sub: isSub(req.ctx), type, publisherId: pub.id, publisherName: pub.name, actor: req.ctx.user.name, detail: account.label });
    } catch (err) { console.warn('[History] Could not record post attempt:', err.message); }
  };

  try {
    const result = await client.postTweet(postText, mediaId, String(websiteUrl).trim(), headline);
    const postId = result && result.postId && /^\d+$/.test(String(result.postId)) ? String(result.postId) : null;
    // No post ID means X did not confirm a post. Never report that as success.
    if (!postId) throw new Error('X did not confirm the post (no post ID was returned), so it was not published. Please try again.');
    const postUrl = `https://x.com/i/status/${postId}`;
    await noteSession(account, 'ok');
    await log({ ...base, status: 'published', postId, postUrl }, 'post.published');
    return res.json({ success: true, postId, postUrl, cardUri: result.cardUri, message: 'X created the Website Card post.' });
  } catch (postErr) {
    console.error('[Publish] failed:', postErr.message);
    if (sessionRejected(postErr)) await noteSession(account, 'rejected');
    await log({ ...base, status: 'failed', error: postErr.message }, 'post.failed');
    return res.status(400).json({ error: postErr.message });
  }
}));

/* ================= post history ================= */
router.get('/posts/summary', NOT_SUBADMIN, wrap(async (req, res) => {
  let tz = parseInt(req.query.tz, 10);
  if (!Number.isFinite(tz) || tz < -840 || tz > 840) tz = 0;
  res.json(await db.getPostSummary(req.ctx.publisher.id, tz, 30, historyScope(req.ctx)));
}));
router.get('/posts', NOT_SUBADMIN, wrap(async (req, res) => {
  res.json({ posts: await db.getPostHistory(req.ctx.publisher.id, historyScope(req.ctx)) });
}));
router.delete('/posts/:id', CAN_POST, NOT_SUBADMIN, wrap(async (req, res) => {
  const removed = await db.deletePost(req.ctx.publisher.id, req.params.id, historyScope(req.ctx));
  if (!removed) return res.status(404).json({ error: 'That history entry no longer exists.' });
  res.json({ success: true });
}));
router.delete('/posts', OWNER, wrap(async (req, res) => {
  res.json({ success: true, deleted: await db.clearPostHistory(req.ctx.publisher.id) });
}));

/* ================= setup check ================= */
router.get('/diagnose', OWNER, wrap(async (req, res) => {
  const account = await resolveAccount(req, res, req.query.accountId);
  if (!account) return;
  let client;
  try { client = clientFor(account); } catch (err) { return res.json({ ok: false, error: err.message }); }
  const report = {
    hasAdsAccountId: !!client.adsAccountId, hasAdsBearer: !!client.adsBearer,
    hasWebSession: !!(client.authToken && client.ct0), adsApiHost: 'ads-api.x.com'
  };
  try {
    report.adsAccount = await client.checkAdsAccess();
    const qid = await client.resolveCreateTweetQueryId();
    report.createTweetQueryId = qid ? { ok: true, source: client._queryIdSource } : { ok: false };
    report.ok = !!qid;
  } catch (err) {
    report.ok = false;
    report.error = err.message;
  }
  res.json(report);
}));

module.exports = router;
