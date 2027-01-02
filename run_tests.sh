#!/usr/bin/env bash
# run_tests.sh — runs this project's FULL test suite.
#
# flosDevBox hub convention (Home Repo AGENTS.md): every workspace ships
# this script at its root. Same name, same location, same contract:
#   - exit code 0 = suite green, non-zero = failures
#   - unfiltered output of the real test runner
#   - no arguments; the runner's own env vars pass through as-is
#   - PREFERRED entry: agents and autorun hooks invoke this script, never the runner directly
# Node projects use the same runner invocation: `npm test`.
# NOTE: this is the TEST SUITE only — the one documented check command
# (`npm run check` = typecheck + lint + tests) still stands for shipping.
set -euo pipefail
cd "$(dirname "$0")"
npm test
