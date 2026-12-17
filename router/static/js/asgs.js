// Fleet view per region: registered ASGs (pools.json) with their service, state (ok, not found,
// scan error) and editable sizes, and every machine with its state (probing, healthy, unhealthy,
// draining, not peered, no stream limit).
import { esc } from './format.js';

const MAX_SIZE = 10;
const ASG_COLUMNS = 10;
const STATE_TONE = { healthy: 'ok', probing: 'warn', draining: 'warn', ok: 'ok' };
const tone = state => STATE_TONE[state] ?? 'bad';

function regionHead(r) {
  const scanned = r.scanned_at ? `scanned ${new Date(r.scanned_at).toLocaleTimeString()}` : 'not scanned yet';
  const error = r.error ? ` · <span class="bad">${esc(r.error)}</span>` : '';
  return `<tr class="region-row"><td colspan="9"><strong>${esc(r.region)}</strong> `
    + `<span class="subtle">priority ${r.priority} · ${scanned}</span>${error}</td></tr>`;
}

function machineRows(r) {
  if (!r.machines.length) return '<tr><td colspan="9" class="empty">No machines.</td></tr>';
  return r.machines.map(m => `<tr><td></td><td>${esc(m.instance_id)}</td><td>${esc(m.instance_type)}</td>`
    + `<td>${esc(m.asg)}</td><td>${esc(m.ip)}:${m.port}</td><td>${esc(m.transport ?? '—')}</td>`
    + `<td>${esc(m.lifecycle ?? '—')} / ${esc(m.ec2_state ?? '—')}</td>`
    + `<td class="${tone(m.state)}" title="${esc(m.last_error ?? '')}">${esc(m.state)}</td><td>${m.active} / ${m.cap}</td></tr>`).join('');
}

