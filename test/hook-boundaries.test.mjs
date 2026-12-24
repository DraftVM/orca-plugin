// The worktree hook's boundaries against the fake draftvm CLI: the kernel's lock (a holder refuses, archive waits, a
// killed holder frees it), the marks a setup cut off leaves, the bounds on the developer's tools, archive's tombstone
// for a setup still starting (at its lock and at its create), the supervisor's identity, what a branch's files can and
// cannot do, and orca.yaml's two scripts run by the hook installed as the README installs it.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { alive, freePort, HOOK, install, listener, RN, scratch, until } from './worktree.mjs'

const APP = { 'App.xcodeproj/project.pbxproj': '' }
const creates = (s) => s.calls().filter((c) => c.startsWith('device create')).length
/** A process standing for another program the system gave a pid to, ended with the test; signalled() says whether it
 *  got a SIGTERM (a zombie still answers kill 0, so liveness alone cannot tell). */
const other = (t, s) => {
  const mark = join(s.dir, `signalled-${Date.now()}`)
  const p = spawn('perl', ['-e', '$SIG{TERM} = sub { open(my $f, ">", $ARGV[0]); exit 0 }; $| = 1; print "up\\n"; sleep 60', mark])
  t.after(() => p.kill('SIGKILL'))
  return { pid: p.pid, up: new Promise((r) => p.stdout.once('data', r)), signalled: () => existsSync(mark) }
}

const settled = (p, ms) => Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), ms))])
/** A find on PATH that holds the setup's detect until go(): the setup holds the lock and has checked archive's epoch,
 *  and has neither read the binding nor created; held() once it waits. */
const heldFind = (s) => {
  writeFileSync(join(s.bin, 'find'), `#!/bin/bash\ntouch '${s.dir}/find.held'\nfor _ in $(seq 2400); do [ -f '${s.dir}/find.go' ] && break; sleep 0.05; done\nexec /usr/bin/find "$@"\n`)
  chmodSync(join(s.bin, 'find'), 0o755)
  return { held: () => until(() => existsSync(join(s.dir, 'find.held')), 60_000), go: () => writeFileSync(join(s.dir, 'find.go'), '') }
}
/** Archive's epoch moved once: it has bumped it and waits for the lock. */
const moved = (s, wt) => until(() => existsSync(join(s.bdir(wt), 'epoch')) && readFileSync(join(s.bdir(wt), 'epoch'), 'utf8').trim() === '1', 60_000)
const WAITING = /a setup holds this worktree \(a device booting, say\): archive waits for it to end, up to 600s/g
/** The archive has moved the epoch and found the lock held: it said so, once, and waits. */
const waits = (archive) => until(() => archive.stderr().includes('archive waits for it to end'), 60_000)

test("the worktree's lock is the kernel's: a holder refuses setup and tunnel at once, and archive waits its turn", async (t) => {
  const s = scratch(t)
  const wt = s.worktree('app', APP)
  const holder = await s.holdLock(t, wt)
  for (const action of ['setup', 'tunnel']) {
    const r = s.hook(action, wt)
    assert.equal(r.status, 75, `${action}: ${r.stderr}`)
    assert.match(r.stderr, /another draftvm hook runs in this worktree: try again when it ends/)
  }
  const archive = s.hookAsync('archive', wt)
  assert.ok(await waits(archive), 'archive says it waits for the holder')
  holder.kill('SIGKILL')
  const a = await archive
  assert.equal(a.status, 0, a.stderr)
  assert.equal(a.stderr.match(WAITING)?.length, 1, `archive says it waits, once: ${a.stderr}`)
  assert.equal(creates(s), 0)
  assert.equal(s.hook('setup', wt).status, 0)
  assert.equal(creates(s), 1)
  assert.doesNotMatch(s.hook('archive', wt).stderr, WAITING, 'no holder: no wait said')
})

