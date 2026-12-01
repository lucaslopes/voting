const colors = ['#527b64', '#cfab60', '#788bc0', '#b67a85', '#67a8a3', '#af93bd', '#a4ad63', '#d39364'];
const ns = 'http://www.w3.org/2000/svg';
function el(tag, text, cls) { const n = document.createElement(tag); if (text !== undefined) n.textContent = text; if (cls) n.className = cls; return n; }
function control(text, fn) { const n = el('button', text); n.type = 'button'; n.onclick = fn; return n; }
export function sectorPath(start, end) {
  const point = a => [150 + 126 * Math.cos(a), 150 + 126 * Math.sin(a)];
  const a = point(start), b = point(end), angle = end - start;
  if (angle >= Math.PI * 2 - .00001) return 'M150 24 A126 126 0 1 1 150 276 A126 126 0 1 1 150 24 Z';
  return `M150 150 L${a[0]} ${a[1]} A126 126 0 ${angle > Math.PI ? 1 : 0} 1 ${b[0]} ${b[1]} Z`;
}

// Serialize server calculations: later edits use the latest accepted distribution.
// Exposed separately so delayed-response races can be tested without a browser.
export function layoutQueue({request, accept}) {
  const pending = new Map();
  let initial = true, working = null, failure = null, active = null;
  return {
    pending,
    get active() { return active; },
    enqueue(target, value) { pending.set(target, value); failure = null; },
    flush() {
      if (working) return working;
      if (failure) return Promise.reject(failure);
      working = (async () => {
        while (initial || pending.size) {
          const [target, value] = initial ? [undefined, undefined] : pending.entries().next().value;
          initial = false;
          pending.delete(target);
          active = target === undefined ? null : {target, value};
          let next;
          try {
            next = await request(target, value);
          } finally {
            active = null;
          }
          accept(next);
        }
      })().catch(error => { failure = error; throw error; }).finally(() => { working = null; });
      return working;
    },
  };
}

function distributeUnits(units, weights) {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const quotas = weights.map(weight => units * (total ? weight / total : 1 / weights.length));
  const rounded = quotas.map(Math.floor);
  const remainder = units - rounded.reduce((sum, value) => sum + value, 0);
  const order = quotas
    .map((quota, index) => ({index, fraction: quota - rounded[index]}))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  for (let index = 0; index < remainder; index++) rounded[order[index].index] += 1;
  return rounded;
}

function parentFor(root, target) {
  if (root.children.some(child => child.id === target)) return root;
  for (const child of root.children) {
    const parent = parentFor(child, target);
    if (parent) return parent;
  }
  return null;
}

// Keep drag feedback local and deterministic while the authoritative request is in flight.
// The server uses the same 10,000-basis-point largest-remainder arithmetic.
export function previewLayout({tree, total, allocations, target, value}) {
  const next = {...allocations};
  if (target !== undefined && target !== null) {
    const parent = parentFor(tree, target);
    if (!parent) throw new Error('Choose a project below the root');
    const siblings = parent.children;
    const others = siblings.filter(child => child.id !== target);
    const targetUnits = others.length ? Math.round(Number(value) * 100) : 10000;
    next[target] = targetUnits / 100;
    const units = distributeUnits(10000 - targetUnits, others.map(child => next[child.id] ?? 0));
    others.forEach((child, index) => { next[child.id] = units[index] / 100; });
  }

  const absolute = {};
  function derive(node, share) {
    absolute[node.id] = {percent: share, amount: share * total / 100};
    node.children.forEach(child => derive(child, share * (next[child.id] ?? 0) / 100));
  }
  derive(tree, 100);
  return {allocations: next, absolute};
}

