'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { USERS, emptyOps, emptyRaw } = require('./constants');

function emptyStore() {
  return {
    vehicles: {},
    audit: [],
    attendance: [],
    prints: [],
    meta: {
      createdAt: new Date().toISOString(),
      updatedAt: null,
      label: 'delivery-transformation',
      memoInvoiceNext: 1000,
      customCarriers: [],
      customCities: [],
    },
  };
}

  const BACKUP_MS = 10 * 60 * 1000;
const BACKUP_SCAN_MS = 60 * 1000;
const AUTO_BACKUP_MS = 20000;
const HOURLY_KEEP_MS = 72 * 60 * 60 * 1000;
const DAILY_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

function createStore(filePath) {
  let data = emptyStore();
  const sessions = new Map();
  const changeListeners = new Set();
  let backupTimer = null;
  let autoBackupTimer = null;
  let liveNotes = [];
  let salesIndexDirty = true;
  /** norm VIN → store keys. Lookups stay fast when the sheet is large. */
  let vinIndex = new Map();

  function normKey(v) {
    return String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  }

  function indexVehicle(storeKey, vehicle) {
    [storeKey, vehicle && vehicle.vin, vehicle && vehicle.storeKey].forEach((part) => {
      const n = normKey(part);
      if (!n) return;
      let set = vinIndex.get(n);
      if (!set) {
        set = new Set();
        vinIndex.set(n, set);
      }
      set.add(storeKey);
    });
  }

  function unindexVehicle(storeKey) {
    const vehicle = data.vehicles[storeKey];
    [storeKey, vehicle && vehicle.vin, vehicle && vehicle.storeKey].forEach((part) => {
      const n = normKey(part);
      const set = n && vinIndex.get(n);
      if (!set) return;
      set.delete(storeKey);
      if (!set.size) vinIndex.delete(n);
    });
  }

  function rebuildVinIndex() {
    vinIndex = new Map();
    Object.keys(data.vehicles || {}).forEach((key) => indexVehicle(key, data.vehicles[key]));
  }

  function backupPath() {
    return path.join(path.dirname(filePath), 'delivery-transformation-backup-last.json');
  }

  function recoveryDir() {
    return path.join(path.dirname(filePath), 'delivery-transformation-recovery');
  }

  function saudiHourId(date) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Riyadh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date || new Date()).map((part) => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}`;
  }

  function saudiHourMs(id) {
    const match = String(id || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2})$/);
    if (!match) return NaN;
    return Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:00:00+03:00`);
  }

  function isDemoSheet(src) {
    const vehicles = (src && src.vehicles) || {};
    const keys = Object.keys(vehicles);
    if (!keys.length) return true;
    return keys.every((key) => {
      const vin = String((vehicles[key] && vehicles[key].vin) || key);
      return vin.startsWith('JTDTXFORM');
    });
  }

  function recoveryIndexPath() {
    return path.join(recoveryDir(), 'index.json');
  }

  function readRecoveryIndex() {
    const file = recoveryIndexPath();
    if (!fs.existsSync(file)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(raw) ? raw : [];
    } catch (_) {
      return [];
    }
  }

  function writeRecoveryIndex(rows) {
    const dir = recoveryDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${recoveryIndexPath()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rows));
    fs.renameSync(tmp, recoveryIndexPath());
  }

  function sidecarPath(name) {
    return path.join(path.dirname(filePath), name);
  }

  function readSidecar(name) {
    const file = sidecarPath(name);
    if (!fs.existsSync(file)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return raw && typeof raw === 'object' ? raw : null;
    } catch (err) {
      console.error('[delivery-transformation] sidecar read failed:', err.message);
      return null;
    }
  }

  function writeSidecar(name, value) {
    const file = sidecarPath(name);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value && typeof value === 'object' ? value : {}));
    fs.renameSync(tmp, file);
  }

  /** Sales Raw indexes are large. Keep them beside the sheet so each entry save stays small. */
  function attachSalesIndexes() {
    if (!data.meta || typeof data.meta !== 'object') data.meta = emptyStore().meta;
    if (!data.meta.salesRawByVin || typeof data.meta.salesRawByVin !== 'object') {
      data.meta.salesRawByVin = readSidecar('delivery-transformation-sales-raw.json') || {};
    }
    if (!data.meta.hanoufSalesByVin || typeof data.meta.hanoufSalesByVin !== 'object') {
      data.meta.hanoufSalesByVin = readSidecar('delivery-transformation-hanouf-sales.json') || {};
    }
  }

  function load() {
    try {
      if (!fs.existsSync(filePath)) {
        data = emptyStore();
        seedDemoIfEmpty();
        save();
        rebuildVinIndex();
        return;
      }
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      data = {
        vehicles: raw.vehicles && typeof raw.vehicles === 'object' ? raw.vehicles : {},
        audit: Array.isArray(raw.audit) ? raw.audit : [],
        attendance: Array.isArray(raw.attendance) ? raw.attendance : [],
        prints: Array.isArray(raw.prints) ? raw.prints : [],
        meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : emptyStore().meta,
      };
      if (!Array.isArray(data.meta.customCarriers)) data.meta.customCarriers = [];
      if (!Array.isArray(data.meta.customCities)) data.meta.customCities = [];
      attachSalesIndexes();
      if (!Object.keys(data.vehicles).length) {
        seedDemoIfEmpty();
        save();
      }
      rebuildVinIndex();
    } catch (err) {
      console.error('[delivery-transformation] load failed:', err.message);
      data = emptyStore();
      seedDemoIfEmpty();
      rebuildVinIndex();
    }
  }

  function save() {
    try {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      data.meta.updatedAt = new Date().toISOString();
      attachSalesIndexes();
      const salesRaw = data.meta.salesRawByVin;
      const hanoufSales = data.meta.hanoufSalesByVin;
      const disk = {
        vehicles: data.vehicles,
        audit: data.audit,
        attendance: data.attendance,
        prints: data.prints,
        meta: { ...data.meta },
      };
      delete disk.meta.salesRawByVin;
      delete disk.meta.hanoufSalesByVin;
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(disk));
      fs.renameSync(tmp, filePath);
      const salesFile = sidecarPath('delivery-transformation-sales-raw.json');
      const hanoufFile = sidecarPath('delivery-transformation-hanouf-sales.json');
      if (salesIndexDirty || !fs.existsSync(salesFile) || !fs.existsSync(hanoufFile)) {
        writeSidecar('delivery-transformation-sales-raw.json', salesRaw);
        writeSidecar('delivery-transformation-hanouf-sales.json', hanoufSales);
        salesIndexDirty = false;
      }
    } catch (err) {
      console.error('[delivery-transformation] save failed:', err.message);
      throw err;
    }
    if (autoBackupTimer) clearTimeout(autoBackupTimer);
    autoBackupTimer = setTimeout(() => {
      autoBackupTimer = null;
      try { writeBackup('auto'); } catch (err) {
        console.error('[delivery-transformation] auto backup failed:', err.message);
      }
    }, AUTO_BACKUP_MS);
    if (autoBackupTimer.unref) autoBackupTimer.unref();
    const notes = liveNotes;
    liveNotes = [];
    changeListeners.forEach((fn) => {
      try { fn(data.meta.updatedAt, notes); } catch (_) { /* listener errors never break a save */ }
    });
  }

  /** Fields just saved. The next save tells every open Live Sheet. */
  function setLiveNote(note) {
    if (note && typeof note === 'object') liveNotes.push(note);
  }

  /** Called after every successful save (employee edit, import, coordinator print…). Returns an unsubscribe fn. */
  function onChange(fn) {
    changeListeners.add(fn);
    return () => changeListeners.delete(fn);
  }

  function seedDemoIfEmpty() {
    const demo = [
      {
        vin: 'JTDTXFORM00000001',
        product: 'CAMRY',
        salesType: 'Cash',
        salesOrder: 'SO-9001',
        salesAdvisor: 'SA Demo',
        userName: 'عميل تجريبي ١',
        phone: '0500000001',
        gtLocation: 'GT-RUH',
        vehicleLocation: 'Yard A',
        employee: 'rasha',
        status: 'جاهز للتسليم',
        leadTime: 2.44,
        carrier: '',
        city: 'الرياض',
      },
      {
        vin: 'JTDTXFORM00000002',
        product: 'LAND CRUISER',
        salesType: 'Lease',
        salesOrder: 'SO-9002',
        salesAdvisor: 'SA Demo',
        userName: 'عميل تجريبي ٢',
        phone: '0500000002',
        gtLocation: 'GT-JED',
        vehicleLocation: 'Yard B',
        employee: 'ruba',
        status: 'Claimed',
        leadTime: 1.8,
        carrier: 'طريق الراسي',
        city: 'جدة',
      },
      {
        vin: 'JTDTXFORM00000003',
        product: 'RAV4',
        salesType: 'Bank',
        salesOrder: 'SO-9003',
        salesAdvisor: 'SA Demo',
        userName: 'عميل تجريبي ٣',
        phone: '0500000003',
        gtLocation: 'GT-DMM',
        vehicleLocation: 'Showroom',
        employee: 'ibrahim',
        status: 'مرور',
        leadTime: 3.2,
        carrier: 'درب الرياض',
        city: 'الدمام',
      },
    ];
    const now = new Date().toISOString();
    for (const d of demo) {
      const emp = USERS.find((u) => u.id === d.employee);
      const vin = d.vin;
      data.vehicles[vin] = {
        vin,
        raw: {
          ...emptyRaw(),
          vin,
          product: d.product,
          salesType: d.salesType,
          salesOrder: d.salesOrder,
          salesAdvisor: d.salesAdvisor,
          userName: d.userName,
          phone: d.phone,
          gtLocation: d.gtLocation,
          vehicleLocation: d.vehicleLocation,
          proformaDate: now.slice(0, 10),
          date: now.slice(0, 10),
          invoiceOwner: d.userName,
          pic: emp ? emp.name : '',
          leadTime: d.leadTime,
        },
        ops: {
          ...emptyOps(),
          opsStatus: d.status,
          carrier: d.carrier,
          transferCity: d.city,
          assignedEmployeeId: emp ? emp.id : '',
          assignedEmployeeName: emp ? emp.name : '',
          assignedBy: 'seed',
          assignedAt: now,
          updatedAt: now,
          updatedBy: 'seed',
          statusHistory: d.status ? [{ status: d.status, at: now }] : [],
        },
      };
    }
  }

  function getUserByLogin(name) {
    const key = String(name || '').trim().toLowerCase();
    const built = USERS.find((u) => u.id === key || u.name.toLowerCase() === key);
    if (built) return built;
    const extras = data.meta && Array.isArray(data.meta.extraUsers) ? data.meta.extraUsers : [];
    return extras.find((u) => u.id === key || String(u.name || '').toLowerCase() === key) || null;
  }

  function createSession(user) {
    const token = crypto.randomBytes(24).toString('hex');
    sessions.set(token, {
      userId: user.id,
      name: user.name,
      role: user.role,
      at: Date.now(),
    });
    return token;
  }

  function getSession(token) {
    if (!token) return null;
    const s = sessions.get(String(token).trim());
    if (!s) return null;
    if (Date.now() - s.at > 12 * 60 * 60 * 1000) {
      sessions.delete(token);
      return null;
    }
    s.at = Date.now();
    return s;
  }

  function destroySession(token) {
    sessions.delete(String(token || '').trim());
  }

  function allVehicles() {
    return Object.values(data.vehicles);
  }

  function vehicleKey(vin) {
    const raw = String(vin || '').trim();
    if (raw && data.vehicles[raw]) return raw;
    const set = vinIndex.get(normKey(raw));
    if (!set) return '';
    for (const key of set) {
      if (data.vehicles[key]) return key;
    }
    return '';
  }

  function getVehicle(vin) {
    const key = vehicleKey(vin);
    return key ? data.vehicles[key] : null;
  }

  function upsertVehicle(vinKey, vehicle) {
    if (data.vehicles[vinKey]) unindexVehicle(vinKey);
    data.vehicles[vinKey] = vehicle;
    indexVehicle(vinKey, vehicle);
  }

  function deleteVehicle(vinKey) {
    if (!data.vehicles[vinKey]) return;
    unindexVehicle(vinKey);
    delete data.vehicles[vinKey];
  }

  function pushAudit(entry) {
    data.audit.unshift({
      id: `aud_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      at: new Date().toISOString(),
      ...entry,
    });
    if (data.audit.length > 2000) data.audit.length = 2000;
  }

  function snapshotCounts(src) {
    const vehicles = src && src.vehicles && typeof src.vehicles === 'object' ? src.vehicles : {};
    const pending = src && src.meta && src.meta.pendingAssignments && typeof src.meta.pendingAssignments === 'object'
      ? src.meta.pendingAssignments
      : {};
    return {
      vehicles: Object.keys(vehicles).length,
      pending: Object.keys(pending).length,
      attendance: Array.isArray(src && src.attendance) ? src.attendance.length : 0,
      prints: Array.isArray(src && src.prints) ? src.prints.length : 0,
    };
  }

  function readLastBackup() {
    const file = backupPath();
    if (!fs.existsSync(file)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!raw || typeof raw !== 'object') return null;
      return raw;
    } catch (err) {
      console.error('[delivery-transformation] backup read failed:', err.message);
      return null;
    }
  }

  function writeBackup(reason) {
    const dir = path.dirname(backupPath());
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (isDemoSheet(data)) {
      const prev = readLastBackup();
      const prevCount = prev && prev.vehicles ? Object.keys(prev.vehicles).length : 0;
      if (prevCount > 3 && !isDemoSheet(prev)) return backupStatus();
    }
    const savedAt = new Date().toISOString();
    const meta = { ...(data.meta || {}) };
    delete meta.salesRawByVin;
    delete meta.hanoufSalesByVin;
    const payload = {
      savedAt,
      reason: String(reason || 'scheduled'),
      vehicles: data.vehicles,
      audit: data.audit,
      attendance: data.attendance,
      prints: data.prints,
      meta,
    };
    const tmp = `${backupPath()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload));
    fs.renameSync(tmp, backupPath());
    return backupStatus();
  }

  function recoveryFile(id) {
    return path.join(recoveryDir(), `${id}.json.gz`);
  }

  function readRecovery(id) {
    const key = String(id || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(key)) throw new Error('Choose an hourly copy');
    const file = recoveryFile(key);
    if (!fs.existsSync(file)) throw new Error('That hourly copy is not saved');
    const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
    if (!raw || typeof raw !== 'object' || !raw.vehicles) throw new Error('That hourly copy could not be read');
    return raw;
  }

  function listRecovery() {
    const dir = recoveryDir();
    if (!fs.existsSync(dir)) return [];
    const indexed = readRecoveryIndex();
    const byId = new Map(indexed.map((row) => [row.id, row]));
    return fs.readdirSync(dir)
      .filter((name) => /^\d{4}-\d{2}-\d{2}T\d{2}\.json\.gz$/.test(name))
      .map((name) => {
        const id = name.replace(/\.json\.gz$/, '');
        const known = byId.get(id) || {};
        return {
          id,
          savedAt: known.savedAt || '',
          vehicles: Number(known.vehicles) || 0,
          prints: Number(known.prints) || 0,
          bytes: fs.statSync(path.join(dir, name)).size,
        };
      })
      .sort((a, b) => String(b.id).localeCompare(String(a.id)));
  }

  function pruneRecovery() {
    const dir = recoveryDir();
    if (!fs.existsSync(dir)) return;
    const now = Date.now();
    const files = fs.readdirSync(dir).filter((name) => /^\d{4}-\d{2}-\d{2}T\d{2}\.json\.gz$/.test(name));
    const dailyKeep = new Map();
    files.forEach((name) => {
      const id = name.replace(/\.json\.gz$/, '');
      const at = saudiHourMs(id);
      if (!Number.isFinite(at)) return;
      const age = now - at;
      if (age <= HOURLY_KEEP_MS) return;
      if (age > DAILY_KEEP_MS) {
        const old = path.join(dir, name);
        if (fs.existsSync(old)) fs.unlinkSync(old);
        return;
      }
      const day = id.slice(0, 10);
      const prev = dailyKeep.get(day);
      if (!prev || id > prev) dailyKeep.set(day, id);
    });
    files.forEach((name) => {
      const id = name.replace(/\.json\.gz$/, '');
      const at = saudiHourMs(id);
      if (!Number.isFinite(at)) return;
      const age = now - at;
      if (age <= HOURLY_KEEP_MS || age > DAILY_KEEP_MS) return;
      const extra = path.join(dir, name);
      if (dailyKeep.get(id.slice(0, 10)) !== id && fs.existsSync(extra)) fs.unlinkSync(extra);
    });
    const kept = new Set(fs.readdirSync(dir));
    writeRecoveryIndex(readRecoveryIndex().filter((row) => kept.has(`${row.id}.json.gz`)));
  }

  /** Full copy of the sheet, prints, notes, and Sales Raw, kept by Saudi hour. */
  function writeHourlyRecovery(reason) {
    if (isDemoSheet(data)) return null;
    attachSalesIndexes();
    const id = saudiHourId();
    const dir = recoveryDir();
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const savedAt = new Date().toISOString();
    const payload = {
      id,
      savedAt,
      reason: String(reason || 'hourly'),
      vehicles: data.vehicles,
      audit: data.audit,
      attendance: data.attendance,
      prints: data.prints,
      meta: data.meta,
    };
    const file = recoveryFile(id);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, zlib.gzipSync(Buffer.from(JSON.stringify(payload))));
    fs.renameSync(tmp, file);
    const counts = snapshotCounts(data);
    const next = readRecoveryIndex().filter((row) => row.id !== id);
    next.push({
      id,
      savedAt,
      vehicles: counts.vehicles,
      prints: counts.prints,
      attendance: counts.attendance,
    });
    writeRecoveryIndex(next);
    pruneRecovery();
    return { id, savedAt, ...counts };
  }

  function ensureHourlyRecovery() {
    if (isDemoSheet(data)) return null;
    const id = saudiHourId();
    if (fs.existsSync(recoveryFile(id))) return null;
    return writeHourlyRecovery('hourly');
  }

  function restoreRecovery(id, by) {
    const snap = readRecovery(id);
    if (isDemoSheet(snap)) throw new Error('That hourly copy is the demo sheet');
    const counts = replaceData(snap);
    pushAudit({
      user: by || 'Collector',
      action: 'restore_hourly',
      oldValue: '',
      newValue: `${id} · vehicles ${counts.vehicles} · prints ${counts.prints}`,
    });
    save();
    return { id, savedAt: snap.savedAt || '', ...counts };
  }

  function unionPrints(primary, extra) {
    const byId = new Map();
    (extra || []).forEach((p) => { if (p && p.id) byId.set(String(p.id), p); });
    (primary || []).forEach((p) => { if (p && p.id) byId.set(String(p.id), p); });
    return [...byId.values()].sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  }

  function unionById(primary, extra) {
    const byId = new Map();
    let n = 0;
    const put = (item) => {
      if (!item || typeof item !== 'object') return;
      const id = String(item.id || '').trim();
      if (id) {
        if (!byId.has(id)) byId.set(id, item);
        return;
      }
      n += 1;
      byId.set(`__anon_${n}`, item);
    };
    (extra || []).forEach(put);
    (primary || []).forEach(put);
    return [...byId.values()];
  }

  /** Fill empty fields only. Filled values stay as they are. */
  function fillEmpty(target, incoming) {
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return false;
    if (!target || typeof target !== 'object' || Array.isArray(target)) return false;
    let changed = false;
    Object.keys(incoming).forEach((key) => {
      const val = incoming[key];
      if (val == null || val === '') return;
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        if (!target[key] || typeof target[key] !== 'object' || Array.isArray(target[key])) target[key] = {};
        if (fillEmpty(target[key], val)) changed = true;
        return;
      }
      const cur = target[key];
      if (cur == null || cur === '') {
        target[key] = val;
        changed = true;
      }
    });
    return changed;
  }

  /** Add new VINs. Existing VINs keep their filled fields. Nothing is dropped. */
  function mergeVehicles(incoming) {
    if (!incoming || typeof incoming !== 'object') return Object.keys(data.vehicles || {}).length;
    Object.entries(incoming).forEach(([key, rec]) => {
      if (!rec || typeof rec !== 'object') return;
      const vin = String(rec.vin || key || '').trim();
      const existing = (vin && getVehicle(vin)) || data.vehicles[key];
      if (!existing) {
        data.vehicles[key] = JSON.parse(JSON.stringify(rec));
        return;
      }
      fillEmpty(existing, rec);
    });
    rebuildVinIndex();
    return Object.keys(data.vehicles || {}).length;
  }

  function mergeAttendance(incoming) {
    if (!Array.isArray(data.attendance)) data.attendance = [];
    if (!Array.isArray(incoming)) return data.attendance.length;
    data.attendance = unionById(incoming, data.attendance);
    return data.attendance.length;
  }

  function mergeAudit(incoming) {
    if (!Array.isArray(data.audit)) data.audit = [];
    if (!Array.isArray(incoming)) return data.audit.length;
    data.audit = unionById(incoming, data.audit).sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    if (data.audit.length > 2000) data.audit.length = 2000;
    return data.audit.length;
  }

  function mergeMeta(incoming) {
    if (!incoming || typeof incoming !== 'object') return;
    if (!data.meta || typeof data.meta !== 'object') data.meta = emptyStore().meta;
    Object.keys(incoming).forEach((key) => {
      const val = incoming[key];
      if (val == null) return;
      if (key === 'customCarriers' || key === 'customCities') {
        const live = Array.isArray(data.meta[key]) ? data.meta[key] : [];
        const extra = Array.isArray(val) ? val : [];
        data.meta[key] = [...new Set([...live, ...extra].map((x) => String(x || '').trim()).filter(Boolean))];
        return;
      }
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        if (!data.meta[key] || typeof data.meta[key] !== 'object' || Array.isArray(data.meta[key])) data.meta[key] = {};
        fillEmpty(data.meta[key], val);
        return;
      }
      if (data.meta[key] == null || data.meta[key] === '') data.meta[key] = val;
    });
  }

  /** Add/update copies from a file. Existing copies with other ids are never dropped. */
  function mergePrints(incoming) {
    if (!Array.isArray(data.prints)) data.prints = [];
    data.prints = unionPrints(incoming, data.prints);
    return data.prints.length;
  }

  function restoreLastBackup(by) {
    const snap = readLastBackup();
    if (!snap) throw new Error('No saved snapshot yet');
    const copy = JSON.parse(JSON.stringify(snap));
    mergeVehicles(copy.vehicles);
    mergeAttendance(copy.attendance);
    mergePrints(copy.prints);
    mergeAudit(copy.audit);
    if (copy.meta && typeof copy.meta === 'object') mergeMeta(copy.meta);
    attachSalesIndexes();
    if (!Array.isArray(data.meta.customCarriers)) data.meta.customCarriers = [];
    if (!Array.isArray(data.meta.customCities)) data.meta.customCities = [];
    pushAudit({
      user: by || 'Collector',
      action: 'restore_backup',
      oldValue: 'kept live entries · filled missing from snapshot',
      newValue: snap.savedAt || '',
    });
    save();
    return backupStatus();
  }

  function replaceData(next) {
    const src = next && typeof next === 'object' ? next : {};
    if (!src.vehicles || typeof src.vehicles !== 'object' || !Object.keys(src.vehicles).length) {
      throw new Error('vehicles required');
    }
    data.vehicles = src.vehicles;
    if (Array.isArray(src.prints)) data.prints = src.prints;
    if (Array.isArray(src.attendance)) data.attendance = src.attendance;
    if (Array.isArray(src.audit)) data.audit = src.audit;
    if (src.meta && typeof src.meta === 'object') data.meta = src.meta;
    attachSalesIndexes();
    salesIndexDirty = true;
    rebuildVinIndex();
    save();
    try { ensureHourlyRecovery(); } catch (err) {
      console.error('[delivery-transformation] hourly recovery failed:', err.message);
    }
    return snapshotCounts(data);
  }

  function backupStatus() {
    const last = readLastBackup();
    const lastAt = last && last.savedAt ? String(last.savedAt) : '';
    const lastMs = Date.parse(lastAt);
    const nextAt = Number.isFinite(lastMs)
      ? new Date(lastMs + BACKUP_MS).toISOString()
      : new Date().toISOString();
    return {
      intervalMinutes: 10,
      lastAt,
      nextAt,
      due: !Number.isFinite(lastMs) || Date.now() - lastMs >= BACKUP_MS,
      reason: last ? String(last.reason || '') : '',
      snapshot: last ? snapshotCounts(last) : snapshotCounts(null),
      live: snapshotCounts(data),
      hourly: listRecovery().slice(0, 48),
      hourlyKeepHours: 72,
    };
  }

  /** If a restart put the demo cars back, return the newest real hourly copy. */
  function recoverDemoFromHourly() {
    if (!isDemoSheet(data)) return null;
    const latest = listRecovery().find((row) => Number(row.vehicles) > 3);
    if (!latest) return null;
    const snap = readRecovery(latest.id);
    if (isDemoSheet(snap)) return null;
    replaceData(snap);
    pushAudit({
      user: 'System',
      action: 'restore_hourly',
      oldValue: 'demo sheet after restart',
      newValue: `${latest.id} · vehicles ${Object.keys(snap.vehicles || {}).length}`,
    });
    save();
    console.log('[delivery-transformation] restored hourly copy', latest.id);
    return latest.id;
  }

  function scanBackupOnce() {
    try { recoverDemoFromHourly(); } catch (err) {
      console.error('[delivery-transformation] hourly restore failed:', err.message);
    }
    try { ensureHourlyRecovery(); } catch (err) {
      console.error('[delivery-transformation] hourly recovery failed:', err.message);
    }
    const status = backupStatus();
    if (!status.due) return status;
    return writeBackup(status.lastAt ? 'scheduled' : 'initial');
  }

  function startBackupScanner() {
    if (backupTimer) return;
    try { scanBackupOnce(); } catch (err) {
      console.error('[delivery-transformation] backup scan failed:', err.message);
    }
    backupTimer = setInterval(() => {
      try { scanBackupOnce(); } catch (err) {
        console.error('[delivery-transformation] backup scan failed:', err.message);
      }
    }, BACKUP_SCAN_MS);
    if (backupTimer.unref) backupTimer.unref();
  }

  load();
  startBackupScanner();

  return {
    load,
    save,
    onChange,
    setLiveNote,
    get data() { return data; },
    getUserByLogin,
    createSession,
    getSession,
    destroySession,
    allVehicles,
    vehicleKey,
    getVehicle,
    upsertVehicle,
    deleteVehicle,
    pushAudit,
    mergePrints,
    mergeVehicles,
    mergeAttendance,
    mergeAudit,
    mergeMeta,
    readLastBackup,
    writeBackup,
    restoreLastBackup,
    replaceData,
    listRecovery,
    readRecovery,
    writeHourlyRecovery,
    ensureHourlyRecovery,
    restoreRecovery,
    markSalesIndexDirty() { salesIndexDirty = true; },
    backupStatus,
    filePath,
  };
}

module.exports = { createStore, emptyStore };
