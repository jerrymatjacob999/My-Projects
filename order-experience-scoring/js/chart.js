// Score waterfall: baseline -> each scoring event -> final score. Plain SVG, no dependencies.
// Positive/negative use a validated blue/red diverging pair; the sign is also in the label,
// so the meaning never depends on colour alone.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function waterfallSvg(result) {
  const steps = [{ kind: 'total', label: 'Base', value: result.baseline, from: 0, to: result.baseline, tip: `Baseline ${result.baseline}` }];
  let run = result.baseline;
  for (const e of result.events.filter((x) => x.impact)) {
    const from = run;
    run += e.impact;
    steps.push({ kind: e.impact > 0 ? 'pos' : 'neg', label: e.version != null ? `v${e.version}` : 'mem', value: e.impact, from, to: run, id: e.id, tip: `v${e.version ?? '–'} · ${e.title}\n${e.impact > 0 ? '+' : ''}${e.impact} points (running total ${Math.round(run * 10) / 10})` });
  }
  steps.push({ kind: 'total', label: 'Score', value: result.overallScore, from: 0, to: result.overallScore, tip: `Final score ${result.overallScore} (${result.band})` });

  const W = Math.max(520, steps.length * 46 + 60);
  const H = 230;
  const m = { t: 18, r: 10, b: 28, l: 34 };
  const lo = Math.min(0, ...steps.map((s) => Math.min(s.from, s.to)));
  const hi = Math.max(100, ...steps.map((s) => Math.max(s.from, s.to)));
  const y = (v) => m.t + (H - m.t - m.b) * (1 - (v - lo) / (hi - lo));
  const band = (W - m.l - m.r) / steps.length;
  const bw = Math.min(30, band - 8);
  let svg = `<svg class="waterfall" viewBox="0 0 ${W} ${H}" role="img" aria-label="Score waterfall from baseline ${result.baseline} to ${result.overallScore}">`;
  for (const g of [0, 25, 50, 75, 100]) {
    svg += `<line class="grid" x1="${m.l}" x2="${W - m.r}" y1="${y(g)}" y2="${y(g)}"/><text x="${m.l - 6}" y="${y(g) + 4}" text-anchor="end">${g}</text>`;
  }
  steps.forEach((s, i) => {
    const cx = m.l + band * i + band / 2;
    const top = y(Math.max(s.from, s.to));
    const h = Math.max(2, Math.abs(y(s.from) - y(s.to)));
    const fill = s.kind === 'pos' ? 'var(--pos)' : s.kind === 'neg' ? 'var(--neg)' : 'var(--neutral-bar)';
    // 4px rounded data-end, square at the anchor
    const r = Math.min(4, h / 2);
    const x0 = cx - bw / 2;
    const anchoredTop = s.kind === 'neg';
    const path = anchoredTop
      ? `M${x0},${top} h${bw} v${h - r} q0,${r} -${r},${r} h-${bw - 2 * r} q-${r},0 -${r},-${r} Z`
      : `M${x0},${top + h} v-${h - r} q0,-${r} ${r},-${r} h${bw - 2 * r} q${r},0 ${r},${r} v${h - r} Z`;
    svg += `<rect class="hit" x="${cx - band / 2}" y="${m.t}" width="${band}" height="${H - m.t - m.b}" fill="transparent" data-tip="${esc(s.tip)}" ${s.id ? `data-event="${esc(s.id)}"` : ''}/>`;
    svg += `<path class="bar" d="${path}" fill="${fill}" pointer-events="none"/>`;
    if (i < steps.length - 1 && s.kind !== 'total' || i === 0) {
      const nx = m.l + band * (i + 1) + band / 2 - bw / 2;
      svg += `<line x1="${x0 + bw}" x2="${nx}" y1="${y(s.to)}" y2="${y(s.to)}" stroke="#b7c3c8" stroke-dasharray="2 2"/>`;
    }
    const lbl = s.kind === 'total' ? `${Math.round(s.value)}` : `${s.value > 0 ? '+' : '−'}${Math.abs(s.value)}`;
    const ly = s.kind === 'neg' ? top + h + 13 : top - 5;
    svg += `<text class="val" x="${cx}" y="${ly}" text-anchor="middle" pointer-events="none">${lbl}</text>`;
    svg += `<text x="${cx}" y="${H - 9}" text-anchor="middle" pointer-events="none">${esc(s.label)}</text>`;
  });
  svg += `<line class="axis" x1="${m.l}" x2="${W - m.r}" y1="${y(0)}" y2="${y(0)}"/></svg>`;
  return svg;
}