export function budgetExplorer({tree, total, currency, values = {}, api, onChange = () => {}, readOnly = false, resultPercentages, resultAmounts}) {
  const root = el('div', undefined, 'budget-explorer');
  let path = [tree], state, preview, timer, disposed = false, svg, center, rows = [], view = 'pie';
  const error = el('p', 'Loading allocation chart…', 'status'); root.append(error);
  const money = v => `${v.toLocaleString(undefined, {maximumFractionDigits: 2})} ${currency}`;
  const queue = layoutQueue({
    request: (target, value) => resultPercentages
      ? api('/api/budget/results', 'POST', {tree, total, percentages: resultPercentages, amounts: resultAmounts})
      : api('/api/budget/layout', 'POST', {tree, total, allocations: {...values}, target: target ?? null, value: value ?? null}),
    accept(next) {
      if (disposed) return;
      state = next;
      Object.keys(values).forEach(k => delete values[k]); Object.assign(values, next.allocations);
      rebuildPreview();
      onChange(values);
      if (svg) paint(); else draw();
      error.remove();
    },
  });
  function displayError(e) {
    if (disposed) return;
    rebuildPreview();
    if (svg) paint();
    error.textContent = e.message; error.className = 'error'; root.append(error);
  }
  root.flush = () => { clearTimeout(timer); return queue.flush(); };
  function apply() { root.flush().catch(displayError); }
  function descend(child) { path.push(child); draw(); }
  function rebuildPreview() {
    if (!state) return;
    preview = {allocations: {...state.allocations}, absolute: state.absolute};
    if (queue.active) {
      preview = previewLayout({tree, total, allocations: preview.allocations,
        target: queue.active.target, value: queue.active.value});
    }
    queue.pending.forEach((value, target) => {
      preview = previewLayout({tree, total, allocations: preview.allocations, target, value});
    });
  }
  function paint() {
    if (!state || !preview) return;
    const current = path.at(-1);
    const display = preview;
    svg.replaceChildren(); let start = -Math.PI / 2;
    current.children.forEach((child, index) => {
      const share = display.allocations[child.id], end = start + share / 100 * Math.PI * 2;
      if (share > 0) {
        const slice = document.createElementNS(ns, 'path'); slice.setAttribute('d', sectorPath(start, end));
        slice.setAttribute('fill', child.color || colors[index % colors.length]); slice.setAttribute('stroke', '#fbfcf8'); slice.setAttribute('stroke-width', '3');
        slice.setAttribute('tabindex', '0'); slice.setAttribute('role', 'button');
        slice.setAttribute('aria-label', `${child.name}: ${share.toFixed(2)}%. ${child.children.length ? 'Open subprojects' : 'View project'}`);
        const title = document.createElementNS(ns, 'title'); title.textContent = `${child.name} · ${share.toFixed(2)}%`; slice.append(title);
        slice.onclick = () => descend(child);
        slice.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); descend(child); } };
        svg.append(slice);
      }
      start = end;
    });
    if (!current.children.length || display.absolute[current.id].percent === 0) {
      const circle = document.createElementNS(ns, 'circle');
      circle.setAttribute('cx', '150'); circle.setAttribute('cy', '150'); circle.setAttribute('r', '126');
      circle.setAttribute('fill', display.absolute[current.id].percent ? (current.color || colors[0]) : '#e6ebe1'); svg.append(circle);
    }
    center.replaceChildren(el('strong', `${display.absolute[current.id].percent.toFixed(1)}%`), el('span', 'of total budget'), el('small', money(display.absolute[current.id].amount)));
    rows.forEach(({child, slider, output, amount}) => {
      // Retain range elements while dragging so pointer/keyboard focus is not lost.
      const share = display.allocations[child.id];
      slider.value = share; output.textContent = `${share.toFixed(2)}%`;
      amount.textContent = `${money(display.absolute[child.id].amount)} · ${display.absolute[child.id].percent.toFixed(1)}% of total`;
    });
  }
  function draw() {
    root.replaceChildren(); rows = []; svg = null; center = null; const current = path.at(-1);
    const crumbs = el('nav', undefined, 'budget-crumbs'); crumbs.setAttribute('aria-label', 'Budget navigation');
    path.forEach((item, index) => {
      const b = control(item.name, () => { path = path.slice(0, index + 1); draw(); });
      b.setAttribute('aria-current', index === path.length - 1 ? 'location' : 'false'); crumbs.append(b);
    });
    const views = el('div', undefined, 'budget-view-toggle');
    const pieButton = control('Pie chart', () => { view = 'pie'; draw(); });
    const treeButton = control('Tree view', () => { view = 'tree'; draw(); });
    pieButton.setAttribute('aria-pressed', String(view === 'pie')); treeButton.setAttribute('aria-pressed', String(view === 'tree'));
    views.append(pieButton, treeButton); root.append(crumbs, views);
    if (view === 'tree') {
      const list = el('ul', undefined, 'budget-tree-view');
      const append = (parent, item) => {
        const li = el('li');
        const row = el('div', undefined, 'budget-tree-item');
        const swatch = el('span', undefined, 'budget-tree-swatch'); swatch.style.backgroundColor = item.color || colors[0];
        const share = item.id === tree.id ? 100 : (preview?.absolute[item.id]?.percent ?? 0);
        row.append(swatch, el('strong', item.name), el('span', `${share.toFixed(1)}% · ${money(preview?.absolute[item.id]?.amount ?? 0)}`));
        if (item.children.length) row.append(control('Open', () => descend(item)));
        li.append(row);
        if (item.children.length) { const nested = el('ul'); item.children.forEach(child => append(nested, child)); li.append(nested); }
        parent.append(li);
      };
      append(list, current); root.append(list, el('p', readOnly ? 'Read-only tree · switch to the pie chart to inspect a different branch.' : 'Tree view · switch to the pie chart to adjust allocations.', 'status'));
      return;
    }
    const viz = el('div', undefined, 'budget-viz'), chart = el('div', undefined, 'pie-wrap');
    svg = document.createElementNS(ns, 'svg'); svg.setAttribute('viewBox', '0 0 300 300');
    svg.setAttribute('aria-label', `${current.name} allocation pie chart`); svg.setAttribute('role', 'group');
    center = el('div', undefined, 'pie-center'); chart.append(svg, center); viz.append(chart);
    const sliders = el('div', undefined, 'budget-sliders');
    current.children.forEach((child, index) => {
      const row = el('div', undefined, 'budget-slider-row'), heading = el('div', undefined, 'labels');
      const name = control(`${child.name}${child.children.length ? ' ↗' : ''}`, () => descend(child));
      name.className = 'project-link'; name.style.setProperty('--project-color', child.color || colors[index % colors.length]);
      const output = el('output'); heading.append(name, output); row.append(heading);
      const slider = el('input'); slider.type = 'range'; slider.min = '0'; slider.max = '100'; slider.step = '.01';
      slider.disabled = readOnly || current.children.length === 1; slider.style.accentColor = child.color || colors[index % colors.length];
      slider.setAttribute('aria-label', `${child.name} share of ${current.name}`);
      slider.oninput = () => {
        queue.enqueue(child.id, Number(slider.value));
        rebuildPreview();
        paint();
        clearTimeout(timer); timer = setTimeout(apply, 80);
      };
      slider.onchange = () => { queue.enqueue(child.id, Number(slider.value)); apply(); };
      const amount = el('small'); row.append(slider, amount); sliders.append(row);
      rows.push({child, slider, output, amount});
    });
    if (!current.children.length) sliders.append(el('h3', current.name), el('p', 'This is a leaf project. Use the breadcrumb to return and adjust its share.'));
    viz.append(sliders); root.append(viz, el('p', readOnly ? 'Read-only allocation · select a slice to explore.' : 'Select a slice to explore. Moving a slider redistributes its siblings proportionally; each group stays at 100%.', 'status'));
    paint();
  }
  root.dispose = () => { disposed = true; clearTimeout(timer); queue.pending.clear(); };
  apply(); return root;
}
