#!/bin/bash
# Starts Dromedraft on macOS: double-click.
# macOS asks on the first start. Then choose right-click > Open.
cd "$(dirname "$0")" || exit 1
[ -f serve.py ] || cd ../.. || exit 1
if ! python3 -c 'import sys' >/dev/null 2>&1; then
  echo 'Python 3 was not found.'
  echo 'Please install it once: https://www.python.org/downloads/'
  exit 1
fi
exec python3 serve.py --open
