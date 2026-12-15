/* Delivery Transformation — employee app (same layout & flow as deliveryteam) */
(() => {
  const { api, esc, getToken, getUser, setSession, clearSession, downloadFile, useSessionScope, migrateLegacySession } = window.DTX;
  useSessionScope('employee');
  migrateLegacySession((u) => u.role === 'hanouf' || u.role === 'employee');

  const state = {
    user: null,
    meta: null,
    view: 'dashboard',
    monthFilter: '',
    liveFilters: { q: '', employee: [], status: [], month: '', carrier: [] },
    myFilters: { q: '', status: [] },
    liveFingerprint: '',
    liveRev: '',
    liveRevFilter: '',
    liveTimer: null,
    liveInFlight: false,
    guestTick: null,
    appointmentOpen: 0,
    appointmentDue: 0,
    selected: new Set(),
    selInfo: {},
    colGroups: { vehicle: true, guest: true, accounts: true, traffic: true, delivery: true, notes: true },
    rowIndex: {},
    liveOnlySelected: false,
    liveCols: [],
    liveColFilters: {},
    liveSel: null,
    liveCopyFlash: false,
    liveCopyTimer: null,
  };

  const sheetGrids = {
    live: { prefix: 'live', cols: [], filters: {}, sel: null, copyFlash: false, cfNote: '', copyTimer: null },
    my: { prefix: 'my', cols: [], filters: {}, sel: null, copyFlash: false, cfNote: '', copyTimer: null },
  };
  let grid = sheetGrids.live;
  const gTable = () => $(`#${grid.prefix}-table`);
  const gInfo = () => $(`#${grid.prefix}-copy-info`);
  const gCopy = () => $(`#${grid.prefix}-copy-btn`);
  const gVals = () => $(`#${grid.prefix}-copy-values`);
  const gClear = () => $(`#${grid.prefix}-cf-clear`);
  const gList = () => $(`#${grid.prefix}-cf-list`);

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

  function na(v) {
    const s = String(v ?? '').trim();
    return s && s !== 'N/A' ? s : 'N/A';
  }

  function isAdmin() {
    return !!(state.user && state.user.role === 'admin');
  }

  /** Admin, Hanouf, and Rasha: same manager page. */
  function isManager() {
    return !!(state.user && (
      state.user.role === 'admin'
      || state.user.role === 'hanouf'
      || state.user.canManage
      || state.user.id === 'rasha'
    ));
  }

  function canChangePasswords() {
    return !!(state.user && state.user.id === 'hanouf');
  }

  function canRevealCustomer() {
    return !!(state.user && state.user.id);
  }

  function showCustomerFields() {
    return canRevealCustomer() && !!state.showCustomer;
  }

  function customerColumns() {
    if (!showCustomerFields()) return [];
    return [
      { key: 'customer', label: 'Customer', html: (r) => esc(na(r.raw.userName)) },
      { key: 'owner', label: 'Invoice Owner', html: (r) => esc(na(r.raw.invoiceOwner)) },
      { key: 'phone', label: 'Phone', html: (r) => esc(na(r.raw.phone)) },
    ];
  }

  function canUploadSalesRaw() {
    return isManager() || !!(state.user && state.user.canUploadSalesRaw);
  }

  function canEditAnyVin() {
    return isManager() || !!(state.user && state.user.canEditAnyVin);
  }

  function canEditCityCarrier() {
    return !!(state.user && state.user.canEditCityCarrier);
  }

  function limitedSheet() {
    const views = state.user && state.user.sheetViews;
    return Array.isArray(views) && views.length > 0;
  }

  function canEditSheetField(row, field) {
    if (field === 'transferCity') return !!row;
    if (field === 'carrier') return canAssignCarrier();
    return !!(row && row.canEdit);
  }

  /** Saeed and Hanouf assign الناقل. Everyone else sees the saved company. */
  function canAssignCarrier() {
    const id = state.user && state.user.id;
    return id === 'saeed' || id === 'hanouf';
  }

  function isRuba() {
    return !!(state.user && state.user.id === 'ruba');
  }

  function canManageAppointments() {
    return isRuba() || !!(state.user && state.user.canManageAppointments);
  }

  function isGuestYes(r) {
    const raw = String((r && r.ops && r.ops.guestCenter) || '').trim().toLowerCase();
    return raw === 'yes' || raw === 'y';
  }

  function parseGuestAt(iso) {
    if (!iso) return null;
    const t = Date.parse(iso);
    return Number.isNaN(t) ? null : t;
  }

  function formatDuration(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (d > 0) return `${d}d ${h}h ${m}m`;
    if (h > 0) return `${h}h ${m}m ${String(sec).padStart(2, '0')}s`;
    return `${m}m ${String(sec).padStart(2, '0')}s`;
  }

  function formatCountdown(iso) {
    const t = parseGuestAt(iso);
    if (!t) return { text: 'Set time', due: false };
    const ms = t - Date.now();
    if (ms <= 0) return { text: `Due ${formatDuration(Math.abs(ms))} ago`, due: true };
    return { text: formatDuration(ms), due: false };
  }

  function splitLocalAt(at) {
    const m = String(at || '').match(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/);
    return { date: m ? m[1] : '', time: m ? m[2] : '' };
  }

  function guestTimerHtml(ops) {
    const at = (ops && ops.guestCollectAt) || '';
    if (!at) return '<span class="guest-timer" data-guest-timer="">Set time</span>';
    const c = formatCountdown(at);
    const when = formatLocal(at) || at.replace('T', ' ').slice(0, 16);
    return `<span class="guest-timer ${c.due ? 'is-due' : ''}" data-guest-timer="${esc(at)}" title="${esc(when)}">${esc(c.text)}</span>`;
  }

  function appointmentCellHtml(r) {
    if (!isGuestYes(r)) return '—';
    const timer = guestTimerHtml(r.ops);
    if (!canManageAppointments()) return timer;
    const parts = splitLocalAt((r.ops && r.ops.guestCollectAt) || '');
    const note = (r.ops && r.ops.guestCollectNote) || '';
    return `<div class="sched-appt">${timer}<form class="appt-form sched-appt-form" data-vin="${esc(r.vin)}">
      <input type="date" name="date" required value="${esc(parts.date)}" aria-label="Appointment date" />
      <input type="time" name="time" required value="${esc(parts.time)}" aria-label="Appointment time" />
      <input type="text" name="note" value="${esc(note)}" placeholder="Note" aria-label="Appointment note" />
      <button type="submit" class="btn">Save</button>
    </form></div>`;
  }

  function bindScheduleAppointments(root) {
    if (!root) return;
    $$('.sched-appt-form', root).forEach((form) => {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        saveAppointment(form).catch((err) => alert(err.message || 'Could not save appointment'));
      });
    });
  }

  function appointmentBeingEdited(root) {
    const active = document.activeElement;
    return !!(active && root && root.contains(active) && active.closest && active.closest('.sched-appt-form'));
  }

  function tickGuestTimers() {
    $$('[data-guest-timer]').forEach((el) => {
      const at = el.getAttribute('data-guest-timer');
      if (!at) {
        el.textContent = 'Set time';
        el.classList.remove('is-due');
        return;
      }
      const c = formatCountdown(at);
      el.textContent = c.text;
      el.classList.toggle('is-due', c.due);
    });
  }

  function startGuestTick() {
    if (state.guestTick) return;
    state.guestTick = setInterval(tickGuestTimers, 1000);
  }

  function formatWhen(iso) {
    return formatLocal(iso);
  }

  function formatLocal(iso) {
    if (!iso) return '';
    const raw = String(iso);
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      const [y, m, d] = raw.split('-').map(Number);
      const dt = new Date(y, m - 1, d);
      if (Number.isNaN(dt.getTime())) return raw;
      return dt.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    }
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) return raw.replace('T', ' ').slice(0, 19);
    return d.toLocaleString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  }

  function normId(v) {
    return String(v == null ? '' : v).trim().toLowerCase();
  }

  function employeeMatchIds(user) {
    const ids = new Set([normId(user && user.id), normId(user && user.username), normId(user && user.name)].filter(Boolean));
    ((state.meta && state.meta.employees) || []).forEach((e) => {
      if (!e) return;
      if (ids.has(normId(e.id)) || ids.has(normId(e.username)) || ids.has(normId(e.name))) {
        [e.id, e.username, e.name].forEach((x) => { if (normId(x)) ids.add(normId(x)); });
      }
    });
    return ids;
  }

  function displayRole() {
    if (!state.user) return '';
    if (isAdmin()) return 'Admin';
    if (isManager()) return 'Manager';
    return 'Employee';
  }

  function initialsOf(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    return parts.slice(0, 2).map((p) => p[0]).join('').toUpperCase();
  }

  const COL_GROUPS = {
    vehicle: { label: 'Vehicle', keys: ['proforma', 'order', 'product', 'salestype', 'sa', 'gt', 'veh'] },
    guest: { label: 'Guest', keys: ['guest', 'appt', 'guestsent', 'sig'] },
    accounts: { label: 'Accounts', keys: ['accsent', 'accok'] },
    traffic: { label: 'Traffic', keys: ['vin1502', 'traffic', 'fees', 'ins', 'reg'] },
    delivery: { label: 'Delivery', keys: ['city', 'carrier', 'page'] },
    notes: { label: 'Notes', keys: ['notes', 'updated', 'by'] },
  };

  const COL_LABELS = {
    employee: 'Employee',
    status: 'Status',
    vin: 'VIN',
    proforma: 'Proforma',
    order: 'Order',
    product: 'Product',
    customer: 'Customer',
    owner: 'Invoice Owner',
    phone: 'Phone',
    salestype: 'Sales Type',
    sa: 'S/A',
    guest: 'Guest Exp',
    appt: 'Appointment',
    gt: 'GT Loc',
    veh: 'Veh Loc',
    guestsent: 'إرسال الضيف',
    sig: 'استلام التواقيع',
    accsent: 'إرسال للحسابات',
    accok: 'موافقة الحسابات',
    vin1502: 'VIN 1502',
    traffic: 'ملف المرور',
    fees: 'Traffic Fees',
    ins: 'Insurance',
    reg: 'إصدار الاستمارة',
    city: 'مدينة الترحيل',
    carrier: 'الناقل',
    notes: 'ملاحظات',
    page: 'الصفحة',
    updated: 'Updated',
    by: 'By',
  };

  function colGroupStoreKey() {
    return `dt_xform_colgroups_${state.user ? state.user.id : 'anon'}`;
  }

  function colOrderStoreKey() {
    return `dt_xform_colorder_${state.user ? state.user.id : 'anon'}`;
  }

  function loadColGroups() {
    try {
      const saved = JSON.parse(localStorage.getItem(colGroupStoreKey()) || '{}') || {};
      state.colGroups = {
        vehicle: true, guest: true, accounts: true, traffic: true, delivery: true, notes: true, ...saved,
      };
    } catch {
      state.colGroups = { vehicle: true, guest: true, accounts: true, traffic: true, delivery: true, notes: true };
    }
  }

  function saveColGroups() {
    try { localStorage.setItem(colGroupStoreKey(), JSON.stringify(state.colGroups || {})); } catch { /* ignore */ }
  }

  function loadColOrder() {
    try {
      const saved = JSON.parse(localStorage.getItem(colOrderStoreKey()) || '[]');
      state.colOrder = Array.isArray(saved) ? saved.map((k) => String(k || '')).filter(Boolean) : [];
    } catch {
      state.colOrder = [];
    }
  }

  function saveColOrder() {
    try { localStorage.setItem(colOrderStoreKey(), JSON.stringify(state.colOrder || [])); } catch { /* ignore */ }
  }

  function knownColKeys() {
    const keys = ['employee', 'status', 'vin', 'proforma', 'order', 'product'];
    if (showCustomerFields()) keys.push('customer', 'owner', 'phone');
    keys.push(
      'salestype', 'sa', 'guest', 'appt', 'gt', 'veh', 'guestsent', 'sig',
      'accsent', 'accok', 'vin1502', 'traffic', 'fees', 'ins', 'reg',
      'city', 'carrier', 'notes', 'page', 'updated', 'by',
    );
    return keys;
  }

  function currentColOrder() {
    const keys = knownColKeys();
    const rank = new Map((state.colOrder || []).map((k, i) => [k, i]));
    return keys.slice().sort((a, b) => {
      const ra = rank.has(a) ? rank.get(a) : 1000 + keys.indexOf(a);
      const rb = rank.has(b) ? rank.get(b) : 1000 + keys.indexOf(b);
      return ra - rb;
    });
  }

  function orderCols(cols) {
    const list = cols || [];
    const rank = new Map(currentColOrder().map((k, i) => [k, i]));
    const pinned = list.filter((c) => c.key === 'num');
    const rest = list.filter((c) => c.key !== 'num');
    rest.sort((a, b) => {
      const ra = rank.has(a.key) ? rank.get(a.key) : 1000;
      const rb = rank.has(b.key) ? rank.get(b.key) : 1000;
      return ra - rb;
    });
    return pinned.concat(rest);
  }

  function applyColOrder(order) {
    state.colOrder = order;
    saveColOrder();
    state.liveFingerprint = '';
    state.liveRevFilter = '';
    const again = state.view === 'live'
      ? loadLiveSheet()
      : ((state.view === 'my' || state.view === 'mine') ? loadMy() : Promise.resolve());
    return again.then(() => {
      const pop = $('#live-col-pop');
      if (pop && !pop.hidden) renderColMenu();
    }).catch(() => {});
  }

  function visibleCols(cols) {
    const hidden = new Set();
    Object.entries(COL_GROUPS).forEach(([g, meta]) => {
      if (state.colGroups && state.colGroups[g] === false) meta.keys.forEach((k) => hidden.add(k));
    });
    return orderCols((cols || []).filter((c) => !hidden.has(c.key)));
  }

  function stickyLooksDefault(cols) {
    return ['num', 'employee', 'status', 'vin'].every((key, i) => cols[i] && cols[i].key === key);
  }

  function headCell(c) {
    if (c.raw) return c.label;
    if (c.key === 'num') return esc(c.label);
    return `<span class="th-inner"><span class="col-grip" data-grip="${esc(c.key)}" title="Drag to move this column" aria-hidden="true"></span><span class="th-label">${esc(c.label)}</span></span>`;
  }

  let colDrag = null;

  function endColDrag(commit) {
    const d = colDrag;
    colDrag = null;
    if (!d) return;
    cancelAnimationFrame(d.frame);
    d.ghost.remove();
    d.line.remove();
    d.source.classList.remove('is-col-source');
    d.table.querySelectorAll(`td.col-${CSS.escape(d.key)}`).forEach((td) => td.classList.remove('is-col-source'));
    document.body.classList.remove('is-col-dragging');
    if (!commit || !d.target) return;
    const order = currentColOrder();
    const from = order.indexOf(d.key);
    if (from < 0) return;
    order.splice(from, 1);
    let to = order.indexOf(d.target);
    if (to < 0) return;
    if (d.after) to += 1;
    order.splice(to, 0, d.key);
    applyColOrder(order);
  }

  function dropSpot(d, x) {
    const heads = [...d.table.querySelectorAll('thead tr.live-hrow th[data-col]')].filter((th) => th.dataset.col !== 'num');
    let best = null;
    heads.forEach((th) => {
      const r = th.getBoundingClientRect();
      if (x >= r.left && x <= r.right) best = { th, r };
    });
    if (!best && heads.length) {
      const first = heads[0].getBoundingClientRect();
      const last = heads[heads.length - 1].getBoundingClientRect();
      best = x < first.left ? { th: heads[0], r: first } : { th: heads[heads.length - 1], r: last };
    }
    if (!best) return null;
    const after = x > best.r.left + best.r.width / 2;
    return { key: best.th.dataset.col, after, edge: after ? best.r.right : best.r.left };
  }

  function moveColDrag(e) {
    const d = colDrag;
    if (!d) return;
    d.x = e.clientX;
    d.y = e.clientY;
    d.ghost.style.transform = `translate(${d.x + 12}px, ${d.y + 10}px)`;
    const spot = dropSpot(d, d.x);
    const box = d.scroller.getBoundingClientRect();
    const same = !spot || spot.key === d.key
      || (spot.key === d.prev && spot.after) || (spot.key === d.next && !spot.after);
    if (same) {
      d.target = '';
      d.line.hidden = true;
    } else {
      d.target = spot.key;
      d.after = spot.after;
      d.line.hidden = false;
      d.line.style.left = `${Math.round(spot.edge) - 2}px`;
      d.line.style.top = `${Math.round(box.top)}px`;
      d.line.style.height = `${Math.round(Math.min(box.height, window.innerHeight - box.top))}px`;
    }
  }

  function startColDrag(e, table) {
    const grip = e.target.closest('.col-grip');
    const th = grip && grip.closest('th[data-col]');
    if (!th || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const scroller = th.closest('.live-sheet-wrap') || table.parentElement;
    const heads = [...table.querySelectorAll('thead tr.live-hrow th[data-col]')];
    const at = heads.indexOf(th);
    const ghost = document.createElement('div');
    ghost.className = 'col-drag-ghost';
    ghost.textContent = (th.querySelector('.th-label') || th).textContent;
    const line = document.createElement('div');
    line.className = 'col-drop-line';
    line.hidden = true;
    document.body.append(ghost, line);
    th.classList.add('is-col-source');
    table.querySelectorAll(`td.col-${CSS.escape(th.dataset.col)}`).forEach((td) => td.classList.add('is-col-source'));
    document.body.classList.add('is-col-dragging');
    colDrag = {
      key: th.dataset.col,
      prev: heads[at - 1] ? heads[at - 1].dataset.col : '',
      next: heads[at + 1] ? heads[at + 1].dataset.col : '',
      table,
      scroller,
      source: th,
      ghost,
      line,
      target: '',
      after: false,
      x: e.clientX,
      y: e.clientY,
      frame: 0,
    };
    moveColDrag(e);
    const tick = () => {
      const d = colDrag;
      if (!d) return;
      const box = d.scroller.getBoundingClientRect();
      const edge = 60;
      let dx = 0;
      if (d.x < box.left + edge) dx = -Math.ceil((box.left + edge - d.x) / 4);
      else if (d.x > box.right - edge) dx = Math.ceil((d.x - (box.right - edge)) / 4);
      if (dx) {
        d.scroller.scrollLeft += dx;
        moveColDrag({ clientX: d.x, clientY: d.y });
      }
      d.frame = requestAnimationFrame(tick);
    };
    colDrag.frame = requestAnimationFrame(tick);
  }

  if (!window.__dtxColDrag) {
    window.__dtxColDrag = true;
    document.addEventListener('pointermove', (e) => { if (colDrag) moveColDrag(e); });
    document.addEventListener('pointerup', () => { if (colDrag) endColDrag(true); });
    document.addEventListener('pointercancel', () => { if (colDrag) endColDrag(false); });
    document.addEventListener('keydown', (e) => {
      if (colDrag && e.key === 'Escape') {
        e.stopPropagation();
        endColDrag(false);
      }
    }, true);
  }

  function bindColDrag(table) {
    if (!table || table.dataset.colDragBound) return;
    table.dataset.colDragBound = '1';
    table.addEventListener('pointerdown', (e) => startColDrag(e, table), true);
  }

  function applyDensity() {
    const on = localStorage.getItem('dt_xform_density') === 'compact';
    $$('.live-sheet-wrap').forEach((el) => el.classList.toggle('is-compact', on));
    const btn = $('#live-density');
    if (btn) {
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
      btn.textContent = on ? 'Comfortable' : 'Compact';
    }
  }

  function scrollSheetToStart() {
    $$('.live-sheet-wrap').forEach((el) => { el.scrollLeft = 0; });
  }

  function blankLiveFilters(keepMonth) {
    return {
      q: '',
      employee: [],
      status: [],
      carrier: [],
      month: keepMonth ? (state.monthFilter || state.liveFilters.month || '') : '',
    };
  }

  function syncSearchInputs(q) {
    const v = String(q == null ? '' : q);
    state.liveFilters.q = v;
    const g = $('#global-search');
    const l = $('#live-q');
    if (g && g.value !== v) g.value = v;
    if (l && l.value !== v) l.value = v;
  }

  function openLiveWith(patch) {
    state.liveFilters = { ...blankLiveFilters(true), ...(patch || {}) };
    syncSearchInputs(state.liveFilters.q || '');
    state.liveFingerprint = '';
    state.liveRevFilter = '';
    setView('live');
    scrollSheetToStart();
  }

  function kpiHtml(label, value, cls, pct) {
    const bar = pct == null || pct === ''
      ? ''
      : `<div class="kpi-bar" aria-hidden="true"><span style="width:${Math.max(0, Math.min(100, Number(pct) || 0))}%"></span></div>`;
    return `<article class="kpi ${cls || ''}"><div class="lbl">${esc(label)}</div><div class="val">${esc(value)}</div>${bar}</article>`;
  }

  function emptySheetRow(colCount, message, which) {
    return `<tr class="empty-row"><td colspan="${colCount}"><div class="empty-state"><p>${esc(message)}</p><button type="button" class="btn" data-clear-sheet="${esc(which)}">Clear filters</button></div></td></tr>`;
  }

  function paintLiveSkeleton() {
    const table = $('#live-table');
    if (!table || table.querySelector('tbody tr[data-vin]')) return;
    const cols = 8;
    const rows = 9;
    table.innerHTML = `<thead><tr>${'<th><span class="sk sk-th"></span></th>'.repeat(cols)}</tr></thead><tbody>${
      Array.from({ length: rows }, () => `<tr>${'<td><span class="sk"></span></td>'.repeat(cols)}</tr>`).join('')
    }</tbody>`;
    const meta = $('#live-meta-text');
    if (meta) meta.textContent = 'Connecting…';
  }

  function appToast(msg, kind) {
    let host = $('#app-toasts');
    if (!host) {
      host = document.createElement('div');
      host.id = 'app-toasts';
      host.className = 'app-toasts';
      document.body.appendChild(host);
    }
    const el = document.createElement('div');
    el.className = `app-toast is-on ${kind === 'bad' ? 'is-bad' : 'is-ok'}`;
    el.textContent = msg;
    host.appendChild(el);
    setTimeout(() => {
      el.classList.remove('is-on');
      setTimeout(() => el.remove(), 220);
    }, 2200);
  }

  function renderImports(imports) {
    const raw = (imports && imports.lastSalesRaw) || null;
    const pill = $('#raw-status-pill');
    if (pill) {
      pill.classList.toggle('is-empty', !raw);
      pill.classList.toggle('is-fresh', !!raw
        && Date.now() - new Date(raw.at).getTime() < 24 * 60 * 60 * 1000);
      $('#raw-status-time').textContent = raw ? formatWhen(raw.at) : 'Not uploaded';
      pill.title = raw ? `Sales Raw by ${raw.by} · ${raw.filename}` : 'Sales Raw not uploaded yet';
    }
    const rawCard = $('#sales-raw-last');
    if (rawCard) {
      rawCard.textContent = raw
        ? `${formatWhen(raw.at)} · ${raw.by} · ${raw.filename} · ${raw.updated} VIN(s) updated`
        : 'Not uploaded yet';
    }
    const up = (imports && imports.lastUpload) || null;
    const upCard = $('#upload-last');
    if (upCard) {
      upCard.textContent = up
        ? `${formatWhen(up.at)} · ${up.by} · ${up.filename} · ${up.month}: ${up.created} new, ${up.updated} updated`
        : 'Not uploaded yet';
    }
  }

  function ynBadge(v) {
    const s = String(v || '').trim();
    if (s === 'Yes') return '<span class="badge ok">🟢 Yes</span>';
    if (s === 'No') return '<span class="badge bad">🔴 No</span>';
    return '<span class="badge">—</span>';
  }

  function statusRowClass(s) {
    const v = String(s || '').trim();
    if (v === 'Claimed') return 'row-status-claimed';
    if (v === 'PSFU') return 'row-status-psfu';
    if (v === 'تم التسليم') return 'row-status-delivered';
    if (v === 'جاهز للتسليم') return 'row-status-ready';
    if (v === 'تسليم متقدم') return 'row-status-advance';
    if (v === 'صادرة' || v === 'صادر') return 'row-status-issued';
    if (v === 'مرور') return 'row-status-traffic';
    if (v === 'رجوع مرور') return 'row-status-traffic-return';
    if (v === 'معلقة') return 'row-status-pending';
    if (v === 'الغاء') return 'row-status-cancel';
    return '';
  }

  function statusBadge(s) {
    const v = String(s || '').trim();
    if (!v) return '<span class="badge">—</span>';
    if (v === 'Claimed') return `<span class="badge info">${esc(v)}</span>`;
    if (v === 'PSFU') return `<span class="badge ok">${esc(v)}</span>`;
    if (v === 'تم التسليم') return `<span class="badge yellow">${esc(v)}</span>`;
    if (v === 'جاهز للتسليم') return `<span class="badge orange">${esc(v)}</span>`;
    if (v === 'تسليم متقدم') return `<span class="badge st-advance">${esc(v)}</span>`;
    if (v === 'صادرة' || v === 'صادر') return `<span class="badge st-issued">${esc(v)}</span>`;
    if (v === 'مرور') return `<span class="badge">${esc(v)}</span>`;
    if (v === 'رجوع مرور') return `<span class="badge purple">${esc(v)}</span>`;
    if (v === 'معلقة') return `<span class="badge st-hold">${esc(v)}</span>`;
    if (v === 'الغاء') return `<span class="badge bad">${esc(v)}</span>`;
    return `<span class="badge warn">${esc(v)}</span>`;
  }

  const FIELD_LABELS = {
    opsStatus: 'Status',
    guestSentDate: 'إرسال الضيف',
    signatureReceivedDate: 'استلام التواقيع',
    accountsSentDate: 'إرسال للحسابات',
    accountsApprovalDate: 'موافقة الحسابات',
    vin1502: 'VIN 1502',
    trafficFile: 'ملف المرور',
    trafficFeesOps: 'Traffic Fees',
    insuranceOps: 'Insurance',
    registrationIssueDate: 'إصدار الاستمارة',
    transferCity: 'مدينة الترحيل',
    carrier: 'الناقل',
    notes: 'ملاحظات',
    guestCenter: 'Guest Exp',
  };

  function isMine(r) {
    if (!state.user || !r || !r.ops) return false;
    const ids = employeeMatchIds(state.user);
    if (ids.has(normId(r.ops.assignedEmployeeId))) return true;
    return ids.has(normId(r.ops.assignedEmployeeName));
  }

  function isDone(r) {
    const s = String((r && r.ops && r.ops.opsStatus) || '').trim();
    const lower = s.toLowerCase();
    return lower === 'psfu' || lower === 'claimed' || s === 'تم التسليم';
  }

  function employeeNames() {
    return ((state.meta && state.meta.employees) || []).map((e) => e.name);
  }

  // ——— Editable cells ———
  function editableControl(vin, field, type, value) {
    const v = value == null ? '' : String(value);
    const common = `class="cell-edit" data-vin="${esc(vin)}" data-field="${esc(field)}"`;
    const options = (list, placeholder) => `<option value="">${placeholder}</option>${list.map((s) =>
      `<option value="${esc(s)}" ${v === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}`;
    if (type === 'status') return stickyControl(vin, 'opsStatus', v);
    if (type === 'yn') return `<select ${common}>${options(['Yes', 'No'], '—')}</select>`;
    if (type === 'date') return `<input type="date" ${common} value="${esc(v)}" />`;
    if (type === 'city') return `<input class="cell-edit city-find" data-vin="${esc(vin)}" data-field="${esc(field)}" value="${esc(v)}" placeholder="ابحث عن مدينة…" autocomplete="off" spellcheck="false" />`;
    if (type === 'carrier') return stickyControl(vin, 'carrier', v);
    if (type === 'notes') return `<input type="text" ${common} value="${esc(v)}" placeholder="Notes…" style="min-width:140px" />`;
    return esc(v || '—');
  }

  /** Status and الناقل save on the first choice, then stay locked until a double-click. */
  function stickyField(field) {
    return field === 'carrier' || field === 'opsStatus';
  }

  function stickyMeta(field) {
    if (field === 'opsStatus') {
      return {
        title: 'Double-click to change status',
        placeholder: '—',
        options: () => (state.meta && state.meta.statuses) || [],
      };
    }
    return {
      title: 'Double-click to reassign الناقل',
      placeholder: '— الناقل —',
      options: () => (state.meta && state.meta.carriers) || [],
    };
  }

  function choiceOptionsHtml(field, selected, allowEmpty) {
    const meta = stickyMeta(field);
    const blank = allowEmpty ? `<option value="">${esc(meta.placeholder)}</option>` : '';
    return `${blank}${meta.options().map((s) =>
      `<option value="${esc(s)}" ${selected === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}`;
  }

  function stickyControl(vin, field, value) {
    const v = String(value || '').trim();
    const meta = stickyMeta(field);
    if (v) {
      const label = field === 'opsStatus' ? statusBadge(v) : esc(v);
      return `<button type="button" class="choice-lock${field === 'carrier' ? ' is-carrier' : ''}" data-vin="${esc(vin)}" data-field="${esc(field)}" data-choice="${esc(v)}" title="${esc(meta.title)}">${label}</button>`;
    }
    return `<select class="cell-edit" data-vin="${esc(vin)}" data-field="${esc(field)}">${choiceOptionsHtml(field, '', true)}</select>`;
  }

  function paintStatusRow(el, value) {
    const tr = el && el.closest ? el.closest('tr') : null;
    if (!tr) return;
    tr.className = tr.className.split(' ').filter((c) => !c.startsWith('row-status-')).join(' ');
    const cls = statusRowClass(value);
    if (cls) tr.classList.add(cls);
  }

  function lockChoiceEl(el, field, value) {
    const key = field || el.dataset.field || el.dataset.ops;
    const next = String(value || '').trim();
    if (!next || !el || !el.parentNode || !stickyField(key)) return;
    const meta = stickyMeta(key);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `choice-lock is-saved${key === 'carrier' ? ' is-carrier' : ''}`;
    btn.dataset.vin = el.dataset.vin || '';
    btn.dataset.field = key;
    btn.dataset.choice = next;
    btn.title = meta.title;
    if (key === 'opsStatus') {
      paintStatusRow(el, next);
      btn.innerHTML = statusBadge(next);
    } else {
      btn.textContent = next;
    }
    el.replaceWith(btn);
    bindChoiceLock(btn);
    setTimeout(() => btn.classList.remove('is-saved'), 1200);
  }

  function openChoiceReassign(btn) {
    const field = btn.dataset.field || '';
    const current = String(btn.dataset.choice || '').trim();
    const sel = document.createElement('select');
    sel.className = 'cell-edit';
    sel.dataset.vin = btn.dataset.vin || '';
    sel.dataset.field = field;
    sel.innerHTML = choiceOptionsHtml(field, current, false);
    btn.replaceWith(sel);
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      const next = String(value || '').trim() || current;
      if (next && next !== current && sel.dataset.vin) {
        queueCellEdit(sel, { immediate: true });
      }
      if (sel.isConnected) lockChoiceEl(sel, field, next);
    };
    sel.addEventListener('change', () => finish(sel.value));
    sel.addEventListener('blur', () => {
      setTimeout(() => { if (!done) finish(current); }, 180);
    });
    sel.focus();
    if (typeof sel.showPicker === 'function') {
      try { sel.showPicker(); } catch { /* picker already opening */ }
    }
  }

  function bindChoiceLock(btn) {
    if (!btn || btn.dataset.lockBound) return;
    btn.dataset.lockBound = '1';
    btn.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openChoiceReassign(btn);
    });
  }

  function rawChangeNote(ops) {
    const label = String((ops && ops.rawChangeLabel) || '').trim();
    if (!label) return '';
    const by = String((ops && ops.rawChangedBy) || '').trim();
    const at = String((ops && ops.rawChangedAt) || '').replace('T', ' ').slice(0, 16);
    const tip = ['Changed from Sales Raw', by, at].filter(Boolean).join(' · ');
    return `<div class="raw-changed" title="${esc(tip)}">${esc(label)}</div>`;
  }

  /** Coordinator printed with another company than the الناقل Hanouf / Rasha set — "from ← to" under the cell. */
  function carrierChangeNote(ops) {
    const from = String((ops && ops.carrierChangedFrom) || '').trim();
    if (!from) return '';
    const to = String((ops && ops.carrier) || '').trim();
    const by = String((ops && ops.carrierChangedBy) || '').trim();
    const at = String((ops && ops.carrierChangedAt) || '').replace('T', ' ').slice(0, 16);
    const tip = ['غيّره المنسق', by, at].filter(Boolean).join(' · ');
    return `<div class="carrier-changed" dir="rtl" title="${esc(tip)}">تم تغييره من ${esc(from)} الى ${esc(to || '—')}</div>`;
  }

  function noteChangeNote(ops) {
    const from = String((ops && ops.noteChangedFrom) || '').trim();
    if (!from) return '';
    const to = String((ops && ops.notes) || '').trim();
    const by = String((ops && ops.noteChangedBy) || '').trim();
    const at = String((ops && ops.noteChangedAt) || '').replace('T', ' ').slice(0, 16);
    const tip = ['عدّله المنسق', by, at].filter(Boolean).join(' · ');
    return `<div class="carrier-changed" dir="rtl" title="${esc(tip)}">تم تغييره من ${esc(from)} الى ${esc(to || '—')}</div>`;
  }

  function printPageLinks(ops) {
    const printed = String((ops && ops.printPageId) || '').trim();
    const changed = String((ops && ops.changedPageId) || '').trim();
    if (!printed && !changed) return '—';
    const href = (id) => `print-view.html?id=${encodeURIComponent(id)}`;
    if (printed && changed) {
      return `<div class="print-links" dir="rtl">تم تغييره من <a href="${href(printed)}" target="_blank" rel="noopener">المطبوع</a> الى <a href="${href(changed)}" target="_blank" rel="noopener">التعديل</a></div>`;
    }
    return `<div class="print-links"><a href="${href(printed || changed)}" target="_blank" rel="noopener">المطبوع</a></div>`;
  }

  function readOnlyValue(type, value) {
    if (type === 'status') return `<span class="cell-status">${statusBadge(value)}</span>`;
    if (type === 'yn') return ynBadge(value);
    if (type === 'notes') return esc(String(value || '').slice(0, 40));
    if (type === 'carrier') {
      const name = String(value || '').trim();
      if (!name || name === 'N/A') return '<span class="cell-empty">—</span>';
      return `<span class="choice-lock is-carrier">${esc(name)}</span>`;
    }
    return esc(na(value));
  }

  function cityNorm(s) {
    return String(s || '').trim().toLowerCase()
      .replace(/[\u064B-\u065F\u0670]/g, '')
      .replace(/[أإآا]/g, 'ا')
      .replace(/ة/g, 'ه')
      .replace(/ى/g, 'ي')
      .replace(/\s+/g, ' ');
  }

  function cityChoices(q) {
    const all = (state.meta && state.meta.transferCities) || [];
    const n = cityNorm(q);
    const hits = n ? all.filter((c) => cityNorm(c).includes(n)) : all;
    return hits.slice(0, 40);
  }

  function exactCity(q) {
    const n = cityNorm(q);
    if (!n) return '';
    return ((state.meta && state.meta.transferCities) || []).find((c) => cityNorm(c) === n) || '';
  }

  let cityMenu = null;
  let cityMenuInput = null;
  let cityMenuIndex = 0;

  function ensureCityMenu() {
    if (cityMenu) return cityMenu;
    cityMenu = document.createElement('div');
    cityMenu.className = 'city-menu';
    cityMenu.hidden = true;
    cityMenu.addEventListener('mousedown', (e) => e.preventDefault());
    cityMenu.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-city]');
      if (!btn || !cityMenuInput) return;
      chooseCity(cityMenuInput, btn.dataset.city);
    });
    document.body.appendChild(cityMenu);
    return cityMenu;
  }

  function hideCityMenu() {
    if (cityMenu) cityMenu.hidden = true;
    cityMenuInput = null;
  }

  function chooseCity(input, city) {
    input.value = city;
    hideCityMenu();
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function showCityMenu(input) {
    const menu = ensureCityMenu();
    cityMenuInput = input;
    cityMenuIndex = 0;
    const hits = cityChoices(input.value);
    menu.innerHTML = hits.length
      ? hits.map((c, i) => `<button type="button" class="${i === 0 ? 'is-on' : ''}" data-city="${esc(c)}">${esc(c)}</button>`).join('')
      : '<p class="city-menu-empty">لا توجد مدينة</p>';
    const r = input.getBoundingClientRect();
    const width = Math.max(r.width, 200);
    menu.hidden = false;
    menu.style.width = `${width}px`;
    const h = menu.offsetHeight || 220;
    const below = r.bottom + 4;
    const top = (below + h > window.innerHeight - 8 && r.top - h - 4 > 8) ? r.top - h - 4 : below;
    menu.style.top = `${top}px`;
    menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - width - 8))}px`;
  }

  function settleCityInput(el, saved) {
    const match = exactCity(el.value);
    if (match) {
      el.value = match;
      return match;
    }
    el.value = saved || '';
    return '';
  }

  document.addEventListener('focusin', (e) => {
    if (e.target.classList && e.target.classList.contains('city-find')) showCityMenu(e.target);
  });
  document.addEventListener('input', (e) => {
    if (e.target.classList && e.target.classList.contains('city-find')) showCityMenu(e.target);
  });
  document.addEventListener('keydown', (e) => {
    if (!cityMenuInput || e.target !== cityMenuInput || !cityMenu || cityMenu.hidden) return;
    const buttons = [...cityMenu.querySelectorAll('button')];
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      if (!buttons.length) return;
      cityMenuIndex = e.key === 'ArrowDown'
        ? Math.min(buttons.length - 1, cityMenuIndex + 1)
        : Math.max(0, cityMenuIndex - 1);
      buttons.forEach((b, i) => b.classList.toggle('is-on', i === cityMenuIndex));
      buttons[cityMenuIndex].scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      const btn = buttons[cityMenuIndex];
      if (btn) chooseCity(cityMenuInput, btn.dataset.city);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      hideCityMenu();
    }
  }, true);
  document.addEventListener('focusout', (e) => {
    if (!e.target.classList || !e.target.classList.contains('city-find')) return;
    setTimeout(() => {
      if (document.activeElement !== e.target) hideCityMenu();
    }, 150);
  });

  /** Pending entry edits — survive refresh/logout until the server acknowledges them */
  const pendingOps = new Map();
  const saveTimers = new Map();
  let flushInFlight = null;

  function pendKey(vin, field) {
    return `${vin}::${field}`;
  }

  function draftStorageKey() {
    return `dt_xform_ops_draft_${state.user ? state.user.id : 'anon'}`;
  }

  function persistDrafts() {
    if (!state.user) return;
    const obj = {};
    pendingOps.forEach((v, k) => {
      obj[k] = { vin: v.vin, field: v.field, value: v.value };
    });
    try {
      localStorage.setItem(draftStorageKey(), JSON.stringify(obj));
    } catch {
      /* ignore quota */
    }
  }

  function loadDrafts() {
    pendingOps.clear();
    if (!state.user) return;
    try {
      const raw = JSON.parse(localStorage.getItem(draftStorageKey()) || '{}');
      Object.entries(raw).forEach(([k, v]) => {
        if (v && v.vin && v.field != null) {
          pendingOps.set(k, { vin: v.vin, field: v.field, value: v.value == null ? '' : String(v.value) });
        }
      });
    } catch {
      pendingOps.clear();
    }
  }

  function markPending(vin, field, value) {
    const key = pendKey(vin, field);
    pendingOps.set(key, { vin, field, value: value == null ? '' : String(value) });
    if (state.rowIndex[vin] && state.rowIndex[vin].ops) {
      state.rowIndex[vin].ops[field] = pendingOps.get(key).value;
      if (state.rowIndex[vin].ops.updatedAt !== undefined) {
        state.rowIndex[vin].ops.updatedAt = new Date().toISOString();
      }
    }
    persistDrafts();
  }

  function applyPendingToRows(rows) {
    (rows || []).forEach((r) => {
      if (!r || !r.ops) return;
      pendingOps.forEach((p) => {
        if (p.vin === r.vin) r.ops[p.field] = p.value;
      });
    });
    return rows;
  }

  function hasPendingEdits() {
    return pendingOps.size > 0;
  }

  function showSaveToast(field, ok) {
    const toast = (state.view === 'live' ? $('#live-save-toast') : $('#my-save-toast'));
    const label = FIELD_LABELS[field] || field || '';
    if (toast) {
      toast.hidden = false;
      toast.classList.toggle('is-error', ok === 'error');
      if (ok === true) toast.textContent = `Saved ✓ ${label}`;
      else if (ok === 'error') toast.textContent = `Could not save ${label}`;
      else toast.textContent = `Saving… ${label}`;
      clearTimeout(toast._fade);
      if (ok === true || ok === 'error') {
        toast._fade = setTimeout(() => { toast.hidden = true; toast.classList.remove('is-error'); }, 2000);
      }
    }
    if (ok === true) appToast(`Saved ✓ ${label}`, 'ok');
    if (ok === 'error') appToast(`Could not save ${label}`, 'bad');
  }

  async function pushOpsPatch(vin, field, value, { keepalive = false } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    const token = getToken();
    if (token) headers['X-Delivery-Transform-Token'] = token;
    const res = await fetch(`/api/delivery-transformation/vehicles/${encodeURIComponent(vin)}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ [field]: value }),
      keepalive: !!keepalive,
    });
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json().catch(() => null) : null;
    if (!res.ok) throw new Error((data && data.error) || res.statusText || 'Save failed');
    return data;
  }

  async function commitPending(vin, field, value, el) {
    const key = pendKey(vin, field);
    markPending(vin, field, value);
    if (el) {
      el.classList.add('is-saving');
      el.classList.remove('is-saved');
    }
    showSaveToast(field, false);
    try {
      await pushOpsPatch(vin, field, value);
      const cur = pendingOps.get(key);
      if (cur && String(cur.value) === String(value)) {
        pendingOps.delete(key);
        persistDrafts();
      }
      if (el) {
        el.classList.remove('is-saving');
        el.classList.add('is-saved');
        setTimeout(() => el.classList.remove('is-saved'), 1200);
      }
      if (field === 'opsStatus' && el) {
        const tr = el.closest('tr');
        if (tr) {
          tr.className = tr.className.split(' ').filter((c) => !c.startsWith('row-status-')).join(' ');
          const cls = statusRowClass(value);
          if (cls) tr.classList.add(cls);
        }
      }
      showSaveToast(field, true);
      if (field === 'guestCenter') loadAppointmentBadge().catch(() => {});
      // Invalidate fingerprint so next poll picks up server truth without wiping now
      state.liveFingerprint = '';
    } catch (err) {
      if (el) el.classList.remove('is-saving');
      showSaveToast(field, 'error');
      throw err;
    }
  }

  function savedOpsValue(vin, field) {
    const row = state.rowIndex[vin];
    if (!row || !row.ops || row.ops[field] == null) return '';
    return String(row.ops[field]);
  }

  /** Blank input must not replace a value that is already on the VIN. */
  function wouldClearSaved(vin, field, value) {
    return !String(value || '').trim() && !!savedOpsValue(vin, field).trim();
  }

  function queueCellEdit(el, { immediate = false } = {}) {
    const vin = el.dataset.vin;
    const field = el.dataset.field;
    if (!vin || !field) return;
    const value = el.value;
    if (wouldClearSaved(vin, field, value)) return;
    markPending(vin, field, value);
    const key = pendKey(vin, field);
    if (saveTimers.has(key)) clearTimeout(saveTimers.get(key));
    const run = () => {
      saveTimers.delete(key);
      commitPending(vin, field, value, el).catch((err) => {
        alert(err.message || 'Save failed — your entry is kept locally until it syncs');
      });
    };
    if (immediate) run();
    else saveTimers.set(key, setTimeout(run, 350));
  }

  async function flushPendingOps({ keepalive = false } = {}) {
    if (flushInFlight && !keepalive) return flushInFlight;
    // Capture in-progress inputs before leaving. Never persist a blank الناقل.
    $$('.cell-edit').forEach((el) => {
      if (!el.dataset.vin || !el.dataset.field) return;
      if (wouldClearSaved(el.dataset.vin, el.dataset.field, el.value)) return;
      markPending(el.dataset.vin, el.dataset.field, el.value);
    });
    if (state._drawerVin) {
      $$('#vin-drawer [data-ops]').forEach((el) => {
        if (!el.dataset.ops) return;
        if (wouldClearSaved(state._drawerVin, el.dataset.ops, el.value)) return;
        markPending(state._drawerVin, el.dataset.ops, el.value);
      });
    }
    saveTimers.forEach((t) => clearTimeout(t));
    saveTimers.clear();
    const items = [...pendingOps.values()];
    if (!items.length) return;

    if (keepalive) {
      persistDrafts();
      const token = getToken();
      items.forEach((item) => {
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['X-Delivery-Transform-Token'] = token;
        try {
          fetch(`/api/delivery-transformation/vehicles/${encodeURIComponent(item.vin)}`, {
            method: 'PATCH',
            headers,
            body: JSON.stringify({ [item.field]: item.value }),
            keepalive: true,
          });
        } catch {
          /* drafts remain in localStorage */
        }
      });
      return;
    }

    flushInFlight = (async () => {
      for (const item of items) {
        try {
          await pushOpsPatch(item.vin, item.field, item.value);
          const key = pendKey(item.vin, item.field);
          const cur = pendingOps.get(key);
          if (cur && String(cur.value) === String(item.value)) {
            pendingOps.delete(key);
          }
        } catch (err) {
          console.error('[entry save]', err.message || err);
        }
      }
      persistDrafts();
      flushInFlight = null;
    })();
    return flushInFlight;
  }

  function bindEditableCells(tableEl) {
    $$('.choice-lock', tableEl).forEach(bindChoiceLock);
    $$('.cell-edit', tableEl).forEach((el) => {
      if (stickyField(el.dataset.field)) {
        el.addEventListener('change', () => {
          const value = String(el.value || '').trim();
          if (!value) return;
          const field = el.dataset.field;
          commitPending(el.dataset.vin, field, value, el).then(() => {
            if (el.isConnected) lockChoiceEl(el, field, value);
          }).catch(() => {});
        });
        return;
      }
      if (el.classList.contains('city-find')) {
        el.addEventListener('change', () => queueCellEdit(el, { immediate: true }));
        el.addEventListener('blur', () => {
          const match = settleCityInput(el, savedOpsValue(el.dataset.vin, el.dataset.field));
          if (match) queueCellEdit(el, { immediate: true });
        });
        return;
      }
      const tag = (el.tagName || '').toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      const isSelect = tag === 'select';
      const isInstant = isSelect || type === 'date' || type === 'checkbox';
      el.addEventListener('change', () => queueCellEdit(el, { immediate: true }));
      if (!isInstant) {
        el.addEventListener('input', () => queueCellEdit(el, { immediate: false }));
      }
      el.addEventListener('blur', () => queueCellEdit(el, { immediate: true }));
    });
  }

  // ——— Nav / views ———
  function navItems() {
    if (limitedSheet()) {
      return [
        { id: 'coordinator-report', label: 'Report' },
        { id: 'live', label: 'Live Sheet' },
        ...(state.user && state.user.canCoordinate ? [{ id: 'delivery-notes', label: 'Delivery notes' }] : []),
      ];
    }
    return [
      { id: 'dashboard', label: 'Dashboard' },
      { id: 'live', label: 'Live Sheet' },
      ...(state.user && (state.user.id === 'hanouf' || state.user.id === 'rasha') ? [{ id: 'mine', label: 'My VINs' }] : []),
      { id: 'my', label: isManager() ? 'All VINs' : 'My VINs' },
      ...(canUploadSalesRaw() ? [{
        id: 'assignment',
        label: `Assignment${state.meta && state.meta.pendingAssignments ? ` (${state.meta.pendingAssignments})` : ''}`,
      }] : []),
      ...(isManager() ? [
        { id: 'targets', label: 'Team Targets' },
        { id: 'upload', label: 'Upload VINs' },
      ] : []),
      ...(canUploadSalesRaw() ? [{ id: 'sales-raw', label: 'Sales Raw' }] : []),
      ...(canManageAppointments() ? [{
        id: 'appointment',
        label: (state.appointmentOpen || state.appointmentDue)
          ? `Appointment (${(state.appointmentOpen || 0) + (state.appointmentDue || 0)})`
          : 'Appointment',
      }] : []),
      ...(canChangePasswords() ? [{ id: 'passwords', label: 'Passwords' }] : []),
    ];
  }

  function navIcon(id) {
    const p = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
    const map = {
      dashboard: p('M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z'),
      live: p('M4 6h16v12H4zM8 10h8M8 14h5'),
      'coordinator-report': p('M5 19V9M12 19V5M19 19v-7'),
      'delivery-notes': p('M7 8V4h10v4M6 17H4v-7h16v7h-2M7 14h10v6H7z'),
      mine: p('M12 12a4 4 0 1 0-4-4 4 4 0 0 0 4 4zM6 20a6 6 0 0 1 12 0'),
      my: p('M4 6h16M4 12h16M4 18h10'),
      assignment: p('M12 3l8 4v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z'),
      targets: p('M12 3a9 9 0 1 0 9 9h-3a6 6 0 1 1-6-6zM12 8v4l3 2'),
      upload: p('M12 4v12M7 9l5-5 5 5M4 20h16'),
      'sales-raw': p('M5 4h14v16H5zM8 8h8M8 12h8M8 16h5'),
      passwords: p('M8 11V8a4 4 0 0 1 8 0v3M7 11h10v9H7z'),
      appointment: p('M7 4v3M17 4v3M5 8h14v12H5zM9 13h6'),
    };
    return map[id] || p('M5 12h14');
  }

  function renderNav() {
    const nav = $('#side-nav');
    const items = navItems();
    const groups = [
      { label: 'Overview', ids: ['dashboard'] },
      { label: 'Work', ids: ['live', 'coordinator-report', 'delivery-notes', 'mine', 'my'] },
      { label: 'Manage', ids: ['assignment', 'targets'] },
      { label: 'Data', ids: ['upload', 'sales-raw', 'passwords', 'appointment'] },
    ];
    nav.innerHTML = groups.map((g) => {
      const rows = items.filter((i) => g.ids.includes(i.id));
      if (!rows.length) return '';
      return `<p class="sec">${g.label}</p>${rows.map((i) =>
        `<button type="button" data-view="${i.id}" class="${state.view === i.id ? 'active' : ''}">${navIcon(i.id)}<span>${esc(i.label)}</span></button>`
      ).join('')}`;
    }).join('');
    $$('#side-nav button[data-view]').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
    $('#side-name').textContent = state.user.name;
    $('#side-role').textContent = displayRole();
    const av = $('#side-user-avatar');
    if (av) av.textContent = initialsOf(state.user.name);
  }

  function stopLivePoll() {
    if (state.liveTimer) {
      clearInterval(state.liveTimer);
      state.liveTimer = null;
    }
  }

  let liveEvents = null;
  let livePushTimer = null;
  let liveEventsOn = false;

  function paintPushedOps(note) {
    const ops = note && note.ops;
    if (!ops) return;
    [note.id, note.vin].filter(Boolean).forEach((key) => {
      const row = state.rowIndex[key];
      if (row && row.ops) Object.assign(row.ops, ops);
    });
    const keys = [note.id, note.vin].filter(Boolean);
    const sel = keys.map((key) => `#live-table tbody tr[data-vin="${CSS.escape(key)}"], #my-table tbody tr[data-vin="${CSS.escape(key)}"]`).join(', ');
    if (!sel) return;
    document.querySelectorAll(sel).forEach((tr) => {
      const row = state.rowIndex[tr.dataset.vin] || state.rowIndex[note.id] || state.rowIndex[note.vin];
      if (!row) return;
      const vin = tr.dataset.vin;
      const paint = (col, html) => {
        const td = tr.querySelector(`td.col-${col}`);
        if (!td || td.contains(document.activeElement)) return;
        td.innerHTML = html;
        bindEditableCells(td);
      };
      if ('carrier' in ops || 'carrierChangedFrom' in ops) {
        paint('carrier', (canEditSheetField(row, 'carrier')
          ? editableControl(vin, 'carrier', 'carrier', row.ops.carrier)
          : readOnlyValue('carrier', row.ops.carrier)) + carrierChangeNote(row.ops));
      }
      if ('transferCity' in ops) {
        paint('city', canEditSheetField(row, 'transferCity')
          ? editableControl(vin, 'transferCity', 'city', row.ops.transferCity)
          : readOnlyValue('city', row.ops.transferCity));
      }
      if ('opsStatus' in ops) {
        paint('status', canEditSheetField(row, 'opsStatus')
          ? editableControl(vin, 'opsStatus', 'status', row.ops.opsStatus)
          : readOnlyValue('status', row.ops.opsStatus));
        tr.className = tr.className.split(' ').filter((c) => !c.startsWith('row-status-')).join(' ');
        const cls = statusRowClass(row.ops.opsStatus);
        if (cls) tr.classList.add(cls);
      }
      if ('notes' in ops || 'noteChangedFrom' in ops) {
        paint('notes', (canEditSheetField(row, 'notes')
          ? editableControl(vin, 'notes', 'notes', row.ops.notes)
          : readOnlyValue('notes', row.ops.notes)) + noteChangeNote(row.ops));
      }
      if ('assignedEmployeeName' in ops) {
        const td = tr.querySelector('td.col-employee');
        if (td && !td.contains(document.activeElement)) td.innerHTML = `<b>${esc(na(row.ops.assignedEmployeeName))}</b>`;
      }
      const updated = tr.querySelector('td.col-updated');
      if (updated && row.ops.updatedAt) updated.textContent = formatLocal(row.ops.updatedAt) || '—';
      const by = tr.querySelector('td.col-by');
      if (by && row.ops.updatedBy) by.textContent = row.ops.updatedBy;
      tr.dataset.opsSig = '';
    });
  }

  /** Any save on the sheet pushes here, so الناقل and the schedule show up for everyone at once. */
  function startLiveEvents() {
    if (!liveEventsOn || liveEvents || typeof EventSource === 'undefined') return;
    const token = getToken();
    if (!token) return;
    liveEvents = new EventSource(`${window.DTX.API}/live-events?token=${encodeURIComponent(token)}`);
    liveEvents.addEventListener('change', (ev) => {
      let detail = {};
      try { detail = JSON.parse(ev.data || '{}'); } catch (_) { detail = {}; }
      (detail.notes || []).forEach(paintPushedOps);
      if (document.hidden) return;
      clearTimeout(livePushTimer);
      livePushTimer = setTimeout(() => {
        state.liveRev = '';
        refreshViewSilent().catch(() => {});
      }, 500);
    });
    liveEvents.addEventListener('error', () => {
      if (!liveEvents || liveEvents.readyState !== EventSource.CLOSED) return;
      liveEvents.close();
      liveEvents = null;
      if (liveEventsOn) setTimeout(() => startLiveEvents(), 2000);
    });
  }

  function stopLiveEvents() {
    liveEventsOn = false;
    if (liveEvents) {
      liveEvents.close();
      liveEvents = null;
    }
    clearTimeout(livePushTimer);
  }

  function startLivePoll() {
    stopLivePoll();
    const ms = (state.view === 'live' || state.view === 'my' || state.view === 'mine' || state.view === 'appointment') ? 3000 : 8000;
    state.liveTimer = setInterval(() => {
      if (document.hidden || state.liveInFlight) return;
      refreshViewSilent().catch(() => {});
    }, ms);
  }

  function refreshViewSilent() {
    if (state.view === 'live') return loadLiveSheet({ silent: true });
    if (state.view === 'coordinator-report') return loadCoordinatorReport();
    if (state.view === 'dashboard') return loadDashboard();
    if (state.view === 'my' || state.view === 'mine') return loadMy({ silent: true });
    if (state.view === 'appointment') return loadAppointments({ silent: true });
    return Promise.resolve();
  }

  /** coordinator.html keeps its own sign-in, so hand this session over before opening it. */
  function openCoordinatorPage(params = {}) {
    try {
      localStorage.setItem('dt_xform_coordinator_token', getToken() || '');
      localStorage.setItem('dt_xform_coordinator_user', JSON.stringify(getUser() || null));
    } catch (_) { /* ignore */ }
    const qs = new URLSearchParams(params).toString();
    window.open(`coordinator.html${qs ? `?${qs}` : ''}`, '_blank');
  }

  function setView(view) {
    if (view === 'delivery-notes') {
      openCoordinatorPage({ view: 'prints' });
      return;
    }
    if (limitedSheet() && view !== 'live' && view !== 'coordinator-report') view = 'live';
    state.view = view;
    stopLivePoll();
    const panel = view === 'mine' ? 'my' : view;
    $$('.panel').forEach((p) => p.classList.toggle('active', p.id === `panel-${panel}`));
    renderNav();
    const titles = {
      dashboard: ['Dashboard', 'Delivery Control Tower'],
      live: ['Live Sheet', 'All teammates’ schedules · Sales Type (cash / bank)'],
      'coordinator-report': ['Report', 'Click a chart to filter the VINs, or open that slice on the Live Sheet'],
      mine: ['My VINs', 'VIN numbers assigned to you'],
      passwords: ['Passwords', 'Set the sign-in password for any user'],
      my: isManager()
        ? ['All VINs', 'Every VIN · edit · hand over to an employee']
        : ['My VINs', 'Your schedule · edit your work'],
      assignment: ['Assignment', 'Proforma Date filled · Invoice Date empty · الغاء changes are reviewed, then assigned the same way'],
      targets: ['Team Targets', 'Each employee · VINs by sales type · total · target · Ach%'],
      upload: ['Upload VINs', `Delivery sheet · ${state.meta.currentMonth || 'this month'} and ${state.meta.previousMonth || 'last month'} proformas are all uploaded`],
      'sales-raw': ['Sales Raw', 'Updates filled cells · a VIN missing from the next file is deleted · الغاء stays when the details match'],
      appointment: ['Appointment', 'Guest Exp = Yes · set date, time, and a timer for everyone'],
    };
    const t = titles[view] || ['Delivery Transformation', ''];
    $('#page-title').textContent = t[0];
    $('#page-sub').textContent = t[1];
    refreshView();
    startLivePoll();
  }

  const coordReport = {
    rows: [],
    prints: [],
    live: null,
    totals: {},
    month: '',
    filter: { companies: [], city: '', who: '', bucket: '', q: '' },
    memoFrom: '',
    memoTo: '',
    allPrints: null,
  };

  /** Saudi calendar day of a print stamp, e.g. "2026-12-10". */
  function printDay(at) {
    const s = String(at || '').trim();
    if (!s) return '';
    if (/^\d{4}-\d{2}-\d{2}$/.test(s) || /\+03:00$/.test(s)) return s.slice(0, 10);
    const d = new Date(s);
    if (Number.isNaN(d.getTime())) return s.slice(0, 10);
    return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' });
  }

  const saudiDayOffset = (days) => new Date(Date.now() + days * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Riyadh' });

  function memoRange() {
    let { memoFrom: from, memoTo: to } = coordReport;
    if (from && to && from > to) [from, to] = [to, from];
    return { from, to };
  }

  async function setMemoRange(from, to) {
    coordReport.memoFrom = from || '';
    coordReport.memoTo = to || '';
    if ($('#coord-memo-from')) $('#coord-memo-from').value = coordReport.memoFrom;
    if ($('#coord-memo-to')) $('#coord-memo-to').value = coordReport.memoTo;
    if ((from || to) && !coordReport.allPrints) {
      const data = await api('/prints');
      coordReport.allPrints = ((data && data.prints) || []).filter((print) => print && print.kind !== 'warehouse');
    }
    renderCoordinatorReport();
  }

  const compactVin = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

  /** Plain text match, plus a VIN match that ignores spaces, dashes, and case. */
  function reportMatch(q, vins, words) {
    if (!q) return true;
    const low = q.toLowerCase();
    const cq = compactVin(q);
    if (cq.length >= 3 && vins.some((v) => compactVin(v).includes(cq))) return true;
    return [...vins, ...words].join(' ').toLowerCase().includes(low);
  }

  function companyOn(name) {
    const list = coordReport.filter.companies;
    return !list.length || list.includes(String(name || '').trim() || '—');
  }

  function renderCompanyChips() {
    const host = $('#coord-report-companies');
    if (!host) return;
    const counts = new Map();
    const keyOf = (name) => String(name || '').trim() || '—';
    coordReport.rows.forEach((row) => counts.set(keyOf(row.company), (counts.get(keyOf(row.company)) || 0) + 1));
    coordReport.prints.forEach((print) => { if (!counts.has(keyOf(print.company))) counts.set(keyOf(print.company), 0); });
    const names = [...counts.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]), 'ar'));
    const on = coordReport.filter.companies;
    host.innerHTML = `<button type="button" class="company-chip${on.length ? '' : ' is-on'}" data-company-all>All companies <b>${esc(coordReport.rows.length)}</b></button>${names.map(([name, n]) => `<button type="button" class="company-chip${on.includes(name) ? ' is-on' : ''}" data-company="${esc(name)}" aria-pressed="${on.includes(name)}">${esc(name)} <b>${esc(n)}</b></button>`).join('')}`;
  }

  function toggleCompany(name) {
    const list = coordReport.filter.companies;
    const at = list.indexOf(name);
    if (at >= 0) list.splice(at, 1);
    else list.push(name);
  }

  function hlVin(vin, q) {
    const cq = compactVin(q);
    const v = String(vin || '');
    const at = cq.length >= 3 ? v.toUpperCase().indexOf(cq) : -1;
    if (at < 0) return esc(v);
    return `${esc(v.slice(0, at))}<mark>${esc(v.slice(at, at + cq.length))}</mark>${esc(v.slice(at + cq.length))}`;
  }

  let finderIndex = -1;

  function finderHits(q) {
    const cq = compactVin(q);
    if (cq.length < 3) return [];
    const seen = new Map();
    const add = (vin, company, status, where) => {
      const key = compactVin(vin);
      if (!key || !key.includes(cq)) return;
      const hit = seen.get(key) || { vin: String(vin).trim(), company: '', status: '', where: [] };
      if (!hit.company && company) hit.company = company;
      if (!hit.status && status) hit.status = status;
      if (!hit.where.includes(where)) hit.where.push(where);
      seen.set(key, hit);
    };
    ((coordReport.live && coordReport.live.rows) || []).forEach((row) => add(row.vin, row.ops && row.ops.carrier, row.ops && row.ops.opsStatus, 'Live Sheet'));
    coordReport.rows.forEach((row) => add(row.vin, row.company, '', 'Report'));
    coordReport.prints.forEach((print) => (print.vins || []).forEach((v) => add((v && v.vin) || v, print.company, '', `Memo ${print.invoiceNumber || ''}`.trim())));
    const hits = [...seen.values()]
      .sort((a, b) => (compactVin(a.vin).startsWith(cq) ? 0 : 1) - (compactVin(b.vin).startsWith(cq) ? 0 : 1) || a.vin.localeCompare(b.vin))
      .slice(0, 8);
    if (!hits.length && cq.length >= 11) hits.push({ vin: cq, company: '', status: '', where: ['Look up on the server'] });
    return hits;
  }

  function renderFinder() {
    const input = $('#coord-report-q');
    const pop = $('#coord-report-hits');
    if (!input || !pop) return;
    const q = input.value.trim();
    const hits = finderHits(q);
    if (finderIndex >= hits.length) finderIndex = hits.length - 1;
    pop.hidden = !hits.length;
    input.setAttribute('aria-expanded', hits.length ? 'true' : 'false');
    pop.innerHTML = hits.map((hit, i) => `<button type="button" role="option" class="vin-hit${i === finderIndex ? ' is-active' : ''}" data-finder-vin="${esc(hit.vin)}" aria-selected="${i === finderIndex}">
      <span class="vin-hit-vin">${hlVin(hit.vin, q)}</span>
      <span class="vin-hit-meta">${esc([hit.status, hit.company].filter(Boolean).join(' · ') || '—')}</span>
      <span class="vin-hit-where">${esc(hit.where.join(' · '))}</span>
    </button>`).join('');
  }

  function closeFinder() {
    const pop = $('#coord-report-hits');
    if (pop) pop.hidden = true;
    finderIndex = -1;
    const input = $('#coord-report-q');
    if (input) input.setAttribute('aria-expanded', 'false');
  }

  function reportTally(rows, pick) {
    const map = new Map();
    rows.forEach((row) => {
      const key = String(pick(row) || '').trim() || '—';
      map.set(key, (map.get(key) || 0) + 1);
    });
    return [...map.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0]), 'ar'));
  }

  function reportBars(host, pairs, active, kind, live) {
    if (!host) return;
    const max = Math.max(1, ...pairs.map((pair) => pair[1]));
    const isOn = (label) => (Array.isArray(active) ? active.includes(label) : active && active === label);
    host.innerHTML = pairs.slice(0, 8).map(([label, count]) => `<button type="button" class="bar-chart-row${isOn(label) ? ' is-on' : ''}" data-report-kind="${esc(kind)}" data-report-value="${esc(label)}"${live ? ' data-report-live="1"' : ''}>
      <span class="bar-chart-label">${esc(label)}</span>
      <span class="bar-chart-track"><span class="bar-chart-fill saeed-fill" style="width:${Math.max(4, Math.round((count / max) * 100))}%"></span></span>
      <b class="bar-chart-count">${esc(count)}</b>
    </button>`).join('') || '<p class="hint">Nothing in this month.</p>';
  }

  function filteredReportRows() {
    const f = coordReport.filter;
    return coordReport.rows.filter((row) => {
      if (!companyOn(row.company)) return false;
      if (f.city && (row.city || '—') !== f.city) return false;
      if (f.who && (row.printedBy || '—') !== f.who) return false;
      if (f.bucket && row.bucket !== f.bucket) return false;
      return reportMatch(f.q, [row.vin], [row.company, row.city, row.printedBy, row.status, row.bucket]);
    });
  }

  function renderCoordinatorReport() {
    const totals = coordReport.totals || {};
    const month = coordReport.month || 'This month';
    const meta = $('#coord-report-meta');
    if (meta) {
      meta.textContent = `${month} · ${totals.totalUniqueVins || 0} assigned · ${totals.completedVins || 0} sold · ${totals.pendingVins || 0} still open · avg ${totals.averageDaysToSales == null ? '—' : totals.averageDaysToSales} days`;
    }
    const kpis = $('#coord-report-kpis');
    if (kpis) {
      const liveTotal = coordReport.live && coordReport.live.total;
      kpis.innerHTML = [
        ['Assigned', totals.totalUniqueVins || 0, ''],
        ['Sold', totals.completedVins || 0, 'ok'],
        ['Still open', totals.pendingVins || 0, 'warn'],
        ['Avg days', totals.averageDaysToSales == null ? '—' : totals.averageDaysToSales, 'info'],
        ['Memos', coordReport.prints.length, ''],
        ['Live Sheet', liveTotal == null ? '—' : liveTotal, 'info'],
      ].map(([label, value, cls]) => kpiHtml(label, value, cls)).join('');
    }
    const f = coordReport.filter;
    const actions = $('#coord-report-actions');
    if (actions) actions.hidden = !canEditCityCarrier();
    renderCompanyChips();
    reportBars($('#coord-chart-company'), reportTally(coordReport.rows, (row) => row.company), f.companies, 'company');
    reportBars($('#coord-chart-city'), reportTally(coordReport.rows, (row) => row.city), f.city, 'city');
    reportBars($('#coord-chart-who'), reportTally(coordReport.rows, (row) => row.printedBy), f.who, 'who');
    const days = $('#coord-chart-days');
    if (days) {
      const dist = coordReport.days || [];
      const sold = dist.reduce((sum, bucket) => sum + (Number(bucket.count) || 0), 0);
      let cursor = 0;
      const stops = sold ? dist.map((bucket) => {
        const start = cursor;
        cursor += ((Number(bucket.count) || 0) / sold) * 100;
        return `${bucket.color || '#94a3b8'} ${start}% ${cursor}%`;
      }).join(', ') : '#e5e7eb 0% 100%';
      days.innerHTML = `<div class="saeed-donut" style="background:conic-gradient(${stops})"><span>${sold}<small>sold</small></span></div>
        <div class="saeed-day-list">${dist.map((bucket) => `<button type="button" class="saeed-day${f.bucket === bucket.label ? ' is-on' : ''}" data-report-kind="bucket" data-report-value="${esc(bucket.label)}">
          <i style="background:${esc(bucket.color || '#94a3b8')}"></i>${esc(bucket.label)} <b>${esc(bucket.count || 0)}</b>
        </button>`).join('')}</div>`;
    }
    const liveRows = (coordReport.live && coordReport.live.rows) || [];
    reportBars($('#coord-chart-status'), reportTally(liveRows, (row) => row.ops && row.ops.opsStatus), '', 'status', true);
    reportBars($('#coord-chart-carrier'), reportTally(liveRows, (row) => row.ops && row.ops.carrier), '', 'carrier', true);
    const shown = filteredReportRows();
    const title = $('#coord-detail-title');
    if (title) title.textContent = shown.length === coordReport.rows.length ? 'VINs in this report' : 'Filtered VINs';
    const detailMeta = $('#coord-detail-meta');
    if (detailMeta) {
      const bits = [f.companies.join(' + '), f.city, f.who, f.bucket, f.q].filter(Boolean);
      detailMeta.textContent = bits.length
        ? `Showing ${shown.length} of ${coordReport.rows.length} · ${bits.join(' · ')}. Click a VIN to open it.`
        : `Showing ${shown.length} VINs. Click a chart to filter. Click a VIN to open it.`;
    }
    const detail = $('#coord-detail-body');
    if (detail) {
      const statusLabel = { SOLD: 'Sold', PENDING: 'Open', DATA_QUALITY: 'Check' };
      detail.innerHTML = shown.slice(0, 200).map((row) => `<tr>
        <td><button type="button" class="vin-link" data-report-vin="${esc(row.vin)}">${esc(row.vin)}</button></td>
        <td>${esc(row.company || '—')}</td>
        <td>${esc(row.city || '—')}</td>
        <td>${esc(row.printedBy || '—')}</td>
        <td>${esc(statusLabel[row.status] || row.status || '—')}</td>
        <td class="num">${row.daysToSales == null ? '—' : esc(row.daysToSales)}</td>
        <td>${esc(row.assignmentDate || '—')}</td>
      </tr>`).join('') || '<tr><td colspan="7">No VINs match this filter.</td></tr>';
      if (shown.length > 200) {
        detail.insertAdjacentHTML('beforeend', `<tr><td colspan="7">Showing the first 200 of ${shown.length}.</td></tr>`);
      }
    }
    const memos = $('#coord-memo-body');
    if (memos) {
      const range = memoRange();
      const ranged = !!(range.from || range.to);
      const source = ranged && coordReport.allPrints ? coordReport.allPrints : coordReport.prints;
      const rows = source.filter((print) => {
        if (ranged) {
          const day = printDay(print.at);
          if (range.from && (!day || day < range.from)) return false;
          if (range.to && (!day || day > range.to)) return false;
        }
        if (!companyOn(print.company)) return false;
        if (f.city && (print.city || '—') !== f.city) return false;
        if (f.who && (print.printedBy || '—') !== f.who) return false;
        return reportMatch(f.q, (print.vins || []).map((v) => (v && v.vin) || v), [print.invoiceNumber, print.printedBy, print.editedBy, print.company, print.city]);
      });
      const canReprint = !!(state.user && state.user.canCoordinate);
      memos.innerHTML = rows.map((print) => `<tr class="${print.supersededBy ? 'is-old-memo' : ''}">
        <td>${esc(print.invoiceNumber || '')}${print.editedFrom ? `<div class="memo-rev">Edit ${esc(print.revision || 2)} · ${esc(print.editedBy || '')}</div>` : print.supersededBy ? '<div class="memo-rev">Original · replaced</div>' : ''}</td>
        <td>${esc(print.printedBy || '')}</td>
        <td>${esc(print.company || '')}</td>
        <td>${esc(print.city || '')}</td>
        <td class="num">${Array.isArray(print.vins) ? print.vins.length : 0}</td>
        <td>${esc(String(print.editedAt || print.at || '').replace('T', ' ').slice(0, 16))}</td>
        ${canReprint ? `<td><button type="button" class="btn btn-sm" data-open-print="${esc(print.id)}">Edit &amp; reprint</button></td>` : ''}
      </tr>`).join('') || `<tr><td colspan="${canReprint ? 7 : 6}">No memos match this filter.</td></tr>`;
      const head = $('#coord-memo-action-head');
      if (head) head.hidden = !canReprint;
      const memoCount = $('#coord-memo-count');
      if (memoCount) {
        const span = range.from && range.to && range.from === range.to ? range.from
          : ranged ? `${range.from || '…'} → ${range.to || '…'}` : (coordReport.month || 'this month');
        memoCount.textContent = `${rows.length} memo${rows.length === 1 ? '' : 's'} · ${span}`;
      }
      const today = saudiDayOffset(0);
      const yesterday = saudiDayOffset(-1);
      const activeRange = !ranged ? 'clear'
        : range.from === today && range.to === today ? 'today'
          : range.from === yesterday && range.to === yesterday ? 'yesterday'
            : range.from === saudiDayOffset(-6) && range.to === today ? 'week' : '';
      $$('#coord-memo-dates [data-memo-range]').forEach((b) => b.classList.toggle('is-on', b.dataset.memoRange === activeRange));
    }
  }

  async function loadCoordinatorReport() {
    const month = (state.meta && state.meta.currentMonth) || '';
    coordReport.month = month;
    const qs = new URLSearchParams();
    if (month) qs.set('month', month);
    qs.set('debug', '1');
    const [perf, prints, live] = await Promise.all([
      api(`/company-performance?${qs.toString()}`),
      api(`/prints?month=${encodeURIComponent(month)}`),
      api(`/live-sheet${month ? `?month=${encodeURIComponent(month)}` : ''}`),
    ]);
    coordReport.rows = (perf && perf.debug) || [];
    coordReport.days = (perf && perf.daysDist) || [];
    coordReport.totals = (perf && perf.totals) || {};
    coordReport.prints = ((prints && prints.prints) || []).filter((print) => print && print.kind !== 'warehouse');
    coordReport.live = live && live.rows ? live : coordReport.live;
    coordReport.allPrints = null;
    if (coordReport.memoFrom || coordReport.memoTo) {
      await setMemoRange(coordReport.memoFrom, coordReport.memoTo);
      return;
    }
    renderCoordinatorReport();
  }

  async function refreshView() {
    try {
      if (state.view === 'dashboard') await loadDashboard();
      if (state.view === 'live') await loadLiveSheet();
      if (state.view === 'coordinator-report') await loadCoordinatorReport();
      if (state.view === 'my' || state.view === 'mine') await loadMy();
      if (state.view === 'targets') await loadTargets();
      if (state.view === 'assignment') await loadAssignment();
      if (state.view === 'upload' || state.view === 'sales-raw') await loadImportPanels();
      if (state.view === 'appointment') await loadAppointments();
      if (state.view === 'passwords') await loadPasswords();
    } catch (err) {
      console.error(err);
      alert(err.message || 'Failed to load');
    }
  }

  function filterList(v) {
    if (Array.isArray(v)) return v.map((x) => String(x || '').trim()).filter(Boolean);
    const s = String(v || '').trim();
    return s ? [s] : [];
  }

  async function fetchLive(params, rev) {
    const qs = new URLSearchParams();
    Object.entries(params || {}).forEach(([k, v]) => {
      const joined = Array.isArray(v) ? v.filter(Boolean).join(',') : v;
      if (joined) qs.set(k, joined);
    });
    if (rev) qs.set('rev', rev);
    const data = await api(`/live-sheet${qs.toString() ? `?${qs}` : ''}`);
    if (data && data.unchanged) return data;
    renderImports(data.imports);
    applyPendingToRows(data.rows || []);
    (data.rows || []).forEach((r) => { state.rowIndex[r.id || r.vin] = r; });
    rememberSelInfo(data.rows || []);
    return data;
  }

  // ——— Selected VINs (every user · kept in view while working) ———
  function selKey() {
    return `dt_xform_sel_${state.user ? state.user.id : ''}`;
  }

  function loadSelection() {
    try {
      const saved = JSON.parse(localStorage.getItem(selKey()) || '{}');
      state.selected = new Set(Array.isArray(saved.vins) ? saved.vins : []);
      state.selInfo = saved.info && typeof saved.info === 'object' ? saved.info : {};
    } catch {
      state.selected = new Set();
      state.selInfo = {};
    }
  }

  function saveSelection() {
    const info = {};
    state.selected.forEach((vin) => { if (state.selInfo[vin]) info[vin] = state.selInfo[vin]; });
    state.selInfo = info;
    localStorage.setItem(selKey(), JSON.stringify({ vins: [...state.selected], info }));
  }

  function rememberSelInfo(rows) {
    let touched = false;
    rows.forEach((r) => {
      if (!state.selected.has(r.vin)) return;
      state.selInfo[r.vin] = {
        product: r.raw.product || '',
        employee: r.ops.assignedEmployeeName || '',
        status: r.ops.opsStatus || '',
      };
      touched = true;
    });
    if (touched) saveSelection();
  }

  function setSelected(vin, on) {
    if (on) state.selected.add(vin);
    else state.selected.delete(vin);
    if (on && state.rowIndex[vin]) rememberSelInfo([state.rowIndex[vin]]);
    saveSelection();
    $$(`tr[data-vin="${CSS.escape(vin)}"]`).forEach((tr) => {
      tr.classList.toggle('selected', on);
      const cb = $('input.sel-check', tr);
      if (cb) cb.checked = on;
    });
    renderSelBars();
  }

  function renderSelBars() {
    ['#live-sel-bar', '#my-sel-bar'].forEach((sel) => {
      const el = $(sel);
      if (el) renderSelBar(el, sel === '#live-sel-bar');
    });
  }

  function renderSelBar(el, isLive) {
    const vins = [...state.selected];
    if (!el.dataset.wired) wireSelBar(el);
    if (!vins.length) {
      el.classList.remove('has-sel');
      el.innerHTML = limitedSheet()
        ? '<span class="hint">Tick a VIN to keep it here while you change its city or carrier.</span>'
        : '<span class="hint">Tick ☐ next to any VIN to keep it here while you work · then assign, unassign or remove it.</span>';
      return;
    }
    el.classList.add('has-sel');
    const away = new Set(((state.meta && state.meta.employees) || []).filter((e) => e.onVacation).map((e) => e.name));
    const others = employeeNames().filter((n) => n !== state.user.name);
    const assignBtn = (name, label, extra = '') => (away.has(name)
      ? `<button type="button" class="btn sel-assign ${extra}" disabled title="${esc(name)} is on vacation">${esc(label)} 🌴</button>`
      : `<button type="button" class="btn sel-assign ${extra}" data-emp="${esc(name)}">${esc(label)}</button>`);
    const owners = new Set(vins.map((vin) => (state.selInfo[vin] || {}).employee).filter(Boolean));
    const soleOwner = owners.size === 1 ? [...owners][0] : '';
    const meBtn = (state.user.role === 'employee' || state.user.role === 'hanouf') && state.user.name !== soleOwner
      ? assignBtn(state.user.name, '→ Me', 'me') : '';
    el.innerHTML = `
      <div class="sel-head">
        <strong>${vins.length}</strong> VIN(s) selected
        ${isLive ? `<label class="sel-only"><input type="checkbox" class="sel-only-cb" ${state.liveOnlySelected ? 'checked' : ''} /> Show only selected</label>` : ''}
        <button type="button" class="btn sel-clear">Clear</button>
      </div>
      <div class="sel-chips">${vins.map((vin) => {
        const i = state.selInfo[vin] || {};
        return `<span class="sel-chip">
          <button type="button" class="sel-open" data-vin="${esc(vin)}" title="Open">${esc(vin)}</button>
          <small>${esc(i.product || '')}${i.employee ? ` · ${esc(i.employee)}` : ' · unassigned'}${i.status ? ` · ${esc(i.status)}` : ''}</small>
          <button type="button" class="sel-x" data-vin="${esc(vin)}" title="Unselect">×</button>
        </span>`;
      }).join('')}</div>
      ${limitedSheet() ? '' : `<div class="sel-actions">
        <span class="lbl">Assign to:</span>
        ${isManager()
          ? '<button type="button" class="btn sel-assign sel-auto" data-emp="auto" title="Pick each employee with the admin auto-assign rules">⚡ Auto (rules)</button>'
          : ''}
        ${meBtn}
        ${others.filter((n) => n !== soleOwner).map((n) => assignBtn(n, `→ ${n}`)).join('')}
        <span class="sel-sep"></span>
        <button type="button" class="btn sel-unassign">Unassign</button>
        <button type="button" class="btn sel-remove">Remove from sheet</button>
      </div>`}`;
  }

  function wireSelBar(el) {
    el.dataset.wired = '1';
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.classList.contains('sel-open')) openVin(b.dataset.vin).catch((err) => alert(err.message));
      else if (b.classList.contains('sel-x')) setSelected(b.dataset.vin, false);
      else if (b.classList.contains('sel-clear')) clearSelection();
      else if (b.classList.contains('sel-assign')) selAction('assign', b.dataset.emp);
      else if (b.classList.contains('sel-unassign')) selAction('unassign');
      else if (b.classList.contains('sel-remove')) selAction('remove');
    });
    el.addEventListener('change', (e) => {
      if (!e.target.classList.contains('sel-only-cb')) return;
      state.liveOnlySelected = e.target.checked;
      state.liveFingerprint = '';
      loadLiveSheet().catch((err) => alert(err.message));
    });
  }

  function clearSelection() {
    state.selected = new Set();
    state.selInfo = {};
    state.liveOnlySelected = false;
    try { localStorage.removeItem(selKey()); } catch { /* ignore */ }
    $$('tr.selected').forEach((tr) => tr.classList.remove('selected'));
    $$('input.sel-check, input.sel-all').forEach((cb) => { cb.checked = false; });
    renderSelBars();
    state.liveFingerprint = '';
    refreshView();
  }

  async function selAction(kind, employee) {
    const vins = [...state.selected];
    if (!vins.length) return;
    const n = vins.length;
    const auto = kind === 'assign' && employee === 'auto';
    const ask = {
      assign: auto
        ? `Assign ${n} VIN(s) with the auto-assign rules?\nSales advisor rule first, then Hanouf for an unlisted advisor, then the even split by sales type.`
        : `Assign ${n} VIN(s) to ${employee}?`,
      unassign: `Unassign ${n} VIN(s)? They stay on the Live Sheet with no employee.`,
      remove: `Remove ${n} VIN(s) from the Live Sheet for everyone?\n\n${vins.join('\n')}`,
    }[kind];
    if (!confirm(ask)) return;
    try {
      const res = kind === 'assign'
        ? await api('/reassign', { method: 'POST', json: { vins, employee } })
        : await api(`/${kind}`, { method: 'POST', json: { vins } });
      const results = res.results || [];
      const ok = results.filter((r) => r.ok);
      const fail = results.filter((r) => !r.ok);
      if (kind === 'remove') ok.forEach((r) => state.selected.delete(r.vin));
      saveSelection();
      const verb = { assign: auto ? 'assigned by the rules' : `assigned to ${employee}`, unassign: 'unassigned', remove: 'removed' }[kind];
      const picks = auto && ok.length ? `\n${ok.map((r) => `${r.vin} → ${r.employee}${reasonLabel(r.reason) ? ` (${reasonLabel(r.reason)})` : ''}`).join('\n')}` : '';
      alert(`${ok.length} VIN(s) ${verb}${picks}${fail.length
        ? `\n${fail.length} skipped:\n${fail.map((f) => `${f.vin} — ${f.error}`).join('\n')}` : ''}`);
    } catch (err) {
      alert(err.message || 'Action failed');
    }
    state.liveFingerprint = '';
    refreshView();
  }

  function reasonLabel(reason) {
    return { advisor: 'sales advisor rule', fallback: 'leftover rule', 'sales-type': 'even split' }[reason] || '';
  }

  // ——— Assignment (VIN numbers only · auto-split evenly by sales type) ———
  async function loadAssignment(data) {
    const d = data || await api('/assignment');
    state.asg = d;
    if (!state.asgSel) state.asgSel = new Set();
    const rowId = (r) => r.id || r.vin;
    const live = new Set(d.rows.map(rowId));
    [...state.asgSel].forEach((v) => { if (!live.has(v)) state.asgSel.delete(v); });
    state.meta.pendingAssignments = d.rows.length;
    renderNav();

    const can = !!d.canConfirm;
    const away = new Set((d.employees || []).filter((e) => e.onVacation).map((e) => e.id));
    if (state.meta.employees) {
      state.meta.employees = state.meta.employees.map((e) => ({ ...e, onVacation: away.has(e.id) }));
    }
    const review = d.rows.filter((r) => r.cancelChanged);
    const normal = d.rows.filter((r) => !r.cancelChanged);
    $('#asg-kpis').innerHTML = [
      ['Ready to assign', normal.length, normal.length ? 'warn' : 'ok'],
      ['الغاء changed', review.length, review.length ? 'bad' : ''],
    ].map(([l, v, c]) => kpiHtml(l, v, c)).join('');

    $('#asg-actions').style.display = can && d.rows.length ? '' : 'none';
    const cancelBtn = $('#asg-confirm-cancel');
    if (cancelBtn) cancelBtn.style.display = can && review.length ? '' : 'none';
    const chip = (r) => {
      const id = rowId(r);
      const pick = r.suggestedEmployeeName
        ? `<span class="asg-pick" title="${esc(reasonLabel(r.suggestReason))}">→ ${esc(r.suggestedEmployeeName)}${reasonLabel(r.suggestReason) ? ` · ${esc(reasonLabel(r.suggestReason))}` : ''}</span>`
        : '<span class="asg-pick is-none">No rule matches</span>';
      const note = r.cancelChanged
        ? `<small>الغاء changed · was ${esc(r.cancelFromCustomer || '—')} · now ${esc(r.customer || '—')}</small>${pick}`
        : pick;
      return `<button type="button" class="asg-vin ${r.cancelChanged ? 'is-cancel' : ''} ${state.asgSel.has(id) ? 'selected' : ''}" data-id="${esc(id)}">${esc(r.vin)}${note}</button>`;
    };
    const reviewHost = $('#asg-review');
    if (reviewHost) {
      reviewHost.innerHTML = review.length
        ? `<p class="hint asg-review-note"><b>Review before assign.</b> These VINs were الغاء and the customer changed. The data is different, so the same VIN number can be assigned again. Assign them separately, the same way as the other VINs.</p><div class="asg-vin-list">${review.map(chip).join('')}</div>`
        : '';
    }
    const list = $('#asg-table');
    list.innerHTML = normal.length
      ? normal.map(chip).join('')
      : '<p class="hint">No unique VINs with Proforma Date (column P) filled and Invoice Date (column V) empty.</p>';
    $$('.asg-vin').forEach((b) => b.addEventListener('click', () => {
      if (!can) return;
      if (state.asgSel.has(b.dataset.id)) state.asgSel.delete(b.dataset.id);
      else state.asgSel.add(b.dataset.id);
      b.classList.toggle('selected');
    }));
    renderAssignmentBalance();
  }

  function renderAssignmentBalance() {
    const d = state.asg;
    const can = !!d.canConfirm;
    const types = d.salesTypes || [];
    const cell = (now, after) => (now === after
      ? `<td class="num">${now}</td>`
      : `<td class="num">${now} <span class="asg-after">→ ${after}</span></td>`);
    $('#asg-map-table').innerHTML = `<thead><tr><th>Employee</th>${types.map((t) => `<th>${esc(t)}</th>`).join('')}<th>Total</th><th>Vacation 🌴</th></tr></thead>
      <tbody>${(d.employees || []).map((e) => {
        const nowT = types.reduce((s, t) => s + ((e.bySalesType && e.bySalesType[t]) || 0), 0);
        const afterT = types.reduce((s, t) => s + ((e.afterBySalesType && e.afterBySalesType[t]) || 0), 0);
        return `<tr class="${e.onVacation ? 'is-vacation' : ''}">
        <td><b>${esc(e.name)}</b>${e.onVacation ? ' <span class="badge warn">On vacation</span>' : ''}</td>
        ${types.map((t) => cell((e.bySalesType && e.bySalesType[t]) || 0, (e.afterBySalesType && e.afterBySalesType[t]) || 0)).join('')}
        ${cell(nowT, afterT)}
        <td class="vac-cell">
          <label class="vac-toggle"><input type="checkbox" class="checkbox vac-cb" data-emp="${esc(e.id)}"
            ${e.onVacation ? 'checked' : ''} ${can ? '' : 'disabled'} /> ${e.onVacation ? 'On vacation' : 'Working'}</label>
          ${can ? `<label class="vac-until">until <input type="date" class="vac-date" data-emp="${esc(e.id)}" value="${esc(e.vacationUntil || '')}"
            min="${esc(d.today)}" title="Leave empty = until you turn it off" /></label>`
            : (e.vacationUntil ? `<span class="hint">until ${esc(e.vacationUntil)}</span>` : '')}
        </td>
      </tr>`;
      }).join('')}</tbody>`;
    const setVac = async (empId, on, until) => {
      const res = await api('/vacation', { method: 'PUT', json: { employeeId: empId, onVacation: on, until } });
      await loadAssignment(res);
      if (res.autoAssigned) alert(`${res.autoAssigned} waiting VIN(s) were assigned right away with the auto-assign rules.`);
    };
    $$('.vac-cb').forEach((cb) => cb.addEventListener('change', () => {
      const date = $(`.vac-date[data-emp="${cb.dataset.emp}"]`);
      setVac(cb.dataset.emp, cb.checked, date ? date.value : '').catch((err) => alert(err.message));
    }));
    $$('.vac-date').forEach((inp) => inp.addEventListener('change', () => {
      const cb = $(`.vac-cb[data-emp="${inp.dataset.emp}"]`);
      if (!inp.value && !cb.checked) return;
      setVac(inp.dataset.emp, true, inp.value).catch((err) => alert(err.message));
    }));
  }

  async function confirmAssignments() {
    const rows = (state.asg.rows || []).filter((r) => !r.cancelChanged);
    if (!rows.length) return alert('Nothing to assign. الغاء changes are assigned separately.');
    if (!confirm(`Assign ${rows.length} VIN(s) with the auto-assign rules?\nSales advisor rule first, then Hanouf for an unlisted advisor, then the even split by sales type.`)) return;
    const res = await api('/assignment/confirm', { method: 'POST', json: { vins: rows.map((r) => r.id || r.vin) } });
    const ok = (res.results || []).filter((r) => r.ok);
    const fail = (res.results || []).filter((r) => !r.ok);
    state.asgSel.clear();
    alert(`${ok.length} VIN(s) assigned and added to the Live Sheet${fail.length
      ? `\n${fail.length} skipped:\n${fail.map((f) => `${f.vin} — ${f.error}`).join('\n')}` : ''}`);
    await loadAssignment(res);
  }

  async function confirmCancelAssignments() {
    const rows = (state.asg.rows || []).filter((r) => r.cancelChanged);
    if (!rows.length) return alert('No الغاء VIN changed');
    const lines = rows.map((r) => `${r.vin} · was ${r.cancelFromCustomer || '—'} · now ${r.customer || '—'}`).join('\n');
    if (!confirm(`These VINs were الغاء and the customer changed. Review them, then assign separately the same way?\n\n${lines}`)) return;
    const res = await api('/assignment/confirm', { method: 'POST', json: { vins: rows.map((r) => r.id || r.vin) } });
    const ok = (res.results || []).filter((r) => r.ok);
    const fail = (res.results || []).filter((r) => !r.ok);
    state.asgSel.clear();
    alert(`${ok.length} changed الغاء VIN(s) assigned${fail.length
      ? `\n${fail.length} skipped:\n${fail.map((f) => `${f.vin} — ${f.error}`).join('\n')}` : ''}`);
    await loadAssignment(res);
  }

  async function dismissAssignments() {
    const vins = [...state.asgSel];
    if (!vins.length) return alert('Tick at least one VIN');
    if (!confirm(`Dismiss ${vins.length} VIN(s)? They will not be added to the Live Sheet.\n\n${vins.join('\n')}`)) return;
    const res = await api('/assignment/dismiss', { method: 'POST', json: { vins } });
    state.asgSel.clear();
    await loadAssignment(res);
  }

  // ——— Team Targets (Hanouf / Admin) ———
  function achCell(pct) {
    if (pct == null) return '<span class="hint">no target</span>';
    const cls = pct >= 100 ? 'ok' : pct >= 70 ? 'warn' : 'bad';
    return `<div class="ach ach-${cls}"><div class="ach-bar"><span style="width:${Math.min(pct, 100)}%"></span></div><b>${pct}%</b></div>`;
  }

  async function loadTargets() {
    const inp = $('#tgt-month');
    if (!state.targetMonth) state.targetMonth = state.meta.currentMonth;
    if (inp.value !== state.targetMonth) inp.value = state.targetMonth;
    const basis = $('#tgt-basis').value;
    const data = await api(`/team-performance?month=${encodeURIComponent(state.targetMonth)}`);
    state.targetData = data;
    const types = data.salesTypes || [];
    const t = data.totals;
    const pctKey = basis === 'delivered' ? 'deliveredPct' : 'achPct';
    $('#tgt-hint').textContent = `Showing ${data.month}${data.month === data.currentMonth ? ' (this month)' : ''}`;

    $('#tgt-kpis').innerHTML = [
      ['Team VINs', t.total, ''],
      ['Delivered', t.delivered, 'ok'],
      ['Team target', t.target || '—', 'info'],
      ['Team Ach%', t[pctKey] == null ? '—' : `${t[pctKey]}%`,
        t[pctKey] == null ? '' : t[pctKey] >= 100 ? 'ok' : t[pctKey] >= 70 ? 'warn' : 'bad'],
    ].map(([l, v, c]) => kpiHtml(l, v, c, l.includes('Ach%') ? t[pctKey] : (l === 'Delivered' && t.total ? Math.round((t.delivered / t.total) * 100) : null))).join('');

    const head = `<thead><tr><th>Employee</th>${types.map((s) => `<th>${esc(s)}</th>`).join('')}
      <th>Total</th><th>Delivered</th><th>Target</th><th>Ach%</th></tr></thead>`;
    const body = (data.rows || []).map((r) => `<tr>
        <td><b>${esc(r.name)}</b></td>
        ${types.map((s) => `<td class="num">${r.bySalesType[s] || 0}</td>`).join('')}
        <td class="num"><b>${r.total}</b></td>
        <td class="num">${r.delivered}</td>
        <td><input type="number" min="0" step="1" class="tgt-input" data-emp="${esc(r.id)}" value="${r.target || ''}" placeholder="—" /></td>
        <td>${achCell(r[pctKey])}</td>
      </tr>`).join('');
    const foot = `<tfoot><tr><td><b>Total</b></td>
      ${types.map((s) => `<td class="num"><b>${t.bySalesType[s] || 0}</b></td>`).join('')}
      <td class="num"><b>${t.total}</b></td><td class="num"><b>${t.delivered}</b></td>
      <td class="num"><b>${t.target || '—'}</b></td><td>${achCell(t[pctKey])}</td></tr></tfoot>`;
    $('#tgt-table').innerHTML = `${head}<tbody>${body}</tbody>${foot}`;
    $('#tgt-unassigned').textContent = data.unassigned
      ? `${data.unassigned} VIN(s) this month are not assigned to any employee` : '';
  }

  async function saveTargets() {
    const targets = {};
    $$('#tgt-table .tgt-input').forEach((el) => { targets[el.dataset.emp] = el.value; });
    if (!confirm(`Save targets for ${state.targetMonth}?`)) return;
    const res = await api('/targets', { method: 'PUT', json: { month: state.targetMonth, targets } });
    const toast = $('#tgt-save-toast');
    toast.hidden = false;
    toast.classList.remove('is-error');
    toast.textContent = `Saved ✓ targets for ${res.month}`;
    setTimeout(() => { toast.hidden = true; }, 2000);
    appToast(`Saved ✓ targets for ${res.month}`, 'ok');
    await loadTargets();
  }

  // ——— Upload VINs / Sales Raw (Hanouf / Admin) ———
  async function loadImportPanels() {
    state.meta = await api('/meta');
    $('#upload-month').textContent = state.meta.currentMonth || 'this month';
    const prevMonthEl = $('#upload-prev-month');
    if (prevMonthEl) prevMonthEl.textContent = state.meta.previousMonth || 'last month';
    renderImports(state.meta.imports);
    const imports = state.meta.imports || {};
    if (state.view === 'upload') {
      const up = imports.lastUpload;
      $('#page-sub').textContent = up
        ? `Last upload · ${formatLocal(up.at)} · ${up.by || ''} · ${up.filename || ''}`.trim()
        : 'Not uploaded yet';
    }
    if (state.view === 'sales-raw') {
      const raw = imports.lastSalesRaw;
      $('#page-sub').textContent = raw
        ? `Last Sales Raw · ${formatLocal(raw.at)} · ${raw.by || ''} · ${raw.filename || ''}`.trim()
        : 'Not uploaded yet';
    }
  }

  async function sendFile(path, file) {
    const res = await fetch(`${window.DTX.API}${path}`, {
      method: 'POST',
      headers: {
        'X-Delivery-Transform-Token': getToken(),
        'X-Filename': encodeURIComponent(file.name),
        'Content-Type': 'application/octet-stream',
      },
      body: await file.arrayBuffer(),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || res.statusText);
    return data;
  }

  async function doUpload(file) {
    if (!file) return;
    if (!confirm(`Upload ${file.name} as the Delivery sheet?`)) return;
    const box = $('#upload-summary');
    box.hidden = false;
    box.innerHTML = `<p class="hint">Uploading ${esc(file.name)}…</p><div class="upload-progress"><span></span></div>`;
    try {
      const { summary: s } = await sendFile('/upload', file);
      box.innerHTML = `
        <p><b>Sheet used:</b> ${esc(s.sheet)} · <b>Month applied:</b> ${esc(s.month)}</p>
        <div class="summary-grid">
          <div><strong>${s.rows}</strong><span>Rows read</span></div>
          <div><strong>${s.created}</strong><span>New VINs</span></div>
          <div><strong>${s.updated}</strong><span>VINs updated</span></div>
          <div><strong>${s.updatedOtherMonth || 0}</strong><span>Existing VINs refreshed · other month</span></div>
          <div><strong>${s.assigned}</strong><span>Assigned from PIC</span></div>
          <div><strong>${s.skippedVacation || 0}</strong><span>Not assigned · PIC on vacation</span></div>
          <div><strong>${s.keptLastMonth || 0}</strong><span>Last month proforma uploaded</span></div>
          <div><strong>${s.coordinatorNotes || 0}</strong><span>Delivery notes · ${s.coordinatorCompanies || 0} companies</span></div>
          <div><strong>${s.skippedOtherMonth}</strong><span>Skipped · older than last month</span></div>
          <div><strong>${s.skippedNoDate}</strong><span>New VINs skipped · no proforma date</span></div>
        </div>
        <p class="hint" style="margin-top:8px">Upload only adds new VINs and fills in existing ones · nothing on the Live Sheet is removed or cleared.</p>`;
      await loadImportPanels();
    } catch (err) {
      box.innerHTML = `<p style="color:var(--red)">${esc(err.message)}</p>`;
    }
  }

  async function doSalesRaw(file) {
    if (!file) return;
    if (!confirm(`Upload ${file.name} as Sales Raw? This updates filled cells on every VIN.`)) return;
    const box = $('#sales-raw-summary');
    box.hidden = false;
    box.innerHTML = `<p class="hint">Uploading ${esc(file.name)}…</p><div class="upload-progress"><span></span></div>`;
    try {
      const { summary: s } = await sendFile('/sales-raw', file);
      box.innerHTML = `
        <p><b>Sales Raw applied</b> · ${esc(s.sheet)} · ${esc(s.filename)}</p>
        <div class="summary-grid">
          <div><strong>${s.rows}</strong><span>Rows read</span></div>
          <div><strong>${s.matched}</strong><span>VINs matched</span></div>
          <div><strong>${s.updated}</strong><span>VINs with new details</span></div>
          <div><strong>${s.notOnSheet}</strong><span>Not on Live Sheet</span></div>
          <div><strong>${s.assignable || 0}</strong><span>To Assignment · P filled · V empty</span></div>
          <div><strong>${s.skippedInvoiced || 0}</strong><span>Skipped · has Invoice Date (V)</span></div>
          <div><strong>${s.skippedOnSystem || 0}</strong><span>Skipped · already on system</span></div>
          <div><strong>${s.duplicates || 0}</strong><span>Duplicate VINs in the file collapsed</span></div>
          <div><strong>${s.removedMissing || 0}</strong><span>Deleted · not in this Sales Raw</span></div>
          <div><strong>${s.cancelKept || 0}</strong><span>الغاء kept · same details</span></div>
          <div><strong>${s.cancelStatusRemoved || 0}</strong><span>الغاء removed · details changed</span></div>
          <div><strong>${s.autoAssigned || 0}</strong><span>Auto-assigned onto the schedule</span></div>
        </div>
        ${s.assignable ? `<p style="margin-top:10px"><b>${s.assignable}</b> unique VIN(s) with Proforma Date and no Invoice Date
          ${isManager() ? 'are waiting for your confirmation.' : 'were sent to Hanouf to confirm the assignment.'}
          <button type="button" class="btn" id="go-assignment">Open Assignment</button></p>` : ''}
        ${(s.cancelReviews || []).map((r) => `<p><b>${esc(r.vin)}</b> was الغاء for ${esc(r.was || '—')}. It changed to ${esc(r.now || '—')}. Review it, then assign it separately.</p>`).join('')}
        ${(s.clearedCancels || []).length ? `<p>${(s.clearedCancels || []).map((vin) => `<b>${esc(vin)}</b>`).join(', ')} removed from Sales Raw · imported columns cleared.</p>` : ''}
        <p class="hint" style="margin-top:8px">A blank cell does not clear a saved value. A VIN that is not in this file is deleted. A الغاء VIN with the same details stays. Different details update that VIN and remove الغاء. New VINs are auto-assigned.</p>`;
      const go = $('#go-assignment');
      if (go) go.addEventListener('click', () => setView('assignment'));
      await loadImportPanels();
      renderNav();
      if (isManager() && s.cancelReview) {
        const lines = (s.cancelReviews || []).map((r) => `${r.vin} · was ${r.was || '—'} · now ${r.now || '—'}`).join('\n');
        alert(`${s.cancelReview} VIN(s) were الغاء and the customer changed.\nReview them on Assignment, then assign them separately.\n\n${lines}`);
        setView('assignment');
      } else if (s.assignable && isManager()
        && confirm(`${s.assignable} unique VIN(s) have a Proforma Date and no Invoice Date (column V).\n\nReview and assign them now?`)) {
        setView('assignment');
      }
    } catch (err) {
      box.innerHTML = `<p style="color:var(--red)">${esc(err.message)}</p>`;
    }
  }

  function wireDrop(dropSel, inputSel, handler) {
    const drop = $(dropSel);
    const input = $(inputSel);
    drop.addEventListener('click', () => input.click());
    input.addEventListener('change', () => {
      handler(input.files[0]);
      input.value = '';
    });
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('drag'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
    drop.addEventListener('drop', (e) => {
      e.preventDefault();
      drop.classList.remove('drag');
      handler(e.dataTransfer.files[0]);
    });
  }

  function myWorkload(rows) {
    const mine = isManager() ? rows : rows.filter(isMine);
    const completed = mine.filter(isDone).length;
    const bySalesType = {};
    const byStatus = {};
    mine.forEach((r) => {
      const t = r.raw.salesType || '(blank)';
      bySalesType[t] = (bySalesType[t] || 0) + 1;
      const s = r.ops.opsStatus || '';
      byStatus[s] = (byStatus[s] || 0) + 1;
    });
    return {
      rows: mine,
      assigned: mine.length,
      completed,
      remaining: mine.length - completed,
      progress: mine.length ? Math.round((completed / mine.length) * 100) : 0,
      bySalesType,
      byStatus,
    };
  }

  // ——— Dashboard ———
  async function loadDashboard() {
    const month = state.monthFilter || '';
    const monthInp = $('#dash-month');
    if (monthInp && monthInp.value !== month) monthInp.value = month;
    $('#dash-month-hint').textContent = month ? `Showing ${month}` : 'Showing all months';

    const data = await fetchLive({ month }, state.liveRevFilter === `dash:${month}` ? state.liveRev : '');
    if (data && data.unchanged) return;
    state.liveRev = data.rev || '';
    state.liveRevFilter = `dash:${month}`;
    const w = myWorkload(data.rows || []);
    const targetsById = {};
    let totalTarget = 0;
    if (isManager()) {
      const targetMonth = month || (state.meta && state.meta.currentMonth) || '';
      if (targetMonth) {
        try {
          const perf = await api(`/team-performance?month=${encodeURIComponent(targetMonth)}`);
          (perf.rows || []).forEach((r) => { targetsById[r.id] = Number(r.target) || 0; });
          totalTarget = Number(perf.totals && perf.totals.target) || 0;
        } catch (_) { /* targets stay blank if the month call fails */ }
      }
    }
    const kpis = [
      [isManager() ? 'All VINs' : 'Assigned to me', w.assigned, ''],
      ['Delivered', w.completed, 'ok'],
      ['Remaining', w.remaining, 'warn'],
      ['Progress %', `${w.progress}%`, 'info'],
    ];
    if (isManager()) kpis.push(['Total target', totalTarget, 'info']);
    $('#dash-kpis').innerHTML = kpis.map(([l, v, cls]) =>
      kpiHtml(l, v, cls, l.includes('Progress') ? w.progress : (l === 'Delivered' && w.assigned ? Math.round((w.completed / w.assigned) * 100) : null))
    ).join('');

    const by = w.byStatus;
    $('#dash-pipeline').innerHTML = [
      ['Assigned', w.assigned, 'assigned', []],
      ['PSFU', by.PSFU || 0, 'psfu', ['PSFU']],
      ['Ready', by['جاهز للتسليم'] || 0, 'ready', ['جاهز للتسليم']],
      ['Delivered', w.completed, 'delivered', ['PSFU', 'Claimed', 'تم التسليم']],
    ].map(([l, n, step, statuses], i) =>
      `<button type="button" class="pipe-step" data-pipe="${esc(step)}" data-statuses="${esc(statuses.join('|'))}">
        <span class="pipe-idx">${i + 1}</span><strong>${esc(n)}</strong><span>${esc(l)}</span>
      </button>`
    ).join('');
    $$('#dash-pipeline .pipe-step').forEach((b) => b.addEventListener('click', () => {
      const statuses = String(b.dataset.statuses || '').split('|').filter(Boolean);
      openLiveWith({
        status: statuses,
        employee: isManager() ? [] : [state.user.name],
        month: state.monthFilter || '',
      });
    }));

    const mix = Object.entries(w.bySalesType).sort((a, b) => b[1] - a[1]);
    $('#dash-sales-types').innerHTML = mix.length
      ? mix.map(([k, n]) =>
        `<button type="button" class="status-chip" disabled><div class="n">${n}</div><div class="l">${esc(k)}</div></button>`
      ).join('')
      : '<p class="hint">No sales types in this period</p>';

    const statuses = (state.meta && state.meta.statuses) || [];
    $('#dash-status').innerHTML = statuses.map((s) =>
      `<button type="button" class="status-chip" data-status="${esc(s)}"><div class="n">${by[s] || 0}</div><div class="l">${esc(s)}</div></button>`
    ).join('') + (by['']
      ? `<button type="button" class="status-chip" data-status=""><div class="n">${by['']}</div><div class="l">(no status)</div></button>`
      : '');
    $$('#dash-status .status-chip').forEach((b) => b.addEventListener('click', () => {
      openLiveWith({
        status: [b.getAttribute('data-status') || ''],
        employee: isManager() ? [] : [state.user.name],
        month: state.monthFilter || '',
      });
    }));

    const roster = (state.meta && state.meta.employees) || [];
    const byEmp = {};
    const idIndex = {};
    roster.forEach((e) => {
      byEmp[e.id] = {
        id: e.id,
        name: e.name,
        onVacation: !!e.onVacation,
        vacationUntil: e.until || '',
        total: 0,
        delivered: 0,
        bySalesType: {},
      };
      [e.id, e.username, e.name].forEach((x) => { if (normId(x)) idIndex[normId(x)] = e.id; });
    });
    let unassigned = 0;
    (data.rows || []).forEach((r) => {
      const rawId = r.ops && r.ops.assignedEmployeeId;
      const mapped = idIndex[normId(rawId)] || idIndex[normId(r.ops && r.ops.assignedEmployeeName)];
      const row = mapped ? byEmp[mapped] : null;
      if (!row) { unassigned += 1; return; }
      row.total += 1;
      if (isDone(r)) row.delivered += 1;
      const t = (r.raw && r.raw.salesType) || '(blank)';
      row.bySalesType[t] = (row.bySalesType[t] || 0) + 1;
    });
    const cards = Object.values(byEmp).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    $('#dash-employees').innerHTML = cards.map((e) => {
      const types = Object.entries(e.bySalesType).sort((a, b) => b[1] - a[1]);
      const pct = e.total ? Math.round((e.delivered / e.total) * 100) : 0;
      const r = 16;
      const circ = 2 * Math.PI * r;
      const dash = (pct / 100) * circ;
      return `<button type="button" class="emp-card ${e.onVacation ? 'is-vacation' : ''}" data-emp="${esc(e.name)}">
        <div class="emp-card-top">
          <span class="emp-avatar">${esc(initialsOf(e.name))}</span>
          <div class="emp-card-who">
            <strong>${esc(e.name)}</strong>
            ${e.onVacation ? `<span class="badge warn">Vacation${e.vacationUntil ? ` · ${esc(e.vacationUntil)}` : ''}</span>` : ''}
          </div>
          <div class="emp-ring-wrap" title="${pct}% delivered">
            <svg class="emp-ring" viewBox="0 0 40 40" aria-hidden="true">
              <circle class="emp-ring-bg" cx="20" cy="20" r="${r}"></circle>
              <circle class="emp-ring-fg" cx="20" cy="20" r="${r}" stroke-dasharray="${dash} ${circ}" transform="rotate(-90 20 20)"></circle>
            </svg>
            <b>${pct}%</b>
          </div>
        </div>
        <div class="emp-card-got"><b>${e.total}</b><span>VIN(s) got</span></div>
        <div class="emp-card-meta">${e.delivered} delivered · ${e.total - e.delivered} remaining${isManager() ? ` · target ${targetsById[e.id] || 0}` : ''}</div>
        <div class="emp-card-types">${types.length
          ? types.map(([t, n]) => `<span><b>${n}</b> ${esc(t)}</span>`).join('')
          : '<span class="hint">No VINs</span>'}</div>
      </button>`;
    }).join('') + (unassigned
      ? `<div class="emp-card is-empty"><strong>Unassigned</strong><div class="emp-card-got"><b>${unassigned}</b><span>VIN(s)</span></div></div>`
      : '');
    $$('#dash-employees .emp-card[data-emp]').forEach((b) => b.addEventListener('click', () => {
      openLiveWith({
        employee: [b.dataset.emp],
        month: state.monthFilter || '',
        status: [],
      });
    }));
  }

  // ——— Live Sheet ———
  function liveFingerprint(rows) {
    let out = '';
    (rows || []).forEach((r) => {
      const o = (r && r.ops) || {};
      const raw = (r && r.raw) || {};
      out += `${r.vin}|${o.carrier || ''}|${o.transferCity || ''}|${o.opsStatus || ''}|${o.assignedEmployeeName || ''}|${o.notes || ''}|${o.updatedAt || ''}|${raw.gtLocation || ''}|${raw.vehicleLocation || ''}\n`;
    });
    return out;
  }

  function rowOpsSignature(r) {
    const o = (r && r.ops) || {};
    return [o.carrier, o.carrierChangedFrom, o.transferCity, o.opsStatus, o.notes, o.noteChangedFrom, o.assignedEmployeeName, o.guestCenter, o.updatedAt].join('\u001f');
  }

  /** Update only the cells that changed, and leave the cell someone is typing in alone. */
  function patchLiveRows(table, rows) {
    const body = table && table.querySelector('tbody');
    if (!body) return false;
    const trs = [...body.querySelectorAll('tr[data-vin]')];
    if (!rows || trs.length !== rows.length || !trs.length) return false;
    const keyOf = (r) => (r && (r.id || r.vin)) || '';
    for (let i = 0; i < rows.length; i += 1) {
      if (trs[i].dataset.vin !== keyOf(rows[i])) return false;
    }
    const active = document.activeElement;
    rows.forEach((r, i) => {
      const tr = trs[i];
      const sig = rowOpsSignature(r);
      if (tr.dataset.opsSig === sig) return;
      tr.dataset.opsSig = sig;
      const key = keyOf(r);
      tr.querySelectorAll('td[class*="col-"]').forEach((td) => {
        if (active && td.contains(active)) return;
        const col = [...td.classList].find((c) => c.startsWith('col-'));
        if (!col) return;
        const name = col.slice(4);
        let html = '';
        if (name === 'carrier') {
          html = (canEditSheetField(r, 'carrier')
            ? editableControl(key, 'carrier', 'carrier', r.ops.carrier)
            : readOnlyValue('carrier', r.ops.carrier)) + carrierChangeNote(r.ops);
        } else if (name === 'city') {
          html = canEditSheetField(r, 'transferCity')
            ? editableControl(key, 'transferCity', 'city', r.ops.transferCity)
            : readOnlyValue('city', r.ops.transferCity);
        } else if (name === 'status') {
          html = canEditSheetField(r, 'opsStatus')
            ? editableControl(key, 'opsStatus', 'status', r.ops.opsStatus)
            : readOnlyValue('status', r.ops.opsStatus);
        } else if (name === 'notes') {
          html = (canEditSheetField(r, 'notes')
            ? editableControl(key, 'notes', 'notes', r.ops.notes)
            : readOnlyValue('notes', r.ops.notes)) + noteChangeNote(r.ops);
        } else if (name === 'employee') {
          html = `<b>${esc(na(r.ops.assignedEmployeeName))}</b>`;
        } else if (name === 'updated') {
          html = esc(formatLocal(r.ops.updatedAt) || '—');
        } else if (name === 'by') {
          html = esc(na(r.ops.updatedBy));
        } else if (name === 'guest') {
          html = canEditSheetField(r, 'guestCenter')
            ? editableControl(key, 'guestCenter', 'yn', r.ops.guestCenter)
            : readOnlyValue('yn', r.ops.guestCenter);
        } else {
          return;
        }
        if (td.innerHTML !== html) {
          td.innerHTML = html;
          bindEditableCells(td);
        }
      });
      const selected = state.selected.has(key) ? ' selected' : '';
      tr.className = `${statusRowClass(r.ops.opsStatus)}${isGuestYes(r) ? ' row-guest-exp' : ''}${selected}`;
    });
    return true;
  }

  async function loadLiveSheet({ silent = false } = {}) {
    grid = sheetGrids.live;
    if (!silent) paintLiveSkeleton();
    if (silent && state.liveInFlight) {
      state.liveQueued = true;
      return;
    }
    state.liveInFlight = true;
    const f = state.liveFilters;
    const filterKey = JSON.stringify(f);
    const rev = state.liveRevFilter === filterKey ? state.liveRev : '';
    let data;
    try {
      data = await fetchLive(f, rev);
    } catch (err) {
      state.liveInFlight = false;
      if (state.liveQueued) {
        state.liveQueued = false;
        refreshViewSilent().catch(() => {});
      }
      throw err;
    }
    state.liveInFlight = false;
    const follow = () => {
      if (!state.liveQueued) return;
      state.liveQueued = false;
      setTimeout(() => refreshViewSilent().catch(() => {}), 50);
    };
    if (data && data.unchanged) {
      const meta = $('#live-meta-text');
      if (meta) {
        const monthNote = f.month ? ` · ${f.month}` : ' · all months';
        const count = (meta.textContent.match(/^(\d+)/) || [])[1] || '';
        meta.textContent = `${count ? `${count} VINs` : 'Live'}${monthNote} · live · last sync ${new Date().toLocaleTimeString()}${grid.cfNote || ''}`;
      }
      follow();
      return;
    }
    state.liveRev = data.rev || '';
    state.liveRevFilter = filterKey;
    const rows = data.rows || [];
    const fingerprint = liveFingerprint(rows);
    const changed = fingerprint !== state.liveFingerprint;
    state.liveFingerprint = fingerprint;

    const monthInp = $('#live-month');
    if (monthInp && monthInp.value !== (f.month || '')) monthInp.value = f.month || '';

    const byCar = data.byCarrier || {};
    const carrierNames = [...new Set([...(state.meta.carriers || []),
      ...Object.keys(byCar).filter((k) => k && k !== '(empty)')])];
    paintMultiFilter('live-employee-filter', employeeNames().map((s) => ({ value: s, label: s })), f.employee, (value, on) => setFilterValue('employee', value, on));
    paintMultiFilter('live-status-filter', (state.meta.statuses || []).map((s) => ({ value: s, label: s })), f.status, (value, on) => setFilterValue('status', value, on));
    paintMultiFilter('live-carrier-filter', [
      { value: '__empty__', label: 'بدون ناقل' },
      ...carrierNames.map((c) => ({ value: c, label: c })),
    ], f.carrier, (value, on) => setFilterValue('carrier', value, on));

    const chips = $('#live-chips');
    if (chips) {
      const byEmp = data.byEmployee || {};
      const bySt = data.byStatus || {};
      const byCar = data.byCarrier || {};
      chips.innerHTML = [
        `<span class="live-chip"><b>${data.total || 0}</b> VINs</span>`,
        ...Object.keys(byEmp).map((k) => `<button type="button" class="live-chip emp-filter ${filterList(f.employee).includes(k) ? 'active' : ''}" data-emp="${esc(k)}">${esc(k)} <b>${byEmp[k]}</b>${filterList(f.employee).includes(k) ? '<span class="chip-x" aria-hidden="true">×</span>' : ''}</button>`),
        ...Object.entries(byCar).sort((a, b) => b[1] - a[1]).slice(0, 12).map(([k, n]) => {
          const key = k === '(empty)' ? '__empty__' : k;
          return `<button type="button" class="live-chip carrier-filter ${filterList(f.carrier).includes(key) ? 'active' : ''}" data-carrier="${esc(key)}">${esc(k === '(empty)' ? 'بدون ناقل' : k)} <b>${n}</b>${filterList(f.carrier).includes(key) ? '<span class="chip-x" aria-hidden="true">×</span>' : ''}</button>`;
        }),
        ...Object.entries(data.bySalesType || {}).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, n]) =>
          `<span class="live-chip">${esc(k)} <b>${n}</b></span>`),
        ...Object.keys(bySt).filter((k) => k !== '(blank)').slice(0, 8).map((k) =>
          `<button type="button" class="live-chip status-filter ${filterList(f.status).includes(k) ? 'active' : ''}" data-status="${esc(k)}">${esc(k)} <b>${bySt[k]}</b>${filterList(f.status).includes(k) ? '<span class="chip-x" aria-hidden="true">×</span>' : ''}</button>`),
      ].join('');
      const toggle = (key, val) => {
        const cur = filterList(state.liveFilters[key]);
        setFilterValue(key, val, !cur.includes(val));
        scrollSheetToStart();
      };
      $$('.status-filter', chips).forEach((b) => b.addEventListener('click', () => toggle('status', b.dataset.status)));
      $$('.emp-filter', chips).forEach((b) => b.addEventListener('click', () => toggle('employee', b.dataset.emp)));
      $$('.carrier-filter', chips).forEach((b) => b.addEventListener('click', () => toggle('carrier', b.dataset.carrier)));
    }

    const meta = $('#live-meta-text');
    if (meta) {
      const monthNote = f.month ? ` · ${f.month}` : ' · all months';
      meta.textContent = `${data.total || 0} VINs${monthNote} · live · last sync ${new Date(data.at || Date.now()).toLocaleTimeString()}${changed && silent ? ' · updated' : ''}${grid.cfNote || ''}`;
    }
    const dot = $('#live-dot');
    if (dot) {
      dot.classList.toggle('pulse', changed || !silent);
      setTimeout(() => dot.classList.remove('pulse'), 900);
    }

    renderSelBars();
    if (!changed && silent) {
      follow();
      return;
    }
    const table = $('#live-table');
    const rowKey = (r) => (r && (r.id || r.vin)) || '';
    const cell = (r, field, type) => (canEditSheetField(r, field)
      ? editableControl(rowKey(r), field, type, r.ops[field])
      : readOnlyValue(type, r.ops[field]));

    const cols = [
      {
        key: 'num',
        label: '<input type="checkbox" class="checkbox sel-all" title="Select all shown" />',
        raw: true,
        html: (r, i) => `<label class="sel-cell"><input type="checkbox" class="checkbox sel-check" data-vin="${esc(rowKey(r))}" ${state.selected.has(rowKey(r)) ? 'checked' : ''} /><span>${i + 1}</span></label>`,
      },
      { key: 'employee', label: 'Employee', html: (r) => `<b>${esc(na(r.ops.assignedEmployeeName))}</b>` },
      { key: 'status', label: 'Status', html: (r) => cell(r, 'opsStatus', 'status') },
      { key: 'vin', label: 'VIN', html: (r) => `<button type="button" class="vin-link" data-vin="${esc(rowKey(r))}">${esc(r.vin)}</button>${r.ops && r.ops.replacementOf ? `<div class="hint">Replacement for ${esc(r.ops.replacementOf)} removed</div>` : ''}` },
      { key: 'proforma', label: 'Proforma', html: (r) => esc(na(r.raw.proformaDate)) },
      { key: 'order', label: 'Order', html: (r) => esc(na(r.raw.salesOrder)) },
      { key: 'product', label: 'Product', html: (r) => esc(na(r.raw.product)) },
      ...customerColumns(),
      { key: 'salestype', label: 'Sales Type', html: (r) => esc(na(r.raw.salesType)) },
      { key: 'sa', label: 'S/A', html: (r) => esc(na(r.raw.salesAdvisor)) },
      { key: 'guest', label: 'Guest Exp', html: (r) => cell(r, 'guestCenter', 'yn') },
      { key: 'appt', label: 'Appointment', html: (r) => appointmentCellHtml(r) },
      { key: 'gt', label: 'GT Loc', html: (r) => esc(na(r.raw.gtLocation)) },
      { key: 'veh', label: 'Veh Loc', html: (r) => esc(na(r.raw.vehicleLocation)) },
      { key: 'guestsent', label: 'إرسال الضيف', html: (r) => cell(r, 'guestSentDate', 'date') },
      { key: 'sig', label: 'استلام التواقيع', html: (r) => cell(r, 'signatureReceivedDate', 'date') },
      { key: 'accsent', label: 'إرسال للحسابات', html: (r) => cell(r, 'accountsSentDate', 'date') },
      { key: 'accok', label: 'موافقة الحسابات', html: (r) => cell(r, 'accountsApprovalDate', 'date') },
      { key: 'vin1502', label: 'VIN 1502', html: (r) => cell(r, 'vin1502', 'yn') },
      { key: 'traffic', label: 'ملف المرور', html: (r) => cell(r, 'trafficFile', 'yn') },
      { key: 'fees', label: 'Traffic Fees', html: (r) => cell(r, 'trafficFeesOps', 'yn') },
      { key: 'ins', label: 'Insurance', html: (r) => cell(r, 'insuranceOps', 'yn') },
      { key: 'reg', label: 'إصدار الاستمارة', html: (r) => cell(r, 'registrationIssueDate', 'date') },
      { key: 'city', label: 'مدينة الترحيل', html: (r) => cell(r, 'transferCity', 'city') },
      { key: 'carrier', label: 'الناقل', html: (r) => cell(r, 'carrier', 'carrier') + carrierChangeNote(r.ops) },
      { key: 'notes', label: 'ملاحظات', html: (r) => cell(r, 'notes', 'notes') + noteChangeNote(r.ops) },
      { key: 'page', label: 'الصفحة', html: (r) => printPageLinks(r.ops) },
      { key: 'updated', label: 'Updated', html: (r) => esc(formatLocal(r.ops.updatedAt) || '—') },
      { key: 'by', label: 'By', html: (r) => esc(na(r.ops.updatedBy)) },
    ];

    const shown = state.liveOnlySelected ? rows.filter((r) => state.selected.has(rowKey(r))) : rows;
    if (silent && table && patchLiveRows(table, shown)) {
      follow();
      return;
    }
    if (silent && excelMenuOpen()) {
      follow();
      return;
    }
    const visCols = visibleCols(cols);
    grid.cols = visCols;
    state.liveCols = visCols;
    const cfOn = activeLiveColRules().length;
    const frow = `<tr class="live-frow">${visCols.map((c) => (c.key === 'num'
      ? `<th class="col-num">${cfOn ? '<button type="button" class="live-cf-x" data-cf-clear title="Clear column filters">✕</button>' : ''}</th>`
      : colFilterButton(c))).join('')}</tr>`;
    const emptyMsg = (state.liveFilters.q || filterList(state.liveFilters.employee).length || filterList(state.liveFilters.status).length || filterList(state.liveFilters.carrier).length || state.liveOnlySelected)
      ? 'No VINs match your search/filters'
      : 'No VINs on the Live Sheet yet.';
    table.classList.toggle('has-custom-order', !stickyLooksDefault(visCols));
    table.innerHTML = `<thead><tr class="live-hrow">${visCols.map((c) => `<th class="col-${c.key}" data-col="${esc(c.key)}">${headCell(c)}</th>`).join('')}</tr>${frow}</thead>
      <tbody>${shown.map((r, i) => `<tr class="${statusRowClass(r.ops.opsStatus)}${isGuestYes(r) ? ' row-guest-exp' : ''}${state.selected.has(rowKey(r)) ? ' selected' : ''}" data-vin="${esc(rowKey(r))}">${visCols.map((c) =>
        `<td class="col-${c.key}">${c.html(r, i)}</td>`).join('')}</tr>`).join('')
        || emptySheetRow(visCols.length, emptyMsg, 'live')}</tbody>`;
    shown.forEach((r, i) => {
      const tr = table.querySelectorAll('tbody tr[data-vin]')[i];
      if (tr) tr.dataset.opsSig = rowOpsSignature(r);
    });
    bindColDrag(table);
    $$('.vin-link', table).forEach((b) => b.addEventListener('dblclick', () => openVin(b.dataset.vin)));
    bindEditableCells(table);
    bindScheduleAppointments(table);
    bindSelChecks(table, shown);
    afterLiveRender(null);
    applyDensity();
    const clearBtn = table.querySelector('[data-clear-sheet="live"]');
    if (clearBtn) clearBtn.addEventListener('click', clearLiveSearchFilters);
    follow();
  }

  // ——— Live Sheet · column filters (every user) ———
  const LIVE_CF_HINT = 'Tick one or more values in this column, like Excel';

  function cfPicked(key) {
    const v = grid.filters && grid.filters[key];
    if (Array.isArray(v)) return v.map((x) => String(x)).filter((x) => x !== '');
    return [];
  }

  function colFilterButton(c) {
    const n = cfPicked(c.key).length;
    const on = n ? ' is-on' : '';
    return `<th class="col-${c.key}${on}"><button type="button" class="live-cf-btn${on}" data-cf="${esc(c.key)}" title="${esc(`${colPlainLabel(c)}: ${LIVE_CF_HINT}`)}">${n ? esc(String(n)) : '▾'}</button></th>`;
  }

  function excelMenuOpen() {
    const menu = document.getElementById('excel-cf-menu');
    return !!(menu && !menu.hidden);
  }

  function colPlainLabel(c) {
    return c.key === 'num' ? '#' : c.label;
  }

  function liveCfStoreKey() {
    const who = state.user ? state.user.id : 'anon';
    return `dt_${grid.prefix}_colfilters_${who}`;
  }

  function loadLiveColFilters() {
    const who = state.user ? state.user.id : 'anon';
    ['live', 'my'].forEach((prefix) => {
      const g = sheetGrids[prefix];
    try {
        g.filters = JSON.parse(localStorage.getItem(`dt_${prefix}_colfilters_${who}`) || '{}') || {};
    } catch {
        g.filters = {};
    }
    });
    state.liveColFilters = sheetGrids.live.filters;
  }

  function saveLiveColFilters() {
    const clean = {};
    Object.entries(grid.filters).forEach(([k, v]) => {
      if (Array.isArray(v)) {
        if (v.length) clean[k] = v;
      } else if (String(v || '').trim()) clean[k] = v;
    });
    grid.filters = clean;
    if (grid.prefix === 'live') state.liveColFilters = clean;
    try {
      const key = liveCfStoreKey();
      if (Object.keys(clean).length) localStorage.setItem(key, JSON.stringify(clean));
      else localStorage.removeItem(key);
    } catch {
      /* ignore quota */
    }
  }

  function activeLiveColRules() {
    return Object.entries(grid.filters || {})
      .map(([key, v]) => {
        if (Array.isArray(v)) {
          const values = v.map((x) => String(x)).filter((x) => x !== '');
          return values.length ? { key, values } : null;
        }
        const rule = String(v || '').trim().toLowerCase();
        return rule ? { key, rule } : null;
      })
      .filter(Boolean);
  }

  function liveCellText(td) {
    if (!td) return '';
    const ctl = td.querySelector('select.cell-edit, input.cell-edit, textarea.cell-edit, button.choice-lock, button.vin-link, a.phone-link');
    let s;
    if (ctl && ctl.matches('select, input, textarea')) s = ctl.value;
    else if (ctl && ctl.matches('button.choice-lock')) s = ctl.dataset.choice || ctl.textContent;
    else if (ctl) s = ctl.textContent;
    else if (td.classList.contains('col-num')) s = (td.querySelector('.sel-cell span') || td).textContent;
    else s = td.textContent;
    s = String(s || '').replace(/\s+/g, ' ').trim();
    return s === 'N/A' || s === '—' || s === '-' ? '' : s;
  }

  function matchLiveFilter(text, rule) {
    if (rule.values) {
      const t = String(text || '').trim().toLowerCase();
      return rule.values.some((v) => {
        const want = String(v).trim().toLowerCase();
        if (want === '(blank)') return !t;
        return t === want;
      });
    }
    return matchLiveRule(text, rule.rule);
  }

  function matchLiveRule(text, rule) {
    const t = String(text || '').toLowerCase();
    if (rule === 'empty' || rule === 'فارغ') return !t;
    if (rule === '!empty' || rule === '!فارغ') return !!t;
    if (rule.startsWith('=')) return t === rule.slice(1).trim();
    if (rule.startsWith('!')) {
      const x = rule.slice(1).trim();
      return !x || !t.includes(x);
    }
    return t.includes(rule);
  }

  function liveDataRows() {
    const table = gTable();
    const body = table && table.tBodies[0];
    return body ? [...body.rows].filter((tr) => tr.dataset.vin) : [];
  }

  function liveVisibleRows() {
    return liveDataRows().filter((tr) => tr.style.display !== 'none');
  }

  function liveColIndex(key) {
    return (grid.cols || []).findIndex((c) => c.key === key);
  }

  function fillLiveCfList() { /* column filters use the Excel menu, not a datalist */ }

  function applyLiveColFilters() {
    const rules = activeLiveColRules()
      .map((r) => ({ ...r, idx: liveColIndex(r.key) }))
      .filter((r) => r.idx >= 0);
    let visible = 0;
    const all = liveDataRows();
    all.forEach((tr) => {
      const ok = rules.every((r) => matchLiveFilter(liveCellText(tr.cells[r.idx]), r));
      tr.style.display = ok ? '' : 'none';
      if (ok) visible += 1;
    });
    const table = gTable();
    if (table) {
      $$('thead tr.live-frow th', table).forEach((th, i) => {
        const col = grid.cols && grid.cols[i];
        if (col && col.key !== 'num') th.classList.toggle('is-on', cfPicked(col.key).length > 0 || !!String(Array.isArray(grid.filters[col.key]) ? '' : (grid.filters[col.key] || '')).trim());
      });
      const corner = $('thead tr.live-frow th.col-num', table);
      if (corner) {
        corner.innerHTML = rules.length
          ? '<button type="button" class="live-cf-x" data-cf-clear title="Clear column filters">✕</button>'
          : '';
      }
    }
    const clearBtn = gClear();
    if (clearBtn) {
      clearBtn.hidden = !rules.length;
      clearBtn.textContent = rules.length ? `Clear column filters (${rules.length})` : 'Clear column filters';
    }
    grid.cfNote = rules.length ? ` · ${visible} shown by column filters` : '';
    const meta = grid.prefix === 'live' ? $('#live-meta-text') : null;
    if (meta) meta.textContent = meta.textContent.replace(/ · \d+ shown by column filters$/, '') + grid.cfNote;
    const sa = table && $('.sel-all', table);
    if (sa) {
      const vis = liveVisibleRows();
      sa.checked = vis.length > 0 && vis.every((tr) => state.selected.has(tr.dataset.vin));
    }
  }

  function clearLiveColFilters() {
    grid.filters = {};
    closeExcelFilter();
    saveLiveColFilters();
    const table = gTable();
    if (table) $$('.live-cf', table).forEach((el) => { el.value = ''; });
    applyLiveColFilters();
    paintLiveSel();
  }

  function ensureExcelMenu() {
    let menu = document.getElementById('excel-cf-menu');
    if (menu) return menu;
    menu = document.createElement('div');
    menu.id = 'excel-cf-menu';
    menu.className = 'excel-cf';
    menu.hidden = true;
    menu.innerHTML = '<div class="excel-cf-actions"><button type="button" class="btn" data-cf-all>Select all</button><button type="button" class="btn" data-cf-none>Clear</button></div><input type="search" class="excel-cf-q" placeholder="Search this list…" autocomplete="off" /><div class="excel-cf-list"></div><p class="excel-cf-empty" hidden>No matches</p>';
    menu.addEventListener('input', (e) => {
      const q = String(e.target.value || '').trim().toLowerCase();
      if (!e.target.classList.contains('excel-cf-q')) return;
      let shown = 0;
      menu.querySelectorAll('.excel-cf-opt').forEach((row) => {
        const hit = !q || String(row.dataset.find || '').includes(q);
        row.hidden = !hit;
        row.classList.toggle('is-hidden', !hit);
        if (hit) shown += 1;
      });
      const empty = menu.querySelector('.excel-cf-empty');
      if (empty) empty.hidden = shown > 0;
    });
    menu.addEventListener('click', (e) => {
      const all = e.target.closest('[data-cf-all]');
      const none = e.target.closest('[data-cf-none]');
      if (!all && !none) return;
      const boxes = [...menu.querySelectorAll('.excel-cf-opt:not(.is-hidden) input[type="checkbox"]')];
      boxes.forEach((box) => { box.checked = !!all; box.dispatchEvent(new Event('change', { bubbles: true })); });
    });
    menu.addEventListener('change', (e) => {
      const box = e.target.closest('input[type="checkbox"]');
      if (!box || !menu.dataset.cf) return;
      const cur = cfPicked(menu.dataset.cf).filter((x) => x.toLowerCase() !== box.value.toLowerCase());
      if (box.checked) cur.push(box.dataset.label || box.value);
      if (cur.length) grid.filters[menu.dataset.cf] = cur;
      else delete grid.filters[menu.dataset.cf];
      saveLiveColFilters();
      applyLiveColFilters();
      const btn = gTable() && gTable().querySelector(`.live-cf-btn[data-cf="${CSS.escape(menu.dataset.cf)}"]`);
      if (btn) {
        const n = cur.length;
        btn.textContent = n ? String(n) : '▾';
        btn.classList.toggle('is-on', n > 0);
        if (btn.parentElement) btn.parentElement.classList.toggle('is-on', n > 0);
      }
    });
    document.body.appendChild(menu);
    return menu;
  }

  function openExcelFilter(btn) {
    const table = btn.closest('table');
    grid = table && table.id === 'my-table' ? sheetGrids.my : sheetGrids.live;
    const key = btn.dataset.cf;
    const idx = liveColIndex(key);
    if (idx < 0) return;
    const menu = ensureExcelMenu();
    const seen = new Map();
    liveDataRows().forEach((tr) => {
      const t = liveCellText(tr.cells[idx]) || '(blank)';
      if (!seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
    });
    const picked = new Set(cfPicked(key).map((v) => v.toLowerCase()));
    const values = [...seen.values()].sort((a, b) => a.localeCompare(b));
    menu.dataset.cf = key;
    menu.querySelector('.excel-cf-q').value = '';
    const emptyEl = menu.querySelector(':scope > .excel-cf-empty');
    if (emptyEl) emptyEl.hidden = values.length > 0;
    menu.querySelector('.excel-cf-list').innerHTML = values.map((v) => `<label class="excel-cf-opt" data-find="${esc(v.toLowerCase())}"><input type="checkbox" value="${esc(v)}" data-label="${esc(v)}" ${picked.has(v.toLowerCase()) ? 'checked' : ''} /> ${esc(v)}</label>`).join('')
      || '<p class="excel-cf-empty">No values</p>';
    const r = btn.getBoundingClientRect();
    menu.hidden = false;
    menu.style.top = `${Math.min(r.bottom + 4, window.innerHeight - 280)}px`;
    menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 220))}px`;
    menu.querySelector('.excel-cf-q').focus();
  }

  function closeExcelFilter() {
    const menu = document.getElementById('excel-cf-menu');
    if (menu) menu.hidden = true;
  }

  // ——— Live Sheet · cell selection + copy as table (every user) ———
  function liveSelBounds() {
    const s = grid.sel;
    if (!s) return null;
    const rows = liveVisibleRows();
    const r1 = rows.findIndex((tr) => tr.dataset.vin === s.anchor.vin);
    const r2 = rows.findIndex((tr) => tr.dataset.vin === s.focus.vin);
    const c1 = liveColIndex(s.anchor.key);
    const c2 = liveColIndex(s.focus.key);
    if (r1 < 0 || r2 < 0 || c1 < 0 || c2 < 0) return null;
    return {
      rows: rows.slice(Math.min(r1, r2), Math.max(r1, r2) + 1),
      c1: Math.min(c1, c2),
      c2: Math.max(c1, c2),
      focusTr: rows[r2],
      focusC: c2,
    };
  }

  let sheetDrag = null;
  let sheetDragMoved = false;

  function clearPaintedSel() {
    const painted = grid.selPaint;
    if (!painted) return;
    painted.range.forEach((td) => td.classList.remove('is-range', 'is-sel'));
    if (painted.focus) painted.focus.classList.remove('is-range', 'is-sel');
    painted.heads.forEach((th) => th.classList.remove('is-colsel'));
    grid.selPaint = null;
  }

  function paintLiveSel() {
    const table = gTable();
    if (!table) return;
    const b = liveSelBounds();
    const info = gInfo();
    const copyBtn = gCopy();
    const valBtn = gVals();
    const dragging = !!(sheetDrag && sheetDrag.active);
    if (!b) {
      clearPaintedSel();
      if (info && !grid.copyFlash && !dragging) info.textContent = 'Click a cell — VIN and entry boxes included — drag or Shift+click · Ctrl+C copies · double-click a VIN to open it';
      if (copyBtn) copyBtn.disabled = true;
      if (valBtn) valBtn.disabled = true;
      return;
    }
    const multi = b.rows.length > 1 || b.c1 !== b.c2;
    const nextRange = new Set();
    b.rows.forEach((tr) => {
      for (let c = b.c1; c <= b.c2; c += 1) {
        const td = tr.cells[c];
        if (td) nextRange.add(td);
      }
    });
    const focus = (b.focusTr && b.focusTr.cells[b.focusC]) || null;
    const prev = grid.selPaint || { range: new Set(), focus: null, heads: [] };
    prev.range.forEach((td) => {
      if (!nextRange.has(td)) td.classList.remove('is-range', 'is-sel');
    });
    nextRange.forEach((td) => {
      if (!prev.range.has(td)) td.classList.add('is-range');
    });
    if (prev.focus && prev.focus !== focus) prev.focus.classList.remove('is-sel');
    if (focus) focus.classList.add('is-sel', 'is-range');
    const head = table.tHead && table.tHead.rows[0];
    const nextHeads = [];
    if (head) {
      for (let c = b.c1; c <= b.c2; c += 1) if (head.cells[c]) nextHeads.push(head.cells[c]);
    }
    prev.heads.forEach((th) => {
      if (!nextHeads.includes(th)) th.classList.remove('is-colsel');
    });
    nextHeads.forEach((th) => {
      if (!prev.heads.includes(th)) th.classList.add('is-colsel');
    });
    grid.selPaint = { range: nextRange, focus, heads: nextHeads };
    if (dragging) return;
    const n = b.rows.length * (b.c2 - b.c1 + 1);
    if (info && !grid.copyFlash) {
      info.textContent = multi
        ? `${b.rows.length} row(s) × ${b.c2 - b.c1 + 1} column(s) · ${n} cells · Ctrl+C copies as a table with headers`
        : `${colPlainLabel(grid.cols[b.focusC])}: ${liveCellText(focus) || '(empty)'} · Ctrl+C to copy`;
    }
    if (copyBtn) {
      copyBtn.disabled = false;
      copyBtn.textContent = multi ? `Copy ${n} cells` : 'Copy';
    }
    if (valBtn) valBtn.disabled = !multi;
  }

  function sheetScrollParent(node) {
    let el = node && node.parentElement;
    while (el && el !== document.body) {
      const style = window.getComputedStyle(el);
      if (/(auto|scroll)/.test(style.overflowY) || /(auto|scroll)/.test(style.overflowX)) {
        if (el.scrollHeight > el.clientHeight + 4 || el.scrollWidth > el.clientWidth + 4) return el;
      }
      el = el.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  function moveSheetDrag(x, y) {
    if (!sheetDrag || !sheetDrag.active) return;
    const scroller = sheetDrag.scroller;
    if (scroller) {
      const box = scroller.getBoundingClientRect();
      const edge = 48;
      let dx = 0;
      let dy = 0;
      if (y < box.top + edge) dy = Math.round((y - (box.top + edge)) * 0.45);
      else if (y > box.bottom - edge) dy = Math.round((y - (box.bottom - edge)) * 0.45);
      if (x < box.left + edge) dx = Math.round((x - (box.left + edge)) * 0.45);
      else if (x > box.right - edge) dx = Math.round((x - (box.right - edge)) * 0.45);
      if (dx || dy) scroller.scrollBy(dx, dy);
    }
    const hit = document.elementFromPoint(x, y);
    const td = hit && hit.closest && hit.closest('tbody td');
    if (!td || !sheetDrag.table.contains(td) || !td.parentElement.dataset.vin) return;
    grid = sheetDrag.grid;
    const col = grid.cols && grid.cols[td.cellIndex];
    const sel = grid.sel;
    if (!col || !sel) return;
    if (sel.focus.vin === td.parentElement.dataset.vin && sel.focus.key === col.key) return;
    sheetDrag.moved = true;
    setLiveSel(td, true);
  }

  function setLiveSel(td, extend) {
    const tr = td && td.parentElement;
    const col = grid.cols && grid.cols[td.cellIndex];
    if (!tr || !tr.dataset.vin || !col) return;
    const point = { vin: tr.dataset.vin, key: col.key };
    if (extend && grid.sel) grid.sel = { anchor: grid.sel.anchor, focus: point };
    else grid.sel = { anchor: point, focus: point };
    paintLiveSel();
  }

  function stickyCoverLeft(td) {
    const table = td && td.closest('table');
    if (!table) return 0;
    const keys = ['num', 'employee', 'status', 'vin'];
    const col = grid.cols && grid.cols[td.cellIndex];
    let w = 0;
    keys.forEach((k) => {
      if (col && col.key === k) return;
      const th = table.querySelector(`thead tr.live-hrow th.col-${k}`);
      if (th && getComputedStyle(th).position === 'sticky') w += th.offsetWidth;
    });
    return w;
  }

  function stickyCoverTop(td) {
    const table = td && td.closest('table');
    if (!table || !table.tHead) return 0;
    return table.tHead.offsetHeight || 0;
  }

  function scrollActiveCellIntoView(td) {
    if (!td) return;
    const wrap = td.closest('.live-sheet-wrap') || sheetScrollParent(td);
    if (!wrap) {
      td.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      return;
    }
    const stickyW = stickyCoverLeft(td);
    const stickyH = stickyCoverTop(td);
    const box = td.getBoundingClientRect();
    const wrapBox = wrap.getBoundingClientRect();
    let dx = 0;
    let dy = 0;
    if (box.left < wrapBox.left + stickyW + 4) dx = box.left - (wrapBox.left + stickyW + 8);
    else if (box.right > wrapBox.right - 4) dx = box.right - wrapBox.right + 8;
    if (box.top < wrapBox.top + stickyH + 4) dy = box.top - (wrapBox.top + stickyH + 8);
    else if (box.bottom > wrapBox.bottom - 4) dy = box.bottom - wrapBox.bottom + 8;
    if (dx || dy) wrap.scrollBy(dx, dy);
  }

  function moveLiveSel(dRow, dCol, extend) {
    const rows = liveVisibleRows();
    if (!rows.length || !grid.sel) return;
    const rIdx = rows.findIndex((tr) => tr.dataset.vin === grid.sel.focus.vin);
    const cIdx = liveColIndex(grid.sel.focus.key);
    if (rIdx < 0 || cIdx < 0) return;
    const nr = Math.max(0, Math.min(rows.length - 1, rIdx + dRow));
    const nc = Math.max(0, Math.min((grid.cols || []).length - 1, cIdx + dCol));
    const td = rows[nr] && rows[nr].cells[nc];
    if (!td) return;
    setLiveSel(td, extend);
    scrollActiveCellIntoView(td);
  }

  function selectLiveColumn(idx, extend) {
    const rows = liveVisibleRows();
    const col = grid.cols && grid.cols[idx];
    if (!rows.length || !col) return;
    const startKey = extend && grid.sel ? grid.sel.anchor.key : col.key;
    grid.sel = {
      anchor: { vin: rows[0].dataset.vin, key: startKey },
      focus: { vin: rows[rows.length - 1].dataset.vin, key: col.key },
    };
    paintLiveSel();
  }

  function buildLiveCopy(withHeaders) {
    const b = liveSelBounds();
    if (!b || !grid.cols) return null;
    const cols = grid.cols.slice(b.c1, b.c2 + 1);
    const cells = b.rows.map((tr) => cols.map((_c, i) => liveCellText(tr.cells[b.c1 + i])));
    const single = cells.length === 1 && cols.length === 1;
    const heads = withHeaders && !single ? cols.map(colPlainLabel) : null;
    const tsvRows = heads ? [heads, ...cells] : cells;
    const text = tsvRows.map((r) => r.map((v) => String(v).replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\r\n');
    const asText = (v) => (/^0\d|^\d{11,}$/.test(v) || (v.length >= 11 && /[A-Za-z]/.test(v) && /\d/.test(v))
      ? ' style="mso-number-format:\'\\@\';border:1px solid #cbd5e1;padding:4px 8px"'
      : ' style="border:1px solid #cbd5e1;padding:4px 8px"');
    const thStyle = 'background:#1e3a5f;color:#ffffff;font-weight:bold;border:1px solid #94a3b8;padding:5px 8px;text-align:left';
    const html = `<table border="1" cellspacing="0" style="border-collapse:collapse;font-family:Calibri,'Segoe UI',Arial,sans-serif;font-size:11pt">${
      heads ? `<thead><tr>${heads.map((h) => `<th style="${thStyle}">${esc(h)}</th>`).join('')}</tr></thead>` : ''
    }<tbody>${cells.map((r) => `<tr>${r.map((v) => `<td dir="auto"${asText(v)}>${esc(v)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
    return { text, html, cells: cells.length * cols.length, rows: cells.length, cols: cols.length, single };
  }

  let livePendingCopy = null;

  function flashLiveCopy(payload) {
    const info = gInfo();
    if (!info || !payload) return;
    const painted = grid;
    grid.copyFlash = true;
    info.textContent = payload.single
      ? 'Copied ✓'
      : `Copied ✓ ${payload.rows} row(s) × ${payload.cols} column(s)${payload.withHeaders ? ' as a table with headers' : ' · values only'} — paste into Excel, email or WhatsApp Web`;
    info.classList.add('is-flash');
    clearTimeout(grid.copyTimer);
    grid.copyTimer = setTimeout(() => {
      painted.copyFlash = false;
      info.classList.remove('is-flash');
      const prev = grid;
      grid = painted;
      paintLiveSel();
      grid = prev;
    }, 2600);
  }

  document.addEventListener('copy', (e) => {
    if (!livePendingCopy || !e.clipboardData) return;
    const payload = livePendingCopy;
    e.clipboardData.setData('text/plain', payload.text);
    if (!payload.single) e.clipboardData.setData('text/html', payload.html);
    e.preventDefault();
    livePendingCopy = null;
    flashLiveCopy(payload);
  });

  function copyLiveSelection(withHeaders = true) {
    const payload = buildLiveCopy(withHeaders);
    if (!payload) return false;
    payload.withHeaders = withHeaders;
    livePendingCopy = payload;
    const ta = document.createElement('textarea');
    ta.value = payload.text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0';
    document.body.appendChild(ta);
    const back = document.activeElement;
    ta.focus();
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    if (back && back.focus) {
      try { back.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
    if (ok) return true;
    livePendingCopy = null;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(payload.text).then(() => flashLiveCopy(payload)).catch(() => {
        const info = gInfo();
        if (info) info.textContent = 'Copy failed — click a cell, then press Ctrl+C';
      });
      return true;
    }
    const info = gInfo();
    if (info) info.textContent = 'Copy failed — click a cell, then press Ctrl+C';
    return false;
  }

  function afterLiveRender(keepCf) {
    const table = gTable();
    if (!table) return;
    const head = table.tHead && table.tHead.rows[0];
    if (head) table.style.setProperty('--live-ftop', `${head.offsetHeight || 30}px`);
    applyLiveColFilters();
    paintLiveSel();
    if (keepCf) {
      const el = $(`.live-cf[data-cf="${CSS.escape(keepCf.key)}"]`, table);
      if (el) {
        el.focus({ preventScroll: true });
        try { el.setSelectionRange(keepCf.start, keepCf.end); } catch { /* search inputs */ }
      }
    }
  }

  function isTypingTarget(el) {
    if (!el) return false;
    const tag = (el.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'select' || tag === 'textarea' || el.isContentEditable;
  }

  function bindLiveSheetGrid(prefix = 'live') {
    const g = sheetGrids[prefix] || sheetGrids.live;
    const table = $(`#${g.prefix}-table`);
    if (!table || table.dataset.gridBound) return;
    table.dataset.gridBound = '1';
    const use = () => { grid = g; };
    let cfTimer = null;

    table.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      use();
      const th = e.target.closest('thead tr.live-hrow th');
      if (e.target.closest('.col-grip')) return;
      if (th && !e.target.closest('input, label')) {
        e.preventDefault();
        selectLiveColumn(th.cellIndex, e.shiftKey);
        return;
      }
      const td = e.target.closest('tbody td');
      if (!td || !td.parentElement.dataset.vin) return;
      if (e.target.closest('.sel-check, .sel-all, label.sel-cell')) return;
      const col = grid.cols && grid.cols[td.cellIndex];
      const sameCell = !!(col && grid.sel
        && grid.sel.anchor.key === col.key && grid.sel.focus.key === col.key
        && grid.sel.anchor.vin === td.parentElement.dataset.vin
        && grid.sel.focus.vin === td.parentElement.dataset.vin);
      const control = e.target.closest('input.cell-edit, select.cell-edit, textarea.cell-edit');
      if (control && sameCell && !e.shiftKey) return;
      if (!e.target.closest('button, input.city-find')) e.preventDefault();
      if (isTypingTarget(document.activeElement) && !e.target.closest('button, input.city-find')) document.activeElement.blur();
      setLiveSel(td, e.shiftKey);
      sheetDragMoved = false;
      sheetDrag = {
        active: true,
        moved: false,
        grid: g,
        table,
        scroller: sheetScrollParent(table),
        x: e.clientX,
        y: e.clientY,
        frame: 0,
      };
      table.classList.add('is-dragging');
    });
    if (!window.__dtxSheetDrag) {
      window.__dtxSheetDrag = true;
      document.addEventListener('pointermove', (e) => {
        if (!sheetDrag || !sheetDrag.active) return;
        if (e.buttons === 0) return;
        sheetDrag.x = e.clientX;
        sheetDrag.y = e.clientY;
        if (sheetDrag.frame) return;
        sheetDrag.frame = requestAnimationFrame(() => {
          if (!sheetDrag) return;
          sheetDrag.frame = 0;
          moveSheetDrag(sheetDrag.x, sheetDrag.y);
        });
      });
      document.addEventListener('mouseup', () => {
        if (!sheetDrag) return;
        const dragged = sheetDrag;
        sheetDrag = null;
        if (dragged.frame) cancelAnimationFrame(dragged.frame);
        dragged.table.classList.remove('is-dragging');
        sheetDragMoved = dragged.moved;
        grid = dragged.grid;
        paintLiveSel();
        setTimeout(() => { sheetDragMoved = false; }, 0);
      });
    }
    table.addEventListener('click', (e) => {
      if (sheetDragMoved && e.target.closest('a, button')) {
        e.preventDefault();
        e.stopPropagation();
      }
      const cfBtn = e.target.closest('.live-cf-btn');
      if (cfBtn) {
        e.preventDefault();
        e.stopPropagation();
        use();
        openExcelFilter(cfBtn);
        return;
      }
      const clr = e.target.closest('[data-cf-clear]');
      if (clr) {
        use();
        clearLiveColFilters();
      }
    }, true);

    table.addEventListener('input', (e) => {
      const el = e.target.closest('.live-cf');
      if (!el) return;
      use();
      grid.filters[el.dataset.cf] = el.value;
      saveLiveColFilters();
      clearTimeout(cfTimer);
      cfTimer = setTimeout(() => {
        use();
        applyLiveColFilters();
        paintLiveSel();
      }, 160);
    });
    table.addEventListener('focusin', (e) => {
      const el = e.target.closest('.live-cf');
      if (!el) return;
      use();
      fillLiveCfList(el.dataset.cf);
    });

    if (prefix === 'live') {
    document.addEventListener('keydown', (e) => {
        if (document.querySelector('#vin-drawer-back.open')) {
          if (String(e.key || '').toLowerCase() === 'escape') {
            e.preventDefault();
            closeVinDrawer();
          }
          return;
        }
        const onMy = state.view === 'my' || state.view === 'mine';
        const onLive = state.view === 'live';
        if (!onMy && !onLive) return;
        grid = onMy ? sheetGrids.my : sheetGrids.live;
        if (!grid.sel) return;
      const active = document.activeElement;
      if (isTypingTarget(active)) return;
      const k = String(e.key || '').toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === 'c') {
        e.preventDefault();
        copyLiveSelection(true);
      } else if (k === 'escape') {
          grid.sel = null;
        paintLiveSel();
      } else if (k === 'arrowup' || k === 'arrowdown' || k === 'arrowleft' || k === 'arrowright') {
        e.preventDefault();
        const dRow = k === 'arrowup' ? -1 : k === 'arrowdown' ? 1 : 0;
        const dCol = k === 'arrowleft' ? -1 : k === 'arrowright' ? 1 : 0;
        moveLiveSel(dRow, dCol, e.shiftKey);
      }
    });
    }

    const copyBtn = $(`#${g.prefix}-copy-btn`);
    if (copyBtn) copyBtn.addEventListener('click', () => { use(); copyLiveSelection(true); });
    const valBtn = $(`#${g.prefix}-copy-values`);
    if (valBtn) valBtn.addEventListener('click', () => { use(); copyLiveSelection(false); });
    const clearBtn = $(`#${g.prefix}-cf-clear`);
    if (clearBtn) clearBtn.addEventListener('click', () => { use(); clearLiveColFilters(); });
  }

  function bindSelChecks(table, rows) {
    $$('.sel-check', table).forEach((cb) => cb.addEventListener('change', () => setSelected(cb.dataset.vin, cb.checked)));
    const all = $('.sel-all', table);
    if (!all) return;
    const visibleRows = () => rows.filter((r) => {
      const tr = table.querySelector(`tbody tr[data-vin="${CSS.escape(r.vin)}"]`);
      return !tr || tr.style.display !== 'none';
    });
    all.checked = rows.length > 0 && rows.every((r) => state.selected.has(r.vin));
    all.addEventListener('change', () => {
      const vis = visibleRows();
      vis.forEach((r) => {
        if (all.checked) state.selected.add(r.vin);
        else state.selected.delete(r.vin);
      });
      rememberSelInfo(rows);
      saveSelection();
      $$('.sel-check', table).forEach((cb) => {
        const tr = cb.closest('tr');
        if (tr && tr.style.display === 'none') return;
        cb.checked = all.checked;
        tr.classList.toggle('selected', all.checked);
      });
      renderSelBars();
    });
  }

  // ——— My VINs ———
  function scheduleColumns() {
    return [
      ['Proforma', (r) => esc(na(r.raw.proformaDate))],
      ['Order', (r) => esc(na(r.raw.salesOrder))],
      ['VIN', (r) => `<button type="button" class="vin-link" data-vin="${esc(r.vin)}">${esc(r.vin)}</button>`],
      ['Sales Type', (r) => esc(na(r.raw.salesType))],
      ['Product', (r) => esc(na(r.raw.product))],
      ['S/A', (r) => esc(na(r.raw.salesAdvisor))],
      ['GT Loc', (r) => esc(na(r.raw.gtLocation))],
      ['Veh Loc', (r) => esc(na(r.raw.vehicleLocation))],
      ['Guest Exp', (r) => editableControl(r.vin, 'guestCenter', 'yn', r.ops.guestCenter)],
      ['Appointment', (r) => appointmentCellHtml(r)],
      ['Status', (r) => editableControl(r.vin, 'opsStatus', 'status', r.ops.opsStatus)],
      ['إرسال الضيف', (r) => editableControl(r.vin, 'guestSentDate', 'date', r.ops.guestSentDate)],
      ['استلام التواقيع', (r) => editableControl(r.vin, 'signatureReceivedDate', 'date', r.ops.signatureReceivedDate)],
      ['إرسال للحسابات', (r) => editableControl(r.vin, 'accountsSentDate', 'date', r.ops.accountsSentDate)],
      ['موافقة الحسابات', (r) => editableControl(r.vin, 'accountsApprovalDate', 'date', r.ops.accountsApprovalDate)],
      ['VIN 1502', (r) => editableControl(r.vin, 'vin1502', 'yn', r.ops.vin1502)],
      ['ملف المرور', (r) => editableControl(r.vin, 'trafficFile', 'yn', r.ops.trafficFile)],
      ['Traffic Fees', (r) => editableControl(r.vin, 'trafficFeesOps', 'yn', r.ops.trafficFeesOps)],
      ['Insurance', (r) => editableControl(r.vin, 'insuranceOps', 'yn', r.ops.insuranceOps)],
      ['إصدار الاستمارة', (r) => editableControl(r.vin, 'registrationIssueDate', 'date', r.ops.registrationIssueDate)],
      ['مدينة الترحيل', (r) => editableControl(r.vin, 'transferCity', 'city', r.ops.transferCity)],
      ['الناقل', (r) => (canAssignCarrier()
        ? editableControl(r.vin, 'carrier', 'carrier', r.ops.carrier)
        : readOnlyValue('carrier', r.ops.carrier)) + carrierChangeNote(r.ops)],
      ['ملاحظات', (r) => editableControl(r.vin, 'notes', 'notes', r.ops.notes)],
      ['Open', (r) => `<button type="button" class="btn vin-link" data-vin="${esc(r.vin)}">Full edit</button>`],
    ];
  }

  function setFilterValue(key, value, on) {
    const cur = filterList(state.liveFilters[key]).filter((x) => x !== value);
    if (on) cur.push(value);
    state.liveFilters[key] = cur;
    loadLiveSheet().catch((e) => alert(e.message));
    scrollSheetToStart();
  }

  function clearLiveSearchFilters() {
    state.liveFilters = blankLiveFilters(true);
    syncSearchInputs('');
    state.liveOnlySelected = false;
    closeExcelFilter();
    grid = sheetGrids.live;
    grid.filters = {};
    saveLiveColFilters();
    loadLiveSheet().catch((e) => alert(e.message));
    scrollSheetToStart();
  }

  function paintMultiFilter(id, options, selected, onToggle) {
    const root = document.getElementById(id);
    if (!root) return;
    const btn = root.querySelector('.multi-filter-btn');
    const menu = root.querySelector('.multi-filter-menu');
    const picked = filterList(selected);
    if (btn) {
      btn.textContent = picked.length ? picked.map((v) => {
        const hit = options.find((o) => o.value === v);
        return hit ? hit.label : v;
      }).join(' · ') : (btn.dataset.empty || 'All');
      btn.classList.toggle('is-on', picked.length > 0);
    }
    if (!menu || menu.dataset.open === '1') return;
    menu.innerHTML = `<div class="multi-filter-actions"><button type="button" class="btn" data-mf-all>Select all</button><button type="button" class="btn" data-mf-none>Clear</button></div>${
      options.map((o) => `<label class="multi-filter-opt"><input type="checkbox" value="${esc(o.value)}" ${picked.includes(o.value) ? 'checked' : ''} /> ${esc(o.label)}</label>`).join('')
      || '<span class="hint">No choices</span>'
    }`;
    menu.querySelectorAll('input').forEach((el) => {
      el.addEventListener('change', () => onToggle(el.value, el.checked));
    });
    const allBtn = menu.querySelector('[data-mf-all]');
    const noneBtn = menu.querySelector('[data-mf-none]');
    if (allBtn) allBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      options.forEach((o) => { if (!picked.includes(o.value)) onToggle(o.value, true); });
    });
    if (noneBtn) noneBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      picked.forEach((v) => onToggle(v, false));
    });
  }

  async function loadMy({ silent = false } = {}) {
    paintMultiFilter('my-status-filter', (state.meta.statuses || []).map((s) => ({ value: s, label: s })), state.myFilters.status, (value, on) => {
      const cur = filterList(state.myFilters.status).filter((x) => x !== value);
      if (on) cur.push(value);
      state.myFilters.status = cur;
      loadMy().catch((e) => alert(e.message));
    });
    grid = sheetGrids.my;
    const own = state.view === 'mine' || !isManager();
    const titleEl = $('#my-title');
    const descEl = $('#my-desc');
    const monthNote = state.liveFilters.month ? ` · ${state.liveFilters.month}` : ' · all months';
    if (titleEl) titleEl.textContent = own ? 'My VINs' : 'All VINs';
    if (descEl) {
      descEl.textContent = own
        ? `VIN numbers assigned to you${monthNote}. Edits save automatically.`
        : `Every VIN on the sheet${monthNote}. Edit, assign, or hand over.`;
    }
    const monthHint = $('#my-month-hint');
    if (monthHint) monthHint.textContent = state.liveFilters.month ? `Showing ${state.liveFilters.month}` : 'Showing all months';
    const monthInp = $('#my-month');
    if (monthInp && monthInp.value !== (state.liveFilters.month || '')) monthInp.value = state.liveFilters.month || '';
    const myParams = {
      q: state.myFilters.q,
      status: state.myFilters.status,
      month: state.liveFilters.month || '',
    };
    const myKey = `my:${JSON.stringify(myParams)}`;
    const data = await fetchLive(myParams, state.liveRevFilter === myKey ? state.liveRev : '');
    if (data && data.unchanged) return;
    state.liveRev = data.rev || '';
    state.liveRevFilter = myKey;
    const table = $('#my-table');
    const active = document.activeElement;
    if (silent && table && active && table.contains(active) && (
      (active.classList && (active.classList.contains('cell-edit') || active.classList.contains('live-cf')))
      || appointmentBeingEdited(table)
    )) {
      clearTimeout(state.liveRetry);
      state.liveRetry = setTimeout(() => refreshViewSilent().catch(() => {}), 700);
      return;
    }
    const sourceRows = own ? (data.rows || []).filter(isMine) : (data.rows || []);
    const w = myWorkload(sourceRows);
    const typeKpis = Object.entries(w.bySalesType).sort((a, b) => b[1] - a[1]).slice(0, 6)
      .map(([l, v]) => [l, v, 'info']);
    $('#my-kpis').innerHTML = [
      ['Assigned', w.assigned, ''],
      ['Completed', w.completed, 'ok'],
      ['Remaining', w.remaining, 'warn'],
      ['Progress %', `${w.progress}%`, 'info'],
      ...typeKpis,
    ].map(([l, v, c]) => kpiHtml(l, v, c, l.includes('Progress') ? w.progress : (l === 'Completed' && w.assigned ? Math.round((w.completed / w.assigned) * 100) : null))).join('');

    const cols = [
      {
        key: 'num',
        label: '<input type="checkbox" class="checkbox sel-all" title="Select all shown" />',
        raw: true,
        html: (r, i) => `<label class="sel-cell"><input type="checkbox" class="checkbox sel-check" data-vin="${esc(r.vin)}" ${state.selected.has(r.vin) ? 'checked' : ''} /><span>${i + 1}</span></label>`,
      },
      { key: 'employee', label: 'Employee', html: (r) => `<b>${esc(na(r.ops.assignedEmployeeName))}</b>` },
      { key: 'status', label: 'Status', html: (r) => (r.canEdit ? editableControl(r.vin, 'opsStatus', 'status', r.ops.opsStatus) : readOnlyValue('status', r.ops.opsStatus)) },
      { key: 'vin', label: 'VIN', html: (r) => `<button type="button" class="vin-link" data-vin="${esc(r.vin)}">${esc(r.vin)}</button>${r.ops && r.ops.replacementOf ? `<div class="hint">Replacement for ${esc(r.ops.replacementOf)} removed</div>` : ''}` },
      { key: 'proforma', label: 'Proforma', html: (r) => esc(na(r.raw.proformaDate)) },
      { key: 'order', label: 'Order', html: (r) => esc(na(r.raw.salesOrder)) },
      { key: 'product', label: 'Product', html: (r) => esc(na(r.raw.product)) },
      ...customerColumns(),
      { key: 'salestype', label: 'Sales Type', html: (r) => esc(na(r.raw.salesType)) },
      { key: 'sa', label: 'S/A', html: (r) => esc(na(r.raw.salesAdvisor)) },
      { key: 'guest', label: 'Guest Exp', html: (r) => (r.canEdit ? editableControl(r.vin, 'guestCenter', 'yn', r.ops.guestCenter) : readOnlyValue('yn', r.ops.guestCenter)) },
      { key: 'appt', label: 'Appointment', html: (r) => appointmentCellHtml(r) },
      { key: 'gt', label: 'GT Loc', html: (r) => esc(na(r.raw.gtLocation)) },
      { key: 'veh', label: 'Veh Loc', html: (r) => esc(na(r.raw.vehicleLocation)) },
      { key: 'guestsent', label: 'إرسال الضيف', html: (r) => (r.canEdit ? editableControl(r.vin, 'guestSentDate', 'date', r.ops.guestSentDate) : readOnlyValue('date', r.ops.guestSentDate)) },
      { key: 'sig', label: 'استلام التواقيع', html: (r) => (r.canEdit ? editableControl(r.vin, 'signatureReceivedDate', 'date', r.ops.signatureReceivedDate) : readOnlyValue('date', r.ops.signatureReceivedDate)) },
      { key: 'accsent', label: 'إرسال للحسابات', html: (r) => (r.canEdit ? editableControl(r.vin, 'accountsSentDate', 'date', r.ops.accountsSentDate) : readOnlyValue('date', r.ops.accountsSentDate)) },
      { key: 'accok', label: 'موافقة الحسابات', html: (r) => (r.canEdit ? editableControl(r.vin, 'accountsApprovalDate', 'date', r.ops.accountsApprovalDate) : readOnlyValue('date', r.ops.accountsApprovalDate)) },
      { key: 'vin1502', label: 'VIN 1502', html: (r) => (r.canEdit ? editableControl(r.vin, 'vin1502', 'yn', r.ops.vin1502) : readOnlyValue('yn', r.ops.vin1502)) },
      { key: 'traffic', label: 'ملف المرور', html: (r) => (r.canEdit ? editableControl(r.vin, 'trafficFile', 'yn', r.ops.trafficFile) : readOnlyValue('yn', r.ops.trafficFile)) },
      { key: 'fees', label: 'Traffic Fees', html: (r) => (r.canEdit ? editableControl(r.vin, 'trafficFeesOps', 'yn', r.ops.trafficFeesOps) : readOnlyValue('yn', r.ops.trafficFeesOps)) },
      { key: 'ins', label: 'Insurance', html: (r) => (r.canEdit ? editableControl(r.vin, 'insuranceOps', 'yn', r.ops.insuranceOps) : readOnlyValue('yn', r.ops.insuranceOps)) },
      { key: 'reg', label: 'إصدار الاستمارة', html: (r) => (r.canEdit ? editableControl(r.vin, 'registrationIssueDate', 'date', r.ops.registrationIssueDate) : readOnlyValue('date', r.ops.registrationIssueDate)) },
      { key: 'city', label: 'مدينة الترحيل', html: (r) => editableControl(r.vin, 'transferCity', 'city', r.ops.transferCity) },
      { key: 'carrier', label: 'الناقل', html: (r) => (canAssignCarrier() ? editableControl(r.vin, 'carrier', 'carrier', r.ops.carrier) : readOnlyValue('carrier', r.ops.carrier)) + carrierChangeNote(r.ops) },
      { key: 'notes', label: 'ملاحظات', html: (r) => (r.canEdit ? editableControl(r.vin, 'notes', 'notes', r.ops.notes) : readOnlyValue('notes', r.ops.notes)) },
      { key: 'updated', label: 'Updated', html: (r) => esc(formatLocal(r.ops.updatedAt) || '—') },
      { key: 'by', label: 'By', html: (r) => esc(na(r.ops.updatedBy)) },
    ];
    if (silent && excelMenuOpen()) return;
    const visCols = visibleCols(cols);
    grid.cols = visCols;
    const cfOn = activeLiveColRules().length;
    const frow = `<tr class="live-frow">${visCols.map((c) => (c.key === 'num'
      ? `<th class="col-num">${cfOn ? '<button type="button" class="live-cf-x" data-cf-clear title="Clear column filters">✕</button>' : ''}</th>`
      : colFilterButton(c))).join('')}</tr>`;
    const filtered = !!(state.myFilters.q || filterList(state.myFilters.status).length);
    const empty = filtered
      ? 'No VINs match your search/filters'
      : (own ? 'No VINs assigned to you yet.' : 'No VINs on the sheet yet.');
    table.classList.toggle('has-custom-order', !stickyLooksDefault(visCols));
    table.innerHTML = `<thead><tr class="live-hrow">${visCols.map((c) => `<th class="col-${c.key}" data-col="${esc(c.key)}">${headCell(c)}</th>`).join('')}</tr>${frow}</thead>
      <tbody>${w.rows.map((r, i) => `<tr class="${statusRowClass(r.ops.opsStatus)}${isGuestYes(r) ? ' row-guest-exp' : ''}${state.selected.has(r.vin) ? ' selected' : ''}" data-vin="${esc(r.vin)}">${visCols.map((c) =>
        `<td class="col-${c.key}">${c.html(r, i)}</td>`).join('')}</tr>`).join('')
        || emptySheetRow(visCols.length, empty, 'my')}</tbody>`;
    bindColDrag(table);
    $$('.vin-link', table).forEach((b) => b.addEventListener('dblclick', () => openVin(b.dataset.vin)));
    bindEditableCells(table);
    bindScheduleAppointments(table);
    bindSelChecks(table, w.rows);
    $('#my-pager').innerHTML = `<span>${w.assigned} VIN(s) · all on this page</span>`;
    renderSelBars();
    afterLiveRender(null);
    applyDensity();
    const clearBtn = table.querySelector('[data-clear-sheet="my"]');
    if (clearBtn) clearBtn.addEventListener('click', () => {
      state.myFilters = { q: '', status: [] };
      if ($('#my-q')) $('#my-q').value = '';
      loadMy().catch((e) => alert(e.message));
    });
  }

  // ——— Appointment (Ruba · Guest Exp = Yes) ———
  async function loadAppointmentBadge() {
    if (!canManageAppointments()) return;
    try {
      const data = await api('/appointments');
      state.appointmentOpen = data.open || 0;
      state.appointmentDue = data.due || 0;
      renderNav();
    } catch {
      /* keep last badge */
    }
  }

  async function loadAppointments({ silent = false } = {}) {
    const data = await api('/appointments');
    state.appointmentOpen = data.open || 0;
    state.appointmentDue = data.due || 0;
    renderNav();
    const kpis = $('#appt-kpis');
    if (kpis) {
      kpis.innerHTML = [
        ['Guest Exp Yes', data.total || 0, ''],
        ['Need time', data.open || 0, 'warn'],
        ['Due now', data.due || 0, 'bad'],
      ].map(([l, v, c]) => kpiHtml(l, v, c)).join('');
    }
    const host = $('#appt-list');
    if (!host) return;
    const active = document.activeElement;
    if (silent && active && host.contains(active) && (active.tagName === 'INPUT' || active.tagName === 'BUTTON')) {
      tickGuestTimers();
      return;
    }
    const rows = data.rows || [];
    if (!rows.length) {
      host.innerHTML = '<p class="appt-empty">No Guest Exp cars yet. When anyone marks Guest Exp = Yes, the VIN appears here so you can set the appointment.</p>';
      return;
    }
    host.innerHTML = rows.map((r) => {
      const at = (r.ops && r.ops.guestCollectAt) || '';
      const due = !!(parseGuestAt(at) && parseGuestAt(at) <= Date.now());
      const parts = splitLocalAt(at);
      const note = (r.ops && r.ops.guestCollectNote) || '';
      return `<article class="appt-card ${at ? '' : 'is-open'} ${due ? 'is-due' : ''}" data-vin="${esc(r.vin)}">
        <div class="appt-head">
          <div class="appt-vin">
            <button type="button" class="vin-link" data-vin="${esc(r.vin)}">${esc(r.vin)}</button>
            <span class="guest-badge">Guest Exp</span>
            ${statusBadge(r.ops && r.ops.opsStatus)}
          </div>
          ${guestTimerHtml(r.ops)}
        </div>
        <div class="appt-meta">
          <span>${esc(na(r.raw.userName))}</span>
          <span>${esc(na(r.raw.product))}</span>
          <span>${esc(na(r.ops.assignedEmployeeName))}</span>
          ${r.raw.phone ? `<a href="tel:${esc(r.raw.phone)}" class="phone-link">${esc(r.raw.phone)}</a>` : ''}
        </div>
        <form class="appt-form" data-vin="${esc(r.vin)}">
          <label>Date <input type="date" name="date" required value="${esc(parts.date)}" /></label>
          <label>Time <input type="time" name="time" required value="${esc(parts.time)}" /></label>
          <label class="grow">Note <input type="text" name="note" value="${esc(note)}" placeholder="Visit note…" /></label>
          <button type="submit" class="btn-primary" style="width:auto">Save appointment</button>
        </form>
      </article>`;
    }).join('');
    $$('.vin-link', host).forEach((b) => b.addEventListener('click', () => openVin(b.dataset.vin)));
    $$('.appt-form', host).forEach((form) => form.addEventListener('submit', (e) => {
      e.preventDefault();
      saveAppointment(form).catch((err) => alert(err.message || 'Could not save appointment'));
    }));
  }

  async function saveAppointment(form) {
    const vin = form.dataset.vin;
    const date = form.querySelector('[name="date"]').value;
    const time = form.querySelector('[name="time"]').value;
    const note = form.querySelector('[name="note"]').value;
    const btn = form.querySelector('button[type="submit"]');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Saving…';
    }
    try {
      await api(`/vehicles/${encodeURIComponent(vin)}/appointment`, {
        method: 'POST',
        json: { date, time, note },
      });
      if (state.view === 'my' || state.view === 'mine') await loadMy();
      else if (state.view === 'live') await loadLiveSheet();
      else await loadAppointments();
      loadAppointmentBadge().catch(() => {});
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = form.classList.contains('sched-appt-form') ? 'Save' : 'Save appointment';
      }
    }
  }

  // ——— VIN drawer ———
  function isArabic(text) {
    return /[\u0600-\u06FF]/.test(String(text || ''));
  }

  function buildDrawerHtml(v, readOnly) {
    const ro = (label, val) => `<div class="field is-ro" dir="auto"><label dir="auto">${esc(label)}</label><div class="field-value" dir="auto">${esc(na(val))}</div></div>`;
    const yn = (key, label, val) => (readOnly ? ro(label, val)
      : `<div class="field" dir="auto"><label dir="auto">${esc(label)}</label>
        <div class="yn" data-yn="${key}" role="group" aria-label="${esc(label)}">
          <button type="button" class="yes ${val === 'Yes' ? 'active' : ''}" data-v="Yes" aria-pressed="${val === 'Yes'}">YES</button>
          <button type="button" class="no ${val === 'No' ? 'active' : ''}" data-v="No" aria-pressed="${val === 'No'}">NO</button>
        </div></div>`);
    const dt = (key, label, val) => (readOnly ? ro(label, val)
      : `<div class="field" dir="auto"><label dir="auto">${esc(label)}</label><input type="date" data-ops="${key}" value="${esc(val || '')}" /></div>`);
    const sel = (key, label, list, val, placeholder) => (readOnly ? ro(label, val)
      : `<div class="field" dir="auto"><label dir="auto">${esc(label)}</label>
        <select data-ops="${key}"><option value="">${placeholder}</option>${list.map((s) =>
          `<option value="${esc(s)}" ${val === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></div>`);

    return `
      <div class="drawer-head">
        <div>
          <h2>${esc(na(v.raw.product))}</h2>
          <div class="meta-row">
            <span class="badge info">${esc(v.vin)}</span>
            <span class="badge">${esc(na(v.raw.salesOrder))}</span>
            ${statusBadge(v.ops.opsStatus)}
            <span class="badge">${esc(na(v.ops.assignedEmployeeName))}</span>
            ${readOnly ? '<span class="badge warn">View only</span>' : ''}
          </div>
        </div>
        <button type="button" class="btn" id="drawer-close">Close</button>
      </div>
      <div class="detail-grid">
        <div class="card">
          <h2>Vehicle information</h2>
          <p class="hint">Raw Data (read-only)</p>
          ${rawChangeNote(v.ops)}
          ${[
            ['Proforma Date', v.raw.proformaDate], ['Sales Order', v.raw.salesOrder],
            ...(showCustomerFields() ? [
              ['Customer', v.raw.userName],
              ['Invoice Owner', v.raw.invoiceOwner],
              ['Phone', v.raw.phone],
            ] : []),
            ['Sales Type', v.raw.salesType], ['S/A', v.raw.salesAdvisor],
            ['GT Location', v.raw.gtLocation], ['Vehicle Location', v.raw.vehicleLocation],
            ['PIC', v.raw.pic],
          ].map(([l, val]) => ro(l, val)).join('')}
        </div>
        <div class="card">
          <h2>Delivery information${readOnly ? ' (teammate — view only)' : ''}</h2>
          <p class="hint">${readOnly
            ? (canAssignCarrier()
              ? 'You set الناقل and the transfer city. Other fields stay with the assigned employee.'
              : 'You can set the transfer city. Other fields stay with the assigned employee.')
            : 'Employee updates · saves immediately'}</p>
          <div id="save-line" class="save-toast" hidden>Saved ✓</div>
          ${dt('guestSentDate', 'تاريخ إرسال الضيف', v.ops.guestSentDate)}
          ${sel('guestCenter', 'Guest Exp', ['Yes', 'No'], v.ops.guestCenter, '—')}
          ${isGuestYes(v) ? `<div class="field"><label>Appointment</label><div>${guestTimerHtml(v.ops)}${v.ops.guestCollectNote ? ` <span class="hint">${esc(v.ops.guestCollectNote)}</span>` : ''}</div></div>` : ''}
          ${dt('signatureReceivedDate', 'تاريخ استلام التواقيع من الضيف', v.ops.signatureReceivedDate)}
          ${dt('accountsSentDate', 'تاريخ إرسال الملف للحسابات', v.ops.accountsSentDate)}
          ${dt('accountsApprovalDate', 'تاريخ موافقة الحسابات', v.ops.accountsApprovalDate)}
          ${readOnly
            ? ro('Status', v.ops.opsStatus)
            : `<div class="field"><label>Status</label>${String(v.ops.opsStatus || '').trim()
              ? `${stickyControl(v.vin, 'opsStatus', v.ops.opsStatus)}<p class="hint">Set once. Double-click to change.</p>`
              : `<select class="cell-edit" data-ops="opsStatus" data-field="opsStatus" data-vin="${esc(v.vin)}">${choiceOptionsHtml('opsStatus', '', true)}</select>`}</div>`}
          ${yn('vin1502', 'Current VIN 1502?', v.ops.vin1502)}
          ${yn('trafficFile', 'ملف المرور', v.ops.trafficFile)}
          ${yn('trafficFeesOps', 'Traffic Fees', v.ops.trafficFeesOps)}
          ${yn('insuranceOps', 'Insurance', v.ops.insuranceOps)}
          ${dt('registrationIssueDate', 'تاريخ إصدار الاستمارة', v.ops.registrationIssueDate)}
          <div class="field"><label>مدينة الترحيل</label>
            <input class="city-find" data-ops="transferCity" value="${esc(v.ops.transferCity || '')}" placeholder="ابحث عن مدينة…" autocomplete="off" spellcheck="false" />
          </div>
          ${(canAssignCarrier())
            ? `<div class="field"><label>الناقل</label>${String(v.ops.carrier || '').trim()
              ? `${stickyControl(v.vin, 'carrier', v.ops.carrier)}<p class="hint">Assigned once. Double-click to reassign.</p>`
              : `<select class="cell-edit" data-ops="carrier" data-field="carrier" data-vin="${esc(v.vin)}">${choiceOptionsHtml('carrier', '', true)}</select>`}</div>`
            : ro('الناقل', v.ops.carrier)}
          ${carrierChangeNote(v.ops)}
          ${readOnly
            ? `<div class="field"><label>ملاحظات</label><textarea readonly>${esc(v.ops.notes || '')}</textarea></div>`
            : `<div class="field"><label>ملاحظات</label><textarea data-ops="notes" rows="3">${esc(v.ops.notes || '')}</textarea></div>`}
          <p class="hint" id="last-updated">Last updated: ${esc(formatLocal(v.ops.updatedAt) || '—')}</p>
        </div>
      </div>`;
  }

  let drawerReturnFocus = null;

  function closeVinDrawer() {
    const back = $('#vin-drawer-back');
    if (back) back.classList.remove('open');
    const vin = state._drawerVin || drawerReturnFocus;
    state._drawerVin = '';
    flushPendingOps().catch(() => {});
    const focusVin = drawerReturnFocus || vin;
    drawerReturnFocus = null;
    if (focusVin) {
      const cell = document.querySelector(`button.vin-link[data-vin="${CSS.escape(focusVin)}"]`);
      if (cell) {
        try { cell.focus({ preventScroll: true }); } catch { cell.focus(); }
      }
    }
  }

  async function openVin(vin) {
    const { vehicle: v } = await api(`/vehicles/${encodeURIComponent(vin)}`);
    applyPendingToRows([v]);
    state._drawerVin = vin;
    drawerReturnFocus = vin;
    const back = $('#vin-drawer-back');
    const drawer = $('#vin-drawer');
    const readOnly = !v.canEdit;
    drawer.innerHTML = buildDrawerHtml(v, readOnly);
    drawer.dataset.drawerVin = vin;
    back.classList.add('open');
    const closeBtn = $('#drawer-close', drawer);
    if (closeBtn) closeBtn.onclick = () => closeVinDrawer();
    back.onclick = (e) => { if (e.target === back) closeVinDrawer(); };
    async function savePatch(patch, el) {
      const field = Object.keys(patch)[0];
      const value = patch[field];
      if (wouldClearSaved(vin, field, value)) return true;
      try {
        markPending(vin, field, value);
        await pushOpsPatch(vin, field, value);
        const key = pendKey(vin, field);
        const cur = pendingOps.get(key);
        if (cur && String(cur.value) === String(value)) {
          pendingOps.delete(key);
          persistDrafts();
        }
        if (v.ops) v.ops[field] = value;
        const line = $('#save-line', drawer);
        if (line) {
          line.hidden = false;
          line.classList.remove('is-error');
          line.textContent = 'Saved ✓';
          setTimeout(() => { line.hidden = true; }, 2000);
        }
        appToast('Saved ✓', 'ok');
        const last = $('#last-updated', drawer);
        if (last) last.textContent = `Last updated: ${formatLocal(new Date().toISOString())}`;
        if (el) {
          el.classList.add('is-saved');
          setTimeout(() => el.classList.remove('is-saved'), 1200);
        }
        return true;
      } catch (err) {
        const line = $('#save-line', drawer);
        if (line) {
          line.hidden = false;
          line.classList.add('is-error');
          line.textContent = 'Could not save';
        }
        appToast(err.message || 'Could not save', 'bad');
        return false;
      }
    }
    $$('.choice-lock', drawer).forEach(bindChoiceLock);
    $$('[data-ops]', drawer).forEach((el) => {
      const tag = (el.tagName || '').toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      const instant = tag === 'select' || type === 'date';
      if (el.classList.contains('city-find')) {
        el.addEventListener('change', () => savePatch({ [el.dataset.ops]: el.value }, el));
        el.addEventListener('blur', () => {
          const match = settleCityInput(el, String((v.ops && v.ops.transferCity) || ''));
          if (match) savePatch({ [el.dataset.ops]: match }, el);
        });
        return;
      }
      if (stickyField(el.dataset.ops)) {
        el.addEventListener('change', () => {
          const value = String(el.value || '').trim();
          if (!value) return;
          const field = el.dataset.ops;
          el.dataset.field = field;
          el.dataset.vin = el.dataset.vin || vin;
          savePatch({ [field]: value }, el).then((ok) => {
            if (ok) lockChoiceEl(el, field, value);
          });
        });
        return;
      }
      el.addEventListener('change', () => savePatch({ [el.dataset.ops]: el.value }, el));
      if (!instant) {
        el.addEventListener('input', () => {
          if (wouldClearSaved(vin, el.dataset.ops, el.value)) return;
          markPending(vin, el.dataset.ops, el.value);
          const key = pendKey(vin, el.dataset.ops);
          if (saveTimers.has(key)) clearTimeout(saveTimers.get(key));
          saveTimers.set(key, setTimeout(() => {
            saveTimers.delete(key);
            savePatch({ [el.dataset.ops]: el.value }, el);
          }, 350));
        });
      }
      el.addEventListener('blur', () => savePatch({ [el.dataset.ops]: el.value }, el));
    });
    $$('[data-yn]', drawer).forEach((group) => {
      $$('button', group).forEach((b) => b.addEventListener('click', () => {
        $$('button', group).forEach((x) => {
          x.classList.remove('active');
          x.setAttribute('aria-pressed', 'false');
        });
        b.classList.add('active');
        b.setAttribute('aria-pressed', 'true');
        savePatch({ [group.dataset.yn]: b.dataset.v });
      }));
    });
  }

  // ——— Session ———
  function renderMonthCloseBanner() {
    const ban = $('#month-close-banner');
    if (ban) ban.classList.add('hidden');
  }

  async function loadPasswords() {
    const data = await api('/users/passwords');
    const sel = $('#pw-user');
    const current = sel.value;
    sel.innerHTML = (data.users || []).map((u) =>
      `<option value="${esc(u.id)}">${esc(u.name)}${u.page ? ` · ${esc(u.page)}` : ''}${u.custom ? ' · own password' : ''}</option>`).join('');
    if (current) sel.value = current;
    $('#pw-hint').textContent = 'A saved password replaces the shared sign-in password for that user.';
  }

  async function savePassword() {
    const userId = $('#pw-user').value;
    const next = $('#pw-value').value.trim();
    const res = await api('/users/password', { method: 'PUT', json: { userId, password: next } });
    $('#pw-value').value = '';
    $('#pw-hint').textContent = `Saved ✓ ${res.name} signs in with the new password.`;
    await loadPasswords();
  }

  async function refreshMonthClose() {
    if (!isManager()) return;
    try {
      const mc = await api('/month-close');
      renderMonthCloseBanner(mc);
    } catch {
      /* ignore */
    }
  }

  async function extractLiveSheet() {
    await downloadFile('/export/live-sheet', 'DT-Live-Sheet.xlsx');
  }

  async function downloadMonthClose() {
    await downloadFile('/month-close/download', `DT-Month-Close.xlsx`);
    await refreshMonthClose();
    alert('Excel downloaded. After you save it, click Clear Live Sheet.');
  }

  async function applyMonthClose() {
    if (!confirm('Remove all VINs with status PSFU, Claimed, or تم التسليم from the Live Sheet? Other statuses stay.')) return;
    const res = await api('/month-close/apply', { method: 'POST', json: {} });
    renderMonthCloseBanner(res.monthClose);
    alert(`Done · kept ${res.kept || 0} · removed ${res.removed || 0}`);
    refreshView().catch(() => {});
  }

  function showApp() {
    $('#login-screen').style.display = 'none';
    $('#app').classList.add('is-on');
    loadSelection();
    loadLiveColFilters();
    bindLiveSheetGrid('live');
    bindLiveSheetGrid('my');
    loadDrafts();
    loadColGroups();
    loadColOrder();
    applyDensity();
    startGuestTick();
    const extractBtn = $('#extract-live');
    if (extractBtn) extractBtn.hidden = !isManager();
    const piiToggle = $('#pii-toggle');
    const piiBox = $('#pii-show');
    if (piiToggle && piiBox) {
      const allowed = canRevealCustomer();
      piiToggle.hidden = !allowed;
      state.showCustomer = allowed && sessionStorage.getItem('dtx-hanouf-pii') === '1';
      piiBox.checked = state.showCustomer;
    }
    const who = canEditAnyVin() ? 'every VIN' : 'your VINs';
    const lockNote = ' Status saves on the first choice. Double-click it to change. Everyone can set the transfer city, and it stays on this sheet.';
    const hint = $('#live-edit-hint');
    if (hint) {
      hint.textContent = canAssignCarrier()
        ? `${state.user.name} sets الناقل on any VIN. It saves on the first choice and shows on every Live Sheet immediately. Double-click to change it.`
        : `${state.user.name} can edit ${who} directly on this sheet.${lockNote} الناقل set by Saeed or Hanouf shows here immediately.`;
    }
    if (!state.liveFilters.month && state.meta && state.meta.currentMonth) {
      state.liveFilters.month = state.meta.currentMonth;
    }
    loadAppointmentBadge().catch(() => {});
    liveEventsOn = true;
    startLiveEvents();
    setView(limitedSheet() ? 'coordinator-report' : 'dashboard');
    flushPendingOps().catch(() => {});
    refreshMonthClose().catch(() => {});
  }

  async function logout() {
    try {
      await flushPendingOps({ keepalive: true });
    } catch {
      /* keep going */
    }
    stopLiveEvents();
    api('/auth/logout', { method: 'POST' }).catch(() => {});
    clearSession();
    location.reload();
  }

  async function login() {
    $('#login-error').textContent = '';
    const username = $('#login-user').value;
    const password = $('#login-pass').value;
    if (!String(password || '').trim()) {
      $('#login-error').textContent = 'Enter your password';
      $('#login-pass').focus();
      return;
    }
    try {
      const data = await api('/auth/login', {
        method: 'POST',
        json: { username, password },
      });
      if (data.user.role === 'coordinator' || data.user.role === 'admin') {
        $('#login-error').textContent = 'This page is for delivery employees. Open the coordinator page to sign in.';
        return;
      }
      if (data.user.role === 'tracker') {
        $('#login-error').textContent = 'This account opens the tracker page.';
        return;
      }
      try { localStorage.setItem('dt_xform_last_user', username); } catch { /* ignore */ }
      setSession(data.token, data.user);
      state.user = data.user;
      showApp();
    } catch (err) {
      const msg = String(err.message || '');
      if (/enter your password/i.test(msg)) $('#login-error').textContent = 'Enter your password';
      else if (/session expired/i.test(msg)) $('#login-error').textContent = 'Session expired — sign in again';
      else if (/invalid|wrong|password|unauthorized/i.test(msg)) $('#login-error').textContent = 'Wrong password';
      else $('#login-error').textContent = msg || 'Login failed';
    }
  }

  async function boot() {
    state.meta = await api('/meta');
    const users = (state.meta.users || []).filter((u) => u.role === 'employee' || u.role === 'hanouf');
    $('#login-user').innerHTML = users.map((u) =>
      `<option value="${esc(u.id)}">${esc(u.name)} (${esc(u.role)})</option>`).join('');
    $('#login-pills').innerHTML = users.map((u) =>
      `<button type="button" data-u="${esc(u.id)}">${esc(u.name)}</button>`).join('');
    const highlightLogin = () => {
      const cur = $('#login-user').value;
      $$('#login-pills button').forEach((x) => x.classList.toggle('active', x.dataset.u === cur));
    };
    $$('#login-pills button').forEach((b) => b.addEventListener('click', () => {
      $('#login-user').value = b.dataset.u;
      highlightLogin();
      $('#login-pass').focus();
    }));
    $('#login-user').addEventListener('change', highlightLogin);
    try {
      const last = localStorage.getItem('dt_xform_last_user') || '';
      if (last && users.some((u) => u.id === last)) $('#login-user').value = last;
    } catch { /* ignore */ }
    highlightLogin();
    const pass = $('#login-pass');
    if (pass) {
      pass.required = true;
      if (pass.value === '1234') pass.value = '';
    }

    if (getToken() && getUser()) {
      try {
        const me = await api('/auth/me');
        if (me.user.role === 'coordinator' || me.user.role === 'admin') {
          return;
        }
        state.user = me.user;
        showApp();
      } catch {
        clearSession();
      }
    }
  }

  // ——— Events ———
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      flushPendingOps({ keepalive: true }).catch(() => {});
      return;
    }
    if (state.user && $('#app').classList.contains('is-on')) {
      refreshViewSilent().catch(() => {});
    }
  });
  window.addEventListener('pagehide', () => {
    flushPendingOps({ keepalive: true }).catch(() => {});
  });
  window.addEventListener('beforeunload', () => {
    // Capture + persist drafts synchronously; keepalive fetch runs in pagehide
    $$('.cell-edit').forEach((el) => {
      if (!el.dataset.vin || !el.dataset.field) return;
      if (wouldClearSaved(el.dataset.vin, el.dataset.field, el.value)) return;
      markPending(el.dataset.vin, el.dataset.field, el.value);
    });
    persistDrafts();
  });
  window.addEventListener('focus', () => {
    if (state.user && $('#app').classList.contains('is-on')) {
      refreshViewSilent().catch(() => {});
    }
  });
  const piiBox = $('#pii-show');
  if (piiBox) {
    piiBox.addEventListener('change', () => {
      if (!canRevealCustomer()) {
        piiBox.checked = false;
        state.showCustomer = false;
        return;
      }
      state.showCustomer = piiBox.checked;
      sessionStorage.setItem('dtx-hanouf-pii', state.showCustomer ? '1' : '0');
      state.liveFingerprint = '';
      state.liveRevFilter = '';
      if (state.view === 'live') loadLiveSheet().catch(() => {});
      else if (state.view === 'my' || state.view === 'mine') loadMy().catch(() => {});
      if (state._drawerVin) openVin(state._drawerVin).catch(() => {});
    });
  }
  const pwSave = $('#pw-save');
  if (pwSave) {
    pwSave.addEventListener('click', () => {
      savePassword().catch((err) => { $('#pw-hint').textContent = err.message || 'Could not save'; });
    });
  }
  $('#login-btn').addEventListener('click', login);
  $('#login-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });
  $('#logout-btn').addEventListener('click', () => { logout().catch(() => location.reload()); });
  $('#refresh-btn').addEventListener('click', () => {
    flushPendingOps().then(() => refreshView()).catch(() => refreshView());
    refreshMonthClose().catch(() => {});
  });
  if ($('#extract-live')) {
    $('#extract-live').addEventListener('click', () => {
      extractLiveSheet().catch((err) => alert(err.message || 'Could not extract the Live Sheet'));
    });
  }
  if ($('#month-close-download')) {
    $('#month-close-download').addEventListener('click', () => {
      downloadMonthClose().catch((err) => alert(err.message || 'Download failed'));
    });
  }
  if ($('#month-close-apply')) {
    $('#month-close-apply').addEventListener('click', () => {
      applyMonthClose().catch((err) => alert(err.message || 'Clear failed'));
    });
  }
  function closeMenus() {
    closeExcelFilter();
    $$('.multi-filter-menu').forEach((m) => { m.hidden = true; m.dataset.open = ''; });
    const colPop = $('#live-col-pop');
    if (colPop) colPop.hidden = true;
    const more = $('#top-actions-core');
    if (more) more.classList.remove('is-open');
  }

  function renderColMenu() {
    const pop = $('#live-col-pop');
    if (!pop) return;
    const order = currentColOrder();
    pop.innerHTML = `${Object.entries(COL_GROUPS).map(([g, meta]) =>
      `<label class="col-menu-opt"><input type="checkbox" data-col-group="${esc(g)}" ${state.colGroups && state.colGroups[g] === false ? '' : 'checked'} /> ${esc(meta.label)}</label>`
    ).join('')}
      <p class="col-menu-note">Column order is saved for ${esc((state.user && state.user.name) || 'you')} only. Drag a heading, or use the arrows.</p>
      ${order.map((key, i) => `<div class="col-order-row">
        <button type="button" class="btn col-order-btn" data-move="${esc(key)}" data-dir="-1" ${i === 0 ? 'disabled' : ''} aria-label="Move ${esc(COL_LABELS[key] || key)} earlier">↑</button>
        <button type="button" class="btn col-order-btn" data-move="${esc(key)}" data-dir="1" ${i === order.length - 1 ? 'disabled' : ''} aria-label="Move ${esc(COL_LABELS[key] || key)} later">↓</button>
        <span>${esc(COL_LABELS[key] || key)}</span>
      </div>`).join('')}
      <button type="button" class="btn col-order-reset">Reset order</button>`;
    pop.querySelectorAll('input').forEach((el) => el.addEventListener('change', () => {
      state.colGroups[el.dataset.colGroup] = el.checked;
      saveColGroups();
      state.liveFingerprint = '';
      state.liveRevFilter = '';
      if (state.view === 'live') loadLiveSheet().catch(() => {});
      else if (state.view === 'my' || state.view === 'mine') loadMy().catch(() => {});
    }));
    pop.querySelectorAll('[data-move]').forEach((btn) => btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const orderNow = currentColOrder();
      const from = orderNow.indexOf(btn.dataset.move);
      const to = from + Number(btn.dataset.dir);
      if (from < 0 || to < 0 || to >= orderNow.length) return;
      const [item] = orderNow.splice(from, 1);
      orderNow.splice(to, 0, item);
      applyColOrder(orderNow).then(() => renderColMenu());
    }));
    const reset = pop.querySelector('.col-order-reset');
    if (reset) reset.addEventListener('click', (e) => {
      e.stopPropagation();
      applyColOrder([]).then(() => renderColMenu());
    });
  }

  $('#global-search').addEventListener('input', (e) => {
    syncSearchInputs(e.target.value);
    if (state.view === 'live') {
      clearTimeout(liveQTimer);
      liveQTimer = setTimeout(() => { loadLiveSheet(); scrollSheetToStart(); }, 250);
    }
  });
  $('#global-search').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    syncSearchInputs(e.target.value.trim());
    setView('live');
    scrollSheetToStart();
  });
  $('#dash-month').addEventListener('change', (e) => { state.monthFilter = e.target.value; loadDashboard(); });
  $('#dash-month-all').addEventListener('click', () => { state.monthFilter = ''; loadDashboard(); });

  let liveQTimer;
  $('#live-q').addEventListener('input', (e) => {
    clearTimeout(liveQTimer);
    liveQTimer = setTimeout(() => {
      syncSearchInputs(e.target.value.trim());
      loadLiveSheet();
      scrollSheetToStart();
    }, 250);
  });
  $('#live-month').addEventListener('change', (e) => { state.liveFilters.month = e.target.value; loadLiveSheet(); });
  const liveMonthAll = $('#live-month-all');
  if (liveMonthAll) liveMonthAll.addEventListener('click', () => {
    state.liveFilters.month = '';
    if ($('#live-month')) $('#live-month').value = '';
    loadLiveSheet();
  });
  const myMonth = $('#my-month');
  if (myMonth) myMonth.addEventListener('change', (e) => {
    state.liveFilters.month = e.target.value;
    loadMy();
  });
  const myMonthAll = $('#my-month-all');
  if (myMonthAll) myMonthAll.addEventListener('click', () => {
    state.liveFilters.month = '';
    if ($('#my-month')) $('#my-month').value = '';
    loadMy();
  });
  const tgtMonthAll = $('#tgt-month-all');
  if (tgtMonthAll) tgtMonthAll.addEventListener('click', () => {
    state.targetMonth = '';
    if ($('#tgt-month')) $('#tgt-month').value = '';
    loadTargets().catch((err) => alert(err.message));
  });
  const densityBtn = $('#live-density');
  if (densityBtn) densityBtn.addEventListener('click', () => {
    const next = localStorage.getItem('dt_xform_density') === 'compact' ? 'comfortable' : 'compact';
    localStorage.setItem('dt_xform_density', next);
    applyDensity();
  });
  const colBtn = $('#live-col-btn');
  if (colBtn) colBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    renderColMenu();
    const pop = $('#live-col-pop');
    if (pop) pop.hidden = !pop.hidden;
  });
  const sideToggle = $('#side-collapse');
  if (sideToggle) sideToggle.addEventListener('click', () => {
    $('#app').classList.toggle('nav-collapsed');
  });
  const topMore = $('#top-more');
  if (topMore) topMore.addEventListener('click', (e) => {
    e.stopPropagation();
    const core = $('#top-actions-core');
    if (core) core.classList.toggle('is-open');
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && String(e.key || '').toLowerCase() === 'k') {
      e.preventDefault();
      const search = $('#global-search');
      if (search) search.focus();
    }
    if (String(e.key || '') === 'Escape') {
      if (document.querySelector('#vin-drawer-back.open')) {
        e.preventDefault();
        closeVinDrawer();
        return;
      }
      closeMenus();
    }
  });
  document.addEventListener('mousedown', (e) => {
    if (!e.target.closest('.live-cf-btn, #excel-cf-menu')) closeExcelFilter();
  }, true);
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.live-cf-btn, #excel-cf-menu')) closeExcelFilter();
    if (!e.target.closest('#live-col-menu')) {
      const pop = $('#live-col-pop');
      if (pop) pop.hidden = true;
    }
    if (!e.target.closest('.top-actions')) {
      const core = $('#top-actions-core');
      if (core) core.classList.remove('is-open');
    }
    const btn = e.target.closest('.multi-filter-btn');
    if (btn) {
      const menu = btn.parentElement.querySelector('.multi-filter-menu');
      const open = menu && menu.dataset.open === '1';
      $$('.multi-filter-menu').forEach((m) => { m.hidden = true; m.dataset.open = ''; });
      if (menu && !open) {
        menu.hidden = false;
        menu.dataset.open = '1';
      }
      return;
    }
    if (e.target.closest('.multi-filter')) return;
    $$('.multi-filter-menu').forEach((m) => { m.hidden = true; m.dataset.open = ''; });
  });
  $('#live-refresh').addEventListener('click', () => loadLiveSheet());
  const reportPanel = $('#panel-coordinator-report');
  if (reportPanel) {
    reportPanel.addEventListener('click', (e) => {
      const bar = e.target.closest('[data-report-kind]');
      if (bar) {
        const kind = bar.dataset.reportKind;
        const value = bar.dataset.reportValue || '';
        if (bar.dataset.reportLive === '1') {
          const patch = { q: '', employee: [], status: [], carrier: [] };
          if (kind === 'status') patch.status = [value];
          if (kind === 'carrier') patch.carrier = value === '—' ? ['__empty__'] : [value];
          openLiveWith(patch);
          return;
        }
        if (kind === 'company') toggleCompany(value);
        else coordReport.filter[kind] = coordReport.filter[kind] === value ? '' : value;
        renderCoordinatorReport();
        return;
      }
      const chip = e.target.closest('[data-company], [data-company-all]');
      if (chip) {
        if (chip.hasAttribute('data-company-all')) coordReport.filter.companies = [];
        else toggleCompany(chip.dataset.company);
        renderCoordinatorReport();
        return;
      }
      const hit = e.target.closest('[data-finder-vin]');
      if (hit) {
        closeFinder();
        openVin(hit.dataset.finderVin).catch((err) => alert(err.message || 'Could not open VIN'));
        return;
      }
      const rangeBtn = e.target.closest('[data-memo-range]');
      if (rangeBtn) {
        const today = saudiDayOffset(0);
        const ranges = {
          today: [today, today],
          yesterday: [saudiDayOffset(-1), saudiDayOffset(-1)],
          week: [saudiDayOffset(-6), today],
          clear: ['', ''],
        };
        const [from, to] = ranges[rangeBtn.dataset.memoRange] || ['', ''];
        setMemoRange(from, to).catch((err) => alert(err.message || 'Could not load memos'));
        return;
      }
      const printBtn = e.target.closest('[data-open-print]');
      if (printBtn) {
        openCoordinatorPage({ view: 'prints', print: printBtn.dataset.openPrint });
        return;
      }
      const vinBtn = e.target.closest('[data-report-vin]');
      if (vinBtn) openVin(vinBtn.dataset.reportVin).catch((err) => alert(err.message || 'Could not open VIN'));
      if (e.target.id === 'coord-report-clear') {
        coordReport.filter = { companies: [], city: '', who: '', bucket: '', q: '' };
        const q = $('#coord-report-q');
        if (q) q.value = '';
        closeFinder();
        setMemoRange('', '').catch(() => renderCoordinatorReport());
      }
    });
    const exportHint = (msg) => { if ($('#coord-export-hint')) $('#coord-export-hint').textContent = msg; };
    const exportNotes = $('#coord-export-notes');
    if (exportNotes) exportNotes.addEventListener('click', async () => {
      const range = memoRange();
      const qs = new URLSearchParams();
      if (range.from || range.to) {
        if (range.from) qs.set('from', range.from);
        if (range.to) qs.set('to', range.to);
      } else if (coordReport.month) {
        qs.set('month', coordReport.month);
      }
      if (coordReport.filter.companies.length) qs.set('companies', coordReport.filter.companies.join('|'));
      const tag = range.from || range.to ? `${range.from || 'start'}_${range.to || 'now'}` : (coordReport.month || 'all');
      exportNotes.disabled = true;
      exportHint('Preparing the Excel file…');
      try {
        await downloadFile(`/export/archive?${qs.toString()}`, `DT-Delivery-Notes-${tag}.xlsx`);
        exportHint(`Saved · ${tag}${coordReport.filter.companies.length ? ` · ${coordReport.filter.companies.join(', ')}` : ''}`);
      } catch (err) {
        exportHint(err.message || 'Could not export');
      } finally {
        exportNotes.disabled = false;
      }
    });
    const exportLive = $('#coord-export-live');
    if (exportLive) exportLive.addEventListener('click', async () => {
      const month = coordReport.month || (state.meta && state.meta.currentMonth) || '';
      exportLive.disabled = true;
      exportHint('Preparing the Excel file…');
      try {
        await downloadFile(`/export/live-sheet${month ? `?month=${encodeURIComponent(month)}` : ''}`, `DT-Live-Sheet-${month || 'all'}.xlsx`);
        exportHint(`Saved · Live Sheet ${month}`);
      } catch (err) {
        exportHint(err.message || 'Could not export');
      } finally {
        exportLive.disabled = false;
      }
    });
    const listsToggle = $('#coord-lists-toggle');
    const listsForm = $('#coord-lists');
    if (listsToggle && listsForm) {
      listsToggle.addEventListener('click', () => {
        listsForm.hidden = !listsForm.hidden;
        listsToggle.setAttribute('aria-expanded', listsForm.hidden ? 'false' : 'true');
        if (!listsForm.hidden) $('#coord-list-name').focus();
      });
      listsForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const input = $('#coord-list-name');
        const msg = $('#coord-list-msg');
        const type = (listsForm.querySelector('input[name="list-type"]:checked') || {}).value || 'company';
        const name = input.value.trim();
        if (!name) {
          msg.textContent = 'Type a name first.';
          input.focus();
          return;
        }
        try {
          const data = await api('/admin/lists', { method: 'POST', json: { type, name } });
          if (state.meta) {
            state.meta.carriers = data.carriers || state.meta.carriers;
            state.meta.transferCities = data.cities || state.meta.transferCities;
          }
          msg.textContent = `${type === 'company' ? 'Company' : 'City'} “${name}” added. It shows on the Live Sheet and the coordinator page now.`;
          input.value = '';
          input.focus();
        } catch (err) {
          msg.textContent = err.message || 'Could not add';
        }
      });
    }
    ['#coord-memo-from', '#coord-memo-to'].forEach((sel) => {
      const input = $(sel);
      if (input) input.addEventListener('change', () => {
        setMemoRange($('#coord-memo-from').value, $('#coord-memo-to').value).catch((err) => alert(err.message || 'Could not load memos'));
      });
    });
    const reportQ = $('#coord-report-q');
    if (reportQ) {
      let reportQTimer = null;
      reportQ.addEventListener('input', () => {
        finderIndex = -1;
        renderFinder();
        clearTimeout(reportQTimer);
        reportQTimer = setTimeout(() => {
          coordReport.filter.q = reportQ.value.trim();
          renderCoordinatorReport();
        }, 140);
      });
      reportQ.addEventListener('focus', renderFinder);
      reportQ.addEventListener('keydown', (e) => {
        const items = $$('#coord-report-hits [data-finder-vin]');
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          if (!items.length) return;
          e.preventDefault();
          finderIndex = (finderIndex + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
          renderFinder();
        } else if (e.key === 'Enter') {
          const pick = items[finderIndex >= 0 ? finderIndex : 0];
          if (!pick || (finderIndex < 0 && items.length > 1)) return;
          e.preventDefault();
          closeFinder();
          openVin(pick.dataset.finderVin).catch((err) => alert(err.message || 'Could not open VIN'));
        } else if (e.key === 'Escape') {
          closeFinder();
        }
      });
      document.addEventListener('pointerdown', (e) => {
        if (!e.target.closest('.vin-finder')) closeFinder();
      });
    }
  }

  let myQTimer;
  $('#my-q').addEventListener('input', (e) => {
    clearTimeout(myQTimer);
    myQTimer = setTimeout(() => { state.myFilters.q = e.target.value.trim(); loadMy(); }, 250);
  });
  $('#my-clear').addEventListener('click', () => {
    state.myFilters = { q: '', status: [] };
    $('#my-q').value = '';
    loadMy();
  });
  const fail = (err) => alert(err.message || 'Failed');
  $('#asg-confirm-all').addEventListener('click', () => confirmAssignments().catch(fail));
  const cancelAssignBtn = $('#asg-confirm-cancel');
  if (cancelAssignBtn) cancelAssignBtn.addEventListener('click', () => confirmCancelAssignments().catch(fail));
  $('#asg-dismiss').addEventListener('click', () => dismissAssignments().catch(fail));
  $('#tgt-month').addEventListener('change', (e) => {
    state.targetMonth = e.target.value || state.meta.currentMonth;
    loadTargets().catch((err) => alert(err.message));
  });
  $('#tgt-month-now').addEventListener('click', () => {
    state.targetMonth = state.meta.currentMonth;
    loadTargets().catch((err) => alert(err.message));
  });
  $('#tgt-basis').addEventListener('change', () => loadTargets().catch((err) => alert(err.message)));
  $('#tgt-save').addEventListener('click', () => saveTargets().catch((err) => alert(err.message)));
  $('#tgt-table').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.classList.contains('tgt-input')) saveTargets().catch((err) => alert(err.message));
  });
  wireDrop('#upload-drop', '#upload-file', doUpload);
  wireDrop('#sales-raw-drop', '#sales-raw-file', doSalesRaw);

  boot().catch((e) => {
    const msg = String(e.message || '');
    $('#login-error').textContent = /session expired/i.test(msg) ? '' : msg;
  });
})();
