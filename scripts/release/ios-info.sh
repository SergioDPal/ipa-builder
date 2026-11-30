#!/usr/bin/env bash
# Reads what source.json needs from the built iOS app (macOS runner): name, bundle ID, version,
# build number, minimum iOS version, the privacy usage descriptions from Info.plist, and the
# entitlements actually embedded in the app (none when it's unsigned, which is how it's built).
#
#   ios-info.sh <Temufy.app> <out.json>
#
# Env: PLUTIL, CODESIGN (tool paths, for tests; default plutil and codesign).
set -euo pipefail

app="${1:?usage: ios-info.sh <Temufy.app> <out.json>}"
out="${2:?usage: ios-info.sh <Temufy.app> <out.json>}"
plutil="${PLUTIL:-plutil}"
codesign="${CODESIGN:-codesign}"

if [ ! -f "$app/Info.plist" ]; then
  echo "::error::$app has no Info.plist."
  exit 1
fi
plist="$("$plutil" -convert json -o - "$app/Info.plist")"

# codesign fails on an unsigned app: that means no entitlements.
entitlements="[]"
if xml="$("$codesign" -d --entitlements - --xml "$app" 2>/dev/null)" && [ -n "$xml" ]; then
  entitlements="$(printf '%s' "$xml" | "$plutil" -convert json -o - - | jq -c 'keys')"
fi

jq -n --argjson plist "$plist" --argjson entitlements "$entitlements" '{
  name: ($plist.CFBundleDisplayName // $plist.CFBundleName),
  bundleIdentifier: $plist.CFBundleIdentifier,
  version: $plist.CFBundleShortVersionString,
  buildVersion: $plist.CFBundleVersion,
  minOSVersion: $plist.MinimumOSVersion,
  privacy: ($plist | with_entries(select(.key | test("^NS[A-Za-z]+UsageDescription$")))),
  entitlements: $entitlements
}' > "$out"
jq -r '"iOS app: \(.bundleIdentifier) \(.version) (\(.buildVersion)), iOS \(.minOSVersion // "?")+, \(.privacy | length) privacy descriptions, \(.entitlements | length) entitlements"' "$out"
