// Machine tiles: router state, service health probe, slots and latency; a tile flashes on routing.
import { esc, machineColor, ms } from './format.js';

const FLASH_MS = 400;
const TRANSPORT_LABELS = { 'vpc-peering': 'VPC peering', 'local-vpc': 'same VPC' };
const STATE_TONE = { healthy: 'ok', probing: 'warn', draining: 'warn' };

// One headline status: the router's state for the machine.
export function machineStatus(m) {
  if (m.retired) return { label: 'Retired', tone: 'warn' };
  return { label: m.state, tone: STATE_TONE[m.state] ?? 'bad' };
}

function ec2Line(m) {
  const tone = m.ec2_state === 'running' ? 'ok' : 'warn';
  return `<span class="${tone}">EC2: ${esc(m.ec2_state ?? '—')} · ASG: ${esc(m.lifecycle ?? '—')}</span>`;
}

function serviceLine(m) {
  const target = `${esc(m.service)} :${m.port}${esc(m.health_path)}`;
  if (m.health === 'healthy') return `<span class="ok">${target}: ready · heartbeat ${ms(m.heartbeat_ms)} ms</span>`;
  return `<span class="bad">${target}: ${esc(m.last_error ?? 'no probe answer yet')}</span>`;
}

export function createNodes(container) {
  const tiles = new Map();

  function tile(machine) {
    let el = tiles.get(machine.id);
    if (el) return el;
    el = document.createElement('article');
    el.className = 'node';
    el.style.setProperty('--node-color', machineColor(machine.id));
    container.append(el);
    tiles.set(machine.id, el);
    return el;
  }

  function render(machines) {
    const ids = new Set(machines.map(m => m.id));
    for (const [id, el] of tiles) {
      if (!ids.has(id)) {
        el.remove();
        tiles.delete(id);
      }
    }
    if (!machines.length) {
      container.innerHTML = '<p class="empty">No machines found.</p>';
      return;
    }
    container.querySelector('.empty')?.remove();
    for (const m of machines) {
      const el = tile(m);
      const ttfb = m.metrics?.upstream_ttfb_ms;
      const firstByte = m.metrics?.first_byte_ms;
      const over = m.ttfb_target_ms != null && ttfb?.p95 != null && ttfb.p95 > m.ttfb_target_ms;
      const steered = m.over_target ? '<span class="warn">Over target: new requests go to other machines first</span>' : '';
      const status = machineStatus(m);
      el.dataset.healthy = String(status.tone === 'ok');
      el.innerHTML = `
        <div class="node-head">
          <span class="node-name" title="${esc(m.id)}">${esc(m.instance_id ?? m.id.split('/').pop())}</span>
          <span class="node-health" data-healthy="${status.tone === 'ok'}">${esc(status.label)}</span>
        </div>
        <div class="node-meta">${esc(m.service)} · ${esc(m.instance_type)} · ${esc(m.region)} · ${esc(TRANSPORT_LABELS[m.transport] ?? 'not peered')}</div>
        <div class="node-status">${ec2Line(m)}${serviceLine(m)}${steered}</div>
        <div class="slots" role="img" aria-label="${m.active} of ${m.cap} slots in use">
          <div class="slots-cap" style="width:${m.limit ? (100 * m.cap) / m.limit : 0}%"></div>
          <div class="slots-used" style="width:${m.limit ? Math.min(100, (100 * m.active) / m.limit) : 0}%"></div>
        </div>
        <div class="node-stats">
          <span>In flight<strong>${m.active} / ${m.limit == null ? 0 : m.cap}</strong></span>
          <span title="Streams per machine for this service and instance type (services.json, this router's share)">Limit<strong>${m.limit ?? 'not set'}</strong></span>
          <span>Completed<strong>${m.completed}</strong></span>
          <span>Failures<strong>${m.failures}</strong></span>
          <span title="Router sends upstream -> first response byte back (network round trip + server)">Upstream TTFB p50<strong>${ms(ttfb?.p50)}</strong></span>
          <span class="${over ? 'over' : ''}" title="Router sends upstream -> first response byte back">Upstream TTFB p95<strong>${ms(ttfb?.p95)}</strong></span>
          <span title="firstByteTargetMs + network RTT; none = no adaptive cap">Target<strong>${ms(m.ttfb_target_ms)}</strong></span>
          <span title="Router receives request -> first response byte sent (queue + select + upstream TTFB)">First byte p50<strong>${ms(firstByte?.p50)}</strong></span>
          <span title="Router receives request -> first response byte sent (queue + select + upstream TTFB)">First byte p95<strong>${ms(firstByte?.p95)}</strong></span>
        </div>`;
    }
  }

  function flash(machineId) {
    const el = tiles.get(machineId);
    if (!el) return;
    el.classList.add('flash');
    clearTimeout(el.flashTimer);
    el.flashTimer = setTimeout(() => el.classList.remove('flash'), FLASH_MS);
  }

  return { render, flash };
}
