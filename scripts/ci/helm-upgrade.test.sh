#!/usr/bin/env bash
# Tests for helm-upgrade.sh's retry matching, against a fake `helm` on PATH.
# No cluster, no network: `bash scripts/ci/helm-upgrade.test.sh` exits 0 when all pass.
#
# Each case scripts what the fake helm prints and returns on successive calls, then
# checks how many times the wrapper called it and how the wrapper exited.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
wrapper="$here/helm-upgrade.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/bin"
cat >"$work/bin/helm" <<'FAKE'
#!/usr/bin/env bash
# Call N answers with line N of $FAKE_HELM_SCRIPT: "<exit code>|<message>".
# Past the end, it keeps answering with the last line.
n=$(($(cat "$FAKE_HELM_CALLS" 2>/dev/null || echo 0) + 1))
echo "$n" >"$FAKE_HELM_CALLS"
total=$(wc -l <"$FAKE_HELM_SCRIPT")
line=$(sed -n "$((n <= total ? n : total))p" "$FAKE_HELM_SCRIPT")
msg="${line#*|}"
code="${line%%|*}"
if [ "$code" = 0 ]; then echo "$msg"; else echo "$msg" >&2; fi
exit "$code"
FAKE
chmod +x "$work/bin/helm"

failed=0
# case <name> <expected exit> <expected helm calls> <script line>...
case_() {
  local name="$1" want_exit="$2" want_calls="$3"
  shift 3
  printf '%s\n' "$@" >"$work/script"
  rm -f "$work/calls"
  local got_exit=0
  PATH="$work/bin:$PATH" FAKE_HELM_SCRIPT="$work/script" FAKE_HELM_CALLS="$work/calls" \
    HELM_LOCK_ATTEMPTS=4 HELM_LOCK_INTERVAL=0 \
    bash "$wrapper" coffeeshop k8s/coffeeshop >"$work/out" 2>&1 || got_exit=$?
  local got_calls
  got_calls=$(cat "$work/calls")
  if [ "$got_exit" = "$want_exit" ] && [ "$got_calls" = "$want_calls" ]; then
    echo "ok   $name"
  else
    echo "FAIL $name: exit $got_exit (want $want_exit), helm calls $got_calls (want $want_calls)"
    sed 's/^/     | /' "$work/out"
    failed=1
  fi
}

LOCKED='Error: UPGRADE FAILED: another operation (install/upgrade/rollback) is in progress'
RACED='Error: UPGRADE FAILED: create: failed to create: secrets "sh.helm.release.v1.coffeeshop.v7" already exists'
FIRST='Error: INSTALLATION FAILED: cannot re-use a name that is still in use'
OK='Release "coffeeshop" has been upgraded. Happy Helming!'

case_ "succeeds first time"                          0 1 "0|$OK"
case_ "retries a held release lock"                  0 3 "1|$LOCKED" "1|$LOCKED" "0|$OK"
case_ "retries a lost revision race"                 0 2 "1|$RACED" "0|$OK"
case_ "retries a first-ever concurrent install"      0 2 "1|$FIRST" "0|$OK"
case_ "fails at once on any other error"             1 1 "1|Error: UPGRADE FAILED: template: coffeeshop/templates/x.yaml:3: bad"
case_ "a non-lock error after a lock error is final" 1 2 "1|$LOCKED" "1|Error: Kubernetes cluster unreachable"
case_ "gives up after HELM_LOCK_ATTEMPTS"            1 4 "1|$LOCKED"

if ! grep -q "gave up after 4 attempts" "$work/out"; then
  echo "FAIL give-up message missing"
  failed=1
fi

exit "$failed"
