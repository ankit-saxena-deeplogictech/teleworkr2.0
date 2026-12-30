#!/bin/sh
# Foreground entry point for the Teleworkr backend service account.
set -eu
umask 077
here=$(CDPATH= cd -P -- "$(dirname -- "$0")" && pwd)
root=${MONKSHU_ROOT:-"$here/../../../../../monkshu"}
export NODE_ENV=production
node "$here/check-production.cjs" --host "$root"
# Start Node directly. Legacy wrappers can override process-wide TLS settings.
exec node --preserve-symlinks --trace-warnings "$root/backend/server/server.js"
