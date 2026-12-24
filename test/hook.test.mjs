// The worktree hook (hooks/worktree-hook.sh) against the fake draftvm CLI: binding, re-runs, the one tunnel supervisor
// and setup's waiter, teardown, and the failures a developer meets (no token, an API that does not answer, a session
// over). The agent's side, the account token and the MCP server, is hook-agent.test.mjs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'
import { test } from 'node:test'
import { alive, freePort, listener, RN, scratch, until } from './worktree.mjs'

const creates = (s) => s.calls().filter((c) => c.startsWith('device create')).length
const connects = (s) => s.calls().filter((c) => c.startsWith('connect ') && !c.includes('--detached-child'))
const real = (p) => spawnSync('pwd', ['-P'], { cwd: p, encoding: 'utf8' }).stdout.trim()
const pidIn = (file) => Number(readFileSync(file, 'utf8').split(' ')[0])
/** Whether something listens on 127.0.0.1:8081, standing for a backend there: this test's own listener, or what
 *  already holds the port (an ssh forward, say). */
const on8081 = (t) => listener(t, 8081).then(() => true, () => new Promise((resolve) => {
  const c = connect(8081, '127.0.0.1', () => resolve(true))
  c.on('error', () => resolve(false))
  t.after(() => c.destroy())
}))

