// Which skills OpenCode has, and which are on, worked out from files. The expected answers are those that OpenCode 2 gave for the same settings.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { findProject } from '../src/collect.mjs'
import { opencodeConfigDir } from '../src/config-roots.mjs'
import { globMatches, openCodeLayers, openCodePlaces, openCodeRoots, openCodeState, openCodeStateOf } from '../src/opencode-skills.mjs'
import { skillRoots } from '../src/skill-state.mjs'

const VARIABLES = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_CONFIG_HOME', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_PERMISSION']
for (const name of VARIABLES) delete process.env[name]
const GLOBAL = 'home/.config/opencode/opencode.json', GLOBAL_C = GLOBAL + 'c', REPO = 'home/work/repo/opencode.json', DOT = 'home/work/repo/.opencode/opencode.json'
const CANARY = 'CANARY-e81b7f'

function lab(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-opencode-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const at = (...parts) => path.join(root, ...parts), home = at('home')
  const folder = rel => fs.mkdirSync(path.dirname(at(rel)), { recursive: true })
  const write = (rel, body) => { folder(rel); fs.writeFileSync(at(rel), typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)); return at(rel) }
  const link = (target, rel) => { folder(rel); fs.symlinkSync(target, at(rel)) }
  const skill = rel => write(`${rel}/SKILL.md`, `---\nname: ${path.basename(rel)}\ndescription: x\n---\n`)
  const env = (name, value) => { process.env[name] = value; t.after(() => { delete process.env[name] }) }
  const where = (cwd = 'home/work/repo') => { fs.mkdirSync(at(cwd), { recursive: true }); return { home, cwd: at(cwd), project: findProject(at(cwd)) } }
  fs.mkdirSync(at('home/work/repo/.git'), { recursive: true })
  const state = (id = 'alpha', cwd) => openCodeState(openCodeLayers(where(cwd)), id)
  const see = (id, cwd) => { const { value, by } = state(id, cwd); return [value, by && path.relative(root, by)] }
  return { root, home, at, write, link, skill, env, where, state, see }
}
const v1 = skill => ({ permission: { skill } }), rule = (resource, effect, action = 'skill') => ({ action, resource, effect }), v2 = (...permissions) => ({ permissions })

