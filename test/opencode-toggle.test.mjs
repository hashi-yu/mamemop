// Turning a skill on or off in OpenCode: what is written, when it is refused, what has to be read first, and what an undo gives back. The rules for what counts are in opencode-skills.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { applyChanges, inspectUndo, readRecords, undoRecord } from '../src/changes.mjs'
import { findProject } from '../src/collect.mjs'
import { openCodeLayers, openCodeState } from '../src/opencode-skills.mjs'
import { isQuick, planLater, planSkill, planSkills } from '../src/skill-plan.mjs'
import { BULK, TOGGLE } from '../src/tui-copy.mjs'

for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_PERMISSION']) delete process.env[name]
process.env.PATH = '/usr/bin:/bin' // no Codex
const GLOBAL = 'home/.config/opencode/opencode.json', GLOBAL_C = GLOBAL + 'c', SHARED = 'repo/opencode.json', CLAUDE = 'home/.claude/settings.json'
const KEY = 'sk-CANARY-e81b7f42', PROVIDER = { provider: { acme: { options: { apiKey: KEY } } } }

function lab(t, files = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-octoggle-'))), at = (...p) => path.join(root, ...p), home = at('home'), repo = at('repo')
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const folder = rel => fs.mkdirSync(path.dirname(at(rel)), { recursive: true })
  const write = (rel, body, mode) => { folder(rel); fs.writeFileSync(at(rel), typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n', { mode }); return at(rel) }
  const link = (target, rel) => { folder(rel); fs.symlinkSync(target, at(rel)) }
  const skill = (rel, name = path.basename(rel)) => write(`${rel}/SKILL.md`, `---\nname: ${name}\ndescription: x\n---\n`)
  const read = rel => { try { return fs.readFileSync(at(rel), 'utf8') } catch { return null } }
  fs.mkdirSync(at('home/.config/opencode'), { recursive: true }); fs.mkdirSync(repo)
  execFileSync('git', ['-C', repo, 'init', '-q'])
  for (const n of ['alpha', 'beta', 'gamma']) { skill(`home/.agents/skills/${n}`); link(`../../.agents/skills/${n}`, `home/.claude/skills/${n}`) }
  skill('home/.config/opencode/skills/mine'); skill('repo/.claude/skills/rskill'); skill('repo/.opencode/skills/local')
  for (const [rel, body] of Object.entries(files)) write(rel, body)
  const where = { home, cwd: repo }, plan = (action, folder = 'alpha', { who = 'opencode', scope = 'user', real } = {}) => planSkill({ action, scope, who, folder, real }, where)
  const reals = names => names.map(name => ({ name, real: at(name === 'mine' ? 'home/.config/opencode/skills' : 'home/.agents/skills', name) }))
  const bulk = (action, names, { who = 'opencode', scope = 'user', items = reals(names) } = {}) => planSkills({ action, scope, who, items }, where)
  const layers = () => openCodeLayers({ home, cwd: repo, project: findProject(repo) }), state = (id = 'alpha') => openCodeState(layers(), id).value
  const tree = () => ['home', 'repo'].flatMap(d => fs.readdirSync(at(d), { recursive: true }).sort().filter(f => !f.startsWith('.git')).map(f => { const p = at(d, f), s = fs.lstatSync(p); return `${d}/${f} ${s.mode} ${s.isSymbolicLink() ? fs.readlinkSync(p) : s.isFile() ? fs.readFileSync(p, 'latin1') : ''}` }))
  const apply = p => { assert.equal(p.ok, true, p.why); const r = applyChanges(p, { homeDir: home }); assert.equal(r.ok, true, r.why); return r }
  const undo = r => undoRecord(r.id, { homeDir: home })
  /** Refused with this reason, about this file, and nothing is different. No reason ever says what is in a file. */
  const refused = (p, why, file) => { assert.equal(p.ok, false, JSON.stringify(p)); assert.match(p.why, why); assert.ok(!JSON.stringify(p).includes('CANARY')); if (file !== undefined) assert.equal(p.file, file && at(file)); assert.equal(fs.existsSync(at('home/.mamemop-backups')), false); return p }
  /** Applied, looked at, and undone to the last byte. */
  const does = (p, look) => { const before = tree(), r = apply(p); look(r); const back = undo(r); assert.equal(back.ok, true, back.why); assert.deepEqual(tree(), before); return p.notes.map(n => n.kind) }
  return { root, at, home, repo, write, link, skill, read, plan, bulk, layers, state, tree, apply, undo, refused, does }
}
const v1 = skill => ({ permission: { skill } }), rule = (resource, effect, action = 'skill') => ({ action, resource, effect }), v2 = (...permissions) => ({ permissions })
const note = (p, kind) => p.notes.find(n => n.kind === kind)

// ---- what is written ----
// [name, the settings, on or off, what is there afterwards, or how the text is different]
const WRITES = [
  ['V1: a new key', { model: 'x' }, 'off', { model: 'x', ...v1({ alpha: 'deny' }) }],
  ['V1: a key beside others', v1({ '*': 'allow', beta: 'deny' }), 'off', v1({ '*': 'allow', beta: 'deny', alpha: 'deny' })],
  ['V1: allow gives way', v1({ alpha: 'allow' }), 'off', v1({ alpha: 'deny' })],
  ['V1: one word for all becomes a list', v1('allow'), 'off', v1({ '*': 'allow', alpha: 'deny' })],
  ['V1: on takes the key away', v1({ alpha: 'deny', beta: 'deny' }), 'on', v1({ beta: 'deny' })],
  ['V1: on says so when * is off', v1({ '*': 'deny' }), 'on', v1({ '*': 'deny', alpha: 'allow' })],
  ['V1: on changes the key when that is not enough', v1({ '*': 'deny', alpha: 'deny' }), 'on', v1({ '*': 'deny', alpha: 'allow' })],
  ['V1: on where one word is off for all', v1('deny'), 'on', v1({ '*': 'deny', alpha: 'allow' })],
  ['V1: on where every tool is off', { permission: { '*': 'deny' } }, 'on', { permission: { '*': 'deny', skill: { alpha: 'allow' } } }],
  ['V2: a rule at the end', v2(rule('*', 'allow')), 'off', v2(rule('*', 'allow'), rule('alpha', 'deny'))],
  ['V2: an empty list is one too', v2(), 'off', v2(rule('alpha', 'deny'))],
  ['V2: on takes the last such rule away', v2(rule('alpha', 'deny'), rule('beta', 'deny')), 'on', v2(rule('beta', 'deny'))],
  ['V2: on says so when that is not enough', v2(rule('alpha', 'deny'), rule('*', 'deny'), rule('alpha', 'deny')), 'on', v2(rule('alpha', 'deny'), rule('*', 'deny'), rule('alpha', 'deny'), rule('alpha', 'allow'))],
  ['V2: both formats in one file', { ...v1({ alpha: 'allow' }), ...v2() }, 'off', { ...v1({ alpha: 'allow' }), ...v2(rule('alpha', 'deny')) }],
]
for (const [name, before, action, after] of WRITES) test(`${name}, and back to the last byte`, t => {
  const l = lab(t, { [GLOBAL]: before }), p = l.plan(action)
  assert.equal(l.state(), action === 'off' ? 'on' : 'off')
  l.does(p, () => { assert.deepEqual(JSON.parse(l.read(GLOBAL)), after); assert.equal(JSON.stringify(JSON.parse(l.read(GLOBAL))), JSON.stringify(after)); assert.equal(l.state(), action) })
  assert.deepEqual(p.changes.map(c => [c.agent, c.file]), [['opencode', l.at(GLOBAL)]])
})
for (const [name, start] of [['V1', { model: 'x', ...v1({ '*': 'allow' }) }], ['V2', v2(rule('*', 'allow'))]]) test(`${name}: off, on, and each undone in turn`, t => {
  const l = lab(t, { [GLOBAL]: start }), first = l.read(GLOBAL), off = l.apply(l.plan('off')), text = l.read(GLOBAL)
  assert.match(l.plan('off').why, /^This skill is off already$/)
  const on = l.apply(l.plan('on'))
  assert.deepEqual([l.state(), JSON.parse(l.read(GLOBAL))], ['on', JSON.parse(first)])
  assert.equal(l.undo(on).ok, true); assert.deepEqual([l.state(), l.read(GLOBAL)], ['off', text])
  assert.equal(l.undo(off).ok, true); assert.deepEqual([l.state(), l.read(GLOBAL)], ['on', first])
})
test('comments and trailing commas stay, in both formats', t => {
  const l = lab(t, { [GLOBAL_C]: '{\n  // mine\n  "model": "x", // this one\n}\n' })
  l.does(l.plan('off'), () => assert.equal(l.read(GLOBAL_C), '{\n  // mine\n  "model": "x", // this one\n  "permission": {\n    "skill": {\n      "alpha": "deny"\n    }\n  },\n}\n'))
  l.write(GLOBAL_C, '{\n  "permissions": [\n    // all\n    { "action": "skill", "resource": "*", "effect": "allow" }, // x\n  ],\n}\n')
  l.does(l.plan('off'), () => assert.equal(l.read(GLOBAL_C), '{\n  "permissions": [\n    // all\n    { "action": "skill", "resource": "*", "effect": "allow" }, // x\n    { "action": "skill", "resource": "alpha", "effect": "deny" },\n  ],\n}\n'))
})
test('the file: .jsonc when both are there, else the one that is there, else a new .json that only you can read', t => {
  const l = lab(t), file = () => path.relative(l.root, l.plan('off').changes[0].file)
  assert.equal(file(), GLOBAL)
  l.does(l.plan('off'), () => { assert.equal(l.read(GLOBAL), '{\n  "permission": {\n    "skill": {\n      "alpha": "deny"\n    }\n  }\n}\n'); assert.equal(fs.statSync(l.at(GLOBAL)).mode & 0o777, 0o600) })
  l.write(GLOBAL_C, '{}'); assert.equal(file(), GLOBAL_C)
  l.write(GLOBAL, v1({ alpha: 'deny' })); fs.rmSync(l.at(GLOBAL_C)); assert.equal(path.relative(l.root, l.plan('on').changes[0].file), GLOBAL)
  l.write(GLOBAL_C, '{}'); l.does(l.plan('on'), () => { assert.deepEqual(JSON.parse(l.read(GLOBAL_C)), v1({ alpha: 'allow' })); assert.equal(l.state(), 'on') })
})
test('a moved folder of settings is the one that changes', t => {
  const l = lab(t); process.env.XDG_CONFIG_HOME = l.at('home/xdg'); t.after(() => { delete process.env.XDG_CONFIG_HOME })
  assert.match(l.plan('off').why, /opencode is not set up on this Mac/)
  fs.mkdirSync(l.at('home/xdg/opencode'), { recursive: true })
  l.does(l.plan('off'), () => assert.deepEqual([JSON.parse(l.read('home/xdg/opencode/opencode.json')), l.read(GLOBAL)], [v1({ alpha: 'deny' }), null]))
})
test('the folders with the skills are never touched', t => {
  const l = lab(t, { [GLOBAL]: PROVIDER }), skills = () => l.tree().filter(line => /skills/.test(line)), before = skills()
  l.apply(l.plan('off')); l.apply(l.plan('off', 'mine')); assert.deepEqual(skills(), before)
})

// ---- when it would not take effect ----
test('a stronger file that says otherwise is named, and nothing is written', t => {
  for (const [file, body, action, value] of [[SHARED, v1({ alpha: 'allow' }), 'off', 'on'], ['repo/.opencode/opencode.json', v2(rule('al*', 'deny')), 'on', 'off'], ['opencode.json', v1('deny'), 'on', 'off']]) {
    const l = lab(t, { [GLOBAL]: action === 'on' ? v1({ alpha: 'deny' }) : {}, [file]: body }), text = l.read(file)
    l.refused(l.plan(action), new RegExp(`is stronger, and has this skill ${value}\\. This change would have no effect here`), file); assert.equal(l.read(file), text)
  }
})
test('off for all projects already, and on in this one, is no "already"', t => {
  const l = lab(t, { [GLOBAL]: v1({ alpha: 'deny' }), [SHARED]: v1({ alpha: 'allow' }) })
  l.refused(l.plan('off'), /repo\/opencode\.json is stronger, and has this skill on/, SHARED)
})
test('a later rule of the same file is stronger too', t => {
  const l = lab(t, { [GLOBAL]: { permission: { skill: { alpha: 'allow' }, '*': 'allow' } } })
  l.refused(l.plan('off'), /has another rule that is stronger, and has this skill on/, GLOBAL)
})
test('V1 and V2 come to different answers: refused, unless V1 does not start with these settings anyway', t => {
  // Version 1 has one object for all files, and a key keeps the place that it got first. So "alpha" of the second file still comes before "*".
  const l = lab(t, { [GLOBAL]: v1({ alpha: 'allow', '*': 'allow' }), [GLOBAL_C]: {} })
  l.refused(l.plan('off'), /opencode\.json is stronger in version 1 of opencode, and has this skill on\. This change would have no effect there/, GLOBAL)
  l.write('repo/opencode.jsonc', v2()); l.refused(l.plan('off'), /version 1/, GLOBAL) // that is only in this project
  l.write(GLOBAL, { ...v1({ alpha: 'allow', '*': 'allow' }), ...v2() }); l.does(l.plan('off'), () => assert.equal(l.state(), 'off'))
})
test('a name that is a pattern is refused', t => {
  const l = lab(t)
  for (const name of ['a*', 'wh?t', '{env:HOME}', '__proto__']) { l.skill(`home/.agents/skills/${name}`); l.refused(l.plan('off', name), /cannot hold this folder name/, GLOBAL) }
})
test('settings that are not clear, or come from elsewhere, are not written to', t => {
  const l = lab(t)
  for (const body of [`{ "x": ${KEY} }`, `{ "a": "${KEY}", "a": 1 }`, { permission: 'deny', ...PROVIDER }, { tools: { skill: false }, ...PROVIDER }, v1({ alpha: KEY }), '[]']) { l.write(GLOBAL, body); l.refused(l.plan('off'), /It is not known what opencode does here/, GLOBAL) }
  l.write(GLOBAL, {}); l.write(SHARED, `{ ${KEY}`); l.refused(l.plan('off'), /not valid JSON/, SHARED); fs.rmSync(l.at(SHARED))
  process.env.OPENCODE_CONFIG = l.at(KEY); t.after(() => { delete process.env.OPENCODE_CONFIG }); l.refused(l.plan('off'), /OPENCODE_CONFIG is set/, null)
})
test('a pipe, a link to keys, a link to nothing, a hard link and a locked file are refused, in time and without a word of what is in them', t => {
  const cases = {
    pipe: l => execFileSync('mkfifo', [l.at(GLOBAL)]), folder: l => fs.mkdirSync(l.at(GLOBAL)),
    keys: l => { l.write('home/.env', JSON.stringify(PROVIDER)); l.link('../../.env', GLOBAL) },
    auth: l => { l.write('home/.local/share/opencode/auth.json', PROVIDER); l.link('../../.local/share/opencode/auth.json', GLOBAL_C) },
    nothing: l => l.link('gone.json', GLOBAL), hard: l => { l.write('home/other', PROVIDER); fs.linkSync(l.at('home/other'), l.at(GLOBAL)) }, locked: l => l.write(GLOBAL, PROVIDER, 0o400),
  }
  const start = Date.now()
  for (const [name, make] of Object.entries(cases)) for (const who of ['opencode', 'all']) {
    const l = lab(t); make(l); const before = name === 'pipe' ? null : l.tree()
    l.refused(l.plan('off', 'alpha', { who }), /cannot be read|link to a file that is not there|hard link|read-only/)
    l.refused(l.bulk('off', ['alpha', 'beta'], { who }), /cannot be read|link to a file that is not there|hard link|read-only/)
    if (before) assert.deepEqual(l.tree(), before)
  }
  assert.ok(Date.now() - start < 20000)
})
test('a link to another plain file is followed, and stays a link', t => {
  const l = lab(t, { 'home/dotfiles/open.json': { model: 'x' } }); l.link('../../dotfiles/open.json', GLOBAL)
  l.does(l.plan('off'), () => { assert.deepEqual(JSON.parse(l.read('home/dotfiles/open.json')), { model: 'x', ...v1({ alpha: 'deny' }) }); assert.ok(fs.lstatSync(l.at(GLOBAL)).isSymbolicLink()) })
})

// ---- projects ----
test('in a project nothing of OpenCode is changed, and the reason is given', t => {
  const l = lab(t, { [SHARED]: PROVIDER, [GLOBAL]: {} }), before = l.tree(), WHY = /which everyone in the project shares\. So this app does not change it here/
  for (const [folder, dir] of [['rskill', 'repo/.claude/skills'], ['local', 'repo/.opencode/skills']]) for (const scope of ['repo', 'user']) for (const action of ['on', 'off']) assert.equal(l.refused(l.plan(action, folder, { scope, real: l.at(dir, folder) }), WHY, null).elsewhere, undefined)
  l.refused(l.plan('off', 'local', { who: 'all', scope: 'repo', real: l.at('repo/.opencode/skills/local') }), WHY)
  l.refused(l.plan('off', 'local', { who: 'all', real: l.at('repo/.opencode/skills/local') }), WHY)
  l.refused(l.bulk('off', [], { scope: 'repo', items: [{ name: 'rskill', real: l.at('repo/.claude/skills/rskill') }] }), WHY)
  assert.equal(l.refused(l.plan('off', 'alpha', { scope: 'repo', real: l.at('home/.agents/skills/alpha') }), /is there for all projects/).elsewhere, true)
  assert.deepEqual(l.tree(), before)
})
test('in a project, all tools: only the others change, and what stays in OpenCode is said', t => {
  const l = lab(t, { [SHARED]: PROVIDER }), shared = l.read(SHARED), real = l.at('repo/.claude/skills/rskill'), one = { who: 'all', scope: 'repo', real }
  for (const p of [l.plan('off', 'rskill', one), l.bulk('off', [], { ...one, items: [{ name: 'rskill', real }] })]) {
    const kinds = l.does(p, () => { assert.equal(l.read(SHARED), shared); assert.equal(l.read(GLOBAL), null); assert.equal(l.state('rskill'), 'on') })
    assert.deepEqual([p.changes.map(c => c.agent), note(p, 'opencode-project').state, isQuick(p), kinds.includes('private')], [['claude-code'], 'on', false, false])
  }
  l.apply(l.plan('off', 'rskill', one)); assert.match(l.plan('off', 'rskill', one).why, /off already, apart from opencode/)
  assert.equal(note(l.plan('on', 'rskill', one), 'opencode-project'), undefined, 'it is on there already')
})
test('settings for all projects that are really the ones of this project are not changed', t => {
  const l = lab(t, { [SHARED]: PROVIDER }); l.link(l.at(SHARED), GLOBAL)
  l.refused(l.plan('off'), /is the same file as .*repo\/opencode\.json, which everyone in this project shares/, GLOBAL); assert.deepEqual(JSON.parse(l.read(SHARED)), PROVIDER)
})

for (const [name, dir, start = 'repo'] of [['the project', 'repo'], ['.opencode of the project', 'repo/.opencode'], ['a link to the project', 'home/linked'], ['the project, seen from a folder in it', 'repo', 'repo/pkg'], ['a folder above the project', '.'], ['the main worktree, seen from another one', 'repo', 'wt']]) {
  test(`OPENCODE_CONFIG_DIR leads to ${name}: its settings are never changed or made`, t => {
    for (const there of [null, 'opencode.json', 'opencode.jsonc']) for (const who of ['opencode', 'all']) {
      const l = lab(t); fs.mkdirSync(l.at('repo/pkg')); l.link(l.repo, 'home/linked')
      if (start === 'wt') { const git = (...args) => execFileSync('git', ['-C', l.repo, '-c', 'user.name=x', '-c', 'user.email=x@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' }); git('commit', '-q', '--allow-empty', '-m', 'x'); git('worktree', 'add', '-q', l.at('wt')) }
      if (there) l.write(path.join(dir, there), PROVIDER)
      t.after(() => { delete process.env.OPENCODE_CONFIG_DIR }); process.env.OPENCODE_CONFIG_DIR = l.at(dir)
      const where = { home: l.home, cwd: l.at(start) }, before = l.tree(), files = () => ['.', 'repo', 'repo/.opencode', 'wt'].flatMap(d => ['opencode.json', 'opencode.jsonc'].map(n => l.read(path.join(d, n)))), was = files()
      const items = ['alpha', 'beta'].map(n => ({ name: n, real: l.at('home/.agents/skills', n) }))
      for (const action of ['off', 'on']) for (const p of [planSkill({ action, scope: 'user', who, folder: 'alpha' }, where), planSkills({ action, scope: 'user', who, items }, where)]) {
        l.refused(p, action === 'off' ? /everyone (in this project )?shares/ : /everyone (in this project )?shares|already/)
      }
      assert.deepEqual(l.tree(), before); assert.deepEqual(files(), was); delete process.env.OPENCODE_CONFIG_DIR
    }
  })
}
test('OPENCODE_CONFIG_DIR leads to a folder of its own, or to one of the home folder: that one is changed', t => {
  for (const dir of ['home/oc', 'home/.opencode']) {
    const l = lab(t); fs.mkdirSync(l.at(dir)); t.after(() => { delete process.env.OPENCODE_CONFIG_DIR }); process.env.OPENCODE_CONFIG_DIR = l.at(dir)
    for (const p of [l.plan('off'), l.bulk('off', ['alpha', 'beta'])]) l.does(p, () => assert.equal(JSON.parse(l.read(`${dir}/opencode.json`)).permission.skill.alpha, 'deny'))
    delete process.env.OPENCODE_CONFIG_DIR
  }
})

// ---- what has to be read first ----
test('notes: each is there when it should be, needs a preview, and has words', t => {
  const quiet = lab(t, { [GLOBAL]: { model: 'x' } }).plan('off')
  assert.deepEqual([quiet.notes, isQuick(quiet)], [[{ kind: 'private', file: '~/.config/opencode/opencode.json', maybe: true }], true])
  const cases = {
    'opencode-value-lost': [{ [GLOBAL]: v1({ alpha: 'ask' }) }], 'opencode-agent': [{ [GLOBAL]: { agent: { build: v1({ alpha: 'allow' }) } } }],
    'opencode-same-name': [{}, l => l.skill('home/.config/opencode/skills/alpha')], 'opencode-v1-name': [{}, l => l.skill('home/.agents/skills/alpha', 'other')], 'opencode-other-name': [{}, l => l.link('../../../.agents/skills/alpha', 'home/.config/opencode/skills/nick')],
  }
  for (const [kind, [files, more]] of Object.entries(cases)) {
    const l = lab(t, files); more?.(l)
    for (const p of [l.plan('off', 'alpha', { real: l.at('home/.agents/skills/alpha') }), l.bulk('off', ['alpha'])]) {
      if (p.items && kind === 'opencode-other-name') { assert.deepEqual(p.changes.map(c => c.path.at(-1)).sort(), ['alpha', 'nick'], 'a group takes every name'); continue }
      assert.ok(note(p, kind), `${kind}: ${JSON.stringify(p)}`); assert.equal(isQuick(p), false)
      const text = (p.items ? BULK : TOGGLE).note[kind](note(p, kind)); assert.match(text, /\.$/); assert.doesNotMatch(text, /undefined|symlink|override|repo\b|context|token/i)
    }
  }
  assert.deepEqual(note(lab(t, { [GLOBAL]: { agent: { build: v1({ alpha: 'allow' }) } } }).plan('off'), 'opencode-agent').names, ['build'])
  const l = lab(t, { [GLOBAL]: v2() }); l.skill('home/.agents/skills/alpha', 'other'); assert.equal(note(l.plan('off'), 'opencode-v1-name'), undefined, 'version 1 does not start with a list of rules')
})
test('the undo copy: said, private, and never readable by others', t => {
  const l = lab(t, { [GLOBAL]: PROVIDER }), p = l.plan('off')
  assert.deepEqual([note(p, 'private').maybe, isQuick(p)], [undefined, true]); assert.ok(!JSON.stringify(p).includes('CANARY'))
  const r = l.apply(p)
  for (const f of fs.readdirSync(r.dir, { recursive: true })) { const s = fs.statSync(path.join(r.dir, f)); assert.equal(s.mode & 0o777, s.isDirectory() ? 0o700 : 0o600, f) }
  assert.equal(readRecords({ homeDir: l.home })[0].changes[0].agent, 'opencode')
})
test('deleting is not about OpenCode, and says when its settings still have the skill off', t => {
  const l = lab(t, { [GLOBAL]: v1({ alpha: 'deny' }) })
  l.refused(l.plan('delete'), /does not delete skills for opencode/)
  const p = l.plan('delete', 'alpha', { who: 'all' })
  assert.equal(note(p, 'opencode-stays').file, '~/.config/opencode/opencode.json'); assert.match(TOGGLE.note['opencode-stays'](note(p, 'opencode-stays')), /off for opencode, and stays/)
  assert.ok(!p.changes.some(c => c.agent === 'opencode')); assert.equal(note(l.plan('delete', 'beta', { who: 'all' }), 'opencode-stays'), undefined)
})

// ---- all tools and groups ----
test('all tools: both files change as one, and one undo gives both back', t => {
  const l = lab(t, { [GLOBAL]: PROVIDER, [CLAUDE]: { model: 'y' } }), p = l.plan('off', 'alpha', { who: 'all' })
  assert.deepEqual([p.changes.map(c => c.agent), isQuick(p)], [['claude-code', 'opencode'], true])
  l.does(p, () => assert.deepEqual([l.state(), JSON.parse(l.read(CLAUDE)).skillOverrides], ['off', { alpha: 'off' }]))
})
test('without OpenCode nothing is said about it', t => {
  const l = lab(t); fs.rmSync(l.at('home/.config'), { recursive: true })
  const p = l.plan('off', 'alpha', { who: 'all' }); assert.deepEqual([p.changes.map(c => c.agent), p.notes], [['claude-code'], []])
  l.refused(l.plan('off'), /opencode is not set up on this Mac/)
})
test('a group: one file, one undo, in every format', t => {
  for (const before of [{}, v1('allow'), v1({ '*': 'allow', beta: 'deny' }), v2(rule('*', 'allow'))]) for (const who of ['opencode', 'all']) {
    const l = lab(t, { [GLOBAL]: before }), p = l.bulk('off', ['alpha', 'beta', 'gamma'], { who })
    l.does(p, () => assert.deepEqual(['alpha', 'beta', 'gamma', 'mine'].map(l.state), ['off', 'off', 'off', 'on']))
    if (before.permission?.skill === 'allow') assert.deepEqual(p.changes.filter(c => c.agent === 'opencode').map(c => c.after), [{ '*': 'allow', alpha: 'deny', beta: 'deny', gamma: 'deny' }])
    const r = l.apply(p), on = l.bulk('on', ['alpha', 'beta', 'gamma'], { who }); l.does(on, () => assert.deepEqual(['alpha', 'beta', 'gamma'].map(l.state), ['on', 'on', 'on'])); assert.equal(l.undo(r).ok, true)
  }
})
test('a group: one that cannot be turned is left out for every tool, and the others change', t => {
  const l = lab(t, { [SHARED]: v1({ beta: 'allow' }) }), p = l.bulk('off', ['alpha', 'beta', 'mine'], { who: 'all' })
  assert.deepEqual(p.items.map(i => [i.name, i.state, i.agents]), [['alpha', 'change', ['claude-code', 'opencode']], ['beta', 'skipped', []], ['mine', 'change', ['opencode']]]); assert.match(p.items[1].why, /is stronger/)
  l.does(p, () => assert.deepEqual([JSON.parse(l.read(CLAUDE)).skillOverrides, l.state(), l.state('beta')], [{ alpha: 'off' }, 'off', 'on']))
})
test('a plan from another process is the same one', async t => {
  const l = lab(t, { [GLOBAL]: v2() }), request = { action: 'off', scope: 'user', who: 'all', folder: 'alpha' }
  const p = await new Promise(done => planLater(request, { home: l.home, cwd: l.repo }, done))
  assert.deepEqual(p.seen, planSkill(request, { home: l.home, cwd: l.repo }).seen)
  const r = applyChanges(() => planSkill(request, { home: l.home, cwd: l.repo }), { homeDir: l.home, expect: p.seen }); assert.equal(r.ok, true, r.why)
})

// ---- undoing after somebody else has edited the file ----
const rows = (l, r) => inspectUndo(r.id, { homeDir: l.home }).rows.map(x => x.state)
test('a new file goes away with the undo, and stays when something else is in it by then', t => {
  const l = lab(t), r = l.apply(l.plan('off')); assert.deepEqual(rows(l, r), ['exact']); assert.equal(l.undo(r).ok, true); assert.equal(l.read(GLOBAL), null)
  const again = l.apply(l.plan('off')); l.write(GLOBAL, l.read(GLOBAL).replace('{', `{\n  "model": "${KEY}",`))
  assert.deepEqual(rows(l, again), ['spot']); assert.equal(l.undo(again).ok, true); assert.deepEqual(JSON.parse(l.read(GLOBAL)), { model: KEY })
  fs.rmSync(l.at(GLOBAL)); const third = l.apply(l.plan('off')); l.write(GLOBAL, `// ${KEY}\n${l.read(GLOBAL)}`); assert.equal(l.undo(third).ok, true); assert.match(l.read(GLOBAL), /^\/\/ sk-CANARY.*\n\{\s*\}\s*$/, 'a comment is something else too')
  fs.rmSync(l.at(GLOBAL)); const fourth = l.apply(l.plan('off')), text = l.read(GLOBAL).replace('deny', 'ask'); l.write(GLOBAL, text)
  const back = l.undo(fourth); assert.equal(back.ok, false); assert.match(back.rows[0].why, /edited after this change, in the same place/); assert.equal(l.read(GLOBAL), text)
})
test('later edits elsewhere stay, in both formats', t => {
  const l = lab(t, { [GLOBAL]: v1('allow') }), r = l.apply(l.plan('off')); l.write(GLOBAL, { ...JSON.parse(l.read(GLOBAL)), model: 'z' })
  assert.equal(l.undo(r).ok, true); assert.deepEqual(JSON.parse(l.read(GLOBAL)), { ...v1('allow'), model: 'z' })
  l.write(GLOBAL, v2(rule('*', 'allow'))); const add = l.apply(l.plan('off')), doc = JSON.parse(l.read(GLOBAL)); l.write(GLOBAL, { permissions: [...doc.permissions, rule('beta', 'deny')], ...PROVIDER })
  assert.equal(l.undo(add).ok, true); assert.deepEqual(JSON.parse(l.read(GLOBAL)), { permissions: [rule('*', 'allow'), rule('beta', 'deny')], ...PROVIDER })
})
test('a rule goes back between the ones it was between, or nowhere', t => {
  const A = rule('alpha', 'deny'), X = rule('x', 'deny'), Y = rule('y', 'deny'), N = rule('new', 'deny')
  for (const [before, later, want] of [[[X, A, Y], [N, X, Y], [N, X, A, Y]], [[X, A, Y], [X, N], [X, A, N]], [[X, A, Y], [N, Y], [N, A, Y]], [[A], [], [A]], [[X, A, Y], [Y, X], null], [[X, A], [N], null], [[A], [N], null], [[X, A, X], [X, X, N], [X, A, X, N]]]) {
    const l = lab(t, { [GLOBAL]: { permissions: before } }), r = l.apply(l.plan('on')); l.write(GLOBAL, { permissions: later, ...PROVIDER })
    const text = l.read(GLOBAL), back = l.undo(r)
    assert.ok(!JSON.stringify(back).includes('CANARY')); assert.equal(back.ok, want !== null, JSON.stringify([before, later, back.why]))
    if (want) assert.deepEqual(JSON.parse(l.read(GLOBAL)).permissions, want)
    else { assert.match(back.rows[0].why, /the place of a rule is not known/); assert.equal(l.read(GLOBAL), text) }
  }
})
test('a group of rules goes back in order after an edit', t => {
  const all = [rule('x', 'deny'), rule('alpha', 'deny'), rule('beta', 'deny'), rule('gamma', 'deny')], l = lab(t, { [GLOBAL]: { permissions: all } }), r = l.apply(l.bulk('on', ['alpha', 'beta', 'gamma']))
  l.write(GLOBAL, { model: 'z', ...JSON.parse(l.read(GLOBAL)) }); assert.equal(l.undo(r).ok, true); assert.deepEqual(JSON.parse(l.read(GLOBAL)), { model: 'z', permissions: all })
})
test('a list of rules that is gone or cannot be read any more stops the undo, without a word of what is there', t => {
  const l = lab(t, { [GLOBAL]: v2() }), r = l.apply(l.plan('off'))
  for (const body of [PROVIDER, `{ ${KEY}`, { permissions: KEY }]) { l.write(GLOBAL, body); const text = l.read(GLOBAL), back = l.undo(r); assert.equal(back.ok, false); assert.ok(back.rows[0].why && !JSON.stringify(back).includes('CANARY')); assert.equal(l.read(GLOBAL), text) }
})
