'use strict';

const XLSX = require('xlsx');
const {
  STATUSES,
  HEADER_MAP,
  OPS_HEADER_MAP,
  RAW_COL,
} = require('./constants');

/** Date columns match headers exactly — "date" must not grab "Delivery Date" / "Proforma-Reg". */
const EXACT_ONLY = new Set(['date', 'proformaDate']);

function normVin(v) {
  return String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function normalizeHeader(h) {
  return String(h || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06ff]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cellString(v) {
  if (v == null) return '';
  return String(v).trim();
}

function excelSerialToIso(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num < 1) return '';
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round(num * 86400000));
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

function normalizeDate(value) {
  if (value == null || value === '') return '';
  if (typeof value === 'number') return excelSerialToIso(value);
  const s = String(value).trim();
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const dmy = s.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})/);
  if (dmy) {
    let y = Number(dmy[3]);
    if (y < 100) y += 2000;
    return `${y}-${String(dmy[2]).padStart(2, '0')}-${String(dmy[1]).padStart(2, '0')}`;
  }
  if (/^\d+(\.\d+)?$/.test(s)) return excelSerialToIso(Number(s));
  const parsed = new Date(s);
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString().slice(0, 10);
}

function normalizeYesNo(v) {
  const s = String(v || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'yes' || s === 'y' || s === 'نعم' || s === '1' || s === 'true') return 'Yes';
  if (s === 'no' || s === 'n' || s === 'لا' || s === '0' || s === 'false') return 'No';
  return '';
}

/** "a.CLAIMED" / "d. جاهز للتسليم" → app status */
function normalizeStatus(value) {
  let s = String(value == null ? '' : value).trim();
  if (!s) return '';
  s = s.replace(/^[a-zA-Z]\.\s*/u, '').replace(/\.[a-zA-Z]\s*$/u, '').trim();
  const lower = s.toLowerCase();
  if (lower === 'claimed') return 'Claimed';
  if (lower === 'psfu') return 'PSFU';
  const exact = STATUSES.find((st) => st.toLowerCase() === lower);
  if (exact) return exact;
  return [...STATUSES]
    .sort((a, b) => b.length - a.length)
    .find((st) => lower.includes(st.toLowerCase())) || '';
}

function normalizePhone(v) {
  const digits = String(v == null ? '' : v).replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 9 && digits.startsWith('5')) return `0${digits}`;
  if (digits.length === 12 && digits.startsWith('9665')) return `0${digits.slice(3)}`;
  return digits;
}

/** Map each alias group to a column index in the header row. */
function buildColumnIndex(headers, map) {
  const norms = headers.map(normalizeHeader);
  const index = {};
  const used = new Set();
  Object.entries(map).forEach(([field, aliases]) => {
    const wanted = aliases.map(normalizeHeader).filter(Boolean);
    let hit = norms.findIndex((n, i) => !used.has(i) && wanted.includes(n));
    if (hit === -1 && !EXACT_ONLY.has(field)) {
      hit = norms.findIndex((n, i) => !used.has(i) && n && wanted.some((a) => (
        a.length > 3 && (n.startsWith(`${a} `) || n.endsWith(` ${a}`) || n.includes(a))
      )));
    }
    if (hit !== -1) {
      index[field] = hit;
      used.add(hit);
    }
  });
  return index;
}

function readSheets(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer', raw: false, cellDates: false });
  return wb.SheetNames.map((name) => ({
    name,
    rows: XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: '' }),
  }));
}

/** First row (of the first 15) that contains a VIN header. */
function findHeaderRow(rows) {
  const vinAliases = HEADER_MAP.vin.map(normalizeHeader);
  for (let i = 0; i < Math.min(rows.length, 15); i += 1) {
    const norms = (rows[i] || []).map(normalizeHeader);
    if (norms.some((n) => vinAliases.includes(n) || n.includes('شاس') || (n.includes('chassis')))) return i;
  }
  return -1;
}