// [name, the files, the state of alpha, the file that decides, where OpenCode starts]
const ORDER = [
  ['nothing is set', {}, 'on', null],
  ['other settings say nothing', { [GLOBAL]: { model: 'x', provider: {} } }, 'on', null],
  ['an empty file says nothing', { [GLOBAL]: '' }, 'on', null],
  ['V1: a name', { [GLOBAL]: v1({ alpha: 'deny' }) }, 'off', GLOBAL],
  ['V1: another name', { [GLOBAL]: v1({ beta: 'deny' }) }, 'on', null],
  ['V1: one word for all', { [GLOBAL]: v1('deny') }, 'off', GLOBAL],
  ['V1: ask is on', { [GLOBAL]: v1({ alpha: 'ask' }) }, 'on', GLOBAL],
  ['V1: the last one counts, a name after *', { [GLOBAL]: v1({ '*': 'deny', alpha: 'allow' }) }, 'on', GLOBAL],
  ['V1: the last one counts, * after a name', { [GLOBAL]: v1({ alpha: 'allow', '*': 'deny' }) }, 'off', GLOBAL],
  ['V1: a rule for every tool covers skills too', { [GLOBAL]: { permission: { '*': 'deny' } } }, 'off', GLOBAL],
  ['V1: and one for skills after it wins', { [GLOBAL]: { permission: { '*': 'deny', skill: 'allow' } } }, 'on', GLOBAL],
  ['V1: other tools do not count', { [GLOBAL]: { permission: { bash: { alpha: 'deny' }, edit: 'deny' } } }, 'on', null],
  ['V2: a rule', { [GLOBAL]: v2(rule('alpha', 'deny')) }, 'off', GLOBAL],
  ['V2: the last one counts', { [GLOBAL]: v2(rule('alpha', 'deny'), rule('al*', 'allow')) }, 'on', GLOBAL],
  ['V2: ask is on', { [GLOBAL]: v2(rule('*', 'deny'), rule('alpha', 'ask')) }, 'on', GLOBAL],
  ['V2: other tools do not count', { [GLOBAL]: v2(rule('*', 'deny', 'bash')) }, 'on', null],
  ['V2: a rule for every tool', { [GLOBAL]: v2(rule('*', 'deny', '*')) }, 'off', GLOBAL],
  ['both in one file: permissions comes after permission', { [GLOBAL]: { ...v2(rule('alpha', 'allow')), ...v1({ alpha: 'deny' }) } }, 'on', GLOBAL],
  ['both in one file, the other way around', { [GLOBAL]: { ...v2(rule('alpha', 'deny')), ...v1({ alpha: 'allow' }) } }, 'off', GLOBAL],
  ['* and ?', { [GLOBAL]: v1({ 'a?p*a': 'deny' }) }, 'off', GLOBAL],
  ['? is exactly one letter', { [GLOBAL]: v1({ 'alpha?': 'deny' }) }, 'on', null],
  ['capital letters count', { [GLOBAL]: v1({ Alpha: 'deny' }) }, 'on', null],
  ['.jsonc comes after .json', { [GLOBAL]: v1({ alpha: 'deny' }), [GLOBAL_C]: v1({ alpha: 'allow' }) }, 'on', GLOBAL_C],
  ['.json still counts beside .jsonc', { [GLOBAL]: v1({ alpha: 'deny' }), [GLOBAL_C]: v1({ beta: 'allow' }) }, 'off', GLOBAL],
  ['comments and trailing commas, in .json too', { [GLOBAL]: '{ // x\n "permission": { "skill": { "alpha": "deny", /* "alpha": "allow" */ }, },\n}' }, 'off', GLOBAL],
  ['the project comes after the settings for all projects', { [GLOBAL]: v1({ alpha: 'deny' }), [REPO]: v1({ alpha: 'allow' }) }, 'on', REPO],
  ['.opencode comes after the project folder', { [REPO]: v1({ alpha: 'allow' }), [DOT]: v1({ alpha: 'deny' }) }, 'off', DOT],
  ['every opencode.json comes before every .opencode', { 'home/work/repo/pkg/opencode.json': v1({ alpha: 'allow' }), [DOT]: v1({ alpha: 'deny' }) }, 'off', DOT, 'home/work/repo/pkg'],
  ['the nearest folder wins', { [REPO]: v1({ alpha: 'deny' }), 'home/work/repo/pkg/opencode.json': v1({ alpha: 'allow' }) }, 'on', 'home/work/repo/pkg/opencode.json', 'home/work/repo/pkg'],
  ['folders above the project count', { 'home/work/opencode.json': v1({ alpha: 'deny' }) }, 'off', 'home/work/opencode.json'],
  ['so does the home folder', { 'home/.opencode/opencode.jsonc': v1({ alpha: 'deny' }) }, 'off', 'home/.opencode/opencode.jsonc'],
  ['rules of files are put one after the other', { [GLOBAL]: v1({ alpha: 'deny', '*': 'allow' }), [REPO]: v1({ alpha: 'deny' }) }, 'off', REPO],
  ['a file of a folder below does not count', { 'home/work/repo/pkg/opencode.json': v1({ alpha: 'deny' }) }, 'on', null],
]
for (const [name, files, value, by, cwd] of ORDER) {
  test(`order of settings: ${name}`, t => {
    const l = lab(t)
    for (const [file, body] of Object.entries(files)) l.write(file, body)
    assert.deepEqual(l.see('alpha', cwd), [value, by])
  })
}

