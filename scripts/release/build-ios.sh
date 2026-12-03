#!/usr/bin/env bash
# Builds the unsigned public Hamstr.ipa from a Hamstr checkout on a macOS machine. Used by both
# the GitHub iOS job (release-build.yml) and the Codemagic fallback (codemagic.yaml), so the two
# build the app the same way. Run public-build-check.sh preflight before and built after.
#
#   build-ios.sh <Hamstr checkout> <out dir>
#
# Env: BUILD_NUMBER (required): the iOS build number (CFBundleVersion), a positive whole number.
# Writes <out>/Hamstr.ipa, <out>/Hamstr-icon.png and <out>/meta/ios-info.json. Only the checkout's
# app.json changes to set the public bundle ID and build number for prebuild.
set -euo pipefail

target="$(cd "${1:?usage: build-ios.sh <Hamstr checkout> <out dir>}" && pwd)"
out="${2:?usage: build-ios.sh <Hamstr checkout> <out dir>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! [[ "${BUILD_NUMBER:-}" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::The build number must be a positive whole number (got '${BUILD_NUMBER:-}')."
  exit 1
fi
mkdir -p "$out/meta"
out="$(cd "$out" && pwd)"
cd "$target"

bundle_id=com.myhamstr.app
npm ci
IOS_BUNDLE_ID="$bundle_id" node -e '
  const fs = require("fs");
  const config = JSON.parse(fs.readFileSync("app.json", "utf8"));
  config.expo.ios = {
    ...config.expo.ios,
    bundleIdentifier: process.env.IOS_BUNDLE_ID,
    buildNumber: process.env.BUILD_NUMBER,
  };
  fs.writeFileSync("app.json", JSON.stringify(config, null, 2) + "\n");
'
echo "Building iOS build $BUILD_NUMBER of Hamstr $(node -p "require('./app.json').expo.version")."

npx expo prebuild --platform ios --non-interactive
(cd ios && pod install)

workspace="$(find ios -maxdepth 1 -name '*.xcworkspace' -type d -print -quit)"
project="$(find ios -maxdepth 1 -name '*.xcodeproj' -type d -print -quit)"
if [ -z "$workspace" ] || [ -z "$project" ]; then
  echo "::error::Prebuild didn't produce an Xcode workspace and project."
  exit 1
fi
xcodebuild \
  -workspace "$workspace" \
  -scheme "$(basename "$project" .xcodeproj)" \
  -configuration Release \
  -sdk iphoneos \
  -destination "generic/platform=iOS" \
  -derivedDataPath build/DerivedData \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  CODE_SIGN_ENTITLEMENTS="" \
  AD_HOC_CODE_SIGNING_ALLOWED=YES \
  build

app="$(find build/DerivedData/Build/Products -maxdepth 2 -name '*.app' -type d -print -quit)"
if [ -z "$app" ]; then
  echo "::error::No .app bundle found in the build products."
  exit 1
fi
rm -rf build/Payload "$out/Hamstr.ipa"
mkdir -p build/Payload
cp -R "$app" build/Payload/
(cd build && zip -qr "$out/Hamstr.ipa" Payload)
unzip -tq "$out/Hamstr.ipa"

# For source.json: the app's identity, version, privacy texts and entitlements from the built app.
"$here/ios-info.sh" build/Payload/*.app "$out/meta/ios-info.json"
if ! jq -e --arg bundle_id "$bundle_id" '.bundleIdentifier == $bundle_id' "$out/meta/ios-info.json" >/dev/null; then
  echo "::error::The built app's bundle identifier isn't $bundle_id."
  exit 1
fi
if ! jq -e --arg number "$BUILD_NUMBER" '.buildVersion == $number' "$out/meta/ios-info.json" >/dev/null; then
  echo "::error::The built app's build number isn't $BUILD_NUMBER."
  exit 1
fi
icon="$(node -p "require('./app.json').expo.icon || ''")"
if [ -z "$icon" ] || [ "$(head -c 8 "$icon" | od -An -tx1 | tr -d ' \n')" != "89504e470d0a1a0a" ]; then
  echo "::error::app.json's expo.icon must be a PNG for the source's icon (got ${icon:-nothing})."
  exit 1
fi
cp "$icon" "$out/Hamstr-icon.png"
echo "Built $out/Hamstr.ipa ($(wc -c < "$out/Hamstr.ipa" | tr -d ' ') bytes)."
