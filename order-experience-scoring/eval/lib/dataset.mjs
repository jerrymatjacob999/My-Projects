// Node loader for labelled datasets: a .zip (as delivered), a folder with order_index.csv and
// orders/, or a .jsonl.gz. Labels come from the index, never from the orders.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { parseCsv, normaliseIndex, zipDirectory, sampleRows, stripLeakage } from './dataset-core.mjs';

export { parseCsv, sampleRows, stripLeakage };

/** Zip reader for Node (synchronous inflate under an async API). */
export function readZip(buf) {
  return zipDirectory(buf, (d) => zlib.inflateRawSync(d));
}

/**
 * Opens a dataset. Returns { source, index: rows[], load(row) -> Promise<history> }.
 * Each index row needs at least: file and label; scenarioId enables the scenario KPIs.
 */
export async function openDataset(source, { index: indexPath } = {}) {
  const abs = path.resolve(source);
  if (!fs.existsSync(abs)) throw new Error(`Dataset not found: ${source}`);
  const stat = fs.statSync(abs);
  let readText, readOrder;
  const td = new TextDecoder();

  if (stat.isDirectory()) {
    const ordersDir = fs.existsSync(path.join(abs, 'orders')) ? path.join(abs, 'orders') : abs;
    readText = async (n) => fs.readFileSync(path.join(abs, n), 'utf8');
    readOrder = async (file) => JSON.parse(fs.readFileSync(path.join(ordersDir, path.basename(file)), 'utf8'));
  } else if (/\.zip$/i.test(abs)) {
    const zip = readZip(fs.readFileSync(abs));
    const find = (base) => zip.names.find((n) => n === base || n.endsWith(`/${base}`));
    const byBase = new Map(zip.names.filter((n) => n.endsWith('.json')).map((n) => [path.basename(n), n]));
    readText = async (n) => { const f = find(n); if (!f) throw new Error(`${n} is not in the zip.`); return td.decode(await zip.read(f)); };
    readOrder = async (file) => { const f = byBase.get(path.basename(file)); if (!f) throw new Error(`${file} is not in the zip.`); return JSON.parse(td.decode(await zip.read(f))); };
  } else if (/\.jsonl(\.gz)?$/i.test(abs)) {
    let raw = fs.readFileSync(abs);
    if (/\.gz$/i.test(abs)) raw = zlib.gunzipSync(raw);
    const byFile = new Map();
    for (const line of raw.toString('utf8').split('\n')) if (line.trim()) { const r = JSON.parse(line); byFile.set(r.file, r.history); }
    readText = async () => { throw new Error('A .jsonl dataset needs --index <order_index.csv>.'); };
    readOrder = async (file) => byFile.get(file);
  } else {
    throw new Error('Dataset must be a .zip, a folder or a .jsonl(.gz) file.');
  }

  const indexText = indexPath ? fs.readFileSync(indexPath, 'utf8') : await readText('order_index.csv');
  const index = normaliseIndex(parseCsv(indexText));
  for (const r of index) if (!r.file) throw new Error('The index needs a file column.');
  return { source: abs, index, load: (row) => readOrder(row.file) };
}
