# SoftDark

A soft, colour-preserving dark mode for bright web pages, for Brave (and other
Chromium browsers) and Safari. No colour inversion.

## How it works

`content.js` reads the page's own CSS (all style sheets, including cross-origin
ones fetched by `background.js`, plus inline styles, SVG `fill`/`stroke` and old
`bgcolor`/`<font color>` attributes) and writes a second style sheet with the
same selectors, where every colour is remapped in the OKLab colour space by its
role:

| Role | Mapping |
|---|---|
| background | light → soft dark grey (white → `#1d1f23`); already-dark colours stay dark; saturation reduced 25% |
| vivid accent (saturated, bright: notification dots, badges, buttons) | kept the same colour, slightly deeper (L 0.44–0.52) |
| text | dark → off-white (L 0.66–0.87); white text (on badges/buttons) → near-white 0.95; hue kept, saturation capped (no neon) |
| border | → subtle mid-dark lines |

CSS variables get role-specific twins (`--sd-bg--x`, `--sd-fg--x`, `--sd-border--x`)
so a variable used for both a background and a text colour is mapped correctly
in each place. Because selectors are kept, `:hover`, media queries and
container queries keep working. New content, new style sheets and CSS-in-JS
rules (`insertRule`) are picked up as the page changes.

Before applying, it measures the page's visible background (9 sample points);
pages that are already dark (brightness ≤ 60%) are left alone.

## Results

| Page | Rules rewritten | Text ≥ 4.5:1 contrast | Median contrast (original → dark) |
|---|---|---|---|
| openreview.net home (live) | 1003 (48 ms) | all | 6.1 → 6.3 |
| OpenReview venue page (static copy) | 959 (24 ms) | all | 5.2 → 6.0 |
| `test/features.html` (variables, gradients, inline, SVG, forms, late CSS-in-JS) | 19 | all 28 | → 8.2 |
| `test/dark.html` (already dark) | left alone | — | — |

## Files

- `content.js` — the engine; `background.js` — cross-origin CSS fetch, ⌥⇧D toggle;
  `popup.*` — settings.
- `test/` — `features.html`, `dark.html`, `contrast.js` (WCAG contrast check),
  `sites/` (saved OpenReview pages).
