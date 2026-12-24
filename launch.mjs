// The DraftVM MCP server handed to the developer's own agent when Orca launches it in a bound worktree (Orca's
// agent.launch.before hook), added to the agent's command line so no repository file changes. The plugin builds the
// server itself (bridge.mjs's launch), its own hook's `mcp` mode, never from a worktree's file: a branch's content must
// not choose a command the agent runs. The server runs `draftvm mcp` with the session's own token, never the account's.

/** @param {string} s */
const shq = (s) => `'${s.replaceAll("'", `'\\''`)}'`

/**
 * The agent's command with DraftVM's MCP server added, or null for an agent this does not know how to tell: Claude Code
 * takes the config as a JSON string, Codex as -c overrides of its config.toml keys (TOML values: a JSON string or
 * array of strings is one).
 * @param {string} agent Orca's agent kind
 * @param {string} command the shell command Orca is about to run
 * @param {{command: string, args: string[], env?: Record<string, string>}} server the mcpServers.draftvm entry
 */
export function withMcp(agent, command, server) {
  if (agent === 'claude') return `${command} --mcp-config ${shq(JSON.stringify({ mcpServers: { draftvm: server } }))}`
  if (agent === 'codex') {
    const env = Object.entries(server.env ?? {}).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ')
    const keys = [
      `mcp_servers.draftvm.command=${JSON.stringify(server.command)}`,
      `mcp_servers.draftvm.args=${JSON.stringify(server.args)}`,
      `mcp_servers.draftvm.env={ ${env} }`,
    ]
    return `${command} ${keys.map((k) => `-c ${shq(k)}`).join(' ')}`
  }
  return null
}

/**
 * Whether the plugin worker can reach a workspace's files: one on this machine and outside WSL (Orca's plugin authoring
 * guide: the plugin worker runs on the desktop, whatever host the agent runs on).
 * @param {{hostId: string|null, path: string}} row a workspace.list row
 */
export function isLocal(row) {
  const p = row.path.toLowerCase()
  const wsl = ['\\\\wsl.localhost\\', '\\\\wsl$\\', '//wsl.localhost/'].some((prefix) => p.startsWith(prefix))
  return (row.hostId === 'local' || row.hostId === null) && !wsl
}
