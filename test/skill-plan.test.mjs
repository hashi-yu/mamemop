// What turning a skill on or off would change, what it warns about, when it is refused, and that undoing it gives every byte back.
// `codex` is a stand-in that reads and edits rules the way the real one does; test/live/skills.mjs asks the real agents the same questions.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { applyChanges, inspectUndo, recoverUnfinished, undoRecord } from '../src/changes.mjs'
import { findProject } from '../src/collect.mjs'
import { asksCodex, isQuick, planLater, planSkill, planSkills } from '../src/skill-plan.mjs'
import { claudeLayers, claudeState, claudeStateIf } from '../src/skill-state.mjs'
import { TOGGLE } from '../src/tui-copy.mjs'

const REAL = { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR }
for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) delete process.env[name]

const FAKE = String.raw`
const fs = require('fs'), path = require('path'), H = process.env.HOME, X = process.env.CODEX_HOME, C = X + '/config.toml', lab = path.dirname(H)
fs.appendFileSync(lab + '/calls', X + '\n')
if (fs.existsSync(lab + '/hang')) { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); return }
const text = () => { try { return fs.readFileSync(C, 'utf8') } catch { return '' } }
const real = p => { try { return fs.realpathSync(p.replace(/^~/, H)) } catch { return p } }
const word = (t, key) => { const m = new RegExp('\\b' + key + '\\s*=\\s*(?:("(?:[^"\\\\]|\\\\.)*")|\'([^\']*)\')').exec(t); return m && (m[1] ? JSON.parse(m[1]) : m[2]) }
const ruleOf = t => ({ path: word(t, 'path'), name: word(t, 'name'), on: !/enabled\s*=\s*false/.test(t) })
const blocks = () => text().split(/^(?<!^#.*\n)(?=(?:#.*\n)*\[)/m) // with the comments right above
const rules = () => [...blocks().filter(b => b.includes('[[skills.config]]')), ...(/^config = \[(.*)\]/m.exec(text())?.[1].match(/\{[^}]*\}/g) || [])].map(ruleOf)
const list = (dir, scope) => { let names = []; try { names = fs.readdirSync(dir) } catch {} return names.flatMap(n => { const f = path.join(dir, n, 'SKILL.md'); if (!fs.existsSync(f)) return []
  const at = real(f), hits = rules().filter(r => r.name ? r.name === n : real(r.path) === at); return [{ name: n, path: at, scope, enabled: !hits.some(r => !r.on), pluginId: null }] }) }
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line), say = result => console.log(JSON.stringify({ id: m.id, result }))
  if (m.method === 'initialize') say({})
  if (m.method === 'skills/config/write') {
    const { path: p, enabled } = m.params, kept = blocks().filter(b => { const r = ruleOf(b); return !(b.includes('[[skills.config]]') && r.path && !r.path.startsWith('~') && real(r.path) === p) }).join('').replace(/^config = \[.*\n/m, '')
    fs.writeFileSync(C, kept + (enabled ? '' : '\n[[skills.config]]\npath = ' + JSON.stringify(p) + '\nenabled = false\n')); say({})
  }
  if (m.method === 'skills/list') { const [cwd] = m.params.cwds; say({ data: [{ cwd, errors: [], skills: [...list(H + '/.agents/skills', 'user'), ...list(X + '/skills', 'user'), ...list(cwd + '/.agents/skills', 'repo'), ...list(cwd + '/.codex/skills', 'repo')] }] }) }
})
`

function lab(t, { codex = true } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-plan-'))), at = (...parts) => path.join(root, ...parts), home = at('home'), repo = at('repo')
  const write = (rel, body, mode) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n', { mode }); return at(rel) }
  const skill = rel => write(`${rel}/SKILL.md`, `---\nname: ${JSON.stringify(path.basename(rel))}\ndescription: x\n---\n`)
  const link = (target, rel) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.symlinkSync(target, at(rel)) }
  for (const dir of ['home', 'tmp', 'repo']) fs.mkdirSync(at(dir))
  execFileSync('git', ['-C', repo, 'init', '-q'])
  write('bin/fake.cjs', FAKE)
  if (codex) write('bin/codex', `#!/bin/sh\nexec "${process.execPath}" "${at('bin/fake.cjs')}" "$@"\n`, 0o755)
  Object.assign(process.env, { HOME: home, TMPDIR: at('tmp'), PATH: `${at('bin')}:/usr/bin:/bin` })
  t.after(() => { Object.assign(process.env, REAL); if (REAL.TMPDIR === undefined) delete process.env.TMPDIR; delete process.env.CLAUDE_CONFIG_DIR; delete process.env.CODEX_HOME; fs.rmSync(root, { recursive: true, force: true }) })
  for (const s of ['home/.agents/skills/alpha', 'home/.agents/skills/beta', 'home/.claude/skills/solo', 'home/.codex/skills/cxonly', 'repo/.agents/skills/rskill', 'repo/.claude/skills/rskill']) skill(s)
  for (const n of ['alpha', 'beta']) link(`../../.agents/skills/${n}`, `home/.claude/skills/${n}`)
  if (codex) write('home/.codex/config.toml', '# mine\nmodel = "x"\n')
  const read = rel => { try { return fs.readFileSync(at(rel), 'utf8') } catch { return null } }
  const calls = () => (read('calls') ?? '').split('\n').filter(Boolean).length
  const tree = () => ['home', 'repo', 'wt'].filter(d => fs.existsSync(at(d))).flatMap(d => fs.readdirSync(at(d), { recursive: true }).sort().map(f => { const p = at(d, f), s = fs.lstatSync(p); return `${d}/${f} ${s.mode} ${s.isSymbolicLink() ? fs.readlinkSync(p) : s.isFile() ? fs.readFileSync(p, 'latin1') : ''}` }))
  const plan = (action, folder = 'alpha', { who = 'both', scope = 'user', cwd = 'repo', real, ...more } = {}) => planSkill({ action, scope, who, folder, real }, { home, cwd: at(cwd), ...more })
  const claude = (folder, cwd = 'repo') => claudeState(claudeLayers({ home, cwd: at(cwd), project: findProject(at(cwd)) }), folder).value
  const codexSays = (folder, dir = 'home/.agents/skills') => { const p = planSkill({ action: 'off', scope: dir.startsWith('repo') ? 'repo' : 'user', who: 'codex', folder }, { home, cwd: repo }); return p.ok ? 'on' : /already/.test(p.why) ? 'off' : p.why }
  /** Refused: names the file, gives the reason, and nothing is different. */
  const refused = (file, why, ...args) => { const before = tree(), p = plan(...args); assert.equal(p.ok, false, JSON.stringify(p)); assert.match(p.why, why); assert.equal(p.file, file && at(file)); assert.deepEqual(tree(), before); return p }
  /** Planned without writing, applied, looked at, and undone to the last byte. Gives the kinds of the notes. */
  const does = (look, ...args) => {
    const before = tree(), p = plan(...args)
    assert.equal(p.ok, true, p.why); assert.deepEqual(tree(), before, 'a plan writes nothing')
    const r = applyChanges(p, { homeDir: home })
    assert.equal(r.ok, true, r.why); look(p)
    assert.equal(undoRecord(r.id, { homeDir: home }).ok, true); assert.deepEqual(tree(), before, 'undone to the last byte')
    assert.deepEqual(fs.readdirSync(at('tmp')), [])
    return p.notes.map(n => n.kind)
  }
  const worktree = () => { const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { stdio: 'ignore' }); git('add', '-A'); git('commit', '-qm', 'x'); git('worktree', 'add', '-q', at('wt')) }
  return { root, at, home, repo, write, skill, link, read, calls, tree, plan, claude, codexSays, refused, does, worktree, md: n => at('home/.agents/skills', n, 'SKILL.md'), rule: (body, enabled = false) => fs.appendFileSync(at('home/.codex/config.toml'), `\n[[skills.config]]\n${body}\nenabled = ${enabled}\n`) }
}
const USER = 'home/.claude/settings.json', SHARED = 'repo/.claude/settings.json', LOCAL = 'repo/.claude/settings.local.json', CONFIG = 'home/.codex/config.toml'
const over = skillOverrides => ({ skillOverrides }), CC = { who: 'claude-code' }, CX = { who: 'codex' }, REPO = { scope: 'repo' }

test('claudeStateIf says what a change would do, and changes nothing', t => {
  const l = lab(t)
  l.write(USER, over({ alpha: 'off' })); l.write(SHARED, over({ beta: 'on' }))
  const layers = claudeLayers({ home: l.home, cwd: l.repo, project: findProject(l.repo) }), user = layers.find(x => x.kind === 'user'), was = JSON.stringify(layers)
  assert.deepEqual([undefined, 'name-only'].map(v => claudeStateIf(layers, user, 'alpha', v).value), ['on', 'name-only'])
  assert.deepEqual([claudeStateIf(layers, user, 'beta', 'off').value, claudeStateIf(layers, user, 'constructor', 'off').value, claudeStateIf(layers, user, 'constructor', undefined).value], ['on', 'off', 'on'])
  assert.equal(JSON.stringify(layers), was)
})

// ---- every scope, tool and direction ----
for (const scope of ['user', 'repo']) for (const who of ['both', 'claude-code', 'codex']) {
  test(`${scope}, ${who}: off and on again, each in the file it belongs in`, t => {
    const l = lab(t), folder = scope === 'user' ? 'alpha' : 'rskill', dir = scope === 'user' ? 'home/.agents/skills' : 'repo/.agents/skills', file = scope === 'user' ? USER : LOCAL
    const states = () => [l.claude(folder), l.codexSays(folder, dir)], on = ['on', 'on'], off = [who === 'codex' ? 'on' : 'off', who === 'claude-code' ? 'on' : 'off']
    assert.deepEqual(states(), on)
    const look = p => {
      assert.deepEqual(states(), off)
      assert.deepEqual(p.changes.map(c => path.relative(l.root, c.file)), [...(who === 'codex' ? [] : [file]), ...(who === 'claude-code' ? [] : [CONFIG])])
      if (who !== 'claude-code') assert.ok(l.read(CONFIG).includes(`path = ${JSON.stringify(l.at(dir, folder, 'SKILL.md'))}\nenabled = false`))
    }
    const kinds = l.does(look, 'off', folder, { who, scope })
    assert.equal(kinds.includes('user-file'), scope === 'repo' && who !== 'claude-code')
    assert.equal(kinds.includes('untracked'), scope === 'repo' && who !== 'codex')
    assert.equal(applyChanges(l.plan('off', folder, { who, scope }), { homeDir: l.home }).ok, true)
    assert.match(l.plan('off', folder, { who, scope }).why, /This skill is off already/)
    l.does(() => assert.deepEqual(states(), on), 'on', folder, { who, scope })
  })
}

