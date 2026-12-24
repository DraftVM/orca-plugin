#!/bin/bash
# Tests for demo/run.sh against the plugin's fake draftvm CLI (../test/fake-draftvm.sh), no
# network or Mac needed:
#   - usage errors exit 2 before any worktree or session is made;
#   - up makes three worktrees and binds each to its own session at once: cards.json holds each one's setup time,
#     create to device ready, live URL, tunnel and cache hit rate (the fake's chunk store is a mkdir per app name, so
#     its cold-then-warm is the fake's: this holds the card's arithmetic, never the real store's), from the hook's output,
#     under the system's own python3 (a Mac's 3.9.6) and the API's times with 1 and 5 digits of a second;
#   - up again reuses every worktree and session; a failing setup is a card with its error, and up exits 1;
#   - down archives and removes every worktree and its branch, and leaves no session or tunnel running, reading each
#     session until its end lands (the API answers an end before the session reads ended);
#   - down finds a session an archive did not end (a leak) once its wait is over and exits 1; an archive that fails
#     keeps its worktree;
#   - a session the API no longer knows refuses its own token, so its archive keeps the worktree until its binding is
#     removed, and the leak check reads its 404 as gone.
#   bash demo/run.test.sh
set -euo pipefail
export LC_ALL=C

here=$(cd "$(dirname "$0")" && pwd)
T=$here/run.sh
FAKE=$(cd "$here/../test" && pwd)/fake-draftvm.sh
tmp=$(mktemp -d)
listener=""
cleanup() {   # whatever failed: no supervisor, waiter, listener or folder outlives the test
  for f in "$tmp"/repo/.git/worktrees/*/draftvm/tunnel.pid; do [ -f "$f" ] && kill -9 -- "-$(cat "$f")" 2>/dev/null || true; done
  for f in "$tmp"/repo/.git/worktrees/*/draftvm/waiter.id; do [ -f "$f" ] && kill -9 "$(cut -d' ' -f1 "$f")" 2>/dev/null || true; done
  [ -z "$listener" ] || { kill "$listener" && wait "$listener"; } 2>/dev/null || true
  rm -rf "$tmp"
}
trap cleanup EXIT
fail() { echo "FAIL: $1" >&2; exit 1; }

