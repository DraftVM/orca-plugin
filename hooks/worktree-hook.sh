#!/bin/bash
# The DraftVM worktree hook for Orca: binds the Git worktree it runs in to one DraftVM cloud device session,
# opens one `draftvm connect` supervisor for Metro and the worktree's backend ports, registers DraftVM's MCP server for
# Claude Code once for the repository (it serves each worktree's own session), and on archive undoes all three and ends
# the session. Split plane: Docker, databases and backends stay on this machine and are only tunnelled; nothing here starts one. A
# worktree with no iOS or Android target leaves DraftVM off. orca.yaml's scripts run it, and so does the plugin.
#
#   worktree-hook.sh setup [--log] [--token-stdin]     create or reuse this worktree's session; open its tunnel once
#                                                      the ports listen
#   worktree-hook.sh tunnel [--log]                    open the tunnel now, or leave the waiter that opens it
#   worktree-hook.sh archive [--log] [--token-stdin]   stop the tunnel and end the session; nothing bound is a no-op
#   worktree-hook.sh status [<worktree>]               one JSON line: the binding, its processes and the worktree's
#                                                      Metro port (the plugin's read)
#   worktree-hook.sh mcp [<worktree>]                  serve `draftvm mcp` for the session bound in <worktree>, default
#                                                      the one it runs in (Claude Code starts it in the agent's folder)
#
# The binding lives in the worktree's own Git dir ($(git rev-parse --absolute-git-dir)/draftvm/), which no branch checks
# out, so a branch's files never choose the host a token goes to or the command an agent runs. The account token is
# read from stdin (--token-stdin, the plugin's), else DRAFTVM_TOKEN_FILE (default ~/.config/draftvm/token, mode 600),
# else the macOS Keychain item `-s draftvm -a account-token`; never from the environment, which the developer's agent
# inherits. Environment: DRAFTVM_API, the API's URL; DRAFTVM_DEVICE_TYPE and DRAFTVM_DEVICE_RUNTIME, the device to
# create; DRAFTVM_PLATFORM ios, android or off (default: detected); DRAFTVM_BACKEND_PORTS, the local ports besides
# Metro the app calls ("3000 54321"); RCT_METRO_PORT, Metro's port (default: the worktree's own, metro_default);
# DRAFTVM_APP, an .app or .apk to install; DRAFTVM_BIN, the CLI. --log appends the run's output to the binding's
# hook.log. Installed with the worktree-*.sh it sources beside it (procs, tools, session). Every call of the API is the
# CLI's: under the account's token (create, the session's reads and its wait, end), else the session's own (end,
# connect, mcp), which the API refuses on a session's read (403).
# Stdout carries the CLI's JSON lines (the create's, its token taken out, the session's, the tunnel's), stderr progress.
# Exit 0 done or off, 1 failed, 2 usage, a binding refused or a tool missing, 75 another run holds this worktree.
set -euo pipefail
umask 077   # the binding holds the session's token: the owner's alone

BIN=${DRAFTVM_BIN:-draftvm}
SELF=$(cd "$(dirname "$0")" && pwd -P)/$(basename "$0")
# archive's wait for a setup that holds the worktree: a device's boot is 30 to 90 s (the CLI, device create)
ARCHIVE_WAIT=600
ACCOUNT_TOKEN="" TOKEN_FROM=""   # TOKEN_FROM: where the account token was read, for a refusal's message
unset DRAFTVM_TOKEN   # only the CLI's calls get a token, each its own, never a child this hook leaves behind

