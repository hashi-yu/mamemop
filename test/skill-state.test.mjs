// Which state each agent gives a skill, worked out from files. The expected answers are those of the real agents: test/live/skills.mjs asks them.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findProject } from '../src/collect.mjs'
import { claudeLayers, claudeState, codexState, hasRelativeSkillRule, skillPlaces, skillStates, usersOf, within } from '../src/skill-state.mjs'

for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME']) delete process.env[name]

function lab(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-state-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home'), at = (...parts) => path.join(root, ...parts)
  const write = (rel, body) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), typeof body === 'string' ? body : JSON.stringify(body)); return at(rel) }
  const skill = rel => write(`${rel}/SKILL.md`, `---\nname: ${path.basename(rel)}\n---\n`)
  const off = (rel, skillOverrides) => write(rel, { skillOverrides })
  const where = (cwd = 'repo') => { fs.mkdirSync(at(cwd), { recursive: true }); return { home, cwd: at(cwd), project: findProject(at(cwd)) } }
  const link = (target, rel) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.symlinkSync(target, at(rel)) }
  fs.mkdirSync(home); fs.mkdirSync(at('repo/.git'), { recursive: true })
  /** A linked worktree of repo at wt, as Git leaves it on disk. */
  const worktree = () => { write('repo/.git/worktrees/wt/commondir', '../..\n'); write('wt/.git', `gitdir: ${at('repo/.git/worktrees/wt')}\n`) }
  const see = (folder, cwd) => { const { value, by } = claudeState(claudeLayers(where(cwd)), folder); return [value, by && path.relative(root, by)] }
  return { root, home, at, write, skill, off, where, link, worktree, see }
}

// [name, where the agent starts, the files, the state of the skill, the file that decides]
const USER = 'home/.claude/settings.json', SHARED = 'repo/.claude/settings.json', LOCAL = 'repo/.claude/settings.local.json'
const ORDER = [
  ['nothing is set', 'repo', {}, 'on', null],
  ['the user turns it off', 'repo', { [USER]: 'off' }, 'off', USER],
  ['shared-on-vs-user-off', 'repo', { [USER]: 'off', [SHARED]: 'on' }, 'on', SHARED],
  ['shared-off', 'repo', { [SHARED]: 'off' }, 'off', SHARED],
  ['shared-off-vs-repo-on', 'repo', { [SHARED]: 'off', [LOCAL]: 'on' }, 'on', LOCAL],
  ['wt-main-off', 'wt', { [LOCAL]: 'off' }, 'off', LOCAL],
  ['wt-on: the main checkout wins', 'wt', { [LOCAL]: 'off', 'wt/.claude/settings.local.json': 'on' }, 'off', LOCAL],
  ['wt-off: the main checkout wins', 'wt', { [LOCAL]: 'on', 'wt/.claude/settings.local.json': 'off' }, 'on', LOCAL],
  ['shared settings of the main checkout do not reach a worktree', 'wt', { [SHARED]: 'off' }, 'on', null],
  ['a worktree has shared settings of its own', 'wt', { 'wt/.claude/settings.json': 'off' }, 'off', 'wt/.claude/settings.json'],
  ['in a subfolder, shared settings of the root are not read', 'repo/pkg/deep', { [SHARED]: 'off' }, 'on', null],
  ['in a subfolder, local settings of the root win', 'repo/pkg/deep', { [LOCAL]: 'off', 'repo/pkg/deep/.claude/settings.local.json': 'on' }, 'off', LOCAL],
  ['in a subfolder, its own settings count', 'repo/pkg/deep', { 'repo/pkg/deep/.claude/settings.json': 'off' }, 'off', 'repo/pkg/deep/.claude/settings.json'],
  ['folders in between are not read', 'repo/pkg/deep', { 'repo/pkg/.claude/settings.local.json': 'off' }, 'on', null],
  ['in a subfolder of a worktree, local settings of the worktree root are not read', 'wt/pkg', { 'wt/.claude/settings.local.json': 'off' }, 'on', null],
  ['in a subfolder of a worktree, those of the main checkout are', 'wt/pkg', { [LOCAL]: 'off' }, 'off', LOCAL],
  ['outside Git, only the folder itself counts', 'plain/deep', { 'plain/.claude/settings.local.json': 'off' }, 'on', null],
  ['outside Git, its local settings win over its shared ones', 'plain/deep', { 'plain/deep/.claude/settings.local.json': 'on', 'plain/deep/.claude/settings.json': 'off' }, 'on', 'plain/deep/.claude/settings.local.json'],
  ['local settings in the home folder count there', 'home', { 'home/.claude/settings.local.json': 'off' }, 'off', 'home/.claude/settings.local.json'],
  ['and nowhere else', 'repo', { 'home/.claude/settings.local.json': 'off' }, 'on', null],
]
for (const [name, cwd, files, value, by] of ORDER) {
  test(`Claude Code, order of settings: ${name}`, t => {
    const l = lab(t)
    if (cwd.startsWith('wt')) l.worktree()
    for (const [file, v] of Object.entries(files)) l.off(file, { za: v })
    assert.deepEqual(l.see('za', cwd), [value, by])
  })
}

