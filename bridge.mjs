// The plugin worker's bridge: which worktree the panel shows, its binding as the worktree hook's `status` answers it,
// the session, its tunnels and the capabilities as the draftvm CLI reads them, and the hook and CLI runs the panel's
// buttons start. Every call to the DraftVM API goes through the CLI, which owns the cleartext rule, the redirects, the
// retries and each answer's class (its exit code); the hook owns the binding and its one gate (the same API). This file
// keeps no copy of either.
import { execFile, spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isLocal } from './launch.mjs'
import { over } from './panel/model.mjs'

export const HOOK = fileURLToPath(new URL('./hooks/worktree-hook.sh', import.meta.url))
const EXIT_NOT_FOUND = 8 // the CLI's exit for any 404 of the API (manifest.test.mjs holds them equal)
const LOG_TAIL_BYTES = 4096 // the hook log's last lines the panel shows; one run writes about ten
// a read the panel waits on: it polls every 3 s (panel/panel.mjs), and the CLI would retry an API that does not answer
// for 60 s; a launch's read is shorter, inside the 2 s Orca gives its hook
const READ_BOUND_MS = 5000
const LAUNCH_READ_MS = 1500
// a CLI run a button waits on: a recording's stop waits up to 100 s for its upload, under plugin.request's 120 s
const ACTION_BOUND_MS = 110_000

/** A failure the panel shows: `setup`, `invalid`, `offline`, `not_found` or `api`. */
export class BridgeError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** The CLI the plugin runs: Settings' cliPath, else draftvm on PATH. @param {any} settings */
export const cliBin = (settings) => String(settings?.cliPath ?? '').trim() || 'draftvm'

/** The device to create: the "Type@Runtime" setting, else the first the account's hosts offer with a free slot. */
export function pickPin(caps, platform, setting) {
  if (setting && setting.includes('@')) {
    const [type, runtime] = setting.split('@').map((s) => s.trim())
    if (type && runtime) return { type, runtime }
  }
  const offered = (caps?.devices ?? []).filter((d) => d?.pin?.platform === platform)
  const entry = offered.find((d) => d.freeSlots > 0) ?? offered[0]
  return entry ? { type: entry.pin.type, runtime: entry.pin.runtime } : null
}

