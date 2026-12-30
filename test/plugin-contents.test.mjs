// Runs on throwaway folders only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { codexPluginRoot, MAX_ENTRIES, MAX_JSON_BYTES, pluginContents } from '../src/plugin-contents.mjs'

const NONE = { skills: 0, commands: 0, agents: 0, hooks: 0, mcp: 0 }
/** A plugin with these files: { path: text, or anything else as JSON }. */
function plugin(t, files = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-plugin-'))), root = path.join(base, 'plugin')
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  fs.mkdirSync(root)
  const put = (rel, text = '') => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, typeof text === 'string' ? text : JSON.stringify(text)); return p }
  for (const [rel, text] of Object.entries(files)) put(rel, text)
  const link = (target, rel) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.symlinkSync(target, p) }
  return { base, root, put, link, has: (want, agent) => assert.deepEqual(pluginContents(root, agent), want && { ...NONE, ...want }) }
}
const MANIFEST = '.claude-plugin/plugin.json'
const hooks = (...counts) => ({ hooks: Object.fromEntries(counts.map((n, i) => [`Event${i}`, [{ matcher: 'x', hooks: Array(n).fill({ type: 'command', command: 'run' }) }]])) })

test('what is in the usual places', t => {
  plugin(t, {
    [MANIFEST]: { name: 'p' }, 'skills/a/SKILL.md': '', 'skills/b/SKILL.md': '', 'skills/c/README.md': '', 'skills/notes.md': '', 'SKILL.md': '',
    'commands/one.md': '', 'commands/deep/two.md': '', 'commands/run.sh': '', 'agents/helper.md': '',
    'hooks/hooks.json': hooks(2, 1), '.mcp.json': { mcpServers: { one: { command: 'x' }, two: { url: 'y' }, broken: 'z' } },
  }).has({ skills: 2, commands: 2, agents: 1, hooks: 3, mcp: 2 })
  plugin(t, { 'SKILL.md': '' }).has({ skills: 1 })
  plugin(t, { '.mcp.json': { one: { command: 'x' }, two: { type: 'http', url: 'y' }, note: { text: 'z' } } }).has({ mcp: 2 })
  plugin(t).has({})
})

test('the manifest adds skills, takes the place of commands and agents, and adds to hooks and servers', t => {
  const files = { 'skills/a/SKILL.md': '', 'more/b/SKILL.md': '', 'more/c/SKILL.md': '', 'single/SKILL.md': '', 'commands/one.md': '', 'commands/two.md': '', 'other/three.md': '', 'agents/x.md': '', 'agents/y.md': '',
    'hooks/hooks.json': hooks(1), 'extra/hooks.json': hooks(2), '.mcp.json': { mcpServers: { one: { command: 'x' } } }, 'extra/mcp.json': { mcpServers: { one: { command: 'z' }, two: { command: 'y' } } } }
  plugin(t, { ...files, [MANIFEST]: { skills: ['./more/', './single', './skills'], commands: './other/three.md', agents: ['./agents/x.md'], hooks: './extra/hooks.json', mcpServers: './extra/mcp.json' } }).has({ skills: 4, commands: 1, agents: 1, hooks: 3, mcp: 2 })
  plugin(t, { ...files, [MANIFEST]: { skills: './more', commands: ['./other', './commands/one.md'], agents: [], hooks: hooks(4), mcpServers: { one: { command: 'x' }, three: { command: 'y' } } } }).has({ skills: 3, commands: 2, hooks: 5, mcp: 2 })
  plugin(t, { ...files, [MANIFEST]: { commands: { a: { source: './other/three.md' }, b: { content: 'Do it.' }, c: { source: '../../x.md' }, d: null }, hooks: ['./hooks/hooks.json', hooks(1).hooks], mcpServers: ['./.mcp.json', './extra/mcp.json'] } }).has({ skills: 1, commands: 2, agents: 2, hooks: 2, mcp: 2 })
})

test('Codex has a manifest of its own', t => {
  const p = plugin(t, { '.codex-plugin/plugin.json': { skills: './more' }, [MANIFEST]: { skills: './single' }, 'more/a/SKILL.md': '', 'more/b/SKILL.md': '', 'single/SKILL.md': '' })
  p.has({ skills: 2 }, 'codex'); p.has({ skills: 1 }, 'claude-code')
})

test('a manifest cannot name anything outside of the plugin', t => {
  const p = plugin(t)
  for (const rel of ['skills/a/SKILL.md', 'one.md', 'hooks.json', 'mcp.json']) { const at = path.join(p.base, 'outside', rel); fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, rel === 'hooks.json' ? JSON.stringify(hooks(1)) : JSON.stringify({ mcpServers: { a: { command: 'x' } } })) }
  p.put('in/one.md')
  for (const way of [rel => `../outside/${rel}`, rel => `./in/../../outside/${rel}`, rel => path.join(p.base, 'outside', rel), rel => `..\\outside\\${rel}`, rel => `C:\\outside\\${rel}`, rel => path.join(p.root, 'in', rel)]) {
    p.put(MANIFEST, { skills: way('skills'), commands: way('one.md'), agents: [way('')], hooks: way('hooks.json'), mcpServers: way('mcp.json') })
    p.has({})
  }
  p.put(MANIFEST, { commands: './in/../in/one.md' }); p.has({}) // no way up, not even one that comes back
  for (const odd of [7, true, '', ' ', 'a\0b', [null, 7, {}], { a: 7 }]) { p.put(MANIFEST, { skills: odd, commands: odd, agents: odd, hooks: odd, mcpServers: odd }); p.has({}) }
})

