#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${ANDROID_SERIAL:-}" == emulator-* ]]

device() { timeout 20 adb -s "$ANDROID_SERIAL" "$@"; }
flow() {
  echo "Checking Android recovery: $1"
  timeout 240 maestro --device "$ANDROID_SERIAL" test \
    --debug-output="$RUNNER_TEMP/$1-debug" --format JUNIT --output "$RUNNER_TEMP/$1.xml" \
    -e PHONE_A="$PHASE2_PHONE_A" -e PHONE_B="$PHASE2_PHONE_B" -e PIN="$PHASE2_TEST_PIN" \
    ".maestro/$1.yml" >"$RUNNER_TEMP/$1.log" 2>&1
}

# Only the disposable emulator is affected. Leave Maestro's own transport intact.
reconnect() {
  device shell svc wifi enable
  device shell svc data enable
  device reverse tcp:54321 tcp:54321
}
flow recovery-capture
trap reconnect EXIT
device reverse --remove tcp:54321
device shell svc wifi disable
device shell svc data disable
flow recovery-offline
reconnect
trap - EXIT
flow recovery-reconnect
