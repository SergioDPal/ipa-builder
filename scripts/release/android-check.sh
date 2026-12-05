#!/usr/bin/env bash
# Checks Hamstr.apk before it's released: the right app, a positive versionCode, a valid
# signature, and the expected signing key. A different key would stop the APK from installing
# over earlier releases.
#
#   android-check.sh pin           Before the EAS build: validate the pinned fingerprint, so a
#                                  missing (strict) or malformed pin fails without using an EAS
#                                  build from the quota.
#   android-check.sh apk <file>    After the build: check the APK against the pin and write its metadata.
#
# Env:
#   EXPECTED_CERT_SHA256  the signing certificate's SHA-256 (repo variable
#                         ANDROID_SIGNING_CERT_SHA256; colons, spaces and case are ignored)
#   REQUIRE_PIN=true      fail when EXPECTED_CERT_SHA256 isn't set (release runs); otherwise warn
#   APKSIGNER, AAPT2      tool paths (default: newest Android build-tools under ANDROID_HOME)
set -euo pipefail

PACKAGE="com.myhamstr.app"
USAGE="usage: android-check.sh pin | apk <Hamstr.apk>"

# Prints the normalized pin (64 lowercase hex characters), or nothing when it's optional and
# unset. Fails on a malformed pin in every mode, and on a missing one when REQUIRE_PIN=true.
pinned_fingerprint() {
  local pin
  pin="$(printf '%s' "${EXPECTED_CERT_SHA256:-}" | tr -d ': \t\r\n' | tr 'A-F' 'a-f')"
  if [ -z "$pin" ]; then
    local message="ANDROID_SIGNING_CERT_SHA256 isn't set, so the signing key isn't checked. Set it to your EAS keystore's SHA-256 fingerprint (eas credentials, Android)."
    if [ "${REQUIRE_PIN:-false}" = "true" ]; then
      echo "::error::$message" >&2
      return 1
    fi
    echo "::warning::$message" >&2
    return 0
  fi
  if ! printf '%s' "$pin" | grep -Eq '^[0-9a-f]{64}$'; then
    echo "::error::ANDROID_SIGNING_CERT_SHA256 isn't a SHA-256 fingerprint (64 hex characters, colons allowed)." >&2
    return 1
  fi
  printf '%s' "$pin"
}

case "${1:-}" in
  pin)
    pin="$(pinned_fingerprint)"
    if [ -n "$pin" ]; then echo "The signing key pin is a valid SHA-256 fingerprint."; fi
    exit 0
    ;;
  apk)
    apk="${2:?$USAGE}"
    ;;
  *)
    echo "$USAGE" >&2
    exit 2
    ;;
esac
expected="$(pinned_fingerprint)"

build_tools() {
  ls -d "${ANDROID_HOME:?ANDROID_HOME is not set}"/build-tools/* | sort -V | tail -n1
}
apksigner="${APKSIGNER:-$(build_tools)/apksigner}"
aapt2="${AAPT2:-$(build_tools)/aapt2}"

badging="$("$aapt2" dump badging "$apk")"
package="$(printf '%s\n' "$badging" | sed -n "s/^package: name='\([^']*\)'.*/\1/p")"
version_code="$(printf '%s\n' "$badging" | sed -n "s/^package: .* versionCode='\([^']*\)'.*/\1/p")"
version_name="$(printf '%s\n' "$badging" | sed -n "s/^package: .* versionName='\([^']*\)'.*/\1/p")"
if [ "$package" != "$PACKAGE" ]; then
  echo "::error::$(basename "$apk") is ${package:-not an app package}, expected $PACKAGE."
  exit 1
fi
# Android installs an update only over a lower versionCode; it must be a positive integer.
if ! printf '%s' "$version_code" | grep -Eq '^[1-9][0-9]*$'; then
  echo "::error::$(basename "$apk") has no valid versionCode (${version_code:-missing}); it must be a positive integer."
  exit 1
fi

# verify also checks the signature itself and fails if it's invalid. Its output (stdout or
# stderr, depending on the version) lists each signer; the same key can appear once per signature
# scheme, and a "Source Stamp" signer is a build stamp, not the app's signing key.
if ! output="$("$apksigner" verify --print-certs "$apk" 2>&1)"; then
  echo "::error::apksigner rejected the signature of $(basename "$apk"):"
  printf '%s\n' "$output" | grep -v '^WARNING:' | sed 's/^/  /'
  exit 1
fi
certs="$(printf '%s\n' "$output" | grep -v '^WARNING:' || true)"
echo "apksigner certificate lines:"
printf '%s\n' "$certs" | grep -i 'certificate' | sed 's/^/  /' || true
digests="$(printf '%s\n' "$certs" \
  | grep -i 'signer' | grep -iv 'source stamp' | grep -i 'SHA-256 digest' \
  | sed 's/.*[Dd]igest[^:]*: *//' | tr -d ': ' | tr 'A-F' 'a-f' \
  | grep -E '^[0-9a-f]{64}$' | sort -u || true)"
if [ "$(printf '%s' "$digests" | grep -c .)" -ne 1 ]; then
  echo "::error::Expected exactly one signing key in $(basename "$apk"), found $(printf '%s' "$digests" | grep -c .). apksigner said:"
  printf '%s\n' "$certs" | sed 's/^/  /'
  exit 1
fi
digest="$digests"
echo "$(basename "$apk"): $package $version_name (versionCode $version_code), signing certificate SHA-256 $digest"

if [ -z "$expected" ]; then
  echo "No signing key pin set (optional here): fingerprint not compared."
elif [ "$digest" != "$expected" ]; then
  echo "::error::$(basename "$apk") is signed with a different key than ANDROID_SIGNING_CERT_SHA256; it wouldn't install over earlier releases."
  exit 1
else
  echo "Signed with the expected key."
fi

node --input-type=module - "$apk" "$package" "$version_code" "$version_name" <<'JS'
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const [path, packageName, code, versionName] = process.argv.slice(2);
const versionCode = Number(code);
if (!Number.isSafeInteger(versionCode)) {
  console.error("::error::APK versionCode is outside the safe integer range.");
  process.exit(1);
}
if (!/^\d+\.\d+\.\d+$/.test(versionName)) {
  console.error("::error::APK versionName must be x.y.z.");
  process.exit(1);
}

const bytes = readFileSync(path);
const metadata = {
  schema: 1,
  package: packageName,
  versionCode,
  versionName,
  apk: {
    name: basename(path),
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  },
};
writeFileSync(path + ".json", JSON.stringify(metadata, null, 2) + "\n");
JS
