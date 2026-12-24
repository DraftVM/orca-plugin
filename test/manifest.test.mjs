// orca-plugin.json against Orca's manifest format 2 and host API 1 (docs/reference/plugin-manifest.md and
// plugin-host-api.md in stablyai/orca, read at 4c9837e on 2026-12-21): what `orca plugin validate` checks of it, run
// here with no Orca installed. The tables below are copied from those references for the fields this plugin uses.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { test } from 'node:test'
import { INSTALLED, ROOT } from './worktree.mjs'

const manifest = JSON.parse(readFileSync(join(ROOT, 'orca-plugin.json'), 'utf8'))
// Orca refuses a manifest with a key it does not know, at every level ("What runs is strict")
const KEYS = {
  top: ['$schema', 'manifestVersion', 'execution', 'id', 'publisher', 'name', 'version', 'description', 'author', 'repository', 'license', 'homepage', 'icon', 'engines', 'main', 'contributes', 'capabilities', 'cover', 'screenshots', 'pluginApi'],
  panel: ['id', 'title', 'icon', 'entry', 'ui', 'whenHidden'],
  hook: ['event', 'onError'],
  setting: ['key', 'title', 'description', 'type', 'default', 'enum', 'enumLabels', 'minimum', 'maximum', 'maxLength', 'multiline', 'placeholder'],
}
const CAPABILITIES = ['workspace:read', 'workspace:write', 'agent:read', 'agent:launch', 'terminal:send', 'terminal:read', 'notifications:show', 'storage:own', 'secrets:own', 'settings:own', 'appearance:write', 'workspace:create', 'automation:read', 'automation:write', 'history:read']
const HOOK_EVENTS = ['terminal.send', 'workspace.create.before', 'workspace.create.after', 'agent.launch.before', 'agent.prompt.before', 'agent.tool.before', 'agent.tool.after', 'editor.save.before']
// each host method this plugin calls: its capability, the surfaces that may call it, the first Orca with it
const METHODS = {
  'workspace.readContext': { cap: 'workspace:read', surfaces: ['worker', 'panel'], since: '1.4.160' },
  'workspace.list': { cap: 'workspace:read', surfaces: ['worker'], since: '1.4.247' },
  'settings.get': { cap: 'settings:own', surfaces: ['worker', 'panel'], since: '1.4.160' },
  'secrets.get': { cap: 'secrets:own', surfaces: ['worker', 'panel'], since: '1.4.160' },
  'secrets.set': { cap: 'secrets:own', surfaces: ['worker', 'panel'], since: '1.4.160' },
}
// the frame events a panel subscribes to with orca.on, and the capability each needs
const FRAME_EVENTS = { 'workspace.changed': 'workspace:read' }
// the first Orca that reads each part of the manifest this plugin uses
const SINCE = { 'manifestVersion 2': '1.4.245', 'no publisher': '1.4.246', 'contributes.settings': '1.4.246', 'contributes.hooks': '1.4.248', 'plugin.request, shell.openExternal': '1.4.246', 'workspace.changed in a panel': '1.4.246' }

const declared = new Set(manifest.capabilities.map((c) => c.kind))
const semver = (v) => v.split('.').map(Number)
const newer = (a, b) => { const [x, y] = [semver(a), semver(b)]; for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return false }
const code = (surface) => {
  const files = surface === 'panel' ? readdirSync(join(ROOT, 'panel')).filter((f) => f.endsWith('.mjs')).map((f) => join('panel', f)) : readdirSync(ROOT).filter((f) => f.endsWith('.mjs'))
  return files.map((f) => ({ file: f, text: readFileSync(join(ROOT, f), 'utf8') }))
}
const each = (re, text) => [...text.matchAll(re)].map((m) => m[1])

test("the manifest holds only keys Orca's format 2 knows, its required ones among them", () => {
  const only = (obj, keys, where) => Object.keys(obj).forEach((k) => assert.ok(keys.includes(k), `${where}: unknown key ${k}`))
  only(manifest, KEYS.top, 'manifest')
  for (const k of ['manifestVersion', 'execution', 'id', 'name', 'version', 'engines']) assert.ok(k in manifest, `missing ${k}`)
  assert.equal(manifest.manifestVersion, 2)
  assert.equal(manifest.execution, 'trusted-worker', 'main and contributes.hooks need it')
  assert.equal(manifest.pluginApi, 1)
  assert.match(manifest.id, /^[a-z0-9]+(-[a-z0-9]+)*$/)
  assert.ok(!manifest.id.startsWith('orca-'), 'orca- ids install only from the official catalog')
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/)
  assert.equal(manifest.license, 'Apache-2.0')
  assert.deepEqual(Object.keys(manifest.contributes).sort(), ['hooks', 'panels', 'settings'])
  for (const p of manifest.contributes.panels) only(p, KEYS.panel, `panel ${p.id}`)
  for (const h of manifest.contributes.hooks) {
    only(h, KEYS.hook, 'hook')
    assert.ok(HOOK_EVENTS.includes(h.event), h.event)
  }
  for (const s of manifest.contributes.settings) {
    only(s, KEYS.setting, `setting ${s.key}`)
    assert.ok(['string', 'number', 'integer', 'boolean'].includes(s.type))
  }
  assert.ok(manifest.contributes.settings.length > 0 && declared.has('settings:own'), 'contributes.settings needs settings:own')
  for (const kind of declared) assert.ok(CAPABILITIES.includes(kind), kind)
})

test('engines.orca is at least the newest Orca any field or host method used needs', () => {
  const floor = manifest.engines.orca.replace(/^>=/, '')
  for (const [what, since] of Object.entries(SINCE)) assert.ok(!newer(since, floor), `${what} needs Orca ${since}`)
  for (const [name, m] of Object.entries(METHODS)) assert.ok(!newer(m.since, floor), `${name} needs Orca ${m.since}`)
})

