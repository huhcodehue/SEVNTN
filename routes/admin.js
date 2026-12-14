// routes/admin.js - the SUPER ADMIN ("platform administrator") API. Mounted at /api/admin behind requireSuper.
//
//   Publishers  = isolated customer workspaces (name, status, plan overrides)
//   Owners      = the first user of each publisher, created together with it
//   Editors     = every member across the platform (reset passwords, disable)
//   Open        = the super admin steps INTO a publisher's workspace (acts as its owner) and can leave again
const express = require('express');
const db = require('../services/db');
const kv = require('../services/kv');
const auth = require('../services/auth');
const secure = require('../services/secure');

const router = express.Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((err) => {
  console.error('[Admin]', req.method, req.path, err);
  res.status(500).json({ error: err.message || 'Server error' });
});

const publicPublisher = (p, owner) => ({
  id: p.id, name: p.name, slug: p.slug, status: p.status, createdAt: p.createdAt,
  overrides: p.limits || {}, limits: db.effectiveLimits(p), usage: p.usage || null,
  owner: owner ? { id: owner.id, name: owner.name, email: owner.email } : null
});

/* ---------- overview ---------- */
router.get('/overview', wrap(async (req, res) => {
  const [metrics, pubs, activity] = await Promise.all([db.getPlatformStats(), db.listPublishersWithUsage(), db.getAudit(10)]);
  res.json({ metrics, recentPublishers: pubs.slice(0, 8).map((p) => publicPublisher(p)), activity, storage: kv.mode() });
}));

/* ---------- publishers ---------- */
router.get('/publishers', wrap(async (req, res) => {
  const [pubs, users] = await Promise.all([db.listPublishersWithUsage(), db.listUsers()]);
  const owners = new Map(users.filter((u) => u.role === 'owner').map((u) => [u.publisherId, u]));
  res.json({ publishers: pubs.map((p) => publicPublisher(p, owners.get(p.id))), defaults: db.defaultLimits() });
}));

router.post('/publishers', wrap(async (req, res) => {
  const { name, ownerName, ownerEmail, ownerPassword } = req.body || {};
  if (!String(name || '').trim()) return res.status(400).json({ error: 'Enter the publisher name.' });
  if (!String(ownerName || '').trim()) return res.status(400).json({ error: 'Enter the owner\'s name.' });
  if (!secure.isEmail(String(ownerEmail || '').trim())) return res.status(400).json({ error: 'Enter a valid owner email.' });
  if (db.normEmail(ownerEmail) === auth.getConfig().email) return res.status(409).json({ error: 'That email address is already in use.' });

  let password = String(ownerPassword || '');
  const generated = !password;
  if (generated) password = secure.generatePassword();
  else { const problem = secure.passwordProblem(password); if (problem) return res.status(400).json({ error: problem }); }

  // Check the email first so a taken email doesn't leave an empty publisher behind.
  if (await db.getUserByEmail(ownerEmail)) return res.status(409).json({ error: 'That email address is already in use.' });

  const publisher = await db.createPublisher({ name: String(name).trim() });
  let owner;
  try {
    owner = await db.createUser({
      email: ownerEmail, name: ownerName, role: 'owner', publisherId: publisher.id,
      passwordHash: await auth.hashPassword(password), accountIds: []
    });
  } catch (err) {
    await db.updatePublisher(publisher.id, { status: 'suspended' });
    if (err.code === 'EMAIL_TAKEN') return res.status(409).json({ error: err.message });
    throw err;
  }
  await db.audit({ type: 'publisher.created', publisherId: publisher.id, publisherName: publisher.name, actor: 'Administrator', detail: owner.email });
  res.json({
    success: true,
    publisher: publicPublisher(publisher, owner),
    // Shown ONCE so you can hand it to the customer; it is stored only as a hash.
    temporaryPassword: generated ? password : null
  });
}));

