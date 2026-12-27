// What turning a skill on or off would change, what it warns about, when it is refused, and that undoing it gives every byte back.
// `codex` is a stand-in that reads and edits rules the way the real one does; test/live/skills.mjs asks the real agents the same questions.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { applyChanges, undoRecord } from '../src/changes.mjs'
import { findProject } from '../src/collect.mjs'
import { asksCodex, planLater, planSkill } from '../src/skill-plan.mjs'
import { claudeLayers, claudeState, claudeStateIf } from '../src/skill-state.mjs'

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
  const plan = (action, folder = 'alpha', { who = 'both', scope = 'user', cwd = 'repo', ...more } = {}) => planSkill({ action, scope, who, folder }, { home, cwd: at(cwd), ...more })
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
  const ask = (l, who) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../src/skill-plan.mjs', import.meta.url)), 'plan', JSON.stringify({ request: { action: 'off', scope: 'user', who, folder: 'alpha' }, where: { home: l.home, cwd: l.repo } })], { encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL' }))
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
