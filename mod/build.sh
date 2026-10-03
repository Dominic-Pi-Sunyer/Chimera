#!/usr/bin/env bash
# The build is mod/build.mjs (pnpm mod:build / pnpm mod:install), which runs on
# Windows too; this keeps ./mod/build.sh [--install] working on macOS/Linux.
exec node "$(dirname "$0")/build.mjs" "$@"
