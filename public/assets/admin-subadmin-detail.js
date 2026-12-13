document.addEventListener('DOMContentLoaded', async () => {
  const { api, apiJson, el, initShell, showToast, showSecret, liveFilter, formatDate, openModal } = window.Bluebee;
  initShell();

  const id = new URLSearchParams(location.search).get('id');
  if (!id) { location.replace('/admin-subadmins.html'); return; }
  const base = `/api/admin/subadmins/${encodeURIComponent(id)}`;
  const fmt = (n) => Number(n || 0).toLocaleString('en-US');
  const form = document.getElementById('subEditForm');
  const PAGE = 50;
  let offset = 0;
  let sub = null;

  function fill(d) {
    sub = d.subadmin;
    document.getElementById('subTitle').textContent = sub.name;
    document.getElementById('subEmail').textContent = sub.owner ? sub.owner.email : '—';
    document.getElementById('subCreated').textContent = formatDate(sub.createdAt);
    form.elements.name.value = sub.name;
    form.elements.status.value = sub.status;
    form.elements.xAccounts.value = (sub.overrides && sub.overrides.xAccounts) || '';
    form.elements.monthlyPosts.value = (sub.overrides && sub.overrides.monthlyPosts) || '';
    form.elements.xAccounts.placeholder = `${fmt(d.defaults.xAccounts)} default`;
    form.elements.monthlyPosts.placeholder = `${fmt(d.defaults.monthlyPosts)} default`;
    const u = sub.usage || {};
    const cards = [['X accounts', `${fmt(u.accounts)} / ${fmt(sub.limits.xAccounts)}`, 'Used / limit'], ['Posts this month', fmt(u.monthPosts), `Limit ${fmt(sub.limits.monthlyPosts)}`],
      ['Total posts', fmt(u.posts), 'All time'], ['Status', sub.status, sub.status === 'active' ? 'Can sign in and post' : 'Locked out']];
    document.getElementById('detailMetrics').replaceChildren(...cards.map(([l, v, n]) => {
      const c = el('article', 'metric-card');
      c.append(el('span', null, l), el('strong', null, v), el('small', null, n));
      return c;
    }));
  }

  function renderAccounts(accounts) {
    document.getElementById('acctCount').textContent = `${fmt(accounts.length)} X account${accounts.length === 1 ? '' : 's'}`;
    const rows = accounts.map((a) => {
      const tr = el('tr');
      tr.dataset.search = [a.label, a.username, a.adsAccountId].filter(Boolean).join(' ').toLowerCase();
      const name = el('td'); name.append(el('strong', null, a.label), el('small', null, a.username ? `@${a.username}` : ''));
      const sess = el('td'); sess.append(el('span', `pill ${a.hasSession && a.sessionState !== 'rejected' ? 'active' : 'suspended'}`, !a.hasSession ? 'Missing' : a.sessionState === 'rejected' ? 'Rejected' : a.sessionState === 'ok' ? 'Working' : 'Saved'));
      const st = el('td'); st.append(el('span', `pill ${a.status}`, a.status));
      tr.append(name, el('td', null, a.adsAccountId), sess, st, el('td', null, formatDate(a.createdAt)));
      return tr;
    });
    document.getElementById('acctRows').replaceChildren(...rows);
    liveFilter(document.getElementById('acctSearch'), rows, document.getElementById('acctStatus'), null);
  }

  function activityRow(p) {
    const tr = el('tr');
    const result = el('td');
    if (p.status === 'published') {
      const pill = el('span', 'pill active', 'Published');
      result.append(pill);
      if (p.postUrl) { const a = el('a', 'text-button', ' View'); a.href = p.postUrl; a.target = '_blank'; a.rel = 'noopener noreferrer'; result.append(a); }
    } else {
      result.append(el('span', 'pill suspended', 'Failed'), el('small', null, p.error || ''));
    }
    const head = el('td'); head.append(el('strong', null, p.headline || '—'), el('small', null, p.by ? `by ${p.by}` : ''));
    tr.append(el('td', null, formatDate(p.createdAt)), el('td', null, p.accountLabel || '—'), head, result);
    return tr;
  }

  async function loadPosts(reset) {
    if (reset) { offset = 0; document.getElementById('actRows').replaceChildren(); }
    const d = await api(`${base}/posts?offset=${offset}&limit=${PAGE}`);
    document.getElementById('actRows').append(...d.posts.map(activityRow));
    offset += d.posts.length;
    document.getElementById('actCount').textContent = `${fmt(d.total)} post${d.total === 1 ? '' : 's'} (latest first)`;
    document.getElementById('actEmpty').hidden = d.total > 0;
    document.getElementById('moreBtn').hidden = offset >= d.total;
  }

  async function loadAll() {
    try {
      const d = await api(base);
      fill(d);
      renderAccounts(d.accounts);
      await loadPosts(true);
    } catch (err) { showToast(err.message, true); }
  }

  document.getElementById('moreBtn').addEventListener('click', () => loadPosts(false).catch((e) => showToast(e.message, true)));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const save = document.getElementById('subSave');
    save.disabled = true;
    try {
      await apiJson(base, 'PATCH', {
        name: form.elements.name.value, status: form.elements.status.value,
        limits: { xAccounts: form.elements.xAccounts.value, monthlyPosts: form.elements.monthlyPosts.value }
      });
      showToast('Saved');
      const d = await api(base);
      fill(d);
    } catch (err) { showToast(err.message, true); }
    save.disabled = false;
  });

  document.getElementById('resetPw').addEventListener('click', () => {
    const input = el('input'); input.type = 'password'; input.placeholder = 'Leave blank to generate one'; input.autocomplete = 'new-password';
    const label = el('label', null, 'New password (optional)'); label.appendChild(input);
    openModal('Reset password', [el('p', null, 'Their current password stops working immediately.'), label], [
      { label: 'Cancel', onClick: (close) => close() },
      { label: 'Reset password', kind: 'primary', onClick: async (close, btn) => {
        btn.disabled = true;
        try {
          const d = await apiJson(`${base}/password`, 'POST', { password: input.value });
          close();
          if (d.temporaryPassword) showSecret('New password', 'Give this to the subadmin. It is shown only once.', d.temporaryPassword);
          else showToast('Password updated');
        } catch (err) { btn.disabled = false; showToast(err.message, true); }
      } }
    ]);
  });

  loadAll();
});