test('the local settings of the main checkout are named as such in a worktree, and only there', t => {
  const l = lab(t)
  l.worktree()
  const kinds = cwd => claudeLayers(l.where(cwd)).map(x => [x.kind, path.relative(l.root, x.file)])
  assert.deepEqual(kinds('wt'), [['main-local', LOCAL], ['local', 'wt/.claude/settings.local.json'], ['shared', 'wt/.claude/settings.json'], ['user', USER]])
  assert.deepEqual(kinds('repo'), [['local', LOCAL], ['shared', SHARED], ['user', USER]])
  assert.deepEqual(kinds('home'), [['local', 'home/.claude/settings.local.json'], ['user', USER]])
})

const IGNORED = [
  ['invalid-value', { za: false }, /skillOverrides has a value for "za"/],
  ['badval: one bad value takes the whole file with it', { za: 'off', zb: false }, /skillOverrides has a value for "zb"/],
  ['an unknown word', { za: 'off', zb: 'disabled' }, /"zb"/],
  ['null', null, /skillOverrides is not an object/],
  ['a list', ['za'], /skillOverrides is not an object/],
  ['a string', 'off', /skillOverrides is not an object/],
]
for (const [name, overrides, why] of IGNORED) {
  test(`Claude Code does not use a file with ${name}, and the other layers still count`, t => {
    const l = lab(t)
    l.off(USER, { za: 'off' })
    l.off(SHARED, overrides)
    const layers = claudeLayers(l.where()), shared = layers.find(x => x.kind === 'shared'), state = claudeState(layers, 'za')
    assert.equal(shared.status, 'ignored')
    assert.match(shared.why, why)
    assert.deepEqual([state.value, state.by], ['off', l.at(USER)])
    assert.ok(state.reason.includes(l.at(SHARED)))
    fs.rmSync(l.at(USER))
    assert.deepEqual(l.see('za'), ['on', null])
  })
}

test('bom, empty, broken and unreadable settings files', t => {
  const l = lab(t), user = () => claudeLayers(l.where()).at(-1)
  l.write(USER, '\uFEFF{"skillOverrides":{"za":"off"}}')
  assert.deepEqual(l.see('za'), ['off', USER])
  for (const text of ['', ' \n', '\uFEFF']) { l.write(USER, text); assert.equal(user().status, 'ok', JSON.stringify(text)) }
  l.write(USER, '{"skillOverrides":{"za":"off"},}'); assert.match(user().why, /not valid JSON/)
  l.write(USER, '[]'); assert.match(user().why, /JSON object/)
  l.write(USER, '{"model":"x"}'); assert.deepEqual([user().status, l.see('za')[0]], ['ok', 'on'])
  fs.rmSync(l.at(USER)); assert.equal(user().status, 'absent')
  fs.mkdirSync(l.at(USER)); assert.deepEqual([user().status, l.see('za')[0]], ['ignored', 'on'])
  fs.rmdirSync(l.at(USER))
  l.write('home/.claude/.credentials.json', '{"skillOverrides":{"za":"off"}}'); l.link('.credentials.json', USER)
  assert.deepEqual([user().status, l.see('za')[0]], ['ignored', 'on'], 'a credential file is never opened through a link')
})

test('ctor and proto: names that every object has are only what the file says', t => {
  const l = lab(t)
  l.off(USER, { solo: 'off' })
  for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) assert.deepEqual(l.see(name), ['on', null], name)
  l.write(USER, '{"skillOverrides":{"constructor":"off","__proto__":"off"}}')
  assert.deepEqual(l.see('constructor'), ['off', USER])
  assert.deepEqual(l.see('__proto__'), ['on', null], 'Claude Code drops this key')
  l.write(USER, '{"skillOverrides":{"__proto__":false,"za":"off"}}')
  assert.deepEqual(l.see('za'), ['off', USER], 'and does not look at its value')
})

test('case and nameonly-on: the spelling on disk counts, and every value is kept as it is', t => {
  const l = lab(t)
  l.off(USER, { 'x-gamma': 'off', a: 'name-only', b: 'user-invocable-only' })
  assert.deepEqual(['x-Gamma', 'x-gamma', 'a', 'b'].map(n => l.see(n)[0]), ['on', 'off', 'name-only', 'user-invocable-only'])
})

