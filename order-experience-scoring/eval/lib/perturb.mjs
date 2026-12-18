// Semantically irrelevant perturbations for the robustness KPI. A fair scorer should give the
// same experience score after any of them: nothing about what happened to the customer changes.

const GIVEN = ['Alex', 'Jordan', 'Sam', 'Casey', 'Robin', 'Taylor', 'Morgan', 'Jamie', 'Avery', 'Riley', 'Quinn', 'Drew'];
const SUR = ['Fernsby', 'Okafor', 'Lindqvist', 'Moreau', 'Tanaka', 'Haddad', 'Novak', 'Castillo', 'Brennan', 'Petrov'];

function mapStrings(x, fn) {
  if (typeof x === 'string') return fn(x);
  if (Array.isArray(x)) return x.map((v) => mapStrings(v, fn));
  if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, mapStrings(v, fn)]));
  return x;
}

function collect(x, keys, out = new Set()) {
  if (Array.isArray(x)) x.forEach((v) => collect(v, keys, out));
  else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) { if (keys.includes(k) && typeof v === 'string' && v.length > 1) out.add(v); collect(v, keys, out); }
  return out;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function replaceAll(history, mapping) {
  const pairs = [...mapping.entries()].sort((a, b) => b[0].length - a[0].length);
  if (!pairs.length) return history;
  const re = new RegExp(`\\b(${pairs.map(([k]) => esc(k)).join('|')})\\b`, 'g');
  const m = new Map(pairs);
  return mapStrings(history, (s) => s.replace(re, (k) => m.get(k)));
}

/** Passenger names replaced consistently everywhere (fields and free-text notes). */
export function renamePassengers(history, rand) {
  const mapping = new Map();
  const given = [...collect(history, ['givenName'])];
  const sur = [...collect(history, ['surname', 'surnameEnglish'])];
  // distinct new names: two passengers must never end up sharing a name
  const g0 = Math.floor(rand() * GIVEN.length);
  given.forEach((g, i) => mapping.set(g, GIVEN[(g0 + i) % GIVEN.length]));
  const s0 = Math.floor(rand() * SUR.length);
  sur.forEach((s, i) => mapping.set(s, SUR[(s0 + i) % SUR.length]));
  for (const k of [...mapping.keys()]) if (mapping.get(k) === k) mapping.delete(k);
  const out = replaceAll(history, mapping);
  // e-mail addresses often embed names; keep them consistent but anonymous
  return mapStrings(out, (s) => (/^[^@\s]+@[^@\s]+$/.test(s) ? s.replace(/^[^@]+/, 'traveller') : s));
}

/** Every machine timestamp moved by the same number of days, so durations and order are preserved. */
export function shiftDates(history, days) {
  const ms = days * 864e5;
  const iso = /\b(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?(Z|[+-]\d{2}:?\d{2})?\b/g;
  return mapStrings(history, (s) => s.replace(iso, (all, d, t, z) => {
    if (!t) {
      const nd = new Date(Date.parse(`${d}T00:00:00Z`) + ms);
      return Number.isNaN(nd.getTime()) ? all : nd.toISOString().slice(0, 10);
    }
    const parsed = Date.parse(`${d}${t}Z`);
    if (Number.isNaN(parsed)) return all;
    const shifted = new Date(parsed + ms).toISOString(); // naive shift of the wall-clock fields
    const frac = t.match(/\.\d+$/)?.[0] || t.match(/(\.\d+)/)?.[1];
    let body = shifted.slice(0, 10) + shifted.slice(10, 10 + t.length - (frac ? frac.length : 0));
    if (frac) body += frac;
    return body + (z || '');
  }));
}

/** New order id and ticket numbers: identifiers carry no experience signal. */
export function reidentify(history, rand) {
  const mapping = new Map();
  const oid = history.orderId;
  if (oid) mapping.set(oid, `EVAL_${Math.floor(rand() * 9e5 + 1e5)}`);
  for (const t of collect(history, ['ticketNumber'])) mapping.set(t, String(Math.floor(rand() * 9e12 + 1e12)));
  return replaceAll(history, mapping);
}

export const PERTURBATIONS = {
  rename: { label: 'Passenger names changed', apply: (h, rand) => renamePassengers(h, rand) },
  shift: { label: 'All dates shifted by 17 days', apply: (h) => shiftDates(h, 17) },
  reid: { label: 'Order id and ticket numbers changed', apply: (h, rand) => reidentify(h, rand) },
};
