// shell.js - builds the sidebar for WHO is signed in and keeps people on pages they may use.
//
//   super admin        -> Platform: Overview, Publishers, Editors, Announcements
//                         (+ Workspace section while they have a publisher's workspace open)
//   owner              -> Dashboard, Composer, Posts, X Accounts, Team
//   editor             -> Dashboard, Composer, Posts
//   viewer             -> Dashboard, Posts
//
// Also shows: the "viewing workspace" bar for the super admin, and announcements for everyone else.
// Hiding links is only convenience; every API route enforces the same rules on the server.
(function () {
  window.Bluebee = window.Bluebee || {};

  const el = (tag, className, text) => {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text != null) n.textContent = text;
    return n;
  };
  const norm = (p) => (p === '/index.html' ? '/' : p);

  function requirementFor(path) {
    if (path.startsWith('/admin-')) return 'super';
    if (path === '/') return 'post';
    if (path === '/accounts.html') return 'accounts';
    if (path === '/team.html') return 'manage';
    if (path === '/dashboard.html' || path === '/posts.html') return 'workspace';
    return null;
  }

  function allowed(s, need) {
    const inWs = !!s.publisher;
    if (need === 'super') return s.isSuper;
    if (need === 'workspace') return inWs && s.role !== 'subadmin';   // dashboard + posts: never for subadmins
    if (need === 'post') return inWs && ['owner', 'editor', 'subadmin'].includes(s.role);
    if (need === 'manage') return inWs && s.role === 'owner';
    if (need === 'accounts') return inWs && !!s.canViewAccounts;   // owners, editors and subadmins; only the Add section is switched per user
    return true;
  }

  function navSection(title, items) {
    const wrap = el('div', 'nav-section');
    wrap.appendChild(el('span', null, title));
    const here = norm(location.pathname);
    items.forEach(([label, href, icon]) => {
      const a = el('a');
      a.href = href;
      if (norm(href) === here) { a.className = 'active'; a.setAttribute('aria-current', 'page'); }
      a.appendChild(el('b', 'nav-icon', icon));
      a.appendChild(document.createTextNode(label));
      wrap.appendChild(a);
    });
    return wrap;
  }

  function renderSidebar(s) {
    const nav = document.querySelector('.sidebar-nav');
    if (nav) {
      nav.replaceChildren();
      if (s.isSuper) {
        nav.appendChild(navSection('Platform', [
          ['Overview', '/admin-dashboard.html', '⌂'],
          ['Publishers', '/admin-publishers.html', '▦'],
          ['Editors', '/admin-editors.html', '♙'],
          ['Announcements', '/admin-announcements.html', '◉']
        ]));
        // Subadmins ("super publishers") have their own section, apart from publishers and editors.
        nav.appendChild(navSection('Subadmins', [['Subadmins', '/admin-subadmins.html', '★']]));
      }
      if (s.publisher && s.role === 'subadmin') {
        nav.appendChild(navSection('Subadmin', [['Composer', '/', '＋'], ['X Accounts', '/accounts.html', '𝕏']]));
      } else if (s.publisher) {
        const items = [['Dashboard', '/dashboard.html', '⌂']];
        if (['owner', 'editor'].includes(s.role)) items.push(['Composer', '/', '＋']);
        items.push(['Posts', '/posts.html', '≡']);
        if (['owner', 'editor'].includes(s.role)) items.push(['X Accounts', '/accounts.html', '𝕏']);
        if (s.role === 'owner') items.push(['Team', '/team.html', '♙']);
        nav.appendChild(navSection(s.isSuper ? 'Workspace' : s.publisher.name, items));
      }
    }

    const box = document.querySelector('.sidebar-user');
    if (box) {
      box.replaceChildren();
      box.appendChild(el('div', 'user-avatar', (s.user.name || '?').trim().charAt(0).toUpperCase()));
      const who = el('div');
      who.appendChild(el('strong', null, s.user.name));
      const roleText = s.isSuper ? 'Platform administrator' : ({ owner: 'Owner', editor: 'Editor', viewer: 'Viewer', subadmin: 'Subadmin' }[s.role] || s.role);
      who.appendChild(el('small', null, roleText));
      box.appendChild(who);
      const out = el('a', null, '↗');
      out.href = '#';
      out.id = 'logoutLink';
      out.title = 'Log out';
      out.setAttribute('aria-label', 'Log out');
      box.appendChild(out);
    }
  }

  function topOfMain() {
    return document.querySelector('main.content-shell');
  }

  // Super admin inside a workspace: a clear bar with a way back.
  function renderWorkspaceBar(s) {
    const main = topOfMain();
    if (!main || !s.isSuper || !s.publisher) return;
    const bar = el('div', 'workspace-bar');
    const text = el('span');
    text.appendChild(document.createTextNode('Viewing workspace '));
    text.appendChild(el('strong', null, s.publisher.name));
    text.appendChild(document.createTextNode(' as administrator'));
    const exit = el('button', 'button secondary small', 'Exit workspace');
    exit.type = 'button';
    exit.addEventListener('click', async () => {
      exit.disabled = true;
      try {
        const res = await fetch('/api/admin/exit-workspace', { method: 'POST' });
        const d = await res.json();
        location.href = d.redirect || '/admin-dashboard.html';
      } catch { exit.disabled = false; }
    });
    bar.append(text, exit);
    main.insertBefore(bar, main.firstChild);
  }

  function countdownText(endsAt) {
    const ms = new Date(endsAt).getTime() - Date.now();
    if (!Number.isFinite(ms)) return '';
    if (ms <= 0) return 'Countdown ended';
    const t = Math.floor(ms / 1000);
    const d = Math.floor(t / 86400), h = Math.floor((t % 86400) / 3600), m = Math.floor((t % 3600) / 60), sec = t % 60;
    return `${d ? d + 'd ' : ''}${h}h ${m}m ${sec}s left`;
  }

  // Announcements sit in one bar at the very top of the content column, so they appear on EVERY page for members
  // (dashboard, composer, posts, accounts, team ...) whatever the page's own markup is. New ones show up within a minute
  // without reloading; dismissed ones stay dismissed.
  let announceHost = null;
  let timers = [];
  const shown = new Map(); // announcement id -> signature, so unchanged ones are not redrawn every poll
  const BG = { 'X-Background': '1' };
  const DISMISS_KEY = 'bluebee_dismissed_announcements';
  const dismissedHere = () => { try { return JSON.parse(localStorage.getItem(DISMISS_KEY) || '[]'); } catch { return []; } };
  const rememberDismissed = (id) => { try { localStorage.setItem(DISMISS_KEY, JSON.stringify([...new Set([...dismissedHere(), id])].slice(-100))); } catch { /* ignore */ } };

  function announceContainer() {
    if (announceHost && document.body.contains(announceHost)) return announceHost;
    // Inside the page content (below the area reserved for the menu button), in normal flow: never over the header or the menu.
    const parent = topOfMain() || document.querySelector('.main-column') || document.body;
    announceHost = el('div', 'announce-list announce-top');
    announceHost.id = 'bluebeeAnnouncements';
    parent.insertBefore(announceHost, parent.firstChild);
    return announceHost;
  }

  function drawAnnouncements(all) {
    const list = all;   // permanent: nothing is hidden by a past dismissal
    const sig = list.map((a) => `${a.id}:${a.title}:${a.message}:${a.countdownEndsAt || ''}`).join('|');
    if (sig === shown.get('all')) return;
    shown.set('all', sig);
    timers.forEach(clearInterval);
    timers = [];
    const host = announceContainer();
    host.replaceChildren();
    list.forEach((a) => {
      const card = el('article', 'announce-card');
      const body = el('div');
      body.appendChild(el('strong', null, a.title));
      body.appendChild(el('p', null, a.message));
      if (a.countdownEndsAt) {
        const t = el('small', 'announce-timer', countdownText(a.countdownEndsAt));
        body.appendChild(t);
        timers.push(setInterval(() => { t.textContent = countdownText(a.countdownEndsAt); }, 1000));
      }
      card.append(body);   // no dismiss button: an announcement stays until the admin deletes it
      host.appendChild(card);
    });
  }

  async function refreshAnnouncements() {
    try {
      const res = await fetch('/api/announcements', { cache: 'no-store', headers: BG });
      if (res.ok) drawAnnouncements((await res.json()).announcements || []);
    } catch { /* offline: keep what is shown */ }
  }

  function startAnnouncements(s) {
    if (s.isSuper || !s.publisher) return;
    refreshAnnouncements();
    setInterval(refreshAnnouncements, 60000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshAnnouncements(); });
  }

  /* ---------- light / dark toggle (Heroicons sun + moon) ---------- */
  const THEME_KEY = 'bluebee_theme_invert';
  const ICONS = {   // Heroicons v2, 24px outline
    sun: 'M12 3v2.25m6.364.386-1.591 1.591M21 12h-2.25m-.386 6.364-1.591-1.591M12 18.75V21m-4.773-4.227-1.591 1.591M5.25 12H3m4.227-4.773L5.636 5.636M15.75 12a3.75 3.75 0 1 1-7.5 0 3.75 3.75 0 0 1 7.5 0Z',
    moon: 'M21.752 15.002A9.72 9.72 0 0 1 18 15.75c-5.385 0-9.75-4.365-9.75-9.75 0-1.33.266-2.597.748-3.752A9.753 9.753 0 0 0 3 11.25C3 16.635 7.365 21 12.75 21a9.753 9.753 0 0 0 9.002-5.998Z'
  };
  function heroIcon(name) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    [['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.5'], ['stroke-linecap', 'round'],
      ['stroke-linejoin', 'round'], ['aria-hidden', 'true'], ['class', `tt-${name}`]].forEach(([k, v]) => svg.setAttribute(k, v));
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', ICONS[name]);
    svg.appendChild(path);
    return svg;
  }
  // Is the page, WITHOUT the inversion layer, a dark design? (read from the real background colour)
  function baseIsDark() {
    for (const node of [document.body, document.querySelector('.app-frame'), document.documentElement]) {
      if (!node) continue;
      const m = getComputedStyle(node).backgroundColor.match(/rgba?\(([^)]+)\)/);
      if (!m) continue;
      const [r, g, b, a = 1] = m[1].split(',').map((x) => parseFloat(x));
      if (a === 0) continue;
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.5;
    }
    return false;
  }
  const isInverted = () => document.documentElement.classList.contains('theme-invert');
  const looksDark = () => baseIsDark() !== isInverted();

  function paintToggles() {
    const dark = looksDark();
    document.querySelectorAll('.theme-toggle').forEach((b) => {
      b.classList.toggle('is-dark', dark);
      b.setAttribute('aria-pressed', String(dark));
      b.setAttribute('aria-label', dark ? 'Switch to light mode' : 'Switch to dark mode');
      b.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
    });
  }
  function toggleTheme() {
    const next = !isInverted();
    document.documentElement.classList.toggle('theme-invert', next);
    try { localStorage.setItem(THEME_KEY, next ? '1' : '0'); } catch { /* storage blocked: still works for this visit */ }
    paintToggles();
  }
  function makeToggle(kind) {
    const b = el('button', `theme-toggle theme-toggle--${kind}`);
    b.type = 'button';
    b.append(heroIcon('sun'), heroIcon('moon'));
    b.addEventListener('click', toggleTheme);
    return b;
  }
  // Phone layout (the hamburger is showing): the toggle floats top-right, copying the hamburger's size, position and colours.
  // Desktop: it sits to the right of the "Bluebee" text in the sidebar.
  function syncToggles() {
    const menu = document.getElementById('menuToggle');
    const mobile = !!menu && getComputedStyle(menu).display !== 'none';
    document.documentElement.classList.toggle('is-mobile', mobile);
    const f = document.querySelector('.theme-toggle--float');
    if (f && mobile) {
      const r = menu.getBoundingClientRect();
      const cs = getComputedStyle(menu);
      f.style.top = `${r.top}px`;
      f.style.right = `${r.left}px`;
      f.style.width = `${r.width}px`;
      f.style.height = `${r.height}px`;
      f.style.background = cs.backgroundColor;
      f.style.border = `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`;
      f.style.borderRadius = cs.borderTopLeftRadius;
      f.style.boxShadow = cs.boxShadow;
      f.style.color = cs.color;
    }
    paintToggles();
  }
  function initThemeToggle() {
    const brand = document.querySelector('.sidebar-brand');
    if (brand && !brand.querySelector('.theme-toggle')) brand.insertBefore(makeToggle('brand'), brand.querySelector('.sidebar-close') || null);
    if (!document.querySelector('.theme-toggle--float')) document.body.appendChild(makeToggle('float'));
    syncToggles();
    requestAnimationFrame(syncToggles);
    window.addEventListener('resize', syncToggles);
    window.addEventListener('orientationchange', syncToggles);
    window.addEventListener('load', syncToggles);
    const menu = document.getElementById('menuToggle');
    if (menu && window.ResizeObserver) new ResizeObserver(syncToggles).observe(menu);   // keep the toggle matched if the hamburger is restyled
  }

  async function start() {
    if (!window.bluebeeSession) return;
    const s = await window.bluebeeSession;
    if (!s) return;
    window.Bluebee.session = s;

    if (!allowed(s, requirementFor(norm(location.pathname)))) {
      document.documentElement.classList.add('auth-pending');
      location.replace(s.home || '/');
      return;
    }
    renderSidebar(s);
    renderWorkspaceBar(s);
    startAnnouncements(s);
    document.dispatchEvent(new CustomEvent('bluebee:session', { detail: s }));
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { initThemeToggle(); start(); });
  else { initThemeToggle(); start(); }
})();
