#!/usr/bin/env bash
# `helm upgrade --install "$@"`, serialized against the other service pipelines.
#
# Every backend pipeline (iac/lib/cicd-stack.ts) upgrades the same `coffeeshop`
# release, so two approved at once collide on Helm's release lock. The loser fails
# with one of three errors, all of which mean "wait for the other upgrade":
#   - "another operation (install/upgrade/rollback) is in progress"  (lock held)
#   - "secret sh.helm.release.v1.<name>.v<N> already exists"         (lost the race to
#                                                                      write revision N)
#   - "cannot re-use a name that is still in use"                     (first-ever install:
#                                                                      both saw no release
#                                                                      and both installed)
# Those are retried; any other failure fails at once.
#
# The wait is bounded, so a release left pending by a killed build cannot hold a
# pipeline forever. Default budget: 24 attempts, 30 s apart = at most 23 sleeps =
# 11.5 min of waiting. That outlasts the holder, whose upgrade is itself capped by
# `--timeout 10m` (Helm releases the lock when it ends, deployed or failed). It also
# has to fit the deploy CodeBuild project's timeout (iac/lib/cicd-stack.ts, 30 min):
# ~2 min install (kubectl, helm, kubeconfig) + 11.5 min waiting here + 10 min for our
# own upgrade + `kubectl rollout status --timeout=300s` = 28.5 min at worst. Raise
# either side only together with the other; engine/tests/sample-coffeeshop.test.ts
# checks the sum against the synthesized template.
#
# Retry matching is tested by scripts/ci/helm-upgrade.test.sh (a fake `helm` on PATH).
set -euo pipefail

attempts="${HELM_LOCK_ATTEMPTS:-24}"
interval="${HELM_LOCK_INTERVAL:-30}"
retryable='another operation \(install/upgrade/rollback\) is in progress|sh\.helm\.release\.v1\.[^ ]+ already exists|cannot re-use a name that is still in use'

for ((i = 1; i <= attempts; i++)); do
  if out=$(helm upgrade --install "$@" 2>&1); then
    echo "$out"
    exit 0
  fi
  echo "$out" >&2
  if ! grep -qE "$retryable" <<<"$out"; then
    exit 1
  fi
  if ((i == attempts)); then
    break
  fi
  echo "release is locked by another upgrade (attempt $i/$attempts); retrying in ${interval}s" >&2
  sleep "$interval"
done
echo "gave up after $attempts attempts: the release is still locked" >&2
exit 1