// ---- which settings win in Claude Code ----
test('wt-main-off: in the main folder it counts in every worktree for Claude Code, and in one folder for Codex', t => {
  const l = lab(t)
  assert.deepEqual(l.plan('off', 'rskill', REPO).notes.filter(n => /worktree|folder/.test(n.kind)), [])
  l.worktree()
  const kinds = l.does(() => assert.equal(l.claude('rskill', 'wt'), 'off'), 'off', 'rskill', REPO)
  assert.ok(kinds.includes('all-worktrees') && kinds.includes('one-folder'))
})
test('wt-on, wt-off: the main checkout is stronger than a worktree, and is named', t => {
  const l = lab(t); l.worktree()
  l.write(LOCAL, over({ rskill: 'off' })); l.refused(LOCAL, /settings\.local\.json is stronger, and has this skill off/, 'on', 'rskill', { ...CC, ...REPO, cwd: 'wt' })
  l.write(LOCAL, over({ rskill: 'on' })); l.refused(LOCAL, /is stronger, and has this skill on/, 'off', 'rskill', { ...CC, ...REPO, cwd: 'wt' })
  fs.rmSync(l.at(LOCAL))
  const kinds = l.does(() => assert.deepEqual([l.claude('rskill', 'wt'), l.claude('rskill')], ['off', 'on']), 'off', 'rskill', { ...REPO, cwd: 'wt' })
  assert.ok(kinds.includes('this-worktree') && kinds.includes('one-folder'))
})
test('in a subfolder: the settings of the main folder count, those of a worktree do not', t => {
  const l = lab(t); l.worktree()
  for (const d of ['repo/pkg/deep', 'wt/pkg']) fs.mkdirSync(l.at(d), { recursive: true })
  l.does(p => { assert.equal(p.changes[0].file, l.at(LOCAL)); assert.equal(l.claude('rskill', 'repo/pkg/deep'), 'off') }, 'off', 'rskill', { ...CC, ...REPO, cwd: 'repo/pkg/deep' })
  l.refused('wt/.claude/settings.local.json', /does not count here.*Start mamemop in/, 'off', 'rskill', { ...CC, ...REPO, cwd: 'wt/pkg' })
})
test('shared-on-vs-user-off, and the other way round: a repo that says otherwise is named, whoever is asked', t => {
  const l = lab(t)
  l.write(SHARED, over({ alpha: 'on' })); l.refused(SHARED, /is stronger, and has this skill on/, 'off', 'alpha', CC); l.refused(SHARED, /is stronger/, 'off')
  l.write(USER, over({ alpha: 'off' })); l.write(SHARED, over({ alpha: 'off' })); l.refused(SHARED, /is stronger, and has this skill off/, 'on', 'alpha', CC)
  fs.rmSync(l.at(USER)); l.refused(SHARED, /is stronger, and has this skill off/, 'on', 'alpha', CC)
})
test('shared-off, shared-off-vs-repo-on: on is written into the settings that are not shared', t => {
  const l = lab(t)
  l.write(SHARED, over({ rskill: 'off' })); const shared = l.read(SHARED)
  l.does(p => { assert.deepEqual(JSON.parse(l.read(LOCAL)), over({ rskill: 'on' })); assert.equal(l.read(SHARED), shared); assert.equal(p.changes[0].after, 'on'); assert.equal(l.claude('rskill'), 'on') }, 'on', 'rskill', { ...CC, ...REPO })
  l.write(LOCAL, over({ rskill: 'off' }))
  l.does(() => assert.deepEqual(JSON.parse(l.read(LOCAL)), over({ rskill: 'on' })), 'on', 'rskill', { ...CC, ...REPO })
})

// ---- values ----
test('nameonly-on, nameonly-offon: only off can be turned on, and off says what gets lost', t => {
  const l = lab(t)
  for (const value of ['name-only', 'user-invocable-only']) {
    l.write(USER, over({ alpha: value }))
    l.refused(USER, new RegExp(`has this skill at "${value}", which is on already`), 'on', 'alpha', CC)
    assert.deepEqual(l.plan('off', 'alpha', CC).notes, [{ kind: 'value-lost', value }])
    assert.deepEqual(l.does(() => assert.equal(l.claude('alpha'), 'off'), 'off', 'alpha', CC), ['value-lost'])
    const off = applyChanges(l.plan('off', 'alpha', CC), { homeDir: l.home }); assert.ok(off.ok)
    l.does(() => assert.deepEqual(JSON.parse(l.read(USER)), over({})), 'on', 'alpha', CC)
    assert.ok(undoRecord(off.id, { homeDir: l.home }).ok); assert.equal(l.claude('alpha'), value)
  }
})
test('invalid-value, badval, null: settings that Claude Code does not use are not written to', t => {
  const l = lab(t)
  for (const [body, why] of [[over({ alpha: false }), /value for "alpha"/], [over({ beta: 'off', solo: 'disabled' }), /value for "solo"/], [over(null), /not an object/], [over(['alpha']), /not an object/], ['{"a":1,}', /not valid JSON/]]) { l.write(USER, body); l.refused(USER, why, 'off', 'alpha', CC) }
})
test('proto, ctor, case: the name on disk counts, letter by letter', t => {
  const l = lab(t)
  for (const s of ['home/.claude/skills/__proto__', 'home/.claude/skills/constructor', 'home/.claude/skills/x-Gamma', 'home/.agents/skills/x-gamma']) l.skill(s)
  l.refused(USER, /cannot hold this folder name/, 'off', '__proto__', CC)
  l.does(() => assert.equal(l.claude('constructor'), 'off'), 'off', 'constructor', CC)
  assert.match(l.plan('off', 'x-gamma', CC).why, /x-Gamma is spelled differently from "x-gamma"/)
  const p = l.plan('off', 'x-gamma'); assert.deepEqual([p.changes.map(c => c.via), p.notes[0]], [['codex-skill'], { kind: 'not-there', agent: 'claude-code' }])
  assert.match(l.plan('off', 'ALPHA').why, /spelled differently/); assert.match(l.plan('off', 'nowhere').why, /no skill folder with the name "nowhere"/)
})
test('bom, empty, cc-crlf: what else is in settings.json stays as it was', t => {
  const l = lab(t), off = look => l.does(() => { assert.equal(l.claude('alpha'), 'off'); look(l.read(USER)) }, 'off', 'alpha', CC)
  l.write(USER, '\uFEFF{"model":"sonnet"}'); off(s => assert.ok(s.startsWith('\uFEFF{"model":"sonnet"')))
  for (const s of ['', ' \n']) { l.write(USER, s); off(() => {}) }
  l.write(USER, '{\r\n  "model": "sonnet"\r\n}\r\n'); off(s => assert.ok(!/[^\r]\n/.test(s)))
})

// ---- rules in Codex ----
test('literal-on, link-on, link-off, linkoff: rules go by the real path, however it is written', t => {
  const l = lab(t); l.skill('home/dot/linked'); for (const d of ['.agents', '.claude']) l.link(l.at('home/dot/linked'), `home/${d}/skills/skill-l`)
  l.does(p => { assert.equal(p.changes[1].skill, l.at('home/dot/linked/SKILL.md')); assert.deepEqual([l.claude('skill-l'), l.codexSays('skill-l')], ['off', 'off']) }, 'off', 'skill-l')
  const plain = l.read(CONFIG)
  for (const [folder, p] of [['skill-l', `"${l.at('home/dot/linked/SKILL.md')}"`], ['alpha', `'${l.md('alpha')}'`], ['alpha', `"${l.at('home/.claude/skills/alpha/SKILL.md')}"`]]) {
    l.write(CONFIG, plain); l.rule(`path = ${p}`); l.does(() => assert.equal(l.codexSays(folder), 'on'), 'on', folder, CX)
  }
})
test('tilde-on, name-on, name-rule-on, two-spellings-on, relative: a rule that would still win is a reason to refuse', t => {
  const l = lab(t), plain = l.read(CONFIG), tilde = 'path = "~/.agents/skills/alpha/SKILL.md"'
  for (const rules of [[tilde], ['name = "alpha"'], [`path = "${l.md('alpha')}"`, tilde]]) { l.write(CONFIG, plain); rules.forEach(r => l.rule(r)); l.refused(CONFIG, /config\.toml could not be changed by Codex: another rule in this file.*by hand/, 'on', 'alpha', CX) }
  l.write(CONFIG, plain); l.rule('path = "../.agents/skills/alpha/SKILL.md"'); const n = l.calls()
  l.refused(CONFIG, /relative path/, 'off', 'alpha', CX); assert.equal(l.calls(), n)
})
test('inline-loses: an edit that would drop another rule is refused', t => {
  const l = lab(t); l.write(CONFIG, `[skills]\nconfig = [ { path = "${l.md('beta')}", enabled = false } ]\n`)
  l.refused(CONFIG, /Codex would/, 'off', 'alpha', CX)
})
test('comment: one that Codex takes away with a rule is counted', t => {
  const l = lab(t); fs.appendFileSync(l.at(CONFIG), '\n# why I turned this off'); l.rule(`path = "${l.md('alpha')}"`)
  assert.deepEqual(l.plan('on', 'alpha', CX).notes, [{ kind: 'comment-lost', file: '~/.codex/config.toml', n: 1 }])
  l.does(() => assert.ok(l.read(CONFIG).includes('# mine') && !l.read(CONFIG).includes('why I')), 'on', 'alpha', CX)
  assert.deepEqual(l.plan('off', 'beta', CX).notes, [])
})
test('crlf-bom, backslash: line ends, the mark at the start and odd names survive', t => {
  const l = lab(t); l.skill('home/.agents/skills/x-back\\slash'); l.write(CONFIG, '\uFEFF# mine\r\nmodel = "x"\r\n')
  l.does(() => { const s = l.read(CONFIG); assert.ok(s.startsWith('\uFEFF# mine\r\n') && !/[^\r]\n/.test(s)); assert.equal(l.codexSays('x-back\\slash'), 'off') }, 'off', 'x-back\\slash', CX)
})
test('codex-skills-dir, codexcopy-off: both folders of Codex count, and one that is off already gets no second rule', t => {
  const l = lab(t); l.skill('home/.codex/skills/alpha')
  l.does(() => assert.equal(l.codexSays('cxonly'), 'off'), 'off', 'cxonly', CX)
  l.does(p => { assert.equal(p.changes.length, 2); assert.equal(l.codexSays('alpha'), 'off') }, 'off', 'alpha', CX)
  l.rule(`path = "${l.md('alpha')}"`)
  assert.deepEqual(l.plan('off', 'alpha', CX).changes.map(c => c.skill), [l.at('home/.codex/skills/alpha/SKILL.md')])
})
test('claude-config-dir, codex-home: moved settings are the ones that change', t => {
  const l = lab(t); l.skill('home/cc/skills/moved'); l.skill('home/cx/skills/moved'); l.write('home/cx/config.toml', '')
  process.env.CLAUDE_CONFIG_DIR = l.at('home/cc'); process.env.CODEX_HOME = l.at('home/cx')
  l.does(p => assert.deepEqual(p.changes.map(c => path.relative(l.home, c.file)), ['cc/settings.json', 'cx/config.toml']), 'off', 'moved')
})
test('no-codex: without its settings Codex is left out, and with them they are not touched', t => {
  const l = lab(t, { codex: false })
  assert.equal(asksCodex({ action: 'off', scope: 'user', who: 'both', folder: 'alpha' }, { home: l.home, cwd: l.repo }), false)
  l.does(p => assert.deepEqual(p.changes.map(c => c.via), ['json']), 'off'); l.refused(null, /Codex is not set up/, 'off', 'alpha', CX)
  l.write(CONFIG, 'model = "x"\n'); for (const who of ['both', 'codex']) l.refused(CONFIG, /the codex command was not found/, 'off', 'alpha', { who })
  l.does(() => {}, 'off', 'alpha', CC)
})
test('codex-shim: a shim that needs the real HOME works', t => {
  const l = lab(t); l.write('home/.shimrc', ''); l.write('bin/codex', `#!/bin/sh\n[ -f "$HOME/.shimrc" ] || exit 126\n"${process.execPath}" "${l.at('bin/fake.cjs')}" "$@"\n`, 0o755)
  l.does(() => assert.equal(l.codexSays('beta'), 'off'), 'off', 'beta', CX)
})