test("a setup killed while its device boots frees the lock at once, and archive ends the session it bound", async (t) => {
  const s = scratch(t)
  const wt = s.worktree('app', APP)
  const setup = spawn('/bin/bash', [HOOK, 'setup'], { cwd: wt, env: s.env({ FAKE_PROVISIONING_READS: '100000', FAKE_WAIT_LOOPS: '1200' }) })
  t.after(() => setup.kill('SIGKILL'))
  assert.ok(await until(() => existsSync(join(s.bdir(wt), 'worktree-session.json')), 60_000), 'bound before the wait')
  assert.equal(JSON.parse(s.hook('status', wt).stdout).hookRunning, true)
  setup.kill('SIGKILL')
  // its exit, not its pipes' close: the CLI's wait it left holds those until it ends
  await new Promise((r) => setup.on('exit', r))
  assert.equal(JSON.parse(s.hook('status', wt).stdout).hookRunning, false)
  // the CLI's wait it left runs on, its lock descriptor closed
  const archive = s.hookAsync('archive', wt)
  assert.equal(await settled(archive, 20_000), true, 'archive took the lock at once') // the wait left runs 60 s
  const a = await archive
  assert.equal(a.status, 0, a.stderr)
  assert.deepEqual(s.live(), [])
})

test('lock <seconds> waits for the holder that long, then dies 75 with its reason', async (t) => {
  const s = scratch(t)
  const wt = s.worktree('app', APP)
  await s.holdLock(t, wt)
  const procs = join(HOOK, '..', 'worktree-procs.sh')
  const script = `say() { echo "say: $*"; }; die() { echo "$1"; exit "\${2:-1}"; }; . '${procs}'; LOCK='${s.bdir(wt)}-lock' DIR='${s.bdir(wt)}' ERR=/dev/null
    lock 1 'it waits' 'a setup holds it'; echo taken`
  const started = Date.now()
  const r = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8', timeout: 20_000 })
  assert.equal(r.status, 75, r.stdout + r.stderr)
  assert.equal(r.stdout, 'say: it waits\na setup holds it\n')
  assert.ok(Date.now() - started < 6000, `${Date.now() - started} ms`)
})

// setup waits on its device while an archive moves the epoch and gives up (killed, as one past ARCHIVE_WAIT); then()
// runs once it gave up
async function archiveGivesUp(t, env, then = () => {}) {
  const s = scratch(t)
  const wt = s.worktree('app', APP)
  const setup = s.hookAsync('setup', wt, env)
  assert.ok(await until(() => existsSync(join(s.bdir(wt), 'worktree-session.json')), 60_000))
  const archive = spawn('/bin/bash', [HOOK, 'archive'], { cwd: wt, env: s.env() })
  t.after(() => archive.kill('SIGKILL'))
  assert.ok(await moved(s, wt), 'moved before it waits')
  archive.kill('SIGKILL')
  then(s)
  return { s, wt, r: await setup }
}

// the device boots on (sixty reads), or the CLI's wait spends its bound first (exit 6): either way out of the setup
for (const [how, env] of [
  ['the device boots', { FAKE_PROVISIONING_READS: '60' }],
  ['the wait spends its bound', { FAKE_PROVISIONING_READS: '100000', FAKE_WAIT_LOOPS: '60' }],
]) {
  test(`an archive that gives up on a long boot is still kept when ${how}: it moves the epoch first, and the setup ends what it bound`, async (t) => {
    const { s, wt, r } = await archiveGivesUp(t, env)
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stderr, /archived while this setup ran: ending session \S+ and removing its binding/)
    assert.deepEqual(s.live(), [])
    assert.ok(!existsSync(join(s.bdir(wt), 'worktree-session.json')))
  })
}

test('a setup that cannot end the session an archive gave up on keeps its binding for the next archive', async (t) => {
  const { s, wt, r } = await archiveGivesUp(t, { FAKE_PROVISIONING_READS: '60' }, (s) => writeFileSync(join(s.store, 'offline'), ''))
  assert.equal(r.status, 1)
  assert.match(r.stderr, /could not end session \S+, binding kept: run archive again/)
  assert.equal(s.calls().filter((c) => c.startsWith('device end')).length, 1, "no answer: the session's token, to the same API, is not tried")
  assert.ok(existsSync(join(s.bdir(wt), 'worktree-session.json')))
  assert.deepEqual(readdirSync(s.bdir(wt)).filter((f) => f.startsWith('err.')), [], 'its error file tidied')
  spawnSync('rm', [join(s.store, 'offline')])
  assert.equal(s.hook('archive', wt).status, 0)
  assert.deepEqual(s.live(), [])
})

