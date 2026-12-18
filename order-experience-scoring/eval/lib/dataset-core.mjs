// Browser-safe dataset helpers (no Node APIs): CSV parsing, a zip directory reader, stratified
// sampling and leakage stripping. eval/lib/dataset.mjs adds file-system loading for the CLI;
// the Evaluation page (js/eval-app.js) uses these with uploaded files.

import { rng, shuffle } from './stats.mjs';
import { goldenColumns } from './golden.mjs';

/** RFC 4180 CSV: quoted fields, escaped quotes, newlines inside quotes. Returns objects keyed by header. */
export function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];
  const [head, ...body] = rows;
  const header = head.map((h) => h.replace(/^﻿/, '').trim());
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

/** Normalises index rows: label upper-cased, numbers parsed. Rows without a label are UNLABELED. */
export function normaliseIndex(rows) {
  return rows.map((r) => ({
    ...r,
    orderId: r.orderId || r.file,
    label: String(r.label || 'UNLABELED').toUpperCase(),
    scenarioId: r.scenarioId || '',
    versions: Number(r.versions) || null,
    passengers: Number(r.passengers) || null,
    ...goldenColumns(r),
  }));
}

/**
 * Reads a zip's central directory from bytes. `inflateRaw(Uint8Array) -> Uint8Array | Promise`
 * is supplied by the caller (zlib in Node, DecompressionStream in the browser).
 * Returns { names, read(name) -> Promise<Uint8Array> }.
 */
export function zipDirectory(bytes, inflateRaw) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a zip file (end of central directory not found).');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const entries = new Map();
  const dec = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('Corrupt zip central directory.');
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nameLen));
    entries.set(name, { method, csize, local });
    p += 46 + nameLen + extraLen + commentLen;
  }
  const read = async (name) => {
    const e = entries.get(name);
    if (!e) throw new Error(`${name} is not in the zip.`);
    const start = e.local + 30 + dv.getUint16(e.local + 26, true) + dv.getUint16(e.local + 28, true);
    const data = u8.subarray(start, start + e.csize);
    if (e.method === 0) return data;
    if (e.method === 8) return inflateRaw(data);
    throw new Error(`Unsupported zip compression method ${e.method} for ${name}.`);
  };
  return { names: [...entries.keys()].filter((n) => !n.endsWith('/') && !n.includes('__MACOSX')), read };
}

/**
 * Picks rows. spec: "all" | "<n>" (stratified to n overall) | "per-scenario:<k>".
 * Stratified sampling keeps every scenario represented, which matters for scenario-level KPIs.
 */
export function sampleRows(rows, spec = 'all', seed = 7) {
  if (!spec || spec === 'all') return rows;
  const rand = rng(seed);
  const groups = new Map();
  for (const r of rows) { const k = r.scenarioId || '(none)'; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  let perScenario;
  const m = String(spec).match(/^per-scenario:(\d+)$/);
  if (m) perScenario = () => Number(m[1]);
  else if (/^\d+$/.test(spec)) {
    const n = Number(spec);
    const base = Math.floor(n / groups.size), extra = n % groups.size;
    const order = shuffle([...groups.keys()].sort(), rand);
    perScenario = (sid) => base + (order.indexOf(sid) < extra ? 1 : 0);
  } else throw new Error(`Unknown sample "${spec}". Use all, a number, or per-scenario:<k>.`);
  const out = [];
  for (const [sid, g] of [...groups.entries()].sort()) out.push(...shuffle(g, rand).slice(0, perScenario(sid)));
  const pos = new Map(rows.map((r, i) => [r, i]));
  return out.sort((a, b) => pos.get(a) - pos.get(b));
}

/**
 * Removes everything that could leak the label to the scorer: the ground-truth narrative
 * (orderSummary). File names and index columns are never passed to the engine either.
 */
export function stripLeakage(history) {
  const h = JSON.parse(JSON.stringify(history));
  const summary = h.orderSummary;
  delete h.orderSummary;
  return { history: h, summary };
}
