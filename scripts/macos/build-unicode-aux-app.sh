#!/usr/bin/env bash
# Local builds stay outside the package. For distribution, pass --sign
# "Developer ID Application: …" --notarize with a NOTARY_PROFILE in Keychain.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
assets="$root/apps/proxy/assets/macos"
out="" identity="" notarize=0
while (( $# )); do
  case "$1" in
    --sign) identity=${2:?missing identity}; shift 2 ;;
    --notarize) notarize=1; shift ;;
    --output-dir) out=${2:?missing output directory}; shift 2 ;;
    *) echo "Usage: $0 [--sign identity] [--notarize] [--output-dir dir]" >&2; exit 2 ;;
  esac
done
if (( notarize )); then
  : "${identity:?--notarize requires --sign}" "${NOTARY_PROFILE:?Set NOTARY_PROFILE to a notarytool keychain profile}"
fi
if [[ -z "$out" ]]; then
  if [[ -n "$identity" ]]; then out="$assets"; else out="$root/artifacts/macos"; fi
fi
mkdir -p "$out"
work=$(mktemp -d "$out/.build-aux.XXXXXX")
trap 'rm -r "$work"' EXIT
app="$work/DEV Anywhere Aux.app"
bin="$app/Contents/MacOS/desktop-unicode-input"
mkdir -p "$(dirname "$bin")" "$app/Contents/Resources"
cp "$assets/DEV-Anywhere-Aux.icns" "$app/Contents/Resources/AppIcon.icns"
build=$(date +%s)
sed -e "s/__BUILD__/$build/" -e 's/__BUILD_KEY__/universal/' "$assets/DEV-Anywhere-Aux.plist" > "$app/Contents/Info.plist"
for arch in arm64 x86_64; do
  /usr/bin/swiftc -O -swift-version 5 -target "$arch-apple-macosx12.0" \
    -module-cache-path "$work/modules" "$assets/desktop-unicode-input.swift" -o "$work/$arch"
done
/usr/bin/lipo -create "$work/arm64" "$work/x86_64" -output "$bin"
signed=false
if [[ -n "$identity" ]]; then
  /usr/bin/codesign --force --sign "$identity" --options runtime --timestamp "$app"
  /usr/bin/codesign --verify --deep --strict -R='identifier "top.vita-tools.dev-anywhere.aux" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "4R235Q4LZQ"' "$app"
  signed=true
else
  /usr/bin/codesign --force --sign - "$app"
fi
pack() { /usr/bin/ditto -c -k --sequesterRsrc --keepParent "$app" "$1"; }
if (( notarize )); then
  pack "$work/submit.zip"
  /usr/bin/xcrun notarytool submit "$work/submit.zip" --keychain-profile "$NOTARY_PROFILE" --wait
  /usr/bin/xcrun stapler staple "$app"
  /usr/bin/xcrun stapler validate "$app"
fi
/usr/bin/codesign --verify --deep --strict "$app"
pack "$work/final.zip"
hash=$(/usr/bin/shasum -a 256 "$work/final.zip" | cut -d' ' -f1)
cat > "$work/manifest.json" <<EOF
{
  "sha256": "$hash",
  "build": $build,
  "signed": $signed
}
EOF
mv "$work/final.zip" "$out/DEV-Anywhere-Aux.app.zip"
mv "$work/manifest.json" "$out/DEV-Anywhere-Aux.manifest.json"