test('claude-config-dir and codex-home move the settings and the skills', t => {
  const l = lab(t)
  t.after(() => { delete process.env.CLAUDE_CONFIG_DIR; delete process.env.CODEX_HOME })
  l.off(USER, { za: 'off' }); l.off('home/cc/settings.json', { zb: 'off' })
  for (const s of ['home/.claude/skills/za', 'home/cc/skills/zb', 'home/.codex/skills/xa', 'home/cx/skills/xb']) l.skill(s)
  const all = () => skillPlaces(l.where()).map(p => p.folder)
  assert.deepEqual(all(), ['za', 'xa'])
  process.env.CLAUDE_CONFIG_DIR = l.at('home/cc'); process.env.CODEX_HOME = l.at('home/cx')
  assert.deepEqual(all(), ['zb', 'xb'])
  assert.deepEqual([l.see('za')[0], l.see('zb')], ['on', ['off', 'home/cc/settings.json']])
})

test('places: every folder from the root to where the agent starts, with the names on disk and the real paths', t => {
  const l = lab(t)
  for (const s of ['home/.agents/skills/a', 'home/.codex/skills/b', 'repo/.claude/skills/Root', 'repo/.agents/skills/r', 'repo/pkg/.codex/skills/mid', 'repo/pkg/deep/.claude/skills/near', 'repo/other/.claude/skills/not-here', 'home/dot/real']) l.skill(s)
  l.link(l.at('home/dot/real'), 'home/.claude/skills/alias')
  l.link(l.at('home/nowhere'), 'home/.claude/skills/ghost')
  l.write('home/.claude/skills/no-skill/README.md', '')
  const got = skillPlaces(l.where('repo/pkg/deep')).map(p => `${p.agent} ${p.scope} ${p.folder} ${path.relative(l.root, p.real)}`)
  assert.deepEqual(got.sort(), [
    'claude-code repo Root repo/.claude/skills/Root', 'claude-code repo near repo/pkg/deep/.claude/skills/near', 'claude-code user alias home/dot/real',
    'codex repo mid repo/pkg/.codex/skills/mid', 'codex repo r repo/.agents/skills/r', 'codex user a home/.agents/skills/a', 'codex user b home/.codex/skills/b',
  ])
  assert.ok(skillPlaces(l.where('home')).every(p => p.scope === 'user'), 'in the home folder, the skills are the ones of the user')
})

test('a skill with several places is on when one of them is, and null for an agent that does not have it', t => {
  const l = lab(t)
  l.skill('home/dot/one')
  for (const at of ['home/.claude/skills/one', 'home/.claude/skills/other-name']) l.link(l.at('home/dot/one'), at)
  const states = () => skillStates(skillPlaces(l.where()), claudeLayers(l.where()), null)
  l.off(USER, { one: 'off' }); assert.deepEqual([states()['claude-code'].value, states().codex], ['on', null])
  l.off(USER, { one: 'off', 'other-name': 'off' }); assert.equal(states()['claude-code'].value, 'off')
  assert.deepEqual(skillStates([], [], null), { 'claude-code': null, codex: null })
})

test('Codex: its own answer by real path, else the file, and never a guess about a relative rule', t => {
  const l = lab(t), config = 'config.toml'
  for (const s of ['home/dot/linked', 'home/.agents/skills/a', 'home/.agents/skills/b']) l.skill(s)
  const md = rel => l.at(rel, 'SKILL.md')
  const skills = new Map([[md('home/dot/linked'), { enabled: false, scope: 'user' }], [md('home/.agents/skills/a'), { enabled: true, scope: 'user' }]])
  const facts = { config, relative: false, isOff: () => true, answer: { skills, reason: null } }, see = (rel, more) => codexState(l.at(rel), { ...facts, ...more })
  assert.deepEqual(see('home/dot/linked'), { value: 'off', by: config, checked: 'agent', reason: null })
  assert.deepEqual(see('home/.agents/skills/a'), { value: 'on', by: null, checked: 'agent', reason: null })
  assert.deepEqual([see('home/.agents/skills/b').value, see('home/.agents/skills/b').checked], ['unknown', 'agent'])
  l.link(md('home/.agents/skills/a'), 'home/.agents/skills/via-file/SKILL.md')
  assert.equal(see('home/.agents/skills/via-file').value, 'on', 'a SKILL.md can be a link too')
  assert.deepEqual(see('home/.agents/skills/a', { answer: null }), { value: 'off', by: config, checked: 'file', reason: null })
  const failed = see('home/.agents/skills/a', { answer: { skills: null, reason: 'no answer within 3 seconds' } })
  assert.deepEqual([failed.value, failed.checked], ['off', 'file']); assert.match(failed.reason, /not confirmed by Codex: no answer/)
  assert.deepEqual([see('home/.agents/skills/a', { relative: true }).value, see('home/.agents/skills/a', { relative: true }).checked], ['unknown', 'file'])
})

