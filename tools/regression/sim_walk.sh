#!/bin/bash
# Scripted walk in the Xcode iOS Simulator (plan.md "Testing strategy").
#
# Why: every test-mode checkpoint is tested in the Simulator only, with no
# one clicking. This script launches the app fresh, loads a frozen trip
# through the debug-only Simulator driver (app/src/lib/simTest.ts: the
# script writes Documents/simtest/command.json and pings the app with a
# Darwin notification), plays a GPS track with `simctl location start`,
# fires timed actions, and copies everything the app wrote back to the Mac:
# the cue log, driver logs, test-mode sessions, plus CPU/memory samples.
#
# The app must be a Debug build whose web bundle was built with
# VITE_SIMTEST=1 (use --build). Otherwise the driver is absent and the
# script stops at "waiting for driver".
#
# Usage:
#   tools/regression/sim_walk.sh --out NAME [--build]
#       [--trip tools/regression/reference_trip.json]
#       [--track tools/regression/reference_track.waypoints]
#       [--at SECONDS:ACTION]...      (repeatable; seconds after GPS starts)
#       [--interval S]                 seconds between Simulator fixes (default 1)
#       [--duration S]                 stop S seconds after GPS starts, arrived
#                                      or not (default: wait for arrival)
#       [--pre ACTION]...              driver action sent before load-trip
#                                      (repeatable), e.g. --pre 'test-mode?on=1'
#       [--plan ACTION]                plan the trip with the driver instead of
#                                      load-trip (180 s ack timeout), e.g.
#                                      --plan 'plan-preset?name=russ_robbie__Route_12'
#                                      or --plan 'plan-nl?text=...'; --trip unused
#       [--seed-logs DIR]              copy DIR's session folders into the app's
#                                      Documents/PharosTestLogs before launch
#                                      (Test logs screen tests, CP6)
#       [--post ACTION]...             after the walk, once navigation has
#                                      stopped (repeatable): cmd:<driver action>,
#                                      screenshot:NAME (NAME.png in the run
#                                      folder) or sleep:S. If a share-session
#                                      made a zip, it is copied to share.zip.
#
# ACTION is one of:
#   background | foreground | terminate | launch | cmd:<driver action>[?k=v&...]
#   | screenshot:NAME (NAME.png in the run folder, mid-walk)
#   e.g.  --at 60:background --at 120:foreground --at 90:cmd:mark-corner
# After `terminate`, a later `launch`/`foreground` waits for the driver to be
# ready again. At the end, an open native test log (native-log-start) is
# closed with native-log-stop, so its counters land in simtest/native-log.json.
#
# Output: tools/regression/runs/NAME/
#   simtest/            cues.jsonl, actions.jsonl, state.json (from the app)
#   PharosTestLogs/     test-mode sessions, when test mode was on
#   cpu.csv             t_s, app %CPU, app RSS KB, WebContent %CPU, WebContent RSS KB
#   run.json            parameters, timings, exit status
set -euo pipefail

export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
DEV="Pharos iPhone 17 Pro (iOS 26.4)"
BUNDLE=org.pharos.app
DD=~/Library/Developer/Xcode/DerivedData/Pharos-sim
APP=$DD/Build/Products/Debug-iphonesimulator/App.app

OUT=""
BUILD=0
TRIP="$HERE/reference_trip.json"
TRACK="$HERE/reference_track.waypoints"
SPEED=1.4
INTERVAL=1
FIXED_DUR=""
ATS=()
PRES=()
POSTS=()
PLAN=""
SEED=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    --build) BUILD=1; shift ;;
    --trip) TRIP="$2"; shift 2 ;;
    --track) TRACK="$2"; shift 2 ;;
    --at) ATS+=("$2"); shift 2 ;;
    --interval) INTERVAL="$2"; shift 2 ;;
    --duration) FIXED_DUR="$2"; shift 2 ;;
    --pre) PRES+=("$2"); shift 2 ;;
    --post) POSTS+=("$2"); shift 2 ;;
    --plan) PLAN="$2"; shift 2 ;;
    --seed-logs) SEED="$2"; shift 2 ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done
[[ -n "$OUT" ]] || { echo "--out NAME is required" >&2; exit 2; }
[[ -f "$TRIP" && -f "$TRACK" ]] || { echo "trip or track not found" >&2; exit 2; }

