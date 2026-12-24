#!/bin/bash
# The Orca multi-worktree demo: makes N Git worktrees of a mobile repository, as Orca does, and runs the
# plugin's worktree hook in all of them at once, so each gets its own DraftVM cloud device; then writes one card per
# worktree to <out>/cards.json from the hook's own output (its JSON lines and its `status`): the setup's wall time, the
# session's create to device ready as the API stamps it (createToDeviceReadyMs, readyAt less createdAt: the device up,
# before the app's install and launch, which the setup's time covers), the chunk store's hit rate on the app's upload,
# the live URL and the tunnel. `down` archives every worktree, removes it, and checks that no session it made still
# runs once its end has landed.
#
#   run.sh up   --repo DIR --out DIR [--platforms ios,ios,android] [--ios-pin "Type@Runtime"] [--android-pin ...]
#               [--ios-app PATH] [--android-app PATH] [--backend-ports "3000 54321"]
#   run.sh down --out DIR
#
# Worktree i is <out>/wt-i on branch orca-demo-i, its Metro port 8100+i (RCT_METRO_PORT), off the developer's own
# 8081: start Metro there and the hook's waiter opens its tunnel, which every iOS app its device launches loads from
# (the README's Metro section); a second up reuses each worktree and its session. --platforms' length is the worktree
# count (1 to 8; default ios,ios,ios). The chunk store's hit rate is the share of the app's chunks the account's store already
# held (the create line's upload); null without an app. Environment: DRAFTVM_API, DRAFTVM_BIN (default draftvm);
# the account token where the hook reads it (its header: the Keychain or DRAFTVM_TOKEN_FILE); DRAFTVM_DEMO_END_WAIT,
# down's END_WAIT (the test's shorter). Exit 0 every worktree bound (up) or none left running (down), 1 not, 2 usage.
set -euo pipefail

HOOK=$(cd "$(dirname "$0")/../hooks" && pwd)/worktree-hook.sh
BIN=${DRAFTVM_BIN:-draftvm}
MAX_WORKTREES=8
METRO_BASE=8100
EXIT_NOT_FOUND=8   # the CLI's exit for any 404 of the API (manifest.test.mjs holds them equal)
# how long down reads the sessions it ended before it calls one still running a leak: the API answers an end before the
# session reads ended, 2.8 to 9.0 s later on production (a rehearsal, 2026-12-24), so one read at once misses it
END_WAIT=${DRAFTVM_DEMO_END_WAIT:-60}

die() { echo "orca-worktrees: $1" >&2; exit "${2:-1}"; }
ms() { perl -MTime::HiRes=time -e 'printf "%d\n", time * 1000'; }
usage() { die "usage: run.sh up --repo DIR --out DIR [--platforms ios,android,...] [--ios-pin T@R] [--android-pin T@R] [--ios-app P] [--android-app P] [--backend-ports \"P ...\"] | down --out DIR" 2; }
# the account token, where the hook reads it, for down's own reads
account_token() {
  local f=${DRAFTVM_TOKEN_FILE:-$HOME/.config/draftvm/token}
  if [ -f "$f" ]; then head -n1 "$f"; elif [ "$(uname)" = Darwin ]; then security find-generic-password -s draftvm -a account-token -w 2>/dev/null || true; fi
}

mode=${1:-}
[ $# -gt 0 ] && shift
repo="" out="" platforms=ios,ios,ios ios_pin="" android_pin="" ios_app="" android_app="" backend_ports=""
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || usage
  case $1 in
    --repo) repo=$2 ;; --out) out=$2 ;; --platforms) platforms=$2 ;;
    --ios-pin) ios_pin=$2 ;; --android-pin) android_pin=$2 ;;
    --ios-app) ios_app=$2 ;; --android-app) android_app=$2 ;;
    --backend-ports) backend_ports=$2 ;;
    *) usage ;;
  esac
  shift 2
done
[ -n "$out" ] || usage
[ -n "${DRAFTVM_API:-}" ] || die "set DRAFTVM_API" 2
command -v "$BIN" >/dev/null || die "$BIN not found: install the draftvm CLI or set DRAFTVM_BIN" 2

