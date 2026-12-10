#!/bin/sh
# Offline fixture execution. Dependency installation is separate.
set -eu
HERE=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
RUN=$(mktemp -d)
trap 'rm -rf -- "$RUN"' EXIT
mkdir -p "$RUN/home" "$RUN/storage" "$RUN/tmp"
run() {
  env -i PATH="$PATH" HOME="$RUN/home" TMPDIR="$RUN/tmp" \
    APIFY_LOCAL_STORAGE_DIR="$RUN/storage/$1" \
    ACTOR_TEST_PAY_PER_EVENT="$2" PPE_FIXTURE_STATE="$RUN/operation-ledger.json" \
    EDGEREADER_BASELINE_DIR="${EDGEREADER_BASELINE_DIR:-$HERE/../../..}" \
    node "$HERE/$1-acceptance.mjs"
}
run static 0
run billing 1
