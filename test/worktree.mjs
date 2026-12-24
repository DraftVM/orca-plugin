// The tests' scratch Git worktrees, the fake draftvm CLI's store (fake-draftvm.sh) and the fake tools on PATH: each
// test gets its own folder, HOME and account token file, and every supervisor and waiter it started is killed when it
// ends, whatever the test did.
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = fileURLToPath(new URL('..', import.meta.url))
export const HOOK = join(ROOT, 'hooks', 'worktree-hook.sh')
export const FAKE = join(ROOT, 'test', 'fake-draftvm.sh')
export const RN = JSON.stringify({ dependencies: { react: '19.1.0', 'react-native': '0.80.0' } })
/** The hook's files as the README's install step copies them (`cp orca-plugin/hooks/worktree-*.sh`). */
export const INSTALLED = readdirSync(join(ROOT, 'hooks')).filter((f) => /^worktree-.*\.sh$/.test(f))
/** Installs the hook into <dir> as the README does. */
export function install(dir) {
  mkdirSync(dir, { recursive: true })
  for (const f of INSTALLED) copyFileSync(join(ROOT, 'hooks', f), join(dir, f))
}
/** <x> matched literally inside a RegExp. */
export const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A pid's liveness: kill 0 answers without signalling. @param {number} pid */
export function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** A pid's start time as the hook keeps it (worktree-procs.sh's pid_start), "" once it ended. */
export const startOf = (pid) => spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { env: { LC_ALL: 'C', TZ: 'UTC0' }, encoding: 'utf8' }).stdout.replace(/\s/g, '')

/** Waits on <cond> every 50 ms, at most <ms>; whether it held. */
export async function until(cond, ms = 20_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return cond()
}

/** A TCP listener on 127.0.0.1, standing for Metro or a local backend; rejects when the port is taken. */
export async function listener(t, port = 0) {
  const srv = createServer((s) => s.destroy())
  await new Promise((resolve, reject) => {
    srv.once('error', reject) // EADDRINUSE, unhandled, fails the test instead of skipping it
    srv.listen(port, '127.0.0.1', resolve)
  })
  t.after(() => srv.close())
  return /** @type {import('node:net').AddressInfo} */ (srv.address()).port
}

/** A free port on 127.0.0.1, nothing listening on it once this answers. */
export async function freePort() {
  const srv = createServer()
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  const { port } = /** @type {import('node:net').AddressInfo} */ (srv.address())
  await new Promise((r) => srv.close(r))
  return port
}

