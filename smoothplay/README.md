# SmoothPlay

Motion interpolation (24/25/30 fps → 60 fps) and 2× upscaling of
low-resolution video for this Mac.
Run `./install.sh` once (safe to re-run after changes).

| | What | Engine | Real-time on M2 Air |
|---|---|---|---|
| **mpv / IINA** | `mpv-smooth <file>`, IINA menu *Play Smooth* (⌘⇧S) | MVTools on CPU (VapourSynth) | 1080p: yes. 4K: processed at 1080p, keeps up when the Mac is cool; a watchdog drops to 24 fps briefly if not |
| **Brave** | extension, ⌥⇧S | WebGPU block matching (own engine); upscaling: Anime4K CNN or FSR 1 | yes (≈6.5 ms GPU per source frame at 1080p; upscale +1.3–3 ms) |
| **Safari** | same extension in `~/Applications/SmoothPlay for Safari.app` (built by `safari/build.sh`, no Xcode needed) | same WebGPU engine | yes (≈11 ms per source frame at 1080p in Safari) |
| **Apple ML** | `smooth-convert <file>` (to a 60 fps file), `smooth-play <file>` (stream), IINA menu | VideoToolbox `VTFrameRateConversion`; upscaling: `VTLowLatencySuperResolutionScaler` | conversion 1080p ≈1.05×, 4K ≈0.38×; live stream ≈1.0–1.2× with automatic fallback; 480p upscaled + smoothed ≈1.09× |

## Quality (interpolating real frame 1 from frames 0 and 2, Encanto, PSNR)

| Method | avg (6 clips, excl. scene cut) |
|---|---|
| Apple VTFrameRateConversion | 37.7 dB |
| SmoothPlay WebGPU engine | 37.1 dB |
| Apple low-latency interpolation | 36.4 dB |
| plain frame blending | ≈30 dB |
| frame repetition (no smoothing) | ≈28 dB |

All smoothing paths detect scene cuts and show the nearest frame there.

## Upscaling (480p/720p → ~1K)

- **Brave**: automatic for videos ≤ 720p shown larger than their size; popup
  option Quality (Anime4K M, default) / Fast (FSR 1) / Off. Results table in
  `brave-extension/README.md`.
- **Apple ML** (`vt-upscale`, Apple's low-latency super resolution, 8-bit):
  `smooth-play` and `smooth-convert` upscale SDR sources automatically —
  ≤ 540p ×2 (480p → 960p), ≤ 720p ×1.5 (720p → 1080p). `--upscale off|2|1.5`
  overrides, `--no-smooth` upscales without frame interpolation
  (`smooth-convert` then writes `<name>.upscaled.mkv`). IINA menu: *Play
  Upscaled — Apple ML* and *Convert to Upscaled File (Apple ML)*; the Apple ML
  smooth items upscale low-res files too.
- Speed on the M2: ~1.5 ms per frame for 480p → 960p, ~2.8 ms for
  720p → 1080p (upscale-only conversion ≈8× real time).
- Quality on the same test frames (luma PSNR, clean / compressed): Apple
  37.99 / 36.00 dB on animation and 35.60 / 33.70 dB on live footage, vs
  bicubic 39.73 / 36.23 and 36.51 / 33.55. Apple's model sharpens and cleans
  compression blockiness (it looks crisper than bicubic, and does best on
  compressed video) but does not restore detail the way Anime4K M does in the
  browser (41.35 / 36.49 and 37.87 / 33.82).

## Folders

- `mpv/`, `bin/mpv-smooth`: VapourSynth filter, mpv profile, watchdog, launcher.
- `iina/SmoothPlay.iinaplugin`: IINA menu items (MVTools play, high quality,
  Apple ML play, convert to 60 fps file). Enable in IINA → Settings → Plugins.
- `tools/mpv2wgsl.py`: converts mpv CNN upscaler shaders (Anime4K, FSRCNNX)
  to WebGPU passes for the extension.
- `brave-extension/`: see its README. Installed copy for *Load unpacked*:
  `~/Library/Application Support/SmoothPlay/brave-extension`.
  `test/quality.html`, `test/upscale.html`, `test/player.html` and
  `test/prof.html` are the test pages used.
- `dark-extension/`: **SoftDark**, a soft dark mode for bright pages (Brave and
  Safari). Rewrites the page's CSS colours by role in OKLab instead of inverting;
  see its README.
- `safari/`: wraps the same extension as a Safari web extension app (container
  app + `.appex`, built with clang, signed ad hoc); `build.sh softdark` does the same for SoftDark. Safari only loads it while
  Settings → Developer → *Allow unsigned extensions* is on (resets when Safari quits).
- `videotoolbox/`: `vt-smooth` (Objective-C filter around VTFrameRateConversion,
  pipelined, with scene-cut detection and a real-time fallback), `vt-upscale`
  (filter around VTLowLatencySuperResolutionScaler),
  `smooth-convert`, `smooth-play`, and `vtbench` (probe/benchmark tool).

## Apple ML details (M2, macOS 27.2)

- `VTFrameRateConversion` needs half-float RGBA frames (`RGhA`); conversion
  from/to 4:2:0 YUV is visually lossless (luma 85 dB / chroma 49 dB round trip).
- Cost is ~45 ms per *pair* of frames whatever the resolution or the number
  of in-between frames, so 24→60 at 1080p is just about real time. Pipelining
  conversions and I/O with the model is what pushes it over 1×.
- `VTLowLatencyFrameInterpolation` exists (8-bit NV12, max 1920 wide) but was
  slower (74 ms per pair) and slightly lower quality here.
- `smooth-convert` keeps HDR10/HLG (10-bit HEVC with BT.2020 + PQ/HLG tags),
  copies all audio (TrueHD/Atmos included) and subtitles into MKV.
  `--max-height 1080` makes 4K sources ~3× faster.
- `smooth-play` cannot seek (it is a one-way stream); start with `--start SEC`.
