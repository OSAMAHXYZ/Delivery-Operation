'use strict';

/**
 * Month-close (day 1): archive Live Sheet to Excel, then purge
 * PSFU / Claimed / تم التسليم — keep all other statuses on employee.html.
 */

const fs = require('fs');
const path = require('path');
const exportExcel = require('./export-excel');

/** These statuses stay in the month they were filed. Every other status moves to the next month. */
const STAY_STATUSES = Object.freeze(['PSFU', 'Claimed', 'تم التسليم']);
const PURGE_STATUSES = STAY_STATUSES;

function riyadhParts(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Riyadh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = Object.fromEntries(fmt.formatToParts(now).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    ymd: `${parts.year}-${parts.month}-${parts.day}`,
    ym: `${parts.year}-${parts.month}`,
  };
}

function previousMonthKey(ym) {
  const m = String(ym || '').match(/^(\d{4})-(\d{2})$/);
  if (!m) return '';
  let y = Number(m[1]);
  let mo = Number(m[2]) - 1;
  if (mo < 1) {
    mo = 12;
    y -= 1;
  }
  return `${y}-${String(mo).padStart(2, '0')}`;
}

function isStayStatus(status) {
  const s = String(status || '').trim();
  const lower = s.toLowerCase();
  return lower === 'psfu' || lower === 'claimed' || s === 'تم التسليم';
}

function shouldKeepVin(vehicle) {
  return !isStayStatus(vehicle && vehicle.ops && vehicle.ops.opsStatus);
}

function proformaMonth(vehicle) {
  const d = String((vehicle && vehicle.raw && (vehicle.raw.proformaDate || vehicle.raw.date)) || '').slice(0, 7);
  return /^\d{4}-\d{2}$/.test(d) ? d : '';
}

/**
 * File the live sheet by month.
 * A proforma older than last month stays in that proforma month with its status.
 * Last month: PSFU, Claimed, and تم التسليم stay. Every other status moves to this month.
 */
function rollSheetMonths(store) {
  const now = riyadhParts();
  const nowYm = now.ym;
  const prevYm = previousMonthKey(nowYm);
  if (!store.data.meta || typeof store.data.meta !== 'object') store.data.meta = {};
  const first = !store.data.meta.sheetMonthRoll;
  let changed = 0;
  store.allVehicles().forEach((v) => {
    if (!v.ops) v.ops = {};
    const fromProforma = proformaMonth(v);
    const kept = String(v.ops.keptOnMonth || '');
    // Already locked on this month: leave the saved VIN as it is.
    if (/^\d{4}-\d{2}$/.test(kept) && String(v.ops.sheetMonth || '') === kept) return;
    // Brought forward from last month, then the status changed: stay on that month.
    if (isStayStatus(v.ops.opsStatus) && /^\d{4}-\d{2}$/.test(kept)) {
      if (String(v.ops.sheetMonth || '') !== kept) {
        v.ops.sheetMonthFrom = v.ops.sheetMonth || '';
        v.ops.sheetMonth = kept;
        changed += 1;
      }
      return;
    }
    // More than one month old: keep the car on its proforma month with the status it already has.
    if (fromProforma && fromProforma < prevYm) {
      if (String(v.ops.sheetMonth || '') !== fromProforma) {
        v.ops.sheetMonthFrom = v.ops.sheetMonth || '';
        v.ops.sheetMonth = fromProforma;
        changed += 1;
      }
      if (String(v.ops.forceMonth || '') !== fromProforma) {
        v.ops.forceMonth = fromProforma;
        changed += 1;
      }
      return;
    }
    const forced = String(v.ops.forceMonth || '');
    if (/^\d{4}-\d{2}$/.test(forced)) {
      if (String(v.ops.sheetMonth || '') !== forced) {
        v.ops.sheetMonthFrom = v.ops.sheetMonth || '';
        v.ops.sheetMonth = forced;
        changed += 1;
      }
      return;
    }
    const stay = isStayStatus(v.ops.opsStatus);
    if (!/^\d{4}-\d{2}$/.test(String(v.ops.sheetMonth || ''))) {
      if (first) v.ops.sheetMonth = prevYm || nowYm;
      else if (stay && fromProforma) v.ops.sheetMonth = fromProforma;
      else {
        v.ops.sheetMonth = nowYm;
        if (fromProforma && fromProforma < nowYm) {
          v.ops.sheetMonthFrom = fromProforma;
          v.ops.keptOnMonth = nowYm;
        }
      }
      changed += 1;
    }
    const filed = String(v.ops.sheetMonth || '');
    if (!stay && filed < nowYm) {
      v.ops.sheetMonthFrom = filed;
      v.ops.sheetMonth = nowYm;
      if (filed === prevYm || fromProforma === prevYm) v.ops.keptOnMonth = nowYm;
      changed += 1;
    } else if (stay && filed === nowYm && fromProforma && fromProforma < nowYm) {
      const carried = kept === nowYm || String(v.ops.sheetMonthFrom || '') === prevYm || fromProforma === prevYm;
      if (carried) {
        if (kept !== nowYm) {
          v.ops.keptOnMonth = nowYm;
          changed += 1;
        }
      } else {
        const prior = String(v.ops.sheetMonthFrom || '');
        const back = /^\d{4}-\d{2}$/.test(prior) && prior < nowYm ? prior : prevYm;
        if (back && back !== filed) {
          v.ops.sheetMonth = back;
          changed += 1;
        }
      }
    }
  });
  if (store.data.meta.sheetMonthRoll !== nowYm) {
    store.data.meta.sheetMonthRoll = nowYm;
    store.data.meta.sheetMonthPrevious = prevYm;
    changed += 1;
  }
  if (!changed) return { month: nowYm, previousMonth: prevYm, changed: 0 };
  store.pushAudit({
    vin: '',
    user: 'System',
    action: 'sheet_month_roll',
    oldValue: prevYm,
    newValue: `${nowYm} · proforma older than last month stays put · other statuses moved here · PSFU / Claimed / تم التسليم stay in their month`,
  });
  store.save();
  return { month: nowYm, previousMonth: prevYm, changed };
}