const tool = (dir, name, body) => {
  writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`)
  chmodSync(join(dir, name), 0o755)
}

// Claude Code's `mcp` commands as the real one answers them (claude 2.x, read in a scratch HOME): a server's Scope,
// Command and Args lines, local over user over a project's .mcp.json; each call and the DRAFTVM_TOKEN it saw logged.
// A local server is keyed by the main checkout's path, so every linked worktree of a repository shares it (claude
// 2.1.357). FAKE_CLAUDE_GET_SLEEP and FAKE_CLAUDE_ADD_SLEEP make
// that call one process sleeping (its pid in claude.sleeper), FAKE_CLAUDE_GET_DELAY=N a get that answers N s late,
// FAKE_CLAUDE_ADD_FAIL=1 an add that fails, FAKE_CLAUDE_REWORD=1 a get that words its Command line otherwise
const CLAUDE = [
  'common=$(git rev-parse --git-common-dir 2>/dev/null) && root=$(cd "$common/.." && pwd -P) || root=$PWD',
  'local="$D/claude.local.$(printf %s "$root" | cksum | cut -d" " -f1)"',
  'echo "$PWD $*" >> "$D/claude.calls"; echo "${DRAFTVM_TOKEN-unset}" >> "$D/claude.env"',
  'nap() { echo "$$" > "$D/claude.sleeper"; exec sleep "$1"; }',
  'case "$2" in',
  '  get) [ -z "${FAKE_CLAUDE_GET_SLEEP:-}" ] || nap "$FAKE_CLAUDE_GET_SLEEP"; sleep "${FAKE_CLAUDE_GET_DELAY:-0}"',
  '       if [ -f "$local" ]; then out=$(cat "$local"); [ -z "${FAKE_CLAUDE_REWORD:-}" ] || out=${out//Command:/Executable:}',
  '         printf "draftvm:\\n  Scope: Local config (private to you in this project)\\n%s\\n" "$out"',
  '       elif [ -f "$D/claude.user" ]; then printf "draftvm:\\n  Scope: User config (available in all your projects)\\n%s\\n" "$(cat "$D/claude.user")"',
  '       elif grep -q \'"draftvm"\' .mcp.json 2>/dev/null; then printf "draftvm:\\n  Scope: Project config (shared via .mcp.json)\\n  Command: /bin/sh\\n"',
  '       else echo \'No MCP server named "draftvm".\'; exit 1; fi ;;',
  '  add) [ ! -f "$local" ] || { echo "MCP server draftvm already exists in local config" >&2; exit 1; }',
  '       [ -z "${FAKE_CLAUDE_ADD_FAIL:-}" ] || { echo "Invalid MCP server configuration" >&2; exit 1; }',
  '       while [ "$1" != -- ]; do shift; done; shift; cmd=$1; shift',
  '       printf "  Command: %s\\n  Args: %s\\n" "$cmd" "$*" > "$local"; [ -z "${FAKE_CLAUDE_ADD_SLEEP:-}" ] || nap "$FAKE_CLAUDE_ADD_SLEEP" ;;',
  '  remove) rm -f "$local" ;;',
  'esac',
].join('\n')

/** @param {import('node:test').TestContext} t */
export function scratch(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'draftvm-orca-'))) // macOS's /var is a link, and the hook names itself by pwd -P
  const store = join(dir, 'fake')
  const bin = join(dir, 'bin')
  mkdirSync(store)
  mkdirSync(bin)
  mkdirSync(join(dir, '.config', 'draftvm'), { recursive: true })
  writeFileSync(join(dir, '.config', 'draftvm', 'token'), 'dvm_account\n', { mode: 0o600 })
  // no test reads the Keychain (security's 44 is no such item), and Claude Code's config is the scratch folder's
  tool(bin, 'security', 'echo "security: The specified item could not be found in the keychain." >&2; exit 44')
  tool(bin, 'claude', `D=${JSON.stringify(dir)}\n${CLAUDE}`)
  // the hook reads the Keychain on a Mac alone: every test machine is one
  tool(bin, 'uname', '[ $# -gt 0 ] || { echo Darwin; exit 0; }; exec /usr/bin/uname "$@"')
  const worktrees = []
  t.after(() => {
    for (const wt of worktrees) {
      const d = s.bdir(wt)
      // only the process each file names by its pid and start time: a pid that ended may be another test's by now
      for (const [file, group] of [['tunnel.id', true], ['waiter.id', false]]) {
        try {
          const [pid, start] = readFileSync(join(d, file), 'utf8').trim().split(' ')
          if (start && startOf(pid) === start) process.kill(group ? -Number(pid) : Number(pid), 'SIGKILL')
        } catch { /* none left */ }
      }
    }
    rmSync(dir, { recursive: true, force: true })
  })
  const base = {
    PATH: `${bin}:${process.env.PATH}`,
    HOME: dir,
    FAKE_DRAFTVM_DIR: store,
    DRAFTVM_BIN: FAKE,
    DRAFTVM_API: 'https://api.example',
    DRAFTVM_DEVICE_TYPE: 'iPhone 17 Pro',
    DRAFTVM_DEVICE_RUNTIME: 'iOS 26.5',
  }
  const s = {
    dir,
    store,
    bin,
    env: (extra = {}) => ({ ...base, ...extra }),
    /** A Git repository with <files>, standing for a worktree Orca made. */
    worktree(name, files = {}) {
      const wt = join(dir, name)
      mkdirSync(wt, { recursive: true })
      spawnSync('git', ['init', '-q', wt])
      for (const [f, body] of Object.entries(files)) {
        mkdirSync(join(wt, f, '..'), { recursive: true })
        writeFileSync(join(wt, f), body)
      }
      worktrees.push(wt)
      return wt
    },
    /** A linked worktree of <repo>'s files, as `git worktree add` makes it: its Git dir is .git/worktrees/<name>. */
    linked(repo, name) {
      spawnSync('git', ['-C', repo, 'add', '-A'])
      spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'init'])
      const wt = join(dir, name)
      spawnSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', name, wt])
      worktrees.push(wt)
      return wt
    },
    /** Runs the hook in <wt> and waits for it, as orca.yaml's setup or archive does. */
    hook(action, wt, extra = {}, ...rest) {
      return spawnSync('/bin/bash', [HOOK, action, ...rest], { cwd: wt, env: s.env(extra), encoding: 'utf8', timeout: 60_000 })
    },
    /** The hook started and not waited for: its exit, stdout and stderr once it ends; .stderr() its stderr so far. */
    hookAsync(action, wt, extra = {}) {
      const child = spawn('/bin/bash', [HOOK, action], { cwd: wt, env: s.env(extra) })
      t.after(() => child.kill('SIGKILL'))
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (b) => (stdout += b))
      child.stderr.on('data', (b) => (stderr += b))
      const done = new Promise((resolve) => child.on('close', (status) => resolve({ status, stdout, stderr })))
      return Object.assign(done, { stderr: () => stderr })
    },
    /** The fake API's sessions: [{id, status}]. */
    sessions() {
      const d = join(store, 'sessions')
      if (!existsSync(d)) return []
      return readdirSync(d).filter((f) => !f.includes('.')).map((id) => ({ id, status: readFileSync(join(d, id), 'utf8').trim() }))
    },
    live: () => s.sessions().filter((x) => x.status !== 'ended'),
    tunnels: () => (existsSync(join(store, 'tunnels')) ? readdirSync(join(store, 'tunnels')).sort() : []),
    calls: () => (existsSync(join(store, 'calls')) ? readFileSync(join(store, 'calls'), 'utf8').split('\n').filter(Boolean) : []),
    claude: () => (existsSync(join(dir, 'claude.calls')) ? readFileSync(join(dir, 'claude.calls'), 'utf8').split('\n').filter(Boolean) : []),
    /** The DRAFTVM_TOKEN each claude call saw, "unset" when none. */
    claudeEnv: () => (existsSync(join(dir, 'claude.env')) ? readFileSync(join(dir, 'claude.env'), 'utf8').split('\n').filter(Boolean) : []),
    /** The pid a sleeping fake claude or security wrote to <file>, killed only while it has the start time it had. */
    async sleeper(t, file) {
      await until(() => existsSync(join(dir, file)), 60_000)
      const pid = Number(readFileSync(join(dir, file), 'utf8'))
      const start = startOf(pid)
      t.after(() => { try { if (start && startOf(pid) === start) process.kill(pid, 'SIGKILL') } catch { /* ended */ } })
      return pid
    },
    /** A lock holder standing for another run of the hook in <wt>: it holds the worktree's flock (or <lock>'s, the
     *  repository's draftvm-mcp-lock, say) until killed. */
    async holdLock(t, wt, lock = `${s.bdir(wt)}-lock`) {
      const p = spawn('perl', ['-e', 'use Fcntl ":flock"; open(F, ">>", $ARGV[0]) or die; flock(F, LOCK_EX) or die; $| = 1; print "held\\n"; sleep 120', lock])
      t.after(() => p.kill('SIGKILL'))
      await new Promise((r) => p.stdout.once('data', r))
      return p
    },
    /** The binding's folder: the worktree's own Git dir's draftvm/. */
    bdir: (wt) => spawnSync('git', ['-C', wt, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8' }).stdout.trim() + '/draftvm',
    state: (wt) => JSON.parse(readFileSync(join(s.bdir(wt), 'worktree-session.json'), 'utf8')),
    /** The worktree's lock file: the pid and start time of the run that last took the lock, '' before any. */
    lockLine: (wt) => (existsSync(`${s.bdir(wt)}-lock`) ? readFileSync(`${s.bdir(wt)}-lock`, 'utf8') : ''),
    supervisor: (wt) => Number(readFileSync(join(s.bdir(wt), 'tunnel.id'), 'utf8').split(' ')[0]),
  }
  return s
}