test('names that every object has are only what the file says', t => {
  const l = lab(t)
  l.write(GLOBAL, '{"permission":{"skill":{"__proto__":"deny"}},"agent":{"constructor":{"permission":{"skill":"deny"}}}}')
  assert.deepEqual([l.see('__proto__')[0], l.see('toString')[0], l.state('toString').agents], ['off', 'on', ['constructor']])
})

test('globs: the whole name, and in good time whatever the pattern', () => {
  for (const [pattern, text, want] of [['*', '', true], ['', '', true], ['', 'a', false], ['?', '', false], ['a*', 'a', true], ['*a', 'ba', true], ['*a', 'ab', false], ['a*b*c', 'aXbYbZc', true], ['a.c', 'abc', false], ['[ab]', 'a', false], ['a**', 'a', true], ['*?', 'a', true], ['*?', '', false], ['*x', '*yx', true]]) assert.equal(globMatches(pattern, text), want, `${pattern} ${text}`)
  const start = Date.now()
  assert.equal(globMatches('*a'.repeat(200) + 'b', 'a'.repeat(5000)), false)
  assert.ok(Date.now() - start < 2000)
})

test('agents: rules of their own come last, and are said apart', t => {
  const l = lab(t)
  l.write(GLOBAL, { ...v1({ alpha: 'deny' }), agent: { build: v1({ alpha: 'allow' }), plan: { model: 'x' }, same: v1('deny') } })
  l.write(REPO, { agents: { review: v2(rule('beta', 'deny')), odd: { permission: 'deny' }, tool: { tools: { skill: false } } } })
  assert.deepEqual([l.state().value, l.state().agents], ['off', ['build', 'odd', 'tool']])
  assert.deepEqual([l.state('beta').value, l.state('beta').agents], ['on', ['same', 'review', 'odd', 'tool']])
})

const UNCLEAR = {
  'not JSON': `{ "x": ${CANARY} }`, 'an open comment': `{} /* ${CANARY}`, '{,}': '{,}', 'a key twice': `{ "a": "${CANARY}", "a": 1 }`, 'a key twice, deep': '{ "permission": { "skill": { "alpha": "allow", "alpha": "deny" } } }',
  'not an object': '[]', 'not UTF-8': Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), 'UTF-16': Buffer.from('\ufeff{}', 'utf16le'), 'a variable without quotes': '{ "permission": {env:RULES} }',
  'one word for all tools': { permission: 'deny' }, 'permission is a list': { permission: [] }, 'permission is null': { permission: null }, 'permissions is not a list': { permissions: {} }, 'a rule that is none': { permissions: ['deny'] },
  'an unknown word': v1({ beta: CANARY }), 'an unknown word for all': v1(CANARY), 'true': v1({ alpha: true }), 'an unknown word in a rule': v2(rule('beta', CANARY)), 'an unknown word for another tool': { permission: { bash: CANARY } },
  'a rule without a name': v2({ action: 'skill', effect: 'deny' }), 'a rule without a tool': v2({ resource: '*', effect: 'deny' }), 'a variable as a word': v1({ alpha: '{env:MODE}' }), 'a variable as a name': v1({ '{file:./name}': 'deny' }),
  'the tool is off': { tools: { skill: false } }, 'the tool is on': { tools: { skill: true } }, 'every tool is off': { tools: { '*': false } }, 'inherited word': v1({ alpha: 'constructor' }),
}
for (const [name, body] of Object.entries(UNCLEAR)) {
  test(`not known: ${name}`, t => {
    const l = lab(t)
    l.write(GLOBAL, v1({ alpha: 'deny' }))
    const file = l.write(REPO, body), state = l.state()
    assert.deepEqual([state.value, state.by], ['unknown', file])
    assert.match(state.reason, /^its? /)
    assert.ok(!JSON.stringify(openCodeLayers(l.where())).includes(CANARY), 'what is in the file is never said')
  })
}
test('not known: a file that is too big, cannot be read or is a folder', t => {
  const l = lab(t), file = l.write(REPO, `{} // ${'x'.repeat(4 * 1024 * 1024)}`)
  assert.equal(l.state().value, 'unknown')
  if (process.getuid?.() !== 0) { fs.writeFileSync(file, '{}'); fs.chmodSync(file, 0); assert.deepEqual([l.state().value, l.state().reason], ['unknown', 'it cannot be read']) }
  fs.rmSync(file); fs.mkdirSync(file)
  assert.equal(l.state().value, 'unknown')
})
test('tools of other names say nothing about skills', t => {
  const l = lab(t)
  l.write(GLOBAL, { ...v1({ alpha: 'deny' }), tools: { bash: false, 'mcp_*': false } })
  assert.equal(l.state().value, 'off')
})
for (const name of ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_PERMISSION']) {
  test(`not known: ${name} is set`, t => {
    const l = lab(t)
    l.env(name, CANARY)
    assert.deepEqual(l.state(), { value: 'unknown', by: null, checked: 'file', reason: `${name} is set`, agents: [] })
    process.env[name] = ''
    assert.equal(l.state().value, 'on')
  })
}