function archivePathFor(dataFile, forMonth) {
  const dir = path.dirname(dataFile);
  return path.join(dir, `delivery-transformation-month-close-${forMonth}.xlsx`);
}

function buildMonthCloseWorkbook(vehicles, forMonth) {
  const list = vehicles || [];
  const wb = exportExcel.buildLiveSheetWorkbook(list);
  const summary = [
    { Field: 'Closed month', Value: forMonth },
    { Field: 'Prepared (UTC)', Value: new Date().toISOString() },
    { Field: 'Total VINs archived', Value: list.length },
    { Field: 'Stay in this month (PSFU / Claimed / تم التسليم)', Value: list.filter((v) => isStayStatus(v && v.ops && v.ops.opsStatus)).length },
    { Field: 'Move to next month (other statuses)', Value: list.filter(shouldKeepVin).length },
  ];
  exportExcel.appendSheet(wb, 'Month Close', summary);
  return wb;
}

/**
 * On Riyadh day 1, prepare archive of all Live Sheet VINs for the previous month key.
 * Does not purge until manager downloads + confirms.
 */
function scanMonthClose(store) {
  try { rollSheetMonths(store); } catch (err) {
    console.error('[delivery-transformation] sheet month roll failed:', err.message);
  }
  const now = riyadhParts();
  if (now.day !== 1) return store.data.meta && store.data.meta.monthClose;

  const forMonth = previousMonthKey(now.ym);
  if (!forMonth) return null;

  if (!store.data.meta || typeof store.data.meta !== 'object') store.data.meta = {};
  const prev = store.data.meta.monthClose;
  if (prev && prev.forMonth === forMonth && prev.preparedAt && !prev.cancelled) {
    return prev;
  }

  const vehicles = store.allVehicles();
  const file = archivePathFor(store.filePath, forMonth);
  const wb = buildMonthCloseWorkbook(vehicles, forMonth);
  const buf = exportExcel.writeBuffer(wb);
  fs.writeFileSync(file, buf);

  const keep = vehicles.filter(shouldKeepVin).length;
  const remove = vehicles.length - keep;
  const entry = {
    forMonth,
    preparedAt: new Date().toISOString(),
    preparedOn: now.ymd,
    downloadedAt: '',
    purgedAt: '',
    cancelled: false,
    archiveFile: file,
    total: vehicles.length,
    willKeep: keep,
    willRemove: remove,
    kept: 0,
    removed: 0,
  };
  store.data.meta.monthClose = entry;
  store.pushAudit({
    vin: '',
    user: 'System',
    action: 'month_close_prepared',
    oldValue: forMonth,
    newValue: `${vehicles.length} VINs · remove ${remove} · keep ${keep}`,
  });
  store.save();
  return entry;
}

