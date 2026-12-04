#!/usr/bin/env bash
# Codemagic delivers large artifacts as they are but packs the small ones into a single
# "<app>_<build>_artifacts.zip" (with their folders from codemagic.yaml). This flattens every such
# zip into the download folder so provenance.mjs can check each file by name. A name that already
# exists or appears twice fails: nothing is overwritten.
#
#   unpack-codemagic.sh <download dir>
set -euo pipefail

dir="${1:?usage: unpack-codemagic.sh <download dir>}"
cd "$dir"
shopt -s nullglob
for zip in *_artifacts.zip; do
  names="$(unzip -Z1 "$zip" | grep -v '/$' || true)"
  if [ -z "$names" ]; then
    echo "::error::$zip has no files."
    exit 1
  fi
  dupes="$(printf '%s\n' "$names" | xargs -I{} basename {} | sort | uniq -d)"
  if [ -n "$dupes" ]; then
    echo "::error::$zip has several files named: $dupes"
    exit 1
  fi
  while IFS= read -r name; do
    base="$(basename "$name")"
    if [[ ! "$base" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || [ -e "$base" ]; then
      echo "::error::$zip: refusing $name (unexpected name, or $base already exists)."
      exit 1
    fi
  done <<< "$names"
  unzip -q -j -n "$zip" -x '*/'
  rm -- "$zip"
  echo "Unpacked $zip: $(printf '%s\n' "$names" | xargs -I{} basename {} | tr '\n' ' ')"
done