UDID=$(xcrun simctl list devices | grep -F "$DEV (" | grep -oE '[0-9A-F-]{36}' | head -1)
[[ -n "$UDID" ]] || { echo "Simulator '$DEV' not found" >&2; exit 1; }
RUN="$HERE/runs/$OUT"
rm -rf "$RUN"; mkdir -p "$RUN"
log() { echo "[sim_walk $(date +%H:%M:%S)] $*"; }

if [[ $BUILD -eq 1 ]]; then
  log "building web bundle with VITE_SIMTEST=1 and the Debug app"
  (cd "$REPO/app" && VITE_SIMTEST=1 npm run build >/dev/null && npx cap copy ios >/dev/null)
  (cd "$REPO/app/ios/App" && xcodebuild -workspace App.xcworkspace -scheme App -configuration Debug \
    -destination "platform=iOS Simulator,id=$UDID" \
    -derivedDataPath $DD -clonedSourcePackagesDirPath $DD/SourcePackages \
    -skipMacroValidation -skipPackagePluginValidation \
    CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER= \
    IPHONEOS_DEPLOYMENT_TARGET=17.0 build -quiet)
fi

log "booting $DEV"
xcrun simctl boot "$UDID" 2>/dev/null || true
xcrun simctl bootstatus "$UDID" >/dev/null
xcrun simctl terminate "$UDID" "$BUNDLE" 2>/dev/null || true
xcrun simctl install "$UDID" "$APP"
xcrun simctl privacy "$UDID" grant location-always "$BUNDLE"
xcrun simctl privacy "$UDID" grant motion "$BUNDLE" 2>/dev/null || true
xcrun simctl spawn "$UDID" launchctl kickstart -k system/com.apple.locationd 2>/dev/null || true
sleep 2

DATA=$(xcrun simctl get_app_container "$UDID" "$BUNDLE" data)
DOCS="$DATA/Documents"
rm -rf "$DOCS/simtest" "$DOCS/PharosTestLogs"
if [[ -n "$SEED" ]]; then
  mkdir -p "$DOCS/PharosTestLogs" && cp -R "$SEED"/. "$DOCS/PharosTestLogs/"
  log "seeded $(ls "$SEED" | wc -l | tr -d ' ') session folders from $SEED"
fi
mkdir -p "$DOCS/simtest"
TRIPFILE="trip_$(basename "$TRIP")"
cp "$TRIP" "$DOCS/simtest/$TRIPFILE"

FIRST=$(head -1 "$TRACK")
xcrun simctl location "$UDID" clear 2>/dev/null || true
xcrun simctl location "$UDID" set "$FIRST"

wait_for() { # wait_for <seconds> <description> <shell test...>
  local limit=$1 what=$2; shift 2
  local i=0
  while ! "$@" 2>/dev/null; do
    i=$((i + 1))
    if [[ $i -ge $((limit * 4)) ]]; then log "timed out waiting for $what"; return 1; fi
    sleep 0.25
  done
}
CMD_N=0
LAST_ID=""
# send "<action>[?k=v&...]"  -- write the command, ping the app, wait for its ack.
# Returns 1 if the app did not acknowledge within 15 s.
send() { # send <action> [ack timeout s]
  CMD_N=$((CMD_N + 1)); LAST_ID="c$CMD_N"
  node -e '
    const [spec, id, out] = process.argv.slice(1);
    const q = spec.indexOf("?");
    const action = q < 0 ? spec : spec.slice(0, q);
    const params = Object.fromEntries(new URLSearchParams(q < 0 ? "" : spec.slice(q + 1)));
    require("fs").writeFileSync(out, JSON.stringify({ id, action, params }));
  ' "$1" "$LAST_ID" "$DOCS/simtest/command.json"
  xcrun simctl spawn "$UDID" notifyutil -p org.pharos.simtest.command >/dev/null
  wait_for "${2:-15}" "ack for $1" grep -q "\"id\":\"$LAST_ID\"" "$DOCS/simtest/actions.jsonl"
}
last_ok() { grep "\"id\":\"$LAST_ID\"" "$DOCS/simtest/actions.jsonl" | grep -q '"ok":true'; }
nav_running() {
  send dump-state >/dev/null && grep -q '"running":true' "$DOCS/simtest/state.json"
}

log "launching app"
xcrun simctl launch "$UDID" "$BUNDLE" >/dev/null
wait_for 30 "driver (is this a VITE_SIMTEST=1 build?)" test -s "$DOCS/simtest/ready.json" || exit 1