// ---- what the user is told ----
test('command-twin, same name, other name, profile, private values, a link out of the project', t => {
  const l = lab(t), note = (kind, ...args) => l.plan(...args).notes.find(n => n.kind === kind)
  l.write('home/.claude/commands/alpha.md', 'x'); l.write('repo/.claude/commands/rskill.md', 'x'); l.skill('repo/.claude/skills/solo'); l.link('../../.agents/skills/alpha', 'home/.claude/skills/nick')
  assert.deepEqual(note('command', 'off', 'alpha', CC).paths, ['~/.claude/commands/alpha.md']); assert.deepEqual(note('command', 'off', 'rskill', { ...CC, ...REPO }).paths, [l.at('repo/.claude/commands/rskill.md')])
  assert.deepEqual(note('same-name', 'off', 'solo', CC).paths, [l.at('repo/.claude/skills/solo')]); assert.deepEqual(note('same-name', 'off', 'solo', { ...CC, ...REPO }).paths, ['~/.claude/skills/solo'])
  assert.deepEqual(note('other-name', 'off', 'alpha', CC).names, ['nick'])
  assert.equal(note('profile', 'off', 'alpha', CX), undefined); l.write('home/.codex/plain.config.toml', 'model = "x"\n'); l.write('home/.codex/work.config.toml', '[[skills.config]]\nname = "alpha"\nenabled = true\n')
  assert.deepEqual(note('profile', 'off', 'alpha', CX).files, ['~/.codex/work.config.toml'])
  assert.equal(note('private', 'off', 'alpha', CX), undefined); fs.appendFileSync(l.at(CONFIG), '[mcp_servers.a.env]\nDEMO_API_KEY = "abcdefgh12345678"\n'); assert.equal(note('private', 'off', 'alpha', CX).file, '~/.codex/config.toml')
  l.link(l.at('home/.agents/skills/beta'), 'repo/.agents/skills/beta'); assert.deepEqual(note('linked', 'off', 'beta', { ...CX, ...REPO }).paths, ['~/.agents/skills/beta/SKILL.md'])
})
test('isQuick: only notes that are known to be harmless need no preview, and a new kind of note always does', () => {
  const quick = ['already', 'not-there', 'private', 'user-file'], kinds = new Set([...Object.keys(TOGGLE.note), 'private', 'user-file']) // the last two have words of their own
  for (const kind of ['copies', 'same-name', 'command', 'linked', 'other-name', 'value-lost', 'comment-lost', 'profile', 'all-worktrees', 'this-worktree', 'one-folder', 'untracked']) assert.ok(kinds.has(kind), kind)
  assert.deepEqual([...kinds].filter(kind => isQuick({ ok: true, notes: [{ kind }] })).sort(), quick)
  for (const kind of [...kinds, 'something-new', 'constructor', undefined]) assert.equal(isQuick({ ok: true, notes: [...quick.map(kind => ({ kind })), { kind }] }), quick.includes(kind), kind)
  assert.equal(isQuick({ ok: true, notes: [] }), true); assert.equal(isQuick({ ok: false, notes: [] }), false); assert.equal(isQuick({ ok: false, why: 'x', file: null }), false)
})
test('copies: said when the name stands for two or more real folders of the tools it is about, and never for links to one', t => {
  const l = lab(t), at = rel => l.at('home', rel, 'skills/tri'), note = (action, more) => l.plan(action, 'tri', { real: at('.claude'), ...more }).notes.find(n => n.kind === 'copies')
  for (const action of ['off', 'delete']) assert.equal(l.plan(action, 'alpha', { real: l.at('home/.agents/skills/alpha') }).notes.some(n => n.kind === 'copies'), false, action) // a folder and a link to it
  assert.equal(isQuick(l.plan('off', 'alpha', { real: l.at('home/.agents/skills/alpha') })), true)
  for (const d of ['.claude', '.agents', '.codex']) l.skill(`home/${d}/skills/tri`)
  const place = (d, chosen) => ({ path: `~/${d}/skills/tri`, real: at(d), chosen })
  for (const action of ['off', 'delete']) {
    assert.deepEqual(note(action).places, [place('.claude', true), place('.agents', false), place('.codex', false)], action)
    assert.deepEqual(note(action, CX).places.map(p => p.chosen), [false, false], action); assert.equal(note(action, CC), undefined, action)
    assert.deepEqual(note(action, { ...CX, real: at('.codex') }).places, [place('.agents', false), place('.codex', true)], action)
    assert.equal(isQuick(l.plan(action, 'tri', { real: at('.claude') })), false, action)
  }
  fs.rmSync(at('.agents'), { recursive: true }); l.link(at('.claude'), 'home/.agents/skills/tri')
  assert.deepEqual(note('off').places, [place('.claude', true), { path: '~/.agents/skills/tri', real: at('.claude'), chosen: true }, place('.codex', false)])
  fs.rmSync(at('.codex'), { recursive: true }); assert.equal(note('off'), undefined)
  l.skill('repo/.claude/skills/tri'); assert.equal(note('off'), undefined, 'one of the project is not touched')
})
test('a new file in a project is announced only when Git would show it', t => {
  const l = lab(t), kinds = () => l.plan('off', 'rskill', { ...CC, ...REPO }).notes.map(n => n.kind)
  assert.deepEqual(kinds(), ['untracked']); l.write('repo/.gitignore', 'settings.local.json\n'); assert.deepEqual(kinds(), [])
  fs.rmSync(l.at('repo/.gitignore')); l.write(LOCAL, {}); assert.deepEqual(kinds(), [])
})
test('the scope is what was asked for: a skill of the other one is not taken instead, and a home folder is no project', t => {
  const l = lab(t)
  assert.equal(l.refused('repo/.claude/skills/rskill', /belongs to this project/, 'off', 'rskill').elsewhere, true)
  assert.equal(l.refused('home/.claude/skills/alpha', /is there for all projects/, 'off', 'alpha', REPO).elsewhere, true)
  l.refused('home', /is your home folder/, 'off', 'alpha', { ...REPO, cwd: 'home' })
  execFileSync('git', ['-C', l.home, 'init', '-q']); fs.mkdirSync(l.at('home/sub')); l.refused('home', /is your home folder/, 'off', 'alpha', { ...REPO, cwd: 'home/sub' })
})
// Two skills with one name, as the TUI asks about them: `real` is the skill of the selected row.
for (const action of ['delete', 'off']) for (const who of ['both', 'claude-code', 'codex']) test(`${action}, ${who}: of two skills with one name, only the selected one is ever meant`, t => {
  const l = lab(t), dirs = who === 'codex' ? ['.agents/skills'] : who === 'both' ? ['.claude/skills', '.agents/skills'] : ['.claude/skills'], [dir] = dirs
  for (const root of ['home', 'repo']) for (const d of dirs) l.skill(`${root}/${d}/twin`)
  const at = root => ({ who, real: l.at(root, dir, 'twin') }), n = l.calls()
  assert.equal(l.refused(`repo/${dir}/twin`, /belongs to this project, not to all projects/, action, 'twin', at('repo')).elsewhere, true)
  assert.equal(l.refused(`home/${dir}/twin`, /is there for all projects, and not a skill of this one/, action, 'twin', { ...at('home'), ...REPO }).elsewhere, true)
  for (const [root, scope] of [['repo', 'user'], ['home', 'repo']]) assert.equal(asksCodex({ action, scope, folder: 'twin', ...at(root) }, { home: l.home, cwd: l.repo }), false)
  assert.equal(l.calls(), n, 'Codex is not asked about what is refused')
  for (const [root, scope] of [['home', 'user'], ['repo', 'repo']]) {
    const [mine, other] = [root, root === 'home' ? 'repo' : 'home'].map(r => dirs.map(d => l.at(r, d, 'twin')))
    l.does(p => {
      if (action === 'delete') return assert.deepEqual([mine, other].map(list => list.map(f => fs.existsSync(f))), [dirs.map(() => false), dirs.map(() => true)])
      const json = p.changes.filter(c => c.via === 'json').map(c => path.relative(l.root, c.file)), rules = p.changes.filter(c => c.via === 'codex-skill').map(c => c.skill)
      assert.deepEqual([json, rules], [who === 'codex' ? [] : [scope === 'user' ? USER : LOCAL], who === 'claude-code' ? [] : [l.at(root, '.agents/skills/twin/SKILL.md')]])
    }, action, 'twin', { ...at(root), scope })
  }
})
test('a selected skill of the other scope is refused for a tool that does not have it too, and a link into this scope is no reason to', t => {
  const l = lab(t); l.skill('repo/.claude/skills/twin'); l.skill('home/.agents/skills/twin')
  assert.equal(l.refused('repo/.claude/skills/twin', /belongs to this project/, 'delete', 'twin', { ...CX, real: l.at('repo/.claude/skills/twin') }).elsewhere, true)
  l.link(l.at('home/.agents/skills/beta'), 'repo/.claude/skills/beta')
  for (const scope of ['user', 'repo']) assert.equal(l.plan('off', 'beta', { ...CC, scope, real: l.at('home/.agents/skills/beta') }).ok, true)
})
test('a file that cannot be changed is refused in the preview already', t => {
  const l = lab(t)
  l.write(USER, {}); fs.chmodSync(l.at(USER), 0o444); l.refused(USER, /read-only/, 'off', 'alpha', CC)
  const n = l.calls(); fs.chmodSync(l.at(CONFIG), 0o444); l.refused(CONFIG, /read-only/, 'off', 'alpha', CX)
  fs.rmSync(l.at(CONFIG)); l.link('nowhere', CONFIG); l.refused(CONFIG, /a link to a file that is not there/, 'off', 'alpha', CX); assert.equal(l.calls(), n)
})

