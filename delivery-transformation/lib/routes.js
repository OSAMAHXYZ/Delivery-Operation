'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const {
  STATUSES,
  LAST_MONTH_UPLOAD_STATUSES,
  YES_NO,
  CARRIERS,
  TRANSFER_CITIES,
  USERS,
  PIC_ALIASES,
  OPS_FIELDS,
  emptyOps,
  emptyRaw,
} = require('./constants');
const { createStore } = require('./store');
const { applyRtlPush, markDeliveryNote, locationRuleApplies, isSpecialStockLocation } = require('./rtl-sync');
const { listOrg, saveCity, saveCompany } = require('./org');
const {
  parseDeliverySheet,
  parseSalesRaw,
  parseReadableWorkbook,
  parseCoordinatorNotes,
  normalizeDate,
  normalizeStatus,
  parseLeadTime,
} = require('./importer');
const kpiEngine = require('./kpi');
const exportExcel = require('./export-excel');
const fullExcel = require('./full-excel');
const scheduleEngine = require('./schedule');
const monthClose = require('./month-close');
const companyPerformance = require('./company-performance');

const RAW_UPLOAD_LIMIT = '80mb';

function normVin(v) {
  return String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function isManager(roleOrUser) {
  if (roleOrUser && typeof roleOrUser === 'object') {
    if (roleOrUser.role === 'admin' || roleOrUser.role === 'hanouf') return true;
    const id = String(roleOrUser.userId || roleOrUser.id || '').trim().toLowerCase();
    if (id === 'hanouf' || id === 'rasha') return true;
    const rec = userRecord(roleOrUser);
    return !!(rec && rec.canManage);
  }
  return roleOrUser === 'admin' || roleOrUser === 'hanouf';
}

/** Employees + Hanouf can receive VINs. */
function isAssignable(u) {
  return !!(u && (u.role === 'employee' || u.role === 'hanouf'));
}

function findAssignable(name) {
  const key = String(name || '').trim().toLowerCase();
  if (!key) return null;
  const id = PIC_ALIASES[key] || key;
  return USERS.find((u) => isAssignable(u) && (u.id === id || u.name.toLowerCase() === key)) || null;
}

function canUploadSalesRaw(sessionUser) {
  if (!sessionUser) return false;
  if (isManager(sessionUser.role)) return true;
  const u = USERS.find((x) => x.id === sessionUser.userId);
  return !!(u && u.canUploadSalesRaw);
}

function canEditAnyVin(sessionUser) {
  if (!sessionUser) return false;
  if (isManager(sessionUser.role)) return true;
  const u = USERS.find((x) => x.id === sessionUser.userId || x.id === sessionUser.id);
  return !!(u && u.canEditAnyVin);
}

function canManageAppointments(sessionUser, extraIds) {
  if (!sessionUser) return false;
  if (isManager(sessionUser.role)) return true;
  const id = String(sessionUser.userId || sessionUser.id || '').toLowerCase();
  if (id === 'ruba') return true;
  return !!(extraIds && extraIds.has(id));
}

let extraUsersRef = () => [];

function userRecord(sessionUser) {
  if (!sessionUser) return null;
  const id = sessionUser.userId || sessionUser.id;
  const built = USERS.find((x) => x.id === id);
  if (built) return built;
  const extras = extraUsersRef();
  return extras.find((x) => x.id === id) || null;
}

/** Coordinator page + print / attendance. Ruba stays an employee on employee.html. */
function canCoordinate(sessionUser) {
  if (!sessionUser) return false;
  if (sessionUser.role === 'coordinator' || sessionUser.role === 'admin') return true;
  const rec = userRecord(sessionUser);
  return !!(rec && rec.canCoordinate);
}

function canInventory(sessionUser) {
  const rec = userRecord(sessionUser);
  return !!(rec && rec.canInventory);
}

function canEditCityCarrier(sessionUser) {
  const rec = userRecord(sessionUser);
  return !!(rec && rec.canEditCityCarrier);
}

/** Saeed and Hanouf assign الناقل. The choice is saved and shown on every Live Sheet. */
function canAssignCarrier(sessionUser) {
  if (!sessionUser) return false;
  const id = String(sessionUser.userId || sessionUser.id || '').trim().toLowerCase();
  return id === 'saeed' || id === 'hanouf';
}

function publicUserFlags(sessionUser, extraIds) {
  return {
    canUploadSalesRaw: canUploadSalesRaw(sessionUser),
    canEditAnyVin: canEditAnyVin(sessionUser),
    canManageAppointments: canManageAppointments(sessionUser, extraIds),
    canCoordinate: canCoordinate(sessionUser),
    canInventory: canInventory(sessionUser),
    canAssignCarrier: canAssignCarrier(sessionUser),
    canEditCityCarrier: canEditCityCarrier(sessionUser),
    sheetViews: canEditCityCarrier(sessionUser) ? ['live', 'coordinator-report'] : [],
    canManage: isManager(sessionUser),
  };
}

function isGuestYes(v) {
  const raw = String((v && v.ops && v.ops.guestCenter) || '').trim().toLowerCase();
  return raw === 'yes' || raw === 'y';
}

function parseAppointmentDateTime(date, time) {
  const d = String(date || '').trim();
  const t = String(time || '').trim();
  const dm = d.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const tm = t.match(/^(\d{1,2}):(\d{2})$/);
  if (!dm || !tm) throw new Error('Set appointment date and time');
  const hh = String(Math.min(23, Number(tm[1]))).padStart(2, '0');
  const mm = String(Math.min(59, Number(tm[2]))).padStart(2, '0');
  return `${d}T${hh}:${mm}:00`;
}

/** Current month in Riyadh (UTC+3), e.g. "2026-09". */
function currentMonthKey() {
  return new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 7);
}

/** Admin force-assign: the VIN stays on this month even if it was filed in last month. */
function forceVinOntoMonth(v, month) {
  if (!v.ops) v.ops = emptyOps();
  const filed = String(v.ops.sheetMonth || '');
  if (filed && filed !== month) v.ops.sheetMonthFrom = filed;
  v.ops.sheetMonth = month;
  v.ops.forceMonth = month;
}

/** Today in Riyadh (UTC+3), e.g. "2026-09-23". */
function todayKey() {
  return new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** Coordinator print clock in Saudi time, e.g. "2026-12-02T01:28:00+03:00". A date with no clock stays a date. */
function saudiStamp(value) {
  const shift = 3 * 60 * 60 * 1000;
  if (value instanceof Date) return `${new Date(value.getTime() + shift).toISOString().slice(0, 19)}+03:00`;
  const s = String(value || '').trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/T\d{2}:\d{2}/.test(s) && /\+03:?00$/.test(s)) return `${s.slice(0, 19)}+03:00`;
  const t = Date.parse(s);
  if (Number.isNaN(t)) return s;
  return `${new Date(t + shift).toISOString().slice(0, 19)}+03:00`;
}