test("every host method, hook and frame event the code uses is one its surface may use, under a declared capability", () => {
  for (const surface of ['worker', 'panel']) {
    for (const { file, text } of code(surface)) {
      for (const name of each(/host\.call\(\s*'([\w.]+)'/g, text)) {
        const m = METHODS[name]
        assert.ok(m, `${file} calls ${name}, which the table above does not hold`)
        assert.ok(m.surfaces.includes(surface), `${file}: ${name} is not offered to the ${surface}`)
        assert.ok(declared.has(m.cap), `${file}: ${name} needs ${m.cap}`)
      }
      for (const name of each(/hooks\.on\(\s*'([\w.]+)'/g, text)) {
        assert.ok(manifest.contributes.hooks.some((h) => h.event === name), `${file} handles ${name}, not in contributes.hooks`)
      }
      for (const name of each(/orca\.on\(\s*'([\w.]+)'/g, text)) assert.ok(declared.has(FRAME_EVENTS[name]), `${file}: ${name}`)
    }
  }
})

test('main, the panel entry and every module they load are files inside the plugin', () => {
  assert.ok(existsSync(join(ROOT, manifest.main)))
  for (const p of manifest.contributes.panels) {
    const entry = join(ROOT, p.entry)
    assert.ok(existsSync(entry), p.entry)
    for (const src of each(/src="([^"]+)"/g, readFileSync(entry, 'utf8'))) assert.ok(existsSync(join(dirname(entry), src)), src)
  }
  for (const { file, text } of [...code('worker'), ...code('panel')]) {
    for (const spec of each(/^import [^'"]*'([^']+)'/gm, text)) {
      if (spec.startsWith('node:')) continue
      assert.ok(spec.startsWith('./') || spec.startsWith('../'), `${file} imports the package ${spec}: the plugin has no dependencies`)
      const target = resolve(ROOT, dirname(file), spec)
      assert.ok(existsSync(target) && !relative(ROOT, target).startsWith('..'), `${file}: ${spec}`)
    }
  }
})

test('the plugin is Apache-2.0, and holds no model key, model call or engine code', () => {
  assert.match(readFileSync(join(ROOT, 'LICENSE'), 'utf8'), /^\s+Apache License\s+Version 2\.0, January 2004/)
  const all = [...code('worker'), ...code('panel'), ...INSTALLED.map((f) => ({ file: `hooks/${f}`, text: readFileSync(join(ROOT, 'hooks', f), 'utf8') }))]
  for (const { file, text } of all) {
    assert.doesNotMatch(text, /api\.anthropic\.com|api\.openai\.com|ANTHROPIC_API_KEY|OPENAI_API_KEY|simshim|draftvm-worker|crates\//, file)
  }
})

test("the exits the hook, the bridge, the demo and the fake branch on are the draftvm CLI's: 7 any 401, 8 any 404, 6 no answer", () => {
  const want = { refused: 7, notFound: 8, bound: 6 }
  const src = join(ROOT, '..', '..', 'cli', 'exit.go') // the CLI's source, where it sits beside this folder
  if (existsSync(src)) {
    const go = readFileSync(src, 'utf8')
    const exit = (cond) => Number(go.match(new RegExp(`case [^\\n]*${cond}[^\\n]*:\\n\\s*return (\\d+)`))?.[1])
    assert.deepEqual({ refused: exit('StatusUnauthorized'), notFound: exit('StatusNotFound'), bound: exit('ErrRetriesSpent') }, want)
  }
  const read = (f) => readFileSync(join(ROOT, f), 'utf8')
  const hook = read('hooks/worktree-session.sh')
  assert.equal(Number(hook.match(/^EXIT_REFUSED=(\d+)$/m)?.[1]), want.refused)
  assert.equal(Number(hook.match(/^EXIT_NOT_FOUND=(\d+)$/m)?.[1]), want.notFound)
  assert.equal(Number(read('bridge.mjs').match(/^const EXIT_NOT_FOUND = (\d+)/m)?.[1]), want.notFound)
  assert.equal(Number(read('demo/run.sh').match(/^EXIT_NOT_FOUND=(\d+)/m)?.[1]), want.notFound)
  assert.deepEqual(read('test/fake-draftvm.sh').match(/^REFUSED=(\d+) NOT_FOUND=(\d+) BOUND=(\d+)$/m)?.slice(1).map(Number), [want.refused, want.notFound, want.bound])
})

test("the README's install step copies every file the hook sources, so the installed copy runs (worktree.mjs's install is that step)", () => {
  assert.match(readFileSync(join(ROOT, 'README.md'), 'utf8'), /^ {3}cp orca-plugin\/hooks\/worktree-\*\.sh ~\/\.local\/share\/draftvm\/orca\/$/m)
  const sourced = [...readFileSync(join(ROOT, 'hooks', 'worktree-hook.sh'), 'utf8').matchAll(/^\. "\$\{SELF%\/\*\}\/([^"]+)"$/gm)].map((m) => m[1])
  assert.deepEqual(sourced.sort(), INSTALLED.filter((f) => f !== 'worktree-hook.sh').sort())
})

// the real check, where an Orca is installed: this machine's `orca plugin validate` over the plugin's folder
test('orca plugin validate passes, when the orca CLI is on PATH', (t) => {
  if (spawnSync('/bin/sh', ['-c', 'command -v orca']).status !== 0) {
    t.skip('no orca CLI on PATH: the tables above stand in for it')
    return
  }
  const r = spawnSync('orca', ['plugin', 'validate', ROOT], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`)
})
