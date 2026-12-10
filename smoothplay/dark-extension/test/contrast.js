// Measures text contrast (WCAG ratio) for every visible text element against
// its effective background. Used by the SoftDark test pages.
window.sdContrast = function () {
  const P = (s) => { const m = s.match(/[\d.]+/g); return m ? m.map(Number) : null; };
  const lum = ([r, g, b]) => { const f = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
  const blend = (top, bot) => { const a = top[3] === undefined ? 1 : top[3]; return [0, 1, 2].map((i) => top[i] * a + bot[i] * (1 - a)); };
  const bgOf = (el) => {
    const stack = [];
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const c = P(getComputedStyle(e).backgroundColor);
      if (c && (c[3] === undefined || c[3] > 0)) { stack.push(c); if (c[3] === undefined || c[3] >= 1) break; }
    }
    let base = /dark/.test(getComputedStyle(document.documentElement).colorScheme) ? [18, 18, 18] : [255, 255, 255];
    for (let i = stack.length - 1; i >= 0; i--) base = blend(stack[i], base);
    return base;
  };
  const res = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const seen = new Set();
  while (walker.nextNode()) {
    const t = walker.currentNode; const el = t.parentElement;
    if (!el || seen.has(el) || !t.textContent.trim()) continue;
    seen.add(el);
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || +cs.opacity === 0) continue;
    const fg = P(cs.color); const bg = bgOf(el);
    const L1 = lum(blend(fg, bg)), L2 = lum(bg);
    const cr = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
    res.push({ cr, txt: t.textContent.trim().slice(0, 40), fg: cs.color, bg: `rgb(${bg.map(Math.round)})`, bgL: L2 });
  }
  res.sort((a, b) => a.cr - b.cr);
  const n = res.length;
  return { n, below3: res.filter((r) => r.cr < 3).length, below45: res.filter((r) => r.cr < 4.5).length,
    median: n ? +res[n >> 1].cr.toFixed(1) : 0, brightBg: res.filter((r) => r.bgL > 0.4).length, worst: res.slice(0, 6).map((r) => ({ ...r, cr: +r.cr.toFixed(2) })) };
};