// ---- between the preview and the answer ----
// ---- settings.local.json that is really the shared file ----
const sharedRepo = t => { const l = lab(t); l.write(SHARED, '{}\n'); return l }
const SAME = /settings\.local\.json is the same file as .*settings\.json, which everyone in this project shares/
test('local-is-shared: a settings.local.json that leads to the shared settings is refused from the start', t => {
  for (const target of ['settings.json', '../.claude/settings.json', './link.json']) {
    const l = sharedRepo(t)
    l.link('settings.json', 'repo/.claude/link.json'); l.link(target, LOCAL)
    for (const action of ['off', 'on']) for (const who of ['claude-code', 'both']) l.refused(LOCAL, SAME, action, 'rskill', { ...REPO, who })
    assert.equal(l.plan('off', 'rskill', { ...REPO, ...CX }).ok, true, 'Codex does not use that file')
  }
  const both = sharedRepo(t) // the shared one is a link too, to the same place
  both.write('repo/common.json', '{}\n'); fs.rmSync(both.at(SHARED)); both.link('../common.json', SHARED); both.link('../common.json', LOCAL)
  both.refused(LOCAL, SAME, 'off', 'rskill', { ...REPO, ...CC })
  const own = sharedRepo(t) // a link to a file of one's own is still followed
  own.write('home/mine.json', '{}\n'); own.link(own.at('home/mine.json'), LOCAL)
  own.does(() => { assert.equal(own.claude('rskill'), 'off'); assert.equal(own.read(SHARED), '{}\n') }, 'off', 'rskill', { ...REPO, ...CC })
})
test('local-is-shared: in a worktree the shared settings of the main folder count too', t => {
  const l = sharedRepo(t)
  l.worktree(); l.link(l.at(SHARED), 'wt/.claude/settings.local.json')
  l.refused('wt/.claude/settings.local.json', SAME, 'off', 'rskill', { ...REPO, ...CC, cwd: 'wt' })
})
test('local-is-shared: one that became such a link after the preview is refused before anything is written', t => {
  const l = sharedRepo(t), plan = () => l.plan('off', 'rskill', { ...REPO, ...CC })
  l.write(LOCAL, '{}\n')
  const p = plan()
  assert.equal(p.ok, true, p.why)
  fs.rmSync(l.at(LOCAL)); l.link('settings.json', LOCAL)
  const before = l.tree(), r = applyChanges(plan, { homeDir: l.home, expect: p.seen })
  assert.equal(r.ok, false); assert.equal(r.moved, true); assert.equal(r.plan.ok, false); assert.match(r.plan.why, SAME)
  assert.deepEqual(l.tree().filter(x => !x.includes('.mamemop-backups')), before); assert.equal(l.read(SHARED), '{}\n')
})

test('fifo: a named pipe in place of settings never makes a plan wait', t => {
  // In a process of its own, because a plan that waits would stop this one too.
  const ask = (l, who) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../src/skill-plan.mjs', import.meta.url)), 'plan'], { input: JSON.stringify({ request: { action: 'off', scope: 'user', who, folder: 'alpha' }, where: { home: l.home, cwd: l.repo } }), encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' }))
  const pipe = (l, rel) => { fs.rmSync(l.at(rel), { force: true }); fs.mkdirSync(path.dirname(l.at(rel)), { recursive: true }); execFileSync('mkfifo', [l.at(rel)]) }
  for (const codex of [false, true]) {
    const l = lab(t, { codex })
    pipe(l, CONFIG)
    for (const who of ['codex', 'both']) { const p = ask(l, who); assert.equal(p.ok, false); assert.equal(p.file, l.at(CONFIG)); assert.match(p.why, /config\.toml is not a regular file/) }
    assert.equal(ask(l, 'claude-code').ok, true)
  }
  const profile = lab(t)
  pipe(profile, 'home/.codex/work.config.toml')
  assert.equal(ask(profile, 'codex').ok, true)
  const claude = lab(t)
  pipe(claude, USER)
  assert.match(ask(claude, 'claude-code').why, /not a regular file/)
})

test('7, 8: a value or a skill of the same name that turned up since the preview stops it, and the new plan is given back', t => {
  const l = lab(t), args = ['off', 'solo', CC]
  for (const meddle of [() => l.write(USER, over({ solo: 'name-only' })), () => l.skill('repo/.claude/skills/solo')]) {
    const seen = l.plan(...args).seen; meddle(); const before = l.tree()
    const r = applyChanges(() => l.plan(...args), { expect: seen, homeDir: l.home })
    assert.deepEqual([r.ok, r.moved, r.plan.ok], [false, true, true]); assert.notDeepEqual(r.plan.seen, seen); assert.deepEqual(l.tree(), before)
  }
})
test('Codex is started once for a preview and once for the change, unless its settings are different by then', t => {
  const l = lab(t), p = l.plan('off', 'alpha'); assert.equal(l.calls(), 1)
  const r = applyChanges(() => l.plan('off', 'alpha', { known: p.codex }), { expect: p.seen, homeDir: l.home })
  assert.ok(r.ok, r.why); assert.equal(l.calls(), 2); undoRecord(r.id, { homeDir: l.home }); assert.equal(l.calls(), 2)
  fs.appendFileSync(l.at(CONFIG), '# more\n'); assert.equal(l.plan('off', 'alpha', { known: p.codex }).ok, true); assert.equal(l.calls(), 3)
})
test('planLater says the same without blocking, and can be stopped; a Codex that hangs ends in a refusal in time', async t => {
  const l = lab(t), request = { action: 'off', scope: 'user', who: 'both', folder: 'alpha' }, where = { home: l.home, cwd: l.repo }, later = () => new Promise(done => planLater(request, where, done))
  assert.equal(asksCodex(request, where), true); assert.equal(asksCodex({ ...request, who: 'claude-code' }, where), false)
  assert.deepEqual((await later()).seen, planSkill(request, where).seen)
  l.write('hang', ''); const before = l.tree(), start = performance.now(), p = await later(), ms = performance.now() - start
  assert.match(p.why, /no answer within 3 seconds/); assert.equal(p.file, l.at(CONFIG)); assert.ok(ms < 3500, `${ms} ms`); assert.deepEqual(l.tree(), before)
  let called = false; const n = l.calls(), stop = planLater(request, where, () => { called = true })
  for (let i = 0; i < 100 && l.calls() === n; i++) await new Promise(done => setTimeout(done, 20))
  stop(); for (let i = 0; i < 60 && fs.readdirSync(l.at('tmp')).length; i++) await new Promise(done => setTimeout(done, 50))
  assert.deepEqual([called, fs.readdirSync(l.at('tmp'))], [false, []])
})

// ---- deleting ----
/** Everything a move could change, for every folder, file and link below here. The change time of what was moved itself is not one of them. */
const deep = dir => [dir, ...fs.readdirSync(dir, { recursive: true }).sort().map(f => path.join(dir, f))].map(p => { const s = fs.lstatSync(p, { bigint: true }); return [p, s.ino, s.mode, s.size, s.mtimeNs, s.isSymbolicLink() ? fs.readlinkSync(p) : ''].join(' ') })
const kindsOf = p => p.notes.map(n => n.kind), noteOf = (p, kind) => p.notes.find(n => n.kind === kind), ALWAYS = ['copy-stays', 'not-searched']
const there = (l, ...rels) => rels.map(rel => fs.lstatSync(l.at(rel), { throwIfNoEntry: false }) !== undefined)
const DEL = (l, folder, more) => l.plan('delete', folder, more)
/** Planned without writing, applied, looked at and undone: the very same folders and links are back. Gives the plan. */
function deletes(l, look, folder, more) {
  const before = l.tree(), p = DEL(l, folder, more)
  assert.equal(p.ok, true, p.why); assert.deepEqual(l.tree(), before, 'a plan writes nothing')
  const moved = p.changes.filter(c => c.via === 'tree').map(c => c.from), was = moved.map(deep)
  const r = applyChanges(p, { homeDir: l.home })
  assert.equal(r.ok, true, r.why); look(p)
  const back = undoRecord(r.id, { homeDir: l.home })
  assert.equal(back.ok, true, back.why); assert.equal(back.discarded, true)
  assert.deepEqual([l.tree(), moved.map(deep)], [before, was]); assert.deepEqual(fs.readdirSync(l.at('tmp')), [])
  return p
}
const names = (l, p) => p.changes.map(c => `${c.via} ${path.relative(l.root, c.from ?? c.file)}`)
const claudeHas = (l, folder, dir = 'home/.claude/skills') => fs.existsSync(l.at(dir, folder, 'SKILL.md'))

