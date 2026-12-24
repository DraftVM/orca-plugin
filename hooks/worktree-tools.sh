#!/bin/bash
# The developer's tools the worktree hook calls (worktree-hook.sh sources it; installed beside it): the macOS Keychain
# for the account token and Claude Code for the session's MCP server, each bounded, since either may wait on a person
# (a Keychain prompt) or hang.
# shellcheck disable=SC2154 # ACCOUNT_TOKEN, ERR, REGISTERED, API, BIN, SELF and WT are the hook's
# shellcheck disable=SC2034 # TOKEN_FROM is the hook's, read by worktree-session.sh

# Claude Code's mcp commands (a node start, and get's look at each server) and the Keychain's read (a prompt the
# developer answers)
CLAUDE_BOUND=60
KEYCHAIN_BOUND=60
KEYCHAIN_ERR=""

# bounded <seconds> <command...>: the command, killed by SIGALRM (exit 142) past the bound; no coreutils timeout on macOS.
# Its perl starts with both locks' descriptors closed (9, the worktree's; 8, mcp_lock's). A caller never puts 9>&- on
# bounded itself: on a function call, macOS's bash 3.2 keeps a copy of descriptor 9 open across exec while the function
# runs, which perl would inherit
bounded() { perl -e 'alarm shift; exec @ARGV or exit 127' "$@" 9>&- 8>&-; }

# account_token: ACCOUNT_TOKEN from stdin (read at the start), the token file's first line or the Keychain, and
# TOKEN_FROM, which of them; 1 when none. security's 44 is no such item; any other exit (a locked Keychain over ssh, a
# refused prompt, the bound's 142) is its own failure, KEYCHAIN_ERR, which need_account names and archive's end passes
# over for the session's token
account_token() {
  local f=${DRAFTVM_TOKEN_FILE:-$HOME/.config/draftvm/token} rc=0
  [ -z "$ACCOUNT_TOKEN" ] || return 0
  if [ -f "$f" ]; then
    case $(ls -ln "$f") in -r[w-]-------*) ;; *) die "$f is readable by others: chmod 600 '$f'" 2 ;; esac
    ACCOUNT_TOKEN=$(head -n1 "$f" | tr -d '\r') TOKEN_FROM=$f
  elif [ "$(uname)" = Darwin ]; then
    TOKEN_FROM="the Keychain item -s draftvm -a account-token"
    ACCOUNT_TOKEN=$(exec 9>&-; bounded "$KEYCHAIN_BOUND" security find-generic-password -s draftvm -a account-token -w 2>"$ERR") || rc=$?
    case $rc in
      0|44) ;;
      *) ACCOUNT_TOKEN="" KEYCHAIN_ERR="the Keychain did not give the DraftVM account token (security exit $rc): $(head -n1 "$ERR")" ;;
    esac
  fi
  [ -n "$ACCOUNT_TOKEN" ]
}
need_account() {
  account_token || die "${KEYCHAIN_ERR:-no DraftVM account token: save it with \`security add-generic-password -s draftvm -a account-token -w\`, or in ${DRAFTVM_TOKEN_FILE:-~/.config/draftvm/token} at mode 600}" 2
}

# claude_has: which draftvm MCP server Claude Code finds in this worktree: "ours" (a worktree hook's mcp mode, from
# either copy: the installed one orca.yaml runs, or the plugin's own the panel runs), "theirs" (a local one of the
# developer's), "unknown" (a local one whose Command line `get` no longer prints as claude 2.1 did), "user" (one of the
# developer's for every project, which a local one outranks in this repository alone), or "" (none, or a project's
# .mcp.json, which a branch writes and a local one outranks). `mcp get` prints its Scope, Command and Args lines. Run it
# as $(exec 9>&- 8>&-; claude_has): a subshell holds both locks' descriptors too, and may outlive a run killed meanwhile
claude_has() {
  local got cmd
  got=$(bounded "$CLAUDE_BOUND" claude mcp get draftvm 2>/dev/null) || return 0
  case $got in *"Scope: Local"*|*"Scope: User"*) ;; *) return 0 ;; esac
  cmd=$(sed -nE 's/^ *Command: //p' <<<"$got")
  if [ "$cmd" = /bin/bash ] && [[ $(sed -nE 's/^ *Args: //p' <<<"$got") == */worktree-hook.sh\ mcp ]]; then
    echo ours
  elif [[ $got == *"Scope: User"* ]]; then
    echo user
  elif [ -z "$cmd" ]; then
    echo unknown
  else
    echo theirs
  fi
}

