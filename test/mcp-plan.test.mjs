// What turning an MCP server on or off would change, when it is refused, and that undoing it gives every byte back. Every HOME here is made up and temporary.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { applyChanges, changedText, inspectUndo, isToml, tomlSwitch, undoRecord } from '../src/changes.mjs'
import { planMcp } from '../src/mcp-plan.mjs'
import { readMcp } from '../src/mcp.mjs'

const CLI = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
const ENV = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR', 'HOME']
const SECRET = 'made-up-' + 'Zq7'.repeat(9)
const json = v => JSON.stringify(v, null, 2) + '\n'
const npx = { command: 'npx', args: ['--token', SECRET], env: { API_KEY: SECRET } }
const AGENTS = { '.codex': 'codex', '.cursor': 'cursor', '.config': 'opencode', '.gemini': 'antigravity', '.pi': 'pi' }

function lab(t, files = {}) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-mcp-plan-'))), home = path.join(top, 'home'), root = path.join(home, 'work/app'), at = rel => path.join(home, rel)
  const saved = Object.fromEntries(ENV.map(k => [k, process.env[k]]))
  for (const k of ENV) delete process.env[k]
  process.env.HOME = home
  t.after(() => { for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] } fs.rmSync(top, { recursive: true, force: true }) })
  const put = (rel, body) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), typeof body === 'string' ? body : json(body)) }
  const link = (to, rel) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.symlinkSync(to, at(rel)) }
  fs.mkdirSync(root, { recursive: true })
  execFileSync('git', ['-C', root, 'init', '-q'])
  for (const [rel, body] of Object.entries(files)) put(rel, body)
  const read = rel => { try { return fs.readFileSync(at(rel), 'utf8') } catch { return null } }
  const tree = () => fs.readdirSync(home, { recursive: true }).filter(f => !f.includes('.git/')).sort().map(f => { const s = fs.lstatSync(at(f)); return `${f} ${s.mode} ${s.isSymbolicLink() ? fs.readlinkSync(at(f)) : s.isFile() ? fs.readFileSync(at(f), 'latin1') : ''}` })
  const request = (action, rel, name = 'docs', more = {}) => ({ action, agent: AGENTS[rel.split('/')[0]] ?? 'claude-code', scope: rel.startsWith('work/') ? 'repo' : 'global', name, file: at(rel), ...more })
  const where = { home, cwd: root }
  const plan = (...args) => planMcp(request(...args), where)
  const isOn = (rel, name = 'docs') => readMcp({ home, root }).rows.find(r => r.file === at(rel) && r.name === name)?.enabled
  const apply = p => { assert.equal(p.ok, true, p.why); const r = applyChanges(p, { homeDir: home }); assert.equal(r.ok, true, r.why); return r }
  const undo = r => undoRecord(r.id, { homeDir: home })
  /** Planned without writing, applied, looked at, and undone to the last byte. */
  const does = (look, action, rel, name = 'docs', more) => {
    const before = tree(), p = plan(action, rel, name, more)
    assert.equal(p.ok, true, p.why); assert.deepEqual(tree(), before, 'a plan writes nothing')
    assert.equal(isOn(rel, name), action === 'off')
    const r = apply(p)
    assert.equal(isOn(rel, name), action === 'on'); look?.(p)
    assert.equal(undo(r).ok, true); assert.deepEqual(tree(), before, 'undone to the last byte')
    return p
  }
  const refused = (file, why, ...args) => {
    const before = tree(), p = plan(...args)
    assert.equal(p.ok, false, JSON.stringify(p)); assert.match(p.why, why); assert.equal(p.file, file && at(file)); assert.deepEqual(tree(), before)
    assert.ok(!JSON.stringify(p).includes(SECRET))
    return p
  }
  return { home, root, at, put, link, read, tree, plan, request, where, isOn, apply, undo, does, refused }
}
const kinds = p => p.notes.map(n => n.kind)
const LOCAL = 'work/app/.claude/settings.local.json', SHARED = 'work/app/.claude/settings.json', MCP = 'work/app/.mcp.json', ABOVE = 'work/.mcp.json'

