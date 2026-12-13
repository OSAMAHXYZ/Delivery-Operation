/* Data collector · board insights
   - Stock In / Out from the Live Sheet (location 7022 = in; delivery note or invoice date = out)
   - الناقل delivery time (delivery note creation vs. invoice date in Sales Raw)
   - Company × City deliveries (from delivery-note prints)
   Pure functions + renderers. admin.js passes in live rows + prints; the preview passes dummy data. */
(function () {
  const STOCK_LOC = '7022';
  const DAY = 86400000;

  const isWide = (host) => !!(host && host.closest && host.closest('.ix-wide-host'));
  const escHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /** Sales Raw dates arrive as ISO, dd/mm/yyyy, dd-mm-yyyy or Excel serials. Returns ms or null. */
  function parseDate(v) {
    if (v == null || v === '') return null;
    if (v instanceof Date) return isNaN(v) ? null : v.getTime();
    if (typeof v === 'number' || /^\d{5}(\.\d+)?$/.test(String(v).trim())) {
      const n = Number(v);
      if (n > 20000 && n < 80000) return Math.round((n - 25569) * DAY); // Excel serial
    }
    const s = String(v).trim();
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (m && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) {
      return new Date(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)).getTime();
    }
    m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
    if (m) return new Date(+m[3], +m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0)).getTime();
    const t = Date.parse(s);
    return isNaN(t) ? null : t;
  }

  const ymOf = (ms) => {
    if (ms == null) return '';
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  };
  const fmtDay = (ms) => (ms == null ? '—' : new Date(ms).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }));
  const fmtWhen = (ms) => (ms == null ? '—' : new Date(ms).toLocaleString('en-GB', { timeZone: 'Asia/Riyadh', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }));
  const fmtDays = (d) => (d == null || !isFinite(d) ? '—' : d < 1 ? `${Math.round(d * 24)}h` : `${d.toFixed(1)}d`);
  const vinOf = (v) => String((v && (v.vin || v.chassis)) || v || '').trim().toUpperCase();
  const isNote = (p) => p && p.kind !== 'warehouse';
  const quantile = (sorted, q) => {
    if (!sorted.length) return null;
    const i = (sorted.length - 1) * q;
    const lo = Math.floor(i);
    const hi = Math.ceil(i);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
  };

  /** First delivery note per VIN: { at, company, city, invoiceNumber, printedBy }. */
  function firstNoteByVin(prints) {
    const map = new Map();
    (prints || []).filter(isNote).forEach((p) => {
      const at = parseDate(p.at);
      (p.vins || []).forEach((v) => {
        const vin = vinOf(v);
        if (!vin) return;
        const cur = map.get(vin);
        if (!cur || (at != null && (cur.at == null || at < cur.at))) {
          map.set(vin, { at, company: String(p.company || '').trim(), city: String(p.city || '').trim(), invoiceNumber: p.invoiceNumber || '', printedBy: p.printedBy || '', product: v.product || '' });
        }
      });
    });
    return map;
  }

  // ——— Stock In / Out ———
  function hasStockLoc(r) {
    const raw = (r && r.raw) || {};
    return [raw.vehicleLocation, raw.gtLocation].some((x) => String(x == null ? '' : x).includes(STOCK_LOC));
  }

  function computeStock(rows, prints, { now = Date.now(), month = '' } = {}) {
    const notes = firstNoteByVin(prints);
    const list = [];
    (rows || []).forEach((r) => {
      if (!hasStockLoc(r)) return;
      const vin = vinOf(r.vin);
      const note = notes.get(vin);
      const invAt = parseDate(r.raw && r.raw.invoiceDate);
      const outBy = note ? 'note' : invAt != null ? 'invoice' : '';
      const outAt = note ? note.at : invAt;
      const inAt = parseDate(r.raw && (r.raw.stockInDate || r.raw.proformaDate));
      list.push({
        vin,
        product: (r.raw && r.raw.product) || '',
        customer: (r.raw && r.raw.userName) || '',
        salesType: (r.raw && r.raw.salesType) || '',
        location: [...new Set([r.raw && r.raw.vehicleLocation, r.raw && r.raw.gtLocation].map((x) => String(x == null ? '' : x).trim()).filter((x) => x.includes(STOCK_LOC)))].join(' / '),
        employee: (r.ops && r.ops.assignedEmployeeName) || '',
        inAt,
        outBy,
        outAt,
        ageDays: inAt != null ? Math.max(0, (now - inAt) / DAY) : null,
      });
    });
    const monthList = month
      ? list.filter((x) => ymOf(x.inAt) === month || ymOf(x.outAt) === month)
      : list;
    const onHand = monthList.filter((x) => !x.outBy);
    const out = monthList.filter((x) => x.outBy);
    const byProduct = {};
    onHand.forEach((x) => { const k = x.product || '—'; byProduct[k] = (byProduct[k] || 0) + 1; });
    const buckets = [
      { key: '0-3', label: '0–3 days', max: 3, n: 0 },
      { key: '4-7', label: '4–7 days', max: 7, n: 0 },
      { key: '8-14', label: '8–14 days', max: 14, n: 0 },
      { key: '15+', label: '15+ days', max: Infinity, n: 0 },
    ];
    onHand.forEach((x) => {
      if (x.ageDays == null) return;
      const b = buckets.find((k) => x.ageDays <= k.max);
      if (b) b.n += 1;
    });
    const days = [];
    if (month && /^\d{4}-\d{2}$/.test(month)) {
      const [y, m] = month.split('-').map(Number);
      const last = new Date(y, m, 0).getDate();
      for (let d = 1; d <= last; d += 1) {
        const start = new Date(y, m - 1, d).getTime();
        days.push({ start, label: d, in: 0, out: 0 });
      }
    } else {
      const today = new Date(now); today.setHours(0, 0, 0, 0);
      for (let i = 13; i >= 0; i -= 1) {
        const start = today.getTime() - i * DAY;
        days.push({ start, label: new Date(start).getDate(), in: 0, out: 0 });
      }
    }
    const slot = (ms) => (ms == null ? null : days.find((d) => ms >= d.start && ms < d.start + DAY));
    monthList.forEach((x) => {
      const a = slot(x.inAt); if (a) a.in += 1;
      const b = slot(x.outAt); if (b) b.out += 1;
    });
    const ins = month ? monthList.filter((x) => ymOf(x.inAt) === month) : monthList;
    return {
      list: monthList,
      stockIn: ins.length,
      stockOut: out.length,
      onHand: onHand.length,
      outByNote: out.filter((x) => x.outBy === 'note').length,
      outByInvoice: out.filter((x) => x.outBy === 'invoice').length,
      byProduct: Object.entries(byProduct).map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count),
      aging: buckets,
      days,
      daysLabel: month ? month : 'Last 14 days',
    };
  }

  function rowInvoice(r) {
    return parseDate(r && r.raw && r.raw.invoiceDate);
  }

  function inChartMonth(r, month) {
    if (!month) return true;
    if (String((r && r.ops && r.ops.sheetMonth) || '').slice(0, 7) === month) return true;
    return [rowInvoice(r), parseDate(r && r.raw && (r.raw.proformaDate || r.raw.date)), parseDate(r && r.ops && r.ops.assignedAt), parseDate(r && r.ops && r.ops.coordinatorPrintedAt)].some((ms) => ymOf(ms) === month);
  }

  // ——— Carrier delivery time ———
  function computeCarrierTimes(rows, prints, { month = '' } = {}) {
    const list = rows || [];
    const rowByVin = new Map();
    list.forEach((r) => {
      const vin = vinOf(r && r.vin);
      if (!vin) return;
      const prev = rowByVin.get(vin);
      if (!prev) { rowByVin.set(vin, r); return; }
      const inv = (r.raw && r.raw.invoiceDate) || '';
      const had = prev.raw && prev.raw.invoiceDate;
      if (inv && !had) {
        rowByVin.set(vin, { ...prev, raw: { ...(prev.raw || {}), ...(r.raw || {}) }, ops: { ...(prev.ops || {}), ...(r.ops || {}) } });
      }
    });
    let uploaded = 0;
    let uploadedWithInvoice = 0;
    rowByVin.forEach((r) => {
      if (!inChartMonth(r, month)) return;
      uploaded += 1;
      if (rowInvoice(r) != null) uploadedWithInvoice += 1;
    });
    const notes = firstNoteByVin(prints);
    (rows || []).forEach((r) => {
      const vin = vinOf(r.vin);
      if (!vin || notes.has(vin)) return;
      const at = parseDate(r.ops && r.ops.coordinatorPrintedAt);
      if (at == null) return;
      const ops = r.ops || {};
      notes.set(vin, {
        at,
        company: String(ops.coordinatorPrintCompany || ops.carrier || '').trim() || '—',
        city: String(ops.coordinatorPrintCity || ops.transferCity || '').trim(),
        invoiceNumber: ops.coordinatorPrintInvoice || '',
        printedBy: ops.coordinatorPrintedBy || '',
        product: (r.raw && r.raw.product) || '',
      });
    });
    const groups = new Map();
    let missingInvoice = 0;
    let noteCount = 0;
    notes.forEach((note, vin) => {
      if (note.at == null) return;
      const r = rowByVin.get(vin);
      const invAt = parseDate(r && r.raw && r.raw.invoiceDate);
      if (month && ymOf(note.at) !== month && ymOf(invAt) !== month) return;
      noteCount += 1;
      const company = note.company || (r && r.ops && r.ops.carrier) || '—';
      if (!groups.has(company)) groups.set(company, { company, items: [] });
      if (invAt == null) {
        missingInvoice += 1;
        groups.get(company).items.push({ vin, noteAt: note.at, invAt: null, days: null, city: note.city, invoiceNumber: note.invoiceNumber, product: (r && r.raw && r.raw.product) || note.product });
        return;
      }
      // Invoice date is a calendar day; compare the note against the start of that day.
      const days = Math.abs(note.at - invAt) / DAY;
      groups.get(company).items.push({ vin, noteAt: note.at, invAt, days, noteFirst: note.at < invAt, city: note.city, invoiceNumber: note.invoiceNumber, product: (r && r.raw && r.raw.product) || note.product });
    });
    const all = [];
    const companies = [...groups.values()].map((g) => {
      const d = g.items.filter((x) => x.days != null).map((x) => x.days).sort((a, b) => a - b);
      all.push(...d);
      const within = (lim) => (d.length ? d.filter((x) => x <= lim).length / d.length : null);
      return {
        company: g.company,
        items: g.items.sort((a, b) => (b.days || 0) - (a.days || 0)),
        n: d.length,
        missing: g.items.length - d.length,
        avg: d.length ? d.reduce((s, x) => s + x, 0) / d.length : null,
        median: quantile(d, 0.5),
        p90: quantile(d, 0.9),
        min: d.length ? d[0] : null,
        max: d.length ? d[d.length - 1] : null,
        within1: within(1),
        within3: within(3),
        dist: [
          d.filter((x) => x <= 1).length,
          d.filter((x) => x > 1 && x <= 3).length,
          d.filter((x) => x > 3 && x <= 7).length,
          d.filter((x) => x > 7).length,
        ],
      };
    }).filter((c) => c.n || c.missing).sort((a, b) => (a.avg == null) - (b.avg == null) || (a.avg || 0) - (b.avg || 0));
    all.sort((a, b) => a - b);
    return {
      companies,
      measured: all.length,
      missingInvoice,
      noteCount,
      uploaded,
      uploadedWithInvoice,
      avg: all.length ? all.reduce((s, x) => s + x, 0) / all.length : null,
      median: quantile(all, 0.5),
      within1: all.length ? all.filter((x) => x <= 1).length / all.length : null,
    };
  }

  /** Print clock is UTC. The sheet month is Riyadh (UTC+3). A date with no clock stays that calendar month. */
  function printMonth(at) {
    const s = String(at || '').trim();
    const t = Date.parse(s);
    if (!Number.isNaN(t) && /T/.test(s)) return new Date(t + 3 * 60 * 60 * 1000).toISOString().slice(0, 7);
    if (t != null && !Number.isNaN(t) && typeof at === 'number') return ymOf(at);
    const m = s.match(/^(\d{4}-\d{2})/);
    return m ? m[1] : ymOf(parseDate(at));
  }

  // ——— Company × City ———
  function computeCompanyCity(prints, { month = '' } = {}) {
    const cells = new Map();
    const companyTot = new Map();
    const cityTot = new Map();
    const savedMonths = new Map();
    const notes = [];
    let total = 0;
    (prints || []).filter(isNote).forEach((p) => {
      const ym = printMonth(p.at);
      const vins = (p.vins || []).map((v) => ({
        vin: vinOf(v),
        product: v.product || '',
        customer: v.customer || '',
        plate: v.plate || '',
      })).filter((v) => v.vin);
      const n = vins.length || 1;
      if (ym) savedMonths.set(ym, (savedMonths.get(ym) || 0) + n);
      if (month && ym !== month) return;
      const at = parseDate(p.at);
      const co = String(p.company || '').trim() || '—';
      const city = String(p.city || '').trim() || '—';
      const printedBy = String(p.printedBy || '').trim() || '—';
      notes.push({
        at,
        atRaw: p.at || '',
        printedBy,
        company: co,
        city,
        invoiceNumber: p.invoiceNumber || '',
        vins,
        n: vins.length,
      });
      vins.forEach((v) => {
        const key = `${co}\u0000${city}`;
        if (!cells.has(key)) cells.set(key, []);
        cells.get(key).push({ vin: v.vin, product: v.product, customer: v.customer, at, invoiceNumber: p.invoiceNumber || '', printedBy, city });
        companyTot.set(co, (companyTot.get(co) || 0) + 1);
        cityTot.set(city, (cityTot.get(city) || 0) + 1);
        total += 1;
      });
    });
    notes.sort((a, b) => (b.at || 0) - (a.at || 0));
    const peopleMap = new Map();
    notes.forEach((note) => {
      const count = note.n || 1;
      const cur = peopleMap.get(note.printedBy) || { name: note.printedBy, n: 0, last: 0 };
      cur.n += count;
      if ((note.at || 0) > cur.last) cur.last = note.at || 0;
      peopleMap.set(note.printedBy, cur);
    });
    const people = [...peopleMap.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name, 'ar'));
    const companies = [...companyTot.entries()].sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n }));
    const cities = [...cityTot.entries()].sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n }));
    let maxCell = 1;
    cells.forEach((v) => { maxCell = Math.max(maxCell, v.length); });
    return {
      companies,
      cities,
      cells,
      total,
      maxCell,
      notes,
      people,
      savedMonths: [...savedMonths.entries()].map(([ym, n]) => ({ ym, n })).sort((a, b) => b.n - a.n),
      get: (co, city) => cells.get(`${co}\u0000${city}`) || [],
    };
  }

  // ——— Render helpers ———
  const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);
  const tone = (days) => (days == null ? 'na' : days <= 1 ? 'ok' : days <= 3 ? 'warn' : 'bad');
  const heat = (n, max) => {
    if (!n) return '';
    const t = Math.sqrt(n / max); // perceptual spread for small counts
    const l = 96 - t * 58; // lightness 96 → 38
    return `background:hsl(208 62% ${l}%);color:${l < 62 ? '#fff' : '#0f1b2d'}`;
  };

  function vinTable(e, cols, list, emptyText) {
    return `<div class="table-wrap vsnd-sheet-wrap" style="max-height:62vh">
      <table class="data vsnd-live-table">
        <thead><tr><th>#</th>${cols.map((c) => `<th>${e(c.h)}</th>`).join('')}</tr></thead>
        <tbody>${list.map((x, i) => `<tr><td>${i + 1}</td>${cols.map((c) => `<td>${c.f(x)}</td>`).join('')}</tr>`).join('')
          || `<tr><td colspan="${cols.length + 1}">${e(emptyText)}</td></tr>`}</tbody>
      </table></div>`;
  }

  function wireVins(root, ctx) {
    root.querySelectorAll('[data-ix-vin]').forEach((b) => b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (ctx.onVin) ctx.onVin(b.dataset.ixVin);
    }));
  }
  const vinBtn = (e, vin) => `<button type="button" class="vin-btn" data-ix-vin="${e(vin)}">${e(vin)}</button>`;
  const head = (e, title, sub) => `<div class="drawer-head vsnd-sheet-head"><div><h2>${title}</h2><p class="sub">${e(sub)}</p></div><button type="button" class="btn" id="detail-close">Close</button></div>`;

  // Stock panel
  function renderStock(host, data, ctx = {}) {
    if (!host) return;
    const e = ctx.esc || escHtml;
    if (!data) { host.innerHTML = '<p class="chart-empty">Loading Live Sheet…</p>'; return; }
    const maxDay = Math.max(1, ...data.days.map((d) => Math.max(d.in, d.out)));
    const maxProd = Math.max(1, ...data.byProduct.map((p) => p.count));
    const agingMax = Math.max(1, ...data.aging.map((b) => b.n));
    const wide = isWide(host);
    host.innerHTML = `
      <div class="ix-stat-row">
        <button type="button" class="ix-stat ix-in" data-stock-view="all"><span>Stock in</span><strong>${e(data.stockIn)}</strong><em>Location ${STOCK_LOC}</em></button>
        <button type="button" class="ix-stat ix-out" data-stock-view="out"><span>Stock out</span><strong>${e(data.stockOut)}</strong><em>${e(data.outByNote)} note · ${e(data.outByInvoice)} invoice</em></button>
        <button type="button" class="ix-stat ix-hand" data-stock-view="hand"><span>On hand</span><strong>${e(data.onHand)}</strong><em>In − out</em></button>
      </div>
      <div class="ix-sub">${e(data.daysLabel || 'Last 14 days')}${wide ? '' : ' · in / out'}</div>
      <div class="ix-cols" role="img" aria-label="Stock in and out per day">
        ${data.days.map((d) => `<div class="ix-col" title="${e(fmtDay(d.start))} · in ${d.in} · out ${d.out}">
          <div class="ix-col-bars"><i class="in" style="height:${(d.in / maxDay) * 100}%"></i><i class="out" style="height:${(d.out / maxDay) * 100}%"></i></div>
          <span>${e(d.label)}</span></div>`).join('')}
      </div>
      ${wide ? `<div class="ix-two">
        <div>
          <div class="ix-sub">On hand by model</div>
          <div class="ix-mini-bars">${data.byProduct.slice(0, 5).map((p) => `<div class="ix-mini"><span>${e(p.label)}</span><i><b style="width:${(p.count / maxProd) * 100}%"></b></i><em>${e(p.count)}</em></div>`).join('') || '<p class="chart-empty">Nothing on hand</p>'}</div>
        </div>
        <div>
          <div class="ix-sub">On-hand age</div>
          <div class="ix-mini-bars">${data.aging.map((b, i) => `<div class="ix-mini ix-age-${i}"><span>${e(b.label)}</span><i><b style="width:${(b.n / agingMax) * 100}%"></b></i><em>${e(b.n)}</em></div>`).join('')}</div>
        </div>
      </div>` : ''}
      <div class="vsnd-mini-legend"><span><i class="del"></i> In (${STOCK_LOC})</span><span><i class="vs"></i> Out (note / invoice)</span></div>`;
    host.querySelectorAll('[data-stock-view]').forEach((b) => b.addEventListener('click', () => openStockDetail(data, b.dataset.stockView, ctx)));
  }

  function openStockDetail(data, view, ctx) {
    if (!ctx.openDrawer) return;
    const e = ctx.esc || escHtml;
    const list = data.list.filter((x) => (view === 'out' ? x.outBy : view === 'hand' ? !x.outBy : true))
      .sort((a, b) => (b.ageDays || 0) - (a.ageDays || 0));
    const chip = (k, label, n) => `<button type="button" class="cs-chip${view === k ? ' is-on' : ''}" data-stock-chip="${k}">${e(label)} <b>${e(n)}</b></button>`;
    ctx.openDrawer(`${head(e, `Stock · location ${STOCK_LOC}`, `${data.stockIn} in · ${data.stockOut} out · ${data.onHand} on hand · from the Live Sheet`)}
      <div class="cs-chips">${chip('all', 'All', data.stockIn)}${chip('hand', 'On hand', data.onHand)}${chip('out', 'Stock out', data.stockOut)}</div>
      ${vinTable(e, [
        { h: 'VIN', f: (x) => vinBtn(e, x.vin) },
        { h: 'Model', f: (x) => e(x.product || '—') },
        { h: 'Customer', f: (x) => e(x.customer || '—') },
        { h: 'Location', f: (x) => e(x.location) },
        { h: 'In', f: (x) => e(fmtDay(x.inAt)) },
        { h: 'Age', f: (x) => (x.outBy ? '—' : e(fmtDays(x.ageDays))) },
        { h: 'Status', f: (x) => (x.outBy ? `<span class="cs-status cs-status--printed">Out · ${x.outBy === 'note' ? 'delivery note' : 'invoice date'}</span>` : '<span class="cs-status cs-status--waiting">In stock</span>') },
        { h: 'Out', f: (x) => e(fmtWhen(x.outAt)) },
      ], list, 'No VINs')}`, { wide: true });
    const root = document.getElementById('detail-drawer') || document;
    root.querySelectorAll('[data-stock-chip]').forEach((b) => b.addEventListener('click', () => openStockDetail(data, b.dataset.stockChip, ctx)));
    wireVins(root, ctx);
  }

  // Carrier time panel
  function renderCarrierTimes(host, data, ctx = {}) {
    if (!host) return;
    const e = ctx.esc || escHtml;
    if (!data) { host.innerHTML = '<p class="chart-empty">Loading…</p>'; return; }
    const rows = data.companies.filter((c) => c.n || c.missing);
    const scale = Math.max(3, ...rows.map((c) => c.p90 || 0));
    const ticks = [0, scale / 3, (scale * 2) / 3, scale];
    const wide = isWide(host);
    const empty = !data.noteCount
      ? `${data.uploaded ? `${data.uploaded} VIN${data.uploaded === 1 ? '' : 's'} on the Live Sheet this month${data.uploadedWithInvoice ? ` · ${data.uploadedWithInvoice} have an invoice date` : ''}. ` : ''}Uploading VINs does not fill this chart — it starts after the coordinator prints a delivery note, then matches Invoice Date (column V) in Sales Raw.`
      : (!data.measured
        ? `${data.noteCount} delivery note${data.noteCount === 1 ? '' : 's'} this month · Invoice Date (column V) is still empty on Sales Raw.`
        : 'No delivery notes with an invoice date in Sales Raw yet.');
    const secondLabel = data.measured ? 'Median' : (data.noteCount ? 'No invoice date' : 'Live Sheet');
    const secondValue = data.measured ? e(fmtDays(data.median)) : e(data.noteCount ? data.missingInvoice : (data.uploaded || 0));
    const secondHint = data.measured ? 'half are faster' : (data.noteCount ? 'column V in Sales Raw' : 'VINs this month');
    host.innerHTML = `
      <div class="ix-stat-row ix-stat-row--4${wide ? '' : ' ix-compact-stats'}">
        <div class="ix-stat"><span>Average</span><strong class="t-${tone(data.avg)}">${e(fmtDays(data.avg))}</strong><em>invoice ↔ note</em></div>
        <div class="ix-stat"><span>${secondLabel}</span><strong class="${!data.measured && (data.noteCount || data.uploaded) ? 't-warn' : ''} t-${tone(data.median)}">${secondValue}</strong><em>${secondHint}</em></div>
        <div class="ix-stat"><span>Within 1 day</span><strong>${e(pct(data.within1))}</strong><em>${e(data.measured)} VIN${Number(data.measured) === 1 ? '' : 's'} measured</em></div>
        <div class="ix-stat"><span>No invoice date</span><strong class="${data.missingInvoice ? 't-warn' : ''}">${e(data.missingInvoice)}</strong><em>not in Sales Raw yet</em></div>
      </div>
      <p class="hint" style="margin:6px 0 8px">${e(data.noteCount || 0)} delivery note${data.noteCount === 1 ? '' : 's'} · ${e(data.measured)} with invoice date · ${e(data.missingInvoice)} without · ${e(data.uploaded || 0)} VIN${data.uploaded === 1 ? '' : 's'} uploaded</p>
      ${rows.length ? `<div class="ix-range-head"><span>الناقل</span><span class="ix-axis">${ticks.map((t) => `<i style="left:${(t / scale) * 100}%">${t ? `${t < 10 ? t.toFixed(1) : Math.round(t)}d` : '0'}</i>`).join('')}</span><span>Avg</span><span>VINs</span></div>
      <div class="ix-range-list">` : '<div class="ix-range-list">'}
        ${rows.map((c) => {
          const L = (v) => `${Math.min(100, ((v || 0) / scale) * 100)}%`;
          return `<button type="button" class="ix-range-row" data-ct-co="${e(c.company)}" title="${e(c.company)} · avg ${fmtDays(c.avg)} · median ${fmtDays(c.median)} · 90% within ${fmtDays(c.p90)} · ${pct(c.within1)} within 1 day">
            <span class="ix-range-lbl">${e(c.company)}</span>
            <span class="ix-range-track">
              <i class="ix-range-span t-${tone(c.median)}" style="left:${L(c.min)};width:calc(${L(c.p90)} - ${L(c.min)})"></i>
              <i class="ix-range-med" style="left:${L(c.median)}"></i>
              <i class="ix-range-avg" style="left:${L(c.avg)}"></i>
            </span>
            <b class="t-${tone(c.avg)}">${e(fmtDays(c.avg))}</b>
            <em>${e(c.n)}${c.missing ? `<small> +${e(c.missing)}</small>` : ''}</em>
          </button>`;
        }).join('') || `<p class="chart-empty">${e(empty)}</p>`}
      </div>
      ${rows.length ? `<div class="vsnd-mini-legend ix-legend">
        <span><i class="ix-lg-span"></i> Fastest → 90% of VINs</span><span><i class="ix-lg-med"></i> Median</span><span><i class="ix-lg-avg"></i> Average</span>
        <span><i class="ix-lg-ok"></i> ≤1d</span><span><i class="ix-lg-warn"></i> ≤3d</span><span><i class="ix-lg-bad"></i> &gt;3d</span>
      </div>` : ''}`;
    host.querySelectorAll('[data-ct-co]').forEach((b) => b.addEventListener('click', () => openCarrierTime(data, b.dataset.ctCo, ctx)));
  }

  function openCarrierTime(data, company, ctx) {
    if (!ctx.openDrawer) return;
    const e = ctx.esc || escHtml;
    const c = data.companies.find((x) => x.company === company);
    if (!c) return;
    const labels = ['≤ 1 day', '1–3 days', '3–7 days', '> 7 days'];
    const tot = Math.max(1, c.n);
    ctx.openDrawer(`${head(e, `🚚 ${e(c.company)} · delivery time`, `${c.n} VIN(s) measured · avg ${fmtDays(c.avg)} · median ${fmtDays(c.median)} · 90% within ${fmtDays(c.p90)}`)}
      <div class="ix-dist">${c.dist.map((n, i) => `<div class="ix-dist-seg ix-dist-${i}" style="flex:${n || 0.0001}" title="${labels[i]} · ${n}">${n ? `<b>${n}</b><span>${labels[i]}</span>` : ''}</div>`).join('')}</div>
      <div class="dts-summary">
        <div class="dts-sum-card"><span>Within 1 day</span><strong>${pct(c.within1)}</strong></div>
        <div class="dts-sum-card"><span>Within 3 days</span><strong>${pct(c.within3)}</strong></div>
        <div class="dts-sum-card"><span>Fastest / slowest</span><strong>${fmtDays(c.min)} / ${fmtDays(c.max)}</strong></div>
        <div class="dts-sum-card"><span>No invoice date</span><strong>${c.missing}</strong></div>
      </div>
      ${vinTable(e, [
        { h: 'VIN', f: (x) => vinBtn(e, x.vin) },
        { h: 'Model', f: (x) => e(x.product || '—') },
        { h: 'City', f: (x) => e(x.city || '—') },
        { h: 'Invoice date', f: (x) => e(fmtDay(x.invAt)) },
        { h: 'Delivery note', f: (x) => e(fmtWhen(x.noteAt)) },
        { h: 'Time', f: (x) => (x.days == null ? '<span class="ekpi-warn">No invoice date</span>' : `<b class="t-${tone(x.days)}">${e(fmtDays(x.days))}</b>${x.noteFirst ? ' <small class="hint">note first</small>' : ''}`) },
        { h: 'Note #', f: (x) => e(x.invoiceNumber || '—') },
      ], c.items, 'No VINs')}`, { wide: true });
    wireVins(document.getElementById('detail-drawer') || document, ctx);
  }

  // Company × City heatmap
  function renderCompanyCity(host, data, ctx = {}) {
    if (!host) return;
    const e = ctx.esc || escHtml;
    if (!data) { host.innerHTML = '<p class="chart-empty">Loading prints…</p>'; return; }
    if (!data.total) {
      const others = (data.savedMonths || []).filter((m) => m.n);
      host.innerHTML = others.length
        ? `<p class="chart-empty">No delivery notes in this month.</p>
          <div class="ix-print-jump">${others.slice(0, 4).map((m) => `<button type="button" class="btn" data-ix-month="${e(m.ym)}">${e(m.ym)} · ${e(m.n)} printed</button>`).join('')}</div>`
        : '<p class="chart-empty">No delivery notes for this period.</p>';
      host.querySelectorAll('[data-ix-month]').forEach((b) => b.addEventListener('click', () => {
        if (ctx.onMonth) ctx.onMonth(b.dataset.ixMonth);
      }));
      return;
    }
    const who = (data.people || []).map((p) => `<button type="button" class="ix-who" data-ix-who="${e(p.name)}" title="${e(p.name)} · ${e(p.n)} VIN(s) · last ${e(fmtWhen(p.last))}"><b>${e(p.name)}</b><em>${e(p.n)}</em></button>`).join('');
    const log = (data.notes || []).slice(0, isWide(host) ? 80 : 12).map((n, i) => `<button type="button" class="ix-print-row" data-ix-note="${i}">
      <time>${e(fmtWhen(n.at))}</time><b>${e(n.printedBy)}</b><span>${e(n.company)} · ${e(n.city)}</span><em>${e(n.n || n.vins.length)}</em>
    </button>`).join('');
    const cities = data.cities.slice(0, isWide(host) ? 30 : (ctx.maxCities || 5));
    const rest = data.cities.slice(cities.length);
    const restOf = (co) => rest.reduce((s, c) => s + data.get(co, c.name).length, 0);
    const maxCo = Math.max(1, ...data.companies.map((c) => c.n));
    host.innerHTML = `
      <div class="ix-print-who">${who}</div>
      <div class="ix-print-log">${log}</div>
      <div class="ix-heat-wrap">
        <table class="ix-heat">
          <thead><tr><th class="ix-heat-corner">Company ↓ · City →</th>${cities.map((c) => `<th title="${e(c.name)}"><span>${e(c.name)}</span></th>`).join('')}${rest.length ? `<th title="${e(rest.map((c) => c.name).join(', '))}"><span>+${rest.length} more</span></th>` : ''}<th class="ix-heat-tot">Total</th></tr></thead>
          <tbody>${data.companies.map((co) => `<tr>
            <th class="ix-heat-co"><button type="button" data-cc-co="${e(co.name)}">${e(co.name)}</button></th>
            ${cities.map((c) => { const n = data.get(co.name, c.name).length; return `<td>${n ? `<button type="button" class="ix-cell" style="${heat(n, data.maxCell)}" data-cc-co="${e(co.name)}" data-cc-city="${e(c.name)}" title="${e(co.name)} → ${e(c.name)} · ${n}">${n}</button>` : '<span class="ix-cell ix-cell--0">·</span>'}</td>`; }).join('')}
            ${rest.length ? `<td><span class="ix-cell ix-cell--rest">${restOf(co.name) || '·'}</span></td>` : ''}
            <td class="ix-heat-tot"><span class="ix-tot-bar"><i style="width:${(co.n / maxCo) * 100}%"></i></span><b>${e(co.n)}</b></td>
          </tr>`).join('')}</tbody>
          <tfoot><tr><th class="ix-heat-co">Total</th>${cities.map((c) => `<td><b>${e(c.n)}</b></td>`).join('')}${rest.length ? `<td><b>${rest.reduce((s, c) => s + c.n, 0)}</b></td>` : ''}<td class="ix-heat-tot"><b>${e(data.total)}</b></td></tr></tfoot>
        </table>
      </div>`;
    host.querySelectorAll('[data-cc-co]').forEach((b) => b.addEventListener('click', () => openCompanyCityDetail(data, b.dataset.ccCo, b.dataset.ccCity || '', ctx)));
    host.querySelectorAll('[data-ix-who]').forEach((b) => b.addEventListener('click', () => openPrintedBy(data, b.dataset.ixWho, ctx)));
    host.querySelectorAll('[data-ix-note]').forEach((b) => b.addEventListener('click', () => openPrintedNote(data, Number(b.dataset.ixNote), ctx)));
  }

  function openPrintedBy(data, name, ctx) {
    if (!ctx.openDrawer) return;
    const e = ctx.esc || escHtml;
    const notes = (data.notes || []).filter((n) => n.printedBy === name);
    const vins = notes.flatMap((n) => n.vins.map((v) => ({ ...v, city: n.city, at: n.at, invoiceNumber: n.invoiceNumber, printedBy: n.printedBy, company: n.company })));
    ctx.openDrawer(`${head(e, e(name), `${vins.length} VIN(s) · ${notes.length} delivery note${notes.length === 1 ? '' : 's'} · printed this month`)}
      ${vinTable(e, [
        { h: 'Time', f: (x) => e(fmtWhen(x.at)) },
        { h: 'Company', f: (x) => e(x.company || '—') },
        { h: 'City', f: (x) => e(x.city || '—') },
        { h: 'VIN', f: (x) => vinBtn(e, x.vin) },
        { h: 'Model', f: (x) => e(x.product || '—') },
        { h: 'Note #', f: (x) => e(x.invoiceNumber || '—') },
      ], vins, 'No prints')}`, { wide: true });
    wireVins(document.getElementById('detail-drawer') || document, ctx);
  }

  function openPrintedNote(data, index, ctx) {
    if (!ctx.openDrawer) return;
    const e = ctx.esc || escHtml;
    const note = (data.notes || [])[index];
    if (!note) return;
    ctx.openDrawer(`${head(e, `${e(note.printedBy)} · ${e(fmtWhen(note.at))}`, `${e(note.company)} · ${e(note.city)} · ${note.n || note.vins.length} VIN(s)`)}
      ${vinTable(e, [
        { h: 'VIN', f: (x) => vinBtn(e, x.vin) },
        { h: 'Model', f: (x) => e(x.product || '—') },
        { h: 'Customer', f: (x) => e(x.customer || '—') },
        { h: 'Plate', f: (x) => e(x.plate || '—') },
      ], note.vins, 'No VINs')}`, { wide: true });
    wireVins(document.getElementById('detail-drawer') || document, ctx);
  }

  function openCompanyCityDetail(data, company, city, ctx) {
    if (!ctx.openDrawer) return;
    const e = ctx.esc || escHtml;
    const cities = city ? [{ name: city }] : data.cities.filter((c) => data.get(company, c.name).length);
    const total = cities.reduce((s, c) => s + data.get(company, c.name).length, 0);
    const max = Math.max(1, ...cities.map((c) => data.get(company, c.name).length));
    ctx.openDrawer(`${head(e, e(company), `${total} VIN(s)${city ? ` → ${city}` : ` across ${cities.length} cit${cities.length === 1 ? 'y' : 'ies'}`} · from delivery notes`)}
      ${city ? '' : `<div class="ix-mini-bars" style="margin-bottom:14px">${cities.map((c) => { const n = data.get(company, c.name).length; return `<div class="ix-mini"><span>${e(c.name)}</span><i><b style="width:${(n / max) * 100}%"></b></i><em>${n}</em></div>`; }).join('')}</div>`}
      ${vinTable(e, [
        { h: 'VIN', f: (x) => vinBtn(e, x.vin) },
        { h: 'City', f: (x) => e(x.city) },
        { h: 'Model', f: (x) => e(x.product || '—') },
        { h: 'Customer', f: (x) => e(x.customer || '—') },
        { h: 'Note #', f: (x) => e(x.invoiceNumber || '—') },
        { h: 'Printed', f: (x) => e(fmtWhen(x.at)) },
        { h: 'By', f: (x) => e(x.printedBy || '—') },
      ], cities.flatMap((c) => data.get(company, c.name).map((x) => ({ ...x, city: c.name }))), 'No VINs')}`, { wide: true });
    wireVins(document.getElementById('detail-drawer') || document, ctx);
  }

  // ——— Wide view: move a panel's live body into the drawer, put it back on close ———
  let moved = null;
  function restoreWide() {
    if (!moved) return false;
    const { node, ph } = moved;
    moved = null;
    if (ph.parentNode) ph.parentNode.replaceChild(node, ph);
    return true;
  }
  function openWide(panelId, ctx) {
    const panel = document.getElementById(panelId);
    const body = panel && panel.querySelector('[data-wide-body]');
    if (!body || !ctx.openDrawer) return;
    const e = ctx.esc || escHtml;
    restoreWide();
    ctx.openDrawer(`${head(e, e(panel.dataset.wideTitle || panelId), panel.dataset.wideSub || 'Wide view · updates live')}<div class="ix-wide-host" data-wide-of="${e(panelId)}"></div>`, { wide: true });
    const host = document.querySelector('#detail-drawer .ix-wide-host') || document.querySelector('.ix-wide-host');
    if (!host) return;
    const ph = document.createElement('div');
    ph.className = 'ix-wide-ph';
    ph.textContent = 'Open in wide view';
    body.parentNode.replaceChild(ph, body);
    host.appendChild(body);
    moved = { node: body, ph };
    if (ctx.rerender) ctx.rerender();
  }
  /** Every [data-wide-open="panelId"] button opens that panel wide; ctx.custom[panelId] overrides. */
  function wireWide(root, ctx) {
    (root || document).querySelectorAll('[data-wide-open]').forEach((b) => {
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const id = b.dataset.wideOpen;
        const custom = ctx.custom && ctx.custom[id];
        if (custom) custom();
        else openWide(id, ctx);
      });
    });
  }

  window.DTXInsights = {
    openWide,
    restoreWide,
    wireWide,
    STOCK_LOC,
    parseDate,
    computeStock,
    computeCarrierTimes,
    computeCompanyCity,
    renderStock,
    renderCarrierTimes,
    renderCompanyCity,
  };
}());
