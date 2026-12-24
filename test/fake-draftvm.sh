#!/bin/bash
# A stand-in for the draftvm CLI's --api commands the Orca hook, the plugin and the demo run , on files
# under FAKE_DRAFTVM_DIR: a session is sessions/<id> holding its status and sessions/<id>.owner the account token that
# made it, a tunnel is tunnels/<id>-<port> while its supervisor runs, and each call is a line of calls. It answers
# with the CLI's exits (REFUSED any 401, NOT_FOUND any 404, BOUND no answer in time), as the API decides
# them (the API's token rules): another account's token reads a
# session as 404; a session's own token reaches its session's end, tunnels, recordings and MCP, and is 403 on the
# session's read, on capabilities and on another session's routes (exit 1, nothing printed), and 401 once its session
# is over or gone, and while FAKE_REVOKED names it (its minting key revoked, the session running on). The API stamps
# its times as Go does, trailing zeros dropped (createdAt .5Z, readyAt .91985Z). A DRAFTVM_TOKEN of "bad" is 401;
# FAKE_FORBIDDEN=1 answers the account's read 403 (exit 1, nothing printed); FAKE_DRAFTVM_OFFLINE=1, or a file offline in
# the store, an API that does not answer (exit 6); FAKE_PROVISIONING_READS=N answers provisioning to a
# session's first N reads, and get --wait gives up after FAKE_WAIT_LOOPS reads 50 ms apart (default 1200, exit 6);
# FAKE_END_IGNORED=1 answers an end and leaves the session running (a leak), FAKE_END_READS=N one that reads running
# for N reads after its end was answered (production's lag); FAKE_SUPERVISOR_IGNORES_TERM=1 a supervisor
# that ignores SIGTERM. connect: --session, one to four ports, --metro PORT (bare only with one port, and
# refused off 8081 when 8081 is asked too), Metro's checks on --metro's port and on 8081 with no --metro (a test's
# metro-root.<port> is the project-root check's verdict, metro_root; silent.<port> a /status with no answer in 2 s,
# which fails closed), --metro P's tunnel keyed 8081 on a session read as iOS (metroKey: a session token
# reads the platforms FAKE_ACCOUNT_PLATFORMS names, default the session's own, and two read as none, keyed P and
# warned on stderr), the tunnels ready line with jsLocation on the iOS tunnel keyed 8081, and its working folder
# kept in connect.cwd.
set -euo pipefail
D=${FAKE_DRAFTVM_DIR:?}
mkdir -p "$D/sessions" "$D/tunnels" "$D/cas"
[ "${1:-}" = --api ] || { echo "draftvm: the fake takes --api first" >&2; exit 2; }
api=$2
shift 2
echo "$*" >> "$D/calls"
REFUSED=7 NOT_FOUND=8 BOUND=6
fail() { echo "draftvm: $2" >&2; exit "$1"; }
[ -n "${DRAFTVM_TOKEN:-}" ] || fail 2 "through the API, DRAFTVM_TOKEN is the session's token or its account's"
[ "${FAKE_DRAFTVM_OFFLINE:-}" != 1 ] && [ ! -f "$D/offline" ] || fail "$BOUND" "Get \"$api/v1/sessions\": dial tcp 127.0.0.1:1: connect: connection refused"
[ "$DRAFTVM_TOKEN" != bad ] || fail "$REFUSED" "401: invalid token"
[ "${FAKE_FORBIDDEN:-}:$1 ${2:-}" != "1:device get" ] || fail 1 "403: forbidden"
case "$DRAFTVM_TOKEN:$1 ${2:-}" in
  dvs_*:"device get"|dvs_*:"capabilities "*) fail 1 "403: a session token reaches only its own session's routes" ;;
esac

