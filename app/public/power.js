(() => {
  'use strict';
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const SVGNS = 'http://www.w3.org/2000/svg';

  const PERIODS = [
    { key: 'day', label: 'Day', days: 1 },
    { key: 'month', label: 'Month', days: 30.44 },
    { key: 'quarter', label: 'Quarter', days: 91.31 },
    { key: 'year', label: 'Year', days: 365.25 },
  ];
  const STALE_MIN = 15;

  // ---------- settings (kept in this browser only) ----------
  const DEFAULTS = { basis: '7d', customW: '', hours: 24, rate: 8, currency: '₹' };
  let settings = { ...DEFAULTS };
  try { settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('pibench.power') || '{}') }; } catch (_) {}
  const save = () => { try { localStorage.setItem('pibench.power', JSON.stringify(settings)); } catch (_) {} };

  let data = null;

  // ---------- formatting ----------
  const fW = (v) => (v == null ? '—' : v < 10 ? v.toFixed(2) : v.toFixed(1));
  const fKwh = (v) => (v == null ? '—' : v < 1 ? v.toFixed(3) : v < 100 ? v.toFixed(2) : v.toFixed(0));
  const fMoney = (v) => (v == null || !Number.isFinite(v) ? '—' : settings.currency + v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  const fHours = (mins) => (mins < 120 ? `${Math.round(mins)} min` : mins < 2880 ? `${(mins / 60).toFixed(1)} h` : `${(mins / 1440).toFixed(1)} days`);
  function ago(ts) {
    const m = (Date.now() - new Date(ts).getTime()) / 60000;
    if (m < 1.5) return 'just now';
    if (m < 90) return `${Math.round(m)} min ago`;
    if (m < 2880) return `${Math.round(m / 60)} h ago`;
    return `${Math.round(m / 1440)} days ago`;
  }

  // ---------- load ----------
  async function load() {
    try {
      const res = await fetch('api/power/summary', { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      data = await res.json();
      render();
      $('#updated').textContent = 'Updated ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' · refreshes every minute';
    } catch (e) {
      if (!data) $('#main').innerHTML = `<div class="empty">Could not load power data (${esc(e.message)}).</div>`;
    }
  }

  // ---------- basis for the forecast ----------
  function basisOptions() {
    const s = data.stats;
    return [
      { key: '7d', label: '7-day average', w: s.w_7d, n: s.n_7d },
      { key: '24h', label: '24-hour average', w: s.w_24h, n: s.n_24h },
      { key: '30d', label: '30-day average', w: s.w_30d, n: s.n_30d },
      { key: 'all', label: 'All data', w: s.w_all, n: s.n_all },
      { key: 'custom', label: 'Custom watts', w: Number(settings.customW) || null, n: null },
    ];
  }
  function currentBasis() {
    const opts = basisOptions();
    return opts.find((o) => o.key === settings.basis && (o.w != null || o.key === 'custom')) || opts.find((o) => o.w != null) || opts[4];
  }

  // ---------- render ----------
  function render() {
    const main = $('#main');
    if (!data.stats.n_all) { main.innerHTML = emptyHtml(); return; }
    if ($('#cost-out')) { refresh(); return; }   // keep inputs (and focus) on auto-refresh
    main.innerHTML = accuracyHtml() + tilesHtml() + costHtml() +
      `<section class="group"><div class="group-head"><h3>Power, last 48 hours</h3><p>Hourly average; the band shows the lowest and highest minute.</p></div>
        <div class="card chart-card"><div id="chart-48h" class="chart"></div></div></section>
       <section class="group"><div class="group-head"><h3>Energy per day, last 30 days</h3><p>kWh measured each day (${esc(data.tz)}). Faded bars are partial days.</p></div>
        <div class="card chart-card"><div id="chart-daily" class="chart"></div></div></section>` +
      fitHtml();
    bindCost();
    drawCharts();
  }

  function refresh() {
    $('#acc').outerHTML = accuracyHtml();
    $('#tiles').outerHTML = tilesHtml();
    const sel = $('#c-basis'), b = currentBasis();
    sel.innerHTML = basisOptionsHtml(b);
    $('#cost-out').innerHTML = costOut();
    const fit = $('#fit'); if (fit) fit.outerHTML = fitHtml(); else if (data.plug_fit) $('#main').insertAdjacentHTML('beforeend', fitHtml());
    drawCharts();
  }

  function emptyHtml() {
    return `<div class="empty"><p>No power readings yet. On the Pi:</p>
<pre>cd ~/pibench/runner
./pibench-power.sh read                 # one reading, checks the source works
sudo ./pibench-power.sh calibrate       # once, with a USB-C power meter (for ±10%)
sudo ./pibench-power.sh install         # starts the background sampler</pre>
<p>The first minutes show up here about 5 minutes after the sampler starts.</p></div>`;
  }

  function accuracyHtml() {
    const m = data.meta || {};
    const cal = m.calibration || {};
    let cls = 'warn', badge = 'Estimate', title, body;
    if (m.source && m.source !== 'pmic') {
      const name = { shelly: 'Shelly smart plug', shelly1: 'Shelly smart plug', tasmota: 'Tasmota smart plug' }[m.source] || m.source;
      cls = 'good'; badge = 'Measured at the wall';
      title = `${name}`;
      body = 'Includes the power supply’s own losses, so it matches what your electricity meter counts. Accuracy depends on the plug at low loads; check it once against a USB-C meter.';
    } else if (cal.method === 'usb-meter' || cal.method === 'plug-fit') {
      const err = cal.verify_error_pct;
      const verified = err != null && Math.abs(err) <= 10;
      cls = verified ? 'good' : 'warn';
      badge = verified ? `Calibrated · verified ${err > 0 ? '+' : ''}${err}%` : 'Calibrated · not verified';
      title = `PMIC, calibrated ${cal.method === 'usb-meter' ? 'with a USB-C meter' : 'against the smart plug'}${cal.date ? ' on ' + esc(cal.date) : ''}`;
      body = verified
        ? `Last check against the meter was within ±10% (${err > 0 ? '+' : ''}${err}%). Re-calibrate if you add or remove USB devices or HATs.`
        : 'Run <code>sudo ./pibench-power.sh verify</code> at a different load to confirm it is within ±10%.';
    } else {
      title = 'PMIC, uncalibrated';
      body = 'The Pi 5 power chip cannot see the SSD/HAT, USB devices or the power supply’s losses, so this reads low. Calibrate once with a USB-C meter: <code>sudo ./pibench-power.sh calibrate</code>.';
    }
    const formula = (!m.source || m.source === 'pmic') && cal.a != null
      ? `<div class="formula">real W = ${Number(cal.a).toFixed(3)} × PMIC W + ${Number(cal.b).toFixed(3)}</div>` : '';
    return `<section id="acc" class="accuracy ${cls}"><span class="pill ${cls}">${cls === 'good' ? '✓' : '!'} ${esc(badge)}</span>
      <div><div class="t">${title}</div><div class="b">${body}</div>${formula}</div></section>`;
  }

  function tilesHtml() {
    const s = data.stats, L = data.latest;
    const stale = L && (Date.now() - new Date(L.ts).getTime()) / 60000 > STALE_MIN;
    const today = data.daily.length ? data.daily[data.daily.length - 1] : null;
    const tile = (label, value, unit, foot, extra = '') =>
      `<div class="hcard ${extra}"><div class="t">${label}</div><div class="big">${value}<small>${unit}</small></div><div class="ft">${foot}</div></div>`;
    return `<section id="tiles" class="headlines tiles">
      ${tile('Now', fW(L && L.watts), 'W', stale ? `⚠ no data since ${esc(ago(L.ts))}` : `minute average · ${esc(ago(L.ts))}`, stale ? 'stale' : '')}
      ${tile('24-hour average', fW(s.w_24h), 'W', `${fHours(s.n_24h)} of data`)}
      ${tile('7-day average', fW(s.w_7d), 'W', `${fHours(s.n_7d)} of data`)}
      ${tile('Today', fKwh(today && today.kwh), 'kWh', today ? `${Math.round(today.n / 14.4)}% of the day measured` : '—')}
      ${tile('Measured so far', fKwh(s.kwh_all), 'kWh', `since ${new Date(s.first_ts).toLocaleDateString([], { day: 'numeric', month: 'short' })}`)}
    </section>`;
  }

  function basisOptionsHtml(b) {
    return basisOptions().map((o) =>
      `<option value="${o.key}" ${o.key === b.key ? 'selected' : ''} ${o.w == null && o.key !== 'custom' ? 'disabled' : ''}>${o.label}${o.key !== 'custom' && o.w != null ? ` · ${fW(o.w)} W` : ''}</option>`).join('');
  }

  function costHtml() {
    const b = currentBasis();
    const opts = basisOptionsHtml(b);
    return `<section class="group"><div class="group-head"><h3>Running cost</h3><p>Forecast from your measured average. Change any input to try other numbers; settings stay in this browser.</p></div>
      <div class="card cost">
        <div class="controls">
          <label>Power basis<select id="c-basis">${opts}</select></label>
          <label class="${b.key === 'custom' ? '' : 'hide'}" id="l-custom">Custom power (W)<input id="c-custom" type="number" min="0" step="0.1" value="${esc(settings.customW)}" placeholder="e.g. 6.5"></label>
          <label>Hours on per day<input id="c-hours" type="number" min="0" max="24" step="0.5" value="${esc(settings.hours)}"></label>
          <label>Unit cost (per kWh)<input id="c-rate" type="number" min="0" step="0.01" value="${esc(settings.rate)}"></label>
          <label>Currency<input id="c-cur" type="text" maxlength="4" value="${esc(settings.currency)}" class="short"></label>
        </div>
        <div id="cost-out"></div>
        <p class="note">Indian tariffs are slab-based. The Pi’s units are added on top of the rest of your home’s use, so enter the rate of the slab your bill usually ends in, not the average.</p>
      </div></section>`;
  }

  function costOut() {
    const b = currentBasis();
    const w = b.key === 'custom' ? Number(settings.customW) : b.w;
    const hours = Math.min(24, Math.max(0, Number(settings.hours) || 0));
    const rate = Math.max(0, Number(settings.rate) || 0);
    if (!Number.isFinite(w) || w <= 0) return '<p class="note">Enter a power value to calculate.</p>';
    const rows = PERIODS.map((p) => {
      const kwh = (w * hours * p.days) / 1000;
      return `<tr><th>${p.label}</th><td>${fKwh(kwh)} kWh</td><td class="money">${fMoney(kwh * rate)}</td></tr>`;
    }).join('');
    let basisNote = `${fW(w)} W × ${hours} h/day × ${settings.currency}${rate}/kWh`;
    if (b.n != null) {
      basisNote += ` · based on ${fHours(b.n)} of readings`;
      if (b.n < 1440) basisNote += ' <span class="pill warn">early estimate: less than a day of data</span>';
    }
    return `<table class="cost-table"><thead><tr><th>Period</th><th>Energy</th><th>Cost</th></tr></thead><tbody>${rows}</tbody></table>
      <p class="basis">${basisNote}</p>`;
  }

  function bindCost() {
    const upd = () => { $('#cost-out').innerHTML = costOut(); save(); };
    $('#c-basis').addEventListener('change', (e) => { settings.basis = e.target.value; $('#l-custom').classList.toggle('hide', settings.basis !== 'custom'); upd(); });
    $('#c-custom').addEventListener('input', (e) => { settings.customW = e.target.value; upd(); });
    $('#c-hours').addEventListener('input', (e) => { settings.hours = e.target.value; upd(); });
    $('#c-rate').addEventListener('input', (e) => { settings.rate = e.target.value; upd(); });
    $('#c-cur').addEventListener('input', (e) => { settings.currency = e.target.value || '₹'; upd(); });
    upd();
  }

  function fitHtml() {
    const f = data.plug_fit;
    if (!f) return '';
    const ok = f.r2 >= 0.9 && f.pmic_hi - f.pmic_lo >= 1;
    return `<section id="fit" class="group"><div class="group-head"><h3>PMIC vs smart plug</h3><p>Fit over the last 7 days (${f.n.toLocaleString()} minutes). Lets you drop the plug and keep the accuracy.</p></div>
      <div class="card"><div class="formula big">wall W = ${f.a.toFixed(4)} × PMIC W + ${f.b.toFixed(4)} &nbsp; <span class="pill ${ok ? 'good' : 'warn'}">R² ${f.r2.toFixed(3)}</span></div>
      <p class="note">${ok ? 'Good fit.' : 'Weak fit: the load hasn’t varied enough yet (PMIC ' + fW(f.pmic_lo) + '–' + fW(f.pmic_hi) + ' W). Run a benchmark while the plug is connected, then check again.'}
      To use it, put these lines in <code>runner/pibench-power.cal</code>, set <code>POWER_SOURCE=pmic</code> and restart the sampler:</p>
      <pre>CAL_A=${f.a.toFixed(4)}\nCAL_B=${f.b.toFixed(4)}\nCAL_METHOD=plug-fit\nCAL_DATE=${new Date().toISOString().slice(0, 10)}</pre></div></section>`;
  }

  // ---------- charts (hand-built SVG, one series each) ----------
  const tip = $('#tip');
  function showTip(html, x, y) {
    tip.innerHTML = html; tip.hidden = false;
    const r = tip.getBoundingClientRect();
    tip.style.left = Math.min(window.innerWidth - r.width - 8, Math.max(8, x + 14)) + 'px';
    tip.style.top = Math.max(8, y - r.height - 12) + 'px';
  }
  const hideTip = () => { tip.hidden = true; };
  const el = (name, attrs = {}, parent) => {
    const n = document.createElementNS(SVGNS, name);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (parent) parent.appendChild(n);
    return n;
  };
  function niceMax(v) {
    if (!(v > 0)) return 1;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
    return 10 * p;
  }
  function frame(host, H) {
    host.innerHTML = '';
    const W = Math.max(320, host.clientWidth);
    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img' }, host);
    return { svg, W, H, L: 52, R: 16, T: 30, B: 30 };
  }
  function yAxis(f, max, unit, steps = 4) {
    const g = el('g', { class: 'axis' }, f.svg);
    for (let i = 0; i <= steps; i++) {
      const v = (max / steps) * i, y = f.H - f.B - (v / max) * (f.H - f.T - f.B);
      el('line', { x1: f.L, x2: f.W - f.R, y1: y, y2: y, class: i === 0 ? 'base' : 'grid' }, g);
      const t = el('text', { x: f.L - 8, y: y + 4, 'text-anchor': 'end' }, g);
      t.textContent = max < 1 ? v.toFixed(2) : max < 10 ? v.toFixed(1) : v.toFixed(0);
    }
    const u = el('text', { x: f.L - 8, y: f.T - 10, 'text-anchor': 'end', class: 'unit' }, g);
    u.textContent = unit;
  }

  function drawLine() {
    const host = $('#chart-48h'); if (!host) return;
    const f = frame(host, 240);
    const end = new Date(); end.setMinutes(0, 0, 0);
    const byT = new Map(data.hourly.map((h) => [new Date(h.t).getTime(), h]));
    const hours = Array.from({ length: 48 }, (_, i) => end.getTime() - (47 - i) * 3600e3);
    const pts = hours.map((t) => byT.get(t) || null);
    const max = niceMax(Math.max(...pts.filter(Boolean).map((p) => p.hi), 1) * 1.1);
    yAxis(f, max, 'W');
    const X = (i) => f.L + (i / 47) * (f.W - f.L - f.R);
    const Y = (v) => f.H - f.B - (v / max) * (f.H - f.T - f.B);
    // x labels every 6 h
    const gx = el('g', { class: 'axis' }, f.svg);
    hours.forEach((t, i) => {
      const d = new Date(t);
      if (d.getHours() % 6 !== 0) return;
      const tx = el('text', { x: X(i), y: f.H - 10, 'text-anchor': 'middle' }, gx);
      tx.textContent = d.getHours() === 0 ? d.toLocaleDateString([], { day: 'numeric', month: 'short' }) : String(d.getHours()).padStart(2, '0') + ':00';
    });
    // band + line, broken at gaps
    let band = '', line = '', seg = [];
    const flush = () => {
      if (!seg.length) return;
      band += 'M' + seg.map((i) => `${X(i)},${Y(pts[i].hi)}`).join('L') + 'L' + seg.slice().reverse().map((i) => `${X(i)},${Y(pts[i].lo)}`).join('L') + 'Z';
      line += 'M' + seg.map((i) => `${X(i)},${Y(pts[i].w)}`).join('L');
      seg = [];
    };
    pts.forEach((p, i) => (p ? seg.push(i) : flush())); flush();
    el('path', { d: band, class: 'band' }, f.svg);
    el('path', { d: line, class: 'line' }, f.svg);
    pts.forEach((p, i) => { if (p && (!pts[i - 1] && !pts[i + 1])) el('circle', { cx: X(i), cy: Y(p.w), r: 4, class: 'dot' }, f.svg); });
    // hover layer
    const cross = el('line', { y1: f.T, y2: f.H - f.B, class: 'cross', visibility: 'hidden' }, f.svg);
    const dot = el('circle', { r: 5, class: 'dot hover', visibility: 'hidden' }, f.svg);
    const hit = el('rect', { x: f.L, y: f.T, width: f.W - f.L - f.R, height: f.H - f.T - f.B, fill: 'transparent' }, f.svg);
    hit.addEventListener('mousemove', (e) => {
      const r = f.svg.getBoundingClientRect();
      const x = ((e.clientX - r.left) / r.width) * f.W;
      const i = Math.max(0, Math.min(47, Math.round(((x - f.L) / (f.W - f.L - f.R)) * 47)));
      const p = pts[i], d = new Date(hours[i]);
      cross.setAttribute('x1', X(i)); cross.setAttribute('x2', X(i)); cross.setAttribute('visibility', 'visible');
      if (p) { dot.setAttribute('cx', X(i)); dot.setAttribute('cy', Y(p.w)); dot.setAttribute('visibility', 'visible'); } else dot.setAttribute('visibility', 'hidden');
      const when = d.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
      showTip(p ? `<b>${when}</b><br>${fW(p.w)} W average<br><span>${fW(p.lo)}–${fW(p.hi)} W · ${p.n} min</span>` : `<b>${when}</b><br><span>no readings</span>`, e.clientX, e.clientY);
    });
    hit.addEventListener('mouseleave', () => { cross.setAttribute('visibility', 'hidden'); dot.setAttribute('visibility', 'hidden'); hideTip(); });
  }

  function drawBars() {
    const host = $('#chart-daily'); if (!host) return;
    const f = frame(host, 220);
    const byD = new Map(data.daily.map((d) => [d.d, d]));
    // 30 calendar days ending with the last day in the data (server time zone)
    const lastD = data.daily.length ? data.daily[data.daily.length - 1].d : new Date().toISOString().slice(0, 10);
    const days = Array.from({ length: 30 }, (_, i) => {
      const t = new Date(lastD + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() - (29 - i)); return t.toISOString().slice(0, 10);
    });
    const max = niceMax(Math.max(...data.daily.map((d) => d.kwh), 0.001) * 1.1);
    yAxis(f, max, 'kWh');
    const slot = (f.W - f.L - f.R) / 30, bw = Math.max(4, slot - 4);
    const Y = (v) => f.H - f.B - (v / max) * (f.H - f.T - f.B);
    const gx = el('g', { class: 'axis' }, f.svg);
    days.forEach((d, i) => {
      const x = f.L + i * slot + (slot - bw) / 2;
      const r = byD.get(d);
      if (i % 5 === 4 || i === 29) {
        const t = el('text', { x: x + bw / 2, y: f.H - 10, 'text-anchor': 'middle' }, gx);
        t.textContent = new Date(d + 'T12:00:00Z').toLocaleDateString([], { day: 'numeric', month: 'short', timeZone: 'UTC' });
      }
      const hitR = el('rect', { x: f.L + i * slot, y: f.T, width: slot, height: f.H - f.T - f.B, fill: 'transparent' }, f.svg);
      if (r) {
        const h = Math.max(2, f.H - f.B - Y(r.kwh));
        const partial = r.n < 1368; // < 95% of 1440 minutes
        const rad = Math.min(4, bw / 2, h);
        const y0 = f.H - f.B - h, x1 = x + bw;
        el('path', { d: `M${x},${f.H - f.B}V${y0 + rad}Q${x},${y0} ${x + rad},${y0}H${x1 - rad}Q${x1},${y0} ${x1},${y0 + rad}V${f.H - f.B}Z`, class: 'bar' + (partial ? ' partial' : '') }, f.svg);
      }
      hitR.addEventListener('mousemove', (e) => {
        const label = new Date(d + 'T12:00:00Z').toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
        showTip(r ? `<b>${label}</b><br>${fKwh(r.kwh)} kWh · ${fMoney(r.kwh * (Number(settings.rate) || 0))}<br><span>avg ${fW(r.w)} W · ${Math.round(r.n / 14.4)}% of day measured</span>` : `<b>${label}</b><br><span>no readings</span>`, e.clientX, e.clientY);
      });
      hitR.addEventListener('mouseleave', hideTip);
    });
  }

  function drawCharts() { drawLine(); drawBars(); }
  let rt = 0;
  window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => data && data.stats.n_all && drawCharts(), 150); });

  load();
  setInterval(load, 60000);
})();
