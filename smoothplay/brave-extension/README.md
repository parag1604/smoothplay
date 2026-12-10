# SmoothPlay for Brave (and other Chromium browsers)

Real-time motion interpolation for web video. 24/25/30 fps videos are drawn at
your display's refresh rate with in-between frames computed on the GPU (WebGPU).
Low-resolution video (720p or less, shown larger than its size) is also
upscaled 2× on the GPU first.

## Install

1. Run `install.sh` from the SmoothPlay folder once. It copies the extension to
   `~/Library/Application Support/SmoothPlay/brave-extension`.
2. Open `brave://extensions`, turn on **Developer mode** (top right).
3. Click **Load unpacked**, press **⌘⇧G**, paste
   `~/Library/Application Support/SmoothPlay/brave-extension`, and choose it.
4. Pin the SmoothPlay icon if you want quick access to the popup.

After updating the files, click the reload arrow on the extension's card.

## Use

- Play any video; smoothing starts automatically on the largest playing video.
- **⌥⇧S** toggles smoothing on/off (change it at `brave://extensions/shortcuts`).
- The popup shows the state, source frame rate and GPU cost, and has options:
  - *Delay audio to match*: the picture is one source frame (+1 refresh) late,
    because interpolation needs the next frame; this delays the sound by the
    same ~55 ms through Web Audio so lip-sync stays right.
  - *Show stats on video*: small overlay with source/output fps.
  - *Mode*: motion interpolation, plain frame blending, *Off (upscale only)*,
    or a debug view of the motion vectors.
  - *Upscale low-res video*: **Quality (AI)** (default, Anime4K CNN), **Fast
    (FSR)** (AMD FidelityFX FSR 1) or Off. Applies to videos of 720p or less
    shown at least 1.3× larger than their size; they are upscaled 2×
    (480p → 960p, 720p → 1440p) before smoothing. 60 fps sources get upscaling
    only. The popup and stats overlay show e.g. `854×480 → 1708×960`.

## What it does not do

- **DRM video** (Netflix, Prime Video, Disney+, Hotstar…): the browser does not
  let pages read protected frames. The extension leaves these alone.
- **Cross-origin video** (video file served from another domain, e.g. a CDN,
  without CORS): the extension reloads that video once in CORS mode, resuming
  at the same position, and adds the `Access-Control-Allow-Origin` header to
  that server's responses for the browser session (declarativeNetRequest; this
  is why it asks to read and change site data). If the server still refuses
  (for example it needs cookies), the video is restored exactly as it was and
  the popup says why smoothing is off for it. Test: `test/xorigin.html` with
  `test/tools/rangeserver.py`.
  **Safari:** the CORS reload works, but Safari accepts the header rule without
  applying it to responses, so only video servers that allow CORS when asked
  (many CDNs do) can be fixed there; Brave also fixes servers that don't.
- Sources that are already ≥ 45 fps on screen (60 fps videos, or 24 fps at 2×
  speed) are not smoothed (only upscaled, if that applies).
- HDR videos are shown in SDR while smoothing (WebGPU canvas is 8-bit sRGB).

## Troubleshooting

- Stats say *WebGPU not available*: check `brave://gpu` for "WebGPU: Hardware
  accelerated". If it is disabled, enable `brave://flags/#enable-unsafe-webgpu`.
- Brave Shields "Block fingerprinting: strict" can hide WebGPU on some sites;
  the default (standard) setting works.
- No sound after enabling: turn off *Delay audio to match* and reload the page
  (some sites route audio through their own Web Audio graph).

## How it works

`engine.js` — per source frame: upload to a GPU texture, build a 4-level luma
pyramid, hierarchical 8×8 block matching in both directions (full search at
the coarsest level, ±2 refinement and quarter-pixel search at the finest),
3×3 vector-median smoothing, and a scene-change statistic. Per display frame:
warp both neighbouring frames along the motion field to time *t*, weight the
two candidates by how well they agree, blend towards a plain cross-fade where
nothing matches (occlusions), and show the nearest frame across scene cuts.

`content.js` — finds the video, places a canvas over it (below the player's
controls), timestamps frames with `requestVideoFrameCallback`, keeps a
smoothed media clock, and renders at `requestAnimationFrame` rate.

`upscaler.js` — 2× upscalers as WebGPU compute shaders: FSR 1 (EASU edge-
adaptive upscale + RCAS sharpening, ported from AMD's MIT-licensed
`ffx_fsr1.h`) and the Anime4K CNN x2 (M) network (MIT, bloc97), whose weights
are converted from the mpv shader into `upscale-models.js` by
`tools/mpv2wgsl.py`. The upscaled frame replaces the source frame, so motion
search and interpolation run on it unchanged.

### Upscaling results (M2 MacBook Air)

960×540 frames upscaled 2× and compared with the real 1920×1080 frames
(`test/upscale.html`; luma PSNR, higher is better). "Clean" = plain
downscale; "web" = also compressed with x264 CRF 30, like a low-bitrate
stream. Animation = 12 Encanto frames, live = 6 phone-camera frames.

| Method | Anim clean | Anim web | Live clean | Live web | GPU ms (540p→1080p) |
|---|---|---|---|---|---|
| bilinear (browser default) | 38.85 | 35.83 | 34.99 | 32.91 | 0.2 |
| bicubic | 39.65 | 36.00 | 36.21 | 33.32 | 0.6 |
| **FSR 1 (Fast)** | 38.43 | 35.34 | 36.23 | 33.29 | 1.3 |
| FSRCNNX 8 | 41.08 | 36.30 | 37.82 | 33.82 | 4.6 |
| FSRCNNX 16 | 41.21 | 36.39 | 38.08 | 33.86 | 18 |
| Anime4K S | 40.94 | 36.35 | 37.53 | 33.71 | 1.5 |
| **Anime4K M (Quality)** | **41.35** | **36.49** | 37.87 | 33.82 | 3.0 |
| Anime4K L | 41.26 | 36.48 | 37.76 | 33.82 | 8.4 |

FSR's sharpening costs it PSNR but it looks crisper than bicubic; Anime4K M
was the best or within 0.2 dB of the best everywhere at a fraction of the
cost, so it is the Quality mode. Gains are smaller on heavily compressed
video, where the compression has already removed the detail.

### Smoothing results

Measured on an M2 MacBook Air (1080p film footage): motion search ≈6.5 ms (≈11 ms in Safari) per
source frame, rendering ≈0.5 ms per output frame. Interpolating real frame 1
from frames 0 and 2 scored 35.6 dB PSNR vs 29.4 dB for frame blending and
28.1 dB for frame repetition (`test/quality.html`).