// ---- Claude Code ----
test('Claude Code: a server from .mcp.json goes off and on by its name in settings.local.json, and the shared files stay', t => {
  const l = lab(t, { [MCP]: { mcpServers: { docs: npx, other: npx } } }), shared = l.read(MCP)
  const p = l.does(() => { assert.deepEqual(JSON.parse(l.read(LOCAL)), { disabledMcpjsonServers: ['docs'] }); assert.equal(l.read(MCP), shared); assert.equal(l.isOn(MCP, 'other'), true) }, 'off', MCP)
  assert.deepEqual(kinds(p), ['untracked']); assert.equal(l.read(LOCAL), null)
  l.put(LOCAL, { env: { A: SECRET }, disabledMcpjsonServers: ['other'] })
  const more = l.does(() => assert.deepEqual(JSON.parse(l.read(LOCAL)).disabledMcpjsonServers, ['other', 'docs']), 'off', MCP)
  assert.deepEqual(kinds(more), ['private']); assert.ok(!JSON.stringify(more).includes(SECRET))
  l.does(() => assert.equal('disabledMcpjsonServers' in JSON.parse(l.read(LOCAL)), false), 'on', MCP, 'other')
  l.put(LOCAL, { disabledMcpjsonServers: ['docs', 'other', 'docs'] })
  l.does(() => assert.deepEqual(JSON.parse(l.read(LOCAL)).disabledMcpjsonServers, ['other']), 'on', MCP)
  l.refused(null, /off already/, 'off', MCP)
})

test('Claude Code: a server from a parent folder is switched in the project, and one with the same name is named', t => {
  const l = lab(t, { [ABOVE]: { mcpServers: { docs: npx } } }), above = l.read(ABOVE)
  l.does(() => { assert.equal(l.read(ABOVE), above); assert.deepEqual(JSON.parse(l.read(LOCAL)).disabledMcpjsonServers, ['docs']) }, 'off', ABOVE, 'docs', { inherited: true })
  l.refused(ABOVE, /does not list/, 'off', ABOVE, 'docs', { inherited: false })
  l.put(LOCAL, { disabledMcpjsonServers: ['docs'] }); l.does(null, 'on', ABOVE)
  l.put(LOCAL, {}); l.put(MCP, { mcpServers: { docs: npx } })
  assert.deepEqual(l.plan('off', MCP).notes.find(n => n.kind === 'same-name').paths, ['~/work/.mcp.json'])
})

test('Claude Code: what a shared file turns off cannot be turned on here', t => {
  const l = lab(t, { [MCP]: { mcpServers: { docs: npx } }, [SHARED]: { disabledMcpjsonServers: ['docs'] } })
  l.refused(SHARED, /off too/, 'on', MCP)
  l.put(LOCAL, { disabledMcpjsonServers: ['docs'] }); l.refused(SHARED, /no effect/, 'on', MCP)
  l.put(SHARED, {}); l.put('.claude/settings.json', { disabledMcpjsonServers: ['docs'] }); l.refused('.claude/settings.json', /off too/, 'on', MCP)
})

test('Claude Code: settings that are really a shared file, or make no sense, are refused', t => {
  const l = lab(t, { [MCP]: { mcpServers: { docs: npx } }, [SHARED]: {} })
  l.link('settings.json', LOCAL); l.refused(LOCAL, /everyone in this project shares/, 'off', MCP)
  fs.unlinkSync(l.at(LOCAL)); l.link('../.mcp.json', LOCAL); l.refused(LOCAL, /everyone in this project shares/, 'off', MCP)
  fs.unlinkSync(l.at(LOCAL))
  for (const [body, why] of [['{ "a": ', /not valid JSON/], [{ disabledMcpjsonServers: 'docs' }, /list of names/], [{ disabledMcpjsonServers: [1] }, /list of names/]]) { l.put(LOCAL, body); l.refused(LOCAL, why, 'off', MCP) }
  fs.unlinkSync(l.at(LOCAL)); l.put('keys/.credentials.json', { disabledMcpjsonServers: [] }); l.link(l.at('keys/.credentials.json'), LOCAL); l.refused(LOCAL, /cannot be read/, 'off', MCP)
})

