#!/usr/bin/env bash
# The check of this repo. `just check` and crate's merge queue both run this file, so green means the same in both.
# Runs where the tools are: in the workspace (crate run), or in the check of a change on the server.
# The steps are the justfile's. Each one runs even when one before it failed, so one run shows every fault.
set -uo pipefail
cd "$(dirname "$0")/.." || exit

# Packages, from the lockfile and frozen, when they are not current.
[ node_modules/.package-lock.json -nt package-lock.json ] || npm ci || exit

failed=()
for step in format lint types test; do
  just "$step" || failed+=("$step")
done
if ((${#failed[@]})); then
  echo "check failed: ${failed[*]}" >&2
  exit 1
fi
echo "check passed"
