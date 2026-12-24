// What the DraftVM panel shows for the focused worktree, from the plugin worker's draftvm.state answer (bridge.mjs) and
// its draftvm.capabilities, read once each time the panel opens. Pure, so node --test holds it; panel.mjs only draws it.

// a session's status as the panel words it (the API's session status); gone is a session the
// API no longer knows (the CLI's exit 8)
const STATUS = { provisioning: 'starting', running: 'running', idle: 'idle', waiting: 'idle', ended: 'ended', failed: 'failed', shipped: 'ended', gone: 'ended' }

/** Whether a session status is one no device answers: no MCP server is handed for it. @param {string} [status] */
export const over = (status) => ['ended', 'failed'].includes(STATUS[status ?? ''] ?? '')

/** @param {string} request @param {string} label @param {object} [input] */
const button = (request, label, input = {}) => ({ request: `draftvm.${request}`, label, input })

/**
 * @param {any} s the worker's state answer, with capabilities ({screenRecording}) and actionError (the message of the
 *   panel's last failed action, shown until its next) added by the panel
 * @returns {{status: string, lines: string[], tunnel: string|null, buttons: {label: string, request?: string,
 *   input?: object, url?: string}[], error: string|null, log: string[], needsApi: boolean, needsToken: boolean,
 *   askMetroPort: boolean, metroPort: number|null}} askMetroPort shows the Metro port field the Attach buttons send,
 *   metroPort its placeholder: the worktree's own port, the hook's, sent as none when the field stays empty
 */
export function view(s) {
  const v = {
    status: 'off',
    lines: [],
    tunnel: null,
    buttons: [],
    error: [s?.actionError, s?.error?.message].filter(Boolean).join('\n') || null,
    log: s?.hook?.log ?? [],
    needsApi: s?.needsApi === true,
    needsToken: s?.needsToken === true,
    askMetroPort: false,
    metroPort: s?.metroPort ?? null,
  }
  if (!s?.worktree) {
    v.lines.push('Focus a worktree to attach a cloud device to it.')
    return v
  }
  v.lines.push(s.worktree)
  if (s.remote) {
    v.lines.push('This worktree is on another host: its orca.yaml hook binds it there.')
    return v
  }
  const b = s.binding
  // a hook at work (a device booting) shows Detach alone: its archive waits for the worktree's lock, up to 10 minutes
  if (s.hook?.running) {
    v.status = 'working'
    if (b) v.buttons.push(button('detach', 'Detach'))
    return v
  }
  if (b) {
    const st = s.session?.status
    v.status = Object.hasOwn(STATUS, st ?? '') ? STATUS[st] : 'unknown'
    v.lines.push(`${b.platform} session ${b.sessionId}`)
  }
  const ended = v.status === 'ended' || v.status === 'failed'
  if (!b || ended) {
    v.askMetroPort = true
    v.buttons.push(button('attach', 'Attach Cloud iOS', { platform: 'ios' }), button('attach', 'Attach Cloud Android', { platform: 'android' }))
  }
  if (b && !ended) {
    if (s.session?.liveUrl) v.buttons.push({ label: 'Take Control', url: s.session.liveUrl })
    if (b.metro) v.lines.push(`Metro: start it on port ${b.metro} in this worktree`)
    if (b.jsLocation) v.lines.push('Metro: each app the device launches loads its bundle from it')
    if (b.ports?.length) {
      if (s.tunnel?.up) {
        // GET /v1/sessions/{id}/tunnels' items, which name an iOS Metro's tunnel 8081 whatever its port here (its key,
        // the CLI's connect): an 8081 the binding holds no port of is Metro's
        const here = (t) => (t.port === 8081 && b.metro && !b.ports.includes(8081) ? b.metro : t.port)
        const mapped = (s.tunnels ?? []).map((t) => `${here(t)}→${t.hostPort} ${t.state}`)
        v.tunnel = `tunnel up: ${mapped.length ? mapped.join(', ') : b.ports.join(', ')}`
      } else if (s.tunnel?.waiting) {
        v.tunnel = `tunnel waits for ${b.ports.join(', ')} to listen`
      } else {
        v.tunnel = `tunnel down: ${b.ports.join(', ')}`
        v.buttons.push(button('tunnel', 'Start tunnel'))
      }
    }
    if (s.capabilities?.screenRecording) {
      v.buttons.push(s.recording ? button('record', 'Stop and save MP4', { action: 'stop' }) : button('record', 'Record MP4', { action: 'start' }))
    }
  }
  if (b) v.buttons.push(button('detach', 'Detach'))
  if (s.proof) v.lines.push(`Recording: ${s.proof}`)
  return v
}