test('a link counts when it stays inside, and not when it leads out', t => {
  const p = plugin(t, { 'shared/a/SKILL.md': '', 'shared/one.md': '' }), out = path.join(p.base, 'outside')
  fs.mkdirSync(path.join(out, 'b'), { recursive: true }); fs.writeFileSync(path.join(out, 'b/SKILL.md'), ''); fs.writeFileSync(path.join(out, 'two.md'), ''); fs.writeFileSync(path.join(out, 'hooks.json'), JSON.stringify(hooks(1))); fs.writeFileSync(path.join(out, 'mcp.json'), '{"mcpServers":{"a":{"command":"x"}}}')
  p.link('../shared/a', 'skills/a'); p.link(path.join(p.root, 'shared/a'), 'skills/again'); p.link(path.join(out, 'b'), 'skills/b'); p.link(path.join(out, 'b/SKILL.md'), 'skills/c/SKILL.md')
  p.link('../shared/one.md', 'commands/one.md'); p.link('../../outside/two.md', 'commands/two.md'); p.link(out, 'commands/all'); p.link(out, 'agents')
  p.link(path.join(out, 'hooks.json'), 'hooks/hooks.json'); p.link('../outside/mcp.json', '.mcp.json'); p.link('loop', 'commands/loop'); p.link('nothing', 'commands/gone.md'); p.link('..', 'commands/up')
  p.has({ skills: 1, commands: 1 }) // up leads to the plugin itself, where shared/one.md is found again and shared/a/SKILL.md is too deep
  const beside = path.join(p.base, 'plugin-two'); fs.mkdirSync(beside); fs.writeFileSync(path.join(beside, 'x.md'), '')
  const q = plugin(t); q.link(path.join(beside, 'x.md'), 'commands/x.md'); q.has({}) // its name only starts the same
})

test('nothing that may hold a key is looked at, by any of its names', t => {
  const server = '{"mcpServers":{"a":{"command":"x"}}}', p = plugin(t, { '.env': server, '.api-token': server, 'credentials.json': server, 'my-secrets.json': server, '.vault-secret/mcp.json': server, 'plain.json': server, '.auth/plain.json': server })
  for (const target of ['.env', '.api-token', 'credentials.json', 'my-secrets.json', '.vault-secret/mcp.json', '.auth/plain.json']) {
    p.link(target, '.mcp.json'); p.has({})
    p.link(target, 'step'); fs.rmSync(path.join(p.root, '.mcp.json')); p.link('step', '.mcp.json'); p.has({}) // two links away
    fs.rmSync(path.join(p.root, '.mcp.json')); fs.rmSync(path.join(p.root, 'step'))
    p.put(MANIFEST, { mcpServers: './' + target, hooks: './' + target }); p.has({}); p.put(MANIFEST, {})
  }
  p.link('plain.json', '.session-token'); p.link('.session-token', '.mcp.json'); p.has({}) // a harmless file, reached through a private name
  fs.rmSync(path.join(p.root, '.mcp.json')); p.link('plain.json', '.mcp.json'); p.has({ mcp: 1 })
  p.link('../../.env', 'skills/a/SKILL.md'); p.link('../.env', 'commands/env.md'); p.put('skills/secret-scanner/SKILL.md'); p.put('commands/rotate-secrets.md')
  p.has({ skills: 1, commands: 1, mcp: 1 }) // about secrets is not the same as a secret
})

test('a private folder on the way of a link is as good as a private file', t => {
  const server = '{"mcpServers":{"a":{"command":"x"}}}', p = plugin(t, { 'plain/a.json': server, 'plain/SKILL.md': '', 'plain/deep/b.md': '' }), opened = [], open = fs.openSync
  t.mock.method(fs, 'openSync', (file, ...rest) => { opened.push(String(file)); return open(file, ...rest) })
  p.link('plain', '.session-token'); p.link('.session-token', 'alias'); p.link('alias', 'further')
  for (const target of ['alias/a.json', './further/../alias/a.json', path.join(p.root, 'alias/a.json'), '.session-token/a.json', '.session-token/../plain/a.json', '../plugin/further/deep/../a.json']) {
    p.link(target, '.mcp.json'); p.has({}); assert.deepEqual(opened, [], target); fs.rmSync(path.join(p.root, '.mcp.json'))
  }
  p.link('../../alias', 'skills/a'); p.link('../alias/SKILL.md', 'commands/x.md'); p.link('further/deep', 'agents'); p.has({})
  p.link('plain', 'open'); p.link('open/a.json', '.mcp.json'); p.has({ mcp: 1 }); assert.deepEqual(opened, [path.join(p.root, 'plain/a.json')])
  p.link('.', '.my-secret'); fs.symlinkSync(path.join(p.root, '.my-secret/plain'), path.join(p.base, 'linked')); assert.equal(pluginContents(path.join(p.base, 'linked')), null) // the plugin itself, too
})

