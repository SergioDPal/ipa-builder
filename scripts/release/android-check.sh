#!/usr/bin/env bash
# Checks Temufy.apk before it's released: the right app, a valid signature, and the expected
# signing key. A different key would stop the APK from installing over earlier releases.
#
#   android-check.sh <Temufy.apk>
#
# Env:
#   EXPECTED_CERT_SHA256  the signing certificate's SHA-256 (repo variable
#                         ANDROID_SIGNING_CERT_SHA256; colons, spaces and case are ignored)
#   REQUIRE_PIN=true      fail when EXPECTED_CERT_SHA256 isn't set (release runs); otherwise warn
#   APKSIGNER, AAPT2      tool paths (default: newest Android build-tools under ANDROID_HOME)
set -euo pipefail

apk="${1:?usage: android-check.sh <Temufy.apk>}"
PACKAGE="com.sergiodpsteam.temufy"

build_tools() {
  ls -d "${ANDROID_HOME:?ANDROID_HOME is not set}"/build-tools/* | sort -V | tail -n1
}
apksigner="${APKSIGNER:-$(build_tools)/apksigner}"
aapt2="${AAPT2:-$(build_tools)/aapt2}"

badging="$("$aapt2" dump badging "$apk")"
package="$(printf '%s\n' "$badging" | sed -n "s/^package: name='\([^']*\)'.*/\1/p")"
version_code="$(printf '%s\n' "$badging" | sed -n "s/^package: .*versionCode='\([0-9]*\)'.*/\1/p")"
version_name="$(printf '%s\n' "$badging" | sed -n "s/^package: .*versionName='\([^']*\)'.*/\1/p")"
if [ "$package" != "$PACKAGE" ]; then
  echo "::error::$(basename "$apk") is ${package:-not an app package}, expected $PACKAGE."
  exit 1
fi

# verify also checks the signature itself and fails if it's invalid.
certs="$("$apksigner" verify --print-certs "$apk")"
digests="$(printf '%s\n' "$certs" | sed -n 's/^Signer #[0-9]* certificate SHA-256 digest: \([0-9a-fA-F: ]*\)$/\1/p' | tr -d ': ' | tr 'A-F' 'a-f')"
if [ "$(printf '%s\n' "$digests" | grep -c .)" -ne 1 ]; then
  echo "::error::Expected exactly one signing certificate in $(basename "$apk")."
  exit 1
fi
digest="$digests"
echo "$(basename "$apk"): $package $version_name (versionCode $version_code), signing certificate SHA-256 $digest"

expected="$(printf '%s' "${EXPECTED_CERT_SHA256:-}" | tr -d ': ' | tr 'A-F' 'a-f')"
if [ -z "$expected" ]; then
  message="ANDROID_SIGNING_CERT_SHA256 isn't set, so the signing key wasn't checked. Set it to the fingerprint above once you've confirmed it's your EAS keystore."
  if [ "${REQUIRE_PIN:-false}" = "true" ]; then
    echo "::error::$message"
    exit 1
  fi
  echo "::warning::$message"
  exit 0
fi
if [ "$digest" != "$expected" ]; then
  echo "::error::$(basename "$apk") is signed with a different key than ANDROID_SIGNING_CERT_SHA256; it wouldn't install over earlier releases."
  exit 1
fi
echo "Signed with the expected key."
