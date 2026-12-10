# SmoothPlay: smoother (60 fps) and sharper (upscaled) video, plus SoftDark dark mode

SmoothPlay does two things, and they work together:

- **Smoothing (fps):** 24/25/30 fps video becomes 60 fps by computing in-between frames.
- **Upscaling (resolution):** low-resolution video (720p or less) is upscaled, e.g. 480p → 960p.

When both are on, the video is upscaled first and then smoothed. Every option below
does both unless you turn one off.

---

## 1. Web videos (Brave and Safari)

### One-time setup
1. Open `brave://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked**, press **⌘⇧G**, paste
   `~/Library/Application Support/SmoothPlay/brave-extension` and choose it.
3. Pin the SmoothPlay icon to the toolbar.

### Use
Just play a video (YouTube etc.). SmoothPlay starts by itself.

| What you want | Popup setting |
|---|---|
| Smooth + sharper (default) | Mode: *Motion interpolation*, Upscale: *Quality (AI)* |
| Smooth only | Upscale: *Off* |
| Sharper only (no 60 fps) | Mode: *Off (upscale only)* |
| Lighter on battery | Upscale: *Fast (FSR)* |
| Everything off | Untick *SmoothPlay on*, or press **⌥⇧S** |

- Upscaling only kicks in for videos of **720p or less** shown larger than their size
  (e.g. full screen). They are upscaled **2×** (480p → 960p, 720p → 1440p).
- Videos that are already 60 fps are only upscaled, not smoothed.
- Tick *Show stats on video* to see what it is doing, e.g.
  `854×480 → 1708×960 (a4k_m)` and `24 fps → 60 fps`.
- Does not work on Netflix, Prime Video, Disney+ and other DRM sites.
- Videos served from another domain ("cross-origin video") are reloaded once
  automatically so SmoothPlay can read them; you may see a short rebuffer when
  it starts. If the popup still says "its server blocks frame access", that
  site can't be smoothed. Brave can fix more of these sites than Safari
  (Safari doesn't let extensions add the missing permission header).
- After an update, click the reload arrow on the SmoothPlay card in `brave://extensions`.

### Safari
Same extension, same popup and settings, packaged as the app
`~/Applications/SmoothPlay for Safari.app`.

One-time setup:
1. Safari → **Settings → Advanced** → tick **Show features for web developers**.
2. Safari → **Settings → Developer** → tick **Allow unsigned extensions**
   (asks for your password).
3. Safari → **Settings → Extensions** → tick **SmoothPlay**, then click
   **Edit Websites…** / allow it on **All Websites**.

Note: because the extension is built locally (not from the App Store), Safari
turns *Allow unsigned extensions* off every time Safari quits. After restarting
Safari, tick it again (step 2); the extension then comes back on by itself.

---

## 2. Local video files (Apple's ML models)

### In IINA
First, once: **IINA → Settings → Plugins → turn on SmoothPlay**.
Then open a video and use the **Plugin → SmoothPlay** menu:

| Menu item | Smooth (60 fps) | Upscale | Notes |
|---|---|---|---|
| Play Smooth (⌘⇧S) | ✓ | – | mpv-based, can seek |
| Play Smooth — High Quality (⌘⇧⌥S) | ✓ | – | slower, better motion |
| Play Smooth — Apple ML | ✓ | ✓ auto | can't seek; starts where you were |
| Play Upscaled — Apple ML | – | ✓ auto | can't seek |
| Convert to 60 fps File | ✓ | ✓ auto | saves `<name>.60fps.mkv` next to the original |
| Convert to Upscaled File | – | ✓ auto | saves `<name>.upscaled.mkv` |

"Auto" upscaling: **≤ 540p → 2×** (480p → 960p), **≤ 720p → 1.5×** (720p → 1080p),
anything bigger is left as it is. HDR files are smoothed but not upscaled.

### In Terminal
Play (smooth + upscale):

```bash
smooth-play ~/Movies/video.mp4
```

Start 30 minutes in (the player can't seek, so pick the start time here):

```bash
smooth-play ~/Movies/video.mp4 --start 1800
```

Upscale only, no smoothing:

```bash
smooth-play ~/Movies/video.mp4 --no-smooth
```

Smooth only, no upscaling:

```bash
smooth-play ~/Movies/video.mp4 --upscale off
```

Convert to a file (all audio tracks and subtitles are kept):

```bash
smooth-convert ~/Movies/video.mp4
```

Useful options for both commands:

| Option | Effect |
|---|---|
| `--upscale auto` / `2` / `1.5` / `off` | upscaling (default `auto`) |
| `--no-smooth` | upscale only, keep the original fps |
| `--max-height 1080` | shrink 4K first (much faster; `smooth-play` does this by default) |
| `--quality` | slower, slightly better smoothing |
| `--start SEC` | start at this time |
| `--duration SEC` | (`smooth-convert`) convert only this much |

### How fast is it (M2 MacBook Air)
- Playing 480p with upscale + smoothing: just faster than real time.
  If the Mac gets hot and falls behind, it briefly plays at the normal fps until
  it catches up.
- Converting: 1080p ≈ real time (a 2-hour film takes ~2 hours);
  4K with `--max-height 1080` about the same; upscale-only ≈ 8× faster than real time.

---

## 3. Dark mode for bright websites (SoftDark)

A separate extension that turns bright pages dark **without inverting** them:
white becomes a soft dark grey, text an easy-on-the-eyes off-white, and colours
keep their hue (a red header stays red, blue links stay blue, just adjusted).
Pages that are already dark are left alone.

### Setup
- **Brave:** `brave://extensions` → **Load unpacked** → ⌘⇧G →
  `~/Library/Application Support/SoftDark/dark-extension`
- **Safari:** the app `~/Applications/SoftDark for Safari.app` is already installed.
  Safari → **Settings → Extensions** → tick **SoftDark** → allow it on **All Websites**
  (same "Allow unsigned extensions" note as SmoothPlay).

### Use
It works by itself on every bright page. The popup has:

| Setting | Effect |
|---|---|
| *Dark mode for bright pages* | master on/off |
| *When*: Always / When macOS is in dark mode | follow the system appearance if you like |
| *Dim images slightly* | takes the glare off photos (on by default) |
| *Turn off for this site* | per-site exception (also **⌥⇧D**) |

The popup also shows what it did on the page, e.g. "dark theme on — 1003 rules"
or "page is already dark — left alone".

Limits: content inside some web components (shadow DOM) and inside images/PDF
viewers keeps its original colours.

---

## Which one looks better?
- For **web video**, the Brave extension's *Quality (AI)* upscaler was the best of
  everything tested.
- Apple's upscaler (local files) is very fast and cleans up blocky, compressed video,
  but brings back less detail.
- For smoothing, Apple's model (local files) is slightly better than the extension's.

## Where things are
- Programs: `~/.local/bin` (`smooth-play`, `smooth-convert`, `vt-smooth`, `vt-upscale`, `mpv-smooth`)
- Brave extension: `~/Library/Application Support/SmoothPlay/brave-extension`
- Safari extensions: `~/Applications/SmoothPlay for Safari.app`, `~/Applications/SoftDark for Safari.app` (rebuild with `safari/build.sh smoothplay|softdark`)
- SoftDark for Brave: `~/Library/Application Support/SoftDark/dark-extension`
- mpv settings: `~/.config/mpv` (SmoothPlay section in `mpv.conf` and `input.conf`)
