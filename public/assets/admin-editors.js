document.addEventListener('DOMContentLoaded', () => {
  const { api, apiJson, el, initShell, showToast, showSecret, liveFilter, openModal, confirmAction } = window.Bluebee;
  initShell();

  const rowsEl = document.getElementById('editorRows');
  const search = document.getElementById('editorSearch');
  const statusEl = document.getElementById('editorStatus');
  const empty = document.getElementById('editorEmpty');

  function resetPassword(person) {
    const input = el('input');
    input.type = 'password';
    input.placeholder = 'Leave blank to generate one';
    input.autocomplete = 'new-password';
    const label = el('label', null, 'New password (optional)');
    label.appendChild(input);
    openModal(`Reset password for ${person.name}`, [el('p', null, 'Set a new password, or leave it blank to generate a strong one. Their current password stops working immediately.'), label], [
      { label: 'Cancel', onClick: (close) => close() },
      {
        label: 'Reset password', kind: 'primary',
        onClick: async (close, btn) => {
          btn.disabled = true;
          try {
            const d = await apiJson(`/api/admin/editors/${encodeURIComponent(person.id)}/password`, 'POST', { password: input.value });
            close();
            if (d.temporaryPassword) showSecret('New password', `Give this to ${person.email}. It is shown only once.`, d.temporaryPassword);
            else showToast('Password updated');
          } catch (err) { btn.disabled = false; showToast(err.message, true); }
        }
      }
    ]);
  }

  function renderRow(p) {
    const tr = el('tr');
    tr.dataset.search = [p.name, p.email, p.publisherName, p.role, p.status].join(' ').toLowerCase();
    const who = el('td'); who.append(el('strong', null, p.name), el('small', null, p.email));
    const ws = el('td', null, p.publisherName);
    const role = el('td'); role.append(el('span', `pill ${p.role === 'owner' ? 'owner' : ''}`, p.role));
    const st = el('td'); st.append(el('span', `pill ${p.status}`, p.status));

    // "Add an X account" section: Shown = they can connect new accounts themselves; Hidden = only you add accounts.
    // Rows are updated in place after a change (no full reload), so the list can never "disappear" mid-edit.
    const acc = el('td');
    if (p.role === 'viewer') {
      acc.append(el('small', null, 'n/a'));
    } else {
      const sw = el('button', 'text-button');
      sw.type = 'button';
      const paintSwitch = () => {
        const on = p.canManageAccounts;
        sw.textContent = on ? 'Shown · Hide' : 'Hidden · Show';
        sw.className = `text-button ${on ? '' : 'muted'}`;
        sw.title = on ? 'They can add X accounts themselves. Click to hide the section.' : 'You add their X accounts. Click to let them.';
      };
      paintSwitch();
      sw.addEventListener('click', async () => {
        sw.disabled = true;
        const next = !p.canManageAccounts;
        try {
          await apiJson(`/api/admin/editors/${encodeURIComponent(p.id)}`, 'PATCH', { canManageAccounts: next });
          p.canManageAccounts = next;
          paintSwitch();
          showToast(next ? 'Add-account section shown' : 'Add-account section hidden');
        } catch (err) { showToast(err.message, true); }
        sw.disabled = false;
      });
      acc.append(sw);
    }

    const actions = el('div', 'row-actions');
    const reset = el('button', 'text-button', 'Change password');
    reset.type = 'button';
    reset.addEventListener('click', () => resetPassword(p));
    const pill = st.firstChild;
    const toggle = el('button', 'text-button');
    toggle.type = 'button';
    const paintStatus = () => {
      toggle.textContent = p.status === 'active' ? 'Disable' : 'Enable';
      toggle.className = `text-button ${p.status === 'active' ? 'danger' : ''}`;
      pill.className = `pill ${p.status}`;
      pill.textContent = p.status;
      tr.dataset.search = [p.name, p.email, p.publisherName, p.role, p.status].join(' ').toLowerCase();
    };
    paintStatus();
    toggle.addEventListener('click', async () => {
      toggle.disabled = true;
      const next = p.status === 'active' ? 'disabled' : 'active';
      try {
        await apiJson(`/api/admin/editors/${encodeURIComponent(p.id)}`, 'PATCH', { status: next });
        p.status = next;
        paintStatus();
      } catch (err) { showToast(err.message, true); }
      toggle.disabled = false;
    });
    actions.append(reset, toggle);
    if (p.role !== 'owner') {   // owners go together with their publisher (Publishers page)
      const del = el('button', 'text-button danger', 'Delete');
      del.type = 'button';
      del.addEventListener('click', () => confirmAction({
        title: `Delete ${p.name}?`,
        message: `${p.name} (${p.email}) will be permanently deleted and can no longer sign in. Posts they made stay in the history. This cannot be undone.`,
        button: 'Delete permanently',
        onConfirm: async () => {
          await apiJson(`/api/admin/editors/${encodeURIComponent(p.id)}`, 'DELETE');
          showToast(`${p.name} deleted`);
          load();
        }
      }));
      actions.append(del);
    }
    const act = el('td'); act.append(actions);
    tr.append(who, ws, role, acc, st, act);
    return tr;
  }

  async function load() {
    try {
      const { editors } = await api('/api/admin/editors');
      document.getElementById('editorCount').textContent = `${editors.length} editor${editors.length === 1 ? '' : 's'}`;
      const rows = editors.map(renderRow);
      rowsEl.replaceChildren(...rows);
      liveFilter(search, rows, statusEl, empty);
    } catch (err) { showToast(`Could not load editors. ${err.message}`, true); }
  }
  load();
});