for (const scope of ['user', 'repo']) for (const who of ['both', 'claude-code', 'codex']) test(`delete ${scope}, ${who}: what is in the place goes, with what was set for it, and comes back whole`, t => {
  const l = lab(t), folder = scope === 'user' ? 'cp' : 'rskill', at = scope === 'user' ? 'home' : 'repo', cc = `${at}/.claude/skills/${folder}`, cx = `${at}/.agents/skills/${folder}`, file = scope === 'user' ? USER : LOCAL
  if (scope === 'user') { l.skill(cc); l.skill(cx) }
  l.write(file, over({ [folder]: 'off', beta: 'off' })); l.rule(`path = "${l.at(cx, 'SKILL.md')}"`); l.rule(`path = "${l.md('beta')}"`)
  deletes(l, p => {
    assert.deepEqual(names(l, p), [...(who !== 'codex' ? [`tree ${cc}`] : []), ...(who !== 'claude-code' ? [`tree ${cx}`] : []), ...(who !== 'codex' ? [`json ${file}`] : []), ...(who !== 'claude-code' ? [`codex-rule ${CONFIG}`] : [])])
    assert.deepEqual(there(l, cc, cx), [who === 'codex', who === 'claude-code'])
    assert.deepEqual(JSON.parse(l.read(file)), over(who === 'codex' ? { [folder]: 'off', beta: 'off' } : { beta: 'off' }))
    assert.equal(l.read(CONFIG).includes(l.at(cx)), who === 'claude-code'); assert.ok(l.read(CONFIG).includes(l.md('beta')))
    assert.equal(p.codex !== null, who !== 'claude-code')
  }, folder, { who, scope })
})

