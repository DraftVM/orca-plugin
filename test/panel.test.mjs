// The panel: its view model (panel/model.mjs), which buttons and lines each plugin worker state shows, and its page
// (panel/panel.mjs) on a fake of Orca's frame API, where a failed action is said in the panel and never rejects.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { over, view } from '../panel/model.mjs'
import { until } from './worktree.mjs'

const labels = (v) => v.buttons.map((b) => b.label)
const bound = (over = {}) => ({
  worktree: '/w/shop',
  binding: { sessionId: 's-1', platform: 'ios', api: 'https://api.example', ports: [8081, 3000] },
  session: { status: 'running', liveUrl: 'https://live.example/sessions/s-1' },
  tunnel: { up: true, waiting: false },
  tunnels: [{ sessionId: 's-1', port: 8081, hostPort: 52001, state: 'up' }, { sessionId: 's-1', port: 3000, hostPort: 52002, state: 'down' }],
  capabilities: {},
  hook: { running: false, log: [] },
  ...over,
})

test('no worktree and a remote one show no buttons; a running hook shows Detach alone, which waits its turn', () => {
  assert.deepEqual(labels(view({ worktree: null })), [])
  const remote = view({ worktree: '/w/x', remote: true })
  assert.deepEqual(labels(remote), [])
  assert.match(remote.lines.join(' '), /another host/)
  const working = view(bound({ hook: { running: true, log: ['draftvm-hook: reusing'] } }))
  assert.equal(working.status, 'working')
  assert.deepEqual(labels(working), ['Detach'])
  assert.deepEqual(labels(view({ worktree: '/w/x', hook: { running: true, log: [] } })), [])
})

test('an unbound worktree offers Attach Cloud iOS and Android', () => {
  const v = view({ worktree: '/w/shop', hook: { running: false, log: [] }, capabilities: {} })
  assert.equal(v.status, 'off')
  assert.deepEqual(v.buttons, [
    { request: 'draftvm.attach', label: 'Attach Cloud iOS', input: { platform: 'ios' } },
    { request: 'draftvm.attach', label: 'Attach Cloud Android', input: { platform: 'android' } },
  ])
  assert.equal(v.askMetroPort, true, 'the Metro port field the Attach buttons send')
  assert.equal(view(bound()).askMetroPort, false)
})

test('a running session offers Take Control at its live URL, the tunnel badge and Detach', () => {
  const v = view(bound())
  assert.equal(v.status, 'running')
  assert.deepEqual(labels(v), ['Take Control', 'Detach'])
  assert.equal(v.buttons[0].url, 'https://live.example/sessions/s-1')
  assert.equal(v.tunnel, 'tunnel up: 8081→52001 up, 3000→52002 down')
  assert.ok(!v.lines.some((l) => l.startsWith('Metro')), "no Metro bound and no jsLocation in connect's line, none shown")
  const metro = view(bound({ binding: { ...bound().binding, metro: 8081, jsLocation: '127.0.0.1:52001' } }))
  assert.ok(metro.lines.includes('Metro: start it on port 8081 in this worktree'))
  assert.ok(metro.lines.includes('Metro: each app the device launches loads its bundle from it'))
  assert.ok(!metro.lines.some((l) => l.includes('RCT_jsLocation')), 'the Mac passes -RCT_jsLocation at each launch itself')
  // an iOS Metro on 8100: the session lists its tunnel under the key 8081, shown at the port Metro is on
  const off = view(bound({ binding: { ...bound().binding, ports: [8100, 3000], metro: 8100, jsLocation: '127.0.0.1:52001' } }))
  assert.equal(off.tunnel, 'tunnel up: 8100→52001 up, 3000→52002 down')
  assert.ok(off.lines.includes('Metro: each app the device launches loads its bundle from it'))
  assert.equal(view(bound({ session: { status: 'provisioning' } })).status, 'starting')
  assert.equal(view(bound({ session: { status: 'idle' } })).status, 'idle')
  assert.equal(view(bound({ session: { status: 'constructor' } })).status, 'unknown')
  assert.equal(view(bound({ session: undefined })).status, 'unknown')
})

