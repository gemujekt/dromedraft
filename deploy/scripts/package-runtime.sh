#!/bin/sh
# package-runtime.sh: copy ONLY the files Dromedraft needs at runtime
# into a clean web root. Used by the Docker build, the website build and manual
# deployments (nginx/IIS/Static Web Apps), so every target ships the same set.
#
# Usage:
#   deploy/scripts/package-runtime.sh [--manifest FILE] <repo-root> <out-dir>
#
# - from app/: index.html, anleitung.html, manual.html, manifest.webmanifest, sw.js
# - licenses: LICENSE, NOTICE, THIRD_PARTY_LICENSES.txt
# - directories: css/, assets/, js/ (complete, without .DS_Store)
# - vendor/: only files referenced by sw.js or index.html. If none can be
#   parsed, the whole vendor/ tree is copied (fail-open for completeness).
# - never: tests, fixtures, tools, build scripts, dist*, docs, deploy.
# - gate: every CORE entry of sw.js must exist in the output, otherwise the
#   service worker install (cache.addAll) would fail in the browser.
#
# --manifest FILE writes "sha256  path" lines for all packaged files
# (store it next to the artifact, not inside the web root).
set -eu

MANIFEST=""
if [ "${1:-}" = "--manifest" ]; then
  MANIFEST="$2"; shift 2
fi
if [ $# -ne 2 ]; then
  echo "Usage: $0 [--manifest FILE] <repo-root> <out-dir>" >&2
  exit 2
fi
REPO=$(cd "$1" && pwd)
SRC="$REPO/app"
OUT="$2"

for required in index.html anleitung.html manual.html manifest.webmanifest sw.js ../LICENSE ../NOTICE ../THIRD_PARTY_LICENSES.txt; do
  [ -f "$SRC/$required" ] || { echo "ERROR: $SRC/$required is missing" >&2; exit 1; }
done

rm -rf "$OUT"
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)

copy_file() { # relative path
  mkdir -p "$OUT/$(dirname "$1")"
  cp -p "$SRC/$1" "$OUT/$1"
}

for file in index.html anleitung.html manual.html manifest.webmanifest sw.js; do
  copy_file "$file"
done
for file in LICENSE NOTICE THIRD_PARTY_LICENSES.txt; do
  cp -p "$REPO/$file" "$OUT/$file"
done

for dir in css assets js; do
  [ -d "$SRC/$dir" ] || continue
  (cd "$SRC" && find "$dir" -type f ! -name '.DS_Store' ! -name '*.map') | while read -r file; do
    copy_file "$file"
  done
done

# vendor files referenced by the service worker or the page itself
VENDOR_LIST=$( (grep -o -E "vendor/[A-Za-z0-9._/-]+" "$SRC/sw.js" "$SRC/index.html" 2>/dev/null || true) \
  | sed -E 's/^[^:]*://' | sort -u)
if [ -n "$VENDOR_LIST" ]; then
  echo "$VENDOR_LIST" | while read -r file; do
    if [ -f "$SRC/$file" ]; then copy_file "$file"
    else echo "ERROR: referenced file is missing: $file" >&2; exit 1; fi
  done
else
  echo "WARNING: no vendor references found, copying all of vendor/" >&2
  (cd "$SRC" && find vendor -type f ! -name '.DS_Store') | while read -r file; do copy_file "$file"; done
fi

# gate: all CORE entries of sw.js must be present
CORE_LIST=$(sed -n '/const CORE/,/];/p' "$SRC/sw.js" | grep -o -E "[\"']\./[^\"']*[\"']" | tr -d "\"'" | sed 's#^\./##')
MISSING=0
for entry in $CORE_LIST; do
  [ -z "$entry" ] && continue
  if [ ! -f "$OUT/$entry" ]; then
    echo "ERROR: CORE in sw.js names a missing file: $entry" >&2
    MISSING=1
  fi
done
[ "$MISSING" -eq 0 ] || exit 1

# note: JavaScript modules outside sw.js CORE. CORE is generated from the
# import graph (build_release.py --sync); a module listed here is either not
# imported by the app (harmless) or CORE is stale (build_release.py --check).
(cd "$OUT" && find js -type f -name '*.js') | while read -r module; do
  if ! printf '%s\n' "$CORE_LIST" | grep -qx "$module"; then
    echo "NOTE: $module is not in CORE of sw.js (not imported, or CORE is out of date)" >&2
  fi
done

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

COUNT=$(find "$OUT" -type f | wc -l | tr -d ' ')
BYTES=$(find "$OUT" -type f -exec cat {} + | wc -c | tr -d ' ')
if [ -n "$MANIFEST" ]; then
  : > "$MANIFEST"
  (cd "$OUT" && find . -type f | sed 's#^\./##' | LC_ALL=C sort) | while read -r file; do
    echo "$(sha256_of "$OUT/$file")  $file" >> "$MANIFEST"
  done
fi
echo "Runtime files: $OUT ($COUNT files, $BYTES bytes)"
