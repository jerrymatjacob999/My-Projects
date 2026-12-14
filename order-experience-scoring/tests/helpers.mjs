import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SAMPLES = path.join(here, '..', 'samples');

export function loadSample(name) {
  return JSON.parse(fs.readFileSync(path.join(SAMPLES, name), 'utf8'));
}

export function sampleFiles() {
  return fs.readdirSync(SAMPLES).filter((f) => f.endsWith('.json') && f !== 'index.json');
}

/** Append a MODIFY version to an order history (used for synthetic scenarios). */
export function appendVersion(history, orderPatch, oldPatch = {}) {
  const h = JSON.parse(JSON.stringify(history));
  const groups = h.changeGroup[0].changeOperationGroup;
  const v = Math.max(...groups.map((g) => g.orderVersionNumber)) + 1;
  groups.push({
    orderVersionNumber: v,
    changeOperation: [{ changeTypeCode: 'MODIFY', new: { order: { orderVersionNumber: v, ...orderPatch } }, old: { order: { orderVersionNumber: v - 1, ...oldPatch } } }],
  });
  return h;
}

/** First version only, i.e. a freshly created order. */
export function createdOnly(history) {
  const h = JSON.parse(JSON.stringify(history));
  h.changeGroup[0].changeOperationGroup = h.changeGroup[0].changeOperationGroup.slice(0, 1);
  return h;
}