/** @param {string} path */
function readJSON(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** @param {string} path a file's last lines, at most LOG_TAIL_BYTES of it */
function tail(path) {
  let fd
  try {
    fd = openSync(path, 'r')
    const size = statSync(path).size
    const buf = Buffer.alloc(Math.min(size, LOG_TAIL_BYTES))
    readSync(fd, buf, 0, buf.length, size - buf.length)
    return buf.toString('utf8').split('\n').filter(Boolean).slice(-6)
  } catch {
    return []
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** The newest MP4 in a binding's recordings/. @param {string} dir */
function newest(dir) {
  try {
    return readdirSync(join(dir, 'recordings')).filter((f) => f.endsWith('.mp4')).sort().map((f) => join(dir, 'recordings', f)).pop() ?? null
  } catch {
    return null
  }
}

/**
 * @param {{host: {call: (m: string, p?: any) => Promise<any>}, log?: (m: string) => void, env?: NodeJS.ProcessEnv}} deps
 *   env is what the hook and the CLI inherit: the plugin worker's own, which Orca strips of tokens
 */
export function createBridge({ host, log = () => {}, env = process.env }) {
  async function creds() {
    const { settings = {} } = (await host.call('settings.get', {})) ?? {}
    const { value } = (await host.call('secrets.get', { key: 'token' })) ?? {}
    return { api: String(settings.apiUrl ?? '').trim(), token: value ?? '', bin: cliBin(settings), settings }
  }

  /** The focused worktree's folder and host, from Orca's context and its workspace list; null when none is focused. */
  async function focused() {
    const ctx = await host.call('workspace.readContext', {})
    if (!ctx) return null
    const { workspaces = [] } = await host.call('workspace.list', {})
    const byId = workspaces.find((w) => w.id === ctx.workspaceId)
    // ponytail: whether readContext's workspaceId is workspace.list's id is unconfirmed, so a unique branch and name
    // match stands in; ceiling: two worktrees sharing both show none; upgrade: drop it once a live Orca shows the ids equal
    const byName = workspaces.filter((w) => w.kind === 'worktree' && w.branch === ctx.branch && w.name === ctx.displayName)
    const row = byId ?? (byName.length === 1 ? byName[0] : null)
    if (!row) throw new BridgeError('setup', `cannot find the folder of the focused workspace ${ctx.displayName}`)
    return { path: row.path, local: isLocal(row) }
  }

  /** <file> <args> with <vars> over the plugin worker's environment; its stdout, or a BridgeError naming its exit's class. */
  function run(file, args, vars, timeout) {
    return new Promise((resolve, reject) => {
      execFile(file, args, { env: { ...env, ...vars }, timeout }, (err, stdout, stderr) => {
        if (!err) return resolve(String(stdout))
        const why = String(stderr).trim().split('\n').pop() || err.message
        if (err.killed) return reject(new BridgeError('offline', `no answer in ${timeout / 1000} s: ${why}`))
        reject(new BridgeError(err.code === EXIT_NOT_FOUND ? 'not_found' : 'api', why))
      })
    })
  }

  /** The draftvm CLI against the API in Settings, the account token in its environment alone; its JSON line. */
  async function cli(c, args, timeout = READ_BOUND_MS) {
    return JSON.parse(await run(c.bin, ['--api', c.api, ...args], { DRAFTVM_TOKEN: c.token }, timeout))
  }

  /** The hook's status line for <wt>: its refusal (a binding of another API) is a BridgeError the panel shows. */
  async function status(wt, c) {
    const out = await run('/bin/bash', [HOOK, 'status', wt], { DRAFTVM_API: c.api, DRAFTVM_BIN: c.bin }, READ_BOUND_MS)
    return JSON.parse(out)
  }

  /** The focused local worktree, its status and the credentials an action needs, or a BridgeError the panel shows. */
  async function ready() {
    const wt = await focused()
    if (!wt) throw new BridgeError('setup', 'focus a worktree first')
    if (!wt.local) throw new BridgeError('setup', 'this worktree is on another host: its orca.yaml hook binds it there')
    const c = await creds()
    if (!c.api || !c.token) throw new BridgeError('setup', 'set the DraftVM API URL in Settings and save a token in the panel')
    return { wt: wt.path, c, st: await status(wt.path, c) }
  }

  /** Starts the worktree hook detached, its output in the binding's hook.log, the token on its stdin alone. */
  function runHook(action, r, extra = {}) {
    const vars = { DRAFTVM_API: r.c.api, DRAFTVM_BIN: r.c.bin, ...extra }
    const child = spawn('/bin/bash', [HOOK, action, '--log', '--token-stdin'], { cwd: r.wt, env: { ...env, ...vars }, detached: true, stdio: ['pipe', 'ignore', 'ignore'] })
    child.on('error', (e) => log(`draftvm: the worktree hook did not start: ${e.message}`))
    child.stdin.on('error', () => {}) // a hook that exits before reading
    child.stdin.end(`${r.c.token}\n`)
    child.unref()
    return { ok: true }
  }

  const failed = (e) => ({ ok: false, error: { code: e.code ?? 'error', message: e.message } })
  /** @param {(input: any) => Promise<any>} fn a panel request whose failure is an answer, never a throw */
  const act = (fn) => async (input = {}) => {
    try {
      return await fn(input)
    } catch (e) {
      return failed(e)
    }
  }

  return {
    /** The panel's poll: the hook's status, then the session and, while a tunnel is up, its tunnels (two GETs at most). */
    async state() {
      const wt = await focused().catch((e) => ({ error: e }))
      if (!wt) return { worktree: null }
      if (wt.error) return { worktree: null, error: failed(wt.error).error }
      if (!wt.local) return { worktree: wt.path, remote: true }
      const c = await creds()
      const out = { worktree: wt.path }
      try {
        const st = await status(wt.path, c)
        Object.assign(out, {
          binding: st.binding,
          hook: { running: st.hookRunning, log: tail(join(st.dir, 'hook.log')) },
          tunnel: { up: st.tunnelUp, waiting: st.tunnelWaiting },
          metroPort: st.metroPort,
          recording: readJSON(join(st.dir, 'recording.json')),
          proof: newest(st.dir),
        })
        if (!c.api || !c.token) return { ...out, needsApi: !c.api, needsToken: !c.token }
        if (st.binding) {
          out.session = await cli(c, ['device', 'get', st.binding.sessionId]).catch((e) => {
            if (e.code === 'not_found') return { status: 'gone' }
            throw e
          })
          if (st.tunnelUp) out.tunnels = (await cli(c, ['device', 'tunnels', st.binding.sessionId])).items ?? []
        }
      } catch (e) {
        out.error = failed(e).error
      }
      return out
    },

    /** What the account's API offers, read once each time the panel opens. */
    capabilities: act(async () => {
      const c = await creds()
      if (!c.api || !c.token) return { ok: true, screenRecording: false }
      return { ok: true, screenRecording: (await cli(c, ['capabilities']))?.features?.screenRecording === true }
    }),

    /** Attach Cloud iOS or Android; metroPort, when the developer typed one, is this worktree's Metro, else the hook's
     *  own for it (status's metroPort, the field's placeholder). */
    attach: act(async ({ platform, metroPort }) => {
      if (platform !== 'ios' && platform !== 'android') throw new BridgeError('invalid', 'attach takes platform ios or android')
      if (metroPort !== undefined && !Number.isInteger(metroPort)) throw new BridgeError('invalid', 'the Metro port is a number')
      const r = await ready()
      const pin = pickPin(await cli(r.c, ['capabilities']), platform, r.c.settings[`${platform}Pin`])
      if (!pin) throw new BridgeError('setup', `no ${platform} device is offered to this account (draftvm capabilities)`)
      return runHook('setup', r, {
        DRAFTVM_PLATFORM: platform,
        DRAFTVM_DEVICE_TYPE: pin.type,
        DRAFTVM_DEVICE_RUNTIME: pin.runtime,
        DRAFTVM_BACKEND_PORTS: String(r.c.settings.backendPorts ?? ''),
        ...(metroPort === undefined ? {} : { RCT_METRO_PORT: String(metroPort) }),
      })
    }),
    detach: act(async () => runHook('archive', await ready())),
    tunnel: act(async () => runHook('tunnel', await ready())),

    /** A recording of the session's screen saved as an MP4 in the binding's recordings/. */
    record: act(async ({ action }) => {
      const r = await ready()
      const b = r.st.binding
      if (!b) throw new BridgeError('setup', 'attach a cloud device first')
      const at = join(r.st.dir, 'recording.json')
      if (action === 'start') {
        writeFileSync(at, JSON.stringify(await cli(r.c, ['device', 'record', 'start', b.sessionId], ACTION_BOUND_MS)))
        return { ok: true }
      }
      const rec = readJSON(at)
      if (action !== 'stop' || !rec?.id) throw new BridgeError('invalid', 'record takes start, then stop')
      mkdirSync(join(r.st.dir, 'recordings'), { recursive: true })
      const file = join(r.st.dir, 'recordings', `${rec.id}.mp4`)
      await cli(r.c, ['device', 'record', 'stop', b.sessionId, rec.id, '-o', file, '--wait', '100s'], ACTION_BOUND_MS)
      rmSync(at, { force: true })
      return { ok: true, path: file }
    }),

    /**
     * agent.launch.before: the agent's command with the bound worktree's MCP server, or null to leave it as it is: no
     * binding, an agent setup already registered it for, or a session over or unread. The server is this plugin's hook
     * in its `mcp` mode, which checks the binding is of the API in Settings before it serves the session.
     */
    async launch(event) {
      if (!event?.workspaceId) return null
      const { workspaces = [] } = await host.call('workspace.list', {})
      const row = workspaces.find((w) => w.id === event.workspaceId)
      if (!row || !isLocal(row)) return null
      const c = await creds()
      if (!c.api || !c.token) return null
      const st = await status(row.path, c)
      if (!st.binding || st.registered === event.agent) return null
      const session = await cli(c, ['device', 'get', st.binding.sessionId], LAUNCH_READ_MS).catch((e) => {
        log(`draftvm: session ${st.binding.sessionId} not read, so its MCP server was not added: ${e.message}`)
        return null
      })
      if (!session || over(session.status)) return null
      return { command: '/bin/bash', args: [HOOK, 'mcp', row.path], env: { DRAFTVM_BIN: c.bin, DRAFTVM_API: c.api } }
    },
  }
}
