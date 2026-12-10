#!/bin/zsh
# Installs SmoothPlay: mpv + VapourSynth + MVTools motion interpolation, the
# mpv-smooth launcher, mpv profile/keys, and the IINA plugin. Safe to re-run.
set -euo pipefail
export _ZO_DOCTOR=0
HERE="${0:A:h}"
CONF="$HOME/.config/mpv"
DEST="$CONF/smoothplay"
IINA_PLUGINS="$HOME/Library/Application Support/com.colliderli.iina/plugins"

echo "==> Homebrew packages"
brew list mpv >/dev/null 2>&1 || brew install mpv
brew list meson >/dev/null 2>&1 || brew install meson ninja fftw pkg-config

echo "==> MVTools (built from source for Apple Silicon)"
mkdir -p "$DEST"
if [[ ! -f "$DEST/mvtools.dylib" || "${REBUILD:-0}" == 1 ]]; then
  SRC="${MVTOOLS_SRC:-$HOME/src/vapoursynth-mvtools}"
  [[ -d "$SRC" ]] || git clone --depth 1 https://github.com/dubhater/vapoursynth-mvtools.git "$SRC"
  VSPY=( /opt/homebrew/opt/vapoursynth/libexec/lib/python3*/site-packages(N) )
  ( cd "$SRC" && PYTHONPATH="${VSPY[-1]}" meson setup build --reconfigure >/dev/null && ninja -C build >/dev/null )
  cp "$SRC/build/mvtools.dylib" "$DEST/"
fi

echo "==> Filter scripts and launcher"
cp "$HERE"/mpv/smooth.vpy "$HERE"/mpv/smooth-hq.vpy "$HERE"/mpv/report-pos.lua "$HERE"/mpv/smooth-guard.lua "$DEST/"
mkdir -p "$HOME/.local/bin"
install -m 755 "$HERE/bin/mpv-smooth" "$HOME/.local/bin/mpv-smooth"
rm -f "$CONF/vapoursynth/mvtools.dylib"; rmdir "$CONF/vapoursynth" 2>/dev/null || true

echo "==> VideoToolbox tools (vt-smooth, vt-upscale, smooth-convert, smooth-play)"
for t in vtsmooth:vt-smooth vtupscale:vt-upscale; do
  clang -O2 -fobjc-arc -Wno-unguarded-availability-new -framework Foundation -framework VideoToolbox \
    -framework CoreVideo -framework CoreMedia "$HERE/videotoolbox/${t%%:*}.m" -o "$HOME/.local/bin/${t##*:}"
done
install -m 755 "$HERE/videotoolbox/smooth-convert" "$HERE/videotoolbox/smooth-play" "$HOME/.local/bin/"

echo "==> mpv profile + key bindings"
VF="vapoursynth=file=$DEST/smooth.vpy:buffered-frames=24:concurrent-frames=8"
VF_HQ="vapoursynth=file=$DEST/smooth-hq.vpy:buffered-frames=24:concurrent-frames=8"
replace_block() {  # file, block text — replaces the marked SmoothPlay block
  local f="$1" body="$2"; touch "$f"
  sed -i '' '/^# >>> smoothplay >>>$/,/^# <<< smoothplay <<<$/d' "$f"
  printf '# >>> smoothplay >>>\n%s\n# <<< smoothplay <<<\n' "$body" >> "$f"
}
replace_block "$CONF/mpv.conf" "[smooth]
profile-desc=Real-time motion interpolation (SmoothPlay)
hwdec=videotoolbox-copy
vf-append=@smooth:$VF
video-sync=display-resample
framedrop=no
vd-queue-enable=yes
vd-queue-max-samples=48
vd-queue-max-bytes=1GiB"
replace_block "$CONF/input.conf" "Ctrl+i vf toggle @smooth:$VF ; show-text \"Smoothing: \${vf}\" 2000
Ctrl+I vf set @smooth:$VF_HQ ; show-text \"Smoothing: high quality\" 2000"

echo "==> IINA plugin"
mkdir -p "$IINA_PLUGINS"
rm -rf "$IINA_PLUGINS/SmoothPlay.iinaplugin"
cp -R "$HERE/iina/SmoothPlay.iinaplugin" "$IINA_PLUGINS/"

echo "==> Brave extension (load unpacked from here)"
EXT="$HOME/Library/Application Support/SmoothPlay/brave-extension"
mkdir -p "$EXT"
rsync -a --delete --exclude test "$HERE/brave-extension/" "$EXT/"

echo "==> SoftDark (dark mode extension; load unpacked from here)"
DARK="$HOME/Library/Application Support/SoftDark/dark-extension"
mkdir -p "$DARK"
rsync -a --delete --exclude test "$HERE/dark-extension/" "$DARK/"

echo "==> Safari extensions (SmoothPlay/SoftDark for Safari.app in ~/Applications)"
"$HERE/safari/build.sh" smoothplay >/dev/null
"$HERE/safari/build.sh" softdark >/dev/null

echo "Done. Try:  mpv-smooth <video>   or in IINA: Plugin menu → Play Smooth (⌘⇧S)"
echo "Brave: brave://extensions → Developer mode → Load unpacked → $EXT"
echo "Brave (dark mode): Load unpacked → $DARK"
echo "Safari: Settings → Developer → Allow unsigned extensions, then Settings → Extensions → SmoothPlay / SoftDark"