// shape: [set up, folder, more, the place that has to be named]
const NEEDED = {
  chain: [l => { l.skill('home/dot/x-ch'); l.link(l.at('home/dot/x-ch'), 'home/.agents/skills/x-ch'); l.link('../../.agents/skills/x-ch', 'home/.claude/skills/x-ch') }, 'x-ch', CX, '~/.claude/skills/x-ch (Claude Code)'],
  difname: [l => { l.skill('home/.agents/skills/x-bar'); l.link('../../.agents/skills/x-bar', 'home/.claude/skills/x-foo') }, 'x-bar', {}, '~/.claude/skills/x-foo (Claude Code)'],
  repo2user: [l => { l.skill('home/.agents/skills/x-u'); l.link(l.at('home/.agents/skills/x-u'), 'repo/.claude/skills/x-u') }, 'x-u', CX, 'repo/.claude/skills/x-u (Claude Code)'],
  user2repo: [l => { l.skill('repo/.claude/skills/x-r'); l.link(l.at('repo/.claude/skills/x-r'), 'home/.claude/skills/x-r') }, 'x-r', { ...CC, ...REPO }, '~/.claude/skills/x-r (Claude Code)'],
  gstack: [l => { l.skill('home/.claude/skills/x-pack'); l.skill('home/.claude/skills/x-pack/x-inner'); l.link(l.at('home/.claude/skills/x-pack/x-inner/SKILL.md'), 'home/.claude/skills/x-inner/SKILL.md') }, 'x-pack', CC, '~/.claude/skills/x-inner (Claude Code)'],
  parentlink: [l => { fs.rmSync(l.at('home/.claude/skills'), { recursive: true }); l.link('../.agents/skills', 'home/.claude/skills') }, 'alpha', CX, '~/.claude/skills/alpha (Claude Code)'],
  codexlink: [l => l.link(l.at('home/.codex/skills/cxonly'), 'home/.claude/skills/cxonly'), 'cxonly', CX, '~/.claude/skills/cxonly (Claude Code)'],
  linked: [() => {}, 'alpha', CX, '~/.claude/skills/alpha (Claude Code)'],
}
for (const [name, [setup, folder, more, place]] of Object.entries(NEEDED)) test(`${name}: what would break somewhere else is refused, with its name, and off is the way`, t => {
  const l = lab(t); setup(l)
  const before = l.tree(), p = DEL(l, folder, more)
  assert.equal(p.ok, false); assert.ok(p.breaks.some(b => b.endsWith(place)), p.why); assert.match(p.why, /this would stop working: .*You can turn it off instead/); assert.deepEqual(l.tree(), before)
})
test('a link into the folder that is spelled with other capitals counts on a Mac', { skip: process.platform !== 'darwin' && 'only a Mac takes them for the same' }, t => {
  const l = lab(t); l.link('../../.Agents/skills/BETA', 'home/.claude/skills/loud')
  assert.ok(DEL(l, 'beta').breaks.some(b => b.includes('/loud')))
})
test('repodir, homerepo: a folder that is really the one of the user is no skill of the project', t => {
  const l = lab(t); fs.rmSync(l.at('repo/.claude/skills'), { recursive: true }); l.link(l.at('home/.claude/skills'), 'repo/.claude/skills')
  assert.equal(l.refused('home/.claude/skills/solo', /is there for all projects/, 'delete', 'solo', { ...CC, ...REPO }).elsewhere, true)
  execFileSync('git', ['-C', l.home, 'init', '-q']); for (const cwd of ['home', 'home/.agents']) l.refused('home', /is your home folder/, 'delete', 'alpha', { ...REPO, cwd })
})
test('parentlink, codexcopy-delete, codexlink, chain: for both, every place goes once, and the files behind a link stay', t => {
  let l = lab(t); NEEDED.parentlink[0](l)
  deletes(l, p => { assert.deepEqual(names(l, p), ['tree home/.claude/skills/alpha']); assert.deepEqual(there(l, 'home/.agents/skills/alpha'), [false]) }, 'alpha')
  l = lab(t); l.skill('home/.codex/skills/alpha')
  deletes(l, () => assert.deepEqual(there(l, 'home/.claude/skills/alpha', 'home/.agents/skills/alpha', 'home/.codex/skills/alpha'), [false, false, false]), 'alpha')
  l = lab(t); NEEDED.codexlink[0](l)
  deletes(l, () => assert.deepEqual(there(l, 'home/.claude/skills/cxonly', 'home/.codex/skills/cxonly'), [false, false]), 'cxonly')
  l = lab(t); NEEDED.chain[0](l)
  const p = deletes(l, () => assert.deepEqual(there(l, 'home/.claude/skills/x-ch', 'home/.agents/skills/x-ch', 'home/dot/x-ch/SKILL.md'), [false, false, true]), 'x-ch')
  assert.deepEqual(noteOf(p, 'link-only').paths, ['~/dot/x-ch'])
  assert.deepEqual([noteOf(DEL(l, 'x-ch', CC), 'link-only').paths, noteOf(DEL(l, 'x-ch', CC), 'stays').paths], [['~/dot/x-ch'], ['~/.agents/skills/x-ch']])
})
test('nested, otheragents: what goes with it and what will lead nowhere is said', t => {
  const l = lab(t); l.skill('home/.agents/skills/x-pack'); l.skill('home/.agents/skills/x-pack/deep/x-inner')
  assert.deepEqual(noteOf(deletes(l, () => {}, 'x-pack', CX), 'inside').names, ['x-inner'])
  const dirs = ['.pi/agent/skills', '.cursor/skills', '.config/opencode/skills', '.gemini/config/skills']
  for (const d of dirs) l.link(l.at('home/.agents/skills/beta'), `home/${d}/beta`)
  l.link('../../.agents/skills/rskill', 'repo/.pi/skills/rskill')
  assert.deepEqual(noteOf(deletes(l, () => {}, 'beta'), 'breaks').places, dirs.map((d, i) => ({ agent: ['pi', 'cursor', 'opencode', 'antigravity'][i], path: `~/${d}/beta` })))
  assert.deepEqual(noteOf(DEL(l, 'rskill', REPO), 'breaks').places.map(p => p.agent), ['pi'])
})
test('dot: a skills folder that is really somewhere else, as in dotfiles, is not taken from there', t => {
  const cases = [ // what becomes a link, where it leads, and the skill
    ['repo/sub/.claude/skills', 'home/dotfiles/skills', 'b', { ...CC, ...REPO, cwd: 'repo/sub' }], ['repo/.claude', 'home/dotfiles/claude', 'b', { ...CC, ...REPO }, 'skills'],
    ['home/.claude/skills', 'home/dotfiles/skills', 'b', CC], ['home/.claude', 'home/dotfiles/claude', 'b', CC, 'skills'], ['home/.agents', 'home/dotfiles/agents', 'b', CX, 'skills'], ['home/.codex/skills', 'other/skills', 'b', {}],
  ]
  for (const [at, to, folder, more, below = ''] of cases) {
    const l = lab(t); fs.rmSync(l.at(at), { recursive: true, force: true }); l.skill(path.join(to, below, folder)); l.link(l.at(to), at)
    if (more.cwd) fs.mkdirSync(l.at(more.cwd), { recursive: true })
    const p = l.refused(path.join(at, below, folder), /is really .*You can turn it off instead/, 'delete', folder, more), real = l.at(to, below, folder)
    assert.equal(p.turnOff, true); assert.ok(p.why.includes(real.startsWith(l.home) ? real.replace(l.home, '~') : real), p.why); assert.ok(fs.existsSync(path.join(real, 'SKILL.md')))
  }
})
test('a home folder and a project that are reached through a link are no reason to refuse', t => {
  const l = lab(t); l.link(l.at('home'), 'h'); l.link(l.at('repo'), 'r')
  for (const more of [CC, { ...CC, ...REPO }]) { const p = planSkill({ action: 'delete', scope: 'user', who: 'both', folder: more.scope ? 'rskill' : 'solo', ...more }, { home: l.at('h'), cwd: l.at('r') }); assert.equal(p.ok, true, p.why) }
  const both = lab(t); fs.rmSync(both.at('home/.agents/skills'), { recursive: true }); both.link('../.codex/skills', 'home/.agents/skills')
  deletes(both, () => assert.deepEqual(there(both, 'home/.codex/skills/cxonly'), [false]), 'cxonly', CX)
})
test('shared: settings that are really the shared ones of the project, at any level, are not changed', t => {
  for (const at of ['repo/.claude/settings.json', 'repo/sub/.claude/settings.json', 'repo/elsewhere/.claude/settings.json']) for (const hard of [false, true]) {
    if (hard && at.includes('elsewhere')) continue // nothing leads there from here
    const l = lab(t); l.write(at, over({ rskill: 'off' })); fs.mkdirSync(l.at('repo/sub'), { recursive: true }); fs.rmSync(l.at(LOCAL), { force: true })
    if (hard) fs.linkSync(l.at(at), l.at(LOCAL)); else l.link(l.at(at), LOCAL)
    const was = l.read(at), more = { ...CC, ...REPO, cwd: 'repo/sub' }
    const p = deletes(l, () => assert.equal(l.read(at), was), 'rskill', more)
    assert.deepEqual([names(l, p), noteOf(p, 'setting-stays').file], [['tree repo/.claude/skills/rskill'], l.at(at)])
    l.refused(LOCAL, /everyone in this project shares/, 'on', 'rskill', more)
  }
})
test('credential: a SKILL.md that is really a file with passwords is not opened for its name', t => {
  const l = lab(t), reads = []; l.write('home/.env', 'name: dummy\n'); l.write(CONFIG, '[[skills.config]]\nname = "dummy"\nenabled = false\n')
  l.link(l.at('home/.env'), 'home/.agents/skills/direct/SKILL.md'); l.link('.env', 'home/hop'); l.link(l.at('home/hop'), 'home/.agents/skills/hops/SKILL.md')
  l.write('home/plain', 'name: dummy\n'); l.link(l.at('home/plain'), 'home/w/.env'); l.link(l.at('home/w/.env'), 'home/.agents/skills/through/SKILL.md')
  for (const name of ['readFileSync', 'openSync']) { const old = fs[name]; t.mock.method(fs, name, (p, ...a) => { reads.push(String(p)); return old.call(fs, p, ...a) }) }
  for (const folder of ['direct', 'hops', 'through']) { const p = DEL(l, folder, CX); assert.equal(p.ok, true, p.why) }
  assert.ok(reads.includes(l.at(CONFIG))); assert.deepEqual(reads.filter(p => /\.env$|hop$|plain$|SKILL\.md$/.test(p)), [])
})
test('fifo: a worktree record that is a named pipe does not stop the plan', { skip: process.platform === 'win32' }, t => {
  const l = lab(t); fs.mkdirSync(l.at('repo/.git/worktrees/w'), { recursive: true }); execFileSync('mkfifo', [l.at('repo/.git/worktrees/w/gitdir')])
  const code = `import(${JSON.stringify(new URL('../src/skill-plan.mjs', import.meta.url).href)}).then(m => console.log(m.planSkill({ action: 'delete', scope: 'repo', who: 'claude-code', folder: 'rskill' }, { home: ${JSON.stringify(l.home)}, cwd: ${JSON.stringify(l.at('repo'))} }).ok))`
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 10000 }).trim(), 'true')
})
test('case: only the folder that is spelled like this goes', t => {
  const l = lab(t); l.skill('home/.agents/skills/X-Case'); l.skill('home/.claude/skills/x-case')
  const p = deletes(l, () => assert.deepEqual(fs.readdirSync(l.at('home/.agents/skills')).includes('X-Case'), true), 'x-case')
  assert.deepEqual(noteOf(p, 'not-there'), { kind: 'not-there', agent: 'codex' })
})
test('cwd: the folder mamemop was started in does not go', t => {
  const l = lab(t); fs.mkdirSync(l.at('repo/.claude/skills/rskill/scripts'))
  for (const cwd of ['repo/.claude/skills/rskill', 'repo/.claude/skills/rskill/scripts']) l.refused('repo/.claude/skills/rskill', /mamemop was started in/, 'delete', 'rskill', { ...CC, ...REPO, cwd })
})
test('twin, del-user-twin, del-repo-twin: while another skill has the name, its "off" stays', t => {
  const l = lab(t); l.skill('repo/.claude/skills/solo'); l.write(USER, over({ solo: 'off' }))
  let p = deletes(l, () => assert.equal(l.claude('solo'), 'off'), 'solo', CC)
  assert.deepEqual([names(l, p), noteOf(p, 'stays').paths, noteOf(p, 'setting-kept').file], [['tree home/.claude/skills/solo'], [l.at('repo/.claude/skills/solo')], '~/.claude/settings.json'])
  fs.rmSync(l.at(USER)); l.write(LOCAL, over({ solo: 'off' }))
  p = deletes(l, () => assert.equal(l.claude('solo'), 'off'), 'solo', { ...CC, ...REPO }); assert.ok(noteOf(p, 'setting-kept'))
  p = DEL(l, 'rskill', { ...CC, ...REPO }); assert.equal(noteOf(p, 'stays'), undefined)
  l.write(LOCAL, over({ rskill: 'off' })); assert.deepEqual(names(l, DEL(l, 'rskill', { ...CC, ...REPO })), ['tree repo/.claude/skills/rskill', `json ${LOCAL}`])
  l.worktree(); p = DEL(l, 'rskill', { ...CC, ...REPO }) // the settings of the main folder count in a worktree too, and it has the skill
  assert.deepEqual([names(l, p), noteOf(p, 'stays').paths, kindsOf(p).includes('one-worktree')], [['tree repo/.claude/skills/rskill'], [l.at('wt/.claude/skills/rskill')], true])
})
test('settings elsewhere that turn it off, and settings nobody can read, stay and are named', t => {
  const l = lab(t); l.write(SHARED, over({ solo: 'off' }))
  assert.equal(noteOf(deletes(l, () => {}, 'solo', CC), 'setting-stays').file, l.at(SHARED))
  l.write(USER, over({ solo: false })); assert.match(noteOf(deletes(l, () => {}, 'solo', CC), 'setting-unread').why, /value for "solo"/)
  l.write(SHARED, over({ rskill: 'off' })); l.link('settings.json', LOCAL)
  assert.deepEqual(names(l, deletes(l, () => {}, 'rskill', { ...CC, ...REPO })), ['tree repo/.claude/skills/rskill'])
})
test('command-twin: the command that takes over the name is announced, unless a skill keeps it', t => {
  const l = lab(t); l.write('home/.claude/commands/solo.md', 'x')
  assert.deepEqual(noteOf(DEL(l, 'solo', CC), 'command-runs').paths, ['~/.claude/commands/solo.md']); l.skill('repo/.claude/skills/solo'); assert.equal(noteOf(DEL(l, 'solo', CC), 'command-runs'), undefined)
})
test('link-delete, quote-delete: a rule by path goes, however the path is written, and nothing around it', t => {
  const l = lab(t); l.skill('home/dot/linked'); for (const d of ['.agents', '.claude']) l.link(l.at('home/dot/linked'), `home/${d}/skills/skill-l`)
  l.skill('home/.agents/skills/x-q"u'); const plain = l.read(CONFIG)
  for (const [folder, p] of [['skill-l', `"${l.at('home/dot/linked/SKILL.md')}"`], ['skill-l', `"${l.at('home/.agents/skills/skill-l/SKILL.md')}"`], ['x-q"u', `'${l.at('home/.agents/skills/x-q"u/SKILL.md')}'`], ['x-q"u', JSON.stringify(l.at('home/.agents/skills/x-q"u/SKILL.md'))]]) {
    l.write(CONFIG, plain + '# above\n'); l.rule(`path = ${p}`); l.rule(`path = ${p} # again`); fs.appendFileSync(l.at(CONFIG), '\n# below\n[tools]\nweb_search = true\n')
    deletes(l, () => assert.equal(l.read(CONFIG), `${plain}# above\n\n# below\n[tools]\nweb_search = true\n`), folder)
  }
})
test('an edit of config.toml after the delete stays, and the rule goes back to its place', t => {
  const l = lab(t); l.skill('home/.agents/skills/ruled'); const md = l.at('home/.agents/skills/ruled/SKILL.md')
  for (const eol of ['\n', '\r\n']) {
    l.write(CONFIG, `model = "x"\n\n# mine\n[[skills.config]]\npath = "${l.md('beta')}"\nenabled = false\n\n# why\n[[skills.config]]\npath = "${md}"\nenabled = false\n\n# for tools\n[tools]\nweb_search = true\n`.replace(/\n/g, eol))
    const was = l.read(CONFIG), r = applyChanges(DEL(l, 'ruled'), { homeDir: l.home }); assert.ok(r.ok, r.why)
    fs.appendFileSync(l.at(CONFIG), `[projects."/new"]${eol}trust_level = "trusted"${eol}`)
    const back = undoRecord(r.id, { homeDir: l.home }); assert.equal(back.ok, true, back.why)
    assert.equal(l.read(CONFIG), `${was}[projects."/new"]${eol}trust_level = "trusted"${eol}`)
  }
})
test('tilde-delete: rules with ~ or a name stay, and it is said that they will still count', t => {
  const l = lab(t), plain = l.read(CONFIG), mine = `path = "${l.md('beta')}"`
  for (const [rules, calls] of [[['path = "~/.agents/skills/beta/SKILL.md"'], 0], [['name = "beta"'], 0], [[mine, 'path = "~/.agents/skills/beta/SKILL.md"'], 1], [[mine], 1], [[], 0], [['name = "alpha"'], 0]]) {
    l.write(CONFIG, plain); rules.forEach(r => l.rule(r)); const n = l.calls(), p = DEL(l, 'beta')
    assert.deepEqual([!!noteOf(p, 'rule-stays'), p.changes.filter(c => c.via === 'codex-rule').length, l.calls() - n], [/~|"beta"/.test(rules.join()) , rules.includes(mine) ? 1 : 0, calls], rules.join())
    assert.equal(asksCodex({ action: 'delete', scope: 'user', who: 'both', folder: 'beta' }, { home: l.home, cwd: l.repo }), calls === 1)
  }
  l.write(CONFIG, `[skills]\nconfig = [ { path = "${l.md('beta')}", enabled = false } ]\n`); assert.ok(noteOf(deletes(l, () => {}, 'beta'), 'rule-stays'))
})
test('a rule that is about a skill of another place too stays', t => {
  const l = lab(t); l.skill('home/dot/two'); l.link(l.at('home/dot/two'), 'home/.agents/skills/two'); l.link(l.at('home/dot/two'), 'repo/.agents/skills/two'); l.rule(`path = "${l.at('home/dot/two/SKILL.md')}"`)
  const p = deletes(l, () => {}, 'two', CX); assert.deepEqual([names(l, p), noteOf(p, 'rule-kept').paths], [['tree home/.agents/skills/two'], [l.at('repo/.agents/skills/two')]])
})
test('no-codex: without a rule the folder goes, with one it is refused', t => {
  const l = lab(t, { codex: false }); deletes(l, () => assert.deepEqual(there(l, 'home/.claude/skills/alpha', 'home/.agents/skills/alpha'), [false, false]), 'alpha')
  l.write(CONFIG, ''); l.rule(`path = "${l.md('alpha')}"`); l.refused(CONFIG, /has a rule for this skill.*the codex command was not found/, 'delete')
  l.write(CONFIG, `[[skills.config]]\npath = "${l.md('alpha')}"\nenabled = \n`); l.refused(CONFIG, /cannot read/, 'delete')
})
test('empty-delete, ctor, proto: odd settings and odd names', t => {
  const l = lab(t); for (const n of ['constructor', '__proto__']) l.skill(`home/.claude/skills/${n}`)
  l.write(USER, ''); deletes(l, () => {}, 'alpha')
  l.write(USER, over({})); for (const n of ['constructor', '__proto__']) deletes(l, p => { assert.equal(p.changes.length, 1); assert.equal(claudeHas(l, n), false) }, n, CC)
})
test('a locked or read-only place is refused in the preview', t => {
  const l = lab(t); l.write(USER, over({ solo: 'off' })); fs.chmodSync(l.at(USER), 0o444); l.refused(USER, /read-only/, 'delete', 'solo', CC); fs.chmodSync(l.at(USER), 0o644)
  for (const dir of ['home/.claude/skills', 'home/.claude/skills/solo']) { fs.chmodSync(l.at(dir), 0o555); try { l.refused('home/.claude/skills/solo', /cannot be opened or changed/, 'delete', 'solo', CC) } finally { fs.chmodSync(l.at(dir), 0o755) } }
})
test('what is always said: the copy stays, Git shows it when the home folder is a repository, and not everywhere was looked', t => {
  const l = lab(t); assert.deepEqual(kindsOf(DEL(l, 'solo', CC)), ALWAYS)
  execFileSync('git', ['-C', l.home, 'init', '-q']); assert.ok(kindsOf(DEL(l, 'solo', CC)).includes('copy-untracked')); l.write('home/.gitignore', '.mamemop-backups\n'); assert.deepEqual(kindsOf(DEL(l, 'solo', CC)), ALWAYS)
})
test('5, 6: a skill that became a link, was installed again or edited after the preview is not deleted', t => {
  const at = 'home/.claude/skills/solo'
  for (const [meddle, ok] of [[l => { fs.rmSync(l.at(at), { recursive: true }); l.link('../../.agents/skills/alpha', at) }, true], [l => { fs.rmSync(l.at(at), { recursive: true }); l.skill(at) }, true], [l => fs.appendFileSync(l.at(at, 'SKILL.md'), 'more\n'), true], [l => l.write(`${at}/new.txt`, 'x'), true], [l => l.link(l.at(at), 'repo/.claude/skills/uses-it'), false], [l => fs.rmSync(l.at(at), { recursive: true }), false]]) {
    const l = lab(t), { seen, changes } = DEL(l, 'solo', CC); meddle(l); const before = l.tree()
    const r = applyChanges(() => DEL(l, 'solo', CC), { expect: seen, homeDir: l.home })
    assert.deepEqual([r.ok, r.moved, r.plan.ok], [false, true, ok]); assert.deepEqual(l.tree(), before)
    const old = applyChanges({ label: 'x', changes }, { homeDir: l.home }) // the engine says the same without being asked for a new plan
    if (ok) assert.match(old.why, /since the preview|just now/); if (ok) assert.deepEqual(l.tree(), before)
  }
})
test('4: off, then deleted: the delete is undone first, and then both are gone', t => {
  const l = lab(t), start = l.tree(), args = ['rskill', { ...CX, ...REPO }], o = { homeDir: l.home }
  const off = applyChanges(l.plan('off', ...args), o), del = applyChanges(DEL(l, ...args), o); assert.ok(off.ok && del.ok, del.why)
  const now = l.tree(), no = undoRecord(off.id, o); assert.deepEqual([no.ok, l.tree()], [false, now]); assert.match(no.why, /undone first/)
  assert.ok(undoRecord(del.id, o).ok); assert.equal(l.codexSays('rskill', 'repo/.agents/skills'), 'off'); assert.ok(undoRecord(off.id, o).ok); assert.deepEqual(l.tree(), start)
})

