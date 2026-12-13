document.addEventListener('DOMContentLoaded', () => {
  const { api, apiJson, el, initShell, showToast, showSecret, liveFilter, formatDate, openModal, confirmTyped } = window.Bluebee;
  initShell();

  const fmt = (n) => Number(n || 0).toLocaleString('en-US');
  const form = document.getElementById('subForm');
  const submit = document.getElementById('subSubmit');
  const rowsEl = document.getElementById('subRows');
  const LABELS = {
    'subadmin.created': 'Subadmin created', 'subadmin.updated': 'Subadmin updated', 'subadmin.password_reset': 'Password reset',
    'post.published': 'Post published', 'post.failed': 'Post failed', 'account.added': 'X account added',
    'account.removed': 'X account removed', 'account.session_updated': 'Cookies updated'
  };

  function resetPassword(p) {
    const input = el('input');
    input.type = 'password';
    input.placeholder = 'Leave blank to generate one';
    input.autocomplete = 'new-password';
    const label = el('label', null, 'New password (optional)');
    label.appendChild(input);
    openModal(`Reset password for ${p.name}`, [el('p', null, 'Their current password stops working immediately.'), label], [
      { label: 'Cancel', onClick: (close) => close() },
      {
        label: 'Reset password', kind: 'primary',
        onClick: async (close, btn) => {
          btn.disabled = true;
          try {
            const d = await apiJson(`/api/admin/subadmins/${encodeURIComponent(p.id)}/password`, 'POST', { password: input.value });
            close();
            if (d.temporaryPassword) showSecret('New password', `Give this to ${p.owner ? p.owner.email : 'the subadmin'}. It is shown only once.`, d.temporaryPassword);
            else showToast('Password updated');
          } catch (err) { btn.disabled = false; showToast(err.message, true); }
        }
      }
    ]);
  }

  function renderRow(p) {
    const tr = el('tr');
    const text = () => [p.name, p.owner && p.owner.email, p.status].filter(Boolean).join(' ').toLowerCase();
    tr.dataset.search = text();

    const who = el('td'); who.append(el('strong', null, p.name), el('small', null, p.owner ? p.owner.email : '—'));
    const accts = el('td', null, `${fmt(p.usage.accounts)} / ${fmt(p.limits.xAccounts)}`);
    const posts = el('td', null, fmt(p.usage.posts));
    const st = el('td'); const pill = el('span', `pill ${p.status}`, p.status); st.append(pill);

    const actions = el('div', 'row-actions');
    const view = el('a', 'text-button', 'View');
    view.href = `/admin-subadmin-detail.html?id=${encodeURIComponent(p.id)}`;
    const toggle = el('button', 'text-button');
    toggle.type = 'button';
    const paint = () => {
      toggle.textContent = p.status === 'active' ? 'Suspend' : 'Activate';
      toggle.className = `text-button ${p.status === 'active' ? 'danger' : ''}`;
      pill.className = `pill ${p.status}`;
      pill.textContent = p.status;
      tr.dataset.search = text();
    };
    paint();
    toggle.addEventListener('click', async () => {
      toggle.disabled = true;
      const next = p.status === 'active' ? 'suspended' : 'active';
      try {
        await apiJson(`/api/admin/subadmins/${encodeURIComponent(p.id)}`, 'PATCH', { status: next });
        p.status = next;
        paint();
        showToast(next === 'suspended' ? `${p.name} suspended` : `${p.name} activated`);
      } catch (err) { showToast(err.message, true); }
      toggle.disabled = false;
    });
    const pw = el('button', 'text-button muted', 'Password');
    pw.type = 'button';
    pw.addEventListener('click', () => resetPassword(p));
    const del = el('button', 'text-button danger', 'Delete');
    del.type = 'button';
    del.addEventListener('click', () => confirmTyped({
      title: `Delete ${p.name}?`,
      message: 'This permanently deletes the subadmin, all of their X accounts and saved cookies, and all of their post history. It cannot be undone.',
      expected: p.name,
      onConfirm: async () => {
        await apiJson(`/api/admin/subadmins/${encodeURIComponent(p.id)}`, 'DELETE', { confirmName: p.name });
        showToast(`${p.name} deleted`);
        load();
      }
    }));
    actions.append(view, toggle, pw, del);
    const act = el('td'); act.append(actions);
    tr.append(who, accts, posts, st, act);
    return tr;
  }

  async function load() {
    try {
      const d = await api('/api/admin/subadmins');
      document.getElementById('subLimitHint').textContent = `Blank uses the default (${fmt(d.defaults.xAccounts)}). You can raise it later for as many accounts as you want.`;

      const cards = [['Subadmins', d.stats.subadmins, 'Super publishers'], ['X accounts', d.stats.xAccounts, 'Across all subadmins'],
        ['Posts today', d.stats.postsToday, 'Attempts (UTC day)'], ['7-day failures', d.stats.failures7d, 'Needs review']];
      document.getElementById('subMetrics').replaceChildren(...cards.map(([l, v, n]) => {
        const c = el('article', 'metric-card');
        c.append(el('span', null, l), el('strong', null, fmt(v)), el('small', null, n));
        return c;
      }));

      document.getElementById('subCount').textContent = `${d.subadmins.length} subadmin${d.subadmins.length === 1 ? '' : 's'}`;
      const rows = d.subadmins.map(renderRow);
      rowsEl.replaceChildren(...rows);
      liveFilter(document.getElementById('subSearch'), rows, document.getElementById('subStatus'), document.getElementById('subEmpty'));

      document.getElementById('subAudit').replaceChildren(...d.activity.map((a) => {
        const row = el('article', a.type === 'post.failed' ? 'bad' : '');
        const body = el('div');
        body.append(el('strong', null, LABELS[a.type] || a.type), el('small', null, [a.publisherName, a.detail].filter(Boolean).join(' · ')));
        row.append(el('span'), body, el('time', null, formatDate(a.at)));
        return row;
      }));
      document.getElementById('subAuditEmpty').hidden = d.activity.length > 0;
    } catch (err) { showToast(`Could not load subadmins. ${err.message}`, true); }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    submit.disabled = true;
    try {
      const d = await apiJson('/api/admin/subadmins', 'POST', {
        name: f.get('name'), email: f.get('email'), password: f.get('password'), accountLimit: f.get('accountLimit')
      });
      form.reset();
      showToast(`Created ${d.subadmin.name}`);
      if (d.temporaryPassword) showSecret('Subadmin password', `Share this with ${d.subadmin.owner.email}. It is shown only once.`, d.temporaryPassword);
      load();
    } catch (err) { showToast(err.message, true); }
    finally { submit.disabled = false; }
  });

  load();
});
