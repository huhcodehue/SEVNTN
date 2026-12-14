document.addEventListener('DOMContentLoaded', () => {
  const { api, apiJson, el, initShell, showToast, openModal } = window.Bluebee;
  initShell();

  // The three X cookies are typed into separate fields; the server still receives them as one combined string.
  // Tolerates a pasted "auth_token=abc;" or "abc" with quotes.
  const clean = (v, name) => String(v || '').trim().replace(new RegExp(`^${name}\\s*=\\s*`, 'i'), '').replace(/^["']|["']$/g, '').replace(/;\s*$/, '').trim();
  function buildCookie(authToken, ct0, twid) {
    const a = clean(authToken, 'auth_token');
    const c = clean(ct0, 'ct0');
    const t = clean(twid, 'twid');
    if (!a || !c) return '';
    return `auth_token=${a}; ct0=${c}${t ? `; twid=${t}` : ''}`;
  }
  // Three labelled inputs for the "Update session" dialog. read() gives the combined cookie string.
  function cookieInputs() {
    const make = (text, hint) => {
      const input = el('input');
      input.type = 'password';
      input.autocomplete = 'off';
      input.spellcheck = false;
      const label = el('label', null, text);
      if (hint) label.append(' ', el('span', 'optional', hint));
      label.appendChild(input);
      return { input, label };
    };
    const a = make('auth_token');
    const c = make('ct0');
    const t = make('twid', 'recommended for 2FA accounts');
    return { nodes: [a.label, c.label, t.label], read: () => buildCookie(a.input.value, c.input.value, t.input.value) };
  }

  const form = document.getElementById('accountForm');
  const submit = document.getElementById('accountSubmit');
  const list = document.getElementById('accountList');
  const empty = document.getElementById('accountEmpty');
  const usage = document.getElementById('usageLine');
  const addPanel = document.getElementById('addPanel');
  const layout = document.getElementById('accountsLayout');
  let canToggleStatus = true;   // false for subadmins: they cannot suspend or re-enable X accounts
  let mode = 'full';   // 'session' = an editor allowed by the administrator to update the cookies of their own accounts only

  function updateSession(a) {
    const fields = cookieInputs();
    const intro = el('p', null, 'Paste the cookies from x.com while signed in as this account. They replace the saved session.');
    openModal(`Update session for ${a.label}`, [intro, ...fields.nodes], [
      { label: 'Cancel', onClick: (close) => close() },
      {
        label: 'Save session', kind: 'primary',
        onClick: async (close, btn) => {
          const cookie = fields.read();
          if (!cookie) return showToast('Enter the auth_token and ct0 cookies.', true);
          btn.disabled = true;
          try { await apiJson(`/api/accounts/${encodeURIComponent(a.id)}`, 'PATCH', { cookie }); close(); showToast('Session saved'); load(); }
          catch (err) { btn.disabled = false; showToast(err.message, true); }
        }
      }
    ]);
  }

  function confirmDelete(a) {
    openModal('Delete this X account?', [el('p', null, `“${a.label}” and its saved session will be removed, and team members lose access to it. Existing post history is kept.`)], [
      { label: 'Cancel', onClick: (close) => close() },
      {
        label: 'Delete', kind: 'danger',
        onClick: async (close, btn) => {
          btn.disabled = true;
          try { await apiJson(`/api/accounts/${encodeURIComponent(a.id)}`, 'DELETE'); close(); showToast('Account deleted'); load(); }
          catch (err) { btn.disabled = false; showToast(err.message, true); }
        }
      }
    ]);
  }

  function renderAccount(a) {
    const row = el('article');
    row.append(el('div', 'avatar', (a.label || '?').charAt(0).toUpperCase()));
    const info = el('div');
    info.append(
      el('strong', null, a.label),
      el('small', null, [a.username ? `@${a.username}` : '', `Ads ${a.adsAccountId}`, !a.hasSession ? 'No posting session' : a.sessionState === 'rejected' ? 'SESSION REJECTED by X: update the cookies' : a.sessionState === 'ok' ? 'Session working' : 'Posting session saved', a.status === 'disabled' ? 'Disabled' : ''].filter(Boolean).join(' · '))
    );
    const actions = el('div', 'row-actions');
    const sess = el('button', 'text-button', a.hasSession ? 'Update session' : 'Add session');
    sess.type = 'button';
    sess.addEventListener('click', () => updateSession(a));
    if (mode === 'session') { actions.append(sess); row.append(info, actions); return row; }
    const toggle = el('button', 'text-button muted', a.status === 'active' ? 'Disable' : 'Enable');
    toggle.type = 'button';
    toggle.addEventListener('click', async () => {
      try { await apiJson(`/api/accounts/${encodeURIComponent(a.id)}`, 'PATCH', { status: a.status === 'active' ? 'disabled' : 'active' }); load(); }
      catch (err) { showToast(err.message, true); }
    });
    const del = el('button', 'text-button danger', 'Delete');
    del.type = 'button';
    del.addEventListener('click', () => confirmDelete(a));
    actions.append(...(canToggleStatus ? [sess, toggle, del] : [sess, del]));
    row.append(info, actions);
    return row;
  }

  async function load() {
    try {
      const data = await api('/api/accounts');
      const { accounts, limit } = data;
      mode = data.mode || 'full';
      canToggleStatus = data.canToggleStatus !== false;
      const full = mode === 'full';
      const canAdd = !!data.canAdd;   // the "Add an X account" section is switched on / off per user by the administrator
      addPanel.hidden = !canAdd;
      layout.style.gridTemplateColumns = canAdd ? '' : '1fr';
      usage.textContent = `${accounts.length} of ${limit} X account${limit === 1 ? '' : 's'} used.`;
      document.getElementById('listNote').textContent = `${accounts.length} of ${limit} X account${limit === 1 ? '' : 's'} used.${canAdd ? '' : ' New accounts are added by your administrator.'}`;
      list.replaceChildren(...accounts.map(renderAccount));
      empty.hidden = accounts.length > 0;
      submit.disabled = !canAdd || accounts.length >= limit;
    } catch (err) { showToast(`Could not load accounts. ${err.message}`, true); }
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    const cookie = buildCookie(f.get('authToken'), f.get('ct0'), f.get('twid'));
    if (!cookie) return showToast('Enter the auth_token and ct0 cookies.', true);
    submit.disabled = true;
    try {
      await apiJson('/api/accounts', 'POST', {
        label: f.get('label'), username: f.get('username'), adsAccountId: f.get('adsAccountId'), cookie
      });
      form.reset();
      showToast('X account saved');
    } catch (err) { showToast(err.message, true); }
    load();
  });

  load();
});