test("a tunnel waiting for its ports says so; one whose supervisor is gone is down, with Start tunnel", () => {
  assert.equal(view(bound({ tunnel: { up: false, waiting: true } })).tunnel, 'tunnel waits for 8081, 3000 to listen')
  assert.deepEqual(labels(view(bound({ tunnel: { up: false, waiting: true } }))), ['Take Control', 'Detach'])
  const v = view(bound({ tunnel: { up: false, waiting: false } }))
  assert.equal(v.tunnel, 'tunnel down: 8081, 3000')
  assert.deepEqual(labels(v), ['Take Control', 'Start tunnel', 'Detach'])
  assert.equal(view(bound({ binding: { ...bound().binding, ports: [] } })).tunnel, null)
})

test('the recording button shows only with screenRecording, and stops a running recording', () => {
  assert.ok(!labels(view(bound())).some((l) => l.includes('MP4')))
  const start = view(bound({ capabilities: { screenRecording: true } })).buttons.find((b) => b.label === 'Record MP4')
  assert.deepEqual(start, { request: 'draftvm.record', label: 'Record MP4', input: { action: 'start' } })
  const recording = view(bound({ capabilities: { screenRecording: true }, recording: { id: 'r-1' }, proof: '/g/draftvm/recordings/r-0.mp4' }))
  assert.ok(labels(recording).includes('Stop and save MP4'))
  assert.ok(recording.lines.includes('Recording: /g/draftvm/recordings/r-0.mp4'))
})

test('an ended, failed or gone session offers to attach again and to detach, and nothing that needs it', () => {
  for (const status of ['ended', 'failed', 'gone']) {
    const v = view(bound({ session: { status }, capabilities: { screenRecording: true } }))
    assert.deepEqual(labels(v), ['Attach Cloud iOS', 'Attach Cloud Android', 'Detach'], status)
    assert.equal(over(status), true)
  }
  for (const status of ['running', 'idle', 'provisioning', undefined]) assert.equal(over(status), false, String(status))
})

test("missing settings and errors reach the view, the panel's failed action first", () => {
  const v = view({ worktree: '/w/shop', needsApi: true, needsToken: true, error: { message: 'offline' }, hook: { running: false, log: ['a'] } })
  assert.ok(v.needsApi && v.needsToken)
  assert.equal(v.error, 'offline')
  assert.deepEqual(v.log, ['a'])
  assert.equal(view({ worktree: '/w/shop', actionError: 'not stored', error: { message: 'offline' } }).error, 'not stored\noffline')
  assert.equal(view({ worktree: '/w/shop', actionError: 'not stored' }).error, 'not stored')
})

const PANEL = new URL('../panel/', import.meta.url)
const IDS = [...readFileSync(new URL('index.html', PANEL), 'utf8').matchAll(/ id="([^"]+)"/g)].map((m) => m[1])
// Orca 1.4.321's refusal in a window whose Electron has no OS-backed encryption (--use-mock-keychain --password-store=basic)
const NO_KEYCHAIN = 'OS-backed encryption is unavailable; secret not stored'
let loads = 0

/**
 * Orca's frame API as panel.mjs calls it: the state reads answered by <states> in turn (the last one again), each other
 * request by <answers>, secrets.set by <store>, openExternal by <open>; emit fires an orca.on event, as Orca would, and
 * asked counts each other request by its name.
 */
function fakeFrame({ states, answers = {}, store = async () => ({}), open = async () => {} }) {
  const on = new Map()
  const frame = {
    reads: 0,
    saved: [],
    /** @type {Record<string, number>} */
    asked: {},
    store,
    on: (event, fn) => on.set(event, fn),
    emit: (event) => on.get(event)?.(),
    plugin: {
      request: async (name, input) => {
        if (name !== 'draftvm.state') {
          frame.asked[name] = (frame.asked[name] ?? 0) + 1
          return (answers[name] ?? (() => ({ ok: true })))(input)
        }
        return states[Math.min(frame.reads++, states.length - 1)]
      },
    },
    host: {
      call: async (method, params) => {
        assert.equal(method, 'secrets.set')
        frame.saved.push(params)
        return frame.store(params)
      },
    },
    shell: { openExternal: (url) => open(url) },
  }
  return frame
}

/**
 * panel.mjs loaded afresh on a page of index.html's ids, each a node with the fields panel.mjs sets, and <frame> as
 * Orca's; its poll's setInterval is left out, so a test polls by firing workspace.changed. A click handler's rejection,
 * which reaches the person as nothing at all, fails the test that clicked: node:test fails a test on any unhandled
 * rejection (its failureType unhandledRejection).
 */
