#!/bin/sh
# check-headers.sh: acceptance check of a deployed Dromedraft instance.
# Only needs curl. Exit code 0 = all checks passed, 1 = at least one failed.
#
# Usage:
#   deploy/scripts/check-headers.sh <base-url> [--insecure] [--allow-tests] [--no-hsts]
#   base-url with or without trailing slash, sub-path allowed:
#   deploy/scripts/check-headers.sh https://www.example.org/dromedraft
#
# Checks: security headers on page, module, worker and 404; CSP directives
# (wasm-unsafe-eval, frame-src 'none', frame-ancestors, no unsafe-eval);
# opener policy that lets draw.io report back for the handover;
# no COEP; MIME types; no Content-Encoding on *.traineddata.gz; no-cache on
# index.html and sw.js; 404 for test/build files; trailing-slash redirect.
set -u

BASE=""
CURL_OPTS="-sS --max-time 30"
ALLOW_TESTS=0
HSTS=1
while [ $# -gt 0 ]; do
  case "$1" in
    --insecure) CURL_OPTS="$CURL_OPTS -k"; shift ;;
    --allow-tests) ALLOW_TESTS=1; shift ;;
    --no-hsts) HSTS=0; shift ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) BASE="${1%/}"; shift ;;
  esac
done
[ -n "$BASE" ] || { echo "Usage: $0 <base-url> [--insecure] [--allow-tests] [--no-hsts]" >&2; exit 2; }

PASS=0; FAIL=0; WARN=0
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
ok()   { PASS=$((PASS+1)); printf '  OK    %s\n' "$1"; }
bad()  { FAIL=$((FAIL+1)); printf '  ERROR %s\n' "$1"; }
warn() { WARN=$((WARN+1)); printf '  WARN  %s\n' "$1"; }

# fetch <path> <name>: headers to $TMP/<name>.h, status to $TMP/<name>.s
fetch() {
  # shellcheck disable=SC2086
  curl $CURL_OPTS -o /dev/null -D "$TMP/$2.h" -w '%{http_code}' \
    -H 'Accept-Encoding: gzip, br' "$BASE/$1" > "$TMP/$2.s" 2>"$TMP/$2.e" || true
  tr -d '\r' < "$TMP/$2.h" > "$TMP/$2.hh"
}
status() { cat "$TMP/$1.s"; }
header() { # name file -> value of LAST occurrence (after redirects)
  grep -i "^$1:" "$TMP/$2.hh" | tail -1 | cut -d: -f2- | sed 's/^ *//'
}
expect_status() { # name expected label
  s=$(status "$1")
  if [ "$s" = "$2" ]; then ok "$3: HTTP $s"; else bad "$3: HTTP $s (expected $2)"; fi
}
expect_header() { # file header regex label
  v=$(header "$2" "$1")
  if printf '%s' "$v" | grep -Eqi -- "$3"; then ok "$4"; else bad "$4 (is: '${v:-missing}')"; fi
}
expect_no_header() { # file header label
  v=$(header "$2" "$1")
  if [ -z "$v" ]; then ok "$3"; else bad "$3 (is: '$v')"; fi
}

echo "Checking: $BASE"

echo "[1] Start page and security headers"
fetch "" index
expect_status index 200 "start page"
expect_header index content-type '^text/html' "Content-Type text/html"
expect_header index cache-control 'no-cache' "Cache-Control no-cache (index.html)"
expect_header index content-security-policy "default-src 'self'" "CSP present"
expect_header index content-security-policy "'wasm-unsafe-eval'" "CSP allows WebAssembly (wasm-unsafe-eval)"
expect_header index content-security-policy "connect-src 'self' data: blob:(;|$)" "CSP connect-src own origin, data: and blob: only"
expect_header index content-security-policy "frame-ancestors '(self|none)'" "CSP frame-ancestors 'self' or 'none'"
expect_header index content-security-policy "object-src 'none'" "CSP object-src 'none'"
expect_header index content-security-policy "script-src 'self' 'wasm-unsafe-eval' 'sha256-" "CSP script-src with hash (no unsafe-inline)"
if header content-security-policy index | grep -q "'unsafe-eval'"; then bad "CSP contains 'unsafe-eval'"; else ok "CSP without 'unsafe-eval'"; fi
expect_header index content-security-policy "frame-src 'none'" "CSP frame-src 'none' (nothing is framed)"
expect_header index permissions-policy 'display-capture=\(self\)' "Permissions-Policy display-capture=(self)"
if [ "$HSTS" -eq 1 ]; then expect_header index strict-transport-security 'max-age=[1-9]' "Strict-Transport-Security"; fi
expect_header index x-content-type-options '^nosniff$' "X-Content-Type-Options nosniff"
expect_header index referrer-policy '^no-referrer$' "Referrer-Policy no-referrer"
expect_header index cross-origin-opener-policy '^same-origin-allow-popups$' "Cross-Origin-Opener-Policy same-origin-allow-popups (handover to draw.io)"
expect_header index x-frame-options '^(SAMEORIGIN|DENY)$' "X-Frame-Options SAMEORIGIN or DENY"
expect_no_header index cross-origin-embedder-policy "no Cross-Origin-Embedder-Policy"
v=$(header server index); if printf '%s' "$v" | grep -Eq '[0-9]+\.[0-9]+'; then warn "server header reveals the version: $v"; else ok "server header without version"; fi