router.get('/publishers/:id', wrap(async (req, res) => {
  const p = await db.getPublisher(req.params.id);
  if (!p || p.type === 'subadmin') return res.status(404).json({ error: 'Publisher not found.' });
  const [usage, users] = await Promise.all([db.getPublisherUsage(p.id), db.listUsers({ publisherId: p.id })]);
  p.usage = usage;
  res.json({ publisher: publicPublisher(p, users.find((u) => u.role === 'owner')), defaults: db.defaultLimits() });
}));

// A blank limit means "use the plan default"; otherwise it must be a whole number >= 1.
const limitValue = (v) => {
  if (v === '' || v === null || v === undefined) return { ok: true, value: null };
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 1000000 ? { ok: true, value: n } : { ok: false };
};

router.patch('/publishers/:id', wrap(async (req, res) => {
  const p = await db.getPublisher(req.params.id);
  if (!p || p.type === 'subadmin') return res.status(404).json({ error: 'Publisher not found.' });
  const { name, status, limits } = req.body || {};
  const patch = {};
  if (name !== undefined) { if (!String(name).trim()) return res.status(400).json({ error: 'Enter the publisher name.' }); patch.name = String(name).trim().slice(0, 80); }
  if (status !== undefined) { if (!['active', 'suspended'].includes(status)) return res.status(400).json({ error: 'Invalid status.' }); patch.status = status; }
  if (limits) {
    patch.limits = {};
    for (const k of ['monthlyPosts', 'xAccounts', 'teamMembers']) {
      if (limits[k] === undefined) continue;
      const r = limitValue(limits[k]);
      if (!r.ok) return res.status(400).json({ error: 'Limits must be whole numbers of 1 or more (or blank for the plan default).' });
      patch.limits[k] = r.value;
    }
  }
  const next = await db.updatePublisher(p.id, patch);
  await db.audit({ type: 'publisher.updated', publisherId: p.id, publisherName: next.name, actor: 'Administrator', detail: patch.status || 'settings changed' });
  res.json({ success: true, publisher: publicPublisher(next) });
}));

// PERMANENT delete of a publisher with its owner, team, X accounts (+ cookies) and post history. The caller must send the publisher's
// exact name as confirmation, so a stray request cannot wipe one.
router.delete('/publishers/:id', wrap(async (req, res) => {
  const p = await db.getPublisher(req.params.id);
  if (!p || p.type === 'subadmin') return res.status(404).json({ error: 'Publisher not found.' });
  if ((req.body || {}).confirmName !== p.name) return res.status(400).json({ error: 'Type the publisher\'s exact name to confirm.' });
  await db.deleteWorkspace(p.id);
  await db.audit({ type: 'publisher.deleted', publisherName: p.name, actor: 'Administrator', detail: 'permanently deleted' });
  res.json({ success: true });
}));

// Step into a workspace. The session cookie is re-issued with the publisher id; every later request re-checks it.
router.post('/publishers/:id/open', wrap(async (req, res) => {
  const p = await db.getPublisher(req.params.id);
  if (!p || p.type === 'subadmin') return res.status(404).json({ error: 'Publisher not found.' });
  const s = req.sessionData;
  auth.setSessionCookie(req, res, auth.issueToken(auth.SUPER_ID, { iat: s.iat, la: Date.now(), p: p.id }), s.iat);
  res.json({ success: true, redirect: '/dashboard.html' });
}));

router.post('/exit-workspace', wrap(async (req, res) => {
  const s = req.sessionData;
  auth.setSessionCookie(req, res, auth.issueToken(auth.SUPER_ID, { iat: s.iat, la: Date.now() }), s.iat);
  res.json({ success: true, redirect: '/admin-dashboard.html' });
}));

