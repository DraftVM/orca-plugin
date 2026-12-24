#!/bin/bash
# The worktree's DraftVM session through the CLI (worktree-hook.sh sources it; installed beside it): its create, its
# wait and its reuse under the account's token, its end under the account's and then the session's own, and setup's
# end of what an archive gave up waiting for. The API refuses a session's own token on the session's read (403),
# so every read is the account's.
# shellcheck disable=SC2154 # SID, API, BIN, ERR, DIR, TOKEN_FILE, PLATFORM, BOUND_PLATFORM, ACCOUNT_TOKEN, TOKEN_FROM and started are the hook's

# the CLI's exits for any 401 and any 404 of the API (manifest.test.mjs holds them equal); any
# other refusal, a 403 among them, is its exit 1
EXIT_REFUSED=7
EXIT_NOT_FOUND=8

# session_cli and account_cli <args>: the CLI against the binding's API with the session's own token or the account's,
# the lock's descriptor closed (worktree-procs.sh, lock)
session_cli() { DRAFTVM_TOKEN=$(cat "$TOKEN_FILE" 2>/dev/null || true) "$BIN" --api "$API" "$@" 9>&-; }
account_cli() { DRAFTVM_TOKEN=$ACCOUNT_TOKEN "$BIN" --api "$API" "$@" 9>&-; }

# account_failed <what> <exit>: an account call's failure: a 401 names the account token and where it was read from,
# since a wrong or revoked token is the developer's to replace; any other exit dies with the CLI's cause (failed)
account_failed() {
  [ "$2" = "$EXIT_REFUSED" ] || failed "$1"
  die "$1: the account token from $TOKEN_FROM was refused (wrong or revoked): $(head -n1 "$ERR")"
}

# end_bound: ends the bound session, true only once it ended now. The account's token first, when this API's; any
# refusal of it (a 401; a 404, a session of another account or none; the exit 1 of a 403, such as a session's dvs_
# token saved as the account's) hands the end to the session's own token, whose 401 is a session over or one whose
# minting key was revoked while it runs: the binding is kept. No answer (exit 6)
# keeps it at once, with the CLI's cause: the session's token would go to the same API
end_bound() {
  local rc=0 untried="" account=""
  if [ -z "${DRAFTVM_API:-}" ]; then untried="DRAFTVM_API is not set in this shell"
  elif ! account_token; then untried=${KEYCHAIN_ERR:-"no DraftVM account token in the Keychain or ${DRAFTVM_TOKEN_FILE:-$HOME/.config/draftvm/token}"}
  else
    account_cli device end "$SID" >/dev/null 2>"$ERR" || rc=$?
    case $rc in
      0) say "session $SID ended"; return 0 ;;
      1|"$EXIT_REFUSED"|"$EXIT_NOT_FOUND") account="the account token from $TOKEN_FROM cannot end it ($(head -n1 "$ERR"))"
         say "session $SID: $account; ending it with its own token" ;;
      *) failed "could not end session $SID, binding kept: run archive again" ;;
    esac
  fi
  rc=0
  session_cli device end "$SID" >/dev/null 2>"$ERR" || rc=$?
  case $rc in
    0) say "session $SID ended" ;;
    "$EXIT_REFUSED"|"$EXIT_NOT_FOUND") [ -z "$untried" ] || die "session $SID refuses its own token, so it most likely ended (idle, or from elsewhere), and the account's token was not tried: $untried. The binding is kept: set that and archive again, or remove the binding once you know the session ended (rm -r '$DIR')"
      die "session $SID refuses its own token (it ended, or its minting key was revoked while it runs) and $account: the binding is kept; end it as the account that made it, then remove the binding (rm -r '$DIR')" ;;
    *) failed "could not end session $SID, binding kept: run archive again" ;;
  esac
}

# over <line>: the CLI's wait printed a session that ended or failed, its exit 1; any other exit 1 (a 403, nothing on
# stdout) is a failure that keeps the binding, since the session may run
over() { case $(str "$1" status) in ended|failed) ;; *) return 1 ;; esac; }