/** Runs `run` while noting every file that is opened. */
function opened(t, run) {
  const files = [], { openSync, readFileSync } = fs
  fs.openSync = (p, ...rest) => { files.push(String(p)); return openSync(p, ...rest) }
  fs.readFileSync = (p, ...rest) => { if (typeof p !== 'number') files.push(String(p)); return readFileSync(p, ...rest) }
  try { run() } finally { Object.assign(fs, { openSync, readFileSync }) }
  return files
}
const LINKS = {
  'to a credential file': l => { l.write('home/.netrc', '{}'); l.link(l.at('home/.netrc'), REPO) },
  'through a link with the name of a credential file': l => { l.write('home/plain.json', '{}'); l.link('plain.json', 'home/auth.json'); l.link(l.at('home/auth.json'), REPO) },
  'to a file called after secrets': l => { l.write('home/my-secrets.json', '{}'); l.link(l.at('home/my-secrets.json'), REPO) },
  'through a link called after credentials': l => { l.write('home/plain.json', '{}'); l.link('plain.json', 'home/old-credentials.json'); l.link(l.at('home/old-credentials.json'), REPO) },
  'through a folder called after secrets that is itself a link': l => { l.write('home/plain/x.json', '{}'); l.link('plain', 'home/team-secrets'); l.link(l.at('home/team-secrets/x.json'), REPO) },
  'into a folder with keys': l => { l.write('home/.ssh/x.json', '{}'); l.link(l.at('home/.ssh/x.json'), REPO) },
  'the folder .opencode leads through one': l => { l.write('home/plain/opencode.json', '{}'); l.link('../plain', 'home/.tokens/oc'); l.link(l.at('home/.tokens/oc'), 'home/work/repo/.opencode') },
  'a way up and down again': l => { l.write('home/plain.json', '{}'); fs.mkdirSync(l.at('home/.credentials')); l.link('../../.credentials/../plain.json', REPO) },
}
for (const [name, make] of Object.entries(LINKS)) {
  test(`never opened: a link ${name}`, t => {
    const l = lab(t), where = l.where()
    make(l)
    let state
    const files = opened(t, () => { state = openCodeState(openCodeLayers(where), 'alpha') })
    assert.deepEqual([state.value, state.reason], ['unknown', 'it cannot be read'])
    assert.deepEqual(files, [])
  })
}
test('a link into a folder of dotfiles is read, and a project about secrets too', t => {
  const l = lab(t)
  l.write('home/dotfiles/oc/opencode.json', v1({ alpha: 'deny' })); l.link('../dotfiles/oc', 'home/.config/opencode')
  assert.deepEqual(l.see('alpha'), ['off', GLOBAL])
  l.write('home/secret-scanner/opencode.json', v1({ alpha: 'allow' }))
  assert.deepEqual(l.see('alpha', 'home/secret-scanner'), ['on', 'home/secret-scanner/opencode.json'])
})
test('links that lead nowhere or in a circle', t => {
  const l = lab(t)
  l.link('gone.json', REPO)
  assert.equal(l.state().value, 'on')
  l.link('opencode.json', DOT)
  assert.deepEqual([l.state().value, l.state().by], ['unknown', l.at(DOT)])
})
test('a pipe is not waited for, nor is a link to one', { timeout: 20000 }, t => {
  const l = lab(t)
  l.write('home/x', '')
  execFileSync('mkfifo', [l.at('home/pipe')])
  l.link(l.at('home/pipe'), REPO)
  assert.equal(l.state().value, 'unknown')
  fs.rmSync(l.at(REPO)); execFileSync('mkfifo', [l.at(REPO)])
  assert.equal(l.state().value, 'unknown')
})