# session <id>: its status, as the token asks it
session() {
  local status
  case $DRAFTVM_TOKEN in
    "dvs_$1")
      [ -f "$D/sessions/$1" ] || fail "$REFUSED" "401: unauthorized"
      status=$(cat "$D/sessions/$1")
      case $status in ended|failed) fail "$REFUSED" "401: unauthorized" ;; esac
      [ "${FAKE_REVOKED:-}" != "$1" ] || fail "$REFUSED" "401: unauthorized" ;;
    dvs_*) fail 1 "403: a session token reaches only its own session's routes" ;;
    *) [ -f "$D/sessions/$1" ] && [ "$(cat "$D/sessions/$1.owner")" = "$DRAFTVM_TOKEN" ] || fail "$NOT_FOUND" "404: no such device session"
       status=$(cat "$D/sessions/$1") ;;
  esac
  echo "$status"
}

# metro_root <port>: connect's Metro project-root check as the verdict a test wrote in
# metro-root.<port>: here passes; another (another checkout's Metro), two (a root two folders fit), unreadable and
# none are refused with exit 1, as connect refuses them, and a line naming the verdict. The hook reads connect's exit
# alone and relays its stderr, so the fake copies none of connect's matcher or wording
metro_root() {
  local verdict
  [ -f "$D/metro-root.$1" ] || return 0
  verdict=$(cat "$D/metro-root.$1")
  [ "$verdict" = here ] || fail 1 "Metro on 127.0.0.1:$1: its project root refused ($verdict, the fake's verdict)"
}

# read <id>: one read of the session, provisioning for its first FAKE_PROVISIONING_READS
read_session() {
  local status reads left
  status=$(session "$1") || exit $?   # a command substitution clears -e
  if [ -f "$D/sessions/$1.ending" ]; then   # an end answered and not landed yet (FAKE_END_READS)
    left=$(cat "$D/sessions/$1.ending")
    if [ "$left" -gt 0 ]; then echo $((left - 1)) > "$D/sessions/$1.ending"; else rm "$D/sessions/$1.ending"; echo ended > "$D/sessions/$1"; status=ended; fi
  fi
  reads=$(( $(cat "$D/sessions/$1.reads" 2>/dev/null || echo 0) + 1 ))
  echo "$reads" > "$D/sessions/$1.reads"
  if [ "$status" = provisioning ] && [ "$reads" -gt "${FAKE_PROVISIONING_READS:-0}" ]; then status=running; echo running > "$D/sessions/$1"; fi
  ready=""
  [ "$status" = provisioning ] || ready=',"readyAt":"2026-12-22T10:00:42.91985Z"'
  echo "{\"id\":\"$1\",\"status\":\"$status\",\"device\":{\"platform\":\"$(cat "$D/sessions/$1.platform")\"},\"liveUrl\":\"https://live.example/sessions/$1\",\"createdAt\":\"2026-12-22T10:00:00.5Z\"$ready}"
}

