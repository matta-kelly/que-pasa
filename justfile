# que-pasa commands. Node runs in the workspace's tools member, never on the host: crate makes the workspace from
# crate.toml.

# List the commands
default:
    @just --list

# Run the four commands below in the workspace, as crate runs them before a land. Each runs even when one before it failed.
check: up
    #!/usr/bin/env bash
    failed=
    for command in format lint types test; do crate run just "$command" || failed+=" $command"; done
    [ -z "$failed" ] || { echo "check failed:$failed" >&2; exit 1; }

# Run a command in the workspace, from the repo folder: `just run npm install zod`
run +command: up
    @crate run {{command}}

# Make this checkout's workspace, or start what stopped. A second up changes nothing.
up:
    @crate up

# Remove this checkout's workspace: its containers, volumes and network.
down:
    @crate down

# The four commands, by the names every repo has. Each runs in the dev image, where the packages are: from the repo folder
# on the host, `just run just lint`. A step only reads: it reports, and changes no file that git tracks. In format, lint
# and test both parts run, so one run shows every finding.

# Is it written our way? Prettier, then shfmt for the shell scripts. The fix: `just run npx prettier --write .` and
# `just run shfmt -i 2 -ci -w scripts`
format:
    #!/usr/bin/env bash
    set -uo pipefail
    failed=0
    npx prettier --check . || failed=1
    shfmt -i 2 -ci -d scripts || failed=1
    exit "$failed"

# Does it follow our rules? Oxlint (oxlint.config.ts), then shellcheck for the shell scripts. The fix is by hand, or
# `just run npx oxlint --fix` for what Oxlint can fix.
lint:
    #!/usr/bin/env bash
    set -uo pipefail
    failed=0
    npx oxlint || failed=1
    shellcheck scripts/*.sh || failed=1
    exit "$failed"

# Do the parts fit? The fix is by hand.
types:
    npx tsc --noEmit

# Does it behave? Vitest, then each export of the packed tarball (scripts/package.test.sh), whose prepack builds what
# another project installs (dist/, which git ignores). A pipeline log is read after the run, so it names each test. The
# fix is by hand.
test:
    #!/usr/bin/env bash
    set -uo pipefail
    failed=0
    reporter=dot
    [ -z "${CI:-}" ] || reporter=verbose
    npx vitest run --reporter="$reporter" || failed=1
    scripts/package.test.sh || failed=1
    exit "$failed"