say() { echo "draftvm-hook: $*" >&2; }
die() { echo "draftvm-hook: $1" >&2; exit "${2:-1}"; }
js() { local s=${1//\\/\\\\}; s=${s//\"/\\\"}; printf '"%s"' "$s"; }
# str <json line> <key> and num <json line> <key>: the first such field of one compact JSON line the CLI or this hook
# wrote; ids, tokens and URLs hold no quote. ponytail: JSON read by grep, since a developer's laptop may have no jq or
# python; ceiling: a field whose value holds a quote or sits in a nested object of the same name; upgrade: a CLI flag
# that prints one field
str() { grep -oE "\"$2\":\"[^\"]*\"" <<<"$1" | head -n1 | sed -E "s/^\"$2\":\"(.*)\"$/\1/" || true; }
num() { grep -oE "\"$2\":[0-9]+" <<<"$1" | head -n1 | sed -E "s/^\"$2\"://" || true; }

# installed beside this file: the lock, the tunnel's supervisor and its waiter, each a pid and its start time; the
# developer's tools the hook calls, the Keychain and Claude Code, each bounded; and the session's create, wait and end
# through the CLI
# shellcheck source=worktree-procs.sh
. "${SELF%/*}/worktree-procs.sh"
# shellcheck source=worktree-tools.sh
. "${SELF%/*}/worktree-tools.sh"
# shellcheck source=worktree-session.sh
. "${SELF%/*}/worktree-session.sh"

# where: the worktree's root (the working directory from here on) and the binding's files in its own Git dir
where() {
  local gd
  command -v git >/dev/null || die "git not found: install it (xcode-select --install on a Mac)" 2
  WT=$(git rev-parse --show-toplevel 2>/dev/null) && gd=$(git rev-parse --absolute-git-dir 2>/dev/null) ||
    die "$(pwd) is in no Git worktree" 2
  cd "$WT"
  DIR=$gd/draftvm LOCK=$gd/draftvm-lock
  # shellcheck disable=SC2034 # EPOCH and WAITER are worktree-procs.sh's too
  STATE=$DIR/worktree-session.json TOKEN_FILE=$DIR/session-token ERR=$DIR/err.$$ EPOCH=$DIR/epoch
  PID_FILE=$DIR/tunnel.pid TUNNEL_ID=$DIR/tunnel.id WAITER=$DIR/waiter.id REGISTERED=$DIR/registered
}

# ensure_dir: the binding's folder; with --log, the rest of this run's output goes to its log
ensure_dir() {
  mkdir -p "$DIR"
  if [ "$LOG" = 1 ]; then
    exec >>"$DIR/hook.log" 2>&1
    echo "--- $(date -u +%FT%TZ) $ACTION" >&2
  fi
}

# rn_package: a package.json naming react-native or expo, at the root or two folders down, node_modules skipped; of
# several (a shared packages/ui lists react-native as a peer), the nearest the root, then the first in byte order, beside
# the app's own config, else the nearest (the one-digit depth sorts first)
rn_package() {
  find . -maxdepth 3 -name node_modules -prune -o -name package.json -print 2>/dev/null | awk -F/ '{ print NF "\t" $0 }' |
    LC_ALL=C sort | cut -f2- | {
    first=""
    while read -r f; do
      grep -qE '"(react-native|expo)"[[:space:]]*:' "$f" || continue
      [ -n "$first" ] || first=$f
      for c in "${f%/package.json}"/{metro.config.*,app.json,app.config.*}; do [ ! -e "$c" ] || { echo "$f"; exit 0; }; done
    done
    [ -z "$first" ] || echo "$first"
  }
}

# detect: PLATFORM (ios, android or off) and METRO (1 when Metro serves the app), DRAFTVM_PLATFORM over what is found
detect() {
  PLATFORM=off METRO=0
  if [ -n "$(rn_package)" ]; then PLATFORM=ios METRO=1
  elif [ -f pubspec.yaml ] && grep -qE '^[[:space:]]*flutter:' pubspec.yaml; then PLATFORM=ios
  elif [ -n "$(find . -maxdepth 2 \( -name '*.xcodeproj' -o -name '*.xcworkspace' \) -print 2>/dev/null | head -n1)" ]; then PLATFORM=ios
  elif [ -n "$(find . -maxdepth 4 -path '*/src/main/AndroidManifest.xml' -not -path './node_modules/*' -print 2>/dev/null | head -n1)" ]; then PLATFORM=android
  fi
  case ${DRAFTVM_PLATFORM:-} in
    ios|android|off) PLATFORM=$DRAFTVM_PLATFORM ;;
    "") ;;
    *) die "DRAFTVM_PLATFORM is ios, android or off, not $DRAFTVM_PLATFORM" 2 ;;
  esac
}