test('setup binds an RN worktree: one session, one supervisor for Metro and every backend port, nothing in the worktree', async (t) => {
  const s = scratch(t)
  const metro = await listener(t)
  const api = await listener(t)
  const db = await listener(t)
  const wt = s.worktree('shop', { 'package.json': RN })
  const r = s.hook('setup', wt, { RCT_METRO_PORT: String(metro), DRAFTVM_BACKEND_PORTS: `${api},${db} ${api}`, DRAFTVM_TUNNEL_PORTS: '1' })
  assert.equal(r.status, 0, r.stderr)

  assert.deepEqual(s.live().map((x) => x.status), ['running'])
  const st = s.state(wt)
  // Metro off 8081 on iOS: connect keys its tunnel 8081, the one the Mac's launches point at, and the binding
  // keeps the jsLocation connect's line carries, deriving none
  assert.deepEqual(st, { sessionId: s.live()[0].id, platform: 'ios', api: 'https://api.example', ports: [metro, api, db], metro, jsLocation: '127.0.0.1:52001' })
  assert.equal(statSync(join(s.bdir(wt), 'session-token')).mode & 0o777, 0o600)
  assert.equal(statSync(s.bdir(wt)).mode & 0o777, 0o700)
  assert.equal(readFileSync(join(s.bdir(wt), 'session-token'), 'utf8').trim(), `dvs_${st.sessionId}`)

  const c = connects(s)
  assert.equal(c.length, 1, 'one supervisor')
  assert.match(c[0], new RegExp(`^connect --session ${st.sessionId} ${metro} ${api} ${db} --metro ${metro} --detach --pid-file `), "Metro gets the CLI's Metro checks")
  assert.match(r.stderr, new RegExp(`Metro on ${metro}: each app the device launches from now loads its bundle there`))
  assert.ok(!r.stderr.includes('RCT_jsLocation'), 'the Mac passes -RCT_jsLocation at each launch itself')
  assert.match(r.stdout, new RegExp(`\\{"localPort":${metro},"hostPort":52001,"tunnelId":"8081"`))
  assert.deepEqual(s.tunnels(), [8081, api, db].map((p) => `${st.sessionId}-${p}`).sort(), 'the session lists Metro under its key')
  assert.ok(alive(s.supervisor(wt)))
  assert.match(r.stdout, /"tunnels":\[/)
  assert.ok(!r.stdout.includes('dvs_') && !r.stderr.includes('dvs_'), 'the create line is printed without its token')
  assert.equal(spawnSync('git', ['status', '--porcelain', '--ignored'], { cwd: wt, encoding: 'utf8' }).stdout.trim(), '?? package.json')
})

test("Metro on 8081 keeps the jsLocation connect's line carries; connect runs from a monorepo's RN package folder", async (t) => {
  const s = scratch(t)
  let metro
  try {
    metro = await listener(t, 8081)
  } catch {
    t.skip('8081 is taken on this machine')
    return
  }
  const wt = s.worktree('mono', { 'package.json': '{"workspaces":["apps/*"]}', 'apps/mobile/package.json': RN })
  const r = s.hook('setup', wt, { RCT_METRO_PORT: String(metro) })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(s.state(wt).jsLocation, '127.0.0.1:52001')
  assert.match(r.stderr, /Metro on 8081: each app the device launches from now loads its bundle there/)
  assert.equal(readFileSync(join(s.store, 'connect.cwd'), 'utf8').trim(), real(join(wt, 'apps', 'mobile')))
})

test("a backend on 8081 with no HTTP answer, or beside a Metro elsewhere on iOS or Android, is refused; anything listening on 8081 stands for it", async (t) => {
  const s = scratch(t)
  if (!(await on8081(t))) {
    t.skip('nothing listens on 8081, and this test cannot')
    return
  }
  // a native app's backend on 8081 gets Metro's checks from connect unless its /status answers HTTP within 2 s
  writeFileSync(join(s.store, 'silent.8081'), '')
  const app = s.worktree('native', { 'App.xcodeproj/project.pbxproj': '' })
  const silent = s.hook('setup', app, { DRAFTVM_BACKEND_PORTS: '8081' })
  assert.equal(silent.status, 1)
  assert.match(silent.stderr, /draftvm connect 8081 failed: draftvm: 127\.0\.0\.1:8081 gave no HTTP answer to \/status within 2s/)

  // Metro elsewhere beside a backend on 8081: connect refuses it before it reads any platform, until the Mac link's
  // Protocol 3, and setup relays why
  const other = await listener(t)
  for (const platform of ['ios', 'android']) {
    const beside = s.worktree(`beside-${platform}`, { 'package.json': RN })
    const refused = s.hook('setup', beside, { RCT_METRO_PORT: String(other), DRAFTVM_BACKEND_PORTS: '8081', DRAFTVM_PLATFORM: platform })
    assert.equal(refused.status, 1, `${platform}: ${refused.stderr}`)
    assert.match(refused.stderr, new RegExp(`draftvm connect ${other} 8081 failed: draftvm: connect: --metro ${other} beside port 8081: .*Protocol 3`))
  }
})

test("an iOS Metro whose session's platform connect cannot read keeps its port, and setup says the launches miss it", async (t) => {
  const s = scratch(t)
  const metro = await listener(t)
  const wt = s.worktree('both', { 'package.json': RN })
  // a session token reads the platforms its account's hosts serve, and two are none (the CLI's connect)
  const r = s.hook('setup', wt, { RCT_METRO_PORT: String(metro), FAKE_ACCOUNT_PLATFORMS: 'ios android' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(s.state(wt).jsLocation, undefined)
  assert.deepEqual(s.tunnels(), [`${s.state(wt).sessionId}-${metro}`])
  assert.match(r.stderr, new RegExp(`--metro ${metro} keyed ${metro}, its session's platform unread`), "connect's own words")
  assert.match(r.stderr, new RegExp(`Metro on ${metro} has its tunnel, but the apps the device launches miss it.*Protocol 3`))
})

test("connect's Metro root check: a refusal fails setup with connect's line and opens no tunnel; a monorepo passes from its app's folder", async (t) => {
  const s = scratch(t)
  const metro = await listener(t)
  // the fake's verdicts stand for connect's refusals (the CLI's own tests hold its matcher)
  for (const verdict of ['another', 'two', 'unreadable', 'none']) {
    const wt = s.worktree(verdict, { 'package.json': RN })
    writeFileSync(join(s.store, `metro-root.${metro}`), verdict)
    const r = s.hook('setup', wt, { RCT_METRO_PORT: String(metro) })
    assert.equal(r.status, 1, verdict)
    assert.match(r.stderr, new RegExp(`draftvm connect ${metro} failed: draftvm: Metro on 127\\.0\\.0\\.1:${metro}: its project root refused \\(${verdict},`))
    assert.equal(s.tunnels().length, 0, verdict)
  }

  const mono = s.worktree('mo no', { 'package.json': '{"workspaces":["apps/*"]}', 'apps/mobile/package.json': RN })
  writeFileSync(join(s.store, `metro-root.${metro}`), 'here')
  const ok = s.hook('setup', mono, { RCT_METRO_PORT: String(metro) })
  assert.equal(ok.status, 0, ok.stderr)
  assert.equal(s.tunnels().length, 1)
  assert.equal(readFileSync(join(s.store, 'connect.cwd'), 'utf8').trim(), real(join(mono, 'apps', 'mobile')), "connect runs where Metro's CLI version is read")
  // a shared library lists react-native as a peer: connect runs from the app's package, the one with the app's config,
  // whichever the disk lists first and whichever sorts first
  const peer = JSON.stringify({ peerDependencies: { 'react-native': '*' } })
  for (const [name, files, app] of [
    ['turbo', { 'package.json': '{"workspaces":["apps/*","packages/*"]}', 'packages/ui/package.json': peer, 'apps/mobile/package.json': RN, 'apps/mobile/app.json': '{}' }, 'apps/mobile'],
    ['libs', { 'package.json': '{"workspaces":["mobile","libs/*"]}', 'libs/ui/package.json': peer, 'mobile/package.json': RN, 'mobile/metro.config.js': '' }, 'mobile'],
    // the root's app beside a second one in apps/ (which sorts first): the nearest the root wins
    ['root', { 'package.json': RN, 'metro.config.js': '', 'apps/admin/package.json': RN, 'apps/admin/app.json': '{}' }, '.'],
    // a root that pins react-native for its workspaces but holds no app's config: the app beside its own config wins
    ['pinned', { 'package.json': '{"workspaces":["apps/*"],"resolutions":{"react-native":"0.80.0"}}', 'apps/mobile/package.json': RN, 'apps/mobile/app.json': '{}' }, 'apps/mobile'],
  ]) {
    const wt = s.worktree(name, files)
    const r = s.hook('setup', wt, { RCT_METRO_PORT: String(metro) })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(readFileSync(join(s.store, 'connect.cwd'), 'utf8').trim(), real(join(wt, app)), name)
  }
})

test("an RN worktree's own Metro port, when RCT_METRO_PORT names none, steps past the ports the repository's other worktrees hold", async (t) => {
  const s = scratch(t)
  const repo = s.worktree('repo', { 'package.json': RN })
  const wt = s.linked(repo, 'feature')
  const own = 8100 + (Number(spawnSync('cksum', { input: 'feature', encoding: 'utf8' }).stdout.split(' ')[0]) % 900)
  assert.equal(JSON.parse(s.hook('status', wt).stdout).metroPort, own, 'status names it before any setup')
  assert.equal(s.hook('setup', repo, { RCT_METRO_PORT: String(own) }).status, 0)
  const r = s.hook('setup', wt)
  assert.equal(r.status, 0, r.stderr)
  const next = own === 8999 ? 8100 : own + 1
  assert.equal(s.state(wt).metro, next)
  assert.equal(JSON.parse(s.hook('status', wt).stdout).metroPort, next)
  assert.equal(s.hook('archive', repo).status, 0)
  assert.equal(s.hook('setup', wt).status, 0)
  assert.equal(s.state(wt).metro, next, 'a bound worktree keeps its port, the one it stepped to included')

  // past 8999 the step wraps to 8100: wrap623's own port is 8999 (cksum 2425601699)
  const wrap = s.linked(repo, 'wrap623')
  assert.equal(JSON.parse(s.hook('status', wrap).stdout).metroPort, 8999)
  assert.equal(s.hook('setup', repo, { RCT_METRO_PORT: '8999' }).status, 0)
  assert.equal(s.hook('setup', wrap).status, 0)
  assert.equal(s.state(wrap).metro, 8100)
})

test('setup run again reuses the session and its supervisor', async (t) => {
  const s = scratch(t)
  const metro = await listener(t)
  const wt = s.worktree('shop', { 'package.json': RN })
  const env = { RCT_METRO_PORT: String(metro) }
  assert.equal(s.hook('setup', wt, env).status, 0)
  const pid = s.supervisor(wt)
  const again = s.hook('setup', wt, env)
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stderr, /reusing session/)
  assert.equal(creates(s), 1)
  assert.equal(connects(s).length, 1)
  assert.equal(s.supervisor(wt), pid)
  assert.equal(s.live().length, 1)
})

test("setup's waiter opens the tunnel once Metro listens, one waiter a worktree, and archive stops a waiter still waiting", async (t) => {
  const s = scratch(t)
  const metro = await freePort()
  const wt = s.worktree('shop', { 'package.json': RN })
  const r = s.hook('setup', wt, { RCT_METRO_PORT: String(metro) })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stderr, new RegExp(`tunnel waits for 127\\.0\\.0\\.1 port ${metro} to listen`))
  const waiter = pidIn(join(s.bdir(wt), 'waiter.id'))
  assert.ok(alive(waiter))
  const status = JSON.parse(s.hook('status', wt).stdout)
  assert.deepEqual([status.tunnelWaiting, status.tunnelUp], [true, false])
  const again = s.hook('setup', wt, { RCT_METRO_PORT: String(metro) })
  assert.equal(again.status, 0, again.stderr)
  assert.match(again.stderr, new RegExp(`tunnel waits \\(pid ${waiter}\\)`), 'the waiter holds no lock, and a second setup leaves it')
  assert.equal(pidIn(join(s.bdir(wt), 'waiter.id')), waiter)
  await listener(t, metro)
  assert.ok(await until(() => s.tunnels().length === 1, 60_000), 'the waiter opened the tunnel')
  assert.ok(await until(() => !alive(waiter), 60_000), 'and ended')
  assert.equal(JSON.parse(s.hook('status', wt).stdout).tunnelUp, true)

  const other = s.worktree('other', { 'package.json': RN })
  assert.equal(s.hook('setup', other, { RCT_METRO_PORT: String(await freePort()) }).status, 0)
  const waits = pidIn(join(s.bdir(other), 'waiter.id'))
  assert.equal(s.hook('archive', other).status, 0)
  assert.ok(await until(() => !alive(waits), 3000), 'archive stopped the waiter')
  assert.ok(!existsSync(join(s.bdir(other), 'waiter.id')))
})

test("the waiter looks again when Metro went down between its look and the tunnel's, and waits out a run holding the lock", async (t) => {
  const s = scratch(t)
  const metro = await freePort()
  const wt = s.worktree('shop', { 'package.json': RN })
  assert.equal(s.hook('setup', wt, { RCT_METRO_PORT: String(metro) }).status, 0)
  const waiter = pidIn(join(s.bdir(wt), 'waiter.id'))
  // a Metro that stops listening at its first connection: the waiter's look sees it, the tunnel's does not
  const flap = createServer((c) => { c.destroy(); flap.close() })
  await new Promise((r) => flap.listen(metro, '127.0.0.1', r))
  assert.ok(await until(() => !flap.listening, 60_000))
  await new Promise((r) => setTimeout(r, 1500))
  assert.ok(alive(waiter), 'no tunnel opened: the waiter looks again')
  const holder = await s.holdLock(t, wt)
  await listener(t, metro)
  await new Promise((r) => setTimeout(r, 3000))
  assert.ok(alive(waiter) && s.tunnels().length === 0, 'a tunnel run refused at the lock (75) is retried')
  holder.kill('SIGKILL')
  assert.ok(await until(() => s.tunnels().length === 1, 60_000), 'the waiter opened the tunnel')
  assert.ok(await until(() => !alive(waiter), 60_000))
})

test('a waiter ends at its bound, or once the binding is gone', async (t) => {
  const s = scratch(t)
  const wt = s.worktree('shop', { 'package.json': RN })
  assert.equal(s.hook('setup', wt, { RCT_METRO_PORT: String(await freePort()) }).status, 0)
  const started = Date.now()
  const r = s.hook('waiter', wt, {}, '1')
  assert.equal(r.status, 0, r.stderr)
  assert.ok(Date.now() - started < 8000)
  assert.match(r.stderr, /the tunnel waited 1s for its ports to listen: start them, then run: .*worktree-hook\.sh tunnel/)
  const waiter = pidIn(join(s.bdir(wt), 'waiter.id'))
  spawnSync('rm', [join(s.bdir(wt), 'worktree-session.json')])
  assert.ok(await until(() => !alive(waiter), 6000), 'no binding, no wait')
  assert.doesNotMatch(readFileSync(join(s.bdir(wt), 'hook.log'), 'utf8'), /no DraftVM session bound/, 'and no tunnel run for none')
})

test('a linked worktree keeps its binding in its own Git dir, apart from the primary checkout', (t) => {
  const s = scratch(t)
  const repo = s.worktree('repo', { 'App.xcodeproj/project.pbxproj': '' })
  const wt = s.linked(repo, 'feature')
  assert.equal(s.hook('setup', wt).status, 0)
  assert.ok(existsSync(join(repo, '.git', 'worktrees', 'feature', 'draftvm', 'worktree-session.json')))
  assert.ok(!existsSync(join(repo, '.git', 'draftvm', 'worktree-session.json')), 'the primary checkout is not bound')
  assert.equal(s.hook('archive', wt).status, 0)
  assert.equal(s.live().length, 0)
})

test("a session over is replaced: the account's wait exits 1 on it; one the API forgot keeps the binding", (t) => {
  const s = scratch(t)
  const wt = s.worktree('app', { 'App.xcodeproj/project.pbxproj': '' })
  assert.equal(s.hook('setup', wt).status, 0)
  const first = s.state(wt).sessionId
  writeFileSync(join(s.store, 'sessions', first), 'failed\n')
  writeFileSync(join(s.bdir(wt), 'recording.json'), '{"id":"rec-1"}')
  const r = s.hook('setup', wt)
  assert.equal(r.status, 0, r.stderr)
  assert.notEqual(s.state(wt).sessionId, first)
  assert.ok(!existsSync(join(s.bdir(wt), 'recording.json')), "the replaced session's recording goes with it")

  // an exit 1 with no session line (the account's read refused, 403) is no session over: the binding stays, as the
  // session may run, and nothing is created
  const running = s.state(wt).sessionId
  const forbidden = s.hook('setup', wt, { FAKE_FORBIDDEN: '1' })
  assert.equal(forbidden.status, 1)
  assert.match(forbidden.stderr, new RegExp(`cannot read session ${running}: draftvm: 403: forbidden`))
  assert.equal(s.state(wt).sessionId, running)
  assert.equal(creates(s), 2)
  const fresh = s.worktree('fresh', { 'App.xcodeproj/project.pbxproj': '' })
  const waited = s.hook('setup', fresh, { FAKE_FORBIDDEN: '1' })
  assert.equal(waited.status, 1)
  assert.match(waited.stderr, /cannot read session \S+: draftvm: 403: forbidden/)
  assert.ok(existsSync(join(s.bdir(fresh), 'worktree-session.json')), 'bound, so archive ends it')
  assert.equal(s.hook('archive', fresh).status, 0)
  // a session the API has forgotten: the account's read and end are 404, its own token's end 401, and the binding is kept
  const second = s.state(wt).sessionId
  spawnSync('rm', [join(s.store, 'sessions', second)])
  const gone = s.hook('setup', wt)
  assert.equal(gone.status, 1)
  assert.match(gone.stderr, /refuses its own token .* the binding is kept; .*remove the binding/)
  assert.equal(s.state(wt).sessionId, second)

  // a binding of another platform than the one asked is the developer's to archive first
  const ios = s.worktree('ios', { 'App.xcodeproj/project.pbxproj': '' })
  assert.equal(s.hook('setup', ios).status, 0)
  const android = s.hook('setup', ios, { DRAFTVM_PLATFORM: 'android' })
  assert.equal(android.status, 1)
  assert.match(android.stderr, /bound to an ios session .*: archive it first/)
})

test("setup waits out provisioning with the account's token (the API refuses a session's own there), and fails with the CLI's cause", (t) => {
  const s = scratch(t)
  const wt = s.worktree('app', { 'App.xcodeproj/project.pbxproj': '' })
  const r = s.hook('setup', wt, { FAKE_PROVISIONING_READS: '3' })
  assert.equal(r.status, 0, r.stderr)
  assert.ok(s.calls().some((c) => c.endsWith('--wait')))
  assert.match(r.stdout, /"status":"running"/)
  assert.equal(s.hook('setup', wt).status, 0, "the reuse's read too")
  const slow = s.worktree('slow', { 'App.xcodeproj/project.pbxproj': '' })
  const bound = s.hook('setup', slow, { FAKE_PROVISIONING_READS: '1000', FAKE_WAIT_LOOPS: '2' })
  assert.equal(bound.status, 1)
  assert.match(bound.stderr, /cannot read session s-[^:]+: draftvm: session \S+ is still provisioning past the wait's bound/)
  assert.ok(existsSync(join(s.bdir(slow), 'worktree-session.json')), 'bound before the wait: archive ends it')
  const off = s.hook('setup', s.worktree('b', { 'App.xcodeproj/project.pbxproj': '' }), { FAKE_DRAFTVM_OFFLINE: '1' })
  assert.equal(off.status, 1)
  assert.match(off.stderr, /device create failed: draftvm: Get .*connection refused/)
})

test('archive stops the supervisor and ends the session; run again, or on a worktree never bound, it does nothing', async (t) => {
  const s = scratch(t)
  const metro = await listener(t)
  const wt = s.worktree('shop', { 'package.json': RN })
  assert.equal(s.hook('setup', wt, { RCT_METRO_PORT: String(metro) }).status, 0)
  const pid = s.supervisor(wt)
  writeFileSync(join(s.bdir(wt), 'recording.json'), '{"id":"rec-1"}')
  const r = s.hook('archive', wt)
  assert.equal(r.status, 0, r.stderr)
  assert.ok(!existsSync(join(s.bdir(wt), 'recording.json')), "the ended session's recording is no Stop button's")
  assert.ok(await until(() => !alive(pid), 60_000))
  assert.deepEqual(s.tunnels(), [])
  assert.equal(s.live().length, 0)
  assert.ok(!existsSync(join(s.bdir(wt), 'worktree-session.json')) && !existsSync(join(s.bdir(wt), 'session-token')))
  const calls = s.calls().length
  assert.equal(s.hook('archive', wt).status, 0)
  assert.equal(s.calls().length, calls, 'nothing bound: no call')
  const plain = s.worktree('plain', { 'README.md': 'x' })
  assert.equal(s.hook('setup', plain).status, 0)
  assert.ok(!existsSync(s.bdir(plain)), 'a worktree DraftVM leaves off keeps no folder')
  assert.equal(s.hook('archive', plain).status, 0)
  assert.equal(creates(s), 1)
})

test('setup run again with other ports stops the supervisor and opens one for the new ports', async (t) => {
  const s = scratch(t)
  const [a, b] = [await listener(t), await listener(t)]
  const wt = s.worktree('app', { 'App.xcodeproj/project.pbxproj': '' })
  assert.equal(s.hook('setup', wt, { DRAFTVM_BACKEND_PORTS: String(a) }).status, 0)
  const first = s.supervisor(wt)
  const r = s.hook('setup', wt, { DRAFTVM_BACKEND_PORTS: String(b) })
  assert.equal(r.status, 0, r.stderr)
  assert.ok(await until(() => !alive(first), 60_000))
  assert.deepEqual(s.state(wt).ports, [b])
  assert.match(connects(s)[1], new RegExp(`^connect --session \\S+ ${b} --detach`))
  assert.deepEqual(s.tunnels(), [`${s.state(wt).sessionId}-${b}`])
})

test("archive with no draftvm CLI, or no git, names what to install", (t) => {
  const s = scratch(t)
  const wt = s.worktree('app', { 'App.xcodeproj/project.pbxproj': '' })
  assert.equal(s.hook('setup', wt).status, 0)
  const nocli = s.hook('archive', wt, { DRAFTVM_BIN: join(s.dir, 'nowhere', 'draftvm') })
  assert.equal(nocli.status, 2)
  assert.match(nocli.stderr, /draftvm not found: install the draftvm CLI or set DRAFTVM_BIN/)
  const bare = join(s.dir, 'bare')
  mkdirSync(bare)
  for (const tool of ['dirname', 'basename', 'perl']) spawnSync('ln', ['-s', spawnSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim(), join(bare, tool)])
  const nogit = s.hook('archive', wt, { PATH: bare })
  assert.equal(nogit.status, 2)
  assert.match(nogit.stderr, /git not found: install it/)
})

test("archive of a session that refuses its own token says the account's token was not tried, and why, when it was not", (t) => {
  const s = scratch(t)
  const noApi = s.worktree('noapi', { 'App.xcodeproj/project.pbxproj': '' })
  assert.equal(s.hook('setup', noApi).status, 0)
  const sid = s.state(noApi).sessionId
  const r = s.hook('archive', noApi, { DRAFTVM_API: undefined, FAKE_REVOKED: sid })
  assert.equal(r.status, 1)
  assert.match(r.stderr, new RegExp(`session ${sid} refuses its own token, so it most likely ended .*not tried: DRAFTVM_API is not set in this shell\\. The binding is kept: set that and archive again`))
  assert.equal(s.state(noApi).sessionId, sid)

  const locked = s.worktree('locked', { 'App.xcodeproj/project.pbxproj': '' })
  assert.equal(s.hook('setup', locked).status, 0)
  const lsid = s.state(locked).sessionId
  spawnSync('rm', [join(s.dir, '.config', 'draftvm', 'token')])
  writeFileSync(join(s.bin, 'security'), '#!/bin/bash\necho "security: User interaction is not allowed." >&2; exit 51\n', { mode: 0o755 })
  const k = s.hook('archive', locked, { FAKE_REVOKED: lsid })
  assert.equal(k.status, 1)
  assert.match(k.stderr, /not tried: the Keychain did not give the DraftVM account token \(security exit 51\): security: User interaction is not allowed\./)
  assert.equal(s.state(locked).sessionId, lsid)
})