// ---- many skills as one change ----
/** plan: for these folders, each { name, real } as a list has them. at: where each of them is, below the lab. */
function many(l, { cwd = 'repo' } = {}) {
  const items = (...rels) => rels.map(rel => ({ name: path.basename(rel), real: l.at(rel) })), where = { home: l.home, cwd: l.at(cwd) }
  const plan = (action, list, { who = 'both', scope = 'user', ...more } = {}) => planSkills({ action, scope, who, items: list }, { ...where, ...more })
  const apply = (p, request) => applyChanges(() => planSkills(request, { ...where, known: p.codex }), { expect: p.seen, homeDir: l.home })
  const undo = r => undoRecord(r.id, { homeDir: l.home })
  return { items, where, plan, apply, undo, states: p => Object.fromEntries((p.items ?? []).map(i => [i.name, i.state])), off: () => Object.keys(JSON.parse(l.read(USER) ?? '{}').skillOverrides ?? {}), rules: () => (l.read(CONFIG) ?? '').split('[[skills.config]]').length - 1 }
}
const HUB = n => `home/.agents/skills/${n}`

test('group: all on goes off and all off goes on, as one change with one undo', t => {
  const l = lab(t), m = many(l), list = m.items(HUB('alpha'), HUB('beta')), before = l.tree(), p = m.plan('off', list)
  assert.equal(p.ok, true, p.why); assert.deepEqual(l.tree(), before)
  assert.deepEqual([m.states(p), p.label, p.changes.map(c => c.via), p.items.map(i => i.agents)], [{ alpha: 'change', beta: 'change' }, 'skills-off', ['json', 'json', 'codex-skill', 'codex-skill'], [['claude-code', 'codex'], ['claude-code', 'codex']]])
  const r = m.apply(p, { action: 'off', scope: 'user', who: 'both', items: list }); assert.ok(r.ok, r.why)
  for (const n of ['alpha', 'beta']) assert.deepEqual([l.claude(n), l.codexSays(n)], ['off', 'off'])
  const again = m.plan('off', list); assert.deepEqual([again.ok, again.why, again.file, m.states(again)], [false, 'These skills are off already', null, { alpha: 'already', beta: 'already' }])
  const mid = l.tree(), on = m.plan('on', list), q = applyChanges(on, { homeDir: l.home }); assert.ok(q.ok, q.why)
  for (const n of ['alpha', 'beta']) assert.deepEqual([l.claude(n), l.codexSays(n)], ['on', 'on'])
  assert.ok(m.undo(q).ok); assert.deepEqual(l.tree().filter(x => !x.includes('.mamemop')), mid.filter(x => !x.includes('.mamemop')))
  assert.ok(m.undo(r).ok); assert.deepEqual(l.tree(), before)
})
test('group: only what is not as wanted yet is written, so one undo brings the mixed states back', t => {
  const l = lab(t), m = many(l); l.write(USER, over({ alpha: 'off' })); l.rule(`path = "${l.md('beta')}"`)
  l.skill(HUB('gamma')); l.write(USER, over({ alpha: 'off', solo: 'off' })); const before = l.tree(), n = l.calls()
  const p = m.plan('off', m.items(HUB('alpha'), HUB('beta'), HUB('gamma'), 'home/.claude/skills/solo', 'home/nowhere'))
  assert.equal(l.calls(), n + 1, 'also when some are off already')
  assert.deepEqual(m.states(p), { alpha: 'change', beta: 'change', gamma: 'change', solo: 'already', nowhere: 'skipped' })
  assert.deepEqual(p.items.map(i => i.agents), [['codex'], ['claude-code'], ['codex'], [], []]); assert.equal(p.items.at(-1).why, null)
  assert.deepEqual(p.changes.map(c => c.path?.[1] ?? path.basename(path.dirname(c.skill))), ['beta', 'alpha', 'gamma'])
  const r = applyChanges(p, { homeDir: l.home }); assert.ok(r.ok, r.why); assert.equal(m.rules(), 3)
  assert.ok(m.undo(r).ok); assert.deepEqual(l.tree(), before)
})
test('group: a skill that one tool cannot turn is left out for both, and the others change', t => {
  const l = lab(t), m = many(l); l.skill(HUB('gamma')); l.write(SHARED, over({ alpha: 'on' })); l.rule('name = "beta"')
  const before = l.tree(), p = m.plan('on', m.items(HUB('beta'), HUB('gamma')))
  assert.deepEqual([p.ok, p.why, m.states(p)], [false, 'None of these skills can be turned on here', { beta: 'skipped', gamma: 'already' }]); assert.match(p.items[0].why, /config\.toml has another rule .* by hand first/)
  const q = m.plan('off', m.items(HUB('alpha'), HUB('beta'), HUB('gamma')))
  assert.deepEqual(m.states(q), { alpha: 'skipped', beta: 'change', gamma: 'change' }); assert.match(q.items[0].why, /^~?.*settings\.json is stronger, and has this skill on/)
  assert.ok(!JSON.stringify(q.changes).includes('alpha')); assert.deepEqual(q.items[1].agents, ['claude-code'])
  const r = applyChanges(q, { homeDir: l.home }); assert.ok(r.ok, r.why); assert.equal(l.codexSays('alpha'), 'on'); assert.ok(m.undo(r).ok); assert.deepEqual(l.tree(), before)
})
test('group: a rule by name stops only the skill it is about', t => {
  const l = lab(t), m = many(l), n0 = l.calls(); l.write(USER, over({ alpha: 'off', beta: 'off' })); l.rule('name = "beta"'); l.rule(`path = "${l.md('alpha')}"`)
  const p = m.plan('on', m.items(HUB('alpha'), HUB('beta'))); assert.equal(l.calls(), n0 + 1)
  assert.deepEqual(m.states(p), { alpha: 'change', beta: 'skipped' }); assert.deepEqual(p.items[0].agents, ['claude-code', 'codex'])
  const r = applyChanges(p, { homeDir: l.home }); assert.ok(r.ok, r.why); assert.deepEqual([l.claude('alpha'), l.codexSays('alpha'), l.claude('beta')], ['on', 'on', 'off'])
})
test('group: nothing that o works on, and a file that cannot be changed, stop it with one reason', t => {
  const l = lab(t), m = many(l); l.skill('home/.pi/agent/skills/pionly')
  const none = m.plan('off', m.items('home/.pi/agent/skills/pionly')); assert.deepEqual([none.ok, none.file, none.elsewhere, none.items[0].state, none.items[0].why], [false, null, undefined, 'skipped', null])
  const before = l.read(CONFIG), list = m.items(HUB('alpha'), HUB('beta')), n = l.calls()
  l.write(USER, '{ broken'); let p = m.plan('off', list); assert.deepEqual([p.ok, p.file, p.items], [false, l.at(USER), undefined]); assert.match(p.why, /not valid JSON/); assert.equal(l.calls(), n)
  assert.equal(m.plan('off', list, CX).ok, true, 'the other tool alone still works'); fs.rmSync(l.at(USER))
  fs.writeFileSync(l.at(CONFIG), `${before}[broken`); p = m.plan('off', list); assert.deepEqual([p.ok, p.file, l.calls()], [false, l.at(CONFIG), n + 1]); assert.match(p.why, /config\.toml /)
  fs.rmSync(l.at(CONFIG)); fs.mkdirSync(l.at(CONFIG)); p = m.plan('off', list); assert.deepEqual([p.ok, p.file], [false, l.at(CONFIG)]); assert.equal(m.plan('off', list, CC).ok, true)
  fs.rmdirSync(l.at(CONFIG)); l.write(CONFIG, before); l.write('hang', ''); const start = performance.now(); p = m.plan('off', list); assert.match(p.why, /no answer within 3 seconds/); assert.ok(performance.now() - start < 3500)
})
test('group: settings of the other scope and skills of the same name there are neither read as a reason nor touched', t => {
  const l = lab(t), m = many(l); l.skill('repo/.claude/skills/alpha'); l.skill('repo/.agents/skills/alpha'); l.write(LOCAL, '{ broken'); l.write(SHARED, '[]')
  const theirs = () => l.tree().filter(x => x.startsWith('repo/')), before = theirs(), p = m.plan('off', m.items(HUB('alpha'), HUB('beta')))
  assert.equal(p.ok, true, p.why); assert.ok(p.changes.every(c => c.file.startsWith(l.home) && !c.skill?.startsWith(l.repo)))
  assert.deepEqual(p.notes.find(n => n.kind === 'same-name').paths, [l.at('repo/.claude/skills/alpha')])
  assert.ok(applyChanges(p, { homeDir: l.home }).ok); assert.deepEqual(theirs(), before)
  const away = m.plan('off', m.items('repo/.agents/skills/rskill', 'repo/.claude/skills/rskill')); assert.deepEqual([away.ok, away.elsewhere], [false, true])
  const mixed = m.plan('on', m.items(HUB('alpha'), 'repo/.agents/skills/rskill')); assert.deepEqual(m.states(mixed), { alpha: 'change', rskill: 'skipped' }); assert.match(mixed.items[1].why, /belongs to this project/)
})
test('group: in a project everything goes where that project keeps it', t => {
  const l = lab(t), m = many(l), before = l.tree(), p = m.plan('off', m.items('repo/.agents/skills/rskill', 'repo/.claude/skills/rskill'), REPO)
  assert.deepEqual(p.changes.map(c => c.file), [l.at(LOCAL), l.at(CONFIG)]); assert.deepEqual(p.items.map(i => i.agents), [['codex'], ['claude-code']]); assert.deepEqual(p.notes.map(n => n.kind).sort(), ['untracked', 'user-file'])
  const r = applyChanges(p, { homeDir: l.home }); assert.ok(r.ok, r.why); assert.ok(m.undo(r).ok); assert.deepEqual(l.tree(), before)
})
test('group: what two skills share is written once, and stays when one of them has to stay', t => {
  const l = lab(t), m = many(l); for (const n of ['one', 'two']) { fs.mkdirSync(l.at(HUB(n)), { recursive: true }); fs.symlinkSync(l.md('alpha'), l.at(HUB(n), 'SKILL.md')) }
  const list = m.items(HUB('alpha'), HUB('one'), HUB('two'), HUB('alpha')), p = m.plan('off', list, CX)
  assert.deepEqual([p.items.length, p.changes.length, p.changes[0].skill], [3, 1, l.md('alpha')])
  assert.ok(applyChanges(p, { homeDir: l.home }).ok)
  const k = lab(t), n = many(k); k.link(`../../.agents/skills/alpha`, 'home/.claude/skills/again'); k.write(SHARED, over({ again: 'on' }))
  fs.mkdirSync(k.at(HUB('one'))); fs.symlinkSync(k.md('alpha'), k.at(HUB('one'), 'SKILL.md'))
  const q = n.plan('off', n.items(HUB('alpha'), HUB('one'), HUB('beta'))); assert.deepEqual(n.states(q), { alpha: 'skipped', one: 'skipped', beta: 'change' }); assert.match(q.items[1].why, /shares a setting/)
})
test('group: every name that Claude Code has for a skill goes with it, and what gets lost is said once for all', t => {
  const l = lab(t), m = many(l); l.link('../../.agents/skills/alpha', 'home/.claude/skills/again'); l.write(USER, over({ alpha: 'name-only', beta: 'user-invocable-only' })); l.write('home/.claude/commands/alpha.md', ''); l.write('home/.claude/commands/beta.md', '')
  const p = m.plan('off', m.items(HUB('alpha'), HUB('beta')), CC); assert.deepEqual(p.changes.map(c => c.path[1]).sort(), ['again', 'alpha', 'beta'])
  assert.deepEqual(p.notes, [{ kind: 'value-lost', values: ['alpha ("name-only")', 'beta ("user-invocable-only")'] }, { kind: 'command', paths: ['~/.claude/commands/alpha.md', '~/.claude/commands/beta.md'] }])
})

