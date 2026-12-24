#!/bin/bash
# The worktree hook's processes (worktree-hook.sh sources it; installed beside it): the lock one run a worktree holds,
# the `draftvm connect` supervisor and setup's waiter, each known by its pid and its start time, so a pid the system
# gave to another process since never names it, and the bound on each tool that may hang.
# shellcheck disable=SC2154 # DIR, LOCK, EPOCH, STATE, WAITER, TUNNEL_ID, PID_FILE, SELF, DOWN and BOUND_PORTS are the hook's

# the supervisor DELETEs its tunnels on SIGTERM in about a second; past this it is killed, and the session's
# end closes its tunnels
STOP_BOUND=10
# setup's waiter: how long it waits for Metro and the backends to listen, and how often it looks
WAIT_BOUND=1800
WAIT_POLL=2
# pid_start and pid_is: scripts/pid.sh's, copied since the hook is installed without the repository: a process is its pid and its start
# time, so a pid the system gave to another process since never names it
pid_start() { local s; s=$(LC_ALL=C TZ=UTC0 ps -o lstart= -p "${1:-}" 2>/dev/null) || return 0; echo "${s// /}"; }
pid_is() { [ -n "${2:-}" ] && [ "$(pid_start "${1:-}")" = "$2" ]; }
# alive_in <file>: the pid a "pid start" file names while that process runs; 1 when none
alive_in() {
  local pid="" start=""
  [ -f "$1" ] || return 1
  read -r pid start <"$1" || true
  pid_is "$pid" "$start" && echo "$pid"
}

# lock [<seconds> <waiting> <why>]: one run a worktree at a time: the kernel's flock on the Git dir's draftvm-lock, taken
# through this shell's descriptor 9, so it is released when the run ends however it ends, and no run takes it from one
# it thinks dead. Every command that may outlive the run (the waiter, the supervisor, each CLI and claude call,
# mcp_lock's wait, a long $(...)) starts with 9 closed. With <seconds> (archive), a holder is waited for that long,
# <waiting> said once as the wait starts, so a developer knows why nothing happens for up to a device's boot; past it
# the run dies 75 with <why>. Else a holder is exit 75 at once.
# The file holds the holder's pid and start time, status's hookRunning
lock() {
  local id
  id="$$ $(pid_start $$)"
  exec 9<>"$LOCK"
  take_lock 0 "$id" || { [ -n "${1:-}" ] && say "$2" && take_lock "$1" "$id"; } ||
    die "${3:-another draftvm hook runs in this worktree: try again when it ends}" 75
  trap tidy EXIT
}
# take_lock <seconds> <id>: the flock on descriptor 9, waiting up to <seconds> for a holder (0: not at all), 75 past
# it; then the file holds <id>
take_lock() {
  perl -e 'use Fcntl qw(:flock); open(my $f, "+<&=", 9) or exit 2; $SIG{ALRM} = sub { exit 75 }; alarm $ARGV[0];
    flock($f, $ARGV[0] ? LOCK_EX : LOCK_EX | LOCK_NB) or exit 75; truncate($f, 0); syswrite($f, "$ARGV[1]\n")' "$1" "$2"
}

# tidy: the run's error file, and its folder when left empty: a run that bound nothing
tidy() { rm -f "$ERR"; rmdir "$DIR" 2>/dev/null || true; }

# epoch: archive's count, its tombstone, moved before archive waits for the lock: a setup that started before it
# creates nothing, and one that holds the lock past it ends what it bound once its wait is over
epoch() { cat "$EPOCH" 2>/dev/null || echo 0; }
bump_epoch() { echo $(($(epoch) + 1)) >"$EPOCH.$$" && mv "$EPOCH.$$" "$EPOCH"; }

listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }


# tunnel_or_wait: the tunnel now, or the waiter that opens it once its ports listen
tunnel_or_wait() {
  local rc=0 pid
  open_tunnel || rc=$?
  [ "$rc" = 3 ] || return "$rc"
  if pid=$(alive_in "$WAITER"); then say "tunnel waits (pid $pid) for 127.0.0.1 port $DOWN to listen"; return 0; fi
  nohup /bin/bash "$SELF" waiter "$WAIT_BOUND" </dev/null >>"$DIR/hook.log" 2>&1 9>&- &
  pid=$!
  echo "$pid $(pid_start "$pid")" >"$WAITER"
  say "tunnel waits for 127.0.0.1 port $DOWN to listen, then opens, for up to ${WAIT_BOUND}s: start Metro and the backends"
}

stop_waiter() {
  local pid
  if pid=$(alive_in "$WAITER"); then kill -TERM "$pid" 2>/dev/null || true; fi
  rm -f "$WAITER"
}

stop_tunnel() {
  local pid start end
  if pid=$(alive_in "$TUNNEL_ID"); then
    read -r _ start <"$TUNNEL_ID"
    kill -TERM "$pid" 2>/dev/null || true
    end=$((SECONDS + STOP_BOUND))
    while pid_is "$pid" "$start"; do
      if [ "$SECONDS" -ge "$end" ]; then kill -KILL "$pid" 2>/dev/null || true; say "tunnel (pid $pid) ignored SIGTERM for ${STOP_BOUND}s: killed"; break; fi
      sleep 0.1
    done
  fi
  rm -f "$TUNNEL_ID" "$PID_FILE"
}

bool() { if "$@" >/dev/null; then echo true; else echo false; fi; }

# waiter <seconds>: the waiter's run: opens the tunnel once every bound port listens, while the binding stands, until a
# supervisor runs (a port that went down between its look and the open leaves none, and it looks again) or the bound
# passes; archive stops it
waiter() {
  local end=$((SECONDS + $1)) up p rc
  while [ "$SECONDS" -lt "$end" ] && [ -f "$STATE" ]; do
    load
    up=1
    for p in $BOUND_PORTS; do listening "$p" || up=0; done
    if [ "$up" = 1 ]; then
      rc=0
      /bin/bash "$SELF" tunnel || rc=$?
      case $rc in 0|75) ;; *) exit "$rc" ;; esac
      ! alive_in "$TUNNEL_ID" >/dev/null || exit 0
    fi
    sleep "$WAIT_POLL"
  done
  [ ! -f "$STATE" ] || say "the tunnel waited ${1}s for its ports to listen: start them, then run: $SELF tunnel"
}
