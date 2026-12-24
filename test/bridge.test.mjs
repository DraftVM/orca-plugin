// The plugin worker (main.mjs, bridge.mjs, launch.mjs) against a fake Orca host and the fake CLI: attach and detach
// through the real worktree hook, the panel's reads through the hook's status and the CLI alone, the recording, and the
// MCP server added at an agent's launch.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createBridge, HOOK, pickPin } from '../bridge.mjs'
import { withMcp } from '../launch.mjs'
import activate from '../main.mjs'
import { view } from '../panel/model.mjs'
import { FAKE, listener, RN, scratch, until } from './worktree.mjs'

const API = 'https://api.example'

/** Orca's host calls the worker makes, for one focused worktree. */
function fakeHost({ wt, api = API, token = 'dvm_account', settings = {}, hostId = 'local' }) {
  return {
    async call(method, params) {
      switch (method) {
        case 'settings.get': return { settings: { apiUrl: api, cliPath: FAKE, ...settings } }
        case 'secrets.get': return { value: params.key === 'token' ? token : null }
        case 'workspace.readContext': return { workspaceId: 'w1', branch: 'feat/cart', displayName: 'shop', terminals: [] }
        case 'workspace.list': return { workspaces: [{ id: 'w1', kind: 'worktree', name: 'shop', path: wt, branch: 'feat/cart', hostId }], truncated: false }
      }
      throw Object.assign(new Error(method), { code: 'unknown_method' })
    },
  }
}

/** A worktree attached through the panel's Attach Cloud iOS, its hook finished. */
async function attached(t, files = { 'App.xcodeproj/project.pbxproj': '' }, input = {}, settings = {}) {
  const s = scratch(t)
  const wt = s.worktree('shop', files)
  // the account token is Orca's secret alone: no token file, so the hook has it from its stdin or not at all
  rmSync(join(s.dir, '.config', 'draftvm', 'token'))
  const bridge = createBridge({ host: fakeHost({ wt, settings }), env: s.env() })
  assert.deepEqual(await bridge.attach({ platform: 'ios', ...input }), { ok: true })
  assert.ok(await until(() => existsSync(join(s.bdir(wt), 'worktree-session.json')) && !JSON.parse(s.hook('status', wt).stdout).hookRunning))
  return { s, wt, bridge }
}

test('state with no worktree, a remote one, and missing settings', async (t) => {
  const s = scratch(t)
  const wt = s.worktree('shop')
  const none = createBridge({ host: { call: async () => null }, env: s.env() })
  assert.deepEqual(await none.state(), { worktree: null })
  const remote = createBridge({ host: fakeHost({ wt, hostId: 'ssh-box' }), env: s.env() })
  assert.deepEqual(await remote.state(), { worktree: wt, remote: true })
  const bare = await createBridge({ host: fakeHost({ wt, api: '', token: '' }), env: s.env() }).state()
  assert.equal(bare.binding, null)
  assert.ok(bare.needsApi && bare.needsToken)
  assert.deepEqual(s.calls(), [], 'no CLI call without settings')
})

test('attach binds the worktree through the hook with the token on its stdin; state reads the session and tunnels through the CLI', async (t) => {
  const metro = await listener(t)
  const { s, wt, bridge } = await attached(t, { 'package.json': RN }, { metroPort: metro })
  const sid = s.state(wt).sessionId
  assert.equal(readFileSync(join(s.store, 'sessions', `${sid}.owner`), 'utf8'), 'dvm_account')
  assert.match(s.calls().find((c) => c.startsWith('device create')), /--platform ios --type iPhone 17 Pro --runtime iOS 26\.5 --no-wait/)
  const st = await bridge.state()
  assert.equal(st.session.status, 'running')
  assert.deepEqual(st.tunnel, { up: true, waiting: false })
  // the session lists an iOS Metro's tunnel under its key, 8081; the panel shows it at Metro's port
  assert.deepEqual(st.tunnels, [{ sessionId: sid, port: 8081, hostPort: 52001, state: 'up' }])
  assert.ok(st.hook.log.some((l) => l.includes('draftvm-hook: done')), 'the hook log tail')
  const v = view({ ...st, capabilities: { screenRecording: true } })
  assert.equal(v.status, 'running')
  assert.deepEqual(v.buttons.map((b) => b.label), ['Take Control', 'Record MP4', 'Detach'])
  assert.equal(v.tunnel, `tunnel up: ${metro}→52001 up`)
  assert.deepEqual(await bridge.capabilities(), { ok: true, screenRecording: true })
  const reads = s.calls().slice(-3)
  assert.deepEqual(reads, [`device get ${sid}`, `device tunnels ${sid}`, 'capabilities'])
})