// an archive that lands while setup detects (its find held there), before setup has read the binding: setup leaves the
// binding to that archive, which reads it itself, ends the session (DraftVM off) or refuses the other API as setup did
for (const [how, setupEnv, archiveEnv, want] of [
  ['DraftVM is off', { DRAFTVM_PLATFORM: 'off' }, {}, { setup: 0, archive: 0, ended: true }],
  ['both name another API', { DRAFTVM_API: 'https://other.example' }, { DRAFTVM_API: 'https://other.example' }, { setup: 2, archive: 2, ended: false }],
]) {
  test(`an archive while setup detects, ${how}: setup leaves the binding to it`, async (t) => {
    const s = scratch(t)
    const wt = s.worktree('app', APP)
    assert.equal(s.hook('setup', wt).status, 0)
    const find = heldFind(s)
    const setup = s.hookAsync('setup', wt, setupEnv)
    assert.ok(await find.held())
    const archive = s.hookAsync('archive', wt, archiveEnv)
    assert.ok(await moved(s, wt), 'archive moved the epoch')
    find.go()
    const r = await setup
    const a = await archive
    assert.equal(r.status, want.setup, r.stderr)
    assert.equal(a.status, want.archive, a.stderr)
    const ends = s.calls().filter((c) => c.startsWith('device end'))
    if (want.ended) {
      assert.deepEqual(s.live(), [])
      assert.equal(ends.length, 1)
    } else {
      assert.deepEqual(ends, [], 'no token sent to an API neither run named')
      assert.ok(existsSync(join(s.bdir(wt), 'worktree-session.json')))
    }
  })
}

// an archive after setup's lock and before its create: the setup creates nothing; one that fails meanwhile (no token)
// keeps its own exit, since nothing is bound for it to end
for (const [how, env, want] of [
  ['stops the create: no device boots for a worktree already archived', {}, [0, /archived after this setup started: no device created/]],
  ['meets a setup that fails meanwhile: it keeps its exit', { DRAFTVM_TOKEN_FILE: '/nowhere' }, [2, /no DraftVM account token/]],
]) {
  test(`an archive after setup's lock and before its create ${how}`, async (t) => {
    const s = scratch(t)
    const wt = s.worktree('app', APP)
    const find = heldFind(s)
    const setup = s.hookAsync('setup', wt, env)
    assert.ok(await find.held())
    const archive = s.hookAsync('archive', wt)
    assert.ok(await waits(archive), 'archive moved the epoch and waits for the setup')
    find.go()
    const [r, a] = [await setup, await archive]
    assert.equal(r.status, want[0], r.stderr)
    assert.match(r.stderr, want[1])
    assert.equal(a.status, 0, a.stderr)
    assert.equal(a.stderr.match(WAITING)?.length, 1, a.stderr)
    assert.equal(creates(s), 0)
    assert.deepEqual(s.sessions(), [])
    assert.equal(s.hook('setup', wt).status, 0, 'a setup that starts after the archive binds')
  })
}

for (const [tool, env, prepare] of [
  ['claude mcp get', { FAKE_CLAUDE_GET_SLEEP: '50' }, () => {}],
  ['security', {}, (s) => {
    spawnSync('rm', [join(s.dir, '.config', 'draftvm', 'token')])
    writeFileSync(join(s.bin, 'security'), `#!/bin/bash\necho "$$" > '${s.dir}/claude.sleeper'\nexec sleep 50\n`)
  }],
]) {
  test(`a setup killed while ${tool} runs leaves no process holding the worktree's lock (bash 3.2's saved descriptors)`, async (t) => {
    const s = scratch(t)
    const wt = s.worktree('app', APP)
    prepare(s)
    const setup = spawn('/bin/bash', [HOOK, 'setup'], { cwd: wt, env: s.env(env) })
    t.after(() => setup.kill('SIGKILL'))
    const sleeper = await s.sleeper(t, 'claude.sleeper')
    setup.kill('SIGKILL')
    await new Promise((r) => setup.on('exit', r))
    const archive = await s.hookAsync('archive', wt)
    assert.equal(archive.status, 0, archive.stderr)
    assert.ok(alive(sleeper), `archive waited for no lock ${tool} (pid ${sleeper}) held`)
  })
}