test('a pipe is never waited for', t => {
  const p = plugin(t, { 'skills/a/x': '', 'commands/x': '', 'hooks/x': '' })
  for (const rel of ['skills/a/SKILL.md', 'commands/a.md', 'hooks/hooks.json', '.mcp.json', 'plugin.json']) if (spawnSync('mkfifo', [path.join(p.root, rel)]).status !== 0) return t.skip('mkfifo unavailable')
  p.link('../plugin.json', MANIFEST)
  p.has({})
})

test('there is a limit to names in a folder, and to folders in folders', t => {
  const p = plugin(t, { 'agents/a.md': '', 'agents/1/b.md': '', 'agents/1/2/c.md': '', 'agents/1/2/3/d.md': '' })
  for (let i = 0; i < MAX_ENTRIES + 5; i++) p.put(`commands/${i}.md`)
  p.has({ commands: MAX_ENTRIES, agents: 3 })
})

test('a manifest that names the same things over and over does not keep anybody waiting', t => {
  const p = plugin(t, { 'commands/a.md': '' })
  for (let i = 0; i < 300; i++) p.put(`x/${i}.txt`)
  const often = Array(1e5).fill('./x'), began = performance.now()
  p.put(MANIFEST, { skills: often }); pluginContents(p.root)
  p.put(MANIFEST, { skills: Array(1e5).fill('.'), commands: often, hooks: Array(1e5).fill('./x/1.txt') }); pluginContents(p.root)
  assert.ok(performance.now() - began < 5000)
})

test('JSON that is broken or over 1 MB counts for nothing, and the rest still counts', t => {
  const p = plugin(t, { 'skills/a/SKILL.md': '', 'commands/one.md': '' }), server = pad => JSON.stringify({ mcpServers: { a: { command: 'x' } }, pad })
  for (const bad of ['', '{', '[]', 'null', '7', '{"hooks":7,"mcpServers":[]}', '{"hooks":{"Stop":[null,{"hooks":"x"},{"hooks":[null,7]}]}}']) { for (const rel of [MANIFEST, 'hooks/hooks.json', '.mcp.json']) p.put(rel, bad); p.has({ skills: 1, commands: 1 }) }
  p.put(MANIFEST, {}); const room = MAX_JSON_BYTES - server('').length
  p.put('.mcp.json', server('x'.repeat(room))); p.has({ skills: 1, commands: 1, mcp: 1 })
  p.put('.mcp.json', server('x'.repeat(room + 1))); p.has({ skills: 1, commands: 1 })
})

test('it gives numbers and nothing else, and null for what is not a folder', t => {
  const p = plugin(t, { 'skills/canary-name/SKILL.md': 'canary', '.mcp.json': { mcpServers: { canary: { command: 'canary', env: { CANARY: 'canary' } } } }, 'hooks/hooks.json': { hooks: { Stop: [{ hooks: [{ command: 'canary' }] }] } } })
  const got = pluginContents(p.root)
  assert.deepEqual(Object.keys(got), Object.keys(NONE)); assert.ok(Object.values(got).every(Number.isInteger)); assert.ok(!/canary/i.test(JSON.stringify(got)))
  assert.equal(pluginContents(path.join(p.base, 'none')), null); assert.equal(pluginContents(p.put('file')), null)
  fs.mkdirSync(path.join(p.base, '.ssh/x'), { recursive: true }); assert.equal(pluginContents(path.join(p.base, '.ssh/x')), null)
})

test('a Codex plugin is found when there is one version of it', t => {
  const { base } = plugin(t), at = (...parts) => path.join(base, 'plugins/cache', ...parts), root = (...names) => codexPluginRoot(base, ...names)
  fs.mkdirSync(at('market/one/1.0.0'), { recursive: true }); fs.writeFileSync(at('market/one/.DS_Store'), ''); fs.mkdirSync(at('market/two/1.0.0'), { recursive: true }); fs.mkdirSync(at('market/two/2.0.0')); fs.mkdirSync(at('market/out'))
  fs.symlinkSync(base, at('market/out/1.0.0'))
  assert.equal(root('market', 'one'), at('market/one/1.0.0'))
  for (const names of [['market', 'two'], ['market', 'out'], ['market', 'none'], [null, 'one'], ['market', '..'], ['..', 'cache'], ['market/one', '1.0.0'], ['market', 'one/1.0.0'], ['', 'one'], ['market', '']]) assert.equal(root(...names), null, names.join())
})
