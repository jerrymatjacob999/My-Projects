// Shared helpers: version access, path resolution (for evidence grounding), text utils.

/** All change-operation groups (order versions) sorted by version number. */
export function getVersions(history) {
  const groups = [];
  for (const cg of history?.changeGroup || []) {
    for (const g of cg?.changeOperationGroup || []) groups.push(g);
  }
  return groups.sort((a, b) => (a.orderVersionNumber ?? 0) - (b.orderVersionNumber ?? 0));
}

/**
 * Why an object cannot be scored as an order history, or null when it can.
 * The scorer reads versioned order histories: changeGroup[].changeOperationGroup[] with
 * orderVersionNumber and changeOperation[].new.order patches. A flat change log
 * (changeGroup[] of { changeGroupId, changes[] }) also has a "changeGroup" list but carries
 * no versions the extractor can read, so every order would silently score the 80 baseline.
 */
export const ORDER_FORMAT_HELP = 'The scorer reads versioned order histories: changeGroup[].changeOperationGroup[] with orderVersionNumber and changeOperation[].new.order, as in the sample orders. Orders in another shape give it no events to read, so they would all score the 80 baseline; they are skipped instead.';

export function orderFormatProblem(h) {
  if (!h || typeof h !== 'object' || Array.isArray(h)) return 'it is not an order history object.';
  if (!Array.isArray(h.changeGroup)) return 'it has no changeGroup list.';
  if (!h.changeGroup.length) return 'its changeGroup list is empty (paste the full order history).';
  if (getVersions(h).some((g) => Array.isArray(g?.changeOperation) && g.changeOperation.length)) return null;
  const flat = h.changeGroup.some((cg) => cg && (Array.isArray(cg.changes) || 'changeGroupId' in cg || 'reasonCode' in cg));
  if (flat) return 'it is a flat change log (changeGroup entries with changeGroupId and changes[]), not a versioned order history.';
  return 'none of its changeGroup entries has a changeOperationGroup with changeOperation records, so there are no order versions to read.';
}

export function isEntityArray(v) {
  return Array.isArray(v) && v.length > 0 && v.every((x) => x && typeof x === 'object' && 'entityId' in x);
}

export const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

/** Merge an order patch into a running order state. Arrays of entities merge by entityId. */
export function mergeInto(target, patch) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (isEntityArray(v)) {
      const arr = Array.isArray(target[k]) ? target[k] : (target[k] = []);
      for (const item of v) {
        const existing = arr.find((x) => x && x.entityId === item.entityId);
        if (existing) mergeInto(existing, item);
        else arr.push(clone(item));
      }
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (!target[k] || typeof target[k] !== 'object' || Array.isArray(target[k])) target[k] = {};
      mergeInto(target[k], v);
    } else {
      target[k] = clone(v);
    }
  }
  return target;
}

/*
 * Evidence path syntax (human readable and machine resolvable):
 *   v3.new.order.orderItems[#1].serviceItems[#5].attributeExtensions.voucherCode
 *   v{version}[/{operationIndex}].{new|old}.<path>
 * [#n] selects the array element whose entityId is n, [n] selects index n.
 */
export function evPath(version, side, rel) {
  return `v${version}.${side}.order${rel ? '.' + rel : ''}`;
}

const SEG_RE = /^([^[\]]+)((?:\[[^\]]+\])*)$/;

export function resolvePath(history, path) {
  if (typeof path !== 'string') return { ok: false, reason: 'not a string' };
  const m = path.trim().match(/^v(\d+)(?:\/(\d+))?\.(new|old)\.(.+)$/);
  if (!m) return { ok: false, reason: 'path must start with v<version>.new|old.' };
  const version = Number(m[1]);
  const group = getVersions(history).find((g) => g.orderVersionNumber === version);
  if (!group) return { ok: false, reason: `version ${version} does not exist` };
  const ops = group.changeOperation || [];
  const candidates = m[2] !== undefined ? [ops[Number(m[2])]] : ops;
  for (const op of candidates) {
    if (!op) continue;
    let cur = op[m[3]];
    let ok = true;
    for (const seg of splitPath(m[4])) {
      const sm = seg.match(SEG_RE);
      if (!sm || cur == null) { ok = false; break; }
      cur = cur[sm[1]];
      const sels = sm[2].match(/\[[^\]]+\]/g) || [];
      for (const sel of sels) {
        if (!Array.isArray(cur)) { ok = false; break; }
        const inner = sel.slice(1, -1);
        if (inner.startsWith('#')) cur = cur.find((x) => x && String(x.entityId) === inner.slice(1));
        else cur = cur[Number(inner)];
        if (cur === undefined) { ok = false; break; }
      }
      if (!ok || cur === undefined) { ok = false; break; }
    }
    if (ok && cur !== undefined) return { ok: true, value: cur };
  }
  return { ok: false, reason: 'path not found on the order' };
}

function splitPath(p) {
  // split on dots that are not inside brackets
  const out = [];
  let buf = '';
  let depth = 0;
  for (const ch of p) {
    if (ch === '[') depth++;
    if (ch === ']') depth--;
    if (ch === '.' && depth === 0) { out.push(buf); buf = ''; } else buf += ch;
  }
  if (buf) out.push(buf);
  return out;
}

/** Every key name and primitive value that appears anywhere in the order history. */
export function collectVocabulary(history) {
  const keys = new Set();
  const values = new Set();
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) { keys.add(k); walk(x); }
    } else if (v !== null && v !== undefined) values.add(String(v));
  };
  walk(history);
  return { keys, values };
}

export function minutesBetween(a, b) {
  return Math.round((new Date(b).getTime() - new Date(a).getTime()) / 60000);
}

export function fmtDuration(min) {
  const m = Math.abs(Math.round(min));
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h ? `${h}h${r ? String(r).padStart(2, '0') + 'm' : ''}` : `${r}m`;
}

export function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

export function money(a) {
  if (!a || a.amount === undefined) return '';
  return `${a.currencyCode || ''} ${Number(a.amount).toFixed(2)}`.trim();
}

export function tokens(text) {
  return new Set(String(text || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter((t) => t.length > 2));
}

export function jaccard(a, b) {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export function bandFor(score) {
  if (score >= 85) return 'Excellent';
  if (score >= 70) return 'Good';
  if (score >= 50) return 'Fair';
  return 'Poor';
}

export function uid(prefix) {
  return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase();
}
