// Services and stream limits: one row per service and instance type (configured or seen on a machine),
// editable by signed-in users. Saved to services.json by the router, then applied by every router.
import { esc } from './format.js';

export function createLimits({ rows, error, meta }) {
  let lastKey = '';
  const editing = new Set(); // rows whose input the user changed: do not overwrite them on refresh

  function rowsFor(services, machines) {
    return services.flatMap(s => {
      const types = [...new Set([...Object.keys(s.limits), ...machines.filter(m => m.service === s.name).map(m => m.instance_type)])].sort();
      return types.map(type => {
        const members = machines.filter(m => m.service === s.name && m.instance_type === type && !m.retired);
        return { key: `${s.name}/${type}`, service: s, type, limit: s.limits[type], caps: members.map(m => m.cap) };
      });
    });
  }

  function render(snapshot, machines) {
    if (!snapshot) return;
    meta.textContent = snapshot.error ? `(config read failed: ${snapshot.error})`
      : `(from services.json, read ${new Date(snapshot.refreshed_at).toLocaleTimeString()})`;
    const list = rowsFor(snapshot.services, machines);
    const key = JSON.stringify(list.map(r => [r.key, r.limit, r.caps]));
    if (key === lastKey) return; // keep focus and typed values between identical snapshots
    lastKey = key;
    if (!list.length) {
      rows.innerHTML = '<tr><td colspan="7" class="empty">No services configured.</td></tr>';
      return;
    }
    rows.querySelector('.empty')?.closest('tr').remove();
    for (const tr of rows.querySelectorAll('tr[data-key]')) {
      if (!editing.has(tr.dataset.key)) tr.remove();
    }
    for (const r of list) {
      if (editing.has(r.key)) continue;
      const s = r.service;
      const tr = document.createElement('tr');
      Object.assign(tr.dataset, { key: r.key, service: s.name, type: r.type });
      tr.innerHTML = `<td>${esc(s.name)}</td><td>:${s.port}${esc(s.health)}</td><td>${esc(r.type)}</td><td>${r.caps.length}</td>`
        + `<td>${r.caps.length ? esc(r.caps.join(', ')) : '—'}</td>`
        + `<td><input type="number" min="1" max="${s.max_per_machine}" step="1" value="${r.limit ?? ''}" `
        + `placeholder="not set: no traffic" data-field="max_streams" aria-label="streams per machine for ${esc(r.key)}">`
        + ` <span class="subtle">max ${s.max_per_machine}</span></td>`
        + '<td><button type="button" class="btn" data-save>Save</button></td>';
      rows.append(tr);
    }
  }

  rows.addEventListener('input', event => {
    const tr = event.target.closest('tr[data-key]');
    if (tr) editing.add(tr.dataset.key);
  });

  rows.addEventListener('click', async event => {
    const button = event.target.closest('[data-save]');
    if (!button) return;
    const tr = button.closest('tr');
    error.textContent = '';
    button.disabled = true;
    try {
      const url = `/v1/services/${encodeURIComponent(tr.dataset.service)}/limits/${encodeURIComponent(tr.dataset.type)}`;
      const response = await fetch(url, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ max_streams: Number(tr.querySelector('[data-field=max_streams]').value) }),
      });
      if (!response.ok) {
        const body = await response.json();
        throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
      }
      editing.delete(tr.dataset.key);
      lastKey = '';
    } catch (failure) {
      error.textContent = `${tr.dataset.key}: ${failure.message}`;
    } finally {
      button.disabled = false;
    }
  });

  return { render };
}
