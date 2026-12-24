# DraftVM for Orca: the details

The [README](../README.md) is the short version. This page holds everything else: token handling, the MCP
registration, how setup and archive meet, and what was checked against Orca's plugin API.

A plugin for [Orca](https://github.com/stablyai/orca), the desktop app that runs coding agents in parallel Git
worktrees. It gives each worktree of a mobile app its own DraftVM cloud iOS Simulator or Android device: one session
per worktree, created when Orca makes the worktree and ended when Orca archives it. Your agent drives the device through
DraftVM's MCP tools, and you take control of it in the browser.

Every worktree gets an iPhone on DraftVM, in the cloud, so your own Mac stays free. A 42-second video of it:
[draftvm.com/products/cloud-worktrees](https://draftvm.com/products/cloud-worktrees/).

DraftVM runs the device and nothing else. Docker, Supabase, Testcontainers, Node and your backends stay on your laptop
or your Linux worker. The plugin opens one `draftvm connect` tunnel per worktree so the app on the cloud device can
reach Metro and the backend ports you declare. A worktree with no iOS or Android target (a backend or a web app)
leaves DraftVM off.

The plugin calls no model and holds no model key. The agent is yours.

## What you need

- Orca 1.4.248 or later, on the desktop.
- A DraftVM account, which comes with the `draftvm` CLI, the API URL and an account token with `sessions:read` and
  `sessions:write`. We are giving early access now: ask at [draftvm.com](https://draftvm.com/#ask-trial).
- The `draftvm` CLI on your PATH, or its path in the plugin's settings.

## Set it up

1. Install the plugin: `orca plugin install draftvm/orca-plugin`. It runs code, so Orca first lists what it would be granted and prints
   the command to run again with `--approve <fingerprint>`.
2. In Orca's Settings, under DraftVM, set the API URL. Set the device to create too, as `Type@Runtime` (for example
   `iPhone 17 Pro@iOS 26.5`), or leave it empty to take the first device your hosts offer with a free slot. Add the
   backend ports the app calls, for example `3000 54321`.
3. Open the DraftVM panel and save your token. Orca keeps it in its own secret store, not on disk.
4. For worktrees Orca makes from now on, and on every machine whose worktrees it binds (an Orca worker on another
   host included), install the hook outside any repository:

   ```sh
   git clone https://github.com/DraftVM/orca-plugin
   mkdir -p ~/.local/share/draftvm/orca
   cp orca-plugin/hooks/worktree-*.sh ~/.local/share/draftvm/orca/
   security add-generic-password -s draftvm -a account-token -w    # or the token in ~/.config/draftvm/token, mode 600
   ```

   The `cp` line copies the hook and the files it sources. The Keychain item keeps the token off disk, not from your
   other programs: an item made without `-T` is readable by any process you run, your agent included, as the 0600
   file is. A locked Keychain (over ssh) fails setup with `security`'s own error, not "no token". The file's first
   line is the token. A token the API refuses (401) fails setup with "the account token from ... was refused (wrong
   or revoked)", naming the file, the Keychain item or the panel it came from.

   Then copy [hooks/orca.yaml](../hooks/orca.yaml) to your repository's root as `orca.yaml`, edit the device and the
   backend ports, and commit it. Orca runs `setup` in each new worktree and `archive` before it removes one, after you
   approve the shared commands once. Both run the installed hook, never a copy in the branch, and do nothing where
   none is installed. Set `DRAFTVM_API` in your shell profile: Orca's Setup terminal is a login shell and reads it.
   Archive runs with Orca's own environment instead, so it ends the session with the session's own token (the binding
   names the API); seen under `orca serve` started from a terminal. Started from the Dock, archive may also miss your
   profile's `PATH`, and with no `claude` it leaves the MCP server and says so (not confirmed). The hook never reads a token from the
   environment, which your agent inherits. If `archive` fails, Orca keeps the worktree, and the error names the
   session to end. When the API refuses the account token's end (a wrong or revoked token, another account's, or a
   session's own `dvs_` token saved in its place), archive says so and ends the session with that session's own
   token. Whenever the session is not ended (both tokens refused, or no answer), it fails and keeps the binding.

## In each worktree

The panel shows the focused worktree:

- **Attach Cloud iOS** or **Attach Cloud Android** when nothing is bound. It runs the same hook `setup` that
  `orca.yaml` runs.
- **Take Control** opens the live device in your browser.
- The **tunnel badge** shows each port and the Mac port it maps to, as `draftvm device tunnels` reads them. Setup
  leaves a waiter that opens the tunnel once Metro and your backends listen; **Start tunnel** opens it now.
- **Record MP4** records the device's screen and saves the video in the binding's `recordings/`. It shows only when
  the API reports `screenRecording`.
- **Detach** stops the tunnel and ends the session. While a setup still runs (a device booting), Detach says it waits,
  then waits for it up to 10 minutes and ends the session it bound; if the device boots longer, Detach reports that in
  `hook.log`, and the setup ends the session itself once its wait is over, whether the device came up or the wait
  failed.
- **Save token** shows while no token is stored. When Orca's secret store refuses it, as an Orca with no OS-backed
  encryption does (one run with `--use-mock-keychain --password-store=basic`), the panel says Orca could not store the
  token and why, and cannot read the session (its state, Take Control) until a token is stored. `orca.yaml`'s hook
  still binds each worktree with the token file or the Keychain item (step 4 above).

A button or Save token that fails shows its message in the panel until your next action.

Sync and Move to Cloud (moving a worktree itself to a cloud Mac) are not in this plugin yet.

Everything the hook keeps for a worktree is in that worktree's own Git folder, `$(git rev-parse
--absolute-git-dir)/draftvm/`, which no branch checks out, so `git status` stays clean and no branch can plant a
binding:

- `worktree-session.json`: the binding, holding the session, the platform, the API, the ports and Metro's.
- `session-token`, mode 0600: the session's own token.
- `tunnel.pid` and `tunnel.id`: the tunnel's supervisor; `waiter.id`: setup's waiter.
- `registered`: the agent setup registered the MCP server for. The hook reads `claude mcp get draftvm` as Claude Code
  2.1 prints it: a `Scope: Local config` or `Scope: User config` line, then `Command:` and `Args:` lines. Archive
  removes the local `draftvm` server this file names, once no other worktree of the repository is bound (a remove of
  the local scope alone, so one of yours for every project is never touched), unless those lines show one of yours (a command other than `/bin/bash`, or arguments other than a `worktree-hook.sh` in its `mcp`
  mode, the installed copy's or the plugin's own). If a
  later Claude Code prints it
  otherwise, archive still removes the server when only the `Command:` line is gone; after any other change (the
  scope worded otherwise, the arguments in another form or missing, everything on one line) the hook's server can
  stay registered after archive, and `claude mcp remove -s local draftvm` in the worktree removes it.
- `recording.json`: the recording the panel started, removed with the session.
- `hook.log`, mode 0600, with no token in it.

Beside that folder, `draftvm-lock` is the file whose kernel lock one hook run a worktree holds.

The plugin and the hook refuse a binding of another API than the one in Settings or `DRAFTVM_API`, so your account
token goes only to the API you set. The refusal names the session and
its API: archive the worktree under that API first, which ends the session. The hook's archive, refused there, still stops the tunnel; the panel's Detach refuses before it starts one, so its tunnel runs until that archive.

Running setup again reuses the session. A session that ended elsewhere is replaced. An archive that comes before a
setup's create wins: setup reads archive's mark when it takes the worktree's lock and again just before `device
create`, and creates nothing. One that comes after the create waits for the device to come up, then ends it.

Each worktree needs its own Metro port. With `RCT_METRO_PORT` unset, the hook gives a React Native worktree one, 8100
to 8999 from its folder's name, stepped past the ports the repository's other bound worktrees hold; setup's output and
the panel's Metro port field (its placeholder) name it. Start Metro there, or set `RCT_METRO_PORT` (or type a port in
the field before Attach) to choose another. The tunnel runs the CLI's Metro checks from the React Native package's
folder: `draftvm connect` refuses a Metro that serves another worktree, one nested in this one, or a submodule.

**Any Metro port reaches an iOS app.** The Mac launches each iOS app pointed at the session's tunnel keyed 8081, and
on an iOS session connect gives Metro's tunnel that key whatever its port here, so each app the device
launches, from the tunnel's opening on, loads its own worktree's bundle; one already running loads it at its next
launch. Setup's output says so, and the session's tunnel list names that tunnel 8081, which the panel shows at
Metro's port. Two limits stand until the Mac link's Protocol 3:

- A Metro off 8081 beside a backend of yours on 8081 is refused: connect says why, and so does setup. Move the
  backend off 8081, or run Metro on 8081.
- Connect runs with the session's token, which reads the session's platform only from what the account's hosts serve.
  On an account whose hosts serve both iOS and Android it reads none, so Metro's tunnel keeps its port and the apps
  the device launches miss it; setup says so, with connect's own line. A Metro on 8081 serves them then, in one
  worktree at a time.

The first limit holds on Android too: connect refuses a Metro off 8081 beside 8081 before it reads any platform. A
native app's backend on 8081 must answer HTTP on `/status` within 2 s, or connect takes it for a silent Metro and
refuses it (the CLI's connect).

Setup registers DraftVM's MCP server for Claude Code (`claude mcp add -s local`), so an agent started in the worktree,
on this machine or an Orca worker, finds it. Claude Code keeps a local server under the main checkout's path, so every
worktree of the repository shares that one registration. Its command names no worktree: Claude Code starts it in the
folder the agent runs in, and it serves that worktree's own session, so two worktrees' agents get two devices and an
agent in an unbound folder (the main checkout, say) gets none. Archive removes the registration with the repository's
last binding, whichever worktree's setup added it; with no `claude` on PATH it leaves it and says so. A `draftvm` server
of your own in this repository's local scope is left alone, so the worktrees' agents get yours; one for every
project (your own `draftvm mcp`, say) stays as it is too, and the local one goes ahead of it in this repository's
folders, the main checkout included, until that last archive. When Orca launches Claude Code or Codex in a bound local worktree it did not register for, the plugin
adds the server to the command, unless the session is over. Either way the server is a hook outside the worktree in
its `mcp` mode (the installed one, or the plugin's own when the panel ran setup), never a command read from the
worktree, and it runs `draftvm mcp` with the session's own token, never your account token. All worktrees of a repository take one API: the registration names the first setup's, and a worktree
bound to another API is refused there.

A setup cut off during its create (a closed Setup terminal) can leave a session no binding names, which ends at its
idle bound.

## How this follows Orca's plugin API

Checked against `stablyai/orca` at `4c9837e` (2026-12-21): `docs/reference/plugin-manifest.md`,
`plugin-host-api.md`, `docs/reference/plugin-authoring.md`, `docs/schemas/plugins/orca-plugin.v2.schema.json` and
`docs/site/content/docs/model/orca-yaml.mdx`.

Confirmed in those docs (the manifest passes the published schema):

- The manifest shape is format 2: `manifestVersion: 2`, `execution: trusted-worker` for `main` and hooks, and
  `pluginApi: 1`. Orca refuses unknown keys. The `id` must not start with `orca-`.
- The fields this plugin uses, with the Orca release that added each: `engines.orca` is set to the newest of these,
  1.4.248 (`contributes.hooks`).
- The host methods and the capability each one needs: `workspace.readContext`, `workspace.list` (worker only),
  `settings.get`, and `secrets.get` and `secrets.set`.
- Panels run in an isolated frame with no network. So the plugin worker reads the API through the `draftvm` CLI, and
  Take Control opens the browser instead of embedding the stream.
- `agent.launch.before` may change the launch's `command`. Orca gives the hook 2 s, and on an error the launch goes on
  (`onError` defaults to `pass`). The authoring guide still lists `hooks` as a planned contribution point. The
  manifest reference, the host API reference and the schema all ship it since 1.4.248, and this plugin follows them.
- In `orca.yaml`, `setup` comes from the new worktree's file, and `archive` comes from the primary checkout's. Both run
  under `bash -e` in the worktree. A failing `archive` blocks the removal, so the hook's archive passes a worktree
  DraftVM never bound. Orca documents no install path for a plugin's files, so the scripts run the hook installed at
  `~/.local/share/draftvm/orca/`.

Confirmed under Orca 1.4.321 on 2026-12-24 (`orca serve`, no window): `orca plugin validate` and loading the plugin, setup
run by `orca worktree create --setup run` in a login shell that sees your profile's `DRAFTVM_API`, and archive run by
`orca worktree rm --run-hooks` (without the flag Orca skips the repository's archive hook, so the session keeps running).
In Orca 1.4.321's window on an isolated profile (mock keychain), `secrets.set` refuses with `OS-backed encryption is
unavailable; secret not stored`. Not confirmed yet:

- Archive under Orca started from the Dock, whose environment and `PATH` lack your profile's.

- The panel's frame API (`orca.plugin.request`, `orca.shell.openExternal`, `orca.on`) against a running Orca.
- Whether `workspace.readContext`'s `workspaceId` equals `workspace.list`'s `id`. The bridge falls back to matching on
  branch and name.
- The Codex `-c mcp_servers.*` overrides on a real Codex, and Claude Code's `--mcp-config` given a JSON string (its
  `--help` says it takes files or strings).
- An iOS app the device launches loading a worktree's Metro off 8081, on a Mac.

Design notes:

- The API has no `GET` or `DELETE /v1/devices/{id}`. Read and end go through `GET /v1/sessions/{id}` and
  `POST /v1/sessions/{id}/end`, via the CLI's `device get` and `device end`.
- The panel cannot embed the live viewer, because Orca's frames have no network.
- Orca has `contributes.mcpServers`, but its `env` may hold no secret and it is not per worktree. So setup registers
  the server for Claude Code, and the plugin adds it at launch.

## Tests

`node --test test/*.test.mjs` runs the tests against a fake `draftvm` CLI
(`test/fake-draftvm.sh`). They need no Orca, network or Mac. `bash demo/run.test.sh` tests the multi-worktree demo.

## The multi-worktree demo

`demo/run.sh up --repo <app> --out <dir> --platforms ios,ios,android --ios-pin "iPhone 17 Pro@iOS 26.5"
--android-pin "Pixel 9@Android 15"` makes three worktrees and runs the hook in each at once, then writes one card per
worktree to `<dir>/cards.json`: the setup's time, the session's create to device ready (`createToDeviceReadyMs`, the
API's `readyAt` less `createdAt`: the device up, before the app's install and launch, which the setup's time covers),
the chunk store's hit rate, the live URL and the tunnel. The cards need only a stock Mac's `/usr/bin/python3` (3.9).
`demo/run.sh down --out <dir>` archives them all and checks that no session runs on, reading each until it reads
ended, for up to 60 s: the API answers an end seconds before the session reads ended.

## License

Apache-2.0 ([LICENSE](../LICENSE)). Issues and pull requests are welcome, under the same licence.

Orca is a product of its own company; DraftVM is not affiliated with it.
