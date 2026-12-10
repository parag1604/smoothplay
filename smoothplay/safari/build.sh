#!/bin/zsh
# Wraps a Chromium/WebExtension folder as a Safari web extension app
# ("<Name> for Safari.app" = container app + .appex) without Xcode, signed ad
# hoc for this Mac.
#   build.sh [smoothplay|softdark] [destination folder]   (default: smoothplay, ~/Applications)
set -euo pipefail
HERE="${0:A:h}"
WHICH="${1:-smoothplay}"
DEST="${2:-$HOME/Applications}"
case "$WHICH" in
  smoothplay) NAME=SmoothPlay; SRC="$HERE/../brave-extension"; BID=local.smoothplay.safari ;;
  softdark)   NAME=SoftDark;   SRC="$HERE/../dark-extension";  BID=local.softdark.safari ;;
  *) echo "usage: build.sh [smoothplay|softdark] [dest]" >&2; exit 2 ;;
esac
APP="$DEST/$NAME for Safari.app"
EXT="$APP/Contents/PlugIns/$NAME Extension.appex"
VER=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['version'])" "$SRC/manifest.json")

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$EXT/Contents/MacOS" "$EXT/Contents/Resources"

plist() {  # file, bundle id, executable, package type, extra xml
  cat > "$1" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>$2</string>
  <key>CFBundleExecutable</key><string>$3</string>
  <key>CFBundleName</key><string>$NAME</string>
  <key>CFBundleDisplayName</key><string>$NAME</string>
  <key>CFBundlePackageType</key><string>$4</string>
  <key>CFBundleShortVersionString</key><string>$VER</string>
  <key>CFBundleVersion</key><string>$VER</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  $5
</dict></plist>
PL
}
plist "$APP/Contents/Info.plist" "$BID" "$NAME" APPL \
  "<key>LSUIElement</key><true/><key>CFBundleIconFile</key><string>AppIcon</string>"
plist "$EXT/Contents/Info.plist" "$BID.extension" "$NAME Extension" XPC! \
  "<key>NSExtension</key><dict>
    <key>NSExtensionPointIdentifier</key><string>com.apple.Safari.web-extension</string>
    <key>NSExtensionPrincipalClass</key><string>SafariWebExtensionHandler</string>
  </dict>"

CC=(clang -O2 -fobjc-arc -mmacosx-version-min=14.0 -framework Foundation -framework SafariServices)
"${CC[@]}" -Wl,-e,_NSExtensionMain "$HERE/Handler.m" -o "$EXT/Contents/MacOS/$NAME Extension"
"${CC[@]}" -DEXT_ID="@\"$BID.extension\"" "$HERE/App.m" -o "$APP/Contents/MacOS/$NAME"

rsync -a --exclude test --exclude README.md "$SRC/" "$EXT/Contents/Resources/"
# App icon from the extension icon.
ICON=$(mktemp -d)/AppIcon.iconset; mkdir -p "$ICON"
for s in 16 32 128 256 512; do sips -z $s $s "$SRC/icon128.png" --out "$ICON/icon_${s}x${s}.png" >/dev/null; done
iconutil -c icns "$ICON" -o "$APP/Contents/Resources/AppIcon.icns" 2>/dev/null || true

codesign --force --sign - --entitlements "$HERE/extension.entitlements" "$EXT"
codesign --force --sign - "$APP"
# Register the extension with the system (Safari then lists it).
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP"
pluginkit -a "$EXT" 2>/dev/null || true
# Safari only lists extensions macOS has registered; check, and retry once.
for try in 1 2; do
  pluginkit -m -i "$BID.extension" | grep -q "$BID.extension" && break
  sleep 1; /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f -R "$APP"; pluginkit -a "$EXT" 2>/dev/null || true
done
pluginkit -m -i "$BID.extension" | grep -q "$BID.extension" || echo "warning: macOS did not register $BID.extension; Safari will not list it" >&2
echo "Built $APP"