test('Claude Code: settings that are a .mcp.json above the project, or the same file somewhere else, are refused', t => {
  const l = lab(t, { [ABOVE]: { mcpServers: { above: npx } }, [MCP]: { mcpServers: { docs: npx } }, 'elsewhere/one.json': { mcpServers: { above: npx } }, 'elsewhere/two.json': { mcpServers: { docs: npx } } })
  const turns = (to, ...files) => { for (const f of files) { fs.rmSync(l.at(f), { force: true }); l.link(l.at(to), f) } }
  l.link('../../.mcp.json', LOCAL); l.refused(LOCAL, /same file as ~\/work\/\.mcp\.json/, 'off', MCP)
  turns('elsewhere/one.json', ABOVE, LOCAL); l.refused(LOCAL, /same file as ~\/work\/\.mcp\.json/, 'off', MCP)
  turns('elsewhere/two.json', MCP, LOCAL); l.refused(LOCAL, /same file as ~\/work\/app\/\.mcp\.json/, 'off', MCP)
  fs.unlinkSync(l.at(LOCAL)); l.put('elsewhere/own.json', {}); l.link(l.at('elsewhere/own.json'), LOCAL); l.does(null, 'off', MCP) // one of its own may be anywhere
})

test('Claude Code: a server from any other file has no switch', t => {
  const l = lab(t), files = ['.claude.json', '.claude/settings.json', SHARED, LOCAL]
  for (const f of files) { l.put(f, { mcpServers: { docs: npx } }); for (const action of ['off', 'on']) l.refused(f, /only turn servers from a \.mcp\.json/, action, f) }
  l.put('.claude.json', { projects: { [l.root]: { mcpServers: { own: npx } } } })
  l.refused('.claude.json', /only turn servers/, 'off', '.claude.json', 'own', { scope: 'repo' })
})

