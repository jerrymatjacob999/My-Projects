// Persistent memory: gated rules/exemplars, the feedback audit log and previous scoring runs.
// Browser: localStorage. Node/tests: in-memory. Memory can be exported to JSON and committed
// to the repo (memory/seed-memory.json) so learned behaviour is versioned and reviewable.

const KEY = 'oes.v1';

export function memoryBackend() {
  try {
    if (typeof localStorage !== 'undefined') {
      return { load: () => JSON.parse(localStorage.getItem(KEY) || 'null'), save: (d) => localStorage.setItem(KEY, JSON.stringify(d)) };
    }
  } catch { /* private mode etc. */ }
  let mem = null;
  return { load: () => mem, save: (d) => { mem = JSON.parse(JSON.stringify(d)); } };
}

export class Store {
  constructor(backend = memoryBackend()) {
    this.backend = backend;
    this.data = backend.load() || { memory: [], feedback: [], runs: {}, seq: 0, seeded: false };
  }
  save() { this.backend.save(this.data); }

  seed(seedDoc) {
    if (this.data.seeded) return false;
    for (const m of seedDoc?.memory || []) if (!this.data.memory.some((x) => x.id === m.id)) this.data.memory.push(m);
    this.data.seq = Math.max(this.data.seq, ...this.data.memory.map((m) => Number(String(m.id).replace(/\D/g, '')) || 0));
    this.data.seeded = true;
    this.save();
    return true;
  }

  nextId() { this.data.seq += 1; return `MEM-${String(this.data.seq).padStart(4, '0')}`; }
  get memory() { return this.data.memory; }
  activeMemory() { return this.data.memory.filter((m) => m.status === 'active'); }

  addMemory(item) {
    const m = { id: this.nextId(), status: 'active', createdAt: new Date().toISOString(), ...item };
    this.data.memory.push(m);
    this.save();
    return m;
  }
  updateMemory(id, patch) {
    const m = this.data.memory.find((x) => x.id === id);
    if (m) { Object.assign(m, patch, { updatedAt: new Date().toISOString() }); this.save(); }
    return m;
  }
  removeMemory(id) { this.data.memory = this.data.memory.filter((m) => m.id !== id); this.save(); }

  logFeedback(entry) { this.data.feedback.unshift(entry); this.save(); return entry; }
  updateFeedback(id, patch) { const f = this.data.feedback.find((x) => x.id === id); if (f) { Object.assign(f, patch); this.save(); } return f; }
  get feedback() { return this.data.feedback; }

  recordRun(result) {
    const list = (this.data.runs[result.orderId] ||= []);
    list.unshift({ ...result, events: result.events.map(({ id, version, type, title, impact, memoryApplied }) => ({ id, version, type, title, impact, memoryApplied })) });
    if (list.length > 10) list.length = 10;
    this.save();
  }
  runs(orderId) { return this.data.runs[orderId] || []; }
  previousRun(orderId) { return this.runs(orderId)[0]; }

  exportJson() {
    return JSON.stringify({ exportedAt: new Date().toISOString(), memory: this.data.memory, feedback: this.data.feedback }, null, 2);
  }
  importJson(text, { replace = false } = {}) {
    const doc = JSON.parse(text);
    if (!Array.isArray(doc.memory)) throw new Error('Not a memory export: missing "memory" array');
    if (replace) this.data.memory = [];
    for (const m of doc.memory) {
      const i = this.data.memory.findIndex((x) => x.id === m.id);
      if (i >= 0) this.data.memory[i] = m; else this.data.memory.push(m);
    }
    if (Array.isArray(doc.feedback)) for (const f of doc.feedback) if (!this.data.feedback.some((x) => x.id === f.id)) this.data.feedback.push(f);
    this.data.seq = Math.max(this.data.seq, ...this.data.memory.map((m) => Number(String(m.id).replace(/\D/g, '')) || 0));
    this.save();
    return doc.memory.length;
  }
  reset() { this.data = { memory: [], feedback: [], runs: {}, seq: 0, seeded: false }; this.save(); }
}