/** Column W / "Lead Time" — days as a number. Ignore Excel date serials. */
function parseLeadTime(val) {
  if (val == null || val === '') return '';
  if (typeof val === 'number' && Number.isFinite(val)) {
    if (val < 0 || val > 400) return '';
    return Math.round(val * 100) / 100;
  }
  const s = String(val).trim().replace(/,/g, '.');
  const m = s.match(/(-?\d+(?:\.\d+)?)/);
  if (!m) return '';
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0 || n > 400) return '';
  return Math.round(n * 100) / 100;
}

function looksLikeVin(v) {
  const s = normVin(v);
  return s.length >= 10 && /[A-Z]/.test(s) && /\d/.test(s);
}

function columnLetter(index) {
  let n = index;
  let s = '';
  do {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return s;
}

function displayCell(value, header) {
  if (value == null || value === '') return '';
  const h = normalizeHeader(header);
  if (typeof value === 'number' && /date|تاريخ/.test(h)) {
    const iso = normalizeDate(value);
    if (iso) return iso;
  }
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return cellString(value);
}

/** Every Excel column on the row, including blanks. */
function sheetColumns(header, row) {
  const head = Array.isArray(header) ? header : [];
  const cells = Array.isArray(row) ? row : [];
  let last = Math.max(head.length, cells.length) - 1;
  while (last >= 0 && !cellString(head[last]) && (cells[last] == null || cells[last] === '')) last -= 1;
  const cols = [];
  for (let i = 0; i <= last; i += 1) {
    cols.push({
      letter: columnLetter(i),
      label: cellString(head[i]) || columnLetter(i),
      value: displayCell(cells[i], head[i]),
    });
  }
  return cols;
}

/** Sales Raw letter layout: column A is S/A, column C holds the VIN. */
function isSalesRawLetterLayout(rows) {
  const head = (rows[0] || []).map(normalizeHeader);
  const h0 = head[0] || '';
  if (h0 === 'vin' || h0.includes('chassis') || h0.includes('شاس')) return false;
  const sample = rows.slice(1, 12).filter((r) => Array.isArray(r) && r.length > RAW_COL.vin);
  if (!sample.length) return false;
  const vinHits = sample.filter((r) => looksLikeVin(r[RAW_COL.vin])).length;
  return vinHits >= Math.ceil(sample.length / 2);
}

function rawFromRow(row, idx, source) {
  const get = (field) => (idx[field] == null ? '' : row[idx[field]]);
  const raw = {};
  Object.keys(source).forEach((field) => {
    if (field === 'vin') return;
    const val = get(field);
    if (field === 'proformaDate' || field === 'invoiceDate' || field === 'date') raw[field] = normalizeDate(val);
    else if (field === 'phone') raw[field] = normalizePhone(val);
    else if (field === 'leadTime') raw[field] = parseLeadTime(val);
    else raw[field] = cellString(val);
  });
  return raw;
}

function opsFromRow(row, idx) {
  const get = (field) => (idx[field] == null ? '' : row[idx[field]]);
  const ops = {};
  ['guestSentDate', 'signatureReceivedDate', 'accountsSentDate', 'accountsApprovalDate', 'registrationIssueDate']
    .forEach((f) => { ops[f] = normalizeDate(get(f)); });
  ['vin1502', 'trafficFile', 'trafficFeesOps', 'insuranceOps', 'guestCenter']
    .forEach((f) => { ops[f] = normalizeYesNo(get(f)); });
  ops.guestCollectAt = cellString(get('guestCollectAt'));
  ops.guestCollectNote = cellString(get('guestCollectNote'));
  ops.opsStatus = normalizeStatus(get('opsStatus'));
  ops.notes = cellString(get('notes'));
  ops.transferCity = cellString(get('transferCity'));
  ops.carrier = cellString(get('carrier'));
  return ops;
}

/**
 * Delivery sheet → [{ vin, raw, ops, sheet }].
 * Picks the worksheet with the most VIN rows.
 */
function parseDeliverySheet(buffer) {
  let best = { sheet: '', items: [] };
  let liveSheet = null;
  readSheets(buffer).forEach(({ name, rows }) => {
    if (/^(printed vins|assignments)$/i.test(String(name || '').trim())) return;
    const h = findHeaderRow(rows);
    if (h === -1) return;
    const headers = rows[h].map(cellString);
    const rawIdx = buildColumnIndex(headers, HEADER_MAP);
    const opsIdx = buildColumnIndex(headers, OPS_HEADER_MAP);
    if (rawIdx.vin == null) return;
    const items = [];
    rows.slice(h + 1).forEach((row) => {
      if (!Array.isArray(row)) return;
      const vin = normVin(row[rawIdx.vin]);
      if (!looksLikeVin(vin)) return;
      items.push({ vin, raw: rawFromRow(row, rawIdx, HEADER_MAP), ops: opsFromRow(row, opsIdx) });
    });
    const parsed = { sheet: name, items };
    if (/live\s*sheet/i.test(name) && items.length) liveSheet = parsed;
    if (items.length > best.items.length) best = parsed;
  });
  return liveSheet || best;
}

/** Sales Raw → [{ vin, raw }] (header aliases, or the fixed A/B/C/K/N letter layout). */
function chooseSalesRawDuplicates(items) {
  const groups = new Map();
  (items || []).forEach((item, index) => {
    const list = groups.get(item.vin) || [];
    list.push({ item, index });
    groups.set(item.vin, list);
  });
  const unique = [];
  let duplicates = 0;
  let invalidDates = 0;
  groups.forEach((list) => {
    if (list.length > 1) duplicates += list.length - 1;
    const valid = list.filter((row) => /^\d{4}-\d{2}-\d{2}$/.test(String(row.item.raw && row.item.raw.proformaDate || '')));
    if (list.length > 1) invalidDates += list.length - valid.length;
    const pool = valid.length ? valid : list;
    pool.sort((a, b) => {
      const da = String(a.item.raw && a.item.raw.proformaDate || '');
      const db = String(b.item.raw && b.item.raw.proformaDate || '');
      if (da !== db) return da < db ? -1 : 1;
      return a.index - b.index;
    });
    unique.push(pool[pool.length - 1].item);
  });
  return { unique, duplicates, invalidDates };
}

function parseSalesRaw(buffer) {
  let best = { sheet: '', layout: '', items: [], duplicates: 0 };
  readSheets(buffer).forEach(({ name, rows }) => {
    if (/^(printed vins|assignments|live sheet)$/i.test(String(name || '').trim())) return;
    let items = [];
    let layout = '';
    if (isSalesRawLetterLayout(rows)) {
      layout = 'letters';
      const header = rows[0] || [];
      rows.slice(1).forEach((row) => {
        if (!Array.isArray(row)) return;
        const vin = normVin(row[RAW_COL.vin]);
        if (!looksLikeVin(vin)) return;
        const raw = {};
        Object.entries(RAW_COL).forEach(([field, col]) => {
          if (field === 'vin') return;
          if (field === 'phone') raw[field] = normalizePhone(row[col]);
          else if (field === 'proformaDate' || field === 'invoiceDate') raw[field] = normalizeDate(row[col]);
          else if (field === 'leadTime') raw[field] = parseLeadTime(row[col]);
          else raw[field] = cellString(row[col]);
        });
        items.push({ vin, raw, columns: sheetColumns(header, row) });
      });
    } else {
      const h = findHeaderRow(rows);
      if (h === -1) return;
      const idx = buildColumnIndex(rows[h].map(cellString), HEADER_MAP);
      if (idx.vin == null) return;
      layout = 'headers';
      const header = rows[h] || [];
      rows.slice(h + 1).forEach((row) => {
        if (!Array.isArray(row)) return;
        const vin = normVin(row[idx.vin]);
        if (!looksLikeVin(vin)) return;
        const raw = rawFromRow(row, idx, HEADER_MAP);
        delete raw.pic;
        if (idx.proformaDate == null) raw.proformaDate = normalizeDate(row[RAW_COL.proformaDate]);
        if (idx.invoiceDate == null) raw.invoiceDate = normalizeDate(row[RAW_COL.invoiceDate]);
        if (idx.leadTime == null) raw.leadTime = parseLeadTime(row[RAW_COL.leadTime]);
        items.push({ vin, raw, columns: sheetColumns(header, row) });
      });
    }
    const picked = chooseSalesRawDuplicates(items);
    if (picked.unique.length > best.items.length) {
      best = { sheet: name, layout, items: picked.unique, duplicates: picked.duplicates, invalidDates: picked.invalidDates };
    }
  });
  return best;
}

function readNamedSheet(wb, re) {
  const name = (wb.SheetNames || []).find((n) => re.test(String(n || '').trim()));
  if (!name) return null;
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { defval: '', raw: false });
  return rows.filter((row) => Object.values(row).some((v) => String(v == null ? '' : v).trim() !== ''));
}

