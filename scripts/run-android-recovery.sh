#!/usr/bin/env bash
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${ANDROID_SERIAL:-}" == emulator-* ]]

device() { timeout 20 adb -s "$ANDROID_SERIAL" "$@"; }
flow() {
  echo "Checking Android recovery: $1"
  local result=0
  timeout "${2:-240}" maestro --device "$ANDROID_SERIAL" test \
    --debug-output="$RUNNER_TEMP/$1-debug" --format JUNIT --output "$RUNNER_TEMP/$1.xml" \
    -e PHONE_A="$PHASE2_PHONE_A" -e PHONE_B="$PHASE2_PHONE_B" -e PIN="$PHASE2_TEST_PIN" \
    ".maestro/$1.yml" >"$RUNNER_TEMP/$1.log" 2>&1 || result=$?
  if (( result != 0 )); then
    echo "Android recovery flow exited with status $result."
    python3 scripts/android-evidence.py --diagnose "$1" || echo 'Android recovery diagnostics unavailable.'
    device exec-out uiautomator dump /dev/tty 2>/dev/null |
      python3 scripts/android-evidence.py --screen || echo 'Android recovery screen diagnostics unavailable.'
    return "$result"
  fi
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

(
  fixture=$(mktemp -d "$RUNNER_TEMP/android-upload-XXXXXXXX")
  proxy_pid=
  cleanup_upload_hold() {
    local result=$?
    trap - EXIT
    if (( result != 0 )); then
      echo 'Android upload fixture event counts:'
      grep -Ex 'upload|interrupted|client-cancelled|hold-timeout|unexpected-upload|create|delivered|create-status [1-5][0-9]{2}' "$fixture/events" |
        sort | uniq -c || true
    fi
    device reverse tcp:54321 tcp:54321 || result=1
    if [[ -n "$proxy_pid" ]]; then
      kill "$proxy_pid" 2>/dev/null || true
      wait "$proxy_pid" 2>/dev/null || true
    fi
    rm -rf -- "$fixture" || result=1
    exit "$result"
  }
  trap cleanup_upload_hold EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM

  touch "$fixture/events"
  node scripts/android-upload-hold.ts "$fixture" &
  proxy_pid=$!
  for _ in {1..50}; do
    kill -0 "$proxy_pid"
    if [[ -f "$fixture/ready" ]]; then break; fi
    sleep 0.1
  done
  [[ -f "$fixture/ready" ]] || { echo 'Android upload fixture did not start.' >&2; exit 1; }

  require_event_count() {
    local count
    count=$(grep -Fxc -- "$1" "$fixture/events" || true)
    if [[ "$count" != "$2" ]]; then
      echo "Expected $2 Android fixture $1 events. Observed $count." >&2
      return 1
    fi
  }
  wait_for_event() {
    local events=$1
    local seconds=$2
    local attempt
    for (( attempt=0; attempt<seconds; attempt++ )); do
      if grep -Exq -- "$events" "$fixture/events"; then return 0; fi
      sleep 1
    done
    echo "Timed out waiting for Android fixture event $events." >&2
    return 1
  }

  device reverse tcp:54321 tcp:54329
  flow recovery-upload-hold 200
  require_event_count upload 1
  require_event_count create 0

  # B is signed in. Reject the held request unless the client closed it on logout.
  touch "$fixture/reject"
  wait_for_event 'interrupted|client-cancelled' 5
  require_event_count hold-timeout 0
  flow recovery-upload-isolation 160
  require_event_count upload 1
  require_event_count unexpected-upload 0
  require_event_count create 0

  # B is signed out. Resident A can now sign back in and retry.
  touch "$fixture/release"
  flow recovery-upload-resume 100
  wait_for_event delivered 65
  require_event_count create 1
  require_event_count delivered 1
  node scripts/verify-android-upload-receipt.ts "$fixture"

  flow recovery-upload-receipt 160
  require_event_count unexpected-upload 0
  require_event_count create 1
  require_event_count delivered 1
)
touch "$RUNNER_TEMP/recovery-upload-switch-verified"
