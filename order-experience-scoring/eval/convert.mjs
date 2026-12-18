#!/usr/bin/env node
// Converts orders kept as a flat change log into the versioned order histories the scorer reads.
//
//   node eval/convert.mjs <golden-set.json | order.json | folder> [--out <file or folder>]
//
// A golden set keeps its cases, agreed scores and notes; only the orders are converted.
// A folder converts every .json order in it. Orders already in the versioned format are copied as they are.

import fs from 'node:fs';
import path from 'node:path';
import { isChangeLog, convertChangeLog, convertGoldenSet } from './lib/changelog-convert.mjs';

const args = process.argv.slice(2);
const input = args.find((a) => !a.startsWith('--'));
const outIdx = args.indexOf('--out');
const out = outIdx >= 0 ? args[outIdx + 1] : null;
if (!input || args.includes('--help')) {
  console.log('Usage: node eval/convert.mjs <golden-set.json | order.json | folder> [--out <file or folder>]');
  process.exit(input ? 0 : 1);
}

const isGolden = (doc) => Array.isArray(doc?.cases) || (Array.isArray(doc) && doc.some((c) => c && typeof c === 'object' && ('expectedScore' in c || 'expected' in c)));
const outName = (file) => file.replace(/\.json$/i, '') + '-versioned.json';

function convertFile(file, target) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (isGolden(doc)) {
    const r = convertGoldenSet(doc);
    fs.writeFileSync(target, JSON.stringify(r.doc, null, 1));
    console.log(`${path.basename(file)}: golden set, ${r.converted} order(s) converted${r.failed.length ? `, ${r.failed.length} failed:\n  ${r.failed.join('\n  ')}` : ''} -> ${target}`);
    return r.failed.length === 0;
  }
  if (!isChangeLog(doc)) { fs.writeFileSync(target, JSON.stringify(doc, null, 1)); console.log(`${path.basename(file)}: not a flat change log, copied as it is -> ${target}`); return true; }
  fs.writeFileSync(target, JSON.stringify(convertChangeLog(doc), null, 1));
  console.log(`${path.basename(file)}: converted -> ${target}`);
  return true;
}

let ok = true;
try {
  if (fs.statSync(input).isDirectory()) {
    const dir = out || `${input.replace(/\/$/, '')}-versioned`;
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(input).filter((x) => /\.json$/i.test(x))) ok = convertFile(path.join(input, f), path.join(dir, f)) && ok;
  } else {
    ok = convertFile(input, out || outName(input));
  }
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exit(1);
}
process.exit(ok ? 0 : 2);