echo "[2] Service Worker, manifest, modules"
fetch "sw.js" sw
expect_status sw 200 "sw.js"
expect_header sw content-type 'javascript' "sw.js Content-Type JavaScript"
expect_header sw cache-control 'no-cache|no-store|max-age=0' "sw.js not cacheable (no-cache)"
expect_header sw content-security-policy "'wasm-unsafe-eval'" "sw.js with CSP"
fetch "manifest.webmanifest" manifest
expect_status manifest 200 "manifest.webmanifest"
expect_header manifest content-type '^application/manifest\+json' "Manifest Content-Type application/manifest+json"
fetch "js/app.js" appjs
expect_status appjs 200 "js/app.js"
expect_header appjs content-type '(text|application)/javascript' "ES module Content-Type JavaScript"
expect_header appjs x-content-type-options '^nosniff$' "nosniff on modules too"
fetch "css/app.css" css
expect_header css content-type '^text/css' "CSS Content-Type text/css"

echo "[3] Text recognition (Tesseract)"
fetch "vendor/tesseract/worker.min.js" worker
expect_status worker 200 "Tesseract worker"
expect_header worker content-type '(text|application)/javascript' "Worker Content-Type JavaScript"
expect_header worker content-security-policy "'wasm-unsafe-eval'" "worker gets a CSP with wasm-unsafe-eval"
fetch "vendor/tesseract/tesseract-core-simd-lstm.wasm.js" core
expect_status core 200 "Tesseract core (SIMD, LSTM)"
expect_header core content-type '(text|application)/javascript' "Core Content-Type JavaScript"
fetch "vendor/tessdata/deu.traineddata.gz" deu
expect_status deu 200 "language data deu"
expect_no_header deu content-encoding "language data without Content-Encoding (raw bytes)"
expect_header deu content-type '^application/(octet-stream|gzip|x-gzip)' "language data Content-Type octet-stream/gzip"
# gzip magic bytes must arrive unchanged
# shellcheck disable=SC2086
magic=$(curl $CURL_OPTS -r 0-1 "$BASE/vendor/tessdata/deu.traineddata.gz" 2>/dev/null | od -An -tx1 | tr -d ' \n')
if [ "$magic" = "1f8b" ]; then ok "language data starts with the gzip bytes 1f8b"; else warn "first bytes could not be read ($magic)"; fi

echo "[4] No test, build or tool files"
for path in test.html reference-test.html accuracy-bench.html test/fixtures/references/manifest.json \
            tools/headless-test.mjs serve.py tools/build_release.py README.md VERSION \
            RELEASE.json deploy/README.md .git/config dist/; do
  name=$(printf '%s' "$path" | tr '/.' '__')
  fetch "$path" "$name"
  s=$(status "$name")
  if [ "$ALLOW_TESTS" = 1 ] && printf '%s' "$path" | grep -Eq '^(test|reference-test|accuracy-bench)\.html$|^test/|^VERSION$'; then
    continue
  fi
  case "$s" in 404|403|410) ok "$path -> HTTP $s" ;; *) bad "$path -> HTTP $s (expected 404)" ;; esac
done
fetch "js/" listing
if grep -qi '<title>Index of\|Directory listing' "$TMP/listing.hh" 2>/dev/null; then bad "directory listing is on"; fi
case "$(status listing)" in 200) bad "js/ answers 200 (directory listing?)" ;; *) ok "no directory listing (js/ -> HTTP $(status listing))" ;; esac
fetch "does-not-exist.html" notfound
expect_status notfound 404 "unknown file"
expect_header notfound content-security-policy "default-src 'self'" "CSP on 404 responses too"

echo "[5] Sub-path and trailing slash"
case "$BASE" in
  */*/*/*)
    # shellcheck disable=SC2086
    loc=$(curl $CURL_OPTS -o /dev/null -D - "$BASE" 2>/dev/null | tr -d '\r' | grep -i '^location:' | tail -1)
    if printf '%s' "$loc" | grep -q '/$'; then ok "sub-path without slash is redirected ($loc)"; else bad "sub-path without slash: no redirect to .../"; fi ;;
  *) ok "installed at the root" ;;
esac

echo
echo "Result: $PASS ok, $FAIL errors, $WARN warnings"
[ "$FAIL" -eq 0 ]