const SIXTY = Array.from({ length: 60 }, (_, i) => `kit-${String(i).padStart(2, '0')}`)
function sixty(t) {
  const l = lab(t), m = many(l); for (const n of SIXTY) { l.skill(HUB(n)); l.link(`../../.agents/skills/${n}`, `home/.claude/skills/${n}`) }
  l.write(USER, over({ 'kit-03': 'off' })); l.rule(`path = "${l.md('kit-05')}"`)
  return { l, m, request: { action: 'off', scope: 'user', who: 'both', items: m.items(...SIXTY.map(HUB)) } }
}
test('60 skills: Codex is started once for the plan and once for the change, and not for the undo', async t => {
  const { l, m, request } = sixty(t), before = l.tree(), n = l.calls(), p = await new Promise(done => planLater(request, m.where, done))
  assert.equal(p.ok, true, p.why); assert.equal(l.calls(), n + 1); assert.equal(p.changes.length, 118); assert.deepEqual(l.tree(), before)
  const r = m.apply(p, request); assert.ok(r.ok, r.why); assert.equal(l.calls(), n + 2); assert.equal(m.off().length, 60); assert.equal(m.rules(), 60)
  assert.ok(m.undo(r).ok); assert.equal(l.calls(), n + 2); assert.deepEqual(l.tree(), before); assert.deepEqual(fs.readdirSync(l.at('tmp')), [])
})
test('60 skills: when the second file cannot be written, both are as they were to the last byte', t => {
  const { l, m, request } = sixty(t), before = l.tree(), p = m.plan('off', request.items), real = fs.renameSync; let failed = 0
  fs.renameSync = (from, to) => { if (to === l.at(CONFIG)) { failed++; assert.equal(m.off().length, 60, 'the first file is written by then'); throw Object.assign(new Error('EIO'), { code: 'EIO' }) } return real(from, to) }
  let r; try { r = m.apply(p, request) } finally { fs.renameSync = real }
  assert.deepEqual([r.ok, r.kept, failed], [false, null, 1]); assert.deepEqual(l.tree(), before)
})
test('60 skills: an edit made since stays, and Codex is not started once for each of them', t => {
  const { l, m, request } = sixty(t), p = m.plan('off', request.items), r = m.apply(p, request); assert.ok(r.ok, r.why)
  l.write(USER, JSON.stringify({ ...JSON.parse(l.read(USER)), theirs: 1 }, null, 2)); fs.writeFileSync(l.at(CONFIG), `later = 1\n${l.read(CONFIG)}`)
  const n = l.calls(), look = inspectUndo(r.id, { homeDir: l.home }), one = l.calls() - n; assert.deepEqual(look.rows.map(x => x.state), ['spot', 'spot']); assert.ok(one <= 2, `${one} starts`)
  assert.ok(m.undo(r).ok); assert.ok(l.calls() - n <= 6, `${l.calls() - n} starts`)
  assert.deepEqual(JSON.parse(l.read(USER)), { skillOverrides: { 'kit-03': 'off' }, theirs: 1 }); assert.match(l.read(CONFIG), /^later = 1\n/); assert.equal(m.rules(), 1); assert.ok(l.read(CONFIG).includes(l.md('kit-05')))
})
test('60 skills: one that was turned back by hand is no obstacle, and one set to something else is', t => {
  const { l, m, request } = sixty(t), p = m.plan('off', request.items), r = m.apply(p, request); assert.ok(r.ok, r.why)
  const now = JSON.parse(l.read(USER)), rule = `\n[[skills.config]]\npath = ${JSON.stringify(l.md('kit-10'))}\nenabled = false\n`, text = l.read(CONFIG); assert.ok(text.includes(rule))
  fs.writeFileSync(l.at(CONFIG), text.replace(rule, '')); delete now.skillOverrides['kit-10']; l.write(USER, now)
  assert.deepEqual(inspectUndo(r.id, { homeDir: l.home }).rows.map(x => x.state), ['spot', 'spot'])
  l.write(USER, { skillOverrides: { ...now.skillOverrides, 'kit-11': 'name-only' } }); const before = l.tree(), no = m.undo(r); assert.equal(no.ok, false); assert.match(no.why, /edited after this change, in the same place/); assert.deepEqual(l.tree(), before)
  l.write(USER, now); assert.ok(m.undo(r).ok); assert.deepEqual([m.off(), m.rules()], [['kit-03'], 1])
})
test('60 skills: a change that was stopped halfway is put back as a whole', t => {
  const { l, m, request } = sixty(t), before = l.tree(), was = l.read(CONFIG)
  for (const half of [true, false]) {
    const p = m.plan('off', request.items), r = m.apply(p, request), file = path.join(r.dir, 'manifest.json'); assert.ok(r.ok, r.why)
    if (half) fs.writeFileSync(l.at(CONFIG), was) // stopped between the two files
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"state": "done"', '"state": "applying"').replace(/"pid": \d+/, '"pid": 99999999'))
    assert.deepEqual(recoverUnfinished({ homeDir: l.home }).map(x => [x.ok, x.label]), [[true, 'skills-off']]); assert.deepEqual(l.tree(), before)
  }
})
test('group: what turned up since the preview stops it, and the new plan is given back', t => {
  const l = lab(t), m = many(l), request = { action: 'off', scope: 'user', who: 'both', items: m.items(HUB('alpha'), HUB('beta')) }, p = m.plan('off', request.items)
  l.write(USER, over({ beta: 'off' })); const before = l.tree(), r = m.apply(p, request); assert.deepEqual([r.ok, r.moved, r.plan.ok, m.states(r.plan)], [false, true, true, { alpha: 'change', beta: 'change' }]); assert.deepEqual(l.tree(), before)
})
