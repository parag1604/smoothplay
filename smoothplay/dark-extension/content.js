// SoftDark content script: a soft, colour-preserving dark theme for bright pages.
//
// Instead of inverting the page, every colour in the page's own CSS (style
// sheets, inline styles, SVG/legacy colour attributes) is remapped in the OKLab
// colour space by its role:
//   background: light -> soft dark grey (lightness inverted into a narrow dark
//               range); colours that are already dark stay dark
//   text:       dark or light -> readable off-white; hue kept (blue links stay blue)
//   border:     -> subtle mid-dark lines
// The result is a style sheet with the same selectors (so :hover, media queries
// etc. keep working) and !important declarations, added after the page's CSS.
// Pages that are already dark are detected and left alone.
(() => {
  "use strict";
  if (globalThis.__softdarkLoaded) return;
  globalThis.__softdarkLoaded = true;

  const DEFAULTS = { enabled: true, when: "always", dimImages: true, disabledSites: [] };
  const hasChrome = typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id;
  const HOST = location.hostname;
  const isTop = window === window.top;
  let settings = { ...DEFAULTS };

  // ------------------------------------------------------------------ colour
  // Target lightness (OKLab L, 0 = black, 1 = white) of the dark theme.
  const T = {
    bgWhite: 0.235,   // what pure white backgrounds become (~#1d1f23)
    bgMid: 0.40,      // light backgrounds at L = 0.5 become this
    bgBlack: 0.13,    // pure black backgrounds become this (slightly darker than the page)
    fgMax: 0.87,      // black / white text becomes this off-white
    fgMin: 0.66,      // dimmest text (mid-grey sources)
    fgOnColor: 0.95,  // what white text becomes
    bdLight: 0.34,    // light borders become this
    bgChroma: 0.75,   // background saturation kept (softer)
    fgChromaMax: 0.16, // cap on text saturation (no neon)
    accentChroma: 0.11 // backgrounds at least this saturated are accents, kept vivid
  };
  const BG = "rgb(29, 31, 35)";       // T.bgWhite as sRGB
  const FG = "rgb(216, 218, 222)";    // T.fgMax-ish

  const ctx = (() => { try { return new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true }); }
    catch (_) { const c = document.createElement("canvas"); c.width = c.height = 1; return c.getContext("2d", { willReadFrequently: true }); } })();
  const parseCache = new Map();
  // Any CSS colour -> [r, g, b, a] (0-255, a 0-1), or null.
  function parseColor(str) {
    const key = str.trim().toLowerCase();
    if (parseCache.has(key)) return parseCache.get(key);
    let out = null;
    ctx.fillStyle = "#010203"; ctx.fillStyle = key; const a = ctx.fillStyle;
    ctx.fillStyle = "#040506"; ctx.fillStyle = key; const b = ctx.fillStyle;
    if (a === b) { // valid colour
      let m;
      if ((m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(a))) out = [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16), 1];
      else if ((m = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(a))) out = [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
      else { // other serialisations (e.g. oklch/color()): rasterise
        ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = key; ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data; out = [d[0], d[1], d[2], d[3] / 255];
      }
    }
    if (parseCache.size > 5000) parseCache.clear();
    parseCache.set(key, out);
    return out;
  }
  const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const gam = (c) => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
  function toLab([r, g, b]) {
    r = lin(r); g = lin(g); b = lin(b);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s];
  }
  function fromLab(L, A, B) {
    const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
    const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
    const s = (L - 0.0894841775 * A - 1.2914855480 * B) ** 3;
    return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s];
  }
  // LCh -> sRGB, reducing chroma until it fits the sRGB gamut.
  function lchToRgb(L, C, h) {
    for (let i = 0; i < 12; i++) {
      const rgb = fromLab(L, C * Math.cos(h), C * Math.sin(h));
      if (rgb.every((v) => v >= -0.001 && v <= 1.001) || C < 0.002) return rgb.map((v) => Math.round(Math.min(255, Math.max(0, gam(Math.min(1, Math.max(0, v)))))));
      C *= 0.8;
    }
    return [0, 0, 0];
  }
  const mapCache = new Map();
  function mapColor(rgba, role) {
    const key = role + rgba.join(",");
    let out = mapCache.get(key);
    if (out) return out;
    const [L, A, B] = toLab(rgba);
    let C = Math.hypot(A, B);
    const h = Math.atan2(B, A);
    let L2;
    if (role === "fg") {
      // Dark text -> bright; light text (e.g. on dark buttons) stays bright.
      // (White text was already light-on-colour in the original, e.g. on badges
      // and buttons, so it stays near-white to keep its contrast there.)
      L2 = L < 0.6 ? T.fgMax - L / 0.6 * (T.fgMax - T.fgMin) : T.fgMin + (L - 0.6) / 0.4 * (T.fgOnColor - T.fgMin);
      C = Math.min(C, T.fgChromaMax);
    } else if (role === "border") {
      L2 = L >= 0.5 ? T.bdLight + (1 - L) * 0.3 : 0.28 + L * 0.3;
      C *= T.bgChroma;
    } else if (role === "bg" && C >= T.accentChroma && L >= 0.5 && L <= 0.85) {
      // Vivid accent (notification dots, badges, primary buttons, tags): keep
      // it recognisably the same colour, just a little deeper so it does not glare
      // and light text on it stays readable.
      L2 = Math.min(Math.max(L * 0.8, 0.44), 0.52);
    } else { // bg, shadow
      L2 = L >= 0.5 ? T.bgWhite + (1 - L) / 0.5 * (T.bgMid - T.bgWhite) : T.bgBlack + L / 0.5 * (T.bgMid - T.bgBlack);
      C *= T.bgChroma;
    }
    const [r, g, b] = lchToRgb(L2, C, h);
    out = rgba[3] >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${+rgba[3].toFixed(3)})`;
    if (mapCache.size > 20000) mapCache.clear();
    mapCache.set(key, out);
    return out;
  }
  const lightness = (rgba) => toLab(rgba)[0];

  // ------------------------------------------------------- CSS value rewriting
  const KEEP = new Set(["transparent", "currentcolor", "inherit", "initial", "unset", "revert", "revert-layer", "none", "auto"]);
  const COLOR_FN = /^(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)$/i;
  const ROLES = ["bg", "fg", "border"];
  const varName = (name, role) => `--sd-${role}${name}`;
  let colorVars = new Set(); // custom properties whose value contains a colour

  // Index of the parenthesis closing the one at s[i] (s[i] === "(").
  function closeParen(s, i) {
    let d = 0;
    for (; i < s.length; i++) { if (s[i] === "(") d++; else if (s[i] === ")" && --d === 0) return i; }
    return s.length - 1;
  }

  // Rewrites all colours in a CSS value for a role. Returns null if unchanged.
  function transformValue(v, role) {
    let out = "", i = 0, changed = false;
    while (i < v.length) {
      const c = v[i];
      if (c === "#") {
        const m = /^#[0-9a-fA-F]{3,8}\b/.exec(v.slice(i));
        if (m) { const p = parseColor(m[0]); if (p) { out += mapColor(p, role); changed = true; i += m[0].length; continue; } }
        out += c; i++; continue;
      }
      if (/[a-zA-Z_-]/.test(c) && (i === 0 || !/[\w-]/.test(v[i - 1]))) {
        const m = /^-?-?[a-zA-Z_][\w-]*/.exec(v.slice(i));
        if (!m) { out += c; i++; continue; } // e.g. "-0.5px"
        const word = m[0];
        const after = i + word.length;
        if (v[after] === "(") {
          const end = closeParen(v, after);
          const lw = word.toLowerCase();
          if (lw === "url") { out += v.slice(i, end + 1); i = end + 1; continue; }
          if (lw === "var") {
            const inner = v.slice(after + 1, end);
            const vm = /^\s*(--[\w-]+)\s*(?:,([\s\S]*))?$/.exec(inner);
            if (vm) {
              const name = colorVars.has(vm[1]) ? varName(vm[1], role) : vm[1];
              let fb = vm[2];
              if (fb !== undefined) { const t = transformValue(fb, role); if (t !== null) { fb = t; changed = true; } }
              if (name !== vm[1]) changed = true;
              out += `var(${name}${fb !== undefined ? "," + fb : ""})`;
              i = end + 1; continue;
            }
          }
          if (COLOR_FN.test(lw) && !/var\(/i.test(v.slice(after, end))) {
            const p = parseColor(v.slice(i, end + 1));
            if (p) { out += mapColor(p, role); changed = true; i = end + 1; continue; }
          }
          out += word + "("; i = after + 1; continue; // other function: copy name, scan inside
        }
        if (!word.startsWith("-") && !KEEP.has(word.toLowerCase())) {
          const p = parseColor(word);
          if (p) { out += mapColor(p, role); changed = true; i = after; continue; }
        }
        out += word; i = after; continue;
      }
      out += c; i++;
    }
    return changed ? out : null;
  }

  // Does a custom property value contain a colour (directly or via a colour var)?
  function hasColor(v) {
    if (/#[0-9a-fA-F]{3,8}\b|\b(rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/i.test(v)) return true;
    for (const m of v.matchAll(/var\(\s*(--[\w-]+)/g)) if (colorVars.has(m[1])) return true;
    const words = v.match(/(?<![\w#-])[a-zA-Z]+(?![\w(-])/g);
    return !!(words && words.some((w) => !KEEP.has(w.toLowerCase()) && parseColor(w)));
  }

  // Longhand property -> role. Shorthands are only needed when they contain var().
  const PROP_ROLE = {
    "background-color": "bg", "background-image": "bg", "box-shadow": "bg", "text-shadow": "bg",
    "color": "fg", "-webkit-text-fill-color": "fg", "caret-color": "fg", "text-decoration-color": "fg",
    "text-emphasis-color": "fg", "fill": "fg", "stroke": "fg", "-webkit-text-stroke-color": "fg",
    "outline-color": "border", "column-rule-color": "border",
  };
  for (const s of ["top", "right", "bottom", "left", "block-start", "block-end", "inline-start", "inline-end"]) PROP_ROLE[`border-${s}-color`] = "border";
  const SHORTHAND_ROLE = {
    background: "bg", border: "border", "border-color": "border", "border-top": "border", "border-right": "border",
    "border-bottom": "border", "border-left": "border", "border-block": "border", "border-inline": "border",
    "border-block-start": "border", "border-block-end": "border", "border-inline-start": "border", "border-inline-end": "border",
    outline: "border", "column-rule": "border", "text-decoration": "fg",
  };

  // Declarations of one CSSStyleDeclaration rewritten for the dark theme.
  function transformDecls(style) {
    const out = [];
    const seen = new Set();
    for (let i = 0; i < style.length; i++) {
      const name = style[i];
      if (seen.has(name)) continue;
      seen.add(name);
      const value = style.getPropertyValue(name);
      if (!value) continue;
      if (name.startsWith("--")) {
        if (!colorVars.has(name)) continue;
        for (const r of ROLES) {
          let t = null;
          try { t = transformValue(value, r); } catch (_) { /* keep value */ }
          out.push(`${varName(name, r)}:${t === null ? value : t} !important`);
        }
        continue;
      }
      const role = PROP_ROLE[name];
      if (!role || /url\(/i.test(value)) continue;
      let t = null;
      try { t = transformValue(value, role); } catch (_) { /* leave this declaration alone */ }
      if (t !== null) out.push(`${name}:${t} !important`);
    }
    for (const sh in SHORTHAND_ROLE) {
      const value = style.getPropertyValue(sh);
      if (!value || !/var\(/i.test(value) || /url\(/i.test(value)) continue;
      let t = null;
      try { t = transformValue(value, SHORTHAND_ROLE[sh]); } catch (_) { /* skip */ }
      if (t !== null) out.push(`${sh}:${t} !important`);
    }
    return out;
  }

  // ------------------------------------------------------ style sheet walking
  const fetched = new Map(); // href -> CSSStyleSheet | "pending" | null
  let pendingFetches = 0;

  function rulesOf(sheet) {
    try { return sheet.cssRules; } catch (_) { /* cross-origin */ }
    const href = sheet.href;
    if (!href) return null;
    const f = fetched.get(href);
    if (f && f !== "pending") return f.cssRules;
    if (f === undefined && hasChrome) {
      fetched.set(href, "pending");
      pendingFetches++;
      chrome.runtime.sendMessage({ type: "softdark-fetch-css", url: href }, (resp) => {
        pendingFetches--;
        let s = null;
        if (resp && resp.text) {
          try { s = new CSSStyleSheet(); s.replaceSync(resp.text.replace(/@import[^;]+;/g, "")); } catch (_) { s = null; }
        }
        fetched.set(href, s);
        if (s) scheduleRebuild();
      });
    }
    return null;
  }

  const walk = (rules) => rules || [];

  function collectVars(rules, defs) {
    for (const r of walk(rules)) {
      if (r.style) for (let i = 0; i < r.style.length; i++) {
        const n = r.style[i];
        if (n.startsWith("--")) { (defs.get(n) || defs.set(n, []).get(n)).push(r.style.getPropertyValue(n)); }
      }
      if (r.cssRules) collectVars(r.cssRules, defs);
      if (r.styleSheet) collectVars(rulesOf(r.styleSheet), defs);
    }
  }

  function emitRules(rules, out) {
    for (const r of walk(rules)) {
      if (r.selectorText !== undefined) { // style rule (possibly with nested rules)
        const decls = transformDecls(r.style);
        let nested = [];
        if (r.cssRules && r.cssRules.length) emitRules(r.cssRules, nested);
        if (decls.length || nested.length) out.push(`${r.selectorText}{${decls.join(";")}${nested.length ? ";" + nested.join("") : ""}}`);
      } else if (r.styleSheet) { // @import
        try { if (r.media && r.media.mediaText && !matchMedia(r.media.mediaText).matches) continue; } catch (_) { /* ignore */ }
        emitRules(rulesOf(r.styleSheet), out);
      } else if (r.cssRules) { // grouping rules
        const inner = [];
        emitRules(r.cssRules, inner);
        if (!inner.length) continue;
        const ct = r.conditionText || (r.media && r.media.mediaText);
        if (typeof CSSMediaRule !== "undefined" && r instanceof CSSMediaRule) out.push(`@media ${ct}{${inner.join("")}}`);
        else if (typeof CSSSupportsRule !== "undefined" && r instanceof CSSSupportsRule) out.push(`@supports ${ct}{${inner.join("")}}`);
        else if (typeof CSSContainerRule !== "undefined" && r instanceof CSSContainerRule) out.push(`@container ${ct}{${inner.join("")}}`);
        else if (r.constructor && /Layer|Scope|Starting/.test(r.constructor.name)) out.push(inner.join("")); // flatten
      }
    }
  }

  function ourSheet(sheet) { return sheet.ownerNode && sheet.ownerNode.id && sheet.ownerNode.id.startsWith("softdark-"); }

  function buildCSS() {
    const sheets = [...document.styleSheets, ...(document.adoptedStyleSheets || [])].filter((s) => !ourSheet(s) && !s.disabled);
    // Pass 1: which custom properties hold colours (iterate for var-to-var chains).
    const defs = new Map();
    for (const s of sheets) {
      try { if (s.media && s.media.mediaText && !matchMedia(s.media.mediaText).matches) continue; } catch (_) { /* ignore */ }
      collectVars(rulesOf(s), defs);
    }
    colorVars = new Set();
    for (let pass = 0; pass < 4; pass++) {
      let grew = false;
      for (const [n, vals] of defs) if (!colorVars.has(n) && vals.some(hasColor)) { colorVars.add(n); grew = true; }
      if (!grew) break;
    }
    // Pass 2: rewritten rules, in the page's order.
    const out = [];
    for (const s of sheets) {
      try { if (s.media && s.media.mediaText && !matchMedia(s.media.mediaText).matches) continue; } catch (_) { /* ignore */ }
      emitRules(rulesOf(s), out);
    }
    return out.join("\n");
  }

  function baseCSS() {
    // Zero-specificity, normal-priority defaults: they only replace the browser's
    // built-in colours (e.g. default link blue), never the page's own rules.
    return `html{background-color:${BG} !important;color:${FG} !important;color-scheme:dark !important}
