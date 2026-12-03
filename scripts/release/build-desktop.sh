#!/usr/bin/env bash
# Builds one Hamstr Music download on the machine it's for (each OS on that OS, each Mac on its
# own chip: the bundled Wrangler installs a workerd binary for the machine that installs it). Used
# by the GitHub desktop jobs (release-build.yml) and the Codemagic macOS arm64 fallback
# (codemagic.yaml), so both build and check it the same way.
#
#   build-desktop.sh <Hamstr checkout> <file> <arch> <resources dir, relative to desktop/>
#
# Runs Hamstr's own `npm run dist` (unsigned on Windows and Linux; on macOS it ad-hoc signs and
# fails unless the signature verifies), checks the packaged app for private files and, before
# compression, for the personal Worker URL (PERSONAL_URL), and on macOS checks the ad-hoc
# signature again independently. Leaves the download in <Hamstr checkout>/desktop/dist/<file>.
# Env: PERSONAL_URL (optional, never printed). Electron-builder must not find a signing identity:
# CSC_IDENTITY_AUTO_DISCOVERY is forced to false.
set -euo pipefail

target="$(cd "${1:?usage: build-desktop.sh <Hamstr checkout> <file> <arch> <resources dir>}" && pwd)"
file="${2:?missing <file>}"
arch="${3:?missing <arch>}"
resources="${4:?missing <resources dir>}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export CSC_IDENTITY_AUTO_DISCOVERY=false

actual="$(node -p process.arch)"
if [ "$actual" != "$arch" ]; then
  echo "::error::$file must be built on $arch, but this machine is $actual."
  exit 1
fi

cd "$target/desktop"
npm ci
# Stages the backend allowlist, installs its locked Wrangler for this OS and refuses private files;
# electron-builder's afterPack hook checks the packaged app (app.asar included) again before the
# download is made.
npm run dist
node scripts/check-bundle.mjs "$resources"
# Searched before compression: the installers themselves are compressed.
"$here/public-build-check.sh" built "$resources"

if [ "$(uname -s)" = "Darwin" ]; then
  app="${resources%/Contents/Resources}"
  codesign --verify --deep --strict --verbose=2 "$app"
  if ! codesign --display --verbose=2 "$app" 2>&1 | grep -qx 'Signature=adhoc'; then
    echo "::error::$app isn't ad-hoc signed; macOS would report the download as damaged."
    exit 1
  fi
  echo "$app is validly ad-hoc signed."
fi

if [ ! -s "dist/$file" ]; then
  echo "::error::The build didn't produce dist/$file (found: $(find dist -maxdepth 1 -mindepth 1 -exec basename {} \; | tr '\n' ' '))."
  exit 1
fi
echo "$file: $(wc -c < "dist/$file" | tr -d ' ') bytes, built on $(node -p 'process.platform + " " + process.arch')."