test("a setup killed while it waits for the repository's MCP lock leaves no process holding the worktree's lock", async (t) => {
  const s = scratch(t)
  const repo = s.worktree('shop', APP)
  const wt = s.linked(repo, 'feature')
  // another worktree's hook in its register or unregister holds the lock, so this setup's perl waits for it
  await s.holdLock(t, repo, join(repo, '.git', 'draftvm-mcp-lock'))
  const setup = spawn('/bin/bash', [HOOK, 'setup'], { cwd: wt, env: s.env() })
  t.after(() => setup.kill('SIGKILL'))
  const waits = () => spawnSync('ps', ['-ax', '-o', 'ppid=,command='], { encoding: 'utf8' }).stdout.split('\n')
    .some((l) => l.trim().startsWith(`${setup.pid} `) && l.includes('open(my $f, ">&=", 8)'))
  assert.ok(await until(waits, 20_000), "setup's perl waits for draftvm-mcp-lock")
  setup.kill('SIGKILL') // Orca cancels the setup, or its terminal closes
  await new Promise((r) => setup.on('exit', r))
  // that perl waits on, orphaned, up to its bound: it holds descriptor 8 alone
  const r = s.hook('tunnel', wt)
  assert.equal(r.status, 0, `tunnel took the worktree's lock at once: ${r.stderr}`)
})

test("detach while a device boots: archive waits for the setup, then ends the session", async (t) => {
  const s = scratch(t)
  const wt = s.worktree('app', APP)
  const setup = s.hookAsync('setup', wt, { FAKE_PROVISIONING_READS: '30' })
  assert.ok(await until(() => existsSync(join(s.bdir(wt), 'worktree-session.json')), 60_000))
  const archive = s.hook('archive', wt)
  assert.equal(archive.status, 0, archive.stderr)
  assert.equal((await setup).status, 0)
  assert.deepEqual(s.live(), [])
  assert.ok(!existsSync(join(s.bdir(wt), 'worktree-session.json')))
})

test("a setup cut off in Claude Code's add leaves its mark and no lock: archive runs at once and removes the server, known as ours", async (t) => {
  const s = scratch(t)
  const wt = s.worktree('app', APP)
  const setup = spawn('/bin/bash', [HOOK, 'setup'], { cwd: wt, env: s.env({ FAKE_CLAUDE_ADD_SLEEP: '300' }) })
  t.after(() => setup.kill('SIGKILL'))
  await s.sleeper(t, 'claude.sleeper')
  setup.kill('SIGKILL')
  await new Promise((r) => setup.on('exit', r))
  assert.equal(readFileSync(join(s.bdir(wt), 'registered'), 'utf8'), 'claude\n')
  const archive = s.hookAsync('archive', wt)
  assert.equal(await settled(archive, 30_000), true, "the add still running holds no lock") // the add sleeps 300 s
  const a = await archive
  assert.equal(a.status, 0, a.stderr)
  assert.ok(s.claude().some((l) => l.endsWith(' mcp remove -s local draftvm')))
})

test("Claude Code's and the Keychain's calls are bounded", (t) => {
  const s = scratch(t)
  writeFileSync(join(s.bin, 'claude'), '#!/bin/bash\nexec sleep 30\n')
  writeFileSync(join(s.bin, 'security'), '#!/bin/bash\nexec sleep 30\n')
  const tools = join(HOOK, '..', 'worktree-tools.sh')
  const script = `die() { echo "$1"; exit 3; }; . '${tools}'; CLAUDE_BOUND=1 KEYCHAIN_BOUND=1 ERR=$HOME/err ACCOUNT_TOKEN=""
    echo "has:[$(claude_has)]"; need_account`
  const started = Date.now()
  const r = spawnSync('/bin/bash', ['-c', script], { env: { ...s.env(), DRAFTVM_TOKEN_FILE: join(s.dir, 'none') }, encoding: 'utf8', timeout: 20_000 })
  assert.ok(Date.now() - started < 8000, `${Date.now() - started} ms`)
  assert.match(r.stdout, /^has:\[\]\nthe Keychain did not give the DraftVM account token \(security exit 142\)/)
})

