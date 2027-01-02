#!/usr/bin/env bash
# Prepare a delegated cgroup v2 subtree for Gate 1 (browser memory
# containment) tests — idempotent, run via sudo:
#
#   sudo bash scripts/prepare-test-cgroup.sh <pid> <label> [base]
#
# Layout created (owner: the invoking user, SUDO_UID):
#
#   <base>/                     process-free; subtree_control carries memory
#   <base>/<label>/             unique per-test-file root
#   <base>/<label>/service/     <pid> is moved here — the delegation
#                               precondition: migrating a process requires
#                               write access to the SOURCE cgroup's
#                               cgroup.procs, so the test runner must first
#                               live in a user-owned cgroup
#
# Without sudo this script cannot create the subtree under /sys/fs/cgroup
# on a first run; the test helper surfaces that as a loud failure (never a
# silent skip) when cgroup v2 with the memory controller is present.
set -euo pipefail

PID="${1:?usage: prepare-test-cgroup.sh <pid> <label> [base]}"
LABEL="${2:?usage: prepare-test-cgroup.sh <pid> <label> [base]}"
BASE="${3:-/sys/fs/cgroup/edgereader-tests}"

if [ "$(id -u)" != "0" ]; then
  echo "prepare-test-cgroup.sh: must run as root (sudo)" >&2
  exit 1
fi
if [ -z "${SUDO_UID:-}" ] || [ -z "${SUDO_GID:-}" ]; then
  echo "prepare-test-cgroup.sh: run via sudo (SUDO_UID/SUDO_GID required)" >&2
  exit 1
fi
if [ ! -f /sys/fs/cgroup/cgroup.controllers ]; then
  echo "prepare-test-cgroup.sh: cgroup v2 is not mounted at /sys/fs/cgroup" >&2
  exit 1
fi
if ! grep -qw memory /sys/fs/cgroup/cgroup.controllers; then
  echo "prepare-test-cgroup.sh: memory controller unavailable" >&2
  exit 1
fi
if ! grep -qw pids /sys/fs/cgroup/cgroup.controllers; then
  echo "prepare-test-cgroup.sh: pids controller unavailable" >&2
  exit 1
fi
if [[ ! "$PID" =~ ^[1-9][0-9]*$ || ! "$LABEL" =~ ^[a-zA-Z0-9_-]+$ ||
      ! "$BASE" =~ ^/sys/fs/cgroup/edgereader-tests[a-zA-Z0-9_-]*$ ]]; then
  echo "prepare-test-cgroup.sh: invalid pid, label or base" >&2
  exit 1
fi

mkdir -p "$BASE"
if ! grep -qw memory "$BASE/cgroup.subtree_control" 2>/dev/null; then
  echo "+memory" > "$BASE/cgroup.subtree_control"
fi
if ! grep -qw pids "$BASE/cgroup.subtree_control" 2>/dev/null; then
  echo "+pids" > "$BASE/cgroup.subtree_control"
fi

mkdir -p "$BASE/$LABEL"
if ! grep -qw memory "$BASE/$LABEL/cgroup.subtree_control" 2>/dev/null; then
  echo "+memory" > "$BASE/$LABEL/cgroup.subtree_control"
fi
if ! grep -qw pids "$BASE/$LABEL/cgroup.subtree_control" 2>/dev/null; then
  echo "+pids" > "$BASE/$LABEL/cgroup.subtree_control"
fi

mkdir -p "$BASE/$LABEL/service"
# Ownership is the delegation: cgroup.procs of every directory in the
# subtree becomes writable by the test user, enabling user->user migration
# of spawned bridge processes.
chown -R "$SUDO_UID:$SUDO_GID" "$BASE/$LABEL"

# Move the calling test process into its service cgroup (root performs the
# cross-owner move from the default user slice on the first run).
echo "$PID" > "$BASE/$LABEL/service/cgroup.procs"

echo "prepared $BASE/$LABEL (pid $PID in service/)"