test('the folder for all projects: OPENCODE_CONFIG_DIR, then XDG_CONFIG_HOME, then ~/.config', t => {
  const l = lab(t), dir = () => path.relative(l.root, opencodeConfigDir(l.home))
  assert.equal(dir(), 'home/.config/opencode')
  l.env('XDG_CONFIG_HOME', l.at('xdg')); assert.equal(dir(), 'xdg/opencode')
  l.env('OPENCODE_CONFIG_DIR', '~/oc'); assert.equal(dir(), 'home/oc')
  l.write('home/oc/opencode.json', v1({ alpha: 'deny' })); l.write(GLOBAL, v1({ alpha: 'allow' }))
  assert.deepEqual(l.see('alpha'), ['off', 'home/oc/opencode.json'])
})

test('places: for all projects, and every folder from the top down to where it starts', t => {
  const l = lab(t)
  l.env('CLAUDE_CONFIG_DIR', l.at('home/claude-elsewhere'))
  for (const rel of ['home/claude-elsewhere/skills/moved', 'home/.claude/skills/a', 'home/.agents/skills/b', 'home/.config/opencode/skills/c', 'home/.config/opencode/skill/d', 'home/work/.agents/skills/e', 'home/work/repo/.opencode/skills/f', 'home/work/repo/pkg/.claude/skills/g', 'home/work/repo/.codex/skills/no', 'home/.opencode/skills/h']) l.skill(rel)
  l.link(l.at('home/.agents/skills/b'), 'home/work/repo/pkg/.opencode/skills/other-name'); l.link('gone', 'home/.agents/skills/broken'); fs.mkdirSync(l.at('home/.agents/skills/empty'))
  const where = l.where('home/work/repo/pkg'), places = openCodePlaces(where)
  assert.deepEqual(places.map(p => [p.scope, p.folder]).sort(), [['parent', 'e'], ['repo', 'f'], ['repo', 'g'], ['repo', 'other-name'], ['user', 'a'], ['user', 'b'], ['user', 'c'], ['user', 'd'], ['user', 'h']])
  assert.ok(places.every(p => p.agent === 'opencode'))
  assert.equal(places.find(p => p.folder === 'other-name').real, l.at('home/.agents/skills/b'))
  assert.equal(new Set(openCodeRoots(where).map(r => r.dir)).size, openCodeRoots(where).length)
  assert.ok(!skillRoots(where).some(r => r.agent === 'opencode' || r.dir.includes('/.opencode/')), 'what a deletion looks at stays as it was')
})
test('several places: on under one name is on, and none is nothing', t => {
  const l = lab(t)
  l.write(GLOBAL, v1({ alpha: 'deny' }))
  const layers = openCodeLayers(l.where()), at = folder => ({ agent: 'opencode', folder })
  assert.equal(openCodeStateOf([at('alpha')], layers).value, 'off')
  assert.equal(openCodeStateOf([at('alpha'), at('other')], layers).value, 'on')
  assert.equal(openCodeStateOf([{ agent: 'codex', folder: 'alpha' }], layers), null)
})