# mcp_lock and mcp_unlock: Claude Code keys a local server by the main checkout's path, so every worktree of a
# repository shares one draftvm registration. It changes under
# the kernel's flock on the common Git dir's draftvm-mcp-lock, through descriptor 8, so one worktree's register and
# another's unregister never interleave; 75 when another holds it past two Claude Code calls. Its perl may outlive a run
# killed while it waits, so it starts with the worktree's descriptor 9 closed (worktree-procs.sh, lock)
mcp_lock() {
  exec 8>>"$(git rev-parse --git-common-dir)/draftvm-mcp-lock"
  perl -e 'use Fcntl qw(:flock); open(my $f, ">&=", 8) or exit 2; $SIG{ALRM} = sub { exit 75 }; alarm $ARGV[0];
    flock($f, LOCK_EX) or exit 75' $((2 * CLAUDE_BOUND + 10)) 9>&-
}
mcp_unlock() { exec 8>&-; }

# register: DraftVM's MCP server in Claude Code's local scope, once for the repository, wherever its agent runs (an Orca
# worker on another host included). Its command names no worktree: Claude Code starts it in the folder the agent runs
# in, and the mcp mode serves that worktree's own binding, so each worktree's agent gets its own session and token.
# The mark is written before the add, so a setup cut off in it leaves a mark archive acts on, and the server, once
# added, is known as ours by its command
register() {
  command -v claude >/dev/null 2>&1 || return 0
  mcp_lock || { mcp_unlock; say "the draftvm MCP server was not registered: another worktree's hook held its lock"; return 0; }
  local has
  has=$(exec 9>&- 8>&-; claude_has)
  case $has in
    ours) echo claude >"$REGISTERED" ;;
    theirs) say "Claude Code here has a draftvm MCP server of your own: left as it is" ;;
    unknown) say "Claude Code here has a draftvm MCP server this hook cannot read (\`claude mcp get draftvm\`): left as it is" ;;
    *)
      echo claude >"$REGISTERED"
      if bounded "$CLAUDE_BOUND" claude mcp add -s local draftvm -e "DRAFTVM_API=$API" -e "DRAFTVM_BIN=$(command -v "$BIN")" -- /bin/bash "$SELF" mcp >/dev/null 2>"$ERR"; then
        say "the draftvm MCP server is registered for Claude Code in this repository's worktrees"
        # a server of the developer's for every project stays as it is, and the local one goes ahead of it in this
        # repository's folders, the main checkout too, until the last archive
        [ "$has" != user ] || say "your own draftvm MCP server for every project is unchanged; in this repository's folders, the main checkout too, the worktree's server goes ahead of it until the last archive"
      else
        rm -f "$REGISTERED"
        say "the draftvm MCP server was not registered: $(head -n1 "$ERR")"
      fi ;;
  esac
  mcp_unlock
}
# unregister: the repository's one local server, once no worktree of it is bound, since they share it: when Claude Code
# shows it as ours, whichever worktree's setup marked it, or when this worktree's mark names it and it is not shown as
# the developer's local one (a server it cannot read, or the developer's for every project with ours already gone, where
# the local remove does nothing). With no Claude Code to ask, the mark stays and the run says so. Its caller removes this worktree's binding first, so two archives at once never each see the other's and
# both keep the server
unregister() {
  local has
  # register takes this lock first, so without its file no hook registered anything in this repository
  [ -f "$(git rev-parse --git-common-dir)/draftvm-mcp-lock" ] || return 0
  if ! command -v claude >/dev/null 2>&1; then
    [ -n "$(repo_bindings)" ] ||
      say "claude is not on PATH, so the draftvm MCP server setup registered in Claude Code may stay: archive again with claude on PATH, or run \`claude mcp remove -s local draftvm\` in this repository"
    return 0
  fi
  if mcp_lock; then
    if [ -z "$(repo_bindings)" ]; then
      has=$(exec 9>&- 8>&-; claude_has)
      if [ "$has" = ours ] || { [ -f "$REGISTERED" ] && [ "$has" != theirs ]; }; then
        bounded "$CLAUDE_BOUND" claude mcp remove -s local draftvm >/dev/null 2>&1 || true
      fi
    fi
  else
    say "the draftvm MCP server stays: another worktree's hook held its lock (\`claude mcp remove -s local draftvm\` removes it)"
  fi
  mcp_unlock
  rm -f "$REGISTERED"
}
