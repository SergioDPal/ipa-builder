#!/usr/bin/env bash
# Public builds are for people who run their own Temufy backend, so no Worker URL may be baked in.
#
#   public-build-check.sh preflight <Temufy checkout>
#       Before building: EXPO_PUBLIC_API_BASE_URL must be empty, and the checkout must not have
#       an env file Expo would load (.env, .env.local, .env.<mode>...; .env.example is a template).
#   public-build-check.sh built <Temufy.ipa | Temufy.apk | unpacked app folder>
#       After building: searches every file of the app for PERSONAL_URL (the repo variable
#       build-ipa.yml uses for the personal build). An .ipa or .apk is unzipped first; a folder
#       (the desktop app before electron-builder compresses it into an installer) is searched as
#       it is. The value is never printed.
set -euo pipefail

case "${1:-}" in
  preflight)
    dir="${2:?usage: public-build-check.sh preflight <Temufy checkout>}"
    if [ -n "${EXPO_PUBLIC_API_BASE_URL:-}" ]; then
      echo "::error::Public builds must not contain a Worker URL (EXPO_PUBLIC_API_BASE_URL must be empty)."
      exit 1
    fi
    for file in "$dir"/.env "$dir"/.env.*; do
      [ -e "$file" ] || continue
      [ "$(basename "$file")" = ".env.example" ] && continue
      echo "::error::The Temufy checkout contains $(basename "$file"); public builds must not read one."
      exit 1
    done
    echo "No Worker URL configured: users enter their own."
    ;;
  built)
    app="${2:?usage: public-build-check.sh built <Temufy.ipa | Temufy.apk | unpacked app folder>}"
    if [ -d "$app" ]; then
      if [ -z "$(find "$app" -type f -print -quit)" ]; then
        echo "::error::$app has no files."
        exit 1
      fi
    elif [ ! -s "$app" ]; then
      echo "::error::$app is missing or empty."
      exit 1
    fi
    if [ -z "${PERSONAL_URL:-}" ]; then
      echo "No personal Worker URL variable set: nothing to search for."
      exit 0
    fi
    if [ -d "$app" ]; then
      work="$app"
    else
      work="$(mktemp -d)"
      trap 'rm -rf "$work"' EXIT
      unzip -q "$app" -d "$work"
    fi
    if grep -rqaF -- "$PERSONAL_URL" "$work" >/dev/null 2>&1; then
      echo "::error::$(basename "$app") contains the personal Worker URL."
      exit 1
    else
      grep_status=$?
      if [ "$grep_status" -eq 1 ]; then
        echo "The personal Worker URL isn't in $(basename "$app")."
      else
        echo "::error::The personal Worker URL scan failed."
        exit 1
      fi
    fi
    ;;
  *)
    echo "usage: public-build-check.sh preflight <Temufy checkout> | built <Temufy.ipa | Temufy.apk | unpacked app folder>" >&2
    exit 2
    ;;
esac

# Temporary CI retrigger; no behavior change.