/* ---------- editors (all members, platform-wide) ---------- */
router.get('/editors', wrap(async (req, res) => {
  const [users, pubs] = await Promise.all([db.listUsers(), db.listPublishers()]);
  const names = new Map(pubs.map((p) => [p.id, p.name]));
  const editors = users
    .map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, status: u.status, canManageAccounts: db.canManageAccountsOf(u), publisherId: u.publisherId, publisherName: names.get(u.publisherId) || '—' }))
    .sort((a, b) => a.name.localeCompare(b.name));
  res.json({ editors });
}));

// PERMANENT delete of one editor / viewer. Owners are deleted together with their publisher instead.
router.delete('/editors/:id', wrap(async (req, res) => {
  const u = await db.getUser(req.params.id);
  if (!u || u.role === 'subadmin') return res.status(404).json({ error: 'User not found.' });
  if (u.role === 'owner') return res.status(400).json({ error: 'This person owns a publisher. Delete the publisher instead.' });
  await db.deleteUser(u.id);
  await db.audit({ type: 'user.deleted', publisherId: u.publisherId, actor: 'Administrator', detail: u.name });
  res.json({ success: true });
}));

router.post('/editors/:id/password', wrap(async (req, res) => {
  const u = await db.getUser(req.params.id);
  if (!u || u.role === 'subadmin') return res.status(404).json({ error: 'User not found.' });
  let password = String((req.body || {}).password || '');
  const generated = !password;
  if (generated) password = secure.generatePassword();
  else { const problem = secure.passwordProblem(password); if (problem) return res.status(400).json({ error: problem }); }
  await db.updateUser(u.id, { passwordHash: await auth.hashPassword(password) });
  await db.audit({ type: 'user.password_reset', publisherId: u.publisherId, actor: 'Administrator', detail: u.email });
  res.json({ success: true, temporaryPassword: generated ? password : null });
}));

// Change a user's status and / or whether they get the "X Accounts" page (menu item + the right to set cookies themselves).
// OFF means the cookies for their accounts must be set by the super admin (Open the workspace -> X Accounts).
router.patch('/editors/:id', wrap(async (req, res) => {
  const u = await db.getUser(req.params.id);
  if (!u || u.role === 'subadmin') return res.status(404).json({ error: 'User not found.' });
  const { status, canManageAccounts } = req.body || {};
  const patch = {};
  if (status !== undefined) {
    if (!['active', 'disabled'].includes(status)) return res.status(400).json({ error: 'Invalid status.' });
    patch.status = status;
  }
  if (canManageAccounts !== undefined) {
    if (typeof canManageAccounts !== 'boolean') return res.status(400).json({ error: 'Invalid setting.' });
    if (!['owner', 'editor'].includes(u.role)) return res.status(400).json({ error: 'Viewers cannot use the X Accounts page.' });
    patch.canManageAccounts = canManageAccounts;
  }
  if (!Object.keys(patch).length) return res.status(400).json({ error: 'Nothing to change.' });
  await db.updateUser(u.id, patch);
  if (patch.canManageAccounts !== undefined) {
    await db.audit({ type: 'user.accounts_access', publisherId: u.publisherId, actor: 'Administrator', detail: `${u.name}: "Add an X account" section ${patch.canManageAccounts ? 'shown' : 'hidden'}` });
  }
  res.json({ success: true });
}));

/* ---------- SUBADMINS ("super publishers") ----------
   Kept completely apart from publishers and editors: their own workspaces, user list, counters and audit trail.
   A subadmin can post and add X accounts / cookies, but cannot see history, add team members or suspend accounts. Only you see everything. */
const publicSubAccount = (a) => ({
  id: a.id, label: a.label, username: a.username, adsAccountId: a.adsAccountId,
  hasSession: !!a.cookieEnc, sessionState: a.sessionState || 'unknown', status: a.status, createdAt: a.createdAt, sessionUpdatedAt: a.sessionUpdatedAt
});
async function getSub(id) {
  const p = await db.getPublisher(id);
  return p && p.type === 'subadmin' ? p : null;
}
const subOwner = async (pubId) => (await db.listUsers({ publisherId: pubId })).find((u) => u.role === 'subadmin') || null;

