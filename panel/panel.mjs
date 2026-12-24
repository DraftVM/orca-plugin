// The DraftVM panel's page: asks the plugin worker for the focused worktree's state and draws view()'s answer. The
// frame has no network of its own (Orca's isolated frames): every read goes through the worker, and the live device
// opens in the browser (Take Control), so the panel itself streams nothing. Its cost while it shows: a state read
// every POLL_MS, each one hook `status` run on this machine and at most two GETs (the session, and its tunnels while
// one is up), so at most 40 API requests a minute per developer; the capabilities once per opening; none while hidden.
import { view } from './model.mjs'

/* global orca */
// while the panel shows; Orca closes a hidden panel's page (whenHidden defaults to close), which stops the polling
const POLL_MS = 3000
const REQUEST_MS = 15_000
const ACTION_MS = 120_000 // plugin.request's ceiling: a recording's stop waits on its upload
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id))

let reading = false // one state read at a time: a slow API's read outlasts the next poll
/** @type {string|null} the last action's failure, shown until the next action: a click handler that rejects would show
 *  the person nothing at all */
let actionError = null
const readCapabilities = () => orca.plugin.request('draftvm.capabilities', {}, { timeoutMs: REQUEST_MS }).catch(() => ({}))
/** @type {Promise<any>} what the account's API offers, read once while the panel is open and again once a token is saved */
let capabilities = readCapabilities()
async function refresh() {
  if (reading) return
  reading = true
  let s
  try {
    s = await orca.plugin.request('draftvm.state', {}, { timeoutMs: REQUEST_MS })
  } catch (e) {
    s = { error: { message: `${e.code ?? 'error'}: ${e.message}` } }
  } finally {
    reading = false
  }
  draw(view({ ...s, capabilities: await capabilities, actionError }))
}

/**
 * Runs one of the panel's actions, then reads the state again. Never rejects: <fn>'s returned message, or its throw as
 * <word> words it, becomes the panel's actionError.
 * @param {() => Promise<string|null>} fn @param {(e: any) => string} word
 */
async function act(fn, word) {
  actionError = null
  try {
    actionError = await fn()
  } catch (e) {
    actionError = word(e)
  }
  await refresh()
}

// Orca's refusal when Electron has no OS-backed encryption (seen in Orca 1.4.321 run with --use-mock-keychain
// --password-store=basic, an isolated profile); its secret store then keeps nothing
const NO_KEYCHAIN = /OS-backed encryption is unavailable/i
/** What the panel says when Orca's secret store refuses the token, Orca's own words last. @param {any} e */
function notStored(e) {
  const why = e?.message ?? String(e)
  if (!NO_KEYCHAIN.test(why)) return `Orca could not store the token: ${why}`
  return 'Orca could not store the token: this Orca has no OS-backed encryption (Keychain), so the panel cannot read ' +
    "your session. Run Orca with its Keychain to use the panel; orca.yaml's hook still binds each worktree with a token " +
    `file or the Keychain item (README, "Set it up"). Orca said: ${why}`
}

/** @param {ReturnType<typeof view>} v */
function draw(v) {
  $('status').textContent = v.status
  $('lines').replaceChildren(...v.lines.map((t) => Object.assign(document.createElement('div'), { textContent: t })))
  $('tunnel').textContent = v.tunnel ?? ''
  $('error').textContent = v.error ?? ''
  $('log').textContent = v.log.join('\n')
  $('api').hidden = !v.needsApi
  $('token').hidden = !v.needsToken
  $('metro').hidden = !v.askMetroPort
  const port = /** @type {HTMLInputElement} */ ($('metro-port'))
  port.placeholder = v.metroPort ? String(v.metroPort) : ''
  $('buttons').replaceChildren(...v.buttons.map(control))
}

/** @param {ReturnType<typeof view>['buttons'][number]} b */
function control(b) {
  const node = Object.assign(document.createElement('button'), { textContent: b.label })
  node.onclick = () => act(async () => {
    if (b.url) {
      if (!orca.shell) return `open ${b.url} in your browser`
      await orca.shell.openExternal(b.url)
      return null
    }
    node.disabled = true
    const typed = /** @type {HTMLInputElement} */ ($('metro-port')).value
    const input = b.request === 'draftvm.attach' && typed ? { ...b.input, metroPort: Number(typed) } : b.input
    const r = await orca.plugin.request(b.request, input, { timeoutMs: ACTION_MS })
    return r?.ok === false ? r.error.message : null // the worker's failed answer (bridge.mjs) always has its message
  }, (e) => `${b.label}: ${e?.message ?? e}`)
  return node
}

$('save-token').onclick = () => act(async () => {
  const input = /** @type {HTMLInputElement} */ ($('token-input'))
  const value = input.value.trim()
  input.value = '' // the token leaves the page whether Orca stores it or not
  await orca.host.call('secrets.set', { key: 'token', value })
  capabilities = readCapabilities()
  return null
}, notStored)
orca.on('workspace.changed', refresh)
setInterval(refresh, POLL_MS)
refresh()
