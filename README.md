# SmoothPlay

Smoother and sharper video on a Mac.

- **Smoothing:** 24/25/30 fps video is played at 60 fps (or your display's
  refresh rate). The in-between frames are computed from the motion between
  real frames.
- **Upscaling:** low-resolution video (720p or less) is upscaled, for example
  480p → 960p, before it is smoothed.

It works in three places, each with its own engine:

| Where | How you use it | Engine |
|---|---|---|
| **Web video in Brave** (or another Chromium browser) | browser extension, starts by itself | WebGPU, runs on the GPU |
| **Web video in Safari** | the same extension, packaged as a Safari app | the same WebGPU engine |
| **Video files in IINA** | *Plugin → SmoothPlay* menu | mpv + MVTools, or Apple's ML models (VideoToolbox) |
| **Video files from Terminal** | `mpv-smooth`, `smooth-play`, `smooth-convert` | the same as IINA |

There is also **SoftDark**, a separate extension that gives bright web pages a
soft dark theme without inverting their colours.

Built and tested on an M2 MacBook Air with macOS 27. Apple Silicon is needed
for the Apple ML tools.

---

## Contents

1. [Install](#1-install)
2. [Browser extension: Brave](#2-browser-extension-brave)
3. [Browser extension: Safari](#3-browser-extension-safari)
4. [IINA](#4-iina)
5. [Terminal commands](#5-terminal-commands)
6. [SoftDark (dark mode for websites)](#6-softdark-dark-mode-for-websites)
7. [How well it works](#7-how-well-it-works)
8. [How it works](#8-how-it-works)
9. [Project layout](#9-project-layout)

---

## 1. Install

You need [Homebrew](https://brew.sh) and Apple's command line tools
(`xcode-select --install`). Xcode itself is not needed.

```bash
git clone https://github.com/parag1604/smoothplay.git
```

```bash
cd smoothplay/smoothplay && ./install.sh
```

`install.sh` is safe to run again after any change. It:

- installs `mpv` (with VapourSynth) and build tools from Homebrew,
- builds [MVTools](https://github.com/dubhater/vapoursynth-mvtools) for Apple
  Silicon (cloned into `~/src/vapoursynth-mvtools`),
- builds the Apple ML tools and puts all commands in `~/.local/bin`
  (add it to your `PATH` if it isn't already),
- adds a `smooth` profile and keys to `~/.config/mpv/mpv.conf` and `input.conf`
  (inside a marked `smoothplay` block),
- installs the IINA plugin,
- copies the browser extensions to `~/Library/Application Support/SmoothPlay`
  and `~/Library/Application Support/SoftDark`,
- builds `SmoothPlay for Safari.app` and `SoftDark for Safari.app` in
  `~/Applications`.

---

## 2. Browser extension: Brave

### Set up (once)

1. Open `brave://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked**, press **⌘⇧G**, paste
   `~/Library/Application Support/SmoothPlay/brave-extension` and choose it.
3. Pin the SmoothPlay icon to the toolbar.

After an update (re-running `install.sh`), click the reload arrow on the
SmoothPlay card in `brave://extensions`.

### Use

Play a video. SmoothPlay picks the largest playing video on the page and starts
by itself. **⌥⇧S** turns it on and off.

The popup shows what it is doing (source frame rate, GPU time per frame) and
has these settings:

| Setting | What it does |
|---|---|
| **SmoothPlay on** | master switch (same as ⌥⇧S) |
| **Delay audio to match** | the picture is shown about one frame late (interpolation needs the next frame), so the sound is delayed by the same ~55 ms to keep lip-sync. Turn off if a site loses its sound. |
| **Show stats on video** | small overlay, e.g. `24 fps → 60 fps` and `854×480 → 1708×960 (a4k_m)` |
| **Mode** | *Motion interpolation* (default), *Frame blending*, *Off (upscale only)*, or *Debug: motion vectors* |
| **Upscale low-res video** | *Quality (AI)* (default, Anime4K CNN), *Fast (FSR)* (AMD FSR 1, lighter on battery), or *Off* |

Upscaling applies to videos of **720p or less** shown at least 1.3× larger than
their size (for example full screen). They are upscaled **2×** before smoothing.

### What it can't do

- **DRM video** (Netflix, Prime Video, Disney+…): the browser does not let
  extensions read protected frames, so these are left alone.
- **Video from another domain** whose server blocks access ("cross-origin"):
  SmoothPlay reloads the video once in a mode that allows access, resuming at
  the same spot (you may see a short rebuffer). If the server still refuses,
  the video is put back as it was and the popup says why.
- **Videos that are already ≥ 45 fps** are not smoothed (only upscaled, if that
  applies).
- **HDR** web video is shown in SDR while smoothing.

### Troubleshooting

- *WebGPU not available*: check `brave://gpu` for "WebGPU: Hardware
  accelerated". If it isn't, turn on `brave://flags/#enable-unsafe-webgpu`.
- Brave Shields with *Block fingerprinting: strict* can hide WebGPU on some
  sites. The standard setting works.

More detail: [`smoothplay/brave-extension/README.md`](smoothplay/brave-extension/README.md).

---

## 3. Browser extension: Safari

The same extension, wrapped as a Safari web extension app:
`~/Applications/SmoothPlay for Safari.app`. To rebuild it on its own:

```bash
smoothplay/safari/build.sh smoothplay
```

### Set up (once)

1. Safari → **Settings → Advanced** → tick **Show features for web developers**.
2. Safari → **Settings → Developer** → tick **Allow unsigned extensions**
   (asks for your password).
3. Safari → **Settings → Extensions** → tick **SmoothPlay**, then allow it on
   **All Websites**.

The app is built locally and signed only for your Mac, not by the App Store, so
**Safari turns *Allow unsigned extensions* off every time it quits**. After
restarting Safari, tick it again (step 2) and the extension comes back on.

### Use

Same popup, settings and ⌥⇧S shortcut as in Brave. One difference: for video
from another domain, Safari can only be fixed when the video server allows
access when asked (many do). Brave can also fix servers that don't.

---

## 4. IINA

### Set up (once)

`install.sh` copies the plugin into IINA. Then: **IINA → Settings → Plugins →
turn on SmoothPlay**.

### Use

Open a video, then use the **Plugin → SmoothPlay** menu:

| Menu item | Smooth (60 fps) | Upscale | Engine | Notes |
|---|---|---|---|---|
| **Play Smooth** (⌘⇧S) | ✓ | – | mpv + MVTools | opens in an mpv window at the current position; can seek |
| **Play Smooth — High Quality** (⌘⇧⌥S) | ✓ | – | mpv + MVTools | slower, better motion |
| **Play Smooth — Apple ML** | ✓ | ✓ auto | Apple VideoToolbox | can't seek; starts where you were |
| **Play Upscaled — Apple ML** | – | ✓ auto | Apple VideoToolbox | can't seek |
| **Convert to 60 fps File** | ✓ | ✓ auto | Apple VideoToolbox | saves `<name>.60fps.mkv` next to the original |
| **Convert to Upscaled File** | – | ✓ auto | Apple VideoToolbox | saves `<name>.upscaled.mkv` |

When you close the smooth player, IINA jumps to where you stopped.

**Auto upscaling:** ≤ 540p → 2× (480p → 960p), ≤ 720p → 1.5× (720p → 1080p),
anything larger is left as it is. HDR files are smoothed but not upscaled.

Converted files keep HDR10/HLG, every audio track (TrueHD/Atmos included) and
the subtitles.

---

## 5. Terminal commands

All are installed in `~/.local/bin`.

### `mpv-smooth`: mpv with real-time smoothing (MVTools)

```bash
mpv-smooth ~/Movies/video.mp4
```

In the player, **Ctrl+i** toggles smoothing and **Ctrl+Shift+i** switches to
high quality. Any mpv option works. 1080p plays in real time; 4K is processed
at 1080p, and a watchdog drops back to the original fps briefly if the Mac falls
behind.

### `smooth-play`: play with Apple's ML models

```bash
smooth-play ~/Movies/video.mp4
```

It is a one-way stream, so it can't seek: choose the start time up front.

```bash
smooth-play ~/Movies/video.mp4 --start 1800
```

### `smooth-convert`: write a 60 fps (and upscaled) file

```bash
smooth-convert ~/Movies/video.mp4
```

### Options for `smooth-play` and `smooth-convert`

| Option | Effect |
|---|---|
| `--upscale auto` / `2` / `1.5` / `off` | upscaling (default `auto`, see above) |
| `--no-smooth` | upscale only, keep the original frame rate |
| `--max-height 1080` | shrink 4K first; about 3× faster (`smooth-play` does this by default) |
| `--quality` | slower, slightly better smoothing |
| `--start SEC` | start at this time |
| `--duration SEC` | (`smooth-convert` only) convert only this much |

Speed on an M2 MacBook Air: converting 1080p runs at about real time (a 2-hour
film takes about 2 hours); upscale-only is about 8× faster than real time;
playing 480p with upscaling and smoothing is just faster than real time.

---

## 6. SoftDark (dark mode for websites)

A separate extension that turns bright pages dark **without inverting them**.
White becomes a soft dark grey, text becomes an off-white, and colours keep
their hue (a red header stays red, blue links stay blue). Pages that are already
dark are left alone.

**Brave:** `brave://extensions` → **Load unpacked** → ⌘⇧G →
`~/Library/Application Support/SoftDark/dark-extension`.

**Safari:** Settings → Extensions → tick **SoftDark** → allow it on All
Websites. The same *Allow unsigned extensions* note as SmoothPlay applies.

| Popup setting | Effect |
|---|---|
| *Dark mode for bright pages* | on/off |
| *When* | Always, or only when macOS is in dark mode |
| *Dim images slightly* | takes the glare off photos (on by default) |
| *Turn off for this site* | per-site exception, also **⌥⇧D** |

Content inside some web components (shadow DOM), images and PDF viewers keeps
its original colours. More detail:
[`smoothplay/dark-extension/README.md`](smoothplay/dark-extension/README.md).

---

## 7. How well it works

**Smoothing quality.** Real frame 1 was rebuilt from frames 0 and 2 and compared
with the real frame (6 clips from *Encanto*, PSNR, higher is better):

| Method | Average |
|---|---|
| Apple `VTFrameRateConversion` (IINA / Terminal, Apple ML) | 37.7 dB |
| SmoothPlay WebGPU engine (browser extension) | 37.1 dB |
| Apple low-latency interpolation | 36.4 dB |
| Plain frame blending | ≈ 30 dB |
| Frame repetition (no smoothing) | ≈ 28 dB |

Every path detects scene cuts and shows the nearest real frame there instead of
blending two different shots.

**Which to use:**

- For **web video**, the extension's *Quality (AI)* upscaler gave the best
  upscaling of everything tested.
- For **local files**, Apple's model smooths slightly better than the
  extension. Apple's upscaler is very fast and cleans up blocky compressed video,
  but restores less detail than Anime4K.

---

## 8. How it works

**Browser extension** (`smoothplay/brave-extension/`)

- `content.js` finds the largest playing video and places a WebGPU canvas
  exactly over it. It timestamps each real frame with
  `requestVideoFrameCallback`, keeps a smoothed media clock, and draws a frame
  on every display refresh. Sound is delayed through Web Audio to match the
  one-frame delay.
- `engine.js` estimates motion for each new frame: a 4-level brightness pyramid,
  8×8 block matching in both directions (coarse full search, then refinement
  down to quarter pixels), and vector smoothing. For each displayed frame it
  moves both neighbouring real frames along the motion to the right moment,
  weights them by how well they agree, and falls back to a cross-fade where
  nothing matches (things appearing or disappearing).
- `upscaler.js` contains the 2× upscalers as WebGPU shaders: AMD FSR 1 (MIT)
  and the Anime4K CNN x2 (M) network (MIT, bloc97). The Anime4K weights are
  converted from mpv shaders into `upscale-models.js` by `tools/mpv2wgsl.py`.

**Safari wrapper** (`smoothplay/safari/`): `build.sh` wraps the same extension
folder as a Safari web extension app with clang, without Xcode, signed ad hoc.

**mpv / IINA, MVTools path** (`smoothplay/mpv/`, `smoothplay/bin/mpv-smooth`):
a VapourSynth filter (`smooth.vpy`, `smooth-hq.vpy`) running MVTools on the CPU,
a watchdog script (`smooth-guard.lua`), and a script that reports the playback
position back to IINA (`report-pos.lua`).

**Apple ML path** (`smoothplay/videotoolbox/`):

- `vt-smooth` wraps `VTFrameRateConversion`, pipelined, with scene-cut
  detection and a real-time fallback. It costs about 45 ms per pair of frames
  at any resolution, which is just enough for 24 → 60 fps at 1080p.
- `vt-upscale` wraps `VTLowLatencySuperResolutionScaler`.
- `smooth-play` and `smooth-convert` connect these to ffmpeg/mpv.
- `vtbench` is a probe and benchmark tool.

**IINA plugin** (`smoothplay/iina/SmoothPlay.iinaplugin`): adds the menu items
and hands the current file and position to `mpv-smooth`, `smooth-play` or
`smooth-convert`.

---

## 9. Project layout

```
smoothplay/
  install.sh            installs everything (safe to re-run)
  instructions.md       short user guide
  brave-extension/      SmoothPlay browser extension (Brave and Safari)
    test/               test pages (player, quality, upscale, profiling)
  dark-extension/       SoftDark browser extension
  safari/               builds the Safari apps from the extension folders
  iina/                 IINA plugin
  mpv/, bin/            MVTools filter, mpv scripts, mpv-smooth launcher
  videotoolbox/         Apple ML tools (Objective-C) and their scripts
  tools/mpv2wgsl.py     converts mpv upscaler shaders to WebGPU
```

The test pages under `brave-extension/test/` expect video clips in
`brave-extension/test/media/`. These aren't in the repository: add your own
clips there to use them.