async function load(frame) {
  const node = () => ({ textContent: '', hidden: false, value: '', placeholder: '', disabled: false, children: [], onclick: null,
    replaceChildren(...c) { this.children = c } })
  const page = Object.fromEntries(IDS.map((id) => [id, node()]))
  const interval = globalThis.setInterval
  Object.assign(globalThis, { document: { getElementById: (id) => page[id], createElement: node }, orca: frame, setInterval: () => 0 })
  try {
    await import(new URL(`panel.mjs?load=${++loads}`, PANEL).href)
  } finally {
    globalThis.setInterval = interval
  }
  assert.ok(await until(() => page.status.textContent !== '', 2000), 'the first state read drawn')
  /** Fires the poll and waits for its draw: the next state, whose hook log line is <line> (each action reads one too). */
  const poll = async (line) => {
    assert.notEqual(page.log.textContent, line, 'a line no earlier read drew')
    frame.emit('workspace.changed')
    assert.ok(await until(() => page.log.textContent === line, 2000), `the poll drawn: ${page.log.textContent}`)
  }
  /** Clicks <node> as the page does, its promise not awaited, and waits for <cond>, then one turn for a rejection. */
  const click = async (n, cond) => {
    n.onclick()
    const met = await until(cond, 2000)
    await new Promise((r) => setImmediate(r))
    return met
  }
  return { page, poll, click }
}

const unbound = (line) => ({ worktree: '/w/shop', binding: null, hook: { running: false, log: [line] }, needsToken: true })

test("a token Orca's secret store refuses is said in the panel until the next save, and nothing rejects; one it stores reads the capabilities again", async () => {
  const frame = fakeFrame({ states: [unbound('a'), unbound('b'), unbound('c'), unbound('d')], store: async () => { throw new Error(NO_KEYCHAIN) } })
  const { page, poll, click } = await load(frame)
  assert.equal(page.token.hidden, false, 'the token field shows while no token is stored')
  page['token-input'].value = ' dvm_typed \n'
  assert.ok(await click(page['save-token'], () => page.error.textContent !== ''), 'the refusal is drawn')
  assert.deepEqual(frame.saved, [{ key: 'token', value: 'dvm_typed' }])
  const said = page.error.textContent
  assert.match(said, /^Orca could not store the token: this Orca has no OS-backed encryption \(Keychain\)/)
  assert.match(said, /token file or the Keychain item/)
  assert.ok(said.includes(NO_KEYCHAIN), "Orca's own words, last")
  assert.equal(page['token-input'].value, '', 'the token leaves the field either way')
  await poll('c')
  assert.equal(page.error.textContent, said, 'the next poll keeps it')
  assert.equal(page.token.hidden, false)

  frame.store = async () => { throw new Error('quota exceeded') }
  page['token-input'].value = 'dvm_typed'
  assert.ok(await click(page['save-token'], () => page.error.textContent !== said))
  assert.equal(page.error.textContent, 'Orca could not store the token: quota exceeded', 'any other refusal in its own words')
  assert.equal(frame.asked['draftvm.capabilities'], 1, 'read once at the start, and not again on a refused save')
  frame.store = async () => ({})
  assert.ok(await click(page['save-token'], () => page.error.textContent === ''), 'a save that works clears it')
  assert.equal(frame.asked['draftvm.capabilities'], 2, 'a stored token reads the capabilities again, under it')
})

test("a button's failure, an answer or a rejection, is said in the panel past the poll after it, and nothing rejects", async () => {
  const running = (line) => ({
    worktree: '/w/shop',
    binding: { sessionId: 's-1', platform: 'ios', api: 'https://api.example', ports: [] },
    session: { status: 'running', liveUrl: 'https://live.example/sessions/s-1' },
    hook: { running: false, log: [line] },
  })
  const frame = fakeFrame({
    states: [running('a'), running('b'), running('c'), running('d')],
    answers: { 'draftvm.detach': () => ({ ok: false, error: { code: 'setup', message: 'focus a worktree first' } }) },
    open: async () => { throw new Error('no browser') },
  })
  const { page, poll, click } = await load(frame)
  const button = (label) => page.buttons.children.find((b) => b.textContent === label)
  assert.ok(await click(button('Detach'), () => page.error.textContent !== ''))
  assert.equal(page.error.textContent, 'focus a worktree first')
  assert.ok(await click(button('Take Control'), () => page.error.textContent !== 'focus a worktree first'))
  assert.equal(page.error.textContent, 'Take Control: no browser')
  await poll('d')
  assert.equal(page.error.textContent, 'Take Control: no browser')
})