# the account token in its file, under a HOME of the test's; Claude Code a no-op, so no config outside it changes
export HOME=$tmp DRAFTVM_API=https://api.example DRAFTVM_BIN=$FAKE FAKE_DRAFTVM_DIR=$tmp/fake PATH=$tmp/bin:$PATH
mkdir -p "$tmp/fake" "$tmp/.config/draftvm" "$tmp/bin"
(umask 077 && echo dvm_account > "$tmp/.config/draftvm/token" && echo bad > "$tmp/bad-token")
printf '#!/bin/sh\n[ "$2" != get ]\n' > "$tmp/bin/claude"
chmod +x "$tmp/bin/claude"
# the system's own python3 first, as on a stock Mac (3.9.6, whose fromisoformat takes 3 or 6 digits of a second alone)
[ ! -x /usr/bin/python3 ] || ln -s /usr/bin/python3 "$tmp/bin/python3"
repo=$tmp/repo
git init -q "$repo"
mkdir -p "$repo/ios/App.xcodeproj"
: > "$repo/ios/App.xcodeproj/project.pbxproj"
git -C "$repo" add -A
git -C "$repo" -c user.name=t -c user.email=t@example.com commit -qm init
: > "$tmp/App.app"
pins=(--ios-pin "iPhone 17 Pro@iOS 26.5" --android-pin "Pixel 9@Android 15")
q() { python3 -I -c "import json,sys; c=json.load(open(sys.argv[1]))['worktrees']; print($1)" "$2/cards.json"; }
live() {   # the fake's sessions not ended: sessions/<id> holds a status, sessions/<id>.* its other facts
  local n=0 f
  for f in "$tmp"/fake/sessions/s-*; do
    case ${f##*/} in *.*|'s-*') ;; *) [ "$(cat "$f")" = ended ] || n=$((n + 1)) ;; esac
  done
  echo "$n"
}
creates() { grep -c '^device create' "$tmp/fake/calls" || true; }

# usage
for args in "" "up --out $tmp/x" "up --repo $repo" "up --repo $repo --out $tmp/x --platforms ios,windows ${pins[*]:0:2}" \
  "up --repo $repo --out $tmp/x --platforms ios" "up --repo $repo --out $tmp/x --platforms android --ios-pin a@b" \
  "up --repo $repo --out $tmp/x --platforms ios,ios,ios,ios,ios,ios,ios,ios,ios --ios-pin a@b" "down --out $tmp/none" "up --repo"; do
  rc=0
  # shellcheck disable=SC2086 # one argument a word
  "$T" $args >/dev/null 2>&1 || rc=$?
  [ "$rc" = 2 ] || fail "run.sh $args: exit $rc, want 2"
done
[ ! -e "$tmp/x" ] && [ ! -s "$tmp/fake/calls" ] || fail "a usage error made something"
[ "$(git -C "$repo" worktree list | wc -l | tr -d ' ')" = 1 ] || fail "a usage error made a worktree"

# a backend the worktrees tunnel to, standing for one on this machine
python3 -I -c 'import socket,time; s=socket.socket(); s.bind(("127.0.0.1",0)); s.listen(); print(s.getsockname()[1],flush=True); time.sleep(600)' > "$tmp/port" &
listener=$!
for _ in $(seq 100); do [ -s "$tmp/port" ] && break; sleep 0.05; done
port=$(cat "$tmp/port")

# up: three worktrees at once
"$T" up --repo "$repo" --out "$tmp/out" --platforms ios,ios,android "${pins[@]}" --ios-app "$tmp/App.app" --backend-ports "$port" > "$tmp/up.txt" ||
  fail "up: $(cat "$tmp/up.txt" "$tmp"/out/wt-*.log)"
[ "$(q 'len(c)' "$tmp/out")" = 3 ] || fail "three cards"
[ "$(q 'all(x["ok"] and x["created"] and x["status"]=="running" for x in c)' "$tmp/out")" = True ] || fail "every worktree bound: $(cat "$tmp/out/cards.json")"
[ "$(q 'len({x["sessionId"] for x in c})' "$tmp/out")" = 3 ] || fail "a session per worktree"
[ "$(live)" = 3 ] || fail "three sessions run"
[ "$(q '[x["platform"] for x in c]' "$tmp/out")" = "['ios', 'ios', 'android']" ] || fail "platforms"
[ "$(q 'all(x["createToDeviceReadyMs"]==42420 and isinstance(x["setupMs"],int) and x["setupMs"]>0 for x in c)' "$tmp/out")" = True ] ||
  fail "timings: the setup's wall time, and readyAt less createdAt as the API stamps them: $(q '[x["createToDeviceReadyMs"] for x in c]' "$tmp/out")"
[ "$(q 'all(x["liveUrl"]=="https://live.example/sessions/"+x["sessionId"] for x in c)' "$tmp/out")" = True ] || fail "live URLs"
[ "$(q 'sorted(str(x["cacheHitRate"]) for x in c)' "$tmp/out")" = "['0.0', '0.9', 'None']" ] ||
  fail "cache hit rates: one cold upload, one warm, none without an app: $(q '[x["cacheHitRate"] for x in c]' "$tmp/out")"
[ "$(q "all(x['tunnel']['state']=='up' and x['tunnel']['ports']==[$port] and x['tunnel']['mapped'][0]['localPort']==$port for x in c)" "$tmp/out")" = True ] ||
  fail "tunnels: $(q '[x["tunnel"] for x in c]' "$tmp/out")"
[ "$(find "$tmp/fake/tunnels" -type f | wc -l | tr -d ' ')" = 3 ] || fail "a tunnel per worktree"
grep -q "orca-demo-2: ios ok setup" "$tmp/up.txt" || fail "the summary"
! grep -q 'dvs_' "$tmp"/out/wt-*.out "$tmp"/out/wt-*.log "$tmp"/out/wt-*.status "$tmp/out/cards.json" || fail "a session token is in the demo's files"
[ -z "$(git -C "$tmp/out/wt-1" status --porcelain)" ] || fail "the hook's files show in git status"

# up again: the same worktrees and sessions
first=$(q '[x["sessionId"] for x in c]' "$tmp/out")
"$T" up --repo "$repo" --out "$tmp/out" --platforms ios,ios,android "${pins[@]}" --backend-ports "$port" > /dev/null || fail "up again"
[ "$(q '[x["sessionId"] for x in c]' "$tmp/out")" = "$first" ] || fail "up again reuses the sessions"
[ "$(q 'any(x["created"] for x in c)' "$tmp/out")" = False ] && [ "$(creates)" = 3 ] || fail "up again created a session"

# down, each session reading running once after its end was answered, as production's do for seconds
FAKE_END_READS=1 "$T" down --out "$tmp/out" > "$tmp/down.txt" 2>&1 || fail "down: $(cat "$tmp/down.txt")"
[ "$(live)" = 0 ] || fail "a session still runs"
[ -z "$(find "$tmp/fake/tunnels" -type f)" ] || fail "a tunnel still runs"
[ "$(git -C "$repo" worktree list | wc -l | tr -d ' ')" = 1 ] || fail "a worktree is left"
[ -z "$(git -C "$repo" branch --list 'orca-demo-*')" ] || fail "a branch is left"
grep -q "no session left running" "$tmp/down.txt" || fail "down's line"

# a setup that fails is a card with its error
rc=0
DRAFTVM_TOKEN_FILE=$tmp/bad-token "$T" up --repo "$repo" --out "$tmp/out2" --platforms ios "${pins[@]}" > /dev/null || rc=$?
[ "$rc" = 1 ] || fail "a failed setup: exit $rc, want 1"
[ "$(q 'c[0]["ok"] is False and "401" in c[0]["error"] and c[0]["sessionId"] is None' "$tmp/out2")" = True ] || fail "the failed card: $(cat "$tmp/out2/cards.json")"
"$T" down --out "$tmp/out2" > /dev/null 2>&1 || fail "down after a failed setup"

# a leak: the archive's end was answered, but the session runs on
"$T" up --repo "$repo" --out "$tmp/out3" --platforms ios "${pins[@]}" > /dev/null || fail "up 3"
rc=0
FAKE_END_IGNORED=1 DRAFTVM_DEMO_END_WAIT=2 "$T" down --out "$tmp/out3" > "$tmp/leak.txt" 2>&1 || rc=$?
[ "$rc" = 1 ] && grep -q "LEAK: session s-.* still runs 2s after the archives" "$tmp/leak.txt" || fail "down missed a leak: $rc $(cat "$tmp/leak.txt")"
for f in "$tmp"/fake/sessions/s-*; do case ${f##*/} in *.*) ;; *) echo ended > "$f" ;; esac; done

# an archive that cannot end its session keeps the worktree
"$T" up --repo "$repo" --out "$tmp/out4" --platforms ios "${pins[@]}" > /dev/null || fail "up 4"
rc=0
FAKE_DRAFTVM_OFFLINE=1 "$T" down --out "$tmp/out4" > "$tmp/kept.txt" 2>&1 || rc=$?
[ "$rc" = 1 ] && [ -d "$tmp/out4/wt-1" ] && grep -q "kept $tmp/out4/wt-1" "$tmp/kept.txt" || fail "a failed archive: $rc $(cat "$tmp/kept.txt")"
"$T" down --out "$tmp/out4" > /dev/null 2>&1 || fail "down once the API answers"
[ "$(live)" = 0 ] || fail "a session still runs at the end"

# a session the API purged: its own token is refused, so its archive keeps the worktree, naming the binding to remove;
# once it is removed, down finishes, and the leak check reads the 404 as gone
"$T" up --repo "$repo" --out "$tmp/out5" --platforms ios "${pins[@]}" > /dev/null || fail "up 5"
rm "$tmp/fake/sessions/$(q 'c[0]["sessionId"]' "$tmp/out5")"
rc=0
"$T" down --out "$tmp/out5" > "$tmp/purged.txt" 2>&1 || rc=$?
[ "$rc" = 1 ] && grep -q "the binding is kept; .*remove the binding" "$tmp/purged.txt" && [ -d "$tmp/out5/wt-1" ] ||
  fail "a purged session's archive: $rc $(cat "$tmp/purged.txt")"
rm -r "$(git -C "$tmp/out5/wt-1" rev-parse --absolute-git-dir)/draftvm"
"$T" down --out "$tmp/out5" > "$tmp/purged.txt" 2>&1 || fail "down once the binding is removed: $(cat "$tmp/purged.txt")"

echo "orca-worktrees run.test.sh: ok"
