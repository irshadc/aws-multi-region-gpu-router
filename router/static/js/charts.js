// Rolling per-machine time series drawn with uPlot (vendored, ~50 KB).
import { machineColor } from './format.js';

const WINDOW_POINTS = 120; // one point per snapshot, about 2 minutes
const HEIGHT = 220;
const RATE_WINDOW_POINTS = 5; // completions per second averaged over about 5 s

function makeChart(el, label) {
  let plot = null;
  let ids = [];
  const width = () => Math.max(280, el.clientWidth);

  function build(machineIds, data) {
    plot?.destroy();
    ids = machineIds;
    plot = new window.uPlot({
      width: width(),
      height: HEIGHT,
      scales: { x: { time: true } },
      axes: [{}, { label }],
      series: [{}, ...ids.map(id => ({ label: id, stroke: machineColor(id), width: 2, spanGaps: true }))],
    }, data, el);
  }

  function update(machineIds, data) {
    if (!plot || machineIds.join() !== ids.join()) build(machineIds, data);
    else plot.setData(data);
  }

  new ResizeObserver(() => plot?.setSize({ width: width(), height: HEIGHT })).observe(el);
  return { update };
}

export function createCharts({ active, rate, ttfb }) {
  const charts = {
    active: makeChart(active, 'streams'),
    rate: makeChart(rate, 'req/s'),
    ttfb: makeChart(ttfb, 'ms'),
  };
  const times = [];
  const series = { active: new Map(), rate: new Map(), ttfb: new Map() };
  const completedHistory = new Map(); // id -> [{t, completed}] over the rate window

  function push(map, id, value) {
    if (!map.has(id)) map.set(id, new Array(times.length - 1).fill(null));
    const values = map.get(id);
    values.push(value);
    if (values.length > WINDOW_POINTS) values.shift();
  }

  function add(snapshot) {
    const machines = snapshot.machines ?? [];
    const t = Date.now() / 1000;
    times.push(t);
    if (times.length > WINDOW_POINTS) times.shift();
    for (const m of machines) {
      push(series.active, m.id, m.active);
      const history = completedHistory.get(m.id) ?? [];
      history.push({ t, completed: m.completed });
      if (history.length > RATE_WINDOW_POINTS) history.shift();
      completedHistory.set(m.id, history);
      const oldest = history[0];
      push(series.rate, m.id, history.length < 2 ? null : (m.completed - oldest.completed) / (t - oldest.t));
      push(series.ttfb, m.id, m.metrics?.upstream_ttfb_ms?.p95 ?? null);
    }
    const ids = machines.map(m => m.id);
    for (const [name, chart] of Object.entries(charts)) {
      chart.update(ids, [times.slice(), ...ids.map(id => series[name].get(id).slice(-times.length))]);
    }
  }

  return { add };
}