# Test mode persists in the app's localStorage across runs: start every
# run with it off; --pre 'test-mode?on=1' turns it on for this run.
send "test-mode?on=0" && last_ok || { cat "$DOCS/simtest/actions.jsonl"; exit 1; }
for pre in "${PRES[@]+"${PRES[@]}"}"; do
  log "pre: $pre"
  send "$pre" && last_ok || { cat "$DOCS/simtest/actions.jsonl"; exit 1; }
done
if [[ -n "$PLAN" ]]; then
  log "planning: $PLAN"
  send "$PLAN" 180 && last_ok || { cat "$DOCS/simtest/actions.jsonl"; exit 1; }
else
  log "loading trip $TRIPFILE"
  send "load-trip?file=$TRIPFILE" && last_ok || { cat "$DOCS/simtest/actions.jsonl"; exit 1; }
fi
# Navigate auto-starts with a trip; fall back to an explicit start.
if ! wait_for 10 "auto-start" nav_running; then
  log "no auto-start; sending start"
  send start || true
  wait_for 15 "navigation running" nav_running || { cat "$DOCS/simtest/state.json"; exit 1; }
fi
log "navigation running"

# Duration of the playback: path length / speed.
DUR=$(node -e '
  const fs=require("fs");const pts=fs.readFileSync(process.argv[1],"utf8").trim().split("\n").map(l=>l.split(",").map(Number));
  const R=6371008.8,r=d=>d*Math.PI/180;let m=0;
  for(let i=1;i<pts.length;i++){const[a1,o1]=pts[i-1],[a2,o2]=pts[i];const h=Math.sin(r(a2-a1)/2)**2+Math.cos(r(a1))*Math.cos(r(a2))*Math.sin(r(o2-o1)/2)**2;m+=2*R*Math.asin(Math.sqrt(h));}
  console.log(Math.ceil(m/Number(process.argv[2])));' "$TRACK" "$SPEED")
log "playing $(wc -l < "$TRACK" | tr -d ' ') waypoints at $SPEED m/s (~${DUR}s)"

# CPU / memory sampler (app + its WebKit WebContent process).
LAUNCHD=$(pgrep -f "launchd_sim.*$UDID" | head -1 || true)
sampler() {
  # Never let a transient ps/pgrep failure (or SIGPIPE) end the sampler.
  set +e +o pipefail
  echo "t_s,app_cpu,app_rss_kb,wc_cpu,wc_rss_kb" > "$RUN/cpu.csv"
  local t=0
  while true; do
    local app wc a w
    app=$(pgrep -f "Devices/$UDID/data/Containers/Bundle/Application/.*/App.app/App$" | head -1 || true)
    wc=$(ps -A -o pid=,ppid=,command= | awk -v l="$LAUNCHD" '$2==l && /WebContentExtension/ && !p {print $1; p=1}')
    a=$([[ -n "$app" ]] && ps -o %cpu=,rss= -p "$app" | awk '{print $1","$2}' || echo ",")
    w=$([[ -n "$wc" ]] && ps -o %cpu=,rss= -p "$wc" | awk '{print $1","$2}' || echo ",")
    echo "$t,$a,$w" >> "$RUN/cpu.csv"
    t=$((t + 1)); sleep 1
  done
}
sampler & SAMPLER=$!
trap 'kill $SAMPLER 2>/dev/null || true' EXIT

T0=$(date +%s)
xcrun simctl location "$UDID" start --speed="$SPEED" --interval="$INTERVAL" - < "$TRACK"

# Timed actions, in order of time.
SORTED=()
if [[ ${#ATS[@]} -gt 0 ]]; then
  while IFS= read -r line; do SORTED+=("$line"); done < <(printf '%s\n' "${ATS[@]}" | sort -t: -k1,1n)
fi
for at in "${SORTED[@]+"${SORTED[@]}"}"; do
  sec=${at%%:*}; act=${at#*:}
  now=$(( $(date +%s) - T0 ))
  [[ $sec -gt $now ]] && sleep $((sec - now))
  log "t=${sec}s action $act"
  case "$act" in
    background) xcrun simctl launch "$UDID" com.apple.Preferences >/dev/null ;;
    foreground|launch)
      xcrun simctl launch "$UDID" "$BUNDLE" >/dev/null
      if [[ ${TERMINATED:-0} -eq 1 ]]; then
        wait_for 30 "driver after relaunch" test -s "$DOCS/simtest/ready.json" || true
        TERMINATED=0
      fi ;;
    terminate)
      xcrun simctl terminate "$UDID" "$BUNDLE"
      rm -f "$DOCS/simtest/ready.json"; TERMINATED=1 ;;
    cmd:*) send "${act#cmd:}" || log "warning: no ack for ${act#cmd:} (app backgrounded or closed?)" ;;
    screenshot:*) xcrun simctl io "$UDID" screenshot "$RUN/${act#screenshot:}.png" >/dev/null 2>&1 \
                    || log "warning: screenshot failed" ;;
    *) log "unknown action $act"; exit 2 ;;
  esac