function coordinatorCell(row, names) {
  const keys = Object.keys(row || {});
  const want = names.map((name) => normalizeHeader(name));
  const hit = keys.find((key) => want.includes(normalizeHeader(key)));
  return hit ? row[hit] : '';
}

/** Keep the clock on a coordinator print. A date-only cell stays a date. */
function coordinatorPrintStamp(value) {
  const s = cellString(value);
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) return s;
  return normalizeDate(value) || s;
}

/** Coordinator / printed delivery-note sheet inside Hanouf's upload. */
function parseCoordinatorNotes(buffer) {
  if (!buffer || !buffer.length) return [];
  let wb;
  try {
    wb = XLSX.read(buffer, { type: 'buffer', cellDates: false });
  } catch {
    return [];
  }
  const notes = [];
  const seen = new Set();
  (wb.SheetNames || []).forEach((name) => {
    if (!/printed\s*vins|coordinator|companies by city|delivery note|مذكرة/i.test(String(name || '').trim())) return;
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { defval: '', raw: false });
    rows.forEach((row) => {
      const vin = normVin(coordinatorCell(row, ['VIN', 'Chassis', 'Chassis No']));
      if (!looksLikeVin(vin)) return;
      const company = cellString(coordinatorCell(row, ['Company', 'الناقل', 'Carrier']));
      const city = cellString(coordinatorCell(row, ['City', 'مدينة', 'مدينة الترحيل']));
      const invoice = cellString(coordinatorCell(row, ['Invoice', 'Invoice Number', 'رقم']));
      const identity = `${vin}|${company}|${invoice}`;
      if (seen.has(identity)) return;
      seen.add(identity);
      const kind = cellString(coordinatorCell(row, ['Kind']));
      if (/warehouse/i.test(kind)) return;
      notes.push({
        vin,
        company,
        city,
        invoice,
        product: cellString(coordinatorCell(row, ['Product', 'Model'])),
        customer: cellString(coordinatorCell(row, ['Customer'])),
        plate: cellString(coordinatorCell(row, ['Plate'])),
        remarks: cellString(coordinatorCell(row, ['Remarks', 'Note'])),
        printedBy: cellString(coordinatorCell(row, ['Printed by'])),
        printedAt: coordinatorPrintStamp(coordinatorCell(row, ['At', 'Printed at'])),
        printId: cellString(coordinatorCell(row, ['Print id'])),
      });
    });
  });
  return notes;
}

/** Printed VINs + Live Sheet + Assignments extract. Null when this is the full-data file. */
function parseReadableWorkbook(buffer) {
  if (!buffer || !buffer.length) return null;
  let wb;
  try {
    wb = XLSX.read(buffer, { type: 'buffer', cellDates: false });
  } catch {
    return null;
  }
  if ((wb.SheetNames || []).some((n) => /^manifest$/i.test(String(n || '').trim()))) return null;
  const live = readNamedSheet(wb, /^live sheet$/i);
  const printed = readNamedSheet(wb, /^printed vins$/i);
  const assignments = readNamedSheet(wb, /^assignments$/i);
  if (!live && !printed && !assignments) return null;
  return { live: live || [], printed: printed || [], assignments: assignments || [] };
}

module.exports = {
  normVin,
  normalizeDate,
  normalizeStatus,
  parseLeadTime,
  parseDeliverySheet,
  parseSalesRaw,
  parseReadableWorkbook,
  parseCoordinatorNotes,
  chooseSalesRawDuplicates,
};