test('relative skill rules are found however they are written', () => {
  const rule = p => `[[skills.config]]\npath = ${p}\nenabled = false\n`
  for (const text of [rule('"skills/a/SKILL.md"'), rule("'../a/SKILL.md'"), '\uFEFF' + rule('"./a"'), rule('"/ok"') + rule('"a"'), '[[ skills . "config" ]]\n"path" = "a"\n', '[skills]\nconfig = [\n  { path = "/ok" },\n  { enabled = false, path = "a" },\n]\n', 'skills.config = [{ path = "a" }]\n', 'skills = { config = [{ path = "a" }] }\n']) assert.equal(hasRelativeSkillRule(text), true, text)
  for (const text of ['', rule('"/a/SKILL.md"'), rule('"~/a/SKILL.md"'), rule("'/a'"), '[[skills.config]]\nname = "a"\nenabled = false\n', '[mcp_servers.a]\npath = "rel"\n', 'path = "rel"\n', '# [[skills.config]]\n# path = "rel"\n']) assert.equal(hasRelativeSkillRule(text), false, text)
})

test('usersOf: every place that leads through what is to go, one link at a time, for both agents and in every folder', t => {
  const l = lab(t), users = (...targets) => usersOf(targets.map(x => l.at(x)), l.where('repo/pkg')).map(u => `${u.agent} ${u.scope} ${path.relative(l.root, u.entry)}`)
  l.skill('home/dot/real'); l.link('../../dot/real', 'home/.agents/skills/a'); l.link('../../.agents/skills/a', 'home/.claude/skills/b'); l.link(l.at('home/.claude/skills/b'), 'repo/.claude/skills/c'); l.link(l.at('repo/.claude/skills/c/SKILL.md'), 'repo/pkg/.codex/skills/d/SKILL.md')
  l.link(l.at('home/.agents/skills/a'), 'home/.cursor/skills/a'); l.link('../.agents/skills/./x/../a', 'home/.pi/agent/skills/up'); l.link('../../../.agents/skills/a', 'home/.gemini/config/skills/a')
  l.skill('home/.agents/skills/other'); l.link('../../.agents/skills/a/gone', 'home/.claude/skills/broken'); l.link('loop', 'home/.claude/skills/loop'); l.write('home/.claude/skills/README.md', 'x')
  const tail = ['claude-code repo repo/.claude/skills/c', 'codex repo repo/pkg/.codex/skills/d']
  assert.deepEqual(users('home/dot/real'), ['claude-code user home/.claude/skills/b', 'codex user home/.agents/skills/a', ...tail, 'cursor other home/.cursor/skills/a', 'antigravity other home/.gemini/config/skills/a'])
  assert.deepEqual(users('home/.agents/skills/a'), users('home/dot/real')); assert.deepEqual(users('home/.claude/skills/b'), ['claude-code user home/.claude/skills/b', ...tail]); assert.deepEqual(users('repo/.claude/skills/c'), tail)
  assert.deepEqual(users('home/.agents/skills/other'), ['codex user home/.agents/skills/other']); assert.deepEqual(users('home/.agents/skills/oth'), []); assert.deepEqual(users(), [])
  assert.deepEqual([within('/a/b', '/a/b'), within('/a/b/c', '/a/b'), within('/a/bc', '/a/b')], [true, true, false])
})
test('usersOf looks through 200 skills in 7 folders without being noticed', t => {
  const l = lab(t), dirs = ['home/.claude', 'home/.codex', 'home/.pi/agent', 'home/.cursor', 'home/.config/opencode', 'home/.gemini/config']
  for (let i = 0; i < 200; i++) { l.skill(`home/.agents/skills/s${i}`); for (const d of dirs) l.link(l.at(`home/.agents/skills/s${i}`), `${d}/skills/s${i}`) }
  const where = l.where(), times = Array.from({ length: 5 }, () => { const from = performance.now(); assert.equal(usersOf([l.at('home/.agents/skills/s77')], where).length, 7); return performance.now() - from }).sort((a, b) => a - b)
  t.diagnostic(`${times.map(x => x.toFixed(1)).join(', ')} ms`); assert.ok(times[2] < 200, `${times}`)
})