// ---- as the TUI gets it ----
const LOADER = JSON.stringify(new URL('../src/tui-loader.mjs', import.meta.url).href)
function load(l, cwd, env = {}) {
  const script = `const { loadPhase1 } = await import(${LOADER}); console.log(JSON.stringify(loadPhase1().skills))`
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: l.at(cwd), env: { HOME: l.home, TMPDIR: l.root, PATH: l.at('bin'), ...env }, encoding: 'utf8' })
  assert.ok(!out.includes(CANARY))
  return Object.fromEntries(JSON.parse(out).map(s => [s.name, s]))
}
test('the list has the skills of .opencode in the project, and what is off in OpenCode', t => {
  const l = lab(t)
  for (const rel of ['home/.agents/skills/alpha', 'home/.claude/skills/beta', 'home/.config/opencode/skill/one', 'home/work/repo/.opencode/skills/own', 'home/work/repo/pkg/.opencode/skills/deep']) l.skill(rel)
  l.write(GLOBAL_C, `{ // ${CANARY}\n "provider": { "x": { "apiKey": "${CANARY}" } }, "permission": { "skill": { "alpha": "deny", "own": "deny" } } }`)
  l.write(REPO, v1({ beta: 'deny' }))
  const s = load(l, 'home/work/repo/pkg')
  assert.deepEqual([s.own.scope, s.own.path, s.own.linked.opencode, s.own.disabledIn, s.own.states.opencode.by], ['repo', '~/work/repo/.opencode/skills/own', true, { opencode: true }, '~/.config/opencode/opencode.jsonc'])
  assert.deepEqual([s.deep.scope, s.deep.linked.opencode, s.deep.states.opencode.value, s.deep.states.codex, s.deep.states['claude-code']], ['repo', true, 'on', null, null])
  assert.deepEqual([s.alpha.disabledIn, s.alpha.states.codex?.value], [{ opencode: true }, undefined])
  assert.deepEqual([s.beta.states.opencode.value, s.beta.statesHere.opencode.value, s.beta.statesHere.opencode.by], ['on', 'off', '~/work/repo/opencode.json'], 'a project says nothing about the others')
  assert.equal(s.one.linked.opencode, true)
  assert.deepEqual(s.own.entries, [{ path: '~/work/repo/.opencode/skills/own', folder: 'own', scope: 'repo', link: false, tools: ['opencode'] }])
})
test('the list: a file that cannot be used is no answer, and OpenCode does not follow Claude Code to another folder', t => {
  const l = lab(t)
  for (const rel of ['home/.agents/skills/alpha', 'home/elsewhere/skills/moved']) l.skill(rel)
  l.write(GLOBAL, `{ "permission": "${CANARY}" }`)
  const s = load(l, 'home/work/repo', { CLAUDE_CONFIG_DIR: l.at('home/elsewhere') })
  assert.deepEqual([s.alpha.states.opencode.value, s.alpha.linked.opencode, s.alpha.disabledIn], ['unknown', true, {}])
  assert.deepEqual([s.moved.linked['claude-code'], s.moved.linked.opencode, s.moved.states.opencode], [true, false, null])
})