test('detach archives the worktree: the session ends and the binding goes', async (t) => {
  const { s, wt, bridge } = await attached(t)
  const before = s.lockLine(wt)
  assert.deepEqual(await bridge.detach(), { ok: true })
  // the binding goes before archive unregisters: the run is over once archive's own line is in the lock and its holder
  // ended
  assert.ok(await until(() => s.live().length === 0 && !existsSync(join(s.bdir(wt), 'worktree-session.json')) && s.lockLine(wt) !== before && !JSON.parse(s.hook('status', wt).stdout).hookRunning))
})

test("attach with no Metro port typed takes the worktree's own, which state names; detach while it boots waits for it", async (t) => {
  const s = scratch(t)
  const wt = s.worktree('shop', { 'package.json': RN })
  const bridge = createBridge({ host: fakeHost({ wt }), env: s.env({ FAKE_PROVISIONING_READS: '30' }) })
  const own = (await bridge.state()).metroPort
  assert.ok(own >= 8100 && own <= 8999, String(own))
  assert.equal(view({ ...(await bridge.state()), capabilities: {} }).metroPort, own, "the field's placeholder")
  assert.deepEqual(await bridge.attach({ platform: 'ios' }), { ok: true })
  assert.ok(await until(() => existsSync(join(s.bdir(wt), 'worktree-session.json'))))
  assert.equal(s.state(wt).metro, own)
  assert.ok(!s.calls().some((c) => c.startsWith('connect ')), 'still booting')
  const before = s.lockLine(wt) // the booting setup's
  assert.deepEqual(await bridge.detach(), { ok: true })
  // the boot's 30 reads, then archive's end: 25 s at a load of 14, past until's 20 s
  assert.ok(await until(() => s.live().length === 0 && s.sessions().length === 1 && !existsSync(join(s.bdir(wt), 'worktree-session.json')) && s.lockLine(wt) !== before && !JSON.parse(s.hook('status', wt).stdout).hookRunning, 120_000))
  assert.ok(s.calls().some((c) => c.startsWith('device end ')))
})

test("a binding of another API is the hook's refusal in the panel, and no token is sent for it", async (t) => {
  const s = scratch(t)
  const wt = s.worktree('shop', { 'App.xcodeproj/project.pbxproj': '' })
  assert.equal(s.hook('setup', wt, { DRAFTVM_API: 'https://other.example' }).status, 0)
  const calls = s.calls().length
  const bridge = createBridge({ host: fakeHost({ wt }), env: s.env() })
  const st = await bridge.state()
  assert.match(st.error.message, /another API \(https:\/\/other\.example\).*archive this worktree under the API it was made with/)
  for (const action of ['detach', 'tunnel']) assert.match((await bridge[action]()).error.message, /archive this worktree under the API it was made with/)
  assert.equal(await bridge.launch({ workspaceId: 'w1', agent: 'claude', command: 'claude' }).catch((e) => e.code), 'api')
  assert.equal(s.calls().length, calls)
})

test('state reads a session the API no longer knows as gone (exit 8), and an API that does not answer as an error', async (t) => {
  const { s, wt, bridge } = await attached(t)
  rmSync(join(s.store, 'sessions', s.state(wt).sessionId))
  const gone = await bridge.state()
  assert.equal(gone.session.status, 'gone')
  assert.equal(view(gone).status, 'ended')
  const off = await createBridge({ host: fakeHost({ wt }), env: s.env({ FAKE_DRAFTVM_OFFLINE: '1' }) }).state()
  assert.match(off.error.message, /connection refused/)
  assert.equal(off.error.code, 'api')
})

test("record starts a recording and stop saves its MP4 in the binding's recordings/", async (t) => {
  const { s, wt, bridge } = await attached(t)
  assert.deepEqual(await bridge.record({ action: 'start' }), { ok: true })
  assert.ok((await bridge.state()).recording)
  const stop = await bridge.record({ action: 'stop' })
  assert.equal(stop.path, join(s.bdir(wt), 'recordings', `r-${s.state(wt).sessionId}.mp4`))
  assert.equal(readFileSync(stop.path, 'utf8'), 'mp4')
  assert.equal((await bridge.state()).proof, stop.path)
  assert.equal((await bridge.record({ action: 'stop' })).error.code, 'invalid')
})

