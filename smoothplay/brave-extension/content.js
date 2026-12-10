// SmoothPlay content script: finds the main playing <video>, lays a WebGPU
// canvas over it and draws motion-interpolated frames at the display rate.
// The picture is shown one source frame late (interpolation needs the next
// frame), so audio is delayed by the same amount through Web Audio.
(() => {
  "use strict";
  if (globalThis.__smoothplayLoaded) return;
  globalThis.__smoothplayLoaded = true;

  const DEFAULTS = { enabled: true, audioSync: true, showStats: false, mode: 0, upscale: "quality" };
  // Low-resolution sources (<= 720p) shown at least 1.3x larger are upscaled 2x
  // on the GPU first: "fast" = AMD FSR 1, "quality" = Anime4K CNN (M).
  const UPSCALERS = { fast: "fsr", quality: "a4k_m" };
  const UP_MAX_H = 720, UP_MAX_W = 1280, UP_MIN_ZOOM = 1.3;
  const MIN_W = 320, MIN_H = 180;     // ignore thumbnails/ads
  const MAX_SRC_FPS = 45;             // already-smooth sources are left alone
  const STALL_S = 0.5;                // no new frame for this long -> hide
  let settings = { ...DEFAULTS };
  const hasChrome = typeof chrome !== "undefined" && chrome.storage;
  const LOCAL_TEST = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);

  const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

  class Smoother {
    constructor(video) {
      this.video = video;
      this.engine = null;
      this.failed = null;
      this.frameDts = [];
      this.rafDts = [];
      this.last = null;         // last rVFC metadata
      this.lastFrameWall = 0;
      this.visible = false;
      this.outFrames = 0;
      this.fpsWindow = { t: performance.now(), n: 0, fps: 0 };
      this.audio = null;
      this._mkCanvas();
      this._onFrame = this._onFrame.bind(this);
      this._onRaf = this._onRaf.bind(this);
      this.rvfc = video.requestVideoFrameCallback(this._onFrame);
      this.raf = requestAnimationFrame(this._onRaf);
      this._reset = () => this.reset();
      for (const ev of ["seeking", "emptied", "loadstart", "ratechange"]) video.addEventListener(ev, this._reset);
    }

    _mkCanvas() {
      const c = document.createElement("canvas");
      c.className = "smoothplay-canvas";
      c.style.cssText = "position:absolute;pointer-events:none;visibility:hidden;margin:0;padding:0;border:0;";
      this.canvas = c;
      const s = document.createElement("div");
      s.className = "smoothplay-stats";
      s.style.cssText = "position:absolute;pointer-events:none;display:none;z-index:2147483647;font:12px/1.3 ui-monospace,monospace;" +
        "color:#9f9;background:rgba(0,0,0,.6);padding:4px 6px;border-radius:4px;white-space:pre;";
      this.statsEl = s;
      this.video.after(c, s);
    }

    async _ensureEngine() {
      if (this.engine || this.failed || this._creating) return;
      this._creating = true;
      try {
        this.engine = await SmoothPlayEngine.create(this.canvas);
        this.engine.device.lost.then(() => { this.failed = "GPU device lost"; this.hide(); });
      } catch (e) {
        this.failed = String(e.message || e);
        console.warn("[SmoothPlay] disabled:", this.failed);
      }
      this._creating = false;
    }

    reset() {
      this.last = null;
      this.clockOff = undefined;
      this.frameDts = [];
      if (this.engine) this.engine.reset();
      this.hide();
    }

    _onFrame(now, md) {
      this.rvfc = this.video.requestVideoFrameCallback(this._onFrame);
      if (!settings.enabled || this.failed || this.fixing) return;
      const v = this.video;
      if (v.mediaKeys) { this.failed = "DRM-protected video"; return; }
      if (!this.engine) { this._ensureEngine(); return; }
      const w = md.width || v.videoWidth, h = md.height || v.videoHeight;
      if (!w || !h) return;
      if (this.last) {
        const dt = md.mediaTime - this.last.mediaTime;
        if (dt <= 0 || dt > 0.25) { this.reset(); } // seek / discontinuity
        else {
          this.frameDts.push(dt);
          if (this.frameDts.length > 24) this.frameDts.shift();
        }
      }
      this._chooseUpscaler(w, h);
      try {
        this.engine.configure(w, h);
        this.engine.pushFrame(v, md.mediaTime);
      } catch (e) {
        // A video from another origin loaded without CORS can't be read. Try
        // once to reload it in CORS mode (with the extension adding the
        // permission header if the server doesn't send one).
        if (e.name === "SecurityError" && this._corsTried !== v.currentSrc && /^https?:/.test(v.currentSrc)) {
          this._fixCors();
          return;
        }
        this.failed = e.name === "SecurityError" ? "cross-origin video (its server blocks frame access)" : `${e.name}: ${e.message || e}`;
        console.warn("[SmoothPlay] disabled for this video:", this.failed);
        this.hide();
        return;
      }
      // Media clock: mediaTime = off + rate * wallSeconds. expectedDisplayTime
      // carries the compositor's 3:2 pulldown jitter (frames land on the first
      // vsync at or after their ideal time), so average the offset and add back
      // half a vsync instead of trusting any single frame.
      const rate = v.playbackRate || 1;
      const sample = md.mediaTime - rate * md.expectedDisplayTime / 1000;
      this.clockOff = this.clockOff === undefined ? sample : this.clockOff + 0.08 * (sample - this.clockOff);
      this.last = md;
      this.lastFrameWall = now;
    }

    // Pick (and asynchronously build) the upscaler for this source and size.
    _chooseUpscaler(w, h) {
      const method = UPSCALERS[settings.upscale];
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const shownH = this.contentH || this.video.offsetHeight * dpr;
      const want = method && typeof SmoothPlayUpscaler !== "undefined" && !this.upFailed &&
        h <= UP_MAX_H && w <= UP_MAX_W && shownH >= UP_MIN_ZOOM * h;
      if (want && (!this.up || this.up.method !== method) && this.upBuilding !== method) {
        this.upBuilding = method;
        SmoothPlayUpscaler.create(this.engine.device, method).then((u) => {
          if (this.upBuilding !== method) { u.destroy(); return; }
          if (this.up) { this.engine.setUpscaler(null); this.up.destroy(); }
          this.up = u;
          this.upBuilding = null;
        }).catch((e) => {
          this.upFailed = String(e.message || e);
          this.upBuilding = null;
          console.warn("[SmoothPlay] upscaling unavailable:", this.upFailed);
        });
      }
      const use = want && this.up && this.up.method === method ? this.up : null;
      if (use !== (this.engine.upscaler || null)) { this.engine.setUpscaler(use); }
      this.upActive = !!use;
    }

    // Reloads a cross-origin video with crossorigin="anonymous" so its frames
    // become readable, resuming at the same position. If the server refuses the
    // CORS request the video is restored exactly as it was.
    async _fixCors() {
      const v = this.video, url = v.currentSrc;
      this._corsTried = url;
      this.fixing = true;
      this.hide();
      if (hasChrome) {
        try {
          const r = await chrome.runtime.sendMessage({ type: "smoothplay-allow-cors", url, origin: location.origin });
          if (LOCAL_TEST) v.dataset.smoothplayCors = JSON.stringify(r);
        } catch (e) { if (LOCAL_TEST) v.dataset.smoothplayCors = "error: " + e; }
      }
      const t = v.currentTime, wasPaused = v.paused, rate = v.playbackRate;
      const hadAttr = v.hasAttribute("crossorigin"), oldCors = v.getAttribute("crossorigin");
      const reload = (cors) => new Promise((done) => {
        let timer = 0;
        const finish = (ok) => { clearTimeout(timer); v.removeEventListener("loadedmetadata", onOk); v.removeEventListener("error", onErr); done(ok); };
        const onOk = () => finish(true), onErr = () => finish(false);
        v.addEventListener("loadedmetadata", onOk);
        v.addEventListener("error", onErr);
        timer = setTimeout(() => finish(v.readyState >= 1), 10000);
        if (cors === null) v.removeAttribute("crossorigin"); else v.setAttribute("crossorigin", cors);
        v.load();
      });
      const resume = () => {
        try { v.currentTime = t; } catch (_) { /* ignore */ }
        v.playbackRate = rate;
        if (!wasPaused) v.play().catch(() => {});
      };
      let ok = await reload("anonymous");
      if (ok) {
        resume();
        this.failed = null;
        console.info("[SmoothPlay] reloaded cross-origin video with CORS:", url);
      } else {
        await reload(hadAttr ? oldCors : null); // put it back as it was
        resume();
        this.failed = "cross-origin video (its server blocks frame access)";
        console.warn("[SmoothPlay] cross-origin video could not be reloaded with CORS:", url);
      }
      this.fixing = false;
      this.reset();
    }

    _layout() {
      const v = this.video, c = this.canvas;
      const bw = v.offsetWidth, bh = v.offsetHeight;
      if (bw < MIN_W || bh < MIN_H || !v.videoWidth) return null;
      const st = c.style;
      const left = v.offsetLeft + "px", top = v.offsetTop + "px";
      if (st.left !== left) st.left = left;
      if (st.top !== top) st.top = top;
      // Check both: a player that only grows taller (e.g. full screen at the same
      // width) must resize the canvas too, or the picture is squashed into the old
      // height and the real video shows below it.
      if (st.width !== bw + "px") st.width = bw + "px";
      if (st.height !== bh + "px") st.height = bh + "px";
      const vz = getComputedStyle(v).zIndex;
      if (vz !== "auto" && st.zIndex !== vz) st.zIndex = vz;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pw = Math.min(Math.round(bw * dpr), 3840), ph = Math.round(pw * bh / bw);
      if (c.width !== pw || c.height !== ph) { c.width = pw; c.height = ph; }
      // object-fit
      const fit = getComputedStyle(v).objectFit;
      const ar = v.videoWidth / v.videoHeight;
      let w = pw, h = ph;
      if (fit !== "fill") {
        const boxWider = pw / ph > ar;
        // contain: fit inside (bars); cover: fill and crop
        if (boxWider === (fit !== "cover")) w = ph * ar; else h = pw / ar;
      }
      this.contentH = h;
      return [(pw - w) / 2, (ph - h) / 2, w, h];
    }

    show() { if (!this.visible) { this.canvas.style.visibility = "visible"; this.visible = true; } }
    hide() { if (this.visible) { this.canvas.style.visibility = "hidden"; this.visible = false; } this._setAudioDelay(0); }

    _onRaf(ts) {
      this.raf = requestAnimationFrame(this._onRaf);
      if (this.prevRaf) { this.rafDts.push(ts - this.prevRaf); if (this.rafDts.length > 30) this.rafDts.shift(); }
      this.prevRaf = ts;
      const v = this.video;
      const D = median(this.frameDts);
      const vsync = median(this.rafDts) || 16.7;
      const srcFps = D ? (v.playbackRate || 1) / D : 0; // on-screen rate
      let state = "waiting";
      const active = settings.enabled && !this.failed && this.engine && this.engine.ready && this.last &&
        !v.paused && !v.seeking && v.readyState >= 2 && D > 0 && (srcFps < MAX_SRC_FPS || this.upActive) &&
        (ts - this.lastFrameWall) / 1000 < STALL_S + D;
      if (this.fixing) state = "cross-origin video: reloading it once to get access…";
      else if (this.failed) state = "off: " + this.failed;
      else if (!settings.enabled) state = "off";
      else if (D && srcFps >= MAX_SRC_FPS && !this.upActive) state = "source already smooth";
      else if (v.paused) state = "paused";

      if (active) {
        const rect = this._layout();
        if (rect) {
          // Media time to show: latest frame's time, advanced by wall clock to
          // the moment this frame reaches the screen, minus one source frame.
          // Shown one source frame + one vsync late, so the next frame (and its
          // motion field) is always ready before it is needed.
          const rate = v.playbackRate || 1;
          const lag = D + rate * vsync / 1000;
          const tv = this.clockOff + rate * (ts + vsync * 1.5) / 1000 - lag;
          const mode = srcFps >= MAX_SRC_FPS ? 3 : settings.mode; // fast sources: upscale only
          const r = this.engine.render(tv, rect, mode);
          if (r) { this.show(); this.outFrames++; state = mode === 3 ? "upscaling only" : "smoothing"; this._setAudioDelay(lag / rate); this.lastT = r.t; }
        }
      } else {
        this.hide();
      }
      if (settings.showStats) this._stats(ts, state, srcFps);
      else if (this.statsEl.style.display !== "none") this.statsEl.style.display = "none";
      this.state = state;
      this.srcFps = srcFps;
      // Local test pages read the state from the DOM (extension code is hidden from pages).
      if (LOCAL_TEST && v.dataset.smoothplayState !== state) v.dataset.smoothplayState = state;
    }

    _stats(ts, state, srcFps) {
      const f = this.fpsWindow;
      if (state === "smoothing" || state === "upscaling only") f.n++;
      if (ts - f.t > 1000) { f.fps = f.n * 1000 / (ts - f.t); f.t = ts; f.n = 0; }
      const el = this.statsEl, v = this.video;
      el.style.display = "block";
      el.style.left = v.offsetLeft + 8 + "px";
      el.style.top = v.offsetTop + 8 + "px";
      const e = this.engine;
      el.textContent = `SmoothPlay: ${state}\nsource ${srcFps ? srcFps.toFixed(2) : "?"} fps → out ${f.fps.toFixed(1)} fps\n` +
        (e ? `${e.inW}×${e.inH}` + (this.upActive ? ` → ${e.srcW}×${e.srcH} (${this.up.method})` : "") +
          `  GPU ${e.stats.meMs.toFixed(1)} ms/frame\n` : "") +
        `audio delay ${this.audio ? Math.round(this.audio.delay.delayTime.value * 1000) + " ms" : "off"}`;
    }

    // Web Audio delay so sound lines up with the one-frame-late picture.
    _setAudioDelay(sec) {
      if (!settings.audioSync) sec = 0;
      if (!this.audio) {
        if (sec === 0 || this.audioFailed) return;
        const now = performance.now();
        if (now - (this.audioTried || 0) < 2000) return;
        this.audioTried = now;
        try {
          const ctx = new AudioContext({ latencyHint: "playback" });
          if (ctx.state !== "running") { ctx.close(); return; } // no user activation yet; try later
          const src = ctx.createMediaElementSource(this.video);
          const delay = ctx.createDelay(1.0);
          src.connect(delay).connect(ctx.destination);
          this.audio = { ctx, delay };
        } catch (e) {
          this.audioFailed = true; // page already owns the audio graph, etc.
          console.info("[SmoothPlay] audio sync unavailable:", e.message);
          return;
        }
      }
      const d = this.audio.delay.delayTime;
      if (Math.abs(d.value - sec) > 0.004) d.setTargetAtTime(sec, this.audio.ctx.currentTime, 0.05);
    }

    destroy() {
      this.video.cancelVideoFrameCallback(this.rvfc);
      cancelAnimationFrame(this.raf);
      for (const ev of ["seeking", "emptied", "loadstart", "ratechange"]) this.video.removeEventListener(ev, this._reset);
      this.canvas.remove();
      this.statsEl.remove();
      this._setAudioDelay(0);
      if (this.up) this.up.destroy();
      if (this.engine) this.engine.destroy();
    }
  }

  const smoothers = new Map();

  function pickVideo() {
    // Attach to the largest visible playing video; detach from videos that left the page.
    let best = null, area = 0;
    for (const v of document.querySelectorAll("video")) {
      const a = v.offsetWidth * v.offsetHeight;
      if (!v.paused && v.offsetWidth >= MIN_W && v.offsetHeight >= MIN_H && a > area) { best = v; area = a; }
    }
    for (const [v, s] of smoothers) if (!v.isConnected) { s.destroy(); smoothers.delete(v); }
    if (best && !smoothers.has(best) && settings.enabled) smoothers.set(best, new Smoother(best));
  }

  document.addEventListener("play", pickVideo, true);
  document.addEventListener("playing", pickVideo, true);
  setInterval(pickVideo, 2000);

  if (hasChrome) {
    chrome.storage.sync.get(DEFAULTS, (s) => { settings = { ...DEFAULTS, ...s }; pickVideo(); });
    chrome.storage.onChanged.addListener((ch) => {
      for (const k in ch) settings[k] = ch[k].newValue;
      if (!settings.enabled) for (const s of smoothers.values()) s.hide();
      pickVideo();
    });
    chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
      if (msg && msg.type === "smoothplay-status") {
        const s = [...smoothers.values()].find((x) => x.video.isConnected);
        if (s) reply({ state: s.state, srcFps: s.srcFps, meMs: s.engine ? s.engine.stats.meMs : 0,
          size: s.engine ? [s.engine.inW, s.engine.inH] : null,
          upscaled: s.upActive ? [s.engine.srcW, s.engine.srcH, s.up.method] : null, upFailed: s.upFailed || null });
      }
    });
  }

  // For the local test page.
  globalThis.__smoothplay = { smoothers, setSettings: (o) => { Object.assign(settings, o); pickVideo(); }, get settings() { return settings; } };
})();