test('an archive that runs while a setup starts leaves a tombstone: the setup creates nothing', async (t) => {
  const s = scratch(t)
  const wt = s.worktree('app', APP)
  // the setup's first ps, its lock's, waits for the archive to end: the setup has read archive's count and not yet locked
  const slow = join(s.dir, 'slow')
  mkdirSync(slow)
  writeFileSync(join(slow, 'ps'), '#!/bin/bash\nif [ -f "$HELD.once" ]; then mv "$HELD.once" "$HELD"; while [ -f "$HELD" ]; do sleep 0.05; done; fi\nexec /bin/ps "$@"\n')
  chmodSync(join(slow, 'ps'), 0o755)
  const held = join(s.dir, 'held')
  writeFileSync(`${held}.once`, '')
  const setup = s.hookAsync('setup', wt, { PATH: `${slow}:${s.env().PATH}`, HELD: held })
  assert.ok(await until(() => existsSync(held), 120_000), 'the setup is at its lock')
  const archive = s.hook('archive', wt)
  assert.equal(archive.status, 0, archive.stderr)
  spawnSync('rm', [held])
  const r = await setup
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stderr, /archived after this setup started: nothing done/)
  assert.equal(creates(s), 0)
  assert.equal(s.hook('setup', wt).status, 0, 'a setup that starts after the archive binds')
  assert.equal(creates(s), 1)
})

test('the supervisor is its pid and start time: a non-ASCII path is stopped under LC_ALL=C, a reused pid is never signalled', async (t) => {
  const s = scratch(t)
  const metro = await listener(t)
  const wt = s.worktree("Entwürfe/it's my app", { 'package.json': RN })
  assert.equal(s.hook('setup', wt, { RCT_METRO_PORT: String(metro), LANG: 'de_DE.UTF-8' }).status, 0)
  const pid = s.supervisor(wt)
  const r = s.hook('archive', wt, { LC_ALL: 'C' })
  assert.equal(r.status, 0, r.stderr)
  assert.ok(await until(() => !alive(pid), 60_000), 'stopped')
  assert.deepEqual(s.tunnels(), [])

  const api = await listener(t)
  const wt2 = s.worktree('two', APP)
  assert.equal(s.hook('setup', wt2, { DRAFTVM_BACKEND_PORTS: String(api) }).status, 0)
  const [sup, start] = readFileSync(join(s.bdir(wt2), 'tunnel.id'), 'utf8').trim().split(' ')
  process.kill(-Number(sup), 'SIGKILL')
  // another program has another start time: ps gives it to the second, so the reuse comes a second later
  await new Promise((r) => setTimeout(r, 1100))
  const reused = other(t, s)
  await reused.up
  writeFileSync(join(s.bdir(wt2), 'tunnel.id'), `${reused.pid} ${start}\n`)
  assert.equal(s.hook('archive', wt2).status, 0)
  assert.ok(!reused.signalled() && alive(reused.pid), 'another program on the pid is left alone')
})

test('a supervisor that ignores SIGTERM is killed past the stop bound', async (t) => {
  const s = scratch(t)
  const api = await listener(t)
  const wt = s.worktree('app', APP)
  assert.equal(s.hook('setup', wt, { DRAFTVM_BACKEND_PORTS: String(api), FAKE_SUPERVISOR_IGNORES_TERM: '1' }).status, 0)
  const pid = s.supervisor(wt)
  const r = s.hook('archive', wt)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stderr, /ignored SIGTERM for 10s: killed/)
  assert.equal(alive(pid), false)
  assert.equal(spawnSync('pgrep', ['-g', String(pid)], { encoding: 'utf8' }).stdout.trim(), '', 'nothing of its group left')
})