case "$1 ${2:-}" in
  "capabilities ")
    echo '{"features":{"screenRecording":true},"devices":[{"pin":{"platform":"ios","type":"iPhone 17 Pro","runtime":"iOS 26.5"},"freeSlots":2},{"pin":{"platform":"android","type":"Pixel 9","runtime":"Android 15"},"freeSlots":0}]}' ;;
  "device create")
    shift 2
    app="" platform=ios
    while [ $# -gt 0 ]; do
      case $1 in --app) app=$2; shift ;; --platform) platform=$2; shift ;; esac
      shift
    done
    id="s-$$-$RANDOM"
    echo provisioning > "$D/sessions/$id"
    echo "$platform" > "$D/sessions/$id.platform"
    printf '%s' "$DRAFTVM_TOKEN" > "$D/sessions/$id.owner"
    upload=""
    if [ -n "$app" ]; then   # the account's chunk store: the first upload of an app sends its 10 chunks, the rest 1
      missing=1
      mkdir "$D/cas/$(basename "$app")" 2>/dev/null && missing=10
      upload=",\"upload\":{\"totalChunks\":10,\"missingChunks\":$missing,\"totalBytes\":10000,\"uploadedBytes\":$((missing * 1000)),\"fallback\":false}"
    fi
    echo "{\"sessionId\":\"$id\",\"sessionToken\":\"dvs_$id\",\"status\":\"provisioning\"$upload}" ;;
  "device get")
    if [ "${4:-}" != --wait ]; then read_session "$3"; exit 0; fi
    for _ in $(seq "${FAKE_WAIT_LOOPS:-1200}"); do
      line=$(read_session "$3") || exit $?
      [[ $line == *'"status":"provisioning"'* ]] || break
      sleep 0.05
    done
    [[ $line != *'"status":"provisioning"'* ]] || fail "$BOUND" "session $3 is still provisioning past the wait's bound"
    echo "$line"
    case $line in *'"status":"ended"'*|*'"status":"failed"'*) exit 1 ;; esac ;;
  "device end")
    session "$3" > /dev/null
    if [ -n "${FAKE_END_READS:-}" ]; then echo "$FAKE_END_READS" > "$D/sessions/$3.ending"
    elif [ "${FAKE_END_IGNORED:-}" != 1 ]; then echo ended > "$D/sessions/$3"; fi
    echo "{\"id\":\"$3\",\"status\":\"ended\"}" ;;
  "device tunnels")
    session "$3" > /dev/null
    items="" i=0
    for f in "$D/tunnels/$3"-*; do
      [ -f "$f" ] || continue
      i=$((i + 1)) p=${f##*-}
      items="${items:+$items,}{\"sessionId\":\"$3\",\"port\":$p,\"hostPort\":$((52000 + i)),\"state\":\"up\"}"
    done
    echo "{\"items\":[$items]}" ;;
  "connect "*)
    shift
    sid="" ports="" pidfile="" child=0 metro="" exact=0
    while [ $# -gt 0 ]; do
      case $1 in
        --session) sid=$2; shift ;;
        --pid-file) pidfile=$2; shift ;;
        --detached-child) child=1 ;;
        --metro=*) metro=${1#--metro=} ;;
        --metro) if [[ ${2:-} =~ ^[0-9]+$ ]]; then metro=$2; shift; else metro=bare; fi ;;
        --exact) exact=1 ;;
        --detach) ;;
        --*) fail 2 "connect: unknown flag $1" ;;
        *) [[ $1 =~ ^[0-9]+$ ]] || fail 2 "connect: a positional is a port, not $1: the session goes in --session"
           ports="${ports:+$ports }$1" ;;
      esac
      shift
    done
    [ -n "$sid" ] || fail 2 "connect: --session SID"
    if [ -n "$metro" ] && [ "$metro" != bare ]; then case " $ports " in *" $metro "*) ;; *) ports="$metro${ports:+ $ports}" ;; esac; fi
    # shellcheck disable=SC2086 # one word a port
    set -- $ports
    [ $# -ge 1 ] && [ $# -le 4 ] || fail 2 "connect: one to four ports"
    [ "$metro" != bare ] || [ $# = 1 ] || fail 2 "connect: with several ports, --metro PORT names Metro's"
    case " $ports " in *" 8081 "*) [ -z "$metro" ] || [ "$metro" = bare ] || [ "$metro" = 8081 ] || fail 2 "connect: --metro $metro beside port 8081: the Mac points each app it launches at the session's tunnel keyed 8081, which --metro $metro takes on an iOS session, so a server of yours on 8081 cannot have it until the Mac link's Protocol 3" ;; esac
    for p in $ports; do   # the parent's checks; its child, handed the tunnels' keys, checks nothing (apiConnect)
      if [ "$child" = 0 ] && { [ "$p" = "$metro" ] || [ "$metro" = bare ] || { [ "$p" = 8081 ] && [ -z "$metro" ]; }; }; then
        [ ! -f "$D/silent.$p" ] || fail 1 "127.0.0.1:$p gave no HTTP answer to /status within 2s; connect cannot tell Metro from a backend on $p without an answer, so it keeps Metro's checks"
        metro_root "$p"
      fi
    done
    status=$(session "$sid")
    [ "$status" = running ] || fail 1 "not_ready (503): the session is not running"
    if [ "$child" = 1 ]; then   # the supervisor: one tunnel a port until SIGTERM, which deletes each; it ends by itself
      echo $$ > "$pidfile"
      for p in $ports; do echo up > "$D/tunnels/$sid-$p"; done
      sleep 300 &
      nap=$!
      if [ "${FAKE_SUPERVISOR_IGNORES_TERM:-}" = 1 ]; then kill "$nap"; trap '' TERM; exec sleep 300; else   # one process: SIGKILL ends it
        trap 'kill "$nap" 2>/dev/null; for p in $ports; do rm -f "$D/tunnels/$sid-$p"; done; rm -f "$pidfile"; exit 0' TERM
      fi
      wait "$nap" || wait "$nap" || true
      for p in $ports; do rm -f "$D/tunnels/$sid-$p"; done
      rm -f "$pidfile"
      exit 0
    fi
    pwd -P > "$D/connect.cwd"
    # --metro's key (metroKey): 8081 on a session read as iOS; P under --exact, on Android, and unread
    platform=$(cat "$D/sessions/$sid.platform") seen=$platform key=$metro
    case $DRAFTVM_TOKEN in dvs_*) seen=${FAKE_ACCOUNT_PLATFORMS:-$platform}; [ "$seen" = "${seen%% *}" ] || seen="" ;; esac
    if [ -n "$metro" ] && [ "$metro" != bare ] && [ "$metro" != 8081 ] && [ "$exact" = 0 ]; then
      if [ "$seen" = ios ]; then key=8081; else
        echo "draftvm: --metro $metro keyed $metro, its session's platform unread or not iOS: on iOS the apps the Mac launches point at 8081" >&2
      fi
    fi
    keys=""
    for p in $ports; do if [ "$p" = "$metro" ]; then keys="${keys:+$keys }$key"; else keys="${keys:+$keys }$p"; fi; done
    # its own session and process group, as connect_detach.go's Setsid: a test kills the group, its sleep included
    # shellcheck disable=SC2086 # one argument a tunnel's key
    nohup perl -e 'setpgrp(0, 0); exec @ARGV' "$0" --api "$api" connect --session "$sid" $keys --pid-file "$pidfile" --detached-child < /dev/null > /dev/null 2>&1 &
    for _ in $(seq 100); do
      [ -f "$pidfile" ] && [ -f "$D/tunnels/$sid-${keys##* }" ] && break
      sleep 0.05
    done
    pid=$(cat "$pidfile")
    items="" i=0
    for p in $ports; do
      i=$((i + 1)) js="" k=$p
      [ "$p" != "$metro" ] || k=$key
      [ "$k" != 8081 ] || [ "$platform" != ios ] || js=",\"jsLocation\":\"127.0.0.1:$((52000 + i))\""
      items="${items:+$items,}{\"localPort\":$p,\"hostPort\":$((52000 + i)),\"tunnelId\":\"$k\",\"status\":\"opening\"$js}"
    done
    echo "{\"sessionId\":\"$sid\",\"tunnels\":[$items],\"pid\":$pid,\"pidFile\":\"$pidfile\"}" ;;
  "device record")
    session "$4" > /dev/null
    if [ "$3" = start ]; then echo "{\"id\":\"r-$4\",\"sessionId\":\"$4\",\"state\":\"recording\"}"; exit 0; fi
    out=""
    while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done
    printf 'mp4' > "$out"
    echo "{\"id\":\"r-1\",\"state\":\"ready\",\"bytes\":3}" ;;
  "mcp ")
    echo "${DRAFTVM_SESSION:-} $DRAFTVM_TOKEN" > "$D/mcp" ;;
  *) fail 2 "the fake has no $*" ;;
esac