# wait_running: LINE, the bound session once it no longer provisions (the CLI's wait under the account's token, its
# bounds); dies when it is over, with its reason, or with the CLI's cause
wait_running() {
  local rc=0
  LINE=$(exec 9>&-; account_cli device get "$SID" --wait 2>"$ERR") || rc=$?
  case $rc in
    0) ;;
    1) over "$LINE" || failed "cannot read session $SID"; die "session $SID is $(str "$LINE" status): $(str "$LINE" reason)" ;;
    *) account_failed "cannot read session $SID" "$rc" ;;
  esac
}

# bind: reuse the bound session while it is usable, else create one and bind it before the CLI waits on it, so a run
# cut off while the device boots leaves a binding archive ends
bind() {
  local line shown tok rc=0
  need_account
  if [ -n "$SID" ]; then
    LINE=$(exec 9>&-; account_cli device get "$SID" --wait 2>"$ERR") || rc=$?
    case $rc in
      0) [ "$BOUND_PLATFORM" = "$PLATFORM" ] || die "this worktree is bound to an $BOUND_PLATFORM session ($SID): archive it first"
         say "reusing session $SID" ;;
      1) over "$LINE" || failed "cannot read session $SID"
         say "session $SID is $(str "$LINE" status): binding a new one"; drop_binding ;;
      "$EXIT_NOT_FOUND") say "session $SID is another account's or gone: ending it with its own token, then binding a new one"
         end_bound; drop_binding ;;
      *) account_failed "cannot read session $SID" "$rc" ;;
    esac
  fi
  if [ -z "$SID" ]; then
    [ -n "${DRAFTVM_DEVICE_TYPE:-}" ] && [ -n "${DRAFTVM_DEVICE_RUNTIME:-}" ] || die "set DRAFTVM_DEVICE_TYPE and DRAFTVM_DEVICE_RUNTIME to the device to create" 2
    set -- device create --platform "$PLATFORM" --type "$DRAFTVM_DEVICE_TYPE" --runtime "$DRAFTVM_DEVICE_RUNTIME" --no-wait
    [ -n "${DRAFTVM_APP:-}" ] && set -- "$@" --app "$DRAFTVM_APP"
    # an archive since the lock's check (a Keychain prompt, a slow find) stops the create, so no device boots for a
    # worktree already archived (seen in a rehearsal: one came 0.3 s after setup started); settle tidies
    [ "$(epoch)" = "$started" ] || { say "this worktree was archived after this setup started: no device created"; exit 0; }
    API=$DRAFTVM_API rc=0
    line=$(exec 9>&-; account_cli "$@" 2>"$ERR") || rc=$?
    [ "$rc" = 0 ] || account_failed "device create failed" "$rc"
    shown=$(sed -E 's/"sessionToken":"[^"]*",//; s/,"sessionToken":"[^"]*"//' <<<"$line")   # never printed with its token
    SID=$(str "$line" sessionId) tok=$(str "$line" sessionToken)
    [[ $SID =~ ^[A-Za-z0-9._-]+$ && $tok =~ ^[A-Za-z0-9._-]+$ ]] || die "device create printed no session id and token: $shown"
    echo "$shown"
    echo "$tok" >"$TOKEN_FILE.tmp" && mv "$TOKEN_FILE.tmp" "$TOKEN_FILE"
    write_state
    wait_running
  fi
  write_state
  echo "$LINE"
  say "session $SID $(str "$LINE" status) on $PLATFORM; live: $(str "$LINE" liveUrl)"
}

# settle <status>: setup's way out once it has read the binding and checked its API (the lock's tidy included), on
# every path, a failed device wait too. When an archive moved the epoch meanwhile and gave up waiting for the lock
# (ARCHIVE_WAIT, or killed), it ends what is bound here as that archive would have, exiting 0, or 1 with the binding
# kept when the end fails; with nothing bound it removes what is left and keeps <status>; else it exits with <status>
settle() {
  local rc=$1
  trap - EXIT
  if [ "$(epoch)" != "$started" ]; then
    if [ -n "${SID:-}" ]; then
      say "this worktree was archived while this setup ran: ending session $SID and removing its binding"
      rc=0
      (end_bound) || rc=$?
    fi
    if [ "$rc" = 0 ] || [ -z "${SID:-}" ]; then drop_binding; unregister; fi
  fi
  tidy
  exit "$rc"
}