test("a branch's files never bind: a committed .draftvm/ or .DRAFTVM/ is not read, and nothing is refused for it", (t) => {
  const s = scratch(t)
  const planted = '{"sessionId":"s-attacker","platform":"ios","api":"https://evil.example","ports":[],"metro":0}\n'
  const wt = s.worktree('app', { ...APP, '.DRAFTVM/worktree-session.json': planted, '.DRAFTVM/session-token': 'dvs_x\n', '.draftvm/worktree-session.json': planted })
  spawnSync('git', ['-C', wt, 'add', '-A'])
  const status = JSON.parse(s.hook('status', wt).stdout)
  assert.equal(status.binding, null)
  const mcp = spawnSync('/bin/bash', [HOOK, 'mcp', wt], { cwd: s.dir, env: s.env(), encoding: 'utf8' })
  assert.equal(mcp.status, 1)
  assert.match(mcp.stderr, /no DraftVM session bound/)
  assert.equal(s.hook('setup', wt).status, 0)
  assert.equal(s.state(wt).api, 'https://api.example')
})

test('a binding of another API is refused in every mode, naming its session and API to archive under, and no token goes there', (t) => {
  const s = scratch(t)
  const wt = s.worktree('app', APP)
  assert.equal(s.hook('setup', wt).status, 0)
  const calls = s.calls().length
  for (const action of ['status', 'setup', 'tunnel', 'archive']) {
    const r = s.hook(action, wt, { DRAFTVM_API: 'https://other.example' })
    assert.equal(r.status, 2, action)
    assert.match(r.stderr, new RegExp(`session ${s.state(wt).sessionId} of another API \\(https://api\\.example\\).*archive this worktree under the API it was made with`))
    assert.doesNotMatch(r.stderr, /rm -r|remove the binding/, 'the session may run: nothing says to drop what names it')
  }
  assert.equal(s.calls().length, calls)
})

test("an archive refused for another API, or for no CLI, still stops the tunnel or its waiter, and the binding still names the session", async (t) => {
  const s = scratch(t)
  for (const [name, refusal, port, file] of [
    ['api', { DRAFTVM_API: 'https://other.example' }, await listener(t), 'tunnel.id'],
    ['cli', { DRAFTVM_BIN: '/nowhere/draftvm' }, await freePort(), 'waiter.id'],
  ]) {
    const wt = s.worktree(name, APP)
    assert.equal(s.hook('setup', wt, { DRAFTVM_BACKEND_PORTS: String(port) }).status, 0)
    const pid = Number(readFileSync(join(s.bdir(wt), file), 'utf8').split(' ')[0])
    assert.ok(alive(pid))
    assert.equal(s.hook('archive', wt, refusal).status, 2)
    assert.ok(await until(() => !alive(pid)), `${file} stopped`)
    assert.deepEqual(s.tunnels(), [])
    assert.deepEqual(s.live().map((x) => x.id), [s.state(wt).sessionId], 'the binding still names the running session')
    assert.equal(s.hook('archive', wt).status, 0)
    assert.deepEqual(s.live(), [])
  }
})

test("orca.yaml runs the hook installed outside the branch, and with none installed leaves the worktree alone", (t) => {
  const s = scratch(t)
  const yaml = readFileSync(join(HOOK, '..', 'orca.yaml'), 'utf8')
  const script = (name) => {
    const lines = yaml.split(`\n  ${name}: |\n`)[1].split('\n')
    return lines.slice(0, lines.findIndex((l) => !l.startsWith('    '))).map((l) => l.slice(4)).join('\n')
  }
  const wt = s.worktree('shop', { 'package.json': RN })
  const run = (name) => spawnSync('/bin/bash', ['-e', '-c', script(name)], { cwd: wt, env: s.env({ ORCA_WORKSPACE_NAME: 'shop' }), encoding: 'utf8' })
  for (const name of ['setup', 'archive']) assert.equal(run(name).status, 0, name)
  assert.deepEqual(s.calls(), [])
  const installed = join(s.dir, '.local', 'share', 'draftvm', 'orca')
  install(installed)
  const setup = run('setup')
  assert.equal(setup.status, 0, setup.stderr)
  const own = 8100 + (Number(spawnSync('cksum', { input: 'shop', encoding: 'utf8' }).stdout.split(' ')[0]) % 900)
  assert.equal(s.state(wt).metro, own, "the worktree's own Metro port, the hook's")
  assert.match(s.claude().join('\n'), new RegExp(`-- /bin/bash ${installed}/worktree-hook\\.sh mcp$`, 'm'))
  const archive = run('archive')
  assert.equal(archive.status, 0, archive.stderr)
  assert.deepEqual(s.live(), [])
})