test("launch hands the hook's mcp mode with the Settings API to an agent, but not for one setup registered or a session over", async (t) => {
  const s = scratch(t)
  const wt = s.worktree('shop', { 'App.xcodeproj/project.pbxproj': '' })
  // the developer's own, local to this repository: setup registers none (one for every project it goes ahead of)
  const sum = spawnSync('cksum', { input: wt, encoding: 'utf8' }).stdout.split(' ')[0]
  writeFileSync(join(s.dir, `claude.local.${sum}`), '  Command: npx\n  Args: -y @draftvm/mcp\n')
  assert.equal(s.hook('setup', wt).status, 0)
  const bridge = createBridge({ host: fakeHost({ wt }), env: s.env() })
  const launch = (agent, id = 'w1') => bridge.launch({ workspaceId: id, agent, command: agent })
  const server = { command: '/bin/bash', args: [HOOK, 'mcp', wt], env: { DRAFTVM_BIN: FAKE, DRAFTVM_API: API } }
  assert.deepEqual(await launch('claude'), server)
  assert.equal(await launch('claude', 'w2'), null)
  writeFileSync(join(s.bdir(wt), 'registered'), 'claude\n')
  assert.equal(await launch('claude'), null, 'setup registered it for Claude Code')
  assert.deepEqual(await launch('codex'), server)
  writeFileSync(join(s.store, 'sessions', s.state(wt).sessionId), 'ended\n')
  assert.equal(await launch('codex'), null, 'a session over gets no server')
  const remote = createBridge({ host: fakeHost({ wt, hostId: 'ssh-box' }), env: s.env() })
  assert.equal(await remote.launch({ workspaceId: 'w1', agent: 'claude', command: 'claude' }), null)
})

test('withMcp quotes a path with a quote and a space for the shell, for Claude Code and Codex', () => {
  const server = { command: '/bin/bash', args: ["/Users/me/it's here/hook.sh", 'mcp', '/w/a b'], env: { DRAFTVM_API: API } }
  const words = (cmd) => spawnSync('/bin/bash', ['-c', `set -- ${cmd}; printf '%s\\n' "$@"`], { encoding: 'utf8' }).stdout.split('\n').slice(0, -1)
  const claude = words(withMcp('claude', 'claude', server))
  assert.deepEqual(claude.slice(0, 2), ['claude', '--mcp-config'])
  assert.deepEqual(JSON.parse(claude[2]).mcpServers.draftvm, server)
  const codex = words(withMcp('codex', 'codex', server))
  assert.deepEqual(codex.filter((w) => w !== '-c'), ['codex', `mcp_servers.draftvm.command="/bin/bash"`, `mcp_servers.draftvm.args=${JSON.stringify(server.args)}`, `mcp_servers.draftvm.env={ DRAFTVM_API = "${API}" }`])
  assert.equal(withMcp('aider', 'aider', server), null)
})

test('pickPin takes the setting, else the first offered device with a free slot', () => {
  const caps = { devices: [{ pin: { platform: 'ios', type: 'A', runtime: 'r1' }, freeSlots: 0 }, { pin: { platform: 'ios', type: 'B', runtime: 'r2' }, freeSlots: 1 }] }
  assert.deepEqual(pickPin(caps, 'ios', ''), { type: 'B', runtime: 'r2' })
  assert.deepEqual(pickPin(caps, 'ios', 'iPhone 17 Pro@iOS 26.5'), { type: 'iPhone 17 Pro', runtime: 'iOS 26.5' })
  assert.equal(pickPin(caps, 'android', ''), null)
})

test("main registers the panel's requests, and a launch whose server fails passes the agent through unchanged", async () => {
  const handled = []
  let hook
  const logs = []
  activate({
    host: { call: async () => { throw new Error('down') } },
    log: (m) => logs.push(m),
    panels: { handle: (name) => handled.push(name) },
    hooks: { on: (_, fn) => (hook = fn) },
  })
  assert.deepEqual(handled, ['draftvm.state', 'draftvm.capabilities', 'draftvm.attach', 'draftvm.detach', 'draftvm.tunnel', 'draftvm.record'])
  const event = { workspaceId: 'w1', agent: 'claude', command: 'claude' }
  assert.equal(await hook(event, (e) => e), event)
  assert.match(logs[0], /the MCP server was not added: down/)
})