router.get('/subadmins', wrap(async (req, res) => {
  const [subs, users, stats, activity] = await Promise.all([db.listSubadminsWithUsage(), db.listUsers({ sub: true }), db.getSubStats(), db.getAudit(10, true)]);
  const byPub = new Map(users.map((u) => [u.publisherId, u]));
  res.json({ subadmins: subs.map((p) => publicPublisher(p, byPub.get(p.id))), stats, activity, defaults: { xAccounts: db.effectiveLimits({ type: 'subadmin' }).xAccounts, monthlyPosts: db.effectiveLimits({ type: 'subadmin' }).monthlyPosts } });
}));

router.post('/subadmins', wrap(async (req, res) => {
  const { name, email, password, accountLimit } = req.body || {};
  if (!String(name || '').trim()) return res.status(400).json({ error: 'Enter the subadmin\'s name.' });
  if (!secure.isEmail(String(email || '').trim())) return res.status(400).json({ error: 'Enter a valid email.' });
  if (db.normEmail(email) === auth.getConfig().email) return res.status(409).json({ error: 'That email address is already in use.' });
  const limit = limitValue(accountLimit);
  if (!limit.ok) return res.status(400).json({ error: 'The account limit must be a whole number of 1 or more (or blank for the default).' });

  let pw = String(password || '');
  const generated = !pw;
  if (generated) pw = secure.generatePassword();
  else { const problem = secure.passwordProblem(pw); if (problem) return res.status(400).json({ error: problem }); }
  if (await db.getUserByEmail(email)) return res.status(409).json({ error: 'That email address is already in use.' });

  const workspace = await db.createPublisher({ name: String(name).trim(), type: 'subadmin' });
  let user;
  try {
    user = await db.createUser({ email, name, role: 'subadmin', publisherId: workspace.id, passwordHash: await auth.hashPassword(pw), accountIds: [] });
  } catch (err) {
    await db.updatePublisher(workspace.id, { status: 'suspended' });
    if (err.code === 'EMAIL_TAKEN') return res.status(409).json({ error: err.message });
    throw err;
  }
  const made = limit.value ? await db.updatePublisher(workspace.id, { limits: { xAccounts: limit.value } }) : workspace;
  await db.audit({ sub: true, type: 'subadmin.created', publisherId: workspace.id, publisherName: workspace.name, actor: 'Administrator', detail: user.email });
  res.json({ success: true, subadmin: publicPublisher(made, user), temporaryPassword: generated ? pw : null });
}));

router.get('/subadmins/:id', wrap(async (req, res) => {
  const p = await getSub(req.params.id);
  if (!p) return res.status(404).json({ error: 'Subadmin not found.' });
  const [usage, accounts, user] = await Promise.all([db.getPublisherUsage(p.id), db.listAccounts(p.id), subOwner(p.id)]);
  p.usage = usage;
  res.json({ subadmin: publicPublisher(p, user), accounts: accounts.map(publicSubAccount), defaults: db.effectiveLimits({ type: 'subadmin' }) });
}));

// Their post activity: you can see it, they cannot.
router.get('/subadmins/:id/posts', wrap(async (req, res) => {
  const p = await getSub(req.params.id);
  if (!p) return res.status(404).json({ error: 'Subadmin not found.' });
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
  res.json(await db.getPostPage(p.id, offset, limit));
}));