:where(input,textarea,select,button){color-scheme:dark}
:where(a:link){color:rgb(124,172,248)}:where(a:visited){color:rgb(184,150,240)}
:where(mark){background-color:rgb(92,80,24);color:${FG}}
::placeholder{color:rgb(130,134,140) !important}
${settings.dimImages ? "img,picture>img,svg image,[style*='background-image']{filter:brightness(.88) contrast(1.05)}" : ""}`;
  }

  // ------------------------------------------------------------ inline styles
  const inlineOrig = new WeakMap(); // element -> original style attribute (or null)
  const inlineMine = new WeakMap(); // element -> style attribute we wrote
  const touched = new Set();

  function processInline(el) {
    if (el.nodeType !== 1 || el.id === "softdark-base" || el.id === "softdark-theme") return;
    const attr = el.getAttribute("style");
    if (inlineMine.get(el) === attr && attr !== null) return; // our own write
    const st = el.style;
    if (!st) return;
    const legacy = [];
    if (el.hasAttribute("bgcolor")) legacy.push(["background-color", el.getAttribute("bgcolor"), "bg"]);
    if (el.tagName === "FONT" && el.hasAttribute("color")) legacy.push(["color", el.getAttribute("color"), "fg"]);
    if (el instanceof SVGElement) {
      for (const a of ["fill", "stroke"]) if (el.hasAttribute(a)) legacy.push([a, el.getAttribute(a), "fg"]);
    }
    if (!attr && !legacy.length) return;
    if (!inlineOrig.has(el)) inlineOrig.set(el, attr);
    else if (attr !== inlineMine.get(el)) inlineOrig.set(el, attr); // page changed it
    // Rebuild from the page's version of the style attribute.
    const orig = inlineOrig.get(el);
    const tmp = document.createElement("div").style;
    tmp.cssText = orig || "";
    const decls = transformDecls(tmp);
    for (const [p, v, role] of legacy) {
      if (!tmp.getPropertyValue(p)) { const t = transformValue(v, role); if (t !== null) decls.push(`${p}:${t} !important`); }
    }
    if (!decls.length) return;
    const css = (orig ? orig.replace(/;?\s*$/, ";") : "") + decls.join(";");
    el.setAttribute("style", css);
    inlineMine.set(el, el.getAttribute("style"));
    touched.add(new WeakRef(el));
  }
  const INLINE_SEL = "[style],[bgcolor],font[color],svg [fill],svg [stroke]";
  function processTree(root) {
    if (root.nodeType !== 1) return;
    if (root.matches(INLINE_SEL)) processInline(root);
    for (const el of root.querySelectorAll(INLINE_SEL)) processInline(el);
  }
  function restoreInline() {
    for (const ref of touched) {
      const el = ref.deref();
      if (!el || !inlineOrig.has(el)) continue;
      if (el.getAttribute("style") === inlineMine.get(el)) {
        const o = inlineOrig.get(el);
        if (o === null) el.removeAttribute("style"); else el.setAttribute("style", o);
      }
      inlineOrig.delete(el); inlineMine.delete(el);
    }
    touched.clear();
  }

  // ---------------------------------------------------------------- detection
  // Average OKLab lightness of what is visible, with our styles switched off.
  function measurePageLightness() {
    const ours = [...document.querySelectorAll("style[id^='softdark-']")];
    ours.forEach((s) => { s.disabled = true; });
    try {
      const w = innerWidth, h = innerHeight;
      const vals = [];
      const bgOf = (el) => {
        for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
          const cs = getComputedStyle(e);
          const c = parseColor(cs.backgroundColor);
          if (c && c[3] > 0.5) return c;
          if (cs.backgroundImage && cs.backgroundImage !== "none" && e !== document.documentElement) return null; // unknown
        }
        // Nothing painted: the canvas, which takes the body's background when
        // <html> has none (CSS background propagation), else the default.
        if (document.body) {
          const b = parseColor(getComputedStyle(document.body).backgroundColor);
          if (b && b[3] > 0.5) return b;
        }
        const cs = getComputedStyle(document.documentElement);
        const dark = /dark/.test(cs.colorScheme) && matchMedia("(prefers-color-scheme: dark)").matches;
        return dark ? [18, 18, 18, 1] : [255, 255, 255, 1];
      };
      for (const fx of [0.2, 0.5, 0.8]) for (const fy of [0.15, 0.5, 0.85]) {
        const el = document.elementFromPoint(w * fx, h * fy);
        if (!el) continue;
        const c = bgOf(el);
        if (c) vals.push(lightness(c));
      }
      if (!vals.length) { const c = bgOf(document.body || document.documentElement); vals.push(lightness(c)); }
      return vals.reduce((a, b) => a + b, 0) / vals.length;
    } finally {
      ours.forEach((s) => { s.disabled = false; });
    }
  }

  // -------------------------------------------------------------- application
  let state = "off";          // off | provisional | dark | native-dark | disabled
  let themeStyle = null, baseStyle = null, observer = null, pollTimer = 0, rebuildTimer = 0, lastSig = "";

  function styleEl(id) {
    let s = document.getElementById(id);
    if (!s) { s = document.createElement("style"); s.id = id; }
    // Keep our sheets last so equal-priority !important rules win.
    const parent = document.head || document.documentElement;
    if (s.parentNode !== parent || s !== parent.lastElementChild) parent.appendChild(s);
    return s;
  }

  function wanted() {
    if (!settings.enabled) return false;
    if (settings.disabledSites.includes(HOST)) return false;
    if (settings.when === "system" && !matchMedia("(prefers-color-scheme: dark)").matches) return false;
    return true;
  }

  function sheetSignature() {
    let sig = "";
    for (const s of document.styleSheets) {
      if (ourSheet(s)) continue;
      let n = -1;
      try { n = s.cssRules.length; } catch (_) { n = fetched.get(s.href) && fetched.get(s.href) !== "pending" ? -2 : -1; }
      sig += (s.href || "i") + ":" + n + (s.disabled ? "d" : "") + "|";
    }
    if (document.adoptedStyleSheets) for (const s of document.adoptedStyleSheets) sig += "a" + s.cssRules.length + "|";
    return sig;
  }

  function rebuild() {
    rebuildTimer = 0;
    if (state !== "dark") return;
    const t0 = performance.now();
    lastSig = sheetSignature();
    let css = "";
    try { css = buildCSS(); } catch (e) { console.warn("[SoftDark] theme build failed:", e); }
    styleEl("softdark-theme").textContent = css;
    styleEl("softdark-base").textContent = baseCSS();
    stats.buildMs = Math.round(performance.now() - t0);
    const th = document.getElementById("softdark-theme");
    stats.rules = th && th.sheet ? th.sheet.cssRules.length : 0;
  }
  function scheduleRebuild(delay = 150) {
    if (state !== "dark" || rebuildTimer) return;
    rebuildTimer = setTimeout(rebuild, delay);
  }

  function applyProvisional() {
    if (state !== "off") return;
    baseStyle = styleEl("softdark-base");
    baseStyle.textContent = `html{background-color:${BG} !important;color-scheme:dark}`;
    state = "provisional";
  }

  function applyDark() {
    state = "dark";
    themeStyle = styleEl("softdark-theme");
    baseStyle = styleEl("softdark-base");
    rebuild();
    processTree(document.documentElement);
    if (!observer) {
      observer = new MutationObserver(onMutations);
      observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true,
        attributeFilter: ["style", "bgcolor", "fill", "stroke", "color", "media", "disabled", "href"] });
    }
    // CSS-in-JS libraries add rules with insertRule(), which no observer sees.
    if (!pollTimer) pollTimer = setInterval(() => { if (sheetSignature() !== lastSig) scheduleRebuild(0); }, 1000);
  }

  function remove(newState) {
    if (observer) { observer.disconnect(); observer = null; }
    clearInterval(pollTimer); pollTimer = 0;
    clearTimeout(rebuildTimer); rebuildTimer = 0;
    for (const id of ["softdark-theme", "softdark-base"]) { const s = document.getElementById(id); if (s) s.remove(); }
    themeStyle = baseStyle = null;
    restoreInline();
    state = newState;
  }

  function onMutations(records) {
    let sheetsChanged = false;
    for (const r of records) {
      if (r.type === "childList") {
        for (const n of r.addedNodes) {
          if (n.nodeType !== 1) continue;
          if (n.id && n.id.startsWith("softdark-")) continue;
          if (n.tagName === "STYLE" || (n.tagName === "LINK" && /stylesheet/i.test(n.rel))) {
            sheetsChanged = true;
            if (n.tagName === "LINK") n.addEventListener("load", () => scheduleRebuild(0), { once: true });
          } else processTree(n);
        }
        for (const n of r.removedNodes) if (n.tagName === "STYLE" || n.tagName === "LINK") sheetsChanged = true;
        if (r.target.tagName === "STYLE" && !(r.target.id || "").startsWith("softdark-")) sheetsChanged = true;
      } else if (r.type === "attributes") {
        const t = r.target;
        if (t.tagName === "STYLE" || t.tagName === "LINK") { sheetsChanged = true; continue; }
        processInline(t);
      }
    }
    if (sheetsChanged) scheduleRebuild();
  }

  const stats = { buildMs: 0, rules: 0, pageL: null };

  function evaluate() {
    if (!wanted()) { if (state !== "disabled") remove("disabled"); return; }
    if (state === "disabled") state = "off";
    if (state === "off") applyProvisional();
    if (!document.body) return; // wait for DOMContentLoaded
    if (state === "provisional" || state === "native-dark") {
      const L = measurePageLightness();
      stats.pageL = +L.toFixed(3);
      if (L > 0.6) { if (state === "native-dark") state = "off"; applyDark(); }
      else { remove("native-dark"); }
    }
  }

  // Re-check later: many pages render their real content after load.
  function recheck() {
    if (!wanted() || state !== "native-dark") return;
    evaluate();
  }

  // ------------------------------------------------------------------ startup
  applyProvisional();
  const onReady = () => { evaluate(); setTimeout(recheck, 1500); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", onReady, { once: true });
  else onReady();
  addEventListener("load", () => setTimeout(recheck, 300), { once: true });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { if (settings.when === "system") { remove("off"); evaluate(); } });

  function applySettings(s) {
    const prevDim = settings.dimImages;
    settings = { ...DEFAULTS, ...s };
    if (!wanted()) { remove("disabled"); return; }
    if (state === "disabled") { state = "off"; evaluate(); }
    else if (state === "dark" && prevDim !== settings.dimImages) rebuild();
  }

  if (hasChrome) {
    chrome.storage.sync.get(DEFAULTS, applySettings);
    chrome.storage.onChanged.addListener((ch) => {
      const s = { ...settings };
      for (const k in ch) s[k] = ch[k].newValue;
      applySettings(s);
    });
    if (isTop) chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
      if (msg && msg.type === "softdark-status") reply({ state, host: HOST, ...stats });
    });
  }

  // For the local test pages.
  globalThis.__softdark = { get state() { return state; }, stats, settings: () => settings,
    set: (o) => applySettings({ ...settings, ...o }), rebuild, mapColor, parseColor, measurePageLightness };
})();