/** What the list says, and which files of this lab were opened for it. */
function loadNoting(l) {
  const script = `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'
    const files = [], { openSync, readFileSync, readdirSync } = fs
    fs.openSync = (p, ...rest) => { files.push(fs.realpathSync(p)); return openSync(p, ...rest) }
    fs.readFileSync = (p, ...rest) => { if (typeof p === 'string') try { files.push(fs.realpathSync(p)) } catch {}; return readFileSync(p, ...rest) }
    fs.readdirSync = (p, ...rest) => { try { files.push(fs.realpathSync(p)) } catch {}; return readdirSync(p, ...rest) }
    syncBuiltinESMExports()
    const { loadPhase1, measureMemory } = await import(${LOADER}); const state = loadPhase1(); measureMemory(state)
    console.log(JSON.stringify({ all: JSON.stringify(state, (k, v) => v instanceof Map ? [...v] : v), skills: state.skills, files }))`
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: l.at('home/work/repo'), env: { HOME: l.home, TMPDIR: l.root, PATH: l.at('bin') }, encoding: 'utf8', timeout: 20000 }))
}
const KEYFILE = `---\nname: demo\ndescription: ${CANARY}\n---\n`
// [name, the file that must stay closed, what demo/SKILL.md or demo is a link to, and any link in between]
const SKILL_LINKS = [
  ['to auth.json', 'home/auth.json', 'home/auth.json'],
  ['to a hidden .auth.json', 'home/.auth.json', 'home/.auth.json'],
  ['into a hidden folder of tokens', 'home/.session-token/a.md', 'home/.session-token/a.md'],
  ['through a folder link into one', 'home/.session-token/a.md', 'home/notes/a.md', l => l.link('.session-token', 'home/notes')],
  ['through a link with such a name to a plain file', 'home/plain.md', 'home/.auth.json', l => l.link('plain.md', 'home/.auth.json')],
  ['through a link folder with such a name to a plain folder', 'home/plain/a.md', 'home/.session-token/a.md', l => l.link('plain', 'home/.session-token')],
  ['through a link folder called after secrets', 'home/plain/a.md', 'home/team-secrets/a.md', l => l.link('plain', 'home/team-secrets')],
]
for (const dir of ['home/work/repo/.opencode/skills', 'home/.agents/skills', 'home/.claude/skills']) for (const [name, secret, target, more] of SKILL_LINKS) {
  test(`never opened: SKILL.md in ${dir}, a link ${name}`, t => {
    const l = lab(t)
    l.write(secret, KEYFILE); more?.(l); l.link(l.at(target), `${dir}/demo/SKILL.md`); l.skill(`${dir}/fine`)
    const { all, skills, files } = loadNoting(l)
    assert.deepEqual(skills.map(s => s.name), ['fine'])
    assert.ok(!all.includes(CANARY))
    assert.ok(files.includes(l.at(dir, 'fine/SKILL.md')) || files.includes(l.at(dir, 'fine')), 'what is opened is noted')
    assert.deepEqual(files.filter(f => f === l.at(secret) || f === l.at(dir, 'demo')), [])
  })
}
test('never opened: a skill folder that is a link into a hidden folder of tokens', t => {
  const l = lab(t), dir = 'home/work/repo/.opencode/skills'
  l.write('home/.session-token/SKILL.md', KEYFILE); l.link(l.at('home/.session-token'), `${dir}/demo`)
  const { skills, files } = loadNoting(l)
  assert.deepEqual([skills, files.filter(f => f.includes('.session-token'))], [[], []])
})
test('a SKILL.md that is a pipe is not waited for', { timeout: 30000 }, t => {
  const l = lab(t)
  l.write('home/work/repo/.opencode/skills/demo/x', ''); execFileSync('mkfifo', [l.at('home/work/repo/.opencode/skills/demo/SKILL.md')])
  assert.deepEqual(loadNoting(l).skills, [])
})
test('a skill about secrets is still listed, also as a link, and so is one with a linked SKILL.md', t => {
  const l = lab(t)
  l.skill('home/.agents/skills/secret-scanner'); l.link('../../.agents/skills/secret-scanner', 'home/.claude/skills/secret-scanner')
  l.write('home/notes/review.md', '---\nname: review\ndescription: Reviews.\n---\n'); l.link(l.at('home/notes/review.md'), 'home/.agents/skills/review/SKILL.md')
  assert.deepEqual(loadNoting(l).skills.map(s => [s.name, s.description, s.entries.length]), [['review', 'Reviews.', 1], ['secret-scanner', 'x', 2]])
})