# metro_default: this worktree's own Metro port when RCT_METRO_PORT names none: the one it is bound to, else 8100 plus
# its folder name's cksum mod 900, stepped past every port another worktree of the repository is bound to, so bound
# worktrees' Metros never share one; two setups at once whose names hash alike still can (ARCHITECTURE.md, Known gaps)
metro_default() {
  local f p taken=" " n=0
  if [ "${BOUND_METRO:-0}" != 0 ]; then echo "$BOUND_METRO"; return; fi
  while IFS= read -r f; do taken="$taken$(num "$(cat "$f")" metro) "; done < <(repo_bindings)
  p=$((8100 + $(printf %s "${WT##*/}" | cksum | cut -d' ' -f1) % 900))
  while [[ $taken == *" $p "* ]] && [ $((n += 1)) -le 900 ]; do p=$((8100 + (p - 8099) % 900)); done
  echo "$p"
}

# repo_bindings: the binding of each worktree of this repository that has one, the main checkout's included, one path a
# line
repo_bindings() {
  local common f
  common=$(cd "$(git rev-parse --git-common-dir)" && pwd -P)
  for f in "$common"/draftvm/worktree-session.json "$common"/worktrees/*/draftvm/worktree-session.json; do
    [ ! -f "$f" ] || echo "$f"
  done
}

# declared_ports: PORTS, Metro's when Metro serves the app, then DRAFTVM_BACKEND_PORTS's, each once; METRO_AT, Metro's
# port or 0. The CLI checks each port's range, how many a session holds, and refuses Metro off 8081 beside a backend
# on 8081 until the Mac link's Protocol 3 (the CLI's connect); DRAFTVM_TUNNEL_PORTS is the CLI's own, every port, which
# the hook leaves alone
declared_ports() {
  local p raw=${DRAFTVM_BACKEND_PORTS:-}
  PORTS="" METRO_AT=0
  if [ "$METRO" = 1 ]; then METRO_AT=${RCT_METRO_PORT:-$(metro_default)} PORTS=${RCT_METRO_PORT:-$(metro_default)}; fi
  for p in $PORTS ${raw//,/ }; do
    [[ $p =~ ^[0-9]+$ ]] || die "a port is a number, not $p (RCT_METRO_PORT, DRAFTVM_BACKEND_PORTS)" 2
    case " $PORTS " in *" $p "*) ;; *) PORTS="${PORTS:+$PORTS }$p" ;; esac
  done
}

# canon <api>: one spelling of an API's URL: scheme and host lowercased, the scheme's own port and trailing slashes off
canon() {
  local scheme rest host path
  scheme=$(LC_ALL=C tr '[:upper:]' '[:lower:]' <<<"${1%%://*}") rest=${1#*://}
  host=$(LC_ALL=C tr '[:upper:]' '[:lower:]' <<<"${rest%%/*}") path=${rest#"${rest%%/*}"}
  case $scheme:$host in https:*:443) host=${host%:443} ;; http:*:80) host=${host%:80} ;; esac
  while [ "${path%/}" != "$path" ]; do path=${path%/}; done
  echo "$scheme://$host$path"
}

# same_api: the binding's API is DRAFTVM_API's when that is set, the one gate for every mode and for the plugin: a token
# goes only where the caller names
same_api() {
  [ -n "$SID" ] && [ -n "${DRAFTVM_API:-}" ] || return 0
  [ "$(canon "$API")" = "$(canon "$DRAFTVM_API")" ] ||
    die "this worktree is bound to session $SID of another API ($API), not of $DRAFTVM_API, and no token goes there: that session may still run, so archive this worktree under the API it was made with first, which ends it" 2
}

# failed <what>: dies with the CLI's first error line, the cause, after the rest of it (a usage text) for the log
failed() {
  sed 1d "$ERR" >&2
  die "$1: $(head -n1 "$ERR")"
}

need_bin() { command -v "$BIN" >/dev/null || die "$BIN not found: install the draftvm CLI or set DRAFTVM_BIN" 2; }
need_cli() {
  [ -n "${DRAFTVM_API:-}" ] || die "set DRAFTVM_API to the DraftVM API's URL" 2
  need_bin
}

# load: SID, API, BOUND_PLATFORM, BOUND_PORTS, BOUND_METRO and JS_LOCATION of the bound session, empty when none
load() {
  local line=""
  [ -f "$STATE" ] && line=$(cat "$STATE")
  SID=$(str "$line" sessionId) API=$(str "$line" api) BOUND_PLATFORM=$(str "$line" platform)
  BOUND_PORTS=$(grep -oE '"ports":\[[0-9,]*\]' <<<"$line" | tr -c '0-9' ' ' | xargs || true)
  BOUND_METRO=$(num "$line" metro) JS_LOCATION=$(str "$line" jsLocation)
  BOUND_METRO=${BOUND_METRO:-0}
}

# write_state: the binding; jsLocation is connect's, on the tunnel the Mac's launches point at, the one keyed 8081,
# which on iOS is Metro's whatever its port (the CLI's connect)
write_state() {
  local ports
  ports=$(tr ' ' ',' <<<"$PORTS")
  printf '{"sessionId":"%s","platform":"%s","api":%s,"ports":[%s],"metro":%s%s}\n' "$SID" "$PLATFORM" "$(js "$API")" \
    "$ports" "$METRO_AT" "${JS_LOCATION:+,\"jsLocation\":$(js "$JS_LOCATION")}" >"$STATE.tmp"
  mv "$STATE.tmp" "$STATE"
}

drop_binding() {
  stop_waiter
  stop_tunnel
  rm -f "$STATE" "$TOKEN_FILE" "$DIR/recording.json"
  SID="" JS_LOCATION=""
}

# open_tunnel: one supervisor for every port, once each listens (3 when one does not: DOWN names them). It runs from
# the React Native package's folder, where connect's Metro checks read the project (the CLI's connect)
open_tunnel() {
  local p pid line folder=.
  DOWN=""
  [ -n "$PORTS" ] || return 0
  if pid=$(alive_in "$TUNNEL_ID"); then say "tunnel up (pid $pid) for $PORTS"; return 0; fi
  for p in $PORTS; do listening "$p" || DOWN="${DOWN:+$DOWN, }$p"; done
  [ -z "$DOWN" ] || return 3
  set --
  if [ "$METRO_AT" != 0 ]; then
    set -- --metro "$METRO_AT"
    folder=$(dirname "$(rn_package)")
  fi
  # shellcheck disable=SC2086 # one argument a port
  line=$(exec 9>&-; cd "$folder" && session_cli connect --session "$SID" $PORTS "$@" --detach --pid-file "$PID_FILE" 2>"$ERR") ||
    failed "draftvm connect $PORTS failed"
  pid=$(num "$line" pid)
  echo "$pid $(pid_start "$pid")" >"$TUNNEL_ID"
  echo "$line"
  say "tunnel up for $PORTS"
  JS_LOCATION=$(str "$line" jsLocation)
  write_state
  [ "$METRO_AT" != 0 ] && [ "$PLATFORM" = ios ] || return 0
  if [ -n "$JS_LOCATION" ]; then say "Metro on $METRO_AT: each app the device launches from now loads its bundle there"
  else   # connect kept Metro's tunnel on its own port, the session's platform unread, and said so on stderr
    cat "$ERR" >&2
    say "Metro on $METRO_AT has its tunnel, but the apps the device launches miss it, since connect could not read the session's platform (above); until the Mac link's Protocol 3 a Metro on 8081 serves them, in one worktree at a time"
  fi
}

ACTION=${1:-}
[ $# -gt 0 ] && shift
LOG=0 TARGET=.
# shellcheck disable=SC2034 # ACCOUNT_TOKEN and TOKEN_FROM are read by worktree-tools.sh and worktree-session.sh
for a in "$@"; do
  case $a in
    --log) LOG=1 ;;
    --token-stdin) IFS= read -r ACCOUNT_TOKEN || true; TOKEN_FROM="the DraftVM panel (Orca's secret store, on stdin)" ;;
    -*) die "usage: $0 setup|tunnel|archive [--log] [--token-stdin] | status|mcp [<worktree>]" 2 ;;
    *) TARGET=$a ;;
  esac
done
case $ACTION in
  setup)
    where
    started=$(epoch)
    ensure_dir; lock
    [ "$(epoch)" = "$started" ] || { say "this worktree was archived after this setup started: nothing done"; exit 0; }
    detect
    if [ "$PLATFORM" = off ]; then say "no iOS or Android target here: DraftVM stays off"; exit 0; fi
    need_cli; load; same_api; declared_ports
    # from here setup holds a binding it read for this API: an archive that gives up meanwhile is settled on the way out
    trap 'settle $?' EXIT
    # ports that changed since the tunnel opened (another RCT_METRO_PORT, another backend) need a new supervisor
    if [ "$BOUND_PORTS" != "$PORTS" ]; then stop_waiter; stop_tunnel; JS_LOCATION=""; fi
    bind
    register
    tunnel_or_wait
    say "done" ;;
  tunnel)
    where; ensure_dir; lock; load; same_api
    [ -n "$SID" ] || die "no DraftVM session bound here: run setup first"
    need_bin
    PORTS=$BOUND_PORTS METRO_AT=$BOUND_METRO PLATFORM=$BOUND_PLATFORM
    tunnel_or_wait
    say "done" ;;
  waiter)   # setup's, started by tunnel_or_wait; its argument is its bound in seconds
    where
    [[ $TARGET =~ ^[0-9]+$ ]] || TARGET=$WAIT_BOUND
    waiter "$TARGET" ;;
  archive)   # moves the epoch, then waits for a setup that holds the worktree (a device booting) up to ARCHIVE_WAIT
    where; ensure_dir; bump_epoch
    lock "$ARCHIVE_WAIT" "a setup holds this worktree (a device booting, say): archive waits for it to end, up to ${ARCHIVE_WAIT}s" \
      "a setup still holds this worktree past ${ARCHIVE_WAIT}s (a device still booting): it ends the session it binds once its wait is over"
    # before anything that can refuse: a kept binding's session may run on, its waiter and supervisor never do
    stop_waiter
    stop_tunnel
    load; same_api
    [ -z "$SID" ] || need_bin
    if [ -n "$SID" ]; then end_bound; fi
    rm -f "$STATE" "$TOKEN_FILE" "$DIR/recording.json"
    unregister
    say "done" ;;
  status)
    cd "$TARGET"; where; load; same_api
    printf '{"dir":%s,"binding":%s,"hookRunning":%s,"tunnelUp":%s,"tunnelWaiting":%s,"registered":%s,"metroPort":%s}\n' \
      "$(js "$DIR")" "$(if [ -n "$SID" ]; then cat "$STATE"; else echo null; fi)" "$(bool alive_in "$LOCK")" \
      "$(bool alive_in "$TUNNEL_ID")" "$(bool alive_in "$WAITER")" "$(js "$(cat "$REGISTERED" 2>/dev/null || true)")" "$(metro_default)" ;;
  mcp)
    cd "$TARGET"; where; load
    [ -n "${DRAFTVM_API:-}" ] || die "set DRAFTVM_API: the MCP server serves a session of the API it names alone" 2
    same_api
    [ -n "$SID" ] || die "no DraftVM session bound in $WT: run setup"
    DRAFTVM_SESSION=$SID DRAFTVM_TOKEN=$(cat "$TOKEN_FILE")
    export DRAFTVM_SESSION DRAFTVM_TOKEN
    exec "$BIN" --api "$API" mcp ;;
  *) die "usage: $0 setup|tunnel|archive [--log] [--token-stdin] | status|mcp [<worktree>]" 2 ;;
esac
