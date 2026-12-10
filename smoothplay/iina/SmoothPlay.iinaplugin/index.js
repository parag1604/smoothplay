// SmoothPlay for IINA: hands the current file to mpv-smooth at the current
// position, pauses IINA, and resumes IINA where mpv left off when it closes.
// (IINA's bundled mpv has no VapourSynth, so interpolation runs in Homebrew mpv.)
const { core, mpv, menu, utils, console } = iina;

const LAUNCHER = "~/.local/bin/mpv-smooth";
let running = false;

async function playSmooth(hq) {
  if (running) return core.osd("SmoothPlay is already running");
  const path = mpv.getString("path");
  if (!path) return core.osd("Nothing is playing");

  const pos = mpv.getNumber("time-pos") || 0;
  const fullscreen = mpv.getFlag("fullscreen");
  core.pause();
  core.osd(hq ? "Opening smooth player (high quality)…" : "Opening smooth player…");

  const args = [`--start=${pos.toFixed(3)}`, "--force-window=immediate", "--autofit=90%"];
  if (fullscreen) args.push("--fs");
  if (hq) args.push(`--vf-set=@smooth:vapoursynth=file=${HQ_VPY}:buffered-frames=24:concurrent-frames=8`);
  args.push("--", path);

  running = true;
  try {
    const res = await utils.exec(utils.resolvePath(LAUNCHER), args);
    const m = /SMOOTHPLAY_POS=([\d.]+)/.exec(res.stdout || "");
    if (m) mpv.command("seek", [m[1], "absolute"]);
    if (res.status !== 0 && !m) {
      console.log(res.stderr);
      core.osd("Smooth player failed — see Plugin console");
    }
  } catch (e) {
    console.log(String(e));
    core.osd("Could not start mpv-smooth (run install.sh)");
  } finally {
    running = false;
  }
}

const HQ_VPY = utils.resolvePath("~/.config/mpv/smoothplay/smooth-hq.vpy");

// Apple VideoToolbox (machine-learning) interpolation, streamed into mpv.
// Low-resolution files (<= 720p) are also upscaled with Apple's ML super
// resolution first. upscaleOnly: no frame interpolation, just the upscale.
// Local files only; the stream cannot seek, so it starts at IINA's position.
async function playAppleML(upscaleOnly) {
  if (running) return core.osd("SmoothPlay is already running");
  const path = mpv.getString("path");
  if (!path || /^[a-z]+:\/\//i.test(path)) return core.osd("Apple ML mode works with local files only");
  const pos = mpv.getNumber("time-pos") || 0;
  core.pause();
  core.osd(upscaleOnly ? "Opening Apple ML upscaled player…" : "Opening Apple ML smooth player (buffers ~8 s)…");
  running = true;
  try {
    const opts = upscaleOnly ? ["--no-smooth", "--upscale", "auto", "--buffer", "3"] : [];
    const res = await utils.exec(utils.resolvePath("~/.local/bin/smooth-play"), [path, "--start", pos.toFixed(3), ...opts, "--",
      "--force-window=immediate", "--autofit=90%", `--script=${utils.resolvePath("~/.config/mpv/smoothplay/report-pos.lua")}`]);
    const m = /SMOOTHPLAY_POS=([\d.]+)/.exec(res.stdout || "");
    if (m) mpv.command("seek", [String(pos + parseFloat(m[1])), "absolute"]);
    else if (res.status !== 0) { console.log(res.stderr); core.osd("Apple ML player failed — see Plugin console"); }
  } catch (e) {
    console.log(String(e));
    core.osd("Could not start smooth-play (run install.sh)");
  } finally {
    running = false;
  }
}

let converting = false;
async function convertFile(upscaleOnly) {
  const path = mpv.getString("path");
  if (!path || /^[a-z]+:\/\//i.test(path)) return core.osd("Conversion works with local files only");
  if (converting) return core.osd("A conversion is already running");
  converting = true;
  const ext = upscaleOnly ? ".upscaled.mkv" : ".60fps.mkv";
  core.osd(`Converting in the background (next to the original, ${ext})…`);
  try {
    const res = await utils.exec(utils.resolvePath("~/.local/bin/smooth-convert"), upscaleOnly ? [path, "--no-smooth"] : [path]);
    core.osd(res.status === 0 ? `File ready (${ext})` : "Conversion failed — see Plugin console");
    if (res.status !== 0) console.log(res.stderr);
  } catch (e) {
    console.log(String(e));
    core.osd("Could not start smooth-convert (run install.sh)");
  } finally {
    converting = false;
  }
}

menu.addItem(menu.item("Play Smooth (60 fps)", () => playSmooth(false), { keyBinding: "Meta+Shift+s" }));
menu.addItem(menu.item("Play Smooth — High Quality", () => playSmooth(true), { keyBinding: "Meta+Shift+Alt+s" }));
if (menu.separator) menu.addItem(menu.separator());
menu.addItem(menu.item("Play Smooth — Apple ML (no seeking)", () => playAppleML(false)));
menu.addItem(menu.item("Play Upscaled — Apple ML (no seeking)", () => playAppleML(true)));
menu.addItem(menu.item("Convert to 60 fps File (Apple ML)…", () => convertFile(false)));
menu.addItem(menu.item("Convert to Upscaled File (Apple ML)…", () => convertFile(true)));