# one worktree's setup, in the background: its timing, the hook's lines and its status in <out>/wt-i.*
setup_one() {
  local i=$1 platform=$2 wt=$out/wt-$1 pin app start rc
  if [ "$platform" = ios ]; then pin=$ios_pin app=$ios_app; else pin=$android_pin app=$android_app; fi
  start=$(ms)
  rc=0
  (cd "$wt" && DRAFTVM_PLATFORM=$platform DRAFTVM_DEVICE_TYPE=${pin%@*} DRAFTVM_DEVICE_RUNTIME=${pin#*@} \
    DRAFTVM_APP=$app DRAFTVM_BACKEND_PORTS=$backend_ports RCT_METRO_PORT=$((METRO_BASE + i)) DRAFTVM_BIN=$BIN \
    /bin/bash "$HOOK" setup >"$out/wt-$i.out" 2>"$out/wt-$i.log") || rc=$?
  echo "$rc $(($(ms) - start))" > "$out/wt-$i.time"
  DRAFTVM_BIN=$BIN /bin/bash "$HOOK" status "$wt" > "$out/wt-$i.status" 2>>"$out/wt-$i.log" || echo '{}' > "$out/wt-$i.status"
}

up() {
  [ -n "$repo" ] || usage
  git -C "$repo" rev-parse --git-dir >/dev/null 2>&1 || die "$repo is no Git repository" 2
  local list n=0 p i
  list=$(tr ',' ' ' <<<"$platforms")
  for p in $list; do
    case $p in ios|android) ;; *) die "--platforms takes ios and android, not $p" 2 ;; esac
    [ "$p" = ios ] && [[ $ios_pin != *@* ]] && die "an ios worktree needs --ios-pin Type@Runtime" 2
    [ "$p" = android ] && [[ $android_pin != *@* ]] && die "an android worktree needs --android-pin Type@Runtime" 2
    n=$((n + 1))
  done
  [ "$n" -ge 1 ] && [ "$n" -le "$MAX_WORKTREES" ] || die "--platforms names 1 to $MAX_WORKTREES worktrees" 2
  mkdir -p "$out"
  out=$(cd "$out" && pwd)
  (cd "$repo" && pwd) > "$out/repo"
  i=0
  for p in $list; do
    i=$((i + 1))
    [ -d "$out/wt-$i" ] || git -C "$repo" worktree add -q -B "orca-demo-$i" "$out/wt-$i" HEAD
    rm -f "$out/wt-$i.time"
    setup_one "$i" "$p" &
  done
  wait
  echo "$list" > "$out/platforms"
  cards "$n"
}

