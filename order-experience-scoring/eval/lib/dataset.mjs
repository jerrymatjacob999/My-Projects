// Loads a labelled order-history dataset: a .zip (as delivered), a folder with order_index.csv and
// orders/, or a .jsonl.gz. Node only (fs, zlib). Labels come from the index, never from the orders.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { rng, shuffle } from './stats.mjs';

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
  const [head, ...body] = rows;
  const header = head.map((h) => h.replace(/^﻿/, '').trim());
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

/** Minimal ZIP reader (stored + deflate), enough for datasets zipped by common tools. */
export function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Not a zip file (end of central directory not found).');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('Corrupt zip central directory.');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    entries.set(name, { method, csize, local });
    p += 46 + nameLen + extraLen + commentLen;
  }
  const read = (name) => {
    const e = entries.get(name);
    if (!e) throw new Error(`${name} is not in the zip.`);
    const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
    const data = buf.subarray(start, start + e.csize);
    if (e.method === 0) return data;
    if (e.method === 8) return zlib.inflateRawSync(data);
    throw new Error(`Unsupported zip compression method ${e.method} for ${name}.`);
  };
  return { names: [...entries.keys()].filter((n) => !n.endsWith('/')), read };
}

/**
 * Opens a dataset. Returns { source, index: rows[], load(row) -> history }.
 * Each index row needs at least: file, orderId, label (FAILURE|CONTROL), scenarioId.
 */
export function openDataset(source, { index: indexPath } = {}) {
  const abs = path.resolve(source);
  if (!fs.existsSync(abs)) throw new Error(`Dataset not found: ${source}`);
  const stat = fs.statSync(abs);
  let readText, readOrder;

  if (stat.isDirectory()) {
    const ordersDir = fs.existsSync(path.join(abs, 'orders')) ? path.join(abs, 'orders') : abs;
    readText = (n) => fs.readFileSync(path.join(abs, n), 'utf8');
    readOrder = (file) => JSON.parse(fs.readFileSync(path.join(ordersDir, path.basename(file)), 'utf8'));
  } else if (/\.zip$/i.test(abs)) {
    const zip = readZip(fs.readFileSync(abs));
    const find = (base) => zip.names.find((n) => n === base || n.endsWith(`/${base}`));
    const byBase = new Map(zip.names.filter((n) => n.endsWith('.json')).map((n) => [path.basename(n), n]));
    readText = (n) => { const f = find(n); if (!f) throw new Error(`${n} is not in the zip.`); return zip.read(f).toString('utf8'); };
    readOrder = (file) => { const f = byBase.get(path.basename(file)); if (!f) throw new Error(`${file} is not in the zip.`); return JSON.parse(zip.read(f).toString('utf8')); };
  } else if (/\.jsonl(\.gz)?$/i.test(abs)) {
    let raw = fs.readFileSync(abs);
    if (/\.gz$/i.test(abs)) raw = zlib.gunzipSync(raw);
    const byFile = new Map();
    for (const line of raw.toString('utf8').split('\n')) if (line.trim()) { const r = JSON.parse(line); byFile.set(r.file, r.history); }
    readText = () => { throw new Error('A .jsonl dataset needs --index <order_index.csv>.'); };
    readOrder = (file) => byFile.get(file);
  } else {
    throw new Error('Dataset must be a .zip, a folder or a .jsonl(.gz) file.');
  }

  const indexText = indexPath ? fs.readFileSync(indexPath, 'utf8') : readText('order_index.csv');
  const index = parseCsv(indexText).map((r) => ({ ...r, versions: Number(r.versions) || null, passengers: Number(r.passengers) || null }));
  for (const r of index) {
    if (!r.file || !r.label || !r.scenarioId) throw new Error('The index needs file, label and scenarioId columns.');
    r.label = r.label.toUpperCase();
  }
  return { source: abs, index, load: (row) => readOrder(row.file) };
}

/**
 * Picks rows. spec: "all" | "<n>" (stratified to n overall) | "per-scenario:<k>".
 * Stratified sampling keeps every scenario represented, which matters for scenario-level KPIs.
 */
export function sampleRows(rows, spec = 'all', seed = 7) {
  if (!spec || spec === 'all') return rows;
  const rand = rng(seed);
  const groups = new Map();
  for (const r of rows) { if (!groups.has(r.scenarioId)) groups.set(r.scenarioId, []); groups.get(r.scenarioId).push(r); }
  let perScenario;
  const m = String(spec).match(/^per-scenario:(\d+)$/);
  if (m) perScenario = () => Number(m[1]);
  else if (/^\d+$/.test(spec)) {
    const n = Number(spec);
    const base = Math.floor(n / groups.size), extra = n % groups.size;
    const order = shuffle([...groups.keys()].sort(), rand);
    perScenario = (sid) => base + (order.indexOf(sid) < extra ? 1 : 0);
  } else throw new Error(`Unknown --sample "${spec}". Use all, a number, or per-scenario:<k>.`);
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
