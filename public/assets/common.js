// Shared helpers for the Dashboard and Posts pages.
(function () {
  let toastTimer = null;

  function initShell() {
    eyeify(document);   // every password / cookie field gets a show-hide eye
    const open = () => document.body.classList.add('nav-open');
    const close = () => document.body.classList.remove('nav-open');
    const t = document.getElementById('menuToggle');
    const c = document.getElementById('sidebarClose');
    const o = document.getElementById('sidebarOverlay');
    if (t) t.addEventListener('click', open);
    if (c) c.addEventListener('click', close);
    if (o) o.addEventListener('click', close);
  }

  function showToast(msg, isError = false) {
    const toast = document.getElementById('toast');
    if (!toast) return;
    toast.textContent = msg;
    toast.className = `toast show ${isError ? 'error' : ''}`;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.className = 'toast'; }, 5000);
  }

  async function api(path, opts = {}) {
    const res = await fetch(path, opts);
    const type = res.headers.get('content-type') || '';
    if (!type.includes('application/json')) throw new Error(`Server status ${res.status}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Server error');
    return data;
  }

  // e.g. "Oct 23, 2026 10:05 PM" (in the viewer's own timezone)
  function formatDate(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return '';
    const date = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    return `${date} ${time}`;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;   // textContent only: headlines/errors are never parsed as HTML
    return node;
  }

  // One history entry. detailed=false is the compact dashboard row; detailed=true adds text, URL, error, actions.
  function buildPostItem(post, { detailed = false } = {}) {
    const published = post.status === 'published';
    const li = el('li', 'activity-item');
    li.dataset.id = post.id;

    li.appendChild(el('div', `status-icon ${published ? 'published' : 'failed'}`, published ? '✓' : '!'));

    const body = el('div', 'activity-body');
    body.appendChild(el('div', 'activity-title', post.headline || 'Untitled post'));
    body.appendChild(el('div', 'activity-meta', `${post.accountLabel || 'Account'} · ${formatDate(post.createdAt)}`));

    if (detailed) {
      if (post.postText) body.appendChild(el('p', 'post-text', post.postText));
      if (post.websiteUrl) body.appendChild(el('p', 'post-url', post.websiteUrl));
      if (!published && post.error) body.appendChild(el('p', 'post-error', post.error));
    }

    const foot = el('div', 'post-foot');
    foot.appendChild(el('span', `badge ${published ? 'published' : 'failed'}`, published ? 'Published' : 'Failed'));
    if (detailed) {
      if (published && post.postUrl) {
        const a = el('a', 'post-link', 'View Post');
        a.href = post.postUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        foot.appendChild(a);
      }
      const del = el('button', 'button danger small', 'Delete');
      del.type = 'button';
      del.dataset.delete = post.id;
      del.setAttribute('aria-label', `Delete history entry: ${post.headline || 'Untitled post'}`);
      foot.appendChild(del);
    }
    body.appendChild(foot);
    li.appendChild(body);
    return li;
  }

  // JSON request helper: apiJson('/api/team', 'POST', { ... })
  function apiJson(path, method = 'POST', body) {
    return api(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  }

  // Live "type to filter" for tables/lists. rows: elements carrying data-search="lowercase text".
  function liveFilter(input, rows, statusEl, emptyEl) {
    const run = () => {
      const q = input.value.trim().toLowerCase();
      let shown = 0;
      rows.forEach((r) => {
        const hit = !q || (r.dataset.search || '').includes(q);
        r.hidden = !hit;
        if (hit) shown += 1;
      });
      if (statusEl) statusEl.textContent = `${shown} of ${rows.length} results`;
      if (emptyEl) emptyEl.hidden = shown > 0 || rows.length === 0;
    };
    if (input._liveFilter) input.removeEventListener('input', input._liveFilter);   // reloads must not stack listeners
    input._liveFilter = run;
    input.addEventListener('input', run);
    run();
  }

  // Modal built from DOM nodes. content: array of nodes. Resolves nothing; use the returned close().
  function openModal(title, content, actions) {
    const backdrop = el('div', 'modal-backdrop');
    const modal = el('div', 'modal');
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.appendChild(el('h3', null, title));
    content.forEach((n) => modal.appendChild(n));
    const bar = el('div', 'modal-actions');
    const close = () => { backdrop.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    actions.forEach((a) => {
      const b = el('button', `button ${a.kind || 'secondary'}`, a.label);
      b.type = 'button';
      b.addEventListener('click', () => a.onClick(close, b));
      bar.appendChild(b);
    });
    modal.appendChild(bar);
    backdrop.appendChild(modal);
    backdrop.addEventListener('click', (e) => { if (e.target === backdrop) close(); });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(backdrop);
    eyeify(modal);   // password / cookie fields inside dialogs get the eye too
    return close;
  }

  // Shows a generated password exactly once, with a copy button.
  function showSecret(title, intro, secret) {
    const box = el('code', 'secret-box', secret);
    const copy = el('button', 'button secondary small', 'Copy');
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(secret); copy.textContent = 'Copied'; } catch { copy.textContent = 'Select and copy'; }
    });
    openModal(title, [el('p', null, intro), box, copy], [{ label: 'Done', kind: 'primary', onClick: (close) => close() }]);
  }

  /* ---------- eye toggle for password-type fields (passwords and the X cookies) ---------- */
  const SVG_NS = 'http://www.w3.org/2000/svg';
  function eyeIcon(open) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    [['viewBox', '0 0 24 24'], ['width', '18'], ['height', '18'], ['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '2'],
      ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true']].forEach(([k, v]) => svg.setAttribute(k, v));
    const add = (tag, attrs) => { const n = document.createElementNS(SVG_NS, tag); Object.entries(attrs).forEach(([k, v]) => n.setAttribute(k, v)); svg.appendChild(n); };
    if (open) {
      add('path', { d: 'M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z' });
      add('circle', { cx: '12', cy: '12', r: '3' });
    } else {
      add('path', { d: 'M17.94 17.94A10.9 10.9 0 0 1 12 19c-6.5 0-10-7-10-7a18.5 18.5 0 0 1 4.06-5.06' });
      add('path', { d: 'M9.9 4.24A10.4 10.4 0 0 1 12 5c6.5 0 10 7 10 7a18.5 18.5 0 0 1-2.16 3.19' });
      add('path', { d: 'M1 1l22 22' });
    }
    return svg;
  }

  function addEyeToggle(input) {
    if (!input || input.dataset.eye === '1' || input.type !== 'password') return;
    input.dataset.eye = '1';
    const wrap = el('span', 'pw-wrap');
    const cs = getComputedStyle(input);
    wrap.style.marginTop = cs.marginTop;        // the field's own spacing moves to the wrapper so the eye stays centred on the input
    wrap.style.marginBottom = cs.marginBottom;
    input.style.margin = '0';
    input.before(wrap);
    wrap.appendChild(input);

    const btn = el('button', 'pw-eye');
    btn.type = 'button';
    let visible = false;
    const paint = () => {
      btn.replaceChildren(eyeIcon(!visible));   // eye = "click to show", slashed eye = "click to hide"
      btn.setAttribute('aria-label', visible ? 'Hide' : 'Show');
      btn.setAttribute('aria-pressed', String(visible));
      btn.title = visible ? 'Hide' : 'Show';
    };
    btn.addEventListener('click', () => {
      visible = !visible;
      input.type = visible ? 'text' : 'password';
      paint();
      input.focus({ preventScroll: true });
    });
    paint();
    wrap.appendChild(btn);
    if (input.form) input.form.addEventListener('reset', () => { visible = false; input.type = 'password'; paint(); });
  }
  const eyeify = (root = document) => root.querySelectorAll('input[type=password]').forEach(addEyeToggle);

  /* ---------- confirmation dialogs for permanent deletes ---------- */
  // Plain confirm. onConfirm may be async; throwing keeps the dialog open and shows the error.
  function confirmAction({ title, message, button = 'Delete', onConfirm }) {
    openModal(title, [el('p', null, message)], [
      { label: 'Cancel', onClick: (close) => close() },
      {
        label: button, kind: 'danger',
        onClick: async (close, btn) => {
          btn.disabled = true;
          try { await onConfirm(); close(); } catch (err) { btn.disabled = false; showToast(err.message, true); }
        }
      }
    ]);
  }
  // Big deletes: the person must type the exact name first.
  function confirmTyped({ title, message, expected, button = 'Delete permanently', onConfirm }) {
    const input = el('input');
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = expected;
    const label = el('label', null, `Type “${expected}” to confirm`);
    label.appendChild(input);
    openModal(title, [el('p', null, message), label], [
      { label: 'Cancel', onClick: (close) => close() },
      {
        label: button, kind: 'danger',
        onClick: async (close, btn) => {
          if (input.value.trim() !== expected) return showToast('That does not match the name.', true);
          btn.disabled = true;
          try { await onConfirm(); close(); } catch (err) { btn.disabled = false; showToast(err.message, true); }
        }
      }
    ]);
  }

  window.Bluebee = Object.assign(window.Bluebee || {}, { addEyeToggle, eyeify, confirmAction, confirmTyped, initShell, showToast, api, apiJson, formatDate, el, buildPostItem, liveFilter, openModal, showSecret });
})();