function putSizes(region, name, sizes, confirmTerminate) {
  return fetch(`/v1/fleet/asgs/${encodeURIComponent(region)}/${encodeURIComponent(name)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...sizes, confirm_terminate: confirmTerminate }),
  });
}

async function errorText(response) {
  const body = await response.json().catch(() => null);
  return body?.error?.message ?? `HTTP ${response.status}`;
}

export function createAsgs({ rows, machines, error, meta, bulkInput, bulkButton }) {
  let lastKey = '';
  let latest = []; // ASGs from the last fleet view, for "desired for all"
  const editing = new Set(); // groups whose inputs the user changed: do not overwrite them on refresh

  const sizeInput = (asg, field) => `<input type="number" min="0" max="${MAX_SIZE}" step="1" `
    + `data-field="${field}" value="${asg[field]}" aria-label="${field} for ${esc(asg.name)}">`;

  function asgRow(asg) {
    const inService = asg.instances.filter(i => i.state === 'InService').length;
    const tr = document.createElement('tr');
    Object.assign(tr.dataset, { name: asg.name, region: asg.region, key: `${asg.region}/${asg.name}` });
    const service = asg.port == null ? esc(asg.service) : `${esc(asg.service)} :${asg.port}${esc(asg.health)}`;
    // A group that was never described (not found, or a first scan that failed) has no sizes to edit.
    const sizes = asg.min == null ? '<td>—</td><td>—</td><td>—</td><td></td>'
      : `<td>${sizeInput(asg, 'min')}</td><td>${sizeInput(asg, 'desired')}</td><td>${sizeInput(asg, 'max')}</td>`
        + '<td><button type="button" class="btn" data-save>Save</button></td>';
    tr.innerHTML = `<td>${esc(asg.region)}</td><td>${esc(asg.name)}</td><td>${service}</td>`
      + `<td class="${tone(asg.state)}">${esc(asg.state)}</td><td>${esc(asg.instance_types.join(', '))}</td>`
      + `<td title="${esc(asg.instances.map(i => `${i.id} ${i.state}`).join('\n'))}">${inService} in service / ${asg.instances.length}</td>`
      + sizes;
    return tr;
  }

  function render(fleet) {
    if (!fleet) return;
    const errors = Object.entries(fleet.errors ?? {}).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
    meta.textContent = `(router VPC ${fleet.router.vpc_id}, ${fleet.router.peered_vpcs.length} peered${errors.length ? `; ${errors.join('; ')}` : ''})`;
    machines.innerHTML = fleet.regions.map(r => regionHead(r) + machineRows(r)).join('');
    const asgs = fleet.regions.flatMap(r => r.asgs);
    latest = asgs;
    const key = JSON.stringify(asgs);
    if (key === lastKey) return;
    lastKey = key;
    if (!asgs.length) {
      rows.innerHTML = `<tr><td colspan="${ASG_COLUMNS}" class="empty">No Auto Scaling groups registered yet (scripts/4-register-asg.sh).</td></tr>`;
      return;
    }
    rows.querySelector('.empty')?.closest('tr').remove();
    for (const tr of rows.querySelectorAll('tr[data-key]')) {
      if (!editing.has(tr.dataset.key)) tr.remove();
    }
    for (const asg of asgs) {
      if (!editing.has(`${asg.region}/${asg.name}`)) rows.append(asgRow(asg));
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
    const value = field => Number(tr.querySelector(`[data-field=${field}]`).value);
    error.textContent = '';
    button.disabled = true;
    const save = confirmTerminate => putSizes(tr.dataset.region, tr.dataset.name,
      { min: value('min'), desired: value('desired'), max: value('max') }, confirmTerminate);
    try {
      let response = await save(false);
      let body = response.ok ? null : await response.json();
      if (body?.error?.code === 'would_terminate'
        && window.confirm(`${tr.dataset.name}: ${body.error.message}.\n\nTerminate the extra instance(s)?`)) {
        response = await save(true);
        body = response.ok ? null : await response.json();
      }
      if (!response.ok) throw new Error(body?.error?.message ?? `HTTP ${response.status}`);
      editing.delete(tr.dataset.key);
      lastKey = '';
    } catch (failure) {
      error.textContent = `${tr.dataset.name}: ${failure.message}`;
    } finally {
      button.disabled = false;
    }
  });

  // Sets desired on every sizable group. Min and max widen only as far as needed to hold it.
  // Groups that would lose instances are listed in one confirm; cancelling changes nothing.
  bulkButton.addEventListener('click', async () => {
    const desired = Number(bulkInput.value);
    error.textContent = '';
    if (!Number.isInteger(desired) || desired < 0 || desired > MAX_SIZE) {
      error.textContent = `Desired for all: whole number from 0 to ${MAX_SIZE}`;
      return;
    }
    const targets = latest.filter(a => a.min != null && a.desired !== desired);
    if (!targets.length) {
      error.textContent = `Every group is already at desired ${desired}.`;
      return;
    }
    const shrinking = targets.filter(a => a.instances.length > desired);
    const confirmTerminate = shrinking.length > 0;
    if (confirmTerminate && !window.confirm(`Desired ${desired} terminates instances in:\n`
      + shrinking.map(a => `${a.region} ${a.name}: ${a.instances.length} -> ${desired}`).join('\n')
      + '\n\nApply to all groups?')) return;
    bulkButton.disabled = true;
    const results = await Promise.all(targets.map(async a => {
      const sizes = { min: Math.min(a.min, desired), desired, max: Math.max(a.max, desired) };
      try {
        const response = await putSizes(a.region, a.name, sizes, confirmTerminate);
        return response.ok ? null : `${a.name}: ${await errorText(response)}`;
      } catch (failure) {
        return `${a.name}: ${failure.message}`;
      }
    }));
    for (const a of targets) editing.delete(`${a.region}/${a.name}`);
    lastKey = '';
    const failures = results.filter(Boolean);
    error.textContent = failures.length ? `${failures.length} of ${targets.length} failed. ${failures.join('; ')}` : '';
    bulkButton.disabled = false;
  });

  return { render };
}