done

# Wait for arrival. Simulator playback runs slower than path/speed, so the
# estimate only says when to start checking; MAXS is the safety net.
MAXS=$((DUR * 2 + 60))
ARRIVED=false
if [[ -n "$FIXED_DUR" ]]; then
  now=$(( $(date +%s) - T0 ))
  [[ $FIXED_DUR -gt $now ]] && sleep $((FIXED_DUR - now))
  log "fixed duration ${FIXED_DUR}s reached"
fi
while [[ -z "$FIXED_DUR" ]]; do
  now=$(( $(date +%s) - T0 ))
  if [[ $now -ge $DUR ]] && send dump-state >/dev/null && grep -q '"arrived":true' "$DOCS/simtest/state.json"; then
    ARRIVED=true; log "arrived at t=${now}s"; sleep 5; break
  fi
  if [[ $now -ge $MAXS ]]; then log "not arrived after ${MAXS}s; collecting anyway"; break; fi
  sleep 5
done
ELAPSED=$(( $(date +%s) - T0 ))

log "walk done; collecting"
send dump-state || log "warning: no ack for dump-state"
cp "$DOCS/simtest/state.json" "$RUN/state_end.json" 2>/dev/null || true
# Close the native log only if this run opened it directly (CP1-style
# native-log-start). A test-mode session owns its own log: closing it here,
# before `stop`, would strip seq from the session's last fixes.
if [[ "${ATS[*]+${ATS[*]}} ${PRES[*]+${PRES[*]}}" == *native-log-start* ]] &&
   grep -q '"nativeLog":{[^}]*"open":true' "$DOCS/simtest/state.json" 2>/dev/null; then
  send native-log-stop || log "warning: no ack for native-log-stop"
fi
send stop || log "warning: no ack for stop"
for post in "${POSTS[@]+"${POSTS[@]}"}"; do
  log "post: $post"
  case "$post" in
    cmd:*) send "${post#cmd:}" || log "warning: no ack for ${post#cmd:}"
           last_ok || log "warning: ${post#cmd:} failed: $(grep "\"id\":\"$LAST_ID\"" "$DOCS/simtest/actions.jsonl")" ;;
    screenshot:*) xcrun simctl io "$UDID" screenshot "$RUN/${post#screenshot:}.png" >/dev/null 2>&1 \
                    || log "warning: screenshot failed" ;;
    sleep:*) sleep "${post#sleep:}" ;;
    *) log "unknown post action $post"; exit 2 ;;
  esac
done
if [[ -s "$DOCS/simtest/share.json" ]]; then
  ZIP=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).zip)' "$DOCS/simtest/share.json")
  cp "$ZIP" "$RUN/share.zip" && log "share zip -> $RUN/share.zip" || log "warning: share zip $ZIP not found"
fi
xcrun simctl location "$UDID" clear || true
kill $SAMPLER 2>/dev/null || true
# Leave test mode off: the flag persists in localStorage, and the next run
# must launch with it off (else capture starts at launch, before that run's
# own test-mode?on=0, and a flag-off run is not clean).
send "test-mode?on=0" || log "warning: no ack for test-mode?on=0"
cp -R "$DOCS/simtest" "$RUN/simtest"
[[ -d "$DOCS/PharosTestLogs" ]] && cp -R "$DOCS/PharosTestLogs" "$RUN/PharosTestLogs"
cat > "$RUN/run.json" <<EOF
{"out":"$OUT","trip":"$(basename "$TRIP")","track":"$(basename "$TRACK")","speed":$SPEED,"interval":$INTERVAL,"fixedDurationS":${FIXED_DUR:-null},"durationS":$DUR,"elapsedS":$ELAPSED,"arrived":$ARRIVED,"t0":$T0,"at":"${ATS[*]+${ATS[*]}}","post":"${POSTS[*]+${POSTS[*]}}","plan":"$PLAN","seed":"$SEED"}
EOF
log "done -> $RUN ($(wc -l < "$RUN/simtest/cues.jsonl" | tr -d ' ') cues)"