function saudiDay(value) {
  const s = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/T/.test(s) && /\+03:?00$/.test(s)) return s.slice(0, 10);
  const t = Date.parse(s);
  if (Number.isNaN(t)) return '';
  return new Date(t + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function inMonth(v, month) {
  const sheet = String((v && v.ops && v.ops.sheetMonth) || '').slice(0, 7);
  if (/^\d{4}-\d{2}$/.test(sheet)) return sheet === month;
  return [
    v.raw && v.raw.proformaDate,
    v.raw && v.raw.date,
    v.ops && v.ops.assignedAt,
  ].some((d) => String(d || '').slice(0, 7) === month);
}

function isDelivered(v) {
  const s = String((v && v.ops && v.ops.opsStatus) || '').trim();
  const lower = s.toLowerCase();
  return lower === 'psfu' || lower === 'claimed' || s === 'تم التسليم';
}

/** Live Sheet / My VINs row order, top to bottom. */
const SHEET_STATUS_ORDER = [
  'Claimed',
  'PSFU',
  'تم التسليم',
  'جاهز للتسليم',
  'تسليم متقدم',
  'صادرة',
  'مرور',
  'رجوع مرور',
  'بطاقة',
  'فسح',
  'معلقة',
  'الغاء',
];

function sheetStatusRank(v) {
  let s = String((v && v.ops && v.ops.opsStatus) || '').trim();
  const lower = s.toLowerCase();
  if (lower === 'claimed') s = 'Claimed';
  else if (lower === 'psfu') s = 'PSFU';
  else if (s === 'صادر') s = 'صادرة';
  else if (s === 'معلقه') s = 'معلقة';
  const i = SHEET_STATUS_ORDER.indexOf(s);
  return i === -1 ? SHEET_STATUS_ORDER.length : i;
}

function findEmployeeByPic(pic) {
  return findAssignable(pic);
}

function canEditVehicle(v, viewer) {
  const role = viewer && viewer.role;
  if (isManager(role) || canEditAnyVin(viewer)) return true;
  if (role === 'employee') return !!(v && v.ops && v.ops.assignedEmployeeId === viewer.userId);
  return false;
}

const PRINT_FIELD_LABELS = [
  ['doc_date', 'Date'],
  ['invoice_number', 'Invoice'],
  ['dep_hour', 'Departure hour'],
  ['dep_minute', 'Departure minute'],
  ['company_rep', 'Company'],
  ['customer_name', 'Driver / customer'],
  ['transfer_date', 'Transfer date'],
  ['corresponding_date', 'Hijri date'],
  ['day_name', 'Day'],
  ['trailer_number', 'Trailer'],
  ['car_count', 'Car count'],
  ['branch_to', 'Branch'],
  ['attachments', 'Attachments'],
];
const PRINT_WAREHOUSE_LABELS = [
  ['owner_name', 'Warehouse owner'],
  ['user_name', 'Warehouse user'],
  ['user_phone', 'Warehouse phone'],
  ['user_id', 'Warehouse ID'],
  ['print_date', 'Warehouse print date'],
  ['print_time', 'Warehouse print time'],
];
const PRINT_CAR_LABELS = [['chassis', 'VIN'], ['model', 'Model'], ['plate', 'Plate'], ['remarks', 'Remarks']];

/** Field-by-field difference between two printed copies of one delivery note. */
function printChanges(prev, next) {
  const txt = (v) => String(v == null ? '' : v).trim();
  const out = [];
  const add = (field, from, to) => {
    if (txt(from) !== txt(to)) out.push({ field, from: txt(from), to: txt(to) });
  };
  const a = (prev && prev.snapshot) || {};
  const b = (next && next.snapshot) || {};
  add('Kind', prev && prev.kind, next && next.kind);
  add('City', prev && prev.city, next && next.city);
  PRINT_FIELD_LABELS.forEach(([key, label]) => {
    if (key === 'company_rep') add(label, a[key] || (prev && prev.company), b[key] || (next && next.company));
    else add(label, a[key], b[key]);
  });
  const wa = a.warehouse || {};
  const wb = b.warehouse || {};
  PRINT_WAREHOUSE_LABELS.forEach(([key, label]) => add(label, wa[key], wb[key]));
  const carsOf = (p, snap) => (Array.isArray(snap.cars) && snap.cars.length
    ? snap.cars
    : ((p && p.vins) || []).map((v) => ({ chassis: v.vin, model: v.product, plate: v.plate, remarks: v.remarks })));
  const ca = carsOf(prev, a);
  const cb = carsOf(next, b);
  for (let i = 0; i < Math.max(ca.length, cb.length); i += 1) {
    const x = ca[i] || {};
    const y = cb[i] || {};
    PRINT_CAR_LABELS.forEach(([key, label]) => add(`Car ${i + 1} ${label}`, x[key], y[key]));
  }
  return out;
}

function isCoordinatorPrinted(v) {
  return !!(v && v.ops && String(v.ops.coordinatorPrintedAt || '').trim());
}

/** Read-only Live Sheet columns the coordinator may view (no inventory / history internals). */
const COORDINATOR_SHEET_OPS = [
  ...OPS_FIELDS,
  'assignedEmployeeName',
  'carrierChangedFrom',
  'coordinatorPrintedAt',
  'coordinatorPrintLabel',
  'noteChangedFrom',
  'noteChangedBy',
  'noteChangedAt',
  'updatedAt',
  'updatedBy',
];

function publicVehicle(v, viewer, opts = {}) {
  if (!v) return null;
  const role = viewer && viewer.role;
  const raw = { ...(v.raw || {}) };
  const src = v.ops || {};
  let ops;
  if (role === 'coordinator' && opts.sheet) {
    ops = {};
    COORDINATOR_SHEET_OPS.forEach((k) => { ops[k] = src[k] == null ? '' : src[k]; });
  } else if (role === 'coordinator') {
    // Coordinator workspace: VIN details + transfer city (print branch) + assigned الناقل (memo company).
    ops = {
      transferCity: String(src.transferCity || '').trim(),
      carrier: String(src.carrier || '').trim(),
      carrierChangedFrom: String(src.carrierChangedFrom || '').trim(),
    };
  } else {
    ops = { ...src };
  }
  return {
    id: v.storeKey || v.vin,
    vin: v.vin,
    raw,
    ops,
    canEdit: canEditVehicle(v, viewer),
    viewerRole: role || '',
  };
}

function createDeliveryTransformationRouter(opts = {}) {
  const router = express.Router();
  const password = String(opts.password || '1234').trim();
  const dataFile = opts.dataFile
    || path.join(opts.root || process.cwd(), 'delivery-transformation-data.json');
  const store = createStore(dataFile);
  extraUsersRef = () => {
    if (!store.data.meta || typeof store.data.meta !== 'object') return [];
    if (!Array.isArray(store.data.meta.extraUsers)) store.data.meta.extraUsers = [];
    return store.data.meta.extraUsers;
  };
  monthClose.startMonthCloseScanner(store);

  function peekMemoInvoice() {
    const n = Number(store.data.meta && store.data.meta.memoInvoiceNext);
    return Number.isFinite(n) && n >= 1000 ? Math.floor(n) : 1000;
  }

  /**
   * The printed or selected company becomes الناقل on the Live Sheet.
   * A blank choice never clears a saved carrier. The first choice has no "from" note.
   */
  function applyCoordinatorCarrier(v, company, userName, now) {
    const next = String(company || '').trim();
    if (!v || !next) return false;
    if (!v.ops) v.ops = emptyOps();
    const current = String(v.ops.carrier || '').trim();
    if (current === next) return false;
    v.ops.carrier = next;
    if (current) {
      v.ops.carrierChangedFrom = current;
      v.ops.carrierChangedBy = userName;
      v.ops.carrierChangedAt = now;
    }
    v.ops.updatedAt = now;
    v.ops.updatedBy = userName;
    store.pushAudit({
      vin: v.vin,
      user: userName,
      action: 'coordinator_carrier_change',
      oldValue: current || '(empty)',
      newValue: next,
    });
    return true;
  }

  function noteLiveVehicle(v) {
    if (!v || !v.ops) return;
    const o = v.ops;
    store.setLiveNote({
      vin: v.vin,
      id: v.storeKey || v.vin,
      ops: {
        carrier: o.carrier || '',
        carrierChangedFrom: o.carrierChangedFrom || '',
        carrierChangedBy: o.carrierChangedBy || '',
        carrierChangedAt: o.carrierChangedAt || '',
        opsStatus: o.opsStatus || '',
        transferCity: o.transferCity || '',
        notes: o.notes || '',
        noteChangedFrom: o.noteChangedFrom || '',
        noteChangedBy: o.noteChangedBy || '',
        noteChangedAt: o.noteChangedAt || '',
        assignedEmployeeName: o.assignedEmployeeName || '',
        guestCenter: o.guestCenter || '',
        guestSentDate: o.guestSentDate || '',
        signatureReceivedDate: o.signatureReceivedDate || '',
        accountsSentDate: o.accountsSentDate || '',
        accountsApprovalDate: o.accountsApprovalDate || '',
        vin1502: o.vin1502 || '',
        trafficFile: o.trafficFile || '',
        trafficFeesOps: o.trafficFeesOps || '',
        insuranceOps: o.insuranceOps || '',
        registrationIssueDate: o.registrationIssueDate || '',
        guestCollectAt: o.guestCollectAt || '',
        guestCollectNote: o.guestCollectNote || '',
        updatedAt: o.updatedAt || '',
        updatedBy: o.updatedBy || '',
      },
    });
  }

  function consumeMemoInvoice() {
    const n = peekMemoInvoice();
    if (!store.data.meta || typeof store.data.meta !== 'object') {
      store.data.meta = { memoInvoiceNext: n + 1 };
    } else {
      store.data.meta.memoInvoiceNext = n + 1;
    }
    store.save();
    return n;
  }

  function auth(req, res, next) {
    const token = String(
      req.headers['x-delivery-transform-token']
      || req.headers['x-dt-token']
      || (req.body && req.body.token)
      || (req.query && req.query.token)
      || ''
    ).trim();
    const session = store.getSession(token);
    if (!session) return res.status(401).json({ error: 'Unauthorized' });
    req.dtToken = token;
    req.dtUser = session;
    return next();
  }

  /** Live push: any save (employee.html edit, import, coordinator print) → "change" event to open pages. */
  const liveClients = new Set();
  let liveTimer = null;
  const pendingNotes = [];
  store.onChange((at, notes) => {
    if (Array.isArray(notes) && notes.length) pendingNotes.push(...notes);
    if (!liveClients.size || liveTimer) return;
    liveTimer = setTimeout(() => {
      liveTimer = null;
      const batch = pendingNotes.splice(0, pendingNotes.length);
      const msg = `event: change\ndata: ${JSON.stringify({ at: at || new Date().toISOString(), notes: batch })}\n\n`;
      liveClients.forEach((res) => {
        try { res.write(msg); } catch (_) { liveClients.delete(res); }
      });
    }, 40);
  });

  router.get('/live-events', auth, (req, res) => {
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write(`:${' '.repeat(2048)}\n\n`);
    res.write('retry: 3000\n\n');
    liveClients.add(res);
    const ping = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (_) { /* closed */ }
    }, 20000);
    req.on('close', () => {
      clearInterval(ping);
      liveClients.delete(res);
    });
  });

  function customList(key) {
    const arr = store.data.meta && store.data.meta[key];
    return Array.isArray(arr) ? arr.map((s) => String(s || '').trim()).filter(Boolean) : [];
  }

  function allCarriers() {
    return [...new Set([...CARRIERS, ...customList('customCarriers')])];
  }

  function allCities() {
    return [...new Set([...TRANSFER_CITIES, ...customList('customCities')])];
  }

  function isKnownCompany(name) {
    return allCarriers().includes(String(name || '').trim());
  }

  function requireRole(...roles) {
    return (req, res, next) => {
      if (!req.dtUser) return res.status(403).json({ error: 'Forbidden for this role' });
      if (roles.includes(req.dtUser.role)) return next();
      if (roles.includes('hanouf') && isManager(req.dtUser)) return next();
      return res.status(403).json({ error: 'Forbidden for this role' });
    };
  }

  /** Same as requireRole, and also lets Saeed (city / carrier editor) through. */
  function requireRoleOrCityCarrier(...roles) {
    const check = requireRole(...roles);
    return (req, res, next) => {
      if (req.dtUser && canEditCityCarrier(req.dtUser)) return next();
      return check(req, res, next);
    };
  }

  function guestExpIds() {
    const saved = store.data.meta && store.data.meta.guestExpUserIds;
    const ids = new Set((Array.isArray(saved) ? saved : []).map((id) => String(id || '').trim().toLowerCase()).filter(Boolean));
    ids.add('ruba');
    return ids;
  }

  function userPasswordMap() {
    if (!store.data.meta.userPasswords || typeof store.data.meta.userPasswords !== 'object') {
      store.data.meta.userPasswords = {};
    }
    return store.data.meta.userPasswords;
  }

  function passwordFor(userId) {
    const own = String(userPasswordMap()[userId] || '').trim();
    return own || password;
  }

  const PAGE_KEYS = ['employee', 'coordinator', 'tracker'];
  const PAGE_LABEL = {
    employee: 'Employee page',
    coordinator: 'Coordinator page',
    tracker: 'Tracker page',
  };

  function pagesFor(user) {
    if (!user) return [];
    if (user.id === 'collector' || user.role === 'admin') return ['admin'];
    if (Array.isArray(user.pages) && user.pages.length) {
      return PAGE_KEYS.filter((key) => user.pages.includes(key));
    }
    if (user.role === 'tracker') return ['tracker'];
    if (user.role === 'coordinator') return ['coordinator'];
    if (user.canCoordinate) return ['employee', 'coordinator'];
    return ['employee'];
  }

  function ensureTrackerUser() {
    const list = extraUsersRef();
    if (list.some((u) => u.id === 'tracker')) return;
    list.push({
      id: 'tracker',
      name: 'Tracker',
      role: 'tracker',
      pages: ['tracker'],
      canCoordinate: false,
      createdAt: new Date().toISOString(),
    });
    store.save();
  }

  function ensureSaeedUser() {
    const list = extraUsersRef();
    let user = list.find((u) => u && u.id === 'saeed');
    if (!user) {
      list.push({
        id: 'saeed',
        name: 'Saeed',
        role: 'employee',
        pages: ['employee', 'coordinator'],
        canCoordinate: true,
        canEditCityCarrier: true,
        createdAt: new Date().toISOString(),
      });
      store.save();
      return;
    }
    let changed = false;
    if (user.role !== 'employee') { user.role = 'employee'; changed = true; }
    if (!Array.isArray(user.pages) || user.pages.join(',') !== 'employee,coordinator') {
      user.pages = ['employee', 'coordinator'];
      changed = true;
    }
    if (!user.canEditCityCarrier) { user.canEditCityCarrier = true; changed = true; }
    if (!user.canCoordinate) { user.canCoordinate = true; changed = true; }
    if (changed) store.save();
  }

  function signInPeople() {
    ensureTrackerUser();
    ensureSaeedUser();
    const seen = new Set();
    const out = [];
    USERS.forEach((u) => {
      if (!u || u.role === 'admin' || u.id === 'admin' || seen.has(u.id)) return;
      seen.add(u.id);
      out.push(u);
    });
    extraUsersRef().forEach((u) => {
      if (!u || !u.id || seen.has(u.id)) return;
      seen.add(u.id);
      out.push(u);
    });
    return out;
  }

  function publicPerson(user) {
    const pages = pagesFor(user);
    const builtIn = USERS.some((u) => u.id === user.id) || user.id === 'tracker' || user.id === 'saeed';
    return {
      id: user.id,
      name: user.name,
      role: user.role,
      pages,
      page: pages.map((key) => PAGE_LABEL[key] || key).join(' and '),
      canCoordinate: pages.includes('coordinator') || user.role === 'coordinator' || !!user.canCoordinate,
      canInventory: !!user.canInventory,
      builtIn,
    };
  }

  function normalizePhone(value) {
    const ar = '٠١٢٣٤٥٦٧٨٩';
    return String(value || '')
      .trim()
      .replace(/[٠-٩]/g, (d) => String(ar.indexOf(d)))
      .replace(/[^\d+]/g, '');
  }

  router.post('/attendance', (req, res) => {
    const name = String((req.body && req.body.name) || '').trim();
    const company = String((req.body && req.body.company) || '').trim();
    const phone = normalizePhone(req.body && req.body.phone);
    if (name.length < 2) {
      return res.status(400).json({ error: 'أدخل الاسم' });
    }
    if (!isKnownCompany(company)) {
      return res.status(400).json({ error: 'اختر الشركة من القائمة' });
    }
    if (phone.replace(/\D/g, '').length < 9) {
      return res.status(400).json({ error: 'أدخل رقم جوال صحيح' });
    }
    if (!Array.isArray(store.data.attendance)) store.data.attendance = [];
    const entry = {
      id: `att_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      at: new Date().toISOString(),
      name,
      company,
      phone,
    };
    store.data.attendance.unshift(entry);
    if (store.data.attendance.length > 5000) store.data.attendance.length = 5000;
    store.save();
    return res.json({ ok: true, entry });
  });

  const ATTEND_HOLD_MS = 2 * 60 * 60 * 1000;

  function attendanceRows() {
    if (!Array.isArray(store.data.attendance)) store.data.attendance = [];
    return store.data.attendance;
  }

  function attendanceOpen(entry, viewerId) {
    if (!entry || entry.usedAt) return false;
    if (!entry.heldBy) return true;
    const heldAt = Date.parse(entry.heldAt || '') || 0;
    if (heldAt && Date.now() - heldAt > ATTEND_HOLD_MS) {
      entry.heldBy = '';
      entry.heldAt = '';
      return true;
    }
    return entry.heldBy === viewerId;
  }

  function normalizeCityKey(value) {
    return String(value || '')
      .trim()
      .replace(/[أإآٱ]/g, 'ا')
      .replace(/ى/g, 'ي')
      .replace(/ة/g, 'ه')
      .replace(/\s+/g, '')
      .toLowerCase();
  }

  function isOpenCityForAllCompanies(city) {
    const key = normalizeCityKey(city);
    if (!key) return true;
    if (key === 'الرياض' || key === 'جده') return true;
    return key.includes('اوتومول') || key.includes('automall');
  }

  function requestCity(req) {
    return String((req.query && req.query.city) || (req.body && req.body.city) || '').trim();
  }

  function requestAssignedCompany(req) {
    return String((req.query && req.query.company) || (req.body && req.body.company) || '').trim();
  }

  function printedCarsByCompanyForCity(city) {
    const want = normalizeCityKey(city);
    const counts = new Map();
    if (!want) return counts;
    store.allVehicles().forEach((v) => {
      if (!isCoordinatorPrinted(v) || !v.ops) return;
      if (String(v.ops.coordinatorPrintKind || '') === 'warehouse') return;
      const company = String(v.ops.coordinatorPrintCompany || '').trim();
      if (!company) return;
      const printedCity = normalizeCityKey(v.ops.coordinatorPrintCity || v.ops.transferCity);
      if (printedCity !== want) return;
      counts.set(company, (counts.get(company) || 0) + 1);
    });
    return counts;
  }

  /** assignedCompany: الناقل set by Hanouf / Rasha on the VIN — always offered, even outside the city rotation. */
  function attendanceAvailablePayload(viewerId, city, assignedCompany = '') {
    const groups = new Map();
    attendanceRows().forEach((entry) => {
      if (!attendanceOpen(entry, viewerId)) return;
      const company = String(entry.company || '').trim();
      if (!company) return;
      if (!groups.has(company)) groups.set(company, { company, available: 0, people: [] });
      const g = groups.get(company);
      const mine = entry.heldBy === viewerId;
      if (!mine) g.available += 1;
      g.people.push({
        id: entry.id,
        name: entry.name,
        phone: entry.phone,
        held: mine,
      });
    });
    let list = [...groups.values()]
      .filter((g) => g.available > 0 || g.people.some((p) => p.held))
      .sort((a, b) => a.company.localeCompare(b.company, 'ar'));
    if (!isOpenCityForAllCompanies(city)) {
      const counts = printedCarsByCompanyForCity(city);
      const competing = list.filter((g) => g.available > 0);
      if (competing.length) {
        let min = Infinity;
        competing.forEach((g) => {
          const n = counts.get(g.company) || 0;
          if (n < min) min = n;
        });
        list = list.filter((g) => {
          if (g.people.some((p) => p.held)) return true;
          if (assignedCompany && g.company === assignedCompany) return g.available > 0;
          return g.available > 0 && (counts.get(g.company) || 0) === min;
        });
      }
    }
    return list;
  }

  function releaseHoldsFor(viewerId, exceptId) {
    attendanceRows().forEach((entry) => {
      if (entry.heldBy === viewerId && entry.id !== exceptId && !entry.usedAt) {
        entry.heldBy = '';
        entry.heldAt = '';
      }
    });
  }

  router.get('/attendance/available', auth, (req, res) => {
    if (!canCoordinate(req.dtUser)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    res.json({ companies: attendanceAvailablePayload(req.dtUser.userId, requestCity(req), requestAssignedCompany(req)) });
  });

  router.post('/attendance/hold', auth, (req, res) => {
    if (!canCoordinate(req.dtUser)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const id = String((req.body && req.body.id) || '').trim();
    const entry = attendanceRows().find((e) => e.id === id);
    if (!entry || entry.usedAt) {
      return res.status(404).json({ error: 'لا يوجد حضور متاح لهذا الاسم' });
    }
    if (entry.heldBy && entry.heldBy !== req.dtUser.userId) {
      const heldAt = Date.parse(entry.heldAt || '') || 0;
      if (!heldAt || Date.now() - heldAt <= ATTEND_HOLD_MS) {
        return res.status(409).json({ error: 'هذا الاسم محجوز الآن' });
      }
    }
    releaseHoldsFor(req.dtUser.userId, id);
    entry.heldBy = req.dtUser.userId;
    entry.heldAt = new Date().toISOString();
    store.save();
    return res.json({
      ok: true,
      entry: { id: entry.id, name: entry.name, company: entry.company, phone: entry.phone },
      companies: attendanceAvailablePayload(req.dtUser.userId, requestCity(req), requestAssignedCompany(req)),
    });
  });

  router.post('/attendance/release', auth, (req, res) => {
    if (!canCoordinate(req.dtUser)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    releaseHoldsFor(req.dtUser.userId, '');
    store.save();
    return res.json({ ok: true, companies: attendanceAvailablePayload(req.dtUser.userId, requestCity(req), requestAssignedCompany(req)) });
  });

  /**
   * Coordinator memo company list — every الناقل company (not limited to attendance check-ins)
   * with how many cars each took (memo + display prints). Attendance names only feed suggestions.
   */
  router.get('/coordinator/companies', auth, (req, res) => {
    if (!canCoordinate(req.dtUser)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const today = todayKey();
    const map = new Map();
    const row = (company) => {
      const key = String(company || '').trim();
      if (!key) return null;
      if (!map.has(key)) map.set(key, { company: key, total: 0, today: 0, people: [] });
      return map.get(key);
    };
    allCarriers().forEach(row);
    (store.data.prints || []).forEach((p) => {
      if (!p || p.kind === 'warehouse') return;
      const r = row(p.company);
      if (!r) return;
      const n = Array.isArray(p.vins) ? p.vins.length : 0;
      r.total += n;
      const riyadhDay = saudiDay(p.at);
      if (riyadhDay === today) r.today += n;
    });
    attendanceRows().forEach((entry) => {
      if (!attendanceOpen(entry, req.dtUser.userId)) return;
      const r = row(entry.company);
      if (r) r.people.push({ id: entry.id, name: entry.name, phone: entry.phone || '' });
    });
    const companies = [...map.values()].sort((a, b) => (b.total - a.total) || a.company.localeCompare(b.company, 'ar'));
    return res.json({ at: new Date().toISOString(), companies });
  });

  router.get('/meta', (req, res) => {
    // Optional auth for month-close banner when token present
    const token = String(
      req.headers['x-delivery-transform-token']
      || req.headers['x-dt-token']
      || ''
    ).trim();
    const session = token ? store.getSession(token) : null;
    const payload = {
      module: 'delivery-transformation',
      isolated: true,
      statuses: STATUSES,
      carriers: allCarriers(),
      transferCities: allCities(),
      yesNo: YES_NO,
      users: signInPeople().map((u) => {
        const pub = publicPerson(u);
        return {
          id: pub.id,
          name: pub.name,
          role: pub.role,
          pages: pub.pages,
          canCoordinate: pub.canCoordinate,
          canInventory: pub.canInventory,
        };
      }),
      employees: vacationList(),
      currentMonth: currentMonthKey(),
      previousMonth: monthClose.previousMonthKey(currentMonthKey()),
      lastMonthUploadStatuses: LAST_MONTH_UPLOAD_STATUSES,
      today: todayKey(),
      imports: store.data.meta.imports || {},
      pendingAssignments: Object.keys(store.data.meta.pendingAssignments || {}).length,
      memoInvoiceNext: peekMemoInvoice(),
    };
    if (session && isManager(session.role)) {
      payload.monthClose = monthClose.monthCloseStatus(store);
    }
    res.json(payload);
  });

  router.get('/month-close', auth, requireRole('admin', 'hanouf'), (_req, res) => {
    res.json(monthClose.monthCloseStatus(store));
  });

  router.get('/month-close/download', auth, requireRole('admin', 'hanouf'), (req, res) => {
    const status = monthClose.monthCloseStatus(store);
    if (!status.ready && !status.purged) {
      return res.status(404).json({ error: 'No month archive ready yet (runs automatically on day 1)' });
    }
    const mc = store.data.meta.monthClose;
    if (!mc || !mc.archiveFile || !fs.existsSync(mc.archiveFile)) {
      return res.status(404).json({ error: 'Archive file missing — wait for day-1 prepare' });
    }
    monthClose.markDownloaded(store, req.dtUser.name);
    const name = `DT-Month-Close-${mc.forMonth || 'archive'}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    return res.sendFile(path.resolve(mc.archiveFile));
  });

  router.post('/month-close/apply', auth, requireRole('admin', 'hanouf'), (req, res) => {
    try {
      const result = monthClose.applyMonthClosePurge(store, req.dtUser.name);
      return res.json({
        ok: true,
        ...result,
        monthClose: monthClose.monthCloseStatus(store),
      });
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Could not apply month close' });
    }
  });

  router.post('/month-close/prepare', auth, requireRole('admin'), (req, res) => {
    try {
      monthClose.forcePrepare(store, req.dtUser.name);
      return res.json({ ok: true, monthClose: monthClose.monthCloseStatus(store) });
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Could not prepare month close' });
    }
  });

  router.post('/auth/collector', (req, res) => {
    const pass = String((req.body && req.body.password) || '').trim();
    const saved = String(userPasswordMap().collector || '').trim();
    if (pass !== (saved || password)) return res.status(401).json({ error: 'Invalid password' });
    const collector = { id: 'collector', name: 'Collector', role: 'admin' };
    const token = store.createSession(collector);
    return res.json({
      ok: true,
      token,
      user: { id: collector.id, name: collector.name, role: collector.role },
    });
  });

  router.post('/auth/login', (req, res) => {
    const user = store.getUserByLogin(req.body && req.body.username);
    if (!user || user.role === 'admin' || user.id === 'admin') {
      return res.status(401).json({ error: 'Unknown user' });
    }
    const pass = String((req.body && req.body.password) || '').trim();
    if (pass !== passwordFor(user.id)) return res.status(401).json({ error: 'Invalid password' });
    const token = store.createSession(user);
    const pub = publicPerson(user);
    return res.json({
      ok: true,
      token,
      user: {
        id: user.id,
        name: user.name,
        role: user.role,
        pages: pub.pages,
        ...publicUserFlags({ userId: user.id, role: user.role }, guestExpIds()),
      },
    });
  });

  function canSetPasswords(user) {
    return !!(user && (user.role === 'admin' || user.userId === 'hanouf'));
  }

  function passwordPage(user) {
    if (!user) return '';
    if (user.id === 'collector') return 'Admin page';
    const pages = pagesFor(user);
    return pages.map((key) => PAGE_LABEL[key] || key).join(' and ') || 'Sign in';
  }

  router.get('/users/passwords', auth, (req, res) => {
    if (!canSetPasswords(req.dtUser)) return res.status(403).json({ error: 'Forbidden' });
    const map = userPasswordMap();
    const users = [
      { id: 'collector', name: 'Data collector', role: 'admin' },
      ...signInPeople(),
    ].map((u) => ({
      id: u.id,
      name: u.name,
      page: passwordPage(u),
      custom: !!String(map[u.id] || '').trim(),
    }));
    return res.json({ users });
  });

  router.put('/users/password', auth, (req, res) => {
    if (!canSetPasswords(req.dtUser)) return res.status(403).json({ error: 'Forbidden' });
    const userId = String((req.body && req.body.userId) || '').trim().toLowerCase();
    const next = String((req.body && req.body.password) || '').trim();
    const user = userId === 'collector'
      ? { id: 'collector', name: 'Data collector', role: 'admin' }
      : signInPeople().find((u) => u.id === userId && u.role !== 'admin');
    if (!user) return res.status(400).json({ error: 'Choose a user' });
    if (next.length < 4) return res.status(400).json({ error: 'Use at least 4 characters' });
    userPasswordMap()[userId] = next;
    store.pushAudit({
      user: req.dtUser.name,
      action: 'set_user_password',
      oldValue: userId,
      newValue: passwordPage(user),
    });
    store.save();
    return res.json({ ok: true, userId, name: user.name, page: passwordPage(user) });
  });

  router.post('/auth/logout', auth, (req, res) => {
    store.destroySession(req.dtToken);
    res.json({ ok: true });
  });

  router.get('/auth/me', auth, (req, res) => {
    res.json({
      user: {
        id: req.dtUser.userId,
        name: req.dtUser.name,
        role: req.dtUser.role,
        pages: pagesFor(userRecord(req.dtUser) || { id: req.dtUser.userId, role: req.dtUser.role }),
        ...publicUserFlags(req.dtUser, guestExpIds()),
      },
    });
  });

  router.get('/print-invoice', auth, (_req, res) => {
    res.json({ next: peekMemoInvoice() });
  });

  router.post('/print-invoice', auth, (req, res) => {
    if (!canCoordinate(req.dtUser)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const invoiceNumber = consumeMemoInvoice();
    store.pushAudit({
      user: req.dtUser.name,
      action: 'print_invoice',
      oldValue: String(invoiceNumber),
      newValue: String(invoiceNumber + 1),
      vin: String((req.body && req.body.vin) || ''),
    });
    return res.json({
      ok: true,
      invoiceNumber,
      next: peekMemoInvoice(),
    });
  });

  router.post('/print-complete', auth, (req, res) => {
    if (!canCoordinate(req.dtUser)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const raw = Array.isArray(req.body && req.body.vins)
      ? req.body.vins
      : [req.body && req.body.vin];
    const kind = String((req.body && req.body.kind) || 'memo').trim() || 'memo';
    const now = new Date().toISOString();
    const printedAtSaudi = saudiStamp(new Date());
    const printCompany = String((req.body && req.body.company) || '').trim();
    const printCity = String((req.body && req.body.city) || '').trim();
    const attendanceId = String((req.body && req.body.attendanceId) || '').trim();
    const invoiceNumber = String((req.body && req.body.invoiceNumber) || '').trim();
    const rawLabel = String((req.body && req.body.label) || '').trim();
    const label = kind === 'display' ? (rawLabel === 'داخلي' ? 'داخلي' : rawLabel === 'عرض' ? 'عرض' : '') : '';
    if (kind === 'display' && !label) {
      return res.status(400).json({ error: 'اختر المرفق: داخلي أو صالة عرض' });
    }
    const editOf = String((req.body && req.body.editOf) || '').trim();
    let prev = null;
    if (editOf) {
      prev = (store.data.prints || []).find((p) => p && p.id === editOf);
      if (!prev) return res.status(404).json({ error: 'المذكرة غير موجودة' });
    }
    const snapshotCars = (req.body && req.body.snapshot && Array.isArray(req.body.snapshot.cars)) ? req.body.snapshot.cars : [];
    const marked = [];
    raw.forEach((item) => {
      const v = store.getVehicle(item);
      if (!v) return;
      if (!v.ops) v.ops = emptyOps();
      const sheetCarrier = kind === 'warehouse' ? 'المستودع' : (printCompany || (kind === 'display' ? label : ''));
      if (sheetCarrier) applyCoordinatorCarrier(v, sheetCarrier, req.dtUser.name, now);
      if (!prev) {
        v.ops.coordinatorPrintedAt = printedAtSaudi;
        markDeliveryNote(store, v.vin);
        v.ops.coordinatorPrintedBy = req.dtUser.name;
      }
      v.ops.coordinatorPrintKind = kind;
      v.ops.coordinatorPrintLabel = label;
      if (kind === 'warehouse') {
        v.ops.coordinatorPrintCompany = '';
        v.ops.coordinatorPrintCity = '';
      } else {
        v.ops.coordinatorPrintCompany = printCompany;
        v.ops.coordinatorPrintCity = printCity || String((v.ops.transferCity || '')).trim();
        if (invoiceNumber || (prev && prev.invoiceNumber)) {
          v.ops.coordinatorPrintInvoice = invoiceNumber || prev.invoiceNumber;
        }
      }
      const typed = snapshotCars.find((c) => normVin(c && c.chassis) === normVin(v.vin));
      const remark = String((typed && typed.remarks) || '').trim();
      const previousNote = String(v.ops.notes || '').trim();
      if (remark && remark !== previousNote && (prev || !previousNote)) {
        if (prev && previousNote) {
          v.ops.noteChangedFrom = previousNote;
          v.ops.noteChangedBy = req.dtUser.name;
          v.ops.noteChangedAt = now;
        }
        v.ops.notes = remark;
      }
      v.ops.updatedAt = now;
      v.ops.updatedBy = req.dtUser.name;
      marked.push(v.vin);
      store.pushAudit({
        vin: v.vin,
        user: req.dtUser.name,
        action: prev ? 'urgent_edit_print' : 'coordinator_print',
        oldValue: prev ? prev.id : '',
        newValue: kind,
      });
    });
    if (attendanceId && !prev) {
      const att = attendanceRows().find((e) => e.id === attendanceId);
      if (att && !att.usedAt) {
        att.usedAt = now;
        att.leftAt = now;
        att.usedBy = req.dtUser.name;
        att.usedVins = marked.slice();
        att.usedCity = printCity;
        att.usedCompany = printCompany || att.company;
        att.heldBy = '';
        att.heldAt = '';
      }
    }
    if (!Array.isArray(store.data.prints)) store.data.prints = [];
    // Display / internal VINs are typed by hand and may not be on the Live Sheet — log them anyway.
    const printVins = kind === 'display'
      ? [...new Set(raw.map((item) => normVin(item)).filter(Boolean))]
      : marked;
    if (printVins.length) {
      const newId = `prn_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const rec = {
        id: newId,
        at: printedAtSaudi,
        kind,
        label,
        company: kind === 'warehouse' ? '' : printCompany,
        city: kind === 'warehouse' ? '' : printCity,
        vins: printVins.map((vin) => {
          const v = store.getVehicle(vin);
          const typed = snapshotCars.find((c) => normVin(c && c.chassis) === vin);
          return {
            vin,
            product: (typed && String(typed.model || '').trim()) || (v && v.raw && v.raw.product) || '',
            customer: (v && v.raw && v.raw.userName) || '',
            plate: (typed && String(typed.plate || '').trim()) || '',
            remarks: (typed && String(typed.remarks || '').trim()) || '',
          };
        }),
        printedBy: prev ? (prev.printedBy || req.dtUser.name) : req.dtUser.name,
        attendanceId: prev ? (prev.attendanceId || '') : attendanceId,
        invoiceNumber: kind === 'warehouse' ? '' : (prev && prev.invoiceNumber ? prev.invoiceNumber : invoiceNumber),
        snapshot: (() => {
          const snap = req.body && req.body.snapshot;
          if (!snap || typeof snap !== 'object') return null;
          try { return JSON.parse(JSON.stringify(snap)); } catch { return snap; }
        })(),
      };
      if (prev) {
        rec.editedFrom = prev.editedFrom || prev.id;
        rec.replaces = prev.id;
        rec.revision = (Number(prev.revision) || 1) + 1;
        rec.editedBy = req.dtUser.name;
        rec.editedAt = now;
        rec.editedAtSaudi = printedAtSaudi;
        rec.urgent = true;
        rec.changes = printChanges(prev, rec);
        prev.supersededBy = newId;
        prev.supersededAt = now;
        const summary = rec.changes.length
          ? rec.changes.map((c) => `${c.field}: ${c.from || '—'} → ${c.to || '—'}`).join(' · ')
          : 'Reprinted with no changes';
        store.pushAudit({
          vin: (rec.vins[0] && rec.vins[0].vin) || '',
          user: req.dtUser.name,
          action: 'urgent_edit_print',
          oldValue: `${prev.id} · rev ${Number(prev.revision) || 1} · invoice ${prev.invoiceNumber || '—'}`,
          newValue: `${newId} · rev ${rec.revision} · ${summary}`.slice(0, 2000),
        });
      }
      store.data.prints.unshift(rec);
    }
    if (printVins.length || (attendanceId && !prev)) {
      marked.forEach((vin) => noteLiveVehicle(store.getVehicle(vin)));
      store.save();
    }
    return res.json({ ok: true, vins: marked, edited: !!prev });
  });

  /** Coordinator company, or التسليم في المستودع, becomes الناقل on the Live Sheet now. */
  router.post('/coordinator/carrier', auth, (req, res) => {
    if (!canCoordinate(req.dtUser) && !canAssignCarrier(req.dtUser)) {
      return res.status(403).json({ error: 'Only a coordinator can update الناقل from the print page' });
    }
    const company = String((req.body && req.body.company) || '').trim();
    if (!company) return res.status(400).json({ error: 'اختر الشركة' });
    const vins = Array.isArray(req.body && req.body.vins) ? req.body.vins : [];
    const now = new Date().toISOString();
    const changed = [];
    vins.forEach((item) => {
      const v = store.getVehicle(item);
      if (!v) return;
      const from = String((v.ops && v.ops.carrier) || '').trim();
      if (applyCoordinatorCarrier(v, company, req.dtUser.name, now)) {
        changed.push({ vin: v.vin, from, to: company, original: v.ops.carrierChangedFrom || '' });
      }
    });
    if (changed.length) {
      changed.forEach((c) => noteLiveVehicle(store.getVehicle(c.vin)));
      store.save();
    }
    return res.json({ ok: true, changed });
  });

  /** Coordinator "If VIN not assigned": Sales Raw VINs (Proforma filled · not invoiced) not on the Live Sheet yet. */
  router.get('/sales-raw-vins', auth, (req, res) => {
    if (!canCoordinate(req.dtUser)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const rows = Object.values(pendingMap())
      .filter((p) => p && p.vin && !store.getVehicle(p.vin))
      .map((p) => ({ vin: p.vin, raw: { ...emptyRaw(), ...(p.raw || {}), vin: p.vin }, uploadedAt: p.uploadedAt || '' }))
      .sort((a, b) => String(b.raw.proformaDate || '').localeCompare(String(a.raw.proformaDate || ''))
        || a.vin.localeCompare(b.vin));
    const last = (store.data.meta.imports || {}).lastSalesRaw || null;
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      at: new Date().toISOString(),
      total: rows.length,
      lastSalesRaw: last ? { at: last.at, by: last.by, filename: last.filename } : null,
      rows,
    });
  });

  router.get('/inventory', auth, (req, res) => {
    if (!canInventory(req.dtUser) && req.dtUser.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    return res.json(buildInventoryPayload(req.dtUser));
  });

  router.post('/inventory/claim', auth, (req, res) => {
    if (!canInventory(req.dtUser)) return res.status(403).json({ error: 'Forbidden' });
    const vins = selectedInventoryVins(req);
    if (!vins.length) return res.status(400).json({ error: 'Select at least one VIN' });
    const now = new Date().toISOString();
    const label = String((req.body && req.body.label) || '').trim();
    const result = applyInventoryClaim(vins, req.dtUser, now, { label });
    if (result.error) return res.status(400).json({ error: result.error });
    store.save();
    return res.json({ ok: true, ...result, ...buildInventoryPayload(req.dtUser) });
  });

  router.post('/inventory/release', auth, (req, res) => {
    if (!canInventory(req.dtUser)) return res.status(403).json({ error: 'Forbidden' });
    const vins = selectedInventoryVins(req);
    if (!vins.length) return res.status(400).json({ error: 'Select at least one VIN' });
    const now = new Date().toISOString();
    const result = applyInventoryClaim(vins, req.dtUser, now, { release: true });
    store.save();
    return res.json({ ok: true, ...result, ...buildInventoryPayload(req.dtUser) });
  });

  router.post('/inventory/label', auth, (req, res) => {
    if (!canInventory(req.dtUser)) return res.status(403).json({ error: 'Forbidden' });
    const vins = selectedInventoryVins(req);
    if (!vins.length) return res.status(400).json({ error: 'Select at least one VIN' });
    const now = new Date().toISOString();
    const label = String((req.body && req.body.label) || '').trim();
    const result = applyInventoryLabel(vins, req.dtUser, now, label);
    if (result.error) return res.status(400).json({ error: result.error });
    store.save();
    return res.json({ ok: true, ...result, ...buildInventoryPayload(req.dtUser) });
  });

  /** Original printed page, and the latest urgent edit of that same page when one exists. */
  function printPagesForVin(vin, index) {
    const key = normVin(vin);
    if (!key) return { printId: '', changedId: '' };
    const related = index
      ? (index.get(key) || [])
      : (store.data.prints || []).filter((p) =>
        Array.isArray(p && p.vins) && p.vins.some((item) => normVin((item && item.vin) || item) === key)
      );
    if (!related.length) return { printId: '', changedId: '' };
    const byId = new Map(related.map((p) => [p.id, p]));
    const roots = related.filter((p) => !p.replaces && !p.editedFrom);
    const root = roots.slice().sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')))[0] || related[0];
    let cursor = root;
    const seen = new Set();
    while (cursor && cursor.supersededBy && byId.has(cursor.supersededBy) && !seen.has(cursor.id)) {
      seen.add(cursor.id);
      cursor = byId.get(cursor.supersededBy);
    }
    return {
      printId: root && root.id ? root.id : '',
      changedId: cursor && root && cursor.id !== root.id ? cursor.id : '',
    };
  }

  /** Live Sheet — every role can list; edit only admin/employee via PATCH */
  function dataRev() {
    const meta = store.data.meta || {};
    const vehicles = store.data.vehicles || {};
    const prints = Array.isArray(store.data.prints) ? store.data.prints.length : 0;
    return `${meta.updatedAt || ''}:${Object.keys(vehicles).length}:${prints}`;
  }

  router.get('/live-sheet', auth, (req, res) => {
    const clientRev = String((req.query && req.query.rev) || '');
    if (clientRev && clientRev === dataRev()) {
      return res.json({
        unchanged: true,
        rev: clientRev,
        at: (store.data.meta && store.data.meta.updatedAt) || new Date().toISOString(),
      });
    }
    monthClose.rollSheetMonths(store);
    const q = String((req.query && req.query.q) || '').trim().toLowerCase();
    const isCoordinator = req.dtUser.role === 'coordinator';
    const sheetView = isCoordinator && String((req.query && req.query.view) || '') === 'sheet';
    let list = store.allVehicles();
    if (isCoordinator) {
      list = list.filter((v) => !isCoordinatorPrinted(v));
    }
    if (q) {
      list = list.filter((v) => {
        const hay = [
          v.vin,
          v.raw && v.raw.salesOrder,
          v.raw && v.raw.product,
          v.raw && v.raw.salesType,
          v.raw && v.raw.userName,
          v.ops && v.ops.transferCity,
          ...(isCoordinator ? [] : [
            v.ops && v.ops.opsStatus,
            v.ops && v.ops.carrier,
            v.ops && v.ops.assignedEmployeeName,
          ]),
        ].join(' ').toLowerCase();
        return hay.includes(q);
      });
    }
    const month = String((req.query && req.query.month) || '').trim().slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(month)) {
      list = list.filter((v) => inMonth(v, month));
    }
    if (!isCoordinator) {
      const wants = (val) => String(val || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
      const anyOf = (val, pick) => {
        const need = wants(val);
        if (!need.length) return;
        list = list.filter((v) => need.includes(String(pick(v) || '').trim().toLowerCase()));
      };
      anyOf(req.query.employee, (v) => v.ops && v.ops.assignedEmployeeName);
      anyOf(req.query.status, (v) => v.ops && v.ops.opsStatus);
      const carrierNeed = wants(req.query.carrier);
      if (carrierNeed.length) {
        list = list.filter((v) => {
          const car = String((v.ops && v.ops.carrier) || '').trim().toLowerCase();
          return carrierNeed.some((w) => (w === '__empty__' ? !car : car === w));
        });
      }
    }
    list.sort((a, b) => sheetStatusRank(a) - sheetStatusRank(b)
      || String((a.raw && (a.raw.proformaDate || a.raw.date)) || '').localeCompare(String((b.raw && (b.raw.proformaDate || b.raw.date)) || ''))
      || String(a.vin).localeCompare(String(b.vin)));
    const byStatus = {};
    const byEmployee = {};
    const byCarrier = {};
    const bySalesType = {};
    list.forEach((v) => {
      const st = (v.ops && v.ops.opsStatus) || '(blank)';
      byStatus[st] = (byStatus[st] || 0) + 1;
      const emp = (v.ops && v.ops.assignedEmployeeName) || '(unassigned)';
      byEmployee[emp] = (byEmployee[emp] || 0) + 1;
      const car = String((v.ops && v.ops.carrier) || '').trim() || '(empty)';
      byCarrier[car] = (byCarrier[car] || 0) + 1;
      const stype = (v.raw && v.raw.salesType) || '(blank)';
      bySalesType[stype] = (bySalesType[stype] || 0) + 1;
    });
    res.json({
      at: new Date().toISOString(),
      rev: dataRev(),
      total: list.length,
      byStatus: isCoordinator ? {} : byStatus,
      byEmployee: isCoordinator ? {} : byEmployee,
      byCarrier: isCoordinator ? {} : byCarrier,
      bySalesType,
      readOnly: isCoordinator,
      imports: store.data.meta.imports || {},
      rows: (() => {
        const printIndex = new Map();
        (store.data.prints || []).forEach((p) => {
          (p && Array.isArray(p.vins) ? p.vins : []).forEach((item) => {
            const vinKey = normVin((item && item.vin) || item);
            if (!vinKey) return;
            if (!printIndex.has(vinKey)) printIndex.set(vinKey, []);
            printIndex.get(vinKey).push(p);
          });
        });
        return list.map((v) => {
        const row = publicVehicle(v, req.dtUser, { sheet: sheetView });
        const pages = printPagesForVin(v.vin, printIndex);
        if (row && row.ops) {
          row.ops.printPageId = pages.printId;
          row.ops.changedPageId = pages.changedId;
        }
        return row;
        });
      })(),
    });
  });

  function uploadedFile(req) {
    const buf = Buffer.isBuffer(req.body) ? req.body : null;
    let filename = String(req.headers['x-filename'] || 'upload.xlsx');
    try { filename = decodeURIComponent(filename); } catch (_) { /* keep raw */ }
    return { buf, filename };
  }

  /** New VINs from Sales Raw (Proforma Date = today) waiting for Hanouf to confirm. */
  function pendingMap() {
    if (!store.data.meta.pendingAssignments) store.data.meta.pendingAssignments = {};
    return store.data.meta.pendingAssignments;
  }

  function salesRawIndex() {
    if (!store.data.meta.salesRawByVin || typeof store.data.meta.salesRawByVin !== 'object') {
      store.data.meta.salesRawByVin = {};
    }
    return store.data.meta.salesRawByVin;
  }

  function columnRank(letter) {
    return String(letter || '').toUpperCase().split('').reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0);
  }

  function mergeSheetColumns(prev, next) {
    const incoming = Array.isArray(next) ? next : [];
    if (!incoming.length) return Array.isArray(prev) ? prev : [];
    const byLetter = new Map();
    (Array.isArray(prev) ? prev : []).forEach((col) => {
      if (col && col.letter) byLetter.set(col.letter, col);
    });
    incoming.forEach((col) => {
      if (!col || !col.letter) return;
      const old = byLetter.get(col.letter);
      const value = String(col.value == null ? '' : col.value).trim();
      if (!value && old && String(old.value || '').trim()) {
        byLetter.set(col.letter, {
          letter: col.letter,
          label: col.label || old.label || col.letter,
          value: old.value,
        });
        return;
      }
      byLetter.set(col.letter, {
        letter: col.letter,
        label: col.label || (old && old.label) || col.letter,
        value,
      });
    });
    return [...byLetter.values()].sort((a, b) => columnRank(a.letter) - columnRank(b.letter));
  }

  function rememberSalesRaw(vin, raw, now, by, opts = {}) {
    const key = normVin(vin);
    if (!key) return { added: false, invoiceFilled: false };
    const map = salesRawIndex();
    if (opts.onlyAdd && map[key]) {
      const invoice = String((raw && raw.invoiceDate) || '').trim();
      const hadInvoice = String((map[key].raw && map[key].raw.invoiceDate) || '').trim();
      if (invoice && !hadInvoice) {
        if (!map[key].raw) map[key].raw = { ...emptyRaw(), vin: key };
        map[key].raw.invoiceDate = invoice;
        return { added: false, invoiceFilled: true };
      }
      return { added: false, invoiceFilled: false };
    }
    const existed = !!map[key];
    const prev = (map[key] && map[key].raw) || {};
    const next = { ...emptyRaw(), ...prev };
    Object.entries(raw || {}).forEach(([k, val]) => {
      if (val !== '' && val != null) next[k] = val;
    });
    next.vin = key;
    map[key] = {
      vin: key,
      raw: next,
      columns: mergeSheetColumns(map[key] && map[key].columns, opts.columns),
      at: now,
      by: by || '',
    };
    return { added: !existed, invoiceFilled: false };
  }

  function rawFromSales(vin, storeKey) {
    const key = normVin(vin);
    const ownKey = storeKey && storeKey !== key ? storeKey : '';
    const saved = (ownKey && salesRawIndex()[ownKey]) || salesRawIndex()[key];
    const waiting = (ownKey && pendingMap()[ownKey]) || pendingMap()[key];
    return {
      ...((saved && saved.raw) || {}),
      ...((waiting && waiting.raw) || {}),
      vin: key,
    };
  }

  function applyRawFromSales(v) {
    if (!v) return false;
    const src = rawFromSales(v.vin, v.storeKey);
    if (!v.raw) v.raw = { ...emptyRaw(), vin: v.vin };
    let changed = false;
    Object.entries(src).forEach(([k, val]) => {
      if (!k || k === 'vin' || val === '' || val == null) return;
      if (String(v.raw[k] ?? '') !== String(val)) {
        v.raw[k] = val;
        changed = true;
      }
    });
    v.raw.vin = v.vin;
    return changed;
  }

  function inventoryOwnerOf(rec) {
    if (!rec) return { id: '', name: '', at: '' };
    const src = rec.ops || rec;
    return {
      id: String(src.inventoryOwnerId || '').trim(),
      name: String(src.inventoryOwnerName || '').trim(),
      at: String(src.inventoryClaimedAt || '').trim(),
    };
  }

  function setInventoryOwner(rec, user, now, { label } = {}) {
    const src = rec.ops || rec;
    src.inventoryOwnerId = user ? (user.userId || user.id) : '';
    src.inventoryOwnerName = user ? user.name : '';
    src.inventoryClaimedAt = user ? now : '';
    if (!user) {
      src.inventoryLabel = '';
    } else if (label === 'display' || label === 'delivery') {
      src.inventoryLabel = label;
    } else if (!src.inventoryLabel) {
      src.inventoryLabel = 'delivery';
    }
    if (rec.ops) {
      rec.ops.updatedAt = now;
      rec.ops.updatedBy = user ? user.name : rec.ops.updatedBy;
    }
  }

  function copyPendingInventory(ops, vin) {
    const p = pendingMap()[vin];
    if (!p || !ops || !p.inventoryOwnerId) return;
    ops.inventoryOwnerId = p.inventoryOwnerId;
    ops.inventoryOwnerName = p.inventoryOwnerName || '';
    ops.inventoryClaimedAt = p.inventoryClaimedAt || '';
    ops.inventoryLabel = p.inventoryLabel || '';
    if (p.inventoryOwnerId === 'ruba' && ops.inventoryLabel === 'delivery' && !ops.guestCenter) {
      ops.guestCenter = 'Yes';
      ops.guestCenterAuto = 'ruba';
    }
  }

  function isRubaUser(user) {
    return !!user && (user.userId === 'ruba' || user.id === 'ruba');
  }

  /**
   * Ruba labels a Live Sheet VIN as Delivery → Guest Exp = Yes on the Live Sheet.
   * Switching to Display undoes it only when Guest Exp was set this way (never a manual value).
   */
  function syncGuestExpFromInventory(v, user, now, label) {
    if (!v || !v.ops || !isRubaUser(user)) return false;
    const ops = v.ops;
    const current = String(ops.guestCenter || '').trim();
    let next = current;
    if (label === 'delivery' && current !== 'Yes') {
      next = 'Yes';
      ops.guestCenterAuto = 'ruba';
    } else if (label === 'display' && ops.guestCenterAuto === 'ruba' && current === 'Yes') {
      next = '';
      ops.guestCenterAuto = '';
      ops.guestCollectAt = '';
      ops.guestCollectNote = '';
      ops.guestCollected = '';
    }
    if (next === current) return label === 'delivery' && current === 'Yes';
    ops.guestCenter = next;
    ops.updatedAt = now;
    ops.updatedBy = user.name;
    store.pushAudit({
      vin: v.vin,
      user: user.name,
      action: 'guest_exp_from_inventory',
      oldValue: current,
      newValue: next,
    });
    return next === 'Yes';
  }

  function inventoryLabelOf(rec) {
    const src = rec.ops || rec;
    const label = String(src.inventoryLabel || '').trim().toLowerCase();
    return label === 'display' || label === 'delivery' ? label : '';
  }

  function inventoryRow(vin, raw, owner, source, employee, label) {
    return {
      vin,
      product: String((raw && raw.product) || '').trim(),
      salesType: String((raw && raw.salesType) || '').trim(),
      customer: String((raw && (raw.userName || raw.customer)) || '').trim(),
      color: String((raw && raw.color) || '').trim(),
      proformaDate: String((raw && raw.proformaDate) || '').trim(),
      invoiceDate: String((raw && raw.invoiceDate) || '').trim(),
      salesOrder: String((raw && raw.salesOrder) || '').trim(),
      employee: employee || '',
      source,
      stockOwnerId: owner.id,
      stockOwner: owner.name,
      claimedAt: owner.at,
      label: label || '',
      location: '',
      stockClass: '',
      stockReason: '',
      searchArea: '',
      rtlUpdatedAt: '',
    };
  }

  function mergeRtlInventory(pool) {
    const stock = (store.data.meta && store.data.meta.rtlStock) || {};
    pool.forEach((row) => {
      const saved = stock[row.vin];
      if (!saved) return;
      row.location = saved.location || '';
      row.stockClass = saved.stockClass || '';
      row.stockReason = saved.reason || '';
      row.searchArea = saved.searchArea || '';
      row.rtlUpdatedAt = saved.updatedAt || '';
    });
    Object.values(stock).forEach((saved) => {
      if (!saved || !saved.vin || pool.some((row) => row.vin === saved.vin)) return;
      if (!['STOCK IN', 'SWAPPED IN', 'SWAPPED OUT', 'WITH DELIVERY NOTE', 'MISSING FROM RTL'].includes(saved.stockClass)) return;
      const owner = { id: saved.stockOwnerId || '', name: saved.stockOwnerName || '', at: saved.claimedAt || '' };
      const row = inventoryRow(saved.vin, { product: saved.product }, owner, 'rtl', '', '');
      row.location = saved.location || '';
      row.stockClass = saved.stockClass || '';
      row.stockReason = saved.reason || '';
      row.searchArea = saved.searchArea || '';
      row.rtlUpdatedAt = saved.updatedAt || '';
      pool.push(row);
    });
    pool.sort((a, b) => String(a.vin).localeCompare(String(b.vin)));
  }

  function viewerId(viewer) {
    return String((viewer && (viewer.userId || viewer.id)) || '').trim();
  }

  function savedInvoiceDate(vin, raw) {
    const saved = salesRawIndex()[normVin(vin)];
    return String((saved && saved.raw && saved.raw.invoiceDate) || (raw && raw.invoiceDate) || '').trim();
  }

  function yardLocationCode(location) {
    return String(location || '').replace(/\s+/g, '').toLowerCase();
  }

  /** Live Sheet vehicle location: 7022/1100 is stock in. Any other 7022/ code is stock out. */
  function liveSheetStockKind(location) {
    const code = yardLocationCode(location);
    if (code === '7022/1100') return 'in';
    if (code.startsWith('7022/')) return 'out';
    return '';
  }

  function buildInventoryPayload(viewer) {
    const who = viewerId(viewer);
    const inRows = [];
    const outRows = [];
    store.allVehicles().forEach((v) => {
      const loc = String((v.raw && v.raw.vehicleLocation) || '').trim();
      const kind = liveSheetStockKind(loc);
      if (!kind) return;
      const row = inventoryRow(
        v.vin,
        v.raw,
        inventoryOwnerOf(v),
        'live',
        (v.ops && v.ops.assignedEmployeeName) || '',
        inventoryLabelOf(v),
      );
      row.location = loc;
      row.assignedEmployeeId = (v.ops && v.ops.assignedEmployeeId) || '';
      if (kind === 'in') {
        row.stockClass = 'STOCK IN';
        row.stockReason = 'Vehicle location is 7022/1100.';
        inRows.push(row);
      } else {
        row.stockClass = 'STOCK OUT';
        row.stockReason = 'Vehicle location starts with 7022/ and is not 7022/1100.';
        outRows.push(row);
      }
    });
    inRows.sort((a, b) => String(a.vin).localeCompare(String(b.vin)));
    outRows.sort((a, b) => String(a.vin).localeCompare(String(b.vin)));
    const stockOutVins = new Set(outRows.map((r) => r.vin));
    const claimedByUser = {};
    (store.data.audit || []).forEach((a) => {
      if (!a) return;
      const userName = String(a.user || '').trim();
      if (!userName) return;
      if (a.action === 'inventory_claim') claimedByUser[userName] = (claimedByUser[userName] || 0) + 1;
    });
    const mineOf = (rows, user) => rows.filter((r) => r.assignedEmployeeId === user.id || r.employee === user.name);
    const users = USERS.filter((u) => u.canInventory).map((u) => {
      const stock = mineOf(inRows, u);
      const out = mineOf(outRows, u);
      return {
        id: u.id,
        name: u.name,
        stockIn: stock.length,
        stockOut: out.length,
        claims: claimedByUser[u.name] || 0,
        display: stock.filter((r) => r.label === 'display').length,
        delivery: stock.filter((r) => r.label === 'delivery').length,
        stock,
      };
    });
    const me = who;
    return {
      at: new Date().toISOString(),
      total: inRows.length,
      unclaimed: inRows.filter((r) => !r.stockOwnerId).length,
      mine: inRows.filter((r) => r.stockOwnerId === me).length,
      stockIn: inRows.length,
      stockOut: stockOutVins.size,
      display: inRows.filter((r) => r.label === 'display').length,
      delivery: inRows.filter((r) => r.label === 'delivery').length,
      displayRows: inRows.filter((r) => r.label === 'display'),
      deliveryRows: inRows.filter((r) => r.label === 'delivery'),
      pool: inRows,
      stock: inRows.filter((r) => r.stockOwnerId === me),
      users,
      rtlSync: (store.data.meta && store.data.meta.rtlSync && store.data.meta.rtlSync.last) || null,
      locationRule: true,
    };
  }

  function selectedInventoryVins(req) {
    const raw = Array.isArray(req.body && req.body.vins)
      ? req.body.vins
      : [req.body && req.body.vin];
    return [...new Set(raw.map(normVin).filter(Boolean))];
  }

  function normalizeInventoryLabel(value, user) {
    const label = String(value || '').trim().toLowerCase();
    if (label === 'display' || label === 'delivery') return label;
    // Ruba must choose; others default to delivery
    if (user && (user.userId === 'ruba' || user.id === 'ruba')) return '';
    return 'delivery';
  }

  function applyInventoryClaim(vins, user, now, { release = false, label = '' } = {}) {
    const claimed = [];
    const missing = [];
    const blocked = [];
    const guestExp = [];
    const tag = release ? '' : normalizeInventoryLabel(label, user);
    if (!release && (user.userId === 'ruba' || user.id === 'ruba') && !tag) {
      return { claimed, missing, blocked, guestExp, error: 'Choose Display or Delivery' };
    }
    vins.forEach((vin) => {
      const v = store.getVehicle(vin);
      if (v) {
        if (isCoordinatorPrinted(v)) {
          blocked.push(vin);
          return;
        }
        if (!v.ops) v.ops = emptyOps();
        if (release && v.ops.inventoryOwnerId && v.ops.inventoryOwnerId !== user.userId) {
          blocked.push(vin);
          return;
        }
        const prevLabel = inventoryLabelOf(v);
        setInventoryOwner(v, release ? null : user, now, { label: tag });
        if (!release && syncGuestExpFromInventory(v, user, now, inventoryLabelOf(v))) guestExp.push(vin);
        store.upsertVehicle(vin, v);
        claimed.push(vin);
        store.pushAudit({
          vin,
          user: user.name,
          action: release ? 'inventory_release' : 'inventory_claim',
          oldValue: release ? `${user.name}${prevLabel ? ` · ${prevLabel}` : ''}` : '',
          newValue: release ? '' : `${user.name}${tag ? ` · ${tag}` : ''}`,
        });
        return;
      }
      const p = pendingMap()[vin];
      if (!p) {
        const rtl = store.data.meta && store.data.meta.rtlStock && store.data.meta.rtlStock[vin];
        if (rtl && locationRuleApplies(user) && rtl.stockClass === 'STOCK IN') {
          if (release && rtl.stockOwnerId && rtl.stockOwnerId !== user.userId) {
            blocked.push(vin);
            return;
          }
          rtl.stockOwnerId = release ? '' : user.userId;
          rtl.stockOwnerName = release ? '' : user.name;
          rtl.claimedAt = release ? '' : now;
          claimed.push(vin);
          store.pushAudit({
            vin,
            user: user.name,
            action: release ? 'inventory_release' : 'inventory_claim',
            oldValue: release ? user.name : 'rtl',
            newValue: release ? '' : user.name,
          });
          return;
        }
        missing.push(vin);
        return;
      }
      if (release && p.inventoryOwnerId && p.inventoryOwnerId !== user.userId) {
        blocked.push(vin);
        return;
      }
      const prevLabel = inventoryLabelOf(p);
      setInventoryOwner(p, release ? null : user, now, { label: tag });
      claimed.push(vin);
      store.pushAudit({
        vin,
        user: user.name,
        action: release ? 'inventory_release' : 'inventory_claim',
        oldValue: release ? `${user.name}${prevLabel ? ` · ${prevLabel}` : ''}` : 'raw',
        newValue: release ? '' : `${user.name}${tag ? ` · ${tag}` : ''}`,
      });
    });
    return { claimed, missing, blocked, guestExp };
  }

  function applyInventoryLabel(vins, user, now, label) {
    const tag = String(label || '').trim().toLowerCase();
    if (tag !== 'display' && tag !== 'delivery') {
      return { updated: [], missing: [], blocked: [], error: 'Label must be display or delivery' };
    }
    if (user.userId !== 'ruba' && user.id !== 'ruba') {
      return { updated: [], missing: [], blocked: [], error: 'Only Ruba can set Display / Delivery' };
    }
    const updated = [];
    const missing = [];
    const blocked = [];
    const guestExp = [];
    vins.forEach((vin) => {
      const v = store.getVehicle(vin);
      if (v) {
        if (isCoordinatorPrinted(v)) {
          blocked.push(vin);
          return;
        }
        if (!v.ops) v.ops = emptyOps();
        if (v.ops.inventoryOwnerId !== user.userId) {
          blocked.push(vin);
          return;
        }
        const old = inventoryLabelOf(v) || '(none)';
        v.ops.inventoryLabel = tag;
        v.ops.updatedAt = now;
        v.ops.updatedBy = user.name;
        if (syncGuestExpFromInventory(v, user, now, tag)) guestExp.push(vin);
        store.upsertVehicle(vin, v);
        updated.push(vin);
        store.pushAudit({
          vin,
          user: user.name,
          action: 'inventory_label',
          oldValue: old,
          newValue: tag,
        });
        return;
      }
      const p = pendingMap()[vin];
      if (!p) {
        missing.push(vin);
        return;
      }
      if (p.inventoryOwnerId !== user.userId) {
        blocked.push(vin);
        return;
      }
      const old = inventoryLabelOf(p) || '(none)';
      p.inventoryLabel = tag;
      updated.push(vin);
      store.pushAudit({
        vin,
        user: user.name,
        action: 'inventory_label',
        oldValue: old,
        newValue: tag,
      });
    });
    return { updated, missing, blocked, guestExp };
  }

  /** meta.vacations: { employeeId: { until: 'YYYY-MM-DD' | '', by, at } } — empty until = until turned off. */
  function onVacation(empId) {
    const v = (store.data.meta.vacations || {})[empId];
    if (!v) return false;
    return !v.until || v.until >= todayKey();
  }

  function vacationList() {
    const all = store.data.meta.vacations || {};
    return USERS.filter(isAssignable).map((u) => ({
      id: u.id,
      name: u.name,
      onVacation: onVacation(u.id),
      until: onVacation(u.id) ? (all[u.id].until || '') : '',
    }));
  }

  function personKey(value) {
    return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function sameRawDetails(savedRaw, incoming) {
    const saved = savedRaw || {};
    const nextRaw = incoming || {};
    let compared = 0;
    const same = Object.keys(RAW_LABELS).every((key) => {
      const next = String(nextRaw[key] == null ? '' : nextRaw[key]).trim();
      if (!next) return true;
      compared += 1;
      const prev = String(saved[key] == null ? '' : saved[key]).trim();
      return personKey(prev) === personKey(next);
    });
    return compared === 0 || same;
  }

  function isCancelStatus(v) {
    return String((v && v.ops && v.ops.opsStatus) || '').trim() === 'الغاء';
  }

  function vehiclesWithVin(vin) {
    const key = normVin(vin);
    return store.allVehicles().filter((v) => normVin(v && v.vin) === key);
  }

  const RAW_LABELS = {
    date: 'Date',
    proformaDate: 'Proforma',
    invoiceDate: 'Invoice',
    salesOrder: 'Order',
    product: 'Product',
    salesType: 'Sales Type',
    invoiceOwner: 'Invoice Owner',
    userName: 'Customer',
    salesAdvisor: 'S/A',
    phone: 'Phone',
    gtLocation: 'GT Location',
    vehicleLocation: 'Vehicle Location',
    pic: 'PIC',
    leadTime: 'Lead Time',
  };

  /** A new Sales Raw value replaces the saved one. A blank cell does not clear it. */
  function applyImportedRaw(v, incoming, now, userName) {
    if (!v.raw) v.raw = { ...emptyRaw(), vin: v.vin };
    if (!v.ops) v.ops = { ...emptyOps() };
    const changes = [];
    Object.entries(incoming || {}).forEach(([k, val]) => {
      if (!k || k === 'vin' || val === '' || val == null) return;
      const next = String(val).trim();
      if (!next) return;
      const prev = String(v.raw[k] || '').trim();
      if (prev === next) return;
      v.raw[k] = next;
      changes.push({ field: k, from: prev, to: next });
    });
    v.raw.vin = v.vin;
    if (!changes.length) return false;
    const label = changes.map((c) => `${RAW_LABELS[c.field] || c.field}: ${c.from || '—'} → ${c.to}`).join(' · ');
    v.rawUpdatedAt = now;
    v.ops.rawChangeLabel = label;
    v.ops.rawChangedAt = now;
    v.ops.rawChangedBy = userName || v.ops.rawChangedBy || '';
    v.ops.updatedAt = now;
    v.ops.updatedBy = userName || v.ops.updatedBy || '';
    store.pushAudit({
      vin: v.vin,
      user: userName || '',
      action: 'sales_raw_changed',
      oldValue: changes.map((c) => `${c.field}=${c.from || '—'}`).join(' | ').slice(0, 500),
      newValue: changes.map((c) => `${c.field}=${c.to}`).join(' | ').slice(0, 500),
    });
    return true;
  }

  function clearImportedColumns(v, now, userName) {
    const vin = v.vin;
    v.raw = { ...emptyRaw(), vin };
    v.rawUpdatedAt = now;
    if (!v.ops) v.ops = { ...emptyOps() };
    v.ops.updatedAt = now;
    v.ops.updatedBy = userName;
    v.ops.importedClearedAt = now;
    store.upsertVehicle(v.storeKey || vin, v);
    const index = salesRawIndex();
    const key = normVin(vin);
    if (index[key]) {
      index[key].raw = { ...emptyRaw(), vin: key };
      index[key].columns = [];
      index[key].cleared = true;
      index[key].at = now;
      index[key].by = userName || '';
    }
  }

  function cancelPendingId(item) {
    const vin = normVin(item && item.vin);
    const proforma = String((item.raw && item.raw.proformaDate) || '').replace(/\D/g, '');
    const order = String((item.raw && item.raw.salesOrder) || '').replace(/[^A-Za-z0-9]/g, '');
    const customer = personKey(item.raw && item.raw.userName).replace(/\s+/g, '');
    return `${vin}__${proforma}__${order}__${customer}`;
  }

  function findOtherSale(vin, raw) {
    const customer = personKey(raw && raw.userName);
    const order = String((raw && raw.salesOrder) || '').trim();
    if (!customer) return null;
    return vehiclesWithVin(vin).find((v) => {
      if (isCancelStatus(v)) return false;
      if (personKey(v.raw && v.raw.userName) !== customer) return false;
      const existingOrder = String((v.raw && v.raw.salesOrder) || '').trim();
      return !order || !existingOrder || existingOrder === order;
    }) || null;
  }

  /** A الغاء VIN missing from this Sales Raw file loses its imported columns. */
  function clearMissingCancelRows(fileVins, userName, now) {
    const cleared = [];
    store.allVehicles().slice().forEach((v) => {
      if (!isCancelStatus(v) || fileVins.has(normVin(v.vin))) return;
      const hasData = Object.entries(v.raw || {}).some(([k, val]) => k !== 'vin' && String(val || '').trim());
      if (!hasData) return;
      clearImportedColumns(v, now, userName);
      store.pushAudit({
        vin: v.vin,
        user: userName,
        action: 'cancel_cleared',
        oldValue: 'الغاء',
        newValue: 'Imported columns cleared · VIN removed from Sales Raw',
      });
      cleared.push(v.vin);
    });
    return cleared;
  }

  function recordImport(kind, summary) {
    if (!store.data.meta.imports) store.data.meta.imports = {};
    store.data.meta.imports[kind] = summary;
  }

  /**
   * Delivery notes read from the coordinator sheet in Hanouf's upload.
   * Admin sees one note per company. The coordinator no longer sees those cars.
   */
  function applyUploadedCoordinatorNotes(rows, userName, now) {
    if (!Array.isArray(store.data.prints)) store.data.prints = [];
    const known = new Set();
    store.data.prints.forEach((print) => {
      (print.vins || []).forEach((item) => {
        known.add(`${normVin(item && item.vin)}|${String(print.company || '').trim()}|${String(print.invoiceNumber || '').trim()}`);
      });
    });
    const groups = new Map();
    let notes = 0;
    (rows || []).forEach((row) => {
      const vin = normVin(row && row.vin);
      if (!vin) return;
      let vehicle = store.getVehicle(vin);
      if (!vehicle) {
        vehicle = { vin, raw: { ...emptyRaw(), vin }, ops: { ...emptyOps() } };
      }
      if (!vehicle.ops) vehicle.ops = emptyOps();
      if (!vehicle.raw) vehicle.raw = { ...emptyRaw(), vin };
      const company = String(row.company || '').trim();
      const city = String(row.city || '').trim();
      const invoice = String(row.invoice || '').trim();
      if (!String(vehicle.ops.coordinatorPrintedAt || '').trim()) {
        vehicle.ops.coordinatorPrintedAt = saudiStamp(row.printedAt) || saudiStamp(new Date());
      }
      if (!vehicle.ops.coordinatorPrintedBy && row.printedBy) vehicle.ops.coordinatorPrintedBy = row.printedBy;
      if (!vehicle.ops.coordinatorPrintKind) vehicle.ops.coordinatorPrintKind = 'memo';
      if (company && !vehicle.ops.coordinatorPrintCompany) vehicle.ops.coordinatorPrintCompany = company;
      if (city && !vehicle.ops.coordinatorPrintCity) vehicle.ops.coordinatorPrintCity = city;
      if (invoice && !vehicle.ops.coordinatorPrintInvoice) vehicle.ops.coordinatorPrintInvoice = invoice;
      if (company && !vehicle.ops.carrier) vehicle.ops.carrier = company;
      if (row.product && !vehicle.raw.product) vehicle.raw.product = row.product;
      if (row.customer && !vehicle.raw.userName) vehicle.raw.userName = row.customer;
      markDeliveryNote(store, vin);
      store.upsertVehicle(vehicle.storeKey || vin, vehicle);
      notes += 1;
      const identity = `${vin}|${company}|${invoice}`;
      if (known.has(identity)) {
        const fuller = String(row.printedAt || '').trim();
        if (/T/.test(fuller)) {
          const print = store.data.prints.find((p) => (p.vins || []).some((item) => (
            `${normVin(item && item.vin)}|${String(p.company || '').trim()}|${String(p.invoiceNumber || '').trim()}` === identity
          )));
          if (print && !/T/.test(String(print.at || ''))) {
            print.at = saudiStamp(fuller);
            if (!/T/.test(String(vehicle.ops.coordinatorPrintedAt || ''))) vehicle.ops.coordinatorPrintedAt = saudiStamp(fuller);
            store.upsertVehicle(vehicle.storeKey || vin, vehicle);
          }
        }
        return;
      }
      known.add(identity);
      const groupKey = `${company}|${city}|${invoice}|${row.printedAt || ''}`;
      if (!groups.has(groupKey)) {
        groups.set(groupKey, {
          company,
          city,
          invoice,
          printedAt: saudiStamp(row.printedAt) || saudiStamp(new Date()),
          printedBy: row.printedBy || userName,
          vins: [],
        });
      }
      groups.get(groupKey).vins.push({
        vin,
        product: row.product || '',
        customer: row.customer || '',
        plate: row.plate || '',
        remarks: row.remarks || '',
      });
    });
    groups.forEach((group) => {
      if (!group.vins.length) return;
      store.data.prints.unshift({
        id: `prn_up_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        at: group.printedAt,
        kind: 'memo',
        label: '',
        company: group.company,
        city: group.city,
        vins: group.vins,
        printedBy: group.printedBy,
        attendanceId: '',
        invoiceNumber: group.invoice,
        snapshot: null,
        source: 'hanouf-upload',
      });
    });
    return {
      notes,
      companies: new Set([...groups.values()].map((group) => group.company).filter(Boolean)).size,
    };
  }

  /**
   * Hanouf uploads the delivery sheet.
   * This month and last month: every proforma row is uploaded.
   * A second sale of the same VIN is kept. Older rows are skipped.
   * A coordinator sheet in the same file becomes a delivery note per company.
   * Existing employee entries are never overwritten.
   */
  router.post(
    '/upload',
    express.raw({ limit: RAW_UPLOAD_LIMIT, type: '*/*' }),
    auth,
    requireRole('admin', 'hanouf'),
    (req, res) => {
      const { buf, filename } = uploadedFile(req);
      if (!buf || !buf.length) return res.status(400).json({ error: 'Upload an Excel file' });
      const coordinatorRows = parseCoordinatorNotes(buf);
      let parsed = { sheet: '', items: [] };
      try {
        parsed = parseDeliverySheet(buf);
      } catch (err) {
        if (!coordinatorRows.length) return res.status(400).json({ error: `Could not read the file: ${err.message}` });
      }
      if (!parsed.items.length && !coordinatorRows.length) {
        return res.status(400).json({ error: 'No VIN column / VIN rows found in this file' });
      }

      const month = currentMonthKey();
      const prevMonth = monthClose.previousMonthKey(month);
      const now = new Date().toISOString();
      const seen = new Set();
      const summary = {
        at: now,
        by: req.dtUser.name,
        filename,
        sheet: parsed.sheet,
        month,
        previousMonth: prevMonth,
        rows: parsed.items.length,
        created: 0,
        updated: 0,
        assigned: 0,
        skippedVacation: 0,
        skippedOtherMonth: 0,
        skippedLastMonthStatus: 0,
        keptLastMonth: 0,
        coordinatorNotes: 0,
        coordinatorCompanies: 0,
        skippedNoDate: 0,
        updatedOtherMonth: 0,
        duplicates: 0,
      };

      parsed.items.forEach((item) => {
        const proforma = item.raw.proformaDate || item.raw.date || '';
        const saleOrder = String((item.raw && item.raw.salesOrder) || '').trim();
        const saleIdentity = `${item.vin}|${proforma}|${saleOrder}`;
        if (seen.has(saleIdentity)) {
          summary.duplicates += 1;
          return;
        }
        seen.add(saleIdentity);
        const rowMonth = proforma.slice(0, 7);
        const isCurrent = !!proforma && rowMonth === month;
        const isLastMonth = !!proforma && rowMonth === prevMonth;
        const takeLastMonth = isLastMonth;
        const sameSale = store.allVehicles().find((row) => row
          && row.vin === item.vin
          && String((row.raw && (row.raw.proformaDate || row.raw.date)) || '').slice(0, 10) === proforma.slice(0, 10)
          && String((row.raw && row.raw.salesOrder) || '').trim() === saleOrder);
        let storeKey = sameSale && sameSale.storeKey ? sameSale.storeKey : item.vin;
        let v = sameSale || null;
        if (!v && store.getVehicle(item.vin)) {
          const held = store.getVehicle(item.vin);
          const heldProforma = String((held.raw && (held.raw.proformaDate || held.raw.date)) || '').slice(0, 10);
          const heldOrder = String((held.raw && held.raw.salesOrder) || '').trim();
          if (heldProforma !== proforma.slice(0, 10) || heldOrder !== saleOrder) {
            storeKey = `${item.vin}${proforma.replace(/[^0-9]/g, '')}${saleOrder.replace(/[^A-Z0-9]/gi, '')}`;
            v = store.getVehicle(storeKey);
          }
        }
        if (!isCurrent && !takeLastMonth) {
          if (v && !isLastMonth) {
            // Already on the Live Sheet from an older month: fill empty details only, never clear or reassign.
            if (!v.raw) v.raw = emptyRaw();
            let changed = false;
            Object.entries(item.raw).forEach(([k, val]) => {
              if (!val || String(v.raw[k] || '').trim()) return;
              v.raw[k] = val;
              changed = true;
            });
            if (changed) {
              v.rawUpdatedAt = now;
              store.upsertVehicle(v.storeKey || storeKey, v);
              summary.updated += 1;
              summary.updatedOtherMonth += 1;
            }
            return;
          }
          if (!proforma) {
            summary.skippedNoDate += 1;
            return;
          }
          summary.skippedOtherMonth += 1;
          return;
        }

        const isNew = !v;
        if (isNew) {
          const p = pendingMap()[item.vin];
          v = { vin: item.vin, storeKey, raw: { ...emptyRaw(), ...((p && p.raw) || {}), vin: item.vin }, ops: { ...emptyOps() } };
          copyPendingInventory(v.ops, item.vin);
        }
        v.storeKey = storeKey;
        v.vin = item.vin;
        const fromLiveExtract = /live\s*sheet/i.test(String(parsed.sheet || ''));
        Object.entries(item.raw).forEach(([k, val]) => {
          if (!val) return;
          if (String(v.raw[k] || '').trim()) return;
          v.raw[k] = val;
        });
        if (!v.raw.proformaDate) v.raw.proformaDate = proforma;
        Object.entries(item.ops).forEach(([k, val]) => {
          if (k === 'carrier') {
            const next = String(val || '').trim();
            if (fromLiveExtract && next && String(v.ops.carrier || '').trim() !== next) {
              v.ops.carrier = next;
              v.ops.carrierChangedFrom = '';
              v.ops.carrierChangedBy = '';
              v.ops.carrierChangedAt = '';
            }
            return;
          }
          if (val && !String(v.ops[k] || '').trim()) v.ops[k] = val;
        });
        if (v.ops.opsStatus) scheduleEngine.recordStatusEnter(v.ops, v.ops.opsStatus, now);
        const emp = findEmployeeByPic(item.raw.pic);
        if (emp && !v.ops.assignedEmployeeId && onVacation(emp.id)) summary.skippedVacation += 1;
        else if (emp && !v.ops.assignedEmployeeId) {
          v.ops.assignedEmployeeId = emp.id;
          v.ops.assignedEmployeeName = emp.name;
          v.ops.assignedBy = req.dtUser.name;
          v.ops.assignedAt = now;
          summary.assigned += 1;
        }
        v.ops.updatedAt = now;
        v.ops.updatedBy = req.dtUser.name;
        store.upsertVehicle(storeKey, v);
        if (isNew) summary.created += 1;
        else summary.updated += 1;
        if (takeLastMonth) summary.keptLastMonth += 1;
      });

      const noteSummary = applyUploadedCoordinatorNotes(coordinatorRows, req.dtUser.name, now);
      summary.coordinatorNotes = noteSummary.notes;
      summary.coordinatorCompanies = noteSummary.companies;
      recordImport('lastUpload', summary);
      store.pushAudit({
        vin: '',
        user: req.dtUser.name,
        action: 'upload_vins',
        oldValue: filename,
        newValue: `${month}: ${summary.created} new · ${summary.updated} updated · last month kept ${summary.keptLastMonth} · delivery notes ${summary.coordinatorNotes} · companies ${summary.coordinatorCompanies} · older skipped ${summary.skippedOtherMonth}`,
      });
      store.save();
      return res.json({ ok: true, summary });
    }
  );

  /**
   * Hanouf uploads Sales Raw — refreshes vehicle details on every matching VIN
   * (all months), so every user sees the same data.
   */
  router.post(
    '/sales-raw',
    express.raw({ limit: RAW_UPLOAD_LIMIT, type: '*/*' }),
    auth,
    (req, res, next) => (canUploadSalesRaw(req.dtUser)
      ? next()
      : res.status(403).json({ error: 'Forbidden for this role' })),
    (req, res) => {
      const { buf, filename } = uploadedFile(req);
      if (!buf || !buf.length) return res.status(400).json({ error: 'Upload an Excel file' });
      let parsed;
      try {
        parsed = parseSalesRaw(buf);
      } catch (err) {
        return res.status(400).json({ error: `Could not read the file: ${err.message}` });
      }
      if (!parsed.items.length) {
        return res.status(400).json({ error: 'No VIN rows found in this Sales Raw file' });
      }

      const now = new Date().toISOString();
      const summary = {
        at: now,
        by: req.dtUser.name,
        filename,
        sheet: parsed.sheet,
        layout: parsed.layout,
        rows: parsed.items.length,
        matched: 0,
        updated: 0,
        notOnSheet: 0,
        today: todayKey(),
        todayNew: 0,
        todayOnSystem: 0,
        assignable: 0,
        skippedNoProforma: 0,
        skippedInvoiced: 0,
        skippedOnSystem: 0,
        duplicates: parsed.duplicates || 0,
        removedCancel: 0,
        clearedCancel: 0,
        cancelReview: 0,
        cancelReviews: [],
        cancelKept: 0,
        cancelStatusRemoved: 0,
      };
      const pending = pendingMap();
      parsed.items.forEach((item) => {
        const vin = normVin(item.vin);
        const cancelled = vehiclesWithVin(vin).find((row) => isCancelStatus(row));
        if (cancelled) {
          if (sameRawDetails(cancelled.raw, item.raw)) {
            summary.matched += 1;
            summary.cancelKept += 1;
            return;
          }
          applyImportedRaw(cancelled, item.raw, now, req.dtUser.name);
          if (!cancelled.ops) cancelled.ops = emptyOps();
          const oldStatus = String(cancelled.ops.opsStatus || '');
          cancelled.ops.opsStatus = '';
          const note = 'Status: الغاء → removed';
          cancelled.ops.rawChangeLabel = cancelled.ops.rawChangeLabel ? `${cancelled.ops.rawChangeLabel} · ${note}` : note;
          cancelled.ops.updatedAt = now;
          cancelled.ops.updatedBy = req.dtUser.name;
          store.upsertVehicle(cancelled.storeKey || cancelled.vin, cancelled);
          store.pushAudit({
            vin: cancelled.vin,
            user: req.dtUser.name,
            action: 'cancel_status_removed',
            oldValue: oldStatus,
            newValue: 'Status removed · Sales Raw details changed',
          });
          summary.matched += 1;
          summary.updated += 1;
          summary.cancelStatusRemoved += 1;
          return;
        }
        rememberSalesRaw(item.vin, item.raw, now, req.dtUser.name, { columns: item.columns });
        const v = store.getVehicle(item.vin);
        const hasProforma = !!String((item.raw && item.raw.proformaDate) || '').trim();
        const hasInvoice = !!String((item.raw && item.raw.invoiceDate) || '').trim();
        const canAssign = hasProforma && !hasInvoice;
        const isToday = item.raw.proformaDate === summary.today;
        if (!v) {
          summary.notOnSheet += 1;
          if (!hasProforma) summary.skippedNoProforma += 1;
          else if (hasInvoice) summary.skippedInvoiced += 1;
          else {
            summary.assignable += 1;
            if (isToday) summary.todayNew += 1;
            const prev = pending[item.vin] || {};
            const raw = { ...emptyRaw(), ...(prev.raw || {}) };
            Object.entries(item.raw).forEach(([k, val]) => {
              if (val !== '' && val != null) raw[k] = val;
            });
            raw.vin = item.vin;
            pending[item.vin] = {
              ...prev,
              vin: item.vin,
              raw,
              columns: mergeSheetColumns(prev.columns, item.columns),
              uploadedBy: req.dtUser.name,
              uploadedAt: now,
              firstUploadedAt: prev.firstUploadedAt || prev.uploadedAt || now,
              filename,
              inventoryOwnerId: prev.inventoryOwnerId || '',
              inventoryOwnerName: prev.inventoryOwnerName || '',
              inventoryClaimedAt: prev.inventoryClaimedAt || '',
            };
          }
          return;
        }
        if (canAssign) summary.skippedOnSystem += 1;
        if (isToday) summary.todayOnSystem += 1;
        summary.matched += 1;
        if (applyImportedRaw(v, item.raw, now, req.dtUser.name)) {
          store.upsertVehicle(v.storeKey || v.vin, v);
          summary.updated += 1;
        }
      });

      summary.clearedCancels = [];
      summary.clearedCancel = 0;
      summary.replacements = [];
      summary.removedCancel = 0;

      recordImport('lastSalesRaw', summary);
      if (companyPerformance.isHanoufUser(req.dtUser)) {
        companyPerformance.recordHanoufSalesRaw(store, parsed.items, {
          at: now,
          filename,
        });
        summary.hanoufSalesIndexed = true;
      } else {
        summary.hanoufSalesIndexed = false;
      }
      const uploadedVins = new Set(parsed.items.map((item) => normVin(item.vin)));
      let removedMissing = 0;
      store.allVehicles().slice().forEach((v) => {
        const key = normVin(v && v.vin);
        if (!key || uploadedVins.has(key)) return;
        store.deleteVehicle(v.storeKey || key);
        removedMissing += 1;
        store.pushAudit({
          vin: key,
          user: req.dtUser.name,
          action: 'sales_raw_missing_removed',
          oldValue: 'on sheet',
          newValue: 'Not in this Sales Raw',
        });
      });
      Object.keys(pending).forEach((key) => {
        const waitingVin = normVin((pending[key] && pending[key].vin) || key);
        if (waitingVin && !uploadedVins.has(waitingVin)) delete pending[key];
      });
      summary.removedMissing = removedMissing;
      if (!store.data.meta || typeof store.data.meta !== 'object') store.data.meta = {};
      store.data.meta.salesRawRules = {
        deleteMissing: true,
        updateChanged: true,
        keepSameCancel: true,
        autoAssign: true,
        savedAt: now,
      };
      summary.autoAssigned = autoAssignWaiting(req.dtUser.name, { onlyVins: uploadedVins, source: '(sales raw)' })
        + autoAssignUnassigned(req.dtUser.name, { onlyVins: uploadedVins, source: '(sales raw)' });
      store.pushAudit({
        vin: '',
        user: req.dtUser.name,
        action: 'upload_sales_raw',
        oldValue: filename,
        newValue: `${summary.matched} matched · ${summary.updated} updated · ${summary.removedMissing || 0} removed · not in file · ${summary.cancelKept || 0} الغاء kept · ${summary.cancelStatusRemoved || 0} الغاء status removed · ${summary.autoAssigned || 0} auto-assigned · ${summary.assignable} to Assignment`,
      });
      store.markSalesIndexDirty();
      store.save();
      summary.pendingTotal = Object.keys(pending).length;
      return res.json({ ok: true, summary });
    }
  );

  router.get('/appointments', auth, (req, res) => {
    if (!canManageAppointments(req.dtUser, guestExpIds())) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const now = Date.now();
    const rows = store.allVehicles()
      .filter((v) => isGuestYes(v))
      .map((v) => publicVehicle(v, req.dtUser))
      .sort((a, b) => {
        const rawA = String((a.ops && a.ops.guestCollectAt) || '').trim();
        const rawB = String((b.ops && b.ops.guestCollectAt) || '').trim();
        if (!rawA && rawB) return -1;
        if (rawA && !rawB) return 1;
        return (Date.parse(rawA) || 0) - (Date.parse(rawB) || 0);
      });
    const open = rows.filter((r) => !String((r.ops && r.ops.guestCollectAt) || '').trim()).length;
    const due = rows.filter((r) => {
      const at = Date.parse((r.ops && r.ops.guestCollectAt) || '');
      return at && at <= now && String((r.ops && r.ops.guestCollected) || '') !== 'Yes';
    }).length;
    return res.json({ rows, open, due, total: rows.length });
  });

  router.post('/vehicles/:vin/appointment', auth, (req, res) => {
    if (!canManageAppointments(req.dtUser, guestExpIds())) {
      return res.status(403).json({ error: 'This user cannot set a Guest Exp time' });
    }
    const v = store.getVehicle(req.params.vin);
    if (!v) return res.status(404).json({ error: 'VIN not found' });
    if (!v.ops) v.ops = emptyOps();
    if (!isGuestYes(v)) {
      return res.status(400).json({ error: 'Guest Exp must be Yes before setting an appointment' });
    }
    try {
      const at = parseAppointmentDateTime(req.body && req.body.date, req.body && req.body.time);
      const old = v.ops.guestCollectAt || '';
      v.ops.guestCollectAt = at;
      v.ops.guestCollected = '';
      v.ops.guestCollectNote = String((req.body && req.body.note) || '').trim();
      v.ops.updatedBy = req.dtUser.name;
      v.ops.updatedAt = new Date().toISOString();
      store.upsertVehicle(v.vin, v);
      store.pushAudit({
        vin: v.vin,
        user: req.dtUser.name,
        action: old ? 'appointment_reschedule' : 'appointment_set',
        oldValue: old || '(empty)',
        newValue: at,
      });
      store.save();
      return res.json({ ok: true, vehicle: publicVehicle(v, req.dtUser) });
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Could not save appointment' });
    }
  });

  router.get('/vehicles/:vin', auth, (req, res) => {
    const v = store.getVehicle(req.params.vin);
    if (!v) return res.status(404).json({ error: 'VIN not found' });
    if (req.dtUser.role === 'coordinator' && isCoordinatorPrinted(v)) {
      return res.status(404).json({ error: 'VIN already printed' });
    }
    return res.json({ vehicle: publicVehicle(v, req.dtUser) });
  });

  /** Admin overview — all details */
  router.get('/admin/overview', auth, requireRole('admin'), (req, res) => {
    const list = store.allVehicles();
    res.json({
      at: new Date().toISOString(),
      total: list.length,
      audit: (store.data.audit || []).slice(0, 100),
      meta: store.data.meta,
      vehicles: list.map((v) => publicVehicle(v, req.dtUser)),
    });
  });

  router.get('/backup', auth, requireRole('admin'), (_req, res) => {
    return res.json(store.backupStatus());
  });

  router.get('/backup/recovery', auth, requireRole('admin'), (_req, res) => {
    return res.json({ hours: store.listRecovery() });
  });

  router.post('/backup/recovery', auth, requireRole('admin'), (_req, res) => {
    try {
      const saved = store.writeHourlyRecovery('manual');
      if (!saved) return res.status(400).json({ error: 'The demo sheet is not saved as an hourly copy' });
      return res.json({ ok: true, ...saved, hours: store.listRecovery() });
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Could not save the hourly copy' });
    }
  });

  router.post('/backup/recovery/restore', auth, requireRole('admin'), (req, res) => {
    try {
      const id = String((req.body && req.body.id) || '').trim();
      const counts = store.restoreRecovery(id, req.dtUser.name);
      return res.json({ ok: true, ...counts });
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Could not restore that hour' });
    }
  });

  router.post('/backup', auth, requireRole('admin'), (req, res) => {
    const status = store.writeBackup('manual');
    store.pushAudit({
      user: req.dtUser.name,
      action: 'save_backup',
      oldValue: '',
      newValue: status.lastAt || 'now',
    });
    store.save();
    return res.json({ ok: true, ...status });
  });

  router.get('/backup/download', auth, requireRole('admin'), (req, res) => {
    const snap = store.readLastBackup();
    if (!snap) return res.status(400).json({ error: 'No saved snapshot yet' });
    let wb;
    try {
      wb = fullExcel.buildFullWorkbook(snap);
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Could not build the snapshot' });
    }
    const stamp = String(snap.savedAt || exportExcel.stamp()).slice(0, 16).replace(/[:T]/g, '-');
    return sendXlsx(res, wb, `DT-Snapshot-${stamp}.xlsx`);
  });

  router.post('/backup/install', auth, requireRole('admin'), (req, res) => {
    try {
      const counts = store.replaceData(req.body || {});
      store.pushAudit({
        user: req.dtUser.name,
        action: 'install_backup',
        oldValue: '',
        newValue: `vehicles ${counts.vehicles} · prints ${counts.prints}`,
      });
      store.save();
      return res.json({ ok: true, ...counts });
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Could not install the saved data' });
    }
  });

  router.post('/backup/restore', auth, requireRole('admin'), (req, res) => {
    try {
      const status = store.restoreLastBackup(req.dtUser.name);
      return res.json({ ok: true, ...status });
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Could not restore' });
    }
  });

  router.get('/admin/dashboard', auth, requireRole('admin'), (req, res) => {
    const clientRev = String((req.query && req.query.rev) || '');
    if (clientRev && clientRev === dataRev()) {
      return res.json({
        unchanged: true,
        rev: clientRev,
        at: (store.data.meta && store.data.meta.updatedAt) || new Date().toISOString(),
      });
    }
    const attendance = attendanceRows();
    const vehicles = store.allVehicles();
    const printed = vehicles.filter((v) => (
      isCoordinatorPrinted(v) && v.ops && String(v.ops.coordinatorPrintKind || '') !== 'warehouse'
    ));
    const warehouse = vehicles.filter((v) => (
      isCoordinatorPrinted(v) && v.ops && String(v.ops.coordinatorPrintKind || '') === 'warehouse'
    ));

    const names = new Set(allCarriers());
    attendance.forEach((e) => { if (e.company) names.add(e.company); });
    printed.forEach((v) => {
      const company = String((v.ops && v.ops.coordinatorPrintCompany) || '').trim();
      if (company) names.add(company);
    });

    const companies = [...names].map((company) => {
      const people = attendance.filter((e) => e.company === company).map((e) => ({
        id: e.id,
        name: e.name,
        phone: e.phone,
        arrivedAt: e.at || '',
        leftAt: e.leftAt || e.usedAt || '',
        status: (e.leftAt || e.usedAt) ? 'left' : 'present',
        vins: Array.isArray(e.usedVins) ? e.usedVins : [],
        city: e.usedCity || '',
        usedBy: e.usedBy || '',
      }));
      const vins = printed
        .filter((v) => String((v.ops && v.ops.coordinatorPrintCompany) || '') === company)
        .map((v) => ({
          vin: v.vin,
          product: (v.raw && v.raw.product) || '',
          customer: (v.raw && v.raw.userName) || '',
          city: (v.ops && (v.ops.coordinatorPrintCity || v.ops.transferCity)) || '',
          printedAt: (v.ops && v.ops.coordinatorPrintedAt) || '',
          printedBy: (v.ops && v.ops.coordinatorPrintedBy) || '',
          invoice: (v.ops && v.ops.coordinatorPrintInvoice) || '',
          status: (v.ops && v.ops.opsStatus) || '',
          proformaDate: (v.raw && v.raw.proformaDate) || '',
          invoiceDate: (v.raw && v.raw.invoiceDate) || '',
        }));
      return {
        company,
        present: people.filter((p) => p.status === 'present').length,
        arrived: people.length,
        left: people.filter((p) => p.status === 'left').length,
        notes: vins.length,
        lastAt: people.reduce((max, p) => Math.max(max, Date.parse(p.arrivedAt) || 0), 0),
        people,
        vins,
      };
    }).sort((a, b) => (b.present - a.present) || (b.notes - a.notes) || a.company.localeCompare(b.company, 'ar'));

    const coordinators = USERS
      .filter((u) => u.role === 'coordinator')
      .map((u) => {
        const notes = vehicles.filter((v) => isCoordinatorPrinted(v) && v.ops
          && (v.ops.coordinatorPrintedBy === u.name || v.ops.coordinatorPrintedBy === u.id)).length;
        return { id: u.id, name: u.name, role: u.role, notes };
      })
      .filter((u) => u.role === 'coordinator' || u.notes > 0);

    // Each printed delivery note is frozen. Later Live Sheet / Sales Raw updates do not rewrite it.
    const noteRows = [];
    const loggedVins = new Set();
    (store.data.prints || []).forEach((p) => {
      if (!p || p.kind === 'warehouse') return;
      const company = String(p.company || (p.snapshot && p.snapshot.company_rep) || '').trim() || '(blank)';
      const city = String(p.city || (p.snapshot && p.snapshot.branch_to) || '').trim() || '—';
      const cars = (p.snapshot && Array.isArray(p.snapshot.cars)) ? p.snapshot.cars : [];
      (Array.isArray(p.vins) ? p.vins : []).forEach((row) => {
        const vin = String((row && row.vin) || '').trim();
        if (!vin) return;
        loggedVins.add(normVin(vin));
        const snap = cars.find((c) => normVin(c && c.chassis) === normVin(vin));
        const vehicle = store.getVehicle(vin);
        noteRows.push({
          company,
          city,
          vin,
          product: (snap && String(snap.model || '').trim()) || (row && row.product) || '',
          customer: (row && row.customer) || (p.snapshot && p.snapshot.customer_name) || '',
          remarks: (snap && String(snap.remarks || '').trim()) || (row && row.remarks) || '',
          printedAt: p.at || '',
          printedBy: p.printedBy || '',
          invoice: p.invoiceNumber || '',
          status: (vehicle && vehicle.ops && vehicle.ops.opsStatus) || '',
          proformaDate: (vehicle && vehicle.raw && vehicle.raw.proformaDate) || '',
          invoiceDate: (vehicle && vehicle.raw && vehicle.raw.invoiceDate) || '',
        });
      });
    });
    printed.forEach((v) => {
      if (loggedVins.has(normVin(v.vin))) return;
      noteRows.push({
        company: String((v.ops && v.ops.coordinatorPrintCompany) || '').trim() || '(blank)',
        city: String((v.ops && (v.ops.coordinatorPrintCity || v.ops.transferCity)) || '').trim() || '—',
        vin: v.vin,
        product: (v.raw && v.raw.product) || '',
        customer: (v.raw && v.raw.userName) || '',
        remarks: (v.ops && v.ops.notes) || '',
        printedAt: (v.ops && v.ops.coordinatorPrintedAt) || '',
        printedBy: (v.ops && v.ops.coordinatorPrintedBy) || '',
        invoice: (v.ops && v.ops.coordinatorPrintInvoice) || '',
        status: (v.ops && v.ops.opsStatus) || '',
        proformaDate: (v.raw && v.raw.proformaDate) || '',
        invoiceDate: (v.raw && v.raw.invoiceDate) || '',
      });
    });

    const cityGroups = new Map();
    noteRows.forEach((row) => {
      if (!cityGroups.has(row.company)) cityGroups.set(row.company, new Map());
      const byCity = cityGroups.get(row.company);
      if (!byCity.has(row.city)) byCity.set(row.city, { city: row.city, count: 0, vins: [] });
      const g = byCity.get(row.city);
      g.count += 1;
      g.vins.push(row);
    });
    const companyCities = [...cityGroups.entries()].map(([company, byCity]) => {
      const cities = [...byCity.values()].sort((a, b) => b.count - a.count);
      return {
        company,
        total: cities.reduce((n, c) => n + c.count, 0),
        cities,
      };
    }).filter((c) => c.total > 0)
      .sort((a, b) => (b.total - a.total) || a.company.localeCompare(b.company, 'ar'));

    // الناقل × مدينة schedule from the saved delivery notes, not the live VIN
    const pivotMap = new Map(); // company -> city -> vins[]
    const citySet = new Set();
    noteRows.forEach((row) => {
      const company = row.company || '(blank)';
      const city = row.city || '—';
      citySet.add(city);
      if (!pivotMap.has(company)) pivotMap.set(company, new Map());
      const cities = pivotMap.get(company);
      if (!cities.has(city)) cities.set(city, []);
      cities.get(city).push(row);
    });
    const pivotCities = [...citySet].sort((a, b) => a.localeCompare(b, 'ar'));
    const carrierPivot = {
      total: printed.length,
      cities: pivotCities,
      rows: [...pivotMap.entries()]
        .map(([company, cities]) => {
          const cells = {};
          let total = 0;
          pivotCities.forEach((city) => {
            const vins = cities.get(city) || [];
            if (vins.length) {
              cells[city] = { count: vins.length, vins };
              total += vins.length;
            }
          });
          return { company, total, cells };
        })
        .sort((a, b) => (b.total - a.total) || a.company.localeCompare(b.company, 'ar')),
    };
    const cityTotals = {};
    pivotCities.forEach((city) => {
      cityTotals[city] = carrierPivot.rows.reduce((s, r) => s + ((r.cells[city] && r.cells[city].count) || 0), 0);
    });
    carrierPivot.cityTotals = cityTotals;

    // Everything captured per الناقل: waiting on the Live Sheet, printed memos, coordinator changes, display / internal memos.
    const NO_COMPANY = '(بدون شركة)';
    const statMap = new Map();
    const stat = (company) => {
      const key = String(company || '').trim() || NO_COMPANY;
      if (!statMap.has(key)) {
        statMap.set(key, {
          company: key, total: 0, waiting: 0, printed: 0, changedIn: 0, changedOut: 0, display: 0, internal: 0, vins: [],
        });
      }
      return statMap.get(key);
    };
    allCarriers().forEach((c) => stat(c));
    const vinRow = (v, status) => {
      const ops = v.ops || {};
      const raw = v.raw || {};
      return {
        vin: v.vin,
        status,
        product: raw.product || '',
        customer: raw.userName || '',
        city: String(ops.coordinatorPrintCity || ops.transferCity || '').trim(),
        carrier: String(ops.carrier || '').trim(),
        changedFrom: String(ops.carrierChangedFrom || '').trim(),
        changedBy: ops.carrierChangedBy || '',
        changedAt: ops.carrierChangedAt || '',
        printedAt: ops.coordinatorPrintedAt || '',
        printedBy: ops.coordinatorPrintedBy || '',
        invoice: ops.coordinatorPrintInvoice || '',
        label: ops.coordinatorPrintLabel || '',
        proformaDate: raw.proformaDate || raw.date || '',
        invoiceDate: raw.invoiceDate || '',
        assignedAt: ops.assignedAt || '',
        sheetMonth: ops.sheetMonth || '',
      };
    };
    vehicles.forEach((v) => {
      const ops = v.ops || {};
      const kind = String(ops.coordinatorPrintKind || '');
      const isPrinted = isCoordinatorPrinted(v);
      if (isPrinted && (kind === 'warehouse' || kind === 'display')) return;
      const carrier = String(ops.carrier || '').trim();
      const from = String(ops.carrierChangedFrom || '').trim();
      if (isPrinted) {
        const s = stat(ops.coordinatorPrintCompany || carrier);
        s.printed += 1;
        if (from) s.changedIn += 1;
        s.vins.push(vinRow(v, 'printed'));
      } else if (carrier) {
        const s = stat(carrier);
        s.waiting += 1;
        if (from) s.changedIn += 1;
        s.vins.push(vinRow(v, 'waiting'));
      }
      if (from) {
        const out = stat(from);
        out.changedOut += 1;
        out.vins.push(vinRow(v, 'changed_out'));
      }
    });
    (store.data.prints || []).forEach((p) => {
      if (!p || p.kind !== 'display') return;
      const s = stat(p.company);
      const internal = p.label === 'داخلي';
      (p.vins || []).forEach((x) => {
        if (internal) s.internal += 1;
        else s.display += 1;
        s.vins.push({
          vin: x.vin,
          status: internal ? 'internal' : 'display',
          product: x.product || '',
          customer: x.customer || '',
          city: p.city || '',
          carrier: p.company || '',
          changedFrom: '',
          printedAt: p.at || '',
          printedBy: p.printedBy || '',
          invoice: p.invoiceNumber || '',
          label: p.label || '',
        });
      });
    });
    const carrierStats = [...statMap.values()]
      .map((s) => ({ ...s, total: s.waiting + s.printed + s.display + s.internal }))
      .filter((s) => s.total > 0 || s.changedOut > 0)
      .sort((a, b) => (b.total - a.total) || a.company.localeCompare(b.company, 'ar'));

    return res.json({
      at: new Date().toISOString(),
      rev: dataRev(),
      present: companies.reduce((n, c) => n + c.present, 0),
      free: companies.reduce((n, c) => n + c.present, 0),
      left: companies.reduce((n, c) => n + c.left, 0),
      notes: printed.length + warehouse.length,
      memos: printed.length,
      warehouse: warehouse.length,
      companies: companies.map((c) => ({ ...c, free: c.present })),
      coordinators,
      companyCities,
      carrierPivot,
      carrierStats,
      prints: store.data.prints || [],
      carriers: allCarriers(),
      cities: allCities(),
    });
  });

  router.post('/admin/lists', auth, requireRoleOrCityCarrier('admin'), (req, res) => {
    const type = String((req.body && req.body.type) || '').trim();
    const name = String((req.body && req.body.name) || '').trim();
    if (!name) return res.status(400).json({ error: 'Enter a name' });
    if (type !== 'company' && type !== 'city') {
      return res.status(400).json({ error: 'type must be company or city' });
    }
    if (!store.data.meta || typeof store.data.meta !== 'object') store.data.meta = {};
    if (type === 'company') {
      if (allCarriers().includes(name)) {
        return res.status(409).json({ error: 'Company already in the list' });
      }
      if (!Array.isArray(store.data.meta.customCarriers)) store.data.meta.customCarriers = [];
      store.data.meta.customCarriers.push(name);
      store.pushAudit({
        vin: '',
        user: req.dtUser.name,
        action: 'add_company',
        oldValue: '',
        newValue: name,
      });
    } else {
      if (allCities().includes(name)) {
        return res.status(409).json({ error: 'City already in the list' });
      }
      if (!Array.isArray(store.data.meta.customCities)) store.data.meta.customCities = [];
      store.data.meta.customCities.push(name);
      store.pushAudit({
        vin: '',
        user: req.dtUser.name,
        action: 'add_city',
        oldValue: '',
        newValue: name,
      });
    }
    store.save();
    return res.json({ ok: true, carriers: allCarriers(), cities: allCities() });
  });

  function publicPrint(p, { snapshot = false } = {}) {
    if (!p) return null;
    const out = {
      id: p.id,
      at: p.at,
      kind: p.kind,
      label: p.label || '',
      company: p.company || '',
      city: p.city || '',
      vins: p.vins || [],
      printedBy: p.printedBy || '',
      invoiceNumber: p.invoiceNumber || '',
      attendanceId: p.attendanceId || '',
      note: p.note || '',
      editedFrom: p.editedFrom || '',
      replaces: p.replaces || '',
      revision: Number(p.revision) || (p.editedFrom ? 2 : 1),
      editedBy: p.editedBy || '',
      editedAt: p.editedAt || '',
      supersededBy: p.supersededBy || '',
      supersededAt: p.supersededAt || '',
      urgent: !!p.urgent,
      changes: Array.isArray(p.changes) ? p.changes : [],
    };
    if (snapshot) out.snapshot = p.snapshot || null;
    return out;
  }

  router.get('/prints', auth, (req, res) => {
    if (!canCoordinate(req.dtUser) && req.dtUser.role !== 'admin' && req.dtUser.role !== 'tracker' && !canEditCityCarrier(req.dtUser)) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    let list = store.data.prints || [];
    const month = String((req.query && req.query.month) || '').slice(0, 7);
    if (/^\d{4}-\d{2}$/.test(month)) {
      list = list.filter((p) => exportExcel.saudiMonth(p.at) === month || exportExcel.saudiMonth(p.editedAt) === month);
    }
    const mine = String((req.query && req.query.mine) || '') === '1';
    if (mine) {
      const name = String(req.dtUser.name || '');
      list = list.filter((p) => p.printedBy === name || p.editedBy === name);
    }
    return res.json({ prints: list.map((p) => publicPrint(p)) });
  });

  router.get('/prints/:id', auth, (req, res) => {
    const id = String((req.params && req.params.id) || '').trim();
    const print = (store.data.prints || []).find((p) => p && p.id === id);
    if (!print) return res.status(404).json({ error: 'المذكرة غير موجودة' });
    return res.json({ print: publicPrint(print, { snapshot: true }) });
  });

  router.put('/prints/:id', auth, requireRole('admin'), (req, res) => {
    if (!Array.isArray(store.data.prints)) store.data.prints = [];
    const id = String((req.params && req.params.id) || '').trim();
    const print = store.data.prints.find((p) => p && p.id === id);
    if (!print) return res.status(404).json({ error: 'Archive copy not found' });
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const keep = (incoming, prev) => {
      if (incoming == null) return prev;
      const s = String(incoming).trim();
      return s || prev;
    };
    const next = {
      company: keep(body.company, print.company),
      city: keep(body.city, print.city),
      invoiceNumber: keep(body.invoiceNumber, print.invoiceNumber),
      note: keep(body.note, print.note),
    };
    const oldValue = [print.company, print.city, print.invoiceNumber, print.note].join(' · ');
    print.company = next.company || print.company || '';
    print.city = next.city || print.city || '';
    print.invoiceNumber = next.invoiceNumber || print.invoiceNumber || '';
    print.note = next.note != null ? next.note : (print.note || '');
    print.updatedAt = new Date().toISOString();
    print.updatedBy = req.dtUser.name;
    store.pushAudit({
      vin: (print.vins && print.vins[0] && (print.vins[0].vin || print.vins[0])) || '',
      user: req.dtUser.name,
      action: 'edit_print_archive',
      oldValue,
      newValue: [print.company, print.city, print.invoiceNumber, print.note].join(' · '),
    });
    store.save();
    return res.json({ ok: true, print });
  });

  router.get('/export/archive', auth, requireRoleOrCityCarrier('admin'), (req, res) => {
    const q = req.query || {};
    const month = String(q.month || '').slice(0, 7);
    const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s);
    let from = String(q.from || '').slice(0, 10);
    let to = String(q.to || '').slice(0, 10);
    if (isDay(from) && isDay(to) && from > to) [from, to] = [to, from];
    const companies = String(q.companies || '').split('|').map((s) => s.trim()).filter(Boolean);
    let prints = store.data.prints || [];
    if (isDay(from) || isDay(to)) {
      prints = prints.filter((p) => {
        const day = exportExcel.saudiDay(p.at);
        if (isDay(from) && (!day || day < from)) return false;
        if (isDay(to) && (!day || day > to)) return false;
        return true;
      });
    } else if (/^\d{4}-\d{2}$/.test(month)) {
      prints = prints.filter((p) => String(p.at || '').slice(0, 7) === month);
    }
    if (companies.length) {
      prints = prints.filter((p) => companies.includes(String(p.company || '').trim() || '—'));
    }
    if (canEditCityCarrier(req.dtUser) && req.dtUser.role !== 'admin') {
      prints = prints.filter((p) => p.kind !== 'warehouse');
    }
    store.pushAudit({
      vin: '',
      user: req.dtUser.name,
      action: 'export_archive',
      oldValue: '',
      newValue: `${prints.length} copies · ${isDay(from) || isDay(to) ? `${from || '…'} → ${to || '…'}` : (month || 'all')}${companies.length ? ` · ${companies.join(', ')}` : ''}`,
    });
    const wb = exportExcel.buildArchiveWorkbook({
      prints,
      carriers: allCarriers(),
      cities: allCities(),
    });
    const tag = isDay(from) || isDay(to) ? `${from || 'start'}_${to || 'now'}` : (month || exportExcel.stamp());
    return sendXlsx(res, wb, `DT-Delivery-Notes-${tag}.xlsx`);
  });

  router.post('/vehicles', auth, requireRole('admin'), (req, res) => {
    const body = req.body || {};
    const vin = normVin(body.vin);
    if (!vin || vin.length < 8) {
      return res.status(400).json({ error: 'Valid VIN required' });
    }
    if (store.getVehicle(vin)) {
      return res.status(409).json({ error: 'VIN already exists' });
    }
    const empId = String(body.assignedEmployeeId || '').trim().toLowerCase();
    const emp = findAssignable(empId);
    const now = new Date().toISOString();
    const vehicle = {
      vin,
      raw: {
        ...emptyRaw(),
        vin,
        product: String(body.product || '').trim(),
        salesType: String(body.salesType || '').trim(),
        salesOrder: String(body.salesOrder || '').trim(),
        salesAdvisor: String(body.salesAdvisor || '').trim(),
        userName: String(body.userName || body.customer || '').trim(),
        phone: String(body.phone || '').trim(),
        gtLocation: String(body.gtLocation || '').trim(),
        vehicleLocation: String(body.vehicleLocation || '').trim(),
        invoiceOwner: String(body.invoiceOwner || '').trim(),
        proformaDate: String(body.proformaDate || '').trim() || now.slice(0, 10),
        date: now.slice(0, 10),
        pic: emp ? emp.name : '',
      },
      ops: {
        ...emptyOps(),
        opsStatus: String(body.opsStatus || '').trim(),
        carrier: '',
        transferCity: String(body.transferCity || '').trim(),
        notes: String(body.notes || '').trim(),
        assignedEmployeeId: emp ? emp.id : '',
        assignedEmployeeName: emp ? emp.name : '',
        assignedBy: req.dtUser.name,
        assignedAt: emp ? now : '',
        updatedAt: now,
        updatedBy: req.dtUser.name,
        statusHistory: [],
      },
    };
    copyPendingInventory(vehicle.ops, vin);
    if (vehicle.ops.opsStatus) {
      scheduleEngine.recordStatusEnter(vehicle.ops, vehicle.ops.opsStatus, now);
    }
    store.upsertVehicle(vin, vehicle);
    store.pushAudit({
      vin,
      user: req.dtUser.name,
      action: 'create_vin',
      oldValue: '',
      newValue: vin,
    });
    store.save();
    return res.json({ ok: true, vehicle: publicVehicle(vehicle, req.dtUser) });
  });

  router.patch('/vehicles/:vin', auth, (req, res) => {
    if (req.dtUser.role === 'coordinator') {
      return res.status(403).json({
        error: 'Coordinator can view Live Sheet VINs only — no employee entry edits',
      });
    }
    if (!isManager(req.dtUser.role) && req.dtUser.role !== 'employee') {
      return res.status(403).json({ error: 'Forbidden' });
    }
    const key = normVin(req.params.vin);
    const v = store.getVehicle(key);
    if (!v) return res.status(404).json({ error: 'VIN not found' });
    const body = req.body || {};
    const bodyKeys = Object.keys(body);
    const onlyCity = bodyKeys.length > 0 && bodyKeys.every((key) => key === 'transferCity');
    const cityCarrierOnly = !canEditVehicle(v, req.dtUser) && canEditCityCarrier(req.dtUser);
    if (!canEditVehicle(v, req.dtUser) && !cityCarrierOnly && !onlyCity) {
      return res.status(403).json({ error: 'You can only edit VINs assigned to you' });
    }
    if (cityCarrierOnly) {
      const extra = Object.keys(body).filter((key) => key !== 'transferCity' && key !== 'carrier');
      if (extra.length) {
        return res.status(403).json({ error: 'You can only edit the transfer city and the carrier company' });
      }
    }
    if (!v.ops) v.ops = emptyOps();
    if (!v.raw) v.raw = emptyRaw();
    const changes = [];
    let nextCarrier = null;
    if (Object.prototype.hasOwnProperty.call(body, 'carrier')) {
      if (!canAssignCarrier(req.dtUser)) {
        return res.status(403).json({ error: 'Only Saeed and Hanouf can assign الناقل' });
      }
      nextCarrier = String(body.carrier || '').trim();
      if (nextCarrier && !allCarriers().includes(nextCarrier)) {
        return res.status(400).json({ error: `Unknown الناقل: ${nextCarrier}` });
      }
    }

    const setOps = (field, next) => {
      const oldVal = v.ops[field] == null ? '' : String(v.ops[field]);
      let newVal = next == null ? '' : String(next);
      // A blank submit must not wipe a value that was already saved. Changing this
      // field to a new value does not touch any other field.
      if (!newVal.trim() && oldVal.trim()) newVal = oldVal;
      if (oldVal === newVal) return;
      v.ops[field] = newVal;
      changes.push({ field, oldVal, newVal });
    };

    if (Object.prototype.hasOwnProperty.call(body, 'opsStatus')) {
      let s = String(body.opsStatus || '').trim();
      const prevStatus = String(v.ops.opsStatus || '').trim();
      if (!s && prevStatus) s = prevStatus;
      if (s && !STATUSES.includes(s)) {
        return res.status(400).json({ error: `Invalid status: ${s}` });
      }
      const nowIso = new Date().toISOString();
      setOps('opsStatus', s);
      if (s && s !== prevStatus) {
        const filed = String(v.ops.sheetMonth || '');
        const proforma = String((v.raw && (v.raw.proformaDate || v.raw.date)) || '').slice(0, 7);
        const from = String(v.ops.sheetMonthFrom || '');
        const brought = (/^\d{4}-\d{2}$/.test(proforma) && proforma < filed)
          || (/^\d{4}-\d{2}$/.test(from) && from < filed)
          || /^\d{4}-\d{2}$/.test(String(v.ops.keptOnMonth || ''));
        if (brought && /^\d{4}-\d{2}$/.test(filed)) v.ops.keptOnMonth = filed;
        scheduleEngine.recordStatusTransition(v.ops, prevStatus, s, nowIso, req.dtUser.name);
      }
    }
    for (const f of [
      'guestSentDate', 'signatureReceivedDate', 'accountsSentDate',
      'accountsApprovalDate', 'registrationIssueDate', 'transferCity',
      'notes',
    ]) {
      if (Object.prototype.hasOwnProperty.call(body, f)) setOps(f, body[f]);
    }
    if (nextCarrier !== null) {
      const existingCarrier = String(v.ops.carrier || '').trim();
      // A blank submit must not wipe الناقل — Hanouf assigns once, then reassigns on purpose.
      if (!nextCarrier && existingCarrier) nextCarrier = existingCarrier;
      const before = changes.length;
      setOps('carrier', nextCarrier);
      if (changes.length > before && existingCarrier && existingCarrier !== nextCarrier) {
        v.ops.carrierChangedFrom = existingCarrier;
        v.ops.carrierChangedBy = req.dtUser.name;
        v.ops.carrierChangedAt = new Date().toISOString();
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, 'guestCenter')) {
      const s = String(body.guestCenter || '').trim();
      if (s && !YES_NO.includes(s)) {
        return res.status(400).json({ error: 'Guest Exp must be Yes/No' });
      }
      setOps('guestCenter', s);
      v.ops.guestCenterAuto = '';
    }
    for (const f of ['vin1502', 'trafficFile', 'trafficFeesOps', 'insuranceOps']) {
      if (Object.prototype.hasOwnProperty.call(body, f)) {
        const s = String(body[f] || '').trim();
        if (s && !YES_NO.includes(s)) {
          return res.status(400).json({ error: `${f} must be Yes/No` });
        }
        setOps(f, s);
      }
    }

    if (req.dtUser.role === 'admin') {
      if (Object.prototype.hasOwnProperty.call(body, 'assignedEmployeeId')) {
        const empId = String(body.assignedEmployeeId || '').trim().toLowerCase();
        const emp = empId ? findAssignable(empId) : null;
        const old = v.ops.assignedEmployeeName || '';
        v.ops.assignedEmployeeId = emp ? emp.id : '';
        v.ops.assignedEmployeeName = emp ? emp.name : '';
        v.ops.assignedBy = emp ? req.dtUser.name : '';
        v.ops.assignedAt = emp ? (v.ops.assignedAt || new Date().toISOString()) : '';
        if (emp) forceVinOntoMonth(v, currentMonthKey());
        if (old !== (v.ops.assignedEmployeeName || '')) {
          changes.push({
            field: 'assignedEmployee',
            oldVal: old || '(unassigned)',
            newVal: v.ops.assignedEmployeeName || '(unassigned)',
          });
        }
      }
      for (const f of [
        'product', 'salesType', 'salesOrder', 'salesAdvisor', 'userName',
        'phone', 'gtLocation', 'vehicleLocation', 'invoiceOwner', 'proformaDate',
      ]) {
        if (Object.prototype.hasOwnProperty.call(body, f)) {
          const oldVal = v.raw[f] == null ? '' : String(v.raw[f]);
          let newVal = String(body[f] == null ? '' : body[f]).trim();
          if (!newVal && oldVal.trim()) newVal = oldVal;
          if (oldVal !== newVal) {
            v.raw[f] = newVal;
            changes.push({ field: `raw.${f}`, oldVal, newVal });
          }
        }
      }
    }

    if (!changes.length) {
      return res.json({
        ok: true,
        saved: false,
        vehicle: publicVehicle(v, req.dtUser),
      });
    }

    v.ops.updatedBy = req.dtUser.name;
    v.ops.updatedAt = new Date().toISOString();
    store.upsertVehicle(key, v);
    noteLiveVehicle(v);
    changes.forEach((c) => {
      store.pushAudit({
        vin: key,
        user: req.dtUser.name,
        action: 'update',
        oldValue: `${c.field}: ${c.oldVal || '(empty)'}`,
        newValue: `${c.field}: ${c.newVal || '(empty)'}`,
      });
    });
    store.save();
    return res.json({
      ok: true,
      saved: true,
      vehicle: publicVehicle(v, req.dtUser),
      lastUpdated: v.ops.updatedAt,
    });
  });

  router.post('/reassign', auth, requireRole('admin', 'hanouf', 'employee'), (req, res) => {
    const body = req.body || {};
    const vins = Array.isArray(body.vins) ? body.vins.map(normVin).filter(Boolean) : [];
    const target = String(body.employee || '').trim().toLowerCase();
    if (!vins.length) return res.status(400).json({ error: 'Select at least one VIN' });
    if (target === 'auto') {
      if (!isManager(req.dtUser)) return res.status(403).json({ error: 'Only a manager can auto assign' });
      const picker = makeRulePicker();
      const now = new Date().toISOString();
      const results = vins.map((vin) => {
        const v = store.getVehicle(vin);
        if (!v) return { vin, ok: false, error: 'VIN not found' };
        if (!v.ops) v.ops = emptyOps();
        picker.release(v);
        const { pick, reason } = picker.pickFor(v.raw || {});
        if (!pick) {
          const old = v.ops.assignedEmployeeId;
          if (old && picker.total[old] != null && inMonth(v, picker.month)) {
            const t = picker.typeLabel(v.raw && v.raw.salesType);
            picker.byType[old][t] = (picker.byType[old][t] || 0) + 1;
            picker.total[old] += 1;
          }
          return { vin, ok: false, error: 'No auto-assign rule matches' };
        }
        if (v.ops.assignedEmployeeId === pick.id) return { vin, ok: true, employee: pick.name, reason, same: true };
        const old = v.ops.assignedEmployeeName || '';
        v.ops.assignedEmployeeId = pick.id;
        v.ops.assignedEmployeeName = pick.name;
        v.ops.assignedBy = req.dtUser.name;
        v.ops.assignedAt = now;
        v.ops.updatedBy = req.dtUser.name;
        v.ops.updatedAt = now;
        store.upsertVehicle(store.vehicleKey(vin) || vin, v);
        store.pushAudit({
          vin,
          user: req.dtUser.name,
          action: 'auto_assign_rules_apply',
          oldValue: old || '(unassigned)',
          newValue: `${pick.name} · ${reason}`,
        });
        return { vin, ok: true, employee: pick.name, reason };
      });
      store.save();
      return res.json({ ok: true, results });
    }
    const emp = findAssignable(target);
    if (!emp) return res.status(400).json({ error: 'Unknown employee' });
    if (onVacation(emp.id)) return res.status(400).json({ error: `${emp.name} is on vacation` });
    const now = new Date().toISOString();
    const results = vins.map((vin) => {
      const v = store.getVehicle(vin);
      if (!v) return { vin, ok: false, error: 'VIN not found' };
      if (!v.ops) v.ops = emptyOps();
      if (v.ops.assignedEmployeeId === emp.id) return { vin, ok: true, employee: emp.name };
      const old = v.ops.assignedEmployeeName || '';
      v.ops.assignedEmployeeId = emp.id;
      v.ops.assignedEmployeeName = emp.name;
      v.ops.assignedBy = req.dtUser.name;
      v.ops.assignedAt = now;
      v.ops.updatedBy = req.dtUser.name;
      v.ops.updatedAt = now;
      const key = store.vehicleKey(vin) || vin;
      store.upsertVehicle(key, v);
      store.pushAudit({
        vin,
        user: req.dtUser.name,
        action: 'reassign',
        oldValue: old || '(unassigned)',
        newValue: emp.name,
      });
      return { vin, ok: true };
    });
    store.save();
    return res.json({ ok: true, results });
  });

  function selectedVins(req) {
    const body = req.body || {};
    return Array.isArray(body.vins) ? [...new Set(body.vins.map(normVin).filter(Boolean))] : [];
  }

  /** Unassign selected VINs (they stay on the Live Sheet with no employee). */
  router.post('/unassign', auth, requireRole('admin', 'hanouf', 'employee'), (req, res) => {
    const vins = selectedVins(req);
    if (!vins.length) return res.status(400).json({ error: 'Select at least one VIN' });
    const now = new Date().toISOString();
    const results = vins.map((vin) => {
      const v = store.getVehicle(vin);
      if (!v) return { vin, ok: false, error: 'VIN not found' };
      const old = v.ops.assignedEmployeeName || '';
      if (!v.ops.assignedEmployeeId) return { vin, ok: false, error: 'Not assigned' };
      v.ops.assignedEmployeeId = '';
      v.ops.assignedEmployeeName = '';
      v.ops.assignedBy = req.dtUser.name;
      v.ops.assignedAt = now;
      v.ops.updatedBy = req.dtUser.name;
      v.ops.updatedAt = now;
      store.upsertVehicle(vin, v);
      store.pushAudit({
        vin, user: req.dtUser.name, action: 'unassign', oldValue: old, newValue: '(unassigned)',
      });
      return { vin, ok: true };
    });
    store.save();
    return res.json({ ok: true, results });
  });

  /** Remove selected VINs from the Live Sheet for everyone. */
  router.post('/remove', auth, requireRole('admin', 'hanouf', 'employee'), (req, res) => {
    const vins = selectedVins(req);
    if (!vins.length) return res.status(400).json({ error: 'Select at least one VIN' });
    const pending = store.data.meta && store.data.meta.pendingAssignments;
    const rawIndex = store.data.meta && store.data.meta.salesRawByVin;
    const results = vins.map((vin) => {
      const keys = Object.keys(store.data.vehicles).filter((key) => {
        const v = store.data.vehicles[key];
        return normVin(key) === vin || normVin(v && v.vin) === vin || normVin(v && v.storeKey) === vin;
      });
      if (!keys.length) return { vin, ok: false, error: 'VIN not found' };
      keys.forEach((key) => store.deleteVehicle(key));
      [vin, ...keys].forEach((key) => {
        if (pending && Object.prototype.hasOwnProperty.call(pending, key)) delete pending[key];
        if (rawIndex && Object.prototype.hasOwnProperty.call(rawIndex, key)) delete rawIndex[key];
      });
      store.pushAudit({
        vin,
        user: req.dtUser.name,
        action: 'remove_vin',
        oldValue: keys.join(', '),
        newValue: '',
      });
      return { vin, ok: true };
    });
      store.markSalesIndexDirty();
    store.save();
    return res.json({ ok: true, results });
  });

  router.delete('/vehicles/:vin', auth, requireRole('admin'), (_req, res) => {
    return res.status(403).json({ error: 'VINs are kept. Existing entries are not deleted.' });
  });

  // ——— Assignment: auto-suggest by sales type, Hanouf confirms ———
  function advisorKey(name) {
    return String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  /** Starting rules. Admin can change them; a saved Auto assign replaces these. */
  const DEFAULT_RUBA_ADVISORS = [
    'mansuor Ali Al Qahtani',
    'ahmed saleh ahmed binmahfood',
    'ahmed mahmoud yousef Al fitni',
    'lujen sami saeed bazhair',
    'Ali Muharraq A Alharbi',
    'muteb abdullah Nasser Al Shehri',
  ];

  function cleanAdvisors(rows) {
    const advisors = [];
    const seen = new Set();
    (Array.isArray(rows) ? rows : []).forEach((row) => {
      const advisor = String((row && row.advisor) || '').trim();
      const emp = findAssignable(row && row.employeeId);
      const key = advisorKey(advisor);
      if (!advisor || !emp || seen.has(key)) return;
      seen.add(key);
      advisors.push({ advisor, employeeId: emp.id });
    });
    return advisors;
  }

  function cleanExcludes(rows) {
    const excludes = [];
    const seen = new Set();
    (Array.isArray(rows) ? rows : []).forEach((row) => {
      const salesType = String((row && row.salesType) || '').trim();
      const emp = findAssignable(row && row.employeeId);
      const key = `${salesType.toLowerCase()}|${emp ? emp.id : ''}`;
      if (!salesType || !emp || seen.has(key)) return;
      seen.add(key);
      excludes.push({ salesType, employeeId: emp.id });
    });
    return excludes;
  }

  function defaultAdvisors() {
    return cleanAdvisors(DEFAULT_RUBA_ADVISORS.map((advisor) => ({ advisor, employeeId: 'ruba' })));
  }

  function defaultExcludes() {
    return cleanExcludes([{ salesType: 'bank', employeeId: 'hanouf' }]);
  }

  function salesTypeHits(vinType, ruleType) {
    const a = String(vinType || '').trim().toLowerCase();
    const b = String(ruleType || '').trim().toLowerCase();
    if (!b || a === '(blank)') return false;
    return a === b || a.includes(b);
  }

  function excludedIds(rules, salesType) {
    const ids = new Set();
    (rules.excludes || []).forEach((row) => {
      if (salesTypeHits(salesType, row.salesType)) ids.add(row.employeeId);
    });
    return ids;
  }

  function readAutoAssign() {
    const saved = store.data.meta && store.data.meta.autoAssign;
    const allIds = USERS.filter(isAssignable).map((u) => u.id);
    const legacy = !saved || typeof saved !== 'object' || saved.fallbackEmployeeId === undefined;
    if (!saved || typeof saved !== 'object') {
      return {
        configured: false,
        employees: allIds,
        salesTypes: [],
        advisors: defaultAdvisors(),
        excludes: defaultExcludes(),
        fallbackEmployeeId: 'hanouf',
        advisorOnlyIds: ['ruba'],
      };
    }
    const employees = [...new Set((Array.isArray(saved.employees) ? saved.employees : [])
      .map((id) => findAssignable(id))
      .filter(Boolean)
      .map((u) => u.id))];
    const salesTypes = [...new Set((Array.isArray(saved.salesTypes) ? saved.salesTypes : [])
      .map((s) => String(s || '').trim())
      .filter(Boolean))];
    let advisors = cleanAdvisors(saved.advisors);
    if (legacy) {
      const have = new Set(advisors.map((r) => advisorKey(r.advisor)));
      defaultAdvisors().forEach((r) => {
        if (!have.has(advisorKey(r.advisor))) advisors.push(r);
      });
    }
    const excludes = legacy && !Array.isArray(saved.excludes) ? defaultExcludes() : cleanExcludes(saved.excludes);
    const fallbackEmp = legacy
      ? findAssignable('hanouf')
      : findAssignable(saved.fallbackEmployeeId);
    const advisorOnlyIds = saved.advisorOnlyIds === undefined
      ? ['ruba']
      : [...new Set((Array.isArray(saved.advisorOnlyIds) ? saved.advisorOnlyIds : [])
        .map((id) => findAssignable(id))
        .filter(Boolean)
        .map((u) => u.id))];
    return {
      configured: true,
      employees,
      salesTypes,
      advisors,
      excludes,
      fallbackEmployeeId: fallbackEmp ? fallbackEmp.id : '',
      advisorOnlyIds,
    };
  }

  function knownAssignLists() {
    const types = new Set();
    const advisors = new Set();
    const take = (raw) => {
      const t = String((raw && raw.salesType) || '').trim();
      const a = String((raw && raw.salesAdvisor) || '').trim();
      if (t) types.add(t);
      if (a) advisors.add(a);
    };
    store.allVehicles().forEach((v) => take(v.raw));
    Object.values(pendingMap()).forEach((p) => take(p && p.raw));
    return {
      salesTypes: [...types].sort((a, b) => a.localeCompare(b)),
      advisors: [...advisors].sort((a, b) => a.localeCompare(b)),
    };
  }

  function canViewAssignment(u) {
    return isManager(u && u.role) || canUploadSalesRaw(u);
  }

  /**
   * The admin auto-assign rules as one picker. Order: sales advisor rule, then Hanouf for an
   * unlisted advisor, then the even split by sales type, then the leftover employee.
   * Counts start from this month's Live Sheet and grow with every pick so the split stays even.
   */
  function makeRulePicker() {
    const employees = USERS.filter(isAssignable);
    const rules = readAutoAssign();
    const poolIds = new Set(rules.configured ? rules.employees : employees.map((u) => u.id));
    const typeAllowed = (t) => {
      if (!rules.configured) return true;
      return rules.salesTypes.some((s) => s.toLowerCase() === String(t || '').trim().toLowerCase());
    };
    const advisorMap = new Map(rules.advisors.map((r) => [advisorKey(r.advisor), r.employeeId]));
    const advisorOnly = new Set(rules.advisorOnlyIds || []);
    const available = employees.filter((u) => !onVacation(u.id) && poolIds.has(u.id) && !advisorOnly.has(u.id));
    const month = currentMonthKey();
    const typeLabel = (t) => String(t || '').trim() || '(blank)';
    const byType = {};
    const total = {};
    employees.forEach((u) => { byType[u.id] = {}; total[u.id] = 0; });
    store.allVehicles().forEach((v) => {
      const id = v.ops && v.ops.assignedEmployeeId;
      if (!(id in total) || !inMonth(v, month)) return;
      const t = typeLabel(v.raw && v.raw.salesType);
      byType[id][t] = (byType[id][t] || 0) + 1;
      total[id] += 1;
    });
    const before = JSON.parse(JSON.stringify(byType));
    const hanouf = employees.find((u) => u.id === 'hanouf');

    function pickFor(raw, { count = true } = {}) {
      const t = typeLabel(raw && raw.salesType);
      const advisor = String((raw && raw.salesAdvisor) || '').trim();
      const mappedId = advisorMap.get(advisorKey(advisor));
      const blocked = excludedIds(rules, t);
      let pick = null;
      let reason = '';
      const evenSplit = () => available.filter((u) => !blocked.has(u.id)).reduce((best, u) => {
        if (!best) return u;
        const a = byType[u.id][t] || 0;
        const b = byType[best.id][t] || 0;
        return a < b || (a === b && total[u.id] < total[best.id]) ? u : best;
      }, null);
      if (mappedId) {
        const mapped = employees.find((u) => u.id === mappedId);
        if (mapped && !onVacation(mapped.id) && !blocked.has(mapped.id)) {
          pick = mapped;
          reason = 'advisor';
        }
      }
      if (!pick && advisor) {
        if (hanouf && !onVacation(hanouf.id) && !blocked.has(hanouf.id)) {
          pick = hanouf;
          reason = 'fallback';
        } else if (typeAllowed(t)) {
          pick = evenSplit();
          if (pick) reason = 'sales-type';
        }
      } else if (!pick && typeAllowed(t)) {
        pick = evenSplit();
        if (pick) reason = 'sales-type';
      }
      if (!pick && rules.fallbackEmployeeId && !blocked.has(rules.fallbackEmployeeId)) {
        const fallback = employees.find((u) => u.id === rules.fallbackEmployeeId);
        if (fallback && !onVacation(fallback.id)) {
          pick = fallback;
          reason = 'fallback';
        }
      }
      if (pick && count) {
        byType[pick.id][t] = (byType[pick.id][t] || 0) + 1;
        total[pick.id] += 1;
      }
      return { pick, reason, type: t, advisor };
    }

    /** Take a Live Sheet VIN out of its owner's count before it is picked again. */
    function release(v) {
      const id = v && v.ops && v.ops.assignedEmployeeId;
      if (!(id in total) || !inMonth(v, month)) return;
      const t = typeLabel(v.raw && v.raw.salesType);
      if (byType[id][t]) byType[id][t] -= 1;
      if (total[id]) total[id] -= 1;
    }

    return { employees, rules, byType, total, before, typeLabel, month, pickFor, release };
  }

  /**
   * Put every waiting VIN that the rules can place straight onto the Live Sheet.
   * VINs with no rule match, and الغاء VINs whose customer changed, stay waiting for Hanouf.
   */
  function autoAssignWaiting(userName, { onlyVins = null, action = 'auto_assign_schedule', source = '(waiting)' } = {}) {
    const now = new Date().toISOString();
    let assigned = 0;
    buildAssignmentView().rows.forEach((row) => {
      if (!row || row.cancelChanged || !row.suggestedEmployeeId) return;
      if (onlyVins && !onlyVins.has(normVin(row.vin))) return;
      const waiting = pendingMap();
      const key = waiting[row.vin] ? row.vin : (waiting[normVin(row.vin)] ? normVin(row.vin) : '');
      const p = key ? waiting[key] : null;
      if (!p || p.cancelChanged || store.getVehicle(row.vin)) return;
      const emp = findAssignable(row.suggestedEmployeeId);
      if (!emp || onVacation(emp.id)) return;
      store.upsertVehicle(row.vin, {
        vin: row.vin,
        storeKey: row.vin,
        raw: { ...emptyRaw(), ...rawFromSales(row.vin), ...p.raw, vin: row.vin },
        ops: {
          ...emptyOps(),
          assignedEmployeeId: emp.id,
          assignedEmployeeName: emp.name,
          assignedBy: userName,
          assignedAt: now,
          updatedAt: now,
          updatedBy: userName,
          inventoryOwnerId: p.inventoryOwnerId || '',
          inventoryOwnerName: p.inventoryOwnerName || '',
          inventoryClaimedAt: p.inventoryClaimedAt || '',
          sheetMonth: currentMonthKey(),
          keptOnMonth: currentMonthKey(),
        },
        createdAt: now,
        createdBy: userName,
        rawUpdatedAt: now,
      });
      delete waiting[key];
      assigned += 1;
      store.pushAudit({
        vin: row.vin,
        user: userName,
        action,
        oldValue: source,
        newValue: `${emp.name} · ${row.suggestReason || 'rule'}`,
      });
    });
    return assigned;
  }

  /**
   * Give a Live Sheet VIN that has no employee to the saved rule.
   * An employee who already has the VIN is left as they are. No other field is changed.
   */
  function autoAssignUnassigned(userName, { onlyVins = null, source = '(live sheet)' } = {}) {
    const picker = makeRulePicker();
    const now = new Date().toISOString();
    let assigned = 0;
    store.allVehicles().forEach((v) => {
      if (!v || !v.vin) return;
      if (onlyVins && !onlyVins.has(normVin(v.vin))) return;
      if (!v.ops) v.ops = emptyOps();
      if (String(v.ops.assignedEmployeeId || '').trim()) return;
      const { pick, reason } = picker.pickFor(v.raw || {});
      if (!pick || onVacation(pick.id)) return;
      v.ops.assignedEmployeeId = pick.id;
      v.ops.assignedEmployeeName = pick.name;
      v.ops.assignedBy = userName;
      v.ops.assignedAt = now;
      v.ops.updatedBy = userName;
      v.ops.updatedAt = now;
      store.upsertVehicle(v.storeKey || v.vin, v);
      assigned += 1;
      store.pushAudit({
        vin: v.vin,
        user: userName,
        action: 'auto_assign_schedule',
        oldValue: source,
        newValue: `${pick.name} · ${reason || 'rule'}`,
      });
    });
    return assigned;
  }

  /**
   * Keep unique pending VINs that have Proforma Date (column P) and no Invoice Date (column V),
   * and that are not already on the system. Auto-split evenly by sales type.
   */
  function buildAssignmentView() {
    const today = todayKey();
    const pending = pendingMap();
    let dropped = false;
    Object.keys(pending).forEach((key) => {
      const row = pending[key];
      const raw = (row && row.raw) || {};
      const hasProforma = !!String(raw.proformaDate || '').trim();
      const hasInvoice = !!String(raw.invoiceDate || '').trim();
      const vin = (row && row.vin) || key;
      if (row && row.cancelChanged) return;
      if (store.getVehicle(vin) || !hasProforma || hasInvoice) {
        delete pending[key];
        dropped = true;
      }
    });
    if (dropped) store.save();

    const picker = makeRulePicker();
    const { employees, byType, before, typeLabel, month } = picker;

    const rows = Object.values(pending)
      .sort((a, b) => typeLabel(a.raw.salesType).localeCompare(typeLabel(b.raw.salesType)) || a.vin.localeCompare(b.vin))
      .map((p) => {
        const { pick, reason: suggestReason, type: t, advisor } = picker.pickFor(p.raw, { count: !p.cancelChanged });
        return {
          id: p.id || p.vin,
          vin: p.vin,
          customer: String((p.raw && p.raw.userName) || '').trim(),
          product: String((p.raw && p.raw.product) || '').trim(),
          salesOrder: String((p.raw && p.raw.salesOrder) || '').trim(),
          salesType: t,
          salesAdvisor: advisor,
          proformaDate: p.raw.proformaDate,
          cancelChanged: !!p.cancelChanged,
          cancelFromCustomer: p.cancelFromCustomer || '',
          cancelNote: p.cancelNote || '',
          suggestedEmployeeId: pick ? pick.id : '',
          suggestedEmployeeName: pick ? pick.name : '',
          suggestReason,
        };
      });

    const types = new Set();
    employees.forEach((u) => Object.keys(byType[u.id]).forEach((t) => types.add(t)));
    const vac = vacationList();
    return {
      today,
      month,
      rows,
      salesTypes: [...types].sort((a, b) => a.localeCompare(b)),
      employees: employees.map((u) => {
        const x = vac.find((e) => e.id === u.id);
        return {
          id: u.id,
          name: u.name,
          bySalesType: before[u.id],
          afterBySalesType: byType[u.id],
          onVacation: x.onVacation,
          vacationUntil: x.until,
          guestExp: guestExpIds().has(u.id),
        };
      }),
    };
  }

  router.put('/guest-exp-users', auth, requireRole('admin'), (req, res) => {
    const ids = [...new Set((Array.isArray(req.body && req.body.ids) ? req.body.ids : [])
      .map((id) => {
        const emp = findAssignable(id);
        return emp ? emp.id : '';
      })
      .filter(Boolean))];
    if (!ids.includes('ruba')) ids.push('ruba');
    if (!store.data.meta || typeof store.data.meta !== 'object') store.data.meta = {};
    store.data.meta.guestExpUserIds = ids;
    store.pushAudit({
      user: req.dtUser.name,
      action: 'set_guest_exp_users',
      oldValue: '',
      newValue: ids.join(', '),
    });
    store.save();
    return res.json({ ok: true, ids });
  });

  /** Hanouf marks an employee on / off vacation: { employeeId, onVacation, until } */
  router.put('/vacation', auth, requireRole('admin', 'hanouf'), (req, res) => {
    const body = req.body || {};
    const emp = findAssignable(body.employeeId);
    if (!emp) return res.status(400).json({ error: 'Unknown employee' });
    const until = /^\d{4}-\d{2}-\d{2}$/.test(String(body.until || '')) ? body.until : '';
    if (!store.data.meta.vacations) store.data.meta.vacations = {};
    const was = onVacation(emp.id);
    if (body.onVacation) {
      store.data.meta.vacations[emp.id] = { until, by: req.dtUser.name, at: new Date().toISOString() };
    } else {
      delete store.data.meta.vacations[emp.id];
    }
    store.pushAudit({
      vin: '',
      user: req.dtUser.name,
      action: 'set_vacation',
      field: emp.name,
      oldValue: was ? 'vacation' : 'working',
      newValue: body.onVacation ? `vacation${until ? ` until ${until}` : ''}` : 'working',
    });
    const autoAssigned = autoAssignWaiting(req.dtUser.name, { source: '(vacation change)' });
    store.save();
    return res.json({ ok: true, ...buildAssignmentView(), canConfirm: true, autoAssigned });
  });

  /** Admin assigns VINs immediately: on the sheet, waiting, or new. */
  router.post('/assignment/give', auth, requireRole('admin'), (req, res) => {
    const body = req.body || {};
    const vins = [...new Set((Array.isArray(body.vins) ? body.vins : []).map(normVin).filter((vin) => vin.length >= 8))];
    const emp = findAssignable(body.employeeId || body.employee);
    if (!vins.length) return res.status(400).json({ error: 'Type at least one VIN' });
    if (!emp) return res.status(400).json({ error: 'Choose an employee' });
    const now = new Date().toISOString();
    const pending = pendingMap();
    const results = vins.map((vin) => {
      let v = store.getVehicle(vin);
      const waiting = pending[vin];
      if (!v) {
        v = {
          vin,
          raw: { ...emptyRaw(), vin },
          ops: {
            ...emptyOps(),
            inventoryOwnerId: (waiting && waiting.inventoryOwnerId) || '',
            inventoryOwnerName: (waiting && waiting.inventoryOwnerName) || '',
            inventoryClaimedAt: (waiting && waiting.inventoryClaimedAt) || '',
          },
          createdAt: now,
          createdBy: req.dtUser.name,
          rawUpdatedAt: now,
        };
      }
      if (applyRawFromSales(v)) v.rawUpdatedAt = now;
      if (!String((v.raw && v.raw.proformaDate) || '').trim()) {
        if (!v.raw) v.raw = { ...emptyRaw(), vin };
        v.raw.proformaDate = now.slice(0, 10);
      }
      if (!v.ops) v.ops = { ...emptyOps() };
      const old = v.ops.assignedEmployeeName || '';
      v.ops.assignedEmployeeId = emp.id;
      v.ops.assignedEmployeeName = emp.name;
      v.ops.assignedBy = req.dtUser.name;
      v.ops.assignedAt = now;
      v.ops.updatedBy = req.dtUser.name;
      v.ops.updatedAt = now;
      forceVinOntoMonth(v, currentMonthKey());
      v.ops.keptOnMonth = currentMonthKey();
      if (body.guestExp) {
        v.ops.guestCenter = 'Yes';
        v.ops.guestCenterAuto = '';
      }
      store.upsertVehicle(store.vehicleKey(vin) || vin, v);
      if (pending[vin]) delete pending[vin];
      store.pushAudit({
        vin,
        user: req.dtUser.name,
        action: 'assign',
        oldValue: old || '(unassigned)',
        newValue: emp.name,
      });
      return { vin, ok: true, employee: emp.name };
    });
    if (body.guestExp && emp) {
      const ids = guestExpIds();
      ids.add(emp.id);
      if (!store.data.meta || typeof store.data.meta !== 'object') store.data.meta = {};
      store.data.meta.guestExpUserIds = [...ids];
    }
    store.save();
    return res.json({ ok: true, results });
  });

  router.get('/assignment', auth, (req, res) => {
    if (!canViewAssignment(req.dtUser)) return res.status(403).json({ error: 'Forbidden for this role' });
    return res.json({ ...buildAssignmentView(), canConfirm: isManager(req.dtUser) });
  });

  /** Hanouf confirms the automatic split. { all: true } or { vins: [...] } uses the even-by-sales-type pick. */
  router.post('/assignment/confirm', auth, requireRole('admin', 'hanouf'), (req, res) => {
    const view = buildAssignmentView();
    const tokenOf = (value) => {
      const raw = String(value || '').trim();
      if (!raw) return '';
      if (raw.includes('__')) return raw;
      return normVin(raw);
    };
    const want = req.body && req.body.all
      ? view.rows.filter((r) => !r.cancelChanged).map((r) => r.id || r.vin)
      : Array.isArray(req.body && req.body.vins) ? req.body.vins.map(tokenOf).filter(Boolean)
        : Array.isArray(req.body && req.body.items) ? req.body.items.map((it) => tokenOf((it && (it.id || it.vin)))).filter(Boolean)
          : [];
    const pick = new Map(view.rows.map((r) => [r.id || r.vin, r.suggestedEmployeeId]));
    const chosen = new Map();
    if (Array.isArray(req.body && req.body.items)) {
      req.body.items.forEach((it) => {
        const vin = tokenOf(it && (it.id || it.vin));
        const id = String((it && (it.employeeId || it.employee)) || '').trim();
        if (vin && id) chosen.set(vin, id);
      });
    }
    const items = want.map((vin) => ({ vin, employeeId: chosen.get(vin) || pick.get(vin) || '' }));
    if (!items.length) return res.status(400).json({ error: 'Nothing to confirm' });
    const pending = pendingMap();
    const now = new Date().toISOString();
    const results = items.map((it) => {
      const token = tokenOf(it && it.vin);
      const vinKey = pending[token] ? token : normVin(token);
      const p = pending[vinKey];
      const vin = p ? p.vin : normVin(token);
      if (!p) return { vin, ok: false, error: 'Not pending' };
      const storeKey = p.cancelChanged ? (p.id || vinKey) : vin;
      if (!p.cancelChanged && store.getVehicle(vin)) {
        delete pending[vinKey];
        return { vin, ok: false, error: 'Already on the system' };
      }
      if (p.cancelChanged && store.getVehicle(storeKey)) {
        delete pending[vinKey];
        return { vin, ok: false, error: 'Already on the system' };
      }
      const emp = findAssignable(it && it.employeeId);
      if (!emp) return { vin, ok: false, error: 'Choose an employee' };
      if (onVacation(emp.id)) return { vin, ok: false, error: `${emp.name} is on vacation` };
      const created = {
        vin,
        storeKey,
        raw: p.cancelChanged
          ? { ...emptyRaw(), ...p.raw, vin }
          : { ...emptyRaw(), ...rawFromSales(vin), ...p.raw, vin },
        ops: {
          ...emptyOps(),
          assignedEmployeeId: emp.id,
          assignedEmployeeName: emp.name,
          assignedBy: req.dtUser.name,
          assignedAt: now,
          updatedAt: now,
          updatedBy: req.dtUser.name,
          inventoryOwnerId: p.inventoryOwnerId || '',
          inventoryOwnerName: p.inventoryOwnerName || '',
          inventoryClaimedAt: p.inventoryClaimedAt || '',
          sheetMonth: currentMonthKey(),
          keptOnMonth: currentMonthKey(),
        },
        createdAt: now,
        createdBy: req.dtUser.name,
        rawUpdatedAt: now,
      };
      store.upsertVehicle(storeKey, created);
      if (p.cancelChanged) {
        salesRawIndex()[storeKey] = {
          vin,
          raw: { ...created.raw },
          at: now,
          by: req.dtUser.name,
        };
      }
      delete pending[vinKey];
      store.pushAudit({
        vin, user: req.dtUser.name, action: 'confirm_assignment', oldValue: '(new · sales raw)', newValue: emp.name,
      });
      return { vin, ok: true, employee: emp.name };
    });
    store.save();
    return res.json({ ok: true, results, ...buildAssignmentView(), canConfirm: true });
  });

  router.post('/assignment/dismiss', auth, requireRole('admin', 'hanouf'), (req, res) => {
    const tokens = Array.isArray(req.body && req.body.vins)
      ? [...new Set(req.body.vins.map((v) => String(v || '').trim()).filter(Boolean))]
      : [];
    if (!tokens.length) return res.status(400).json({ error: 'Select at least one VIN' });
    const pending = pendingMap();
    let removed = 0;
    tokens.forEach((token) => {
      const key = pending[token] ? token : (pending[normVin(token)] ? normVin(token) : '');
      if (!key) return;
      const vin = (pending[key] && pending[key].vin) || normVin(token);
      delete pending[key];
      removed += 1;
      store.pushAudit({ vin, user: req.dtUser.name, action: 'dismiss_assignment', oldValue: 'pending', newValue: '' });
    });
    store.save();
    return res.json({ ok: true, removed, ...buildAssignmentView(), canConfirm: true });
  });

  router.get('/auto-assign', auth, requireRole('admin'), (_req, res) => {
    const rules = readAutoAssign();
    const known = knownAssignLists();
    const employees = USERS.filter(isAssignable).map((u) => ({ id: u.id, name: u.name }));
    res.json({
      configured: rules.configured,
      employees,
      selectedEmployees: rules.employees,
      salesTypes: known.salesTypes,
      selectedSalesTypes: rules.configured ? rules.salesTypes : known.salesTypes,
      advisors: rules.advisors.map((r) => ({
        advisor: r.advisor,
        employeeId: r.employeeId,
        employeeName: (employees.find((u) => u.id === r.employeeId) || {}).name || r.employeeId,
      })),
      excludes: rules.excludes.map((r) => ({
        salesType: r.salesType,
        employeeId: r.employeeId,
        employeeName: (employees.find((u) => u.id === r.employeeId) || {}).name || r.employeeId,
      })),
      fallbackEmployeeId: rules.fallbackEmployeeId || '',
      advisorOnlyIds: rules.advisorOnlyIds || [],
      knownAdvisors: known.advisors,
    });
  });

  router.put('/auto-assign', auth, requireRole('admin'), (req, res) => {
    const body = req.body || {};
    const employees = [...new Set((Array.isArray(body.employees) ? body.employees : [])
      .map((id) => findAssignable(id))
      .filter(Boolean)
      .map((u) => u.id))];
    const salesTypes = [...new Set((Array.isArray(body.salesTypes) ? body.salesTypes : [])
      .map((s) => String(s || '').trim())
      .filter(Boolean))];
    const advisors = cleanAdvisors(body.advisors);
    const excludes = cleanExcludes(body.excludes);
    const fallback = findAssignable(body.fallbackEmployeeId);
    const advisorOnlyIds = [...new Set((Array.isArray(body.advisorOnlyIds) ? body.advisorOnlyIds : [])
      .map((id) => findAssignable(id))
      .filter(Boolean)
      .map((u) => u.id))];
    if (!store.data.meta || typeof store.data.meta !== 'object') store.data.meta = {};
    store.data.meta.autoAssign = {
      employees,
      salesTypes,
      advisors,
      excludes,
      fallbackEmployeeId: fallback ? fallback.id : '',
      advisorOnlyIds,
    };
    store.pushAudit({
      vin: '',
      user: req.dtUser.name,
      action: 'auto_assign_rules',
      oldValue: '',
      newValue: `${employees.length} employees · ${salesTypes.length} sales types · ${advisors.length} advisors · ${excludes.length} blocked · leftover ${fallback ? fallback.name : 'none'}`,
    });
    const autoAssigned = autoAssignWaiting(req.dtUser.name, { source: '(rules saved)' })
      + autoAssignUnassigned(req.dtUser.name, { source: '(rules saved)' });
    store.save();
    const rules = readAutoAssign();
    return res.json({ ok: true, ...rules, autoAssigned });
  });

  function monthParam(val) {
    const m = String(val || '').trim().slice(0, 7);
    return /^\d{4}-\d{2}$/.test(m) ? m : currentMonthKey();
  }

  function monthTargets(month) {
    const all = store.data.meta.targets || {};
    return all[month] || {};
  }

  /** Per-employee MTD count by sales type + total vs. monthly target (Hanouf / Admin). */
  router.get('/team-performance', auth, requireRole('admin', 'hanouf'), (req, res) => {
    const month = monthParam(req.query.month);
    const targets = monthTargets(month);
    const employees = USERS.filter(isAssignable);
    const rows = new Map(employees.map((u) => [u.id, {
      id: u.id, name: u.name, bySalesType: {}, total: 0, delivered: 0,
    }]));
    const salesTypes = new Set();
    const seenVin = new Set();
    let unassigned = 0;
    store.allVehicles().forEach((v) => {
      if (!inMonth(v, month)) return;
      const vinKey = normVin(v.vin);
      if (!vinKey || seenVin.has(vinKey)) return;
      seenVin.add(vinKey);
      const row = rows.get(v.ops && v.ops.assignedEmployeeId);
      if (!row) { unassigned += 1; return; }
      const stype = String((v.raw && v.raw.salesType) || '').trim() || '(blank)';
      salesTypes.add(stype);
      row.bySalesType[stype] = (row.bySalesType[stype] || 0) + 1;
      row.total += 1;
      if (isDelivered(v)) row.delivered += 1;
    });
    const pct = (n, t) => (t > 0 ? Math.round((n / t) * 100) : null);
    const list = [...rows.values()].map((r) => {
      const target = Number(targets[r.id]) || 0;
      return {
        ...r,
        target,
        achPct: pct(r.total, target),
        deliveredPct: pct(r.delivered, target),
      };
    });
    const sum = (k) => list.reduce((s, r) => s + (r[k] || 0), 0);
    const totals = {
      bySalesType: {},
      total: sum('total'),
      delivered: sum('delivered'),
      target: sum('target'),
    };
    list.forEach((r) => Object.entries(r.bySalesType).forEach(([k, n]) => {
      totals.bySalesType[k] = (totals.bySalesType[k] || 0) + n;
    }));
    totals.achPct = pct(totals.total, totals.target);
    totals.deliveredPct = pct(totals.delivered, totals.target);
    res.json({
      month,
      currentMonth: currentMonthKey(),
      today: todayKey(),
      salesTypes: [...salesTypes].sort((a, b) => (totals.bySalesType[b] || 0) - (totals.bySalesType[a] || 0)),
      rows: list,
      totals,
      unassigned,
    });
  });

  function sendXlsx(res, wb, filename) {
    const buf = exportExcel.writeBuffer(wb);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', buf.length);
    return res.send(buf);
  }

  function textCell(row, key) {
    return String(row && row[key] != null ? row[key] : '').trim();
  }

  function putField(obj, key, val) {
    if (val == null || String(val).trim() === '') return false;
    if (String(obj[key] ?? '') === String(val)) return false;
    obj[key] = val;
    return true;
  }

  const LIVE_UPLOAD_FIELDS = [
    ['Proforma Date', 'raw', 'proformaDate', 'date'],
    ['Sales Order', 'raw', 'salesOrder'],
    ['Product', 'raw', 'product'],
    ['Sales Type', 'raw', 'salesType'],
    ['Customer', 'raw', 'userName'],
    ['Invoice Owner', 'raw', 'invoiceOwner'],
    ['Phone', 'raw', 'phone'],
    ['S/A', 'raw', 'salesAdvisor'],
    ['GT Location', 'raw', 'gtLocation'],
    ['Vehicle Location', 'raw', 'vehicleLocation'],
    ['Lead Time', 'raw', 'leadTime', 'lead'],
    ['Status', 'ops', 'opsStatus', 'status'],
    ['Guest Exp', 'ops', 'guestCenter'],
    ['Appointment', 'ops', 'guestCollectAt'],
    ['Appointment Note', 'ops', 'guestCollectNote'],
    ['تاريخ إرسال الضيف', 'ops', 'guestSentDate', 'date'],
    ['تاريخ استلام التواقيع من الضيف', 'ops', 'signatureReceivedDate', 'date'],
    ['تاريخ إرسال الملف للحسابات', 'ops', 'accountsSentDate', 'date'],
    ['تاريخ موافقة الحسابات', 'ops', 'accountsApprovalDate', 'date'],
    ['VIN 1502', 'ops', 'vin1502'],
    ['ملف المرور', 'ops', 'trafficFile'],
    ['Traffic Fees', 'ops', 'trafficFeesOps'],
    ['Insurance', 'ops', 'insuranceOps'],
    ['تاريخ إصدار الاستمارة', 'ops', 'registrationIssueDate', 'date'],
    ['مدينة الترحيل', 'ops', 'transferCity'],
    ['الناقل', 'ops', 'carrier'],
    ['الملاحظات', 'ops', 'notes'],
  ];

  function applyReadableWorkbook(parsed, userName) {
    const now = new Date().toISOString();
    const summary = { live: 0, created: 0, assignments: 0, pending: 0, prints: 0 };
    (parsed.live || []).forEach((row) => {
      const vin = normVin(textCell(row, 'VIN'));
      if (!vin) return;
      let v = store.getVehicle(vin);
      const isNew = !v;
      if (isNew) {
        v = { vin, raw: { ...emptyRaw(), vin }, ops: { ...emptyOps() }, createdAt: now, createdBy: userName };
      }
      if (!v.raw) v.raw = { ...emptyRaw(), vin };
      if (!v.ops) v.ops = { ...emptyOps() };
      let changed = isNew;
      LIVE_UPLOAD_FIELDS.forEach(([col, bag, key, kind]) => {
        let val = textCell(row, col);
        if (!val) return;
        if (kind === 'date') val = normalizeDate(val) || val;
        else if (kind === 'status') val = normalizeStatus(val) || val;
        else if (kind === 'lead') {
          const lead = parseLeadTime(val);
          if (lead === '') return;
          val = lead;
        }
        if (putField(v[bag], key, val)) changed = true;
      });
      const emp = findAssignable(textCell(row, 'Employee'));
      if (emp && v.ops.assignedEmployeeId !== emp.id) {
        v.ops.assignedEmployeeId = emp.id;
        v.ops.assignedEmployeeName = emp.name;
        v.ops.assignedBy = userName;
        v.ops.assignedAt = now;
        changed = true;
        summary.assignments += 1;
      }
      if (!changed) return;
      v.raw.vin = vin;
      v.ops.updatedAt = now;
      v.ops.updatedBy = userName;
      v.rawUpdatedAt = now;
      store.upsertVehicle(vin, v);
      summary.live += 1;
      if (isNew) summary.created += 1;
    });

    (parsed.assignments || []).forEach((row) => {
      const vin = normVin(textCell(row, 'VIN'));
      if (!vin) return;
      if (textCell(row, 'Source').toLowerCase() === 'pending') {
        if (store.getVehicle(vin)) return;
        const pending = pendingMap();
        if (!pending[vin]) pending[vin] = { vin, raw: { ...emptyRaw(), vin }, uploadedBy: userName, uploadedAt: now };
        const raw = pending[vin].raw || { ...emptyRaw(), vin };
        pending[vin].raw = raw;
        [
          ['Sales Type', 'salesType'],
          ['S/A', 'salesAdvisor'],
          ['Proforma Date', 'proformaDate'],
          ['Invoice Date', 'invoiceDate'],
          ['Customer', 'userName'],
          ['Product', 'product'],
        ].forEach(([col, key]) => {
          let val = textCell(row, col);
          if (!val) return;
          if (key === 'proformaDate' || key === 'invoiceDate') val = normalizeDate(val) || val;
          raw[key] = val;
        });
        raw.vin = vin;
        summary.pending += 1;
        return;
      }
      const v = store.getVehicle(vin);
      const emp = findAssignable(textCell(row, 'Employee') || textCell(row, 'Employee Id'));
      if (!v || !emp || (v.ops && v.ops.assignedEmployeeId === emp.id)) return;
      if (!v.ops) v.ops = { ...emptyOps() };
      v.ops.assignedEmployeeId = emp.id;
      v.ops.assignedEmployeeName = emp.name;
      v.ops.assignedBy = userName;
      v.ops.assignedAt = now;
      v.ops.updatedAt = now;
      v.ops.updatedBy = userName;
      store.upsertVehicle(vin, v);
      summary.assignments += 1;
    });

    (parsed.printed || []).forEach((row) => {
      const id = textCell(row, 'Print id');
      if (!id || !Array.isArray(store.data.prints)) return;
      const print = store.data.prints.find((p) => p.id === id);
      if (!print) return;
      let changed = false;
      [
        ['Company', 'company'],
        ['City', 'city'],
        ['Invoice', 'invoiceNumber'],
        ['Printed by', 'printedBy'],
        ['Label', 'label'],
        ['Note', 'note'],
      ].forEach(([col, key]) => {
        const val = textCell(row, col);
        if (!val || String(print[key] || '') === val) return;
        print[key] = val;
        changed = true;
      });
      const vin = normVin(textCell(row, 'VIN'));
      if (vin && Array.isArray(print.vins)) {
        const item = print.vins.find((x) => normVin(x && x.vin) === vin);
        if (item && typeof item === 'object') {
          [
            ['Product', 'product'],
            ['Customer', 'customer'],
            ['Plate', 'plate'],
            ['Remarks', 'remarks'],
          ].forEach(([col, key]) => {
            const val = textCell(row, col);
            if (!val || String(item[key] || '') === val) return;
            item[key] = val;
            changed = true;
          });
        }
      }
      if (changed) summary.prints += 1;
    });
    return summary;
  }

  router.get('/export/data', auth, requireRole('admin'), (req, res) => {
    const month = String((req.query && req.query.month) || '').trim().slice(0, 7);
    let list = store.allVehicles();
    if (/^\d{4}-\d{2}$/.test(month)) list = list.filter((v) => inMonth(v, month));
    list.sort((a, b) => sheetStatusRank(a) - sheetStatusRank(b)
      || String((a.raw && (a.raw.proformaDate || a.raw.date)) || '').localeCompare(String((b.raw && (b.raw.proformaDate || b.raw.date)) || ''))
      || String(a.vin).localeCompare(String(b.vin)));
    const prints = /^\d{4}-\d{2}$/.test(month)
      ? (store.data.prints || []).filter((p) => exportExcel.saudiMonth(p.at) === month)
      : (store.data.prints || []);
    const pendingAll = (store.data.meta && store.data.meta.pendingAssignments) || {};
    const pending = /^\d{4}-\d{2}$/.test(month)
      ? Object.fromEntries(Object.entries(pendingAll).filter(([vin]) => list.some((v) => String(v.vin || '').toUpperCase() === String(vin).toUpperCase())))
      : pendingAll;
    const wb = exportExcel.buildDataWorkbook(list, prints, pending);
    return sendXlsx(res, wb, `DT-Printed-Live-Assignments-${exportExcel.stamp()}.xlsx`);
  });

  router.get('/export/live-sheet', auth, requireRoleOrCityCarrier('admin', 'hanouf'), (req, res) => {
    const month = String((req.query && req.query.month) || '').trim().slice(0, 7);
    let list = store.allVehicles();
    if (/^\d{4}-\d{2}$/.test(month)) list = list.filter((v) => inMonth(v, month));
    list.sort((a, b) => sheetStatusRank(a) - sheetStatusRank(b)
      || String((a.raw && (a.raw.proformaDate || a.raw.date)) || '').localeCompare(String((b.raw && (b.raw.proformaDate || b.raw.date)) || ''))
      || String(a.vin).localeCompare(String(b.vin)));
    const wb = exportExcel.buildLiveSheetWorkbook(list, store.data.prints || []);
    return sendXlsx(res, wb, `DT-Live-Sheet-${exportExcel.stamp()}.xlsx`);
  });

  router.get('/export/full', auth, requireRole('admin'), (req, res) => {
    let wb;
    try {
      wb = fullExcel.buildFullWorkbook(store.data);
    } catch (err) {
      return res.status(400).json({ error: err.message || 'Could not extract all data' });
    }
    return sendXlsx(res, wb, `DT-All-Data-${exportExcel.stamp()}.xlsx`);
  });

  router.post(
    '/import/full',
    express.raw({ limit: RAW_UPLOAD_LIMIT, type: '*/*' }),
    auth,
    requireRole('admin'),
    (req, res) => {
      const { buf, filename } = uploadedFile(req);
      let parsed;
      try {
        parsed = fullExcel.parseFullWorkbook(buf);
      } catch (err) {
        const readable = parseReadableWorkbook(buf);
        if (!readable) return res.status(400).json({ error: err.message || 'Could not read the Excel file' });
        const summary = applyReadableWorkbook(readable, req.dtUser.name);
        store.pushAudit({
          vin: '',
          user: req.dtUser.name,
          action: 'import_readable_excel',
          oldValue: filename,
          newValue: `live ${summary.live} · new ${summary.created} · assignments ${summary.assignments} · pending ${summary.pending} · prints ${summary.prints}`,
        });
        store.save();
        return res.json({
          ok: true,
          filename,
          readable: true,
          summary,
          vehicles: Object.keys(store.data.vehicles || {}).length,
          pending: Object.keys((store.data.meta && store.data.meta.pendingAssignments) || {}).length,
        });
      }
      store.mergeVehicles(parsed.vehicles);
      store.mergeAttendance(parsed.attendance);
      store.mergePrints(parsed.prints);
      store.mergeAudit(parsed.audit);
      store.mergeMeta(parsed.meta);
      store.pushAudit({
        vin: '',
        user: req.dtUser.name,
        action: 'import_full_excel',
        oldValue: filename,
        newValue: `vehicles ${parsed.counts.Vehicles} · attendance ${parsed.counts.Attendance} · prints ${parsed.counts.Prints} · audit ${parsed.counts.Audit} · meta ${parsed.counts.Meta}`,
      });
      store.save();
      return res.json({
        ok: true,
        filename,
        counts: parsed.counts,
        vehicles: Object.keys(live.vehicles).length,
        pending: Object.keys((live.meta && live.meta.pendingAssignments) || {}).length,
      });
    }
  );

  router.get('/export/admin', auth, requireRole('admin'), (req, res) => {
    const month = monthParam(req.query.month);
    const wb = exportExcel.buildAdminWorkbook({
      month,
      currentMonth: currentMonthKey(),
      vehicles: store.allVehicles(),
      attendance: attendanceRows(),
      prints: store.data.prints || [],
      employees: USERS.filter(isAssignable),
      coordinators: USERS.filter((u) => u.role === 'coordinator'),
      targets: monthTargets(month),
      weightsCfg: kpiEngine.readConfig(store.data.meta),
      carriers: allCarriers(),
      cities: allCities(),
      inMonth,
      isDelivered,
      kpiEngine,
    });
    return sendXlsx(res, wb, `DT-Admin-${exportExcel.stamp()}.xlsx`);
  });

  router.get('/schedule/config', auth, requireRole('admin', 'hanouf'), (req, res) => {
    const items = scheduleEngine.normalizeSla(store.data.meta && store.data.meta.sla);
    const control = scheduleEngine.slaEngine.readControl(store.data.meta);
    const canEdit = !!(req.dtUser && req.dtUser.role === 'admin');
    res.json({
      items,
      control,
      history: scheduleEngine.slaEngine.readHistory(store.data.meta).slice(0, 80),
      statuses: STATUSES,
      canEdit,
    });
  });

  function summarizeControl(c) {
    if (!c) return '';
    const rules = (c.rules || [])
      .filter((r) => r.active)
      .map((r) => `${r.status}:W${r.warningValue}/B${r.breachValue}`)
      .join(' · ');
    const d = c.delivery || {};
    return `${rules} | delivery ${d.targetDays}d from ${d.startFrom}`;
  }

  function buildControlDiff(prev, next) {
    const diffs = [];
    const prevMap = new Map((prev.rules || []).map((r) => [r.id, r]));
    (next.rules || []).forEach((r) => {
      const o = prevMap.get(r.id);
      if (!o) {
        diffs.push({ status: r.status, field: 'added', old: '', neu: `${r.warningValue}/${r.breachValue}` });
        return;
      }
      ['warningValue', 'breachValue', 'noMoveWarnValue', 'noMoveBreachValue', 'active'].forEach((f) => {
        if (String(o[f]) !== String(r[f])) {
          diffs.push({ status: r.status, field: f, old: o[f], neu: r[f] });
        }
      });
    });
    const pd = prev.delivery || {};
    const nd = next.delivery || {};
    ['targetDays', 'warningDays', 'breachDays', 'startFrom', 'dayType', 'active'].forEach((f) => {
      if (String(pd[f]) !== String(nd[f])) {
        diffs.push({ status: 'DELIVERY', field: f, old: pd[f], neu: nd[f] });
      }
    });
    return diffs;
  }

  router.put('/schedule/config', auth, requireRole('admin'), (req, res) => {
    const body = req.body || {};
    if (!store.data.meta || typeof store.data.meta !== 'object') store.data.meta = {};
    const prev = scheduleEngine.slaEngine.readControl(store.data.meta);
    const reason = String(body.reason || '').trim();
    if (!reason) {
      return res.status(400).json({ error: 'Reason is required for every SLA change' });
    }

    if (body.control && typeof body.control === 'object') {
      const next = {
        rules: Array.isArray(body.control.rules) ? body.control.rules : prev.rules,
        delivery: body.control.delivery || prev.delivery,
        priority: body.control.priority || prev.priority,
      };
      scheduleEngine.slaEngine.writeControl(store.data.meta, next, req.dtUser.name);
      const saved = scheduleEngine.slaEngine.readControl(store.data.meta);
      scheduleEngine.slaEngine.pushHistory(store.data.meta, {
        admin: req.dtUser.name,
        reason,
        kind: 'control',
        oldValue: summarizeControl(prev),
        newValue: summarizeControl(saved),
        detail: buildControlDiff(prev, saved),
      });
      store.pushAudit({
        vin: '',
        user: req.dtUser.name,
        action: 'set_sla_control',
        field: 'slaControl',
        oldValue: reason,
        newValue: summarizeControl(saved),
      });
      store.save();
      return res.json({
        ok: true,
        control: saved,
        history: scheduleEngine.slaEngine.readHistory(store.data.meta).slice(0, 80),
        canEdit: true,
      });
    }

    const items = scheduleEngine.normalizeSla(body.items);
    const bad = items.find((x) => !Number.isFinite(x.targetDay) || x.targetDay < 1);
    if (bad) return res.status(400).json({ error: `Target day for ${bad.label} must be 1 or more` });
    const oldLegacy = scheduleEngine.normalizeSla(store.data.meta.sla);
    store.data.meta.sla = items;
    scheduleEngine.slaEngine.pushHistory(store.data.meta, {
      admin: req.dtUser.name,
      reason,
      kind: 'legacy_target_day',
      oldValue: oldLegacy.map((x) => `${x.id}:${x.enabled ? x.targetDay : 'off'}`).join(' · '),
      newValue: items.map((x) => `${x.id}:${x.enabled ? x.targetDay : 'off'}`).join(' · '),
    });
    store.pushAudit({
      vin: '',
      user: req.dtUser.name,
      action: 'set_sla',
      field: 'schedule',
      oldValue: reason,
      newValue: items.map((x) => `${x.id}:${x.enabled ? x.targetDay : 'off'}`).join(' · '),
    });
    store.save();
    return res.json({
      ok: true,
      items,
      control: scheduleEngine.slaEngine.readControl(store.data.meta),
      history: scheduleEngine.slaEngine.readHistory(store.data.meta).slice(0, 80),
      canEdit: true,
    });
  });

  router.get('/schedule/dashboard', auth, requireRole('admin', 'hanouf'), (req, res) => {
    const month = monthParam(req.query.month);
    const items = scheduleEngine.normalizeSla(store.data.meta && store.data.meta.sla);
    const dash = scheduleEngine.computeDashboard({
      vehicles: store.allVehicles(),
      slaItems: items,
      slaControl: store.data.meta && store.data.meta.slaControl,
      today: todayKey(),
      month,
      audit: store.data.audit || [],
      now: new Date().toISOString(),
    });
    const [y, m] = String(month || currentMonthKey()).split('-').map(Number);
    const from = Number.isFinite(y) && Number.isFinite(m)
      ? `${y}-${String(m).padStart(2, '0')}-01`
      : '';
    const lastDay = Number.isFinite(y) && Number.isFinite(m)
      ? new Date(Date.UTC(y, m, 0)).getUTCDate()
      : 28;
    const to = from
      ? `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`
      : '';
    // Always include VIN-level debug for Days to Sales More Details
    const coPerf = companyPerformance.buildCompanyPerformance(store, { from, to });
    return res.json({
      ...dash,
      items,
      canEditSla: !!(req.dtUser && req.dtUser.role === 'admin'),
      currentMonth: currentMonthKey(),
      companyPerformance: coPerf,
    });
  });

  /**
   * Company performance: coordinator assignment → Hanouf Sales Raw sales date.
   * Query: ?from=YYYY-MM-DD&to=YYYY-MM-DD (filters by assignment date)
   *        ?month=YYYY-MM (assignment month shortcut)
   *        ?debug=1 to include VIN-level rows
   */
  router.get('/company-performance', auth, (req, res) => {
    const role = req.dtUser && req.dtUser.role;
    const allowed = role === 'admin' || role === 'hanouf' || role === 'coordinator'
      || (req.dtUser && req.dtUser.canCoordinate)
      || canEditCityCarrier(req.dtUser);
    if (!allowed) return res.status(403).json({ error: 'Forbidden for this role' });

    let from = String(req.query.from || '').trim();
    let to = String(req.query.to || '').trim();
    const month = monthParam(req.query.month);
    if ((!from || !to) && month) {
      const [y, m] = month.split('-').map(Number);
      from = `${y}-${String(m).padStart(2, '0')}-01`;
      const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
      to = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    }
    const result = companyPerformance.buildCompanyPerformance(store, { from, to });
    if (String(req.query.debug || '') !== '1') {
      const { debug, ...rest } = result;
      return res.json(rest);
    }
    return res.json(result);
  });

  router.get('/kpi/weights', auth, requireRole('admin', 'hanouf'), (_req, res) => {
    const cfg = kpiEngine.readConfig(store.data.meta);
    const total = kpiEngine.KPI_KEYS.reduce((s, k) => s + (cfg.enabled[k] ? cfg.weights[k] : 0), 0);
    res.json({
      keys: kpiEngine.KPI_KEYS,
      meta: kpiEngine.KPI_META,
      weights: cfg.weights,
      enabled: cfg.enabled,
      scoring: cfg.scoring,
      total,
    });
  });

  router.put('/kpi/weights', auth, requireRole('admin', 'hanouf'), (req, res) => {
    const body = req.body || {};
    const check = kpiEngine.validateWeightage(body.weights, body.enabled);
    if (!check.ok) return res.status(400).json({ error: check.error, total: check.total, weights: check.weights, enabled: check.enabled });
    store.data.meta.kpiWeights = check.weights;
    store.data.meta.kpiEnabled = check.enabled;
    if (body.scoring && typeof body.scoring === 'object') {
      store.data.meta.kpiScoring = kpiEngine.normalizeScoring(body.scoring);
    }
    store.pushAudit({
      vin: '',
      user: req.dtUser.name,
      action: 'set_kpi_weights',
      field: 'kpi weightage',
      oldValue: '',
      newValue: kpiEngine.KPI_KEYS.map((k) => `${k}:${check.enabled[k] ? check.weights[k] : 0}`).join(' · '),
    });
    store.save();
    const cfg = kpiEngine.readConfig(store.data.meta);
    return res.json({ ok: true, weights: cfg.weights, enabled: cfg.enabled, scoring: cfg.scoring, total: 100 });
  });

  router.get('/kpi/employee', auth, requireRole('admin', 'hanouf'), (req, res) => {
    const month = monthParam(req.query.month);
    const cfg = kpiEngine.readConfig(store.data.meta);
    const result = kpiEngine.computeEmployeeKpi({
      employeeId: String(req.query.employeeId || '').trim(),
      month,
      currentMonth: currentMonthKey(),
      vehicles: store.allVehicles(),
      employees: USERS.filter(isAssignable),
      targets: monthTargets(month),
      weights: cfg.weights,
      enabled: cfg.enabled,
      scoring: cfg.scoring,
      inMonth,
      isDelivered,
    });
    if (result.error) return res.status(404).json({ error: result.error, roster: result.roster, month: result.month });
    return res.json(result);
  });

  /** Save monthly targets: { month, targets: { employeeId: number } } */
  router.put('/targets', auth, requireRole('admin', 'hanouf'), (req, res) => {
    const body = req.body || {};
    const month = monthParam(body.month);
    const input = body.targets && typeof body.targets === 'object' ? body.targets : {};
    if (!store.data.meta.targets) store.data.meta.targets = {};
    const current = { ...(store.data.meta.targets[month] || {}) };
    const changes = [];
    Object.entries(input).forEach(([id, val]) => {
      const emp = findAssignable(id);
      if (!emp) return;
      const n = Math.max(0, Math.round(Number(val) || 0));
      if ((Number(current[id]) || 0) === n) return;
      changes.push({ emp, old: Number(current[id]) || 0, n });
      if (n) current[id] = n;
      else delete current[id];
    });
    store.data.meta.targets[month] = current;
    changes.forEach(({ emp, old, n }) => store.pushAudit({
      vin: '',
      user: req.dtUser.name,
      action: 'set_target',
      field: `${month} · ${emp.name}`,
      oldValue: String(old),
      newValue: String(n),
    }));
    if (changes.length) store.save();
    return res.json({ ok: true, month, targets: current, changed: changes.length });
  });

  router.get('/org', auth, (req, res) => {
    res.json(listOrg(store.data.meta));
  });

  router.post('/org/cities', auth, requireRole('admin'), (req, res) => {
    const result = saveCity(store.data.meta, req.body || {});
    if (result.error) return res.status(400).json(result);
    store.pushAudit({ vin: '', user: req.dtUser.name, action: 'org_city', oldValue: '', newValue: result.city.name });
    store.save();
    return res.json({ ok: true, ...result, ...listOrg(store.data.meta) });
  });

  router.post('/org/companies', auth, requireRole('admin'), (req, res) => {
    const result = saveCompany(store.data.meta, req.body || {});
    if (result.error) return res.status(400).json(result);
    store.pushAudit({ vin: '', user: req.dtUser.name, action: 'org_company', oldValue: '', newValue: result.company.name });
    store.save();
    return res.json({ ok: true, ...result, ...listOrg(store.data.meta) });
  });

  router.post('/rtl-sync/retry', auth, requireRole('admin'), (req, res) => {
    if (typeof opts.loadLatestRtl !== 'function') {
      return res.status(400).json({ error: 'RTL archive is not available on this server' });
    }
    let snap = null;
    try {
      snap = opts.loadLatestRtl();
    } catch (err) {
      return res.status(500).json({ error: err.message || 'Could not read the RTL archive' });
    }
    if (!snap) return res.status(404).json({ error: 'No RTL snapshot to retry' });
    const summary = applyRtlPush(store, snap.vehicles || [], {
      id: snap.id,
      at: snap.at,
      fileName: snap.fileName,
      date: snap.date || snap.asOfDate,
    });
    return res.json({ ok: summary.ok !== false, summary });
  });

  router.get('/audit', auth, requireRole('admin'), (req, res) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const month = String((req.query && req.query.month) || '').trim().slice(0, 7);
    let rows = store.data.audit || [];
    if (/^\d{4}-\d{2}$/.test(month)) {
      rows = rows.filter((a) => String((a && a.at) || '').slice(0, 7) === month);
    }
    res.json({ rows: rows.slice(0, limit) });
  });

  router.get('/admin/users', auth, requireRole('admin'), (_req, res) => {
    res.json({ users: signInPeople().map(publicPerson) });
  });

  router.post('/admin/users', auth, requireRole('admin'), (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const name = String(body.name || '').trim();
    const id = String(body.username || body.id || '').trim().toLowerCase();
    const nextPass = String(body.password || '').trim();
    const pages = PAGE_KEYS.filter((key) => Array.isArray(body.pages) && body.pages.includes(key));
    if (!name) return res.status(400).json({ error: 'Type a name' });
    if (!/^[a-z][a-z0-9]{1,31}$/.test(id)) {
      return res.status(400).json({ error: 'Username must start with a letter and use only letters and numbers' });
    }
    if (nextPass.length < 4) return res.status(400).json({ error: 'Use at least 4 characters' });
    if (!pages.length) return res.status(400).json({ error: 'Choose at least one page' });
    if (id === 'collector' || id === 'admin' || id === 'tracker' || id === 'saeed' || USERS.some((u) => u.id === id)) {
      return res.status(400).json({ error: 'That username is already used' });
    }
    const list = extraUsersRef();
    if (list.some((u) => u.id === id)) return res.status(400).json({ error: 'That username is already used' });
    const role = pages.length === 1 && pages[0] === 'tracker'
      ? 'tracker'
      : (pages.includes('coordinator') && !pages.includes('employee') ? 'coordinator' : 'employee');
    const user = {
      id,
      name,
      role,
      pages,
      canCoordinate: pages.includes('coordinator'),
      createdAt: new Date().toISOString(),
    };
    list.push(user);
    userPasswordMap()[id] = nextPass;
    store.pushAudit({
      user: req.dtUser.name,
      action: 'create_user',
      oldValue: '',
      newValue: `${id} · ${pages.join(',')}`,
    });
    store.save();
    return res.json({ ok: true, user: publicPerson(user) });
  });

  ensureTrackerUser();
  ensureSaeedUser();

  return { router, store };
}

module.exports = { createDeliveryTransformationRouter };