test('Claude Code: in a worktree the settings of the main folder count too, and in a subfolder of one nothing is changed', t => {
  const l = lab(t, { [MCP]: { mcpServers: { docs: npx } } }), git = (...a) => execFileSync('git', ['-C', l.root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { stdio: 'ignore' })
  git('add', '.'); git('commit', '-qm', 'x'); git('worktree', 'add', '-q', '-b', 'w', l.at('work/tree'))
  const file = l.at('work/tree/.mcp.json'), ask = (action, cwd) => planMcp({ ...l.request(action, MCP), file }, { home: l.home, cwd: l.at(cwd) })
  assert.ok(kinds(ask('off', 'work/tree')).includes('this-worktree')); assert.ok(kinds(l.plan('off', MCP)).includes('all-worktrees'))
  fs.mkdirSync(l.at('work/tree/sub')); assert.match(ask('off', 'work/tree/sub').why, /subfolder of a worktree/)
  l.put(LOCAL, { disabledMcpjsonServers: ['docs'] }); l.put('work/tree/.claude/settings.local.json', { disabledMcpjsonServers: ['docs'] })
  assert.equal(ask('on', 'work/tree').file, l.at(LOCAL))
})

// ---- Codex ----
const TOML = '.codex/config.toml'
test('Codex: enabled goes into the table of the server and out again, with comments, CRLF and quoted names', t => {
  const l = lab(t)
  for (const eol of ['\n', '\r\n']) for (const [header, name] of [['[mcp_servers.docs]', 'docs'], ['[mcp_servers."my.server"] # mine', 'my.server'], ["[mcp_servers.'my.server']", 'my.server']]) {
    const text = ['\uFEFF# top', 'model = "x" # note', '', header, '# about it', 'command = "npx"', 'note = """', '[mcp_servers.fake]', 'enabled = false', '"""', '', '[mcp_servers.next]', 'command = "y"', 'enabled = false # off', ''].join(eol)
    l.put(TOML, text)
    l.does(p => { assert.equal(l.read(TOML), text.replace(header, `${header}${eol}enabled = false`)); assert.equal(p.changes[0].via, 'toml-bool') }, 'off', TOML, name)
    l.does(() => assert.equal(l.read(TOML), text.replace('enabled = false # off', '# off')), 'on', TOML, 'next')
    l.apply(l.plan('off', TOML, name)); l.apply(l.plan('on', TOML, name)); assert.equal(l.read(TOML), text, 'off and on again is as it was')
  }
  l.put(TOML, '[mcp_servers.docs]\nenabled = true # note\ncommand = "x"'); l.does(() => assert.equal(l.read(TOML), '[mcp_servers.docs]\nenabled = false # note\ncommand = "x"'), 'off', TOML)
  l.put(TOML, '[mcp_servers.docs]\ncommand = "x"\nenabled = false'); l.does(() => assert.equal(l.read(TOML), '[mcp_servers.docs]\ncommand = "x"'), 'on', TOML)
  l.put(TOML, '[mcp_servers.docs]\n  command = "x"\n[mcp_servers.docs.env]\nenabled = "no"\n'); l.does(() => assert.match(l.read(TOML), /^\[mcp_servers\.docs\]\n {2}enabled = false\n/), 'off', TOML)
})

test('Codex: after an edit by somebody else only the switch goes back, unless the edit was about it', t => {
  const l = lab(t, { [TOML]: '[mcp_servers.docs]\ncommand = "x"\n' }), r = l.apply(l.plan('off', TOML))
  l.put(TOML, '# new\n' + l.read(TOML) + '[mcp_servers.more]\ncommand = "y"\n')
  assert.equal(inspectUndo(r.id, { homeDir: l.home }).rows[0].state, 'spot'); assert.equal(l.undo(r).ok, true)
  assert.equal(l.read(TOML), '# new\n[mcp_servers.docs]\ncommand = "x"\n[mcp_servers.more]\ncommand = "y"\n')
  const again = l.apply(l.plan('off', TOML)); l.put(TOML, l.read(TOML).replace('enabled = false', 'enabled = true'))
  assert.match(l.undo(again).why, /same place/)
  l.put(TOML, 'model = "x"\n'); assert.equal(l.undo(again).ok, false); assert.equal(l.read(TOML), 'model = "x"\n')
})

test('Codex: project files, links to them and files that are not clear are refused', t => {
  const l = lab(t), own = 'work/app/.codex/config.toml', body = `[mcp_servers.docs]\ncommand = "x"\nenv = { A = "${SECRET}" }\n`
  l.put(own, body); l.refused(own, /shared by everyone/, 'off', own, 'docs', { agent: 'codex' })
  l.link(l.at(own), TOML); l.refused(TOML, /same file as ~\/work\/app/, 'off', TOML); fs.unlinkSync(l.at(TOML))
  for (const [text, action, why] of [
    [body + 'oops oops\n', 'off', /cannot read/], [body + 'enabled = true\nenabled = true\n', 'off', /cannot read/], [body + 'enabled = false\ndisabled = true\n', 'on', /"disabled"/],
    [body + 'enabled = "yes"\n', 'off', /something else than true or false/], ['[mcp_servers.docs.env]\nA = "b"\n', 'off', /does not have this table/],
  ]) { l.put(TOML, text); l.refused(TOML, why, action, TOML) }
  fs.unlinkSync(l.at(TOML)); l.put('dotfiles/codex.toml', body); l.link(l.at('dotfiles/codex.toml'), TOML)
  l.does(() => assert.ok(fs.lstatSync(l.at(TOML)).isSymbolicLink()), 'off', TOML)
})

test('toml-bool: reads and writes one switch, and never one in a comment, a string or another table', () => {
  const c = { via: 'toml-bool', header: '[a."b.c"]', key: 'on' }, set = (text, after) => changedText(text, { ...c, after })
  assert.equal(tomlSwitch('on = true\n[a."b.c"]\n# on = true\nx = """\non = true\n"""\n[z]\non = true\n', c), undefined)
  assert.equal(tomlSwitch("[a.'b.c']\n\"on\" = false", c), false)
  for (const bad of ['[z]\n', '[a."b.c"]\non = 1\n', '[a."b.c"]\non.x = true\n', '[a."b.c"]\non = true\non = true\n', '[a."b.c"]\non = ']) assert.throws(() => tomlSwitch(bad, c))
  for (const text of ['[a."b.c"]', '[a."b.c"]\n', '[a."b.c"]\r\nx = 1\r\n', '[a."b.c"] # c\n\n[z]\n']) for (const v of [true, false]) { const next = set(text, v); assert.ok(isToml(next)); assert.equal(tomlSwitch(next, c), v); assert.equal(set(next, undefined), text) }
})

test('mamemop backup --restore takes a toml-bool change back too', t => {
  const l = lab(t, { [TOML]: '[mcp_servers.docs]\ncommand = "x"\n' }), before = l.read(TOML), r = l.apply(l.plan('off', TOML))
  execFileSync(process.execPath, [CLI, 'backup', '--restore', r.id, '--apply'], { cwd: l.root, env: { HOME: l.home, TMPDIR: l.home, PATH: '/usr/bin:/bin', NO_COLOR: '1' } })
  assert.equal(l.read(TOML), before)
})

// ---- OpenCode ----
const OPEN = '.config/opencode/opencode.jsonc'
test('OpenCode: every place of a server, with its comments', t => {
  const l = lab(t), def = `{ "type": "local", "command": ["npx"], /* keep */ "environment": { "A": "${SECRET}" }, }`
  for (const [text, at] of [
    [`{\n  // mine\n  "mcp": {\n    "docs": ${def}, // end\n  },\n}\n`, ['mcp', 'docs', 'enabled']],
    [`{\n  // mine\n  "mcp": { "servers": {\n    "docs": ${def}, // end\n  } },\n}\n`, ['mcp', 'servers', 'docs', 'disabled']], // the docs of version 2: "disabled", not "enabled"
    [`{\n  // mine\n  "mcpServers": {\n    "docs": ${def}, // end\n  },\n}\n`, ['mcpServers', 'docs', 'enabled']],
  ]) {
    l.put(OPEN, text)
    const p = l.does(p => { assert.deepEqual(p.changes[0].path, at); for (const c of ['// mine', '/* keep */', '// end']) assert.ok(l.read(OPEN).includes(c)) }, 'off', OPEN)
    assert.ok(kinds(p).includes('private')); assert.ok(!JSON.stringify(p).includes(SECRET))
    l.apply(p); l.does(null, 'on', OPEN); l.apply(l.plan('on', OPEN)); assert.equal(l.isOn(OPEN), true)
  }
  for (const f of ['.config/opencode/opencode.json', '.config/opencode/cli.json']) { l.put(f, { mcp: { one: { type: 'local', command: ['x'] } } }); l.does(null, 'off', f, 'one') }
})

test('OpenCode: a switch by hand, one that stands alone, and what is not clear', t => {
  const l = lab(t), local = { type: 'local', command: ['x'] }
  l.put(OPEN, { mcp: { docs: { ...local, disabled: true } } }); l.does(() => assert.deepEqual(JSON.parse(l.read(OPEN)).mcp.docs, local), 'on', OPEN)
  l.put(OPEN, { mcp: { docs: { ...local, disabled: true, enabled: false } } }); l.does(() => assert.deepEqual(JSON.parse(l.read(OPEN)).mcp.docs, local), 'on', OPEN)
  l.put(OPEN, { mcp: { docs: { enabled: false } } }); l.does(() => assert.deepEqual(JSON.parse(l.read(OPEN)).mcp.docs, { enabled: true }), 'on', OPEN)
  l.put(OPEN, { mcp: { docs: { ...local, enabled: 'no' } } }); l.refused(OPEN, /something else than true or false/, 'off', OPEN)
  for (const doc of [{ mcp: { docs: local, servers: { docs: local } } }, { mcp: { docs: local }, mcpServers: { docs: npx } }]) { l.put(OPEN, doc); l.refused(OPEN, /more than one place/, 'off', OPEN) }
  l.put(OPEN, '{ "mcp": '); l.refused(OPEN, /does not list/, 'off', OPEN)
})

test('OpenCode: project files and links to them are refused, and a project that has it on is named', t => {
  const l = lab(t), doc = { mcp: { docs: { type: 'local', command: ['x'] } } }
  for (const f of ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc']) { l.put(`work/app/${f}`, doc); l.refused(`work/app/${f}`, /shared by everyone/, 'off', `work/app/${f}`, 'docs', { agent: 'opencode' }); fs.unlinkSync(l.at(`work/app/${f}`)) }
  l.put('work/app/opencode.json', doc); l.link(l.at('work/app/opencode.json'), OPEN); l.refused(OPEN, /same file as/, 'off', OPEN); fs.unlinkSync(l.at(OPEN))
  l.put(OPEN, doc); assert.deepEqual(l.plan('off', OPEN).notes.find(n => n.kind === 'stays-elsewhere').paths, ['~/work/app/opencode.json'])
})

// ---- Cursor, Antigravity and Pi ----
const PLAIN = [['.cursor/mcp.json', 'disabled', '.cursor/mcp.json'], ['.gemini/config/mcp_config.json', 'disabled', '.agents/mcp_config.json'], ['.gemini/antigravity/mcp_config.json', 'disabled', '.agents/mcp_config.json'], ['.gemini/settings.json', 'disabled', '.agents/mcp_config.json'], ['.pi/agent/mcp.json', 'enabled', '.pi/mcp.json']]
for (const [file, key, shared] of PLAIN) test(`${file}: "${key}" turns a server off and on, and the project's own file is refused`, t => {
  const l = lab(t, { [file]: { mcpServers: { docs: npx, other: npx } } }), off = key === 'disabled', entry = () => JSON.parse(l.read(file)).mcpServers.docs
  const p = l.does(() => { assert.deepEqual(entry(), { ...npx, [key]: off }); assert.equal(l.isOn(file, 'other'), true) }, 'off', file)
  assert.ok(kinds(p).includes('private')); assert.ok(!JSON.stringify(p).includes(SECRET))
  const before = l.read(file); l.apply(p); l.does(() => assert.deepEqual(entry(), npx), 'on', file); l.apply(l.plan('on', file)); assert.equal(l.read(file), before)
  for (const by of [{ enabled: false }, { disabled: true }, { enabled: false, disabled: true }]) { l.put(file, { mcpServers: { docs: { ...npx, ...by } } }); l.does(() => assert.deepEqual(entry(), npx), 'on', file) }
  const own = `work/app/${shared}`, agent = l.request('off', file).agent
  l.put(own, { mcpServers: { docs: npx } }); l.refused(own, /shared by everyone/, 'off', own, 'docs', { agent })
  fs.unlinkSync(l.at(file)); l.link(l.at(own), file); l.refused(file, /same file as/, 'off', file)
  fs.unlinkSync(l.at(file)); l.put('work/app/notes/mcp.json', { mcpServers: { docs: npx } }); l.link(l.at('work/app/notes/mcp.json'), file); l.refused(file, /part of this project/, 'off', file)
})

test('.gemini/settings.json can have comments, and the other files cannot', t => {
  const l = lab(t, { '.gemini/settings.json': '{\n  // mine\n  "mcpServers": {\n    "docs": { "command": "x" }, // end\n  },\n}\n', '.cursor/mcp.json': '{ // mine\n  "mcpServers": { "docs": { "command": "x" } } }\n' })
  l.does(() => assert.match(l.read('.gemini/settings.json'), /\/\/ mine[\s\S]*"disabled": true[\s\S]*\/\/ end/), 'off', '.gemini/settings.json')
  l.refused('.cursor/mcp.json', /does not list/, 'off', '.cursor/mcp.json')
})

test('a file for all projects that is a .mcp.json above the project is refused', t => {
  const l = lab(t, { [ABOVE]: { mcpServers: { docs: npx } } }), f = '.cursor/mcp.json'
  l.link(l.at(ABOVE), f); l.refused(f, /same file as ~\/work\/\.mcp\.json/, 'off', f)
  fs.unlinkSync(l.at(f)); fs.renameSync(l.at(ABOVE), l.at('one.json')); for (const at of [f, ABOVE]) l.link(l.at('one.json'), at)
  l.refused(f, /same file as ~\/work\/\.mcp\.json/, 'off', f)
})

test('undo never makes a server again that was deleted after the change', t => {
  const l = lab(t)
  for (const [f, by, put] of [['.cursor/mcp.json', { disabled: true }, mcp => ({ mcpServers: mcp })], ['.pi/agent/mcp.json', { enabled: false }, mcp => ({ mcpServers: mcp })], [OPEN, { enabled: false, disabled: true }, mcp => ({ mcp })]]) {
    const other = { command: 'y' }
    l.put(f, put({ docs: { type: 'local', command: 'x', ...by }, other })); const r = l.apply(l.plan('on', f))
    l.put(f, put({ other })); const edited = l.read(f)
    assert.equal(inspectUndo(r.id, { homeDir: l.home }).rows[0].state, 'blocked')
    const back = l.undo(r); assert.equal(back.ok, false); assert.match(back.why, /not there any more/); assert.equal(l.read(f), edited)
    l.put(f, put({ docs: { type: 'local', command: 'new' }, other })); assert.equal(l.undo(r).ok, true); assert.equal(l.isOn(f), false) // still there, only edited
  }
})

// ---- safety ----
test('nothing is read that a link reaches through a file with sign-ins, and no folder is looked into', t => {
  const l = lab(t, { [MCP]: { mcpServers: { docs: npx } }, 'keys/store.json': { token: SECRET }, '.claude/settings.json/inside.json': { token: SECRET } }), opened = []
  l.link('store.json', 'keys/auth.json'); l.link(l.at('keys/auth.json'), SHARED)
  for (const how of ['readFileSync', 'openSync']) { const real = fs[how]; t.mock.method(fs, how, (p, ...more) => { opened.push(String(p)); return real(p, ...more) }) }
  const p = l.plan('off', MCP)
  assert.equal(p.ok, true, p.why); assert.ok(opened.includes(l.at(MCP)), 'the files that are read are seen here')
  assert.deepEqual(opened.filter(f => /store\.json|auth\.json|inside\.json/.test(f) || f === l.at(SHARED)), [])
  assert.deepEqual(p.seen[2].filter(([, state]) => ['closed', 'folder'].includes(state)), [[l.at(SHARED), 'closed'], [l.at('.claude/settings.json'), 'folder']])
})

test('a link to a file with sign-ins is never opened', t => {
  const l = lab(t, { '.codex/auth.json': { mcpServers: { docs: npx } } })
  l.link(l.at('.codex/auth.json'), '.cursor/mcp.json'); l.refused('.cursor/mcp.json', /cannot be read/, 'off', '.cursor/mcp.json')
})

test('an edit between the preview and the confirmation stops the change', t => {
  const l = lab(t, { '.cursor/mcp.json': { mcpServers: { docs: npx } } }), f = '.cursor/mcp.json', p = l.plan('off', f), again = () => { const now = l.plan('off', f); return now.ok ? now : null }
  l.put(f, { mcpServers: { docs: npx, more: npx } }); const edited = l.read(f)
  const moved = applyChanges(again, { homeDir: l.home, expect: p.seen })
  assert.equal(moved.moved, true); assert.equal(l.read(f), edited)
  assert.equal(applyChanges(again, { homeDir: l.home, expect: moved.plan.seen }).ok, true); assert.equal(l.isOn(f), false)
  l.put(MCP, { mcpServers: { docs: npx } }); const shared = l.plan('off', MCP); l.put(SHARED, {})
  assert.equal(applyChanges(() => l.plan('off', MCP), { homeDir: l.home, expect: shared.seen }).moved, true) // a file that was only read counts too
})

test('the undo copy is for this user only, and its private values are announced', t => {
  const l = lab(t, { '.cursor/mcp.json': { mcpServers: { docs: npx } }, '.pi/agent/mcp.json': { mcpServers: { docs: { command: 'x' } } } })
  const p = l.plan('off', '.cursor/mcp.json'), r = l.apply(p)
  assert.deepEqual(p.notes, [{ kind: 'private', file: '~/.cursor/mcp.json' }]); assert.deepEqual(l.plan('off', '.pi/agent/mcp.json').notes, [{ kind: 'private', file: '~/.pi/agent/mcp.json', maybe: true }])
  assert.equal(fs.statSync(r.dir).mode & 0o777, 0o700)
  for (const f of fs.readdirSync(path.join(r.dir, 'data'))) assert.equal(fs.statSync(path.join(r.dir, 'data', f)).mode & 0o777, 0o600)
  assert.ok(!fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8').includes(SECRET))
})

test('the home folder is no project, and a server that is gone is refused', t => {
  const l = lab(t, { '.mcp.json': { mcpServers: { docs: npx } }, '.cursor/mcp.json': { mcpServers: { docs: npx } } })
  const at = { home: l.home, cwd: l.home }, ask = (rel, scope) => planMcp({ ...l.request('off', rel), scope }, at)
  assert.match(ask('.mcp.json', 'repo').why, /your home folder/); assert.equal(ask('.cursor/mcp.json', 'global').ok, true)
  l.refused('.cursor/mcp.json', /does not list/, 'off', '.cursor/mcp.json', 'nobody')
})
