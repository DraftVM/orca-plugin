<p align="center">
  <a href="https://draftvm.com"><img src="docs/images/draftvm-tile.svg" height="88" alt="DraftVM"></a>
  <img src="docs/images/plus.svg" height="88" alt="plus">
  <a href="https://github.com/stablyai/orca"><img src="https://raw.githubusercontent.com/stablyai/orca/main/resources/icon.png" height="88" alt="Orca"></a>
</p>

# DraftVM for Orca

Every [Orca](https://github.com/stablyai/orca) worktree gets its own iPhone in the cloud, so your own Mac stays free.

Watch the 42-second video: [draftvm.com/products/cloud-worktrees](https://draftvm.com/products/cloud-worktrees/)

When Orca creates a worktree, this plugin boots a real iOS Simulator (or an Android device) for it on a headless Mac
in DraftVM's cloud, with your app on it. Your agent taps and checks the app on that phone through DraftVM's MCP tools,
and you watch or take over in the browser. Archiving the worktree ends the phone.

- **One phone per worktree.** Agents working in parallel never share a Simulator.
- **No Simulator on your Mac.** The phone runs on our headless Mac, so your laptop keeps its memory and CPU.
- **Your stack stays local.** Metro and your backends run on your machine, and one tunnel per worktree carries them to
  the phone, with no ports opened.
- **Your agent, your model.** The plugin calls no model and holds no model key.

## What you need

- Orca 1.4.248 or later.
- A DraftVM account, which comes with the `draftvm` CLI, the API URL and a token. We're giving early access now:
  [ask here](https://draftvm.com/#ask-trial).

## Install

1. `orca plugin install draftvm/orca-plugin`. Orca lists what the plugin would be granted, then prints the command to
   approve it.
2. In Orca's Settings, under DraftVM, set the API URL, the device (such as `iPhone 17 Pro@iOS 26.5`) and any backend
   ports your app calls (such as `3000 54321`). Save your token in the DraftVM panel.
3. Install the worktree hook on your machine:

   ```sh
   git clone https://github.com/DraftVM/orca-plugin
   mkdir -p ~/.local/share/draftvm/orca
   cp orca-plugin/hooks/worktree-*.sh ~/.local/share/draftvm/orca/
   security add-generic-password -s draftvm -a account-token -w    # or the token in ~/.config/draftvm/token, mode 600
   ```

4. Copy [hooks/orca.yaml](hooks/orca.yaml) to your repository as `orca.yaml`, set the device and ports, and commit
   it. Set `DRAFTVM_API` in your shell profile.

## In each worktree

The DraftVM panel shows the focused worktree's phone: **Attach Cloud iOS** or **Attach Cloud Android**, **Take
Control** (the live phone in your browser), the tunnel's ports, **Record MP4** and **Detach**.

## Good to know

- Each worktree needs its own Metro port. The hook picks one from 8100 to 8999, and any Metro port reaches an iOS app.
- The hook keeps its state in the worktree's own Git folder, so `git status` stays clean.
- `orca worktree rm --run-hooks` runs the archive hook before it checks for uncommitted changes. With uncommitted work,
  the phone ends but Orca keeps the worktree: commit first, or add `--force`.
- Moving a worktree itself to a cloud Mac comes later.

Everything else, from token handling to how setup and archive meet: [docs/details.md](docs/details.md).

## Tests

`node --test test/*.test.mjs` and `bash demo/run.test.sh` run against a fake `draftvm` CLI, with no Orca, network or
Mac needed.

## License

Apache-2.0 ([LICENSE](LICENSE)). Issues and pull requests are welcome. Orca is a product of its own company; DraftVM is
not affiliated with it.