router.patch('/subadmins/:id', wrap(async (req, res) => {
  const p = await getSub(req.params.id);
  if (!p) return res.status(404).json({ error: 'Subadmin not found.' });
  const { name, status, limits } = req.body || {};
  const patch = {};
  if (name !== undefined) { if (!String(name).trim()) return res.status(400).json({ error: 'Enter a name.' }); patch.name = String(name).trim().slice(0, 80); }
  if (status !== undefined) { if (!['active', 'suspended'].includes(status)) return res.status(400).json({ error: 'Invalid status.' }); patch.status = status; }
  if (limits) {
    patch.limits = {};
    for (const k of ['xAccounts', 'monthlyPosts']) {
      if (limits[k] === undefined) continue;
      const r = limitValue(limits[k]);
      if (!r.ok) return res.status(400).json({ error: 'Limits must be whole numbers of 1 or more (or blank for the default).' });
      patch.limits[k] = r.value;
    }
  }
  const next = await db.updatePublisher(p.id, patch);
  await db.audit({ sub: true, type: 'subadmin.updated', publisherId: p.id, publisherName: next.name, actor: 'Administrator', detail: patch.status || 'settings changed' });
  res.json({ success: true, subadmin: publicPublisher(next) });
}));

// PERMANENT delete of a subadmin with their X accounts (+ cookies) and post history. Needs the exact name as confirmation.
router.delete('/subadmins/:id', wrap(async (req, res) => {
  const p = await getSub(req.params.id);
  if (!p) return res.status(404).json({ error: 'Subadmin not found.' });
  if ((req.body || {}).confirmName !== p.name) return res.status(400).json({ error: 'Type the subadmin\'s exact name to confirm.' });
  await db.deleteWorkspace(p.id);
  await db.audit({ sub: true, type: 'subadmin.deleted', publisherName: p.name, actor: 'Administrator', detail: 'permanently deleted' });
  res.json({ success: true });
}));

router.post('/subadmins/:id/password', wrap(async (req, res) => {
  const p = await getSub(req.params.id);
  const u = p && (await subOwner(p.id));
  if (!u) return res.status(404).json({ error: 'Subadmin not found.' });
  let pw = String((req.body || {}).password || '');
  const generated = !pw;
  if (generated) pw = secure.generatePassword();
  else { const problem = secure.passwordProblem(pw); if (problem) return res.status(400).json({ error: problem }); }
  await db.updateUser(u.id, { passwordHash: await auth.hashPassword(pw) });
  await db.audit({ sub: true, type: 'subadmin.password_reset', publisherId: p.id, publisherName: p.name, actor: 'Administrator', detail: u.email });
  res.json({ success: true, temporaryPassword: generated ? pw : null });
}));

/* ---------- announcements ---------- */
router.get('/announcements', wrap(async (req, res) => {
  const [announcements, users, pubs] = await Promise.all([db.listAnnouncements(), db.listUsers(), db.listPublishers()]);
  const names = new Map(pubs.map((p) => [p.id, p.name]));
  res.json({
    announcements,
    recipients: users.filter((u) => u.status === 'active').map((u) => ({ id: u.id, name: u.name, email: u.email, publisherName: names.get(u.publisherId) || '—' }))
  });
}));

router.post('/announcements', wrap(async (req, res) => {
  const { title, message, audience, userIds, countdownEndsAt } = req.body || {};
  if (!String(title || '').trim() || !String(message || '').trim()) return res.status(400).json({ error: 'Add a title and a message.' });
  let ends = null;
  if (countdownEndsAt) {
    const d = new Date(countdownEndsAt);
    if (isNaN(d)) return res.status(400).json({ error: 'The countdown time is not valid.' });
    ends = d.toISOString();
  }
  if (audience === 'selected' && !(Array.isArray(userIds) && userIds.length)) return res.status(400).json({ error: 'Choose at least one recipient.' });
  const a = await db.createAnnouncement({ title, message, audience, userIds: (userIds || []).map(String), countdownEndsAt: ends });
  await db.audit({ type: 'announcement.sent', actor: 'Administrator', detail: a.title });
  res.json({ success: true, announcement: a });
}));

router.delete('/announcements/:id', wrap(async (req, res) => {
  await db.deleteAnnouncement(String(req.params.id).slice(0, 40));
  res.json({ success: true });
}));

module.exports = router;