# cards <n>: <out>/cards.json from each worktree's hook output; exit 1 when one failed
cards() {
  python3 -I - "$out" "$1" <<'PY'
import json, os, re, sys
from datetime import datetime
out, n = sys.argv[1], int(sys.argv[2])
platforms = open(os.path.join(out, 'platforms')).read().split()
# the API's times are Go's RFC 3339, trailing zeros dropped: 0 to 9 digits of a second (.91985Z), and Python before
# 3.11, a Mac's own python3 (3.9.6) among them, parses 3 or 6 alone, so the fraction is cut or padded to 6
def stamp(s):
    head, frac, zone = re.fullmatch(r'([^.]+?)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)', s).groups()
    return datetime.fromisoformat(f"{head}.{(frac or '').ljust(6, '0')[:6]}{'+00:00' if zone == 'Z' else zone}")
cards, failed = [], 0
for i in range(1, n + 1):
    base = os.path.join(out, f'wt-{i}')
    rc, wall = (int(x) for x in open(base + '.time').read().split())
    lines = []
    for raw in open(base + '.out').read().splitlines():
        try:
            lines.append(json.loads(raw))
        except ValueError:
            pass
    status = json.load(open(base + '.status'))
    binding = status.get('binding') or {}
    # the hook's lines: the create's {sessionId, status, upload?} (its token taken out), the session's {id, ...}, connect's
    create = next((l for l in lines if 'sessionId' in l and 'id' not in l and 'tunnels' not in l), None)
    session = next((l for l in reversed(lines) if 'status' in l and 'id' in l), {})
    tunnel = next((l for l in lines if 'tunnels' in l), None)
    up = (create or {}).get('upload')
    hit = None
    if up and not up.get('fallback') and up.get('totalChunks'):
        hit = round((up['totalChunks'] - up['missingChunks']) / up['totalChunks'], 4)
    ready = None
    if session.get('readyAt') and session.get('createdAt'):
        ready = round((stamp(session['readyAt']) - stamp(session['createdAt'])).total_seconds() * 1000)
    log = open(base + '.log').read().strip().splitlines()
    ports = binding.get('ports', [])
    card = {
        'worktree': base, 'branch': f'orca-demo-{i}', 'platform': platforms[i - 1], 'ok': rc == 0, 'setupMs': wall,
        'sessionId': binding.get('sessionId'), 'created': create is not None, 'status': session.get('status'),
        'createToDeviceReadyMs': ready, 'liveUrl': session.get('liveUrl'), 'cacheHitRate': hit, 'upload': up,
        'jsLocation': binding.get('jsLocation'),
        'tunnel': {'ports': ports, 'state': 'up' if status.get('tunnelUp') else 'waiting' if status.get('tunnelWaiting') else 'down' if ports else 'none',
                   'mapped': (tunnel or {}).get('tunnels')},
    }
    if rc != 0:
        failed += 1
        card['error'] = log[-1] if log else f'exit {rc}'
    cards.append(card)
json.dump({'worktrees': cards}, open(os.path.join(out, 'cards.json'), 'w'), indent=2)
for c in cards:
    print(f"{c['branch']}: {c['platform']} {'ok' if c['ok'] else 'FAILED'} setup {c['setupMs']} ms, create to device ready {c['createToDeviceReadyMs']} ms, cache {c['cacheHitRate']}, tunnel {c['tunnel']['state']}, {c['liveUrl'] or c.get('error')}")
print(os.path.join(out, 'cards.json'))
sys.exit(1 if failed else 0)
PY
}

down() {
  [ -f "$out/repo" ] || die "$out holds no demo: run up first" 2
  out=$(cd "$out" && pwd)
  local repo wt sid sids="" left=0 line rc tok deadline
  repo=$(cat "$out/repo")
  for wt in "$out"/wt-*/; do
    wt=${wt%/}
    [ -d "$wt" ] || continue
    sid=$(DRAFTVM_BIN=$BIN /bin/bash "$HOOK" status "$wt" 2>/dev/null | sed -nE 's/.*"sessionId":"([^"]*)".*/\1/p' || true)
    [ -n "$sid" ] && sids="$sids $sid"
    if (cd "$wt" && DRAFTVM_BIN=$BIN /bin/bash "$HOOK" archive); then
      git -C "$repo" worktree remove --force "$wt"
      git -C "$repo" branch -q -D "orca-demo-${wt##*-}" 2>/dev/null || true
    else
      echo "orca-worktrees: kept $wt: its archive failed" >&2
      left=$((left + 1))
    fi
  done
  # zero leaks: every session the demo made reads as over, or is gone (404), within END_WAIT of the last archive
  tok=$(account_token)
  deadline=$((SECONDS + END_WAIT))
  for sid in $sids; do
    while :; do
      rc=0
      line=$(DRAFTVM_TOKEN=$tok "$BIN" --api "$DRAFTVM_API" device get "$sid" 2>&1) || rc=$?
      case $rc:$line in
        0:*'"status":"ended"'*|0:*'"status":"failed"'*|"$EXIT_NOT_FOUND":*) break ;;
        0:*) [ "$SECONDS" -lt "$deadline" ] || { echo "orca-worktrees: LEAK: session $sid still runs ${END_WAIT}s after the archives: $line" >&2; left=$((left + 1)); break; } ;;
        *) echo "orca-worktrees: cannot read session $sid: $line" >&2; left=$((left + 1)); break ;;
      esac
      sleep 1
    done
  done
  [ "$left" -eq 0 ] || die "$left worktree(s) or session(s) left: see above"
  echo "orca-worktrees: every worktree archived, no session left running"
}

case $mode in
  up) up ;;
  down) down ;;
  *) usage ;;
esac
