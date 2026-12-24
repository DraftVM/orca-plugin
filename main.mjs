// The DraftVM plugin's worker (Orca pluginApi 1, the plugin worker): answers the panel's requests through the bridge,
// and hands the developer's own agent the bound worktree's MCP server when Orca launches it. No model, no prompt, no
// agent loop of DraftVM's own: the agent is the developer's.
import { createBridge } from './bridge.mjs'
import { withMcp } from './launch.mjs'

/** @param {any} orca the worker API Orca passes to activate */
export default function activate(orca) {
  const bridge = createBridge({ host: orca.host, log: (m) => orca.log(m) })
  for (const name of ['state', 'capabilities', 'attach', 'detach', 'tunnel', 'record']) {
    orca.panels.handle(`draftvm.${name}`, (input) => bridge[name](input ?? {}))
  }

  // Orca gives a hook 2 s and passes the launch on a throw or a timeout (onError pass), so a failure here costs the
  // agent its DraftVM tools, never its start
  orca.hooks.on('agent.launch.before', async (event, next) => {
    const server = await bridge.launch(event).catch((e) => {
      orca.log(`draftvm: the MCP server was not added: ${e.message}`)
      return null
    })
    const command = server && withMcp(event.agent, event.command, server)
    return next(command ? { ...event, command } : event)
  })
}
