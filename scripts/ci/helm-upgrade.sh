#!/usr/bin/env bash
# `helm upgrade --install "$@"`, serialized against the other service pipelines.
#
# Every backend pipeline (iac/lib/cicd-stack.ts) upgrades the same `coffeeshop`
# release, so two approved at once collide on Helm's release lock: the second fails
# with "another operation (install/upgrade/rollback) is in progress", or loses the race
# to write the next release revision. Those two errors mean "wait for the other
# upgrade", so this retries them; any other failure fails at once, and the wait is
# bounded so a release left pending by a killed build cannot hold a pipeline forever.
set -euo pipefail

attempts="${HELM_LOCK_ATTEMPTS:-40}"
interval="${HELM_LOCK_INTERVAL:-30}"

for ((i = 1; i <= attempts; i++)); do
  if out=$(helm upgrade --install "$@" 2>&1); then
    echo "$out"
    exit 0
  fi
  echo "$out" >&2
  if ! grep -qE 'another operation \(install/upgrade/rollback\) is in progress|sh\.helm\.release\.v1\.[^ ]+ already exists' <<<"$out"; then
    exit 1
  fi
  echo "release is locked by another upgrade (attempt $i/$attempts); retrying in ${interval}s" >&2
  sleep "$interval"
done
echo "gave up after $attempts attempts: the release is still locked" >&2
exit 1