function monthCloseStatus(store) {
  scanMonthClose(store);
  const mc = store.data.meta && store.data.meta.monthClose;
  if (!mc || mc.cancelled) {
    return { pending: false, ready: false, purged: false };
  }
  const fileOk = !!(mc.archiveFile && fs.existsSync(mc.archiveFile));
  return {
    pending: !mc.purgedAt && fileOk,
    ready: fileOk && !mc.purgedAt,
    purged: !!mc.purgedAt,
    downloaded: !!mc.downloadedAt,
    forMonth: mc.forMonth || '',
    preparedAt: mc.preparedAt || '',
    downloadedAt: mc.downloadedAt || '',
    purgedAt: mc.purgedAt || '',
    total: mc.total || 0,
    willKeep: mc.willKeep || 0,
    willRemove: mc.willRemove || 0,
    kept: mc.kept || 0,
    removed: mc.removed || 0,
    purgeStatuses: [...PURGE_STATUSES],
  };
}

function markDownloaded(store, by) {
  if (!store.data.meta || !store.data.meta.monthClose) return null;
  const mc = store.data.meta.monthClose;
  if (!mc.downloadedAt) {
    mc.downloadedAt = new Date().toISOString();
    mc.downloadedBy = by || '';
    store.pushAudit({
      vin: '',
      user: by || 'Manager',
      action: 'month_close_downloaded',
      oldValue: mc.forMonth || '',
      newValue: mc.archiveFile || '',
    });
    store.save();
  }
  return mc;
}

function applyMonthClosePurge(store, by) {
  const rolled = rollSheetMonths(store);
  const mc = store.data.meta && store.data.meta.monthClose;
  if (mc && !mc.purgedAt) {
    mc.purgedAt = new Date().toISOString();
    mc.purgedBy = by || '';
    mc.kept = store.allVehicles().length;
    mc.removed = 0;
    store.save();
  }
  return {
    kept: store.allVehicles().length,
    removed: 0,
    forMonth: (mc && mc.forMonth) || rolled.previousMonth,
    note: 'VINs stay on the sheet. PSFU, Claimed, and تم التسليم stay in their month. Other statuses are in the current month.',
  };
}

function forcePrepare(store, by) {
  const now = riyadhParts();
  const forMonth = previousMonthKey(now.ym);
  if (!store.data.meta || typeof store.data.meta !== 'object') store.data.meta = {};
  const vehicles = store.allVehicles();
  const file = archivePathFor(store.filePath, forMonth);
  const wb = buildMonthCloseWorkbook(vehicles, forMonth);
  const buf = exportExcel.writeBuffer(wb);
  fs.writeFileSync(file, buf);
  const keep = vehicles.filter(shouldKeepVin).length;
  const entry = {
    forMonth,
    preparedAt: new Date().toISOString(),
    preparedOn: now.ymd,
    downloadedAt: '',
    purgedAt: '',
    cancelled: false,
    archiveFile: file,
    total: vehicles.length,
    willKeep: keep,
    willRemove: vehicles.length - keep,
    kept: 0,
    removed: 0,
    manual: true,
  };
  store.data.meta.monthClose = entry;
  store.pushAudit({
    vin: '',
    user: by || 'System',
    action: 'month_close_prepared',
    oldValue: forMonth,
    newValue: `manual · ${vehicles.length} VINs · remove ${entry.willRemove} · keep ${keep}`,
  });
  store.save();
  return entry;
}

function startMonthCloseScanner(store) {
  const tick = () => {
    try {
      scanMonthClose(store);
    } catch (err) {
      console.error('[delivery-transformation] month-close scan failed:', err.message);
    }
  };
  tick();
  const timer = setInterval(tick, 60 * 60 * 1000);
  if (timer.unref) timer.unref();
  return timer;
}

module.exports = {
  PURGE_STATUSES,
  STAY_STATUSES,
  riyadhParts,
  previousMonthKey,
  shouldKeepVin,
  isStayStatus,
  rollSheetMonths,
  scanMonthClose,
  monthCloseStatus,
  markDownloaded,
  applyMonthClosePurge,
  forcePrepare,
  startMonthCloseScanner,
  archivePathFor,
};
