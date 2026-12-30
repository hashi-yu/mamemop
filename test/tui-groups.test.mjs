// Which skills and hooks belong together. The rules are pure; the last tests read a throwaway HOME.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { bulkRequest, foldRows, gather, groupFacts, groupHooks, groupSkills, isMarker, sideOf, sourceOf, startsOpen, togglerOf } from '../src/tui-groups.mjs'

const skill = (name, cues = {}, scope = 'global') => ({ name, scope, cues: { plugin: null, source: null, folder: null, markers: [], ...cues } })
/** { label: names } of every group. */
const shape = map => { const out = {}; for (const [k, g] of map) (out[g.label] ||= []).push(k.name || k.script); return out }
const ofSkills = (...list) => shape(groupSkills(list))

test('sources: one spelling for one place, without a login, a query or a fragment', () => {
  const same = ['acme/kit', 'acme/kit.git', 'github:acme/kit', 'https://github.com/acme/kit', 'https://www.github.com/acme/kit.git/', 'git@github.com:acme/kit.git', 'ssh://git@github.com/acme/kit.git', 'git+https://github.com/acme/kit.git#main',
    'https://me:hunter2hunter2@github.com/acme/kit?key=hunter2hunter2', 'x-access-token:hunter2hunter2@github.com/acme/kit', 'https://github.com/acme/kit/tree/main/skills', 'acme/kit@review']
  for (const source of same) assert.equal(sourceOf({ source }), 'gh:acme/kit', source)
  assert.equal(sourceOf({ source: 'https://me:pw@gitlab.com/team/sub/kit.git?x=1' }), 'gitlab.com/team/sub/kit')
  assert.equal(sourceOf({ source: 'team/kit', sourceType: 'gitlab', sourceUrl: 'https://gitlab.com/team/kit.git' }), 'gitlab.com/team/kit')
  assert.equal(sourceOf({ source: 'git@git.example.com:team/kit.git' }), 'git.example.com/team/kit')
  for (const source of ['', '/some/where/skills', '~/skills', './skills', '../x', 'file:///x/y', '@scope/pkg', 'word', 'https://github.com/acme', null, 7, {}]) assert.equal(sourceOf({ source }), null, String(source))
  for (const sourceType of ['local', 'node_modules']) assert.equal(sourceOf({ source: 'acme/kit', sourceType }), null)
  for (const entry of [null, undefined, 'x', []]) assert.equal(sourceOf(entry), null)
})

test('sources: a secret in the address never becomes a label', () => {
  const key = 'sk-proj-' + 'Ab3'.repeat(12)
  for (const source of [`https://${key}@example.com/a/b`, `https://u:${key}@example.com/a/b`, `https://example.com/a/b?token=${key}`, `https://example.com/a/b#${key}`, `https://example.com/${key}/b`, `https://u:abc?${key}@example.com/a/b`]) assert.ok(!(sourceOf({ source }) || '').includes('Ab3Ab3'), source)
})

test('skills: the first rule that fits wins, and one that finds nobody else leaves the skill to the next', () => {
  const all = { plugin: 'tools@market', source: 'gh:acme/kit', folder: '~/kit', markers: ['.kit.json'] }
  assert.deepEqual(ofSkills(skill('a', all), skill('b', all), skill('c', { ...all, plugin: null }), skill('d', { ...all, plugin: null })), { 'tools@market': ['a', 'b'], 'gh:acme/kit': ['c', 'd'] })
  assert.deepEqual(ofSkills(skill('a', all), skill('b', { ...all, plugin: null })), { 'gh:acme/kit': ['a', 'b'] })
  assert.deepEqual(ofSkills(skill('a', { folder: '~/kit' }), skill('b', { folder: '~/kit' }), skill('c', { folder: '~/other' })), { '~/kit': ['a', 'b'] })
  assert.deepEqual(ofSkills(skill('a', { source: 'gh:Acme/Kit' }), skill('b', { source: 'gh:acme/kit' })), { 'gh:Acme/Kit': ['a', 'b'] }) // GitHub does not tell them apart
})

test('skills: a shared hidden file and a shared start of the name take three', () => {
  const m = (n, ...markers) => skill(n, { markers })
  assert.deepEqual(ofSkills(m('a', '.kit.json'), m('b', '.kit.json')), {})
  assert.deepEqual(ofSkills(m('a', '.kit.json'), m('b', '.kit.json'), m('c', '.kit.json', '.x.json')), { kit: ['a', 'b', 'c'] })
  assert.deepEqual(ofSkills(skill('do-a'), skill('do-b')), {})
  assert.deepEqual(ofSkills(skill('do-a'), skill('do-b'), skill('do-c'), skill('done')), { 'do-*': ['do-a', 'do-b', 'do-c'] })
  assert.deepEqual(ofSkills(skill('do-a'), skill('do:b'), skill('do_c')), { do: ['do-a', 'do:b', 'do_c'] })
  assert.deepEqual(ofSkills(...['a', 'b', 'c'].flatMap(x => [skill('x-' + x), skill('12-' + x), skill('-' + x)])), {}) // one letter, a number, nothing
  assert.deepEqual(ofSkills(m('do-a', '.kit.json'), m('do-b', '.kit.json'), m('do-c', '.kit.json'), skill('do-d'), skill('do-e')), { kit: ['do-a', 'do-b', 'do-c'] }) // two are left
  assert.deepEqual(ofSkills(skill('a'), {}, { name: 'b', scope: 'global' }), {})
})

test('skills: a file that may hold a key is no marker', () => {
  for (const name of ['.kit.json', '.my-kit.json', '.author.json']) assert.ok(isMarker(name), name)
  for (const name of ['kit.json', '.kit.yaml', '.json', '.env.json', '.env', '.auth.json', 'auth.json', '.mcp-auth.json', '.credentials.json', '.my-Credentials.json', '.client_secret.json', '.tokens.json']) assert.ok(!isMarker(name), name)
  assert.deepEqual(ofSkills(...['a', 'b', 'c'].map(n => skill(n, { markers: ['.tokens.json'] }))), {})
})

test('skills: what is for this Mac and what is for one project never share a group', () => {
  const s = { source: 'gh:acme/kit' }, list = [skill('a', s), skill('b', s), skill('c', s, 'repo'), skill('d', s, 'repo'), skill('do-1'), skill('do-2'), skill('do-3', {}, 'repo')], ids = [...groupSkills(list)].map(([k, g]) => [k.name, g.id])
  assert.deepEqual(ids, [['a', 'group:skills:global:*:source:gh:acme/kit'], ['b', 'group:skills:global:*:source:gh:acme/kit'], ['c', 'group:skills:repo:*:source:gh:acme/kit'], ['d', 'group:skills:repo:*:source:gh:acme/kit']])
})

const hook = (script, more = {}) => ({ scope: 'global', agent: 'claude-code', event: 'Stop', script: script.split('/').pop(), path: script.includes('/') ? script : null, file: '~/.claude/settings.json', ...more })
const ofHooks = (...list) => shape(groupHooks(list, { scriptOf: h => h.path, roots: ['~/.claude', '~/.codex/', '~/.gemini/config'] }))

test('hooks: scripts in one folder, but not in the folder where an agent keeps its settings', () => {
  assert.deepEqual(ofHooks(hook('~/kit/a.sh'), hook('~/kit/b.sh', { event: 'PreToolUse' }), hook('~/kit/deep/c.sh')), { '~/kit': ['a.sh', 'b.sh'] })
  assert.deepEqual(ofHooks(hook('~/.claude/a.sh'), hook('~/.claude/b.sh')), {})
  assert.deepEqual(ofHooks(hook('~/.claude/hooks/a.sh'), hook('~/.claude/./hooks/b.sh')), { '~/.claude/hooks': ['a.sh', 'b.sh'] })
})

test('hooks: one app or plugin, then one script name in one file, then one moment', () => {
  const app = n => hook(n, { appBundle: 'Acme Helper' })
  assert.deepEqual(ofHooks(app('x'), app('y'), hook('z')), { 'Acme Helper': ['x', 'y'] })
  assert.deepEqual(ofHooks(hook('/Applications/Acme.app/a/x.sh'), hook('/Applications/Acme.app/b/y.sh')), { Acme: ['x.sh', 'y.sh'] })
  const plugin = '~/.gemini/config/plugins/kit/hooks.json'
  assert.deepEqual(ofHooks(hook('x', { file: plugin }), hook('y', { file: plugin })), { kit: ['x', 'y'] })
  assert.deepEqual(ofHooks(hook('run.sh'), hook('run.sh', { event: 'PreToolUse' }), hook('run.sh', { file: '~/.claude/settings.local.json' })), { 'run.sh': ['run.sh', 'run.sh'] })
  assert.deepEqual(ofHooks({ ...hook('run.sh'), path: '$KIT/run.sh' }, { ...hook('run.sh', { event: 'PreToolUse' }), path: '$KIT/run.sh' }), { 'run.sh': ['run.sh', 'run.sh'] }) // nobody knows where that is
  assert.deepEqual(ofHooks(hook('KEY=<REDACTED>'), hook('KEY=<REDACTED>')), {})
  assert.deepEqual(ofHooks(hook('a'), hook('b')), {})
  assert.deepEqual(ofHooks(hook('a'), hook('b'), hook('c')), { Stop: ['a', 'b', 'c'] })
})

test('hooks: agents and scopes stay apart, and a script nobody uses stays on its own', () => {
  assert.deepEqual(ofHooks(hook('~/kit/a.sh'), hook('~/kit/b.sh', { agent: 'codex' }), hook('~/kit/c.sh', { scope: 'repo' })), {})
  assert.deepEqual(ofHooks(...['a', 'b', 'c'].map(n => hook(`~/kit/${n}.sh`, { event: 'script', unused: true }))), {})
})

const row = (id, g, state = 'on') => ({ id, find: 'words', state, g })
const kit = { id: 'g:kit', label: 'kit' }, box = { id: 'g:box', label: 'box' }
const rows = (...list) => gather(list, r => r.g, (g, all) => ({ id: g.id, of: all.length }))

test('rows: groups first by label, then the rest as it was, and one alone needs no group', () => {
  const got = rows(row('a', kit), row('b'), row('c', box), row('d', kit), row('e', box), row('f', { id: 'g:one', label: 'one' }))
  assert.deepEqual(got.map(r => [r.id, r.group?.label]), [['c', 'box'], ['e', 'box'], ['a', 'kit'], ['d', 'kit'], ['b', undefined], ['f', undefined]])
  assert.equal(got[2].find, 'words kit')
})

test('rows: two start open and three start closed, and nothing else decides that', () => {
  assert.deepEqual([1, 2, 3, 60].map(count => startsOpen({ count })), [true, true, false, false])
  const list = rows(row('a', kit), row('b', kit), row('c', box), row('d', box), row('e', box), row('f'))
  assert.deepEqual(foldRows(list).map(r => r.id), ['g:box', 'g:kit', 'a', 'b', 'f'])
  assert.deepEqual(foldRows(list, () => false).map(r => r.id), ['g:box', 'g:kit', 'f'])
  assert.deepEqual(foldRows(list, () => true).map(r => r.id), ['g:box', 'c', 'd', 'e', 'g:kit', 'a', 'b', 'f'])
  assert.deepEqual(foldRows([{ head: 'On' }, { gap: true }]), [{ head: 'On' }, { gap: true }])
})

test('rows: a group that is on and off has one place', () => {
  assert.deepEqual([['on', 'off'], ['off', 'off'], ['off', 'unsure'], ['unsure', 'on']].map(sideOf), ['on', 'off', 'unsure', 'on'])
  assert.deepEqual(groupFacts(['on', 'off', null, 'on']), { total: 4, on: 2, off: 1, other: 1 })
})

// ---- what the loader finds on disk ----
const LOADER = fileURLToPath(new URL('../src/tui-loader.mjs', import.meta.url))
function load(t, files, links = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-groups-'))), app = path.join(home, 'app')
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  for (const [rel, text] of Object.entries({ 'app/.git/HEAD': 'ref: refs/heads/main\n', ...files })) { fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true }); fs.writeFileSync(path.join(home, rel), typeof text === 'string' ? text : JSON.stringify(text).replaceAll('$HOME', home)) }
  for (const [at, to] of Object.entries(links)) { fs.mkdirSync(path.dirname(path.join(home, at)), { recursive: true }); fs.symlinkSync(path.join(home, to), path.join(home, at)) }
  const { CLAUDE_CONFIG_DIR, CODEX_HOME, PI_CODING_AGENT_DIR, ...env } = process.env
  const spy = `import fs from 'node:fs'; const opened = []; for (const m of ['readFileSync', 'openSync']) { const f = fs[m]; fs[m] = (p, ...a) => { try { opened.push(fs.realpathSync(p)) } catch {} return f(p, ...a) } }`
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', `${spy}; const { loadPhase1 } = await import(${JSON.stringify(LOADER)}); const s = loadPhase1(); console.log(JSON.stringify({ skills: s.skills, hooks: s.hooks, opened }))`], { cwd: app, env: { ...env, HOME: home, TMPDIR: home }, encoding: 'utf8' })
  const got = JSON.parse(out)
  return { ...got, opened: got.opened.map(p => path.relative(home, p)), by: Object.fromEntries(got.skills.map(k => [k.path, k])) }
}
const MD = '---\nname: x\ndescription: y\n---\n'

test('a lock file speaks for the folder it manages, not for others with the same name', t => {
  const { by } = load(t, {
    '.agents/.skill-lock.json': { skills: { review: { source: 'acme/kit', installedAt: '2026-12-01T00:00:00Z' }, gone: { source: 'acme/kit' }, constructor: 7 } }, 'app/skills-lock.json': { version: 1, skills: { review: { source: 'other/kit', sourceType: 'github' } } },
    '.agents/skills/review/SKILL.md': MD, '.claude/skills/review/SKILL.md': MD, '.claude/skills/gone/SKILL.md': MD, '.agents/skills/constructor/SKILL.md': MD, 'app/.agents/skills/review/SKILL.md': MD, 'app/.codex/skills/review/SKILL.md': MD,
  }, { 'app/.claude/skills/review': 'app/.agents/skills/review' })
  assert.deepEqual(Object.fromEntries(Object.entries(by).map(([p, k]) => [p, k.cues.source])), { '~/.agents/skills/review': 'gh:acme/kit', '~/.claude/skills/review': null, '~/.claude/skills/gone': null, '~/.agents/skills/constructor': null, '~/app/.agents/skills/review': 'gh:other/kit', '~/app/.codex/skills/review': null })
  assert.deepEqual([by['~/.agents/skills/review'], by['~/.claude/skills/review'], by['~/app/.agents/skills/review']].map(k => k.source.kind), ['skills-cli', 'local', 'skills-cli'])
  assert.deepEqual(by['~/app/.agents/skills/review'].entries.map(e => [e.path, e.link, e.tools]), [['~/app/.claude/skills/review', true, ['claude-code', 'opencode']], ['~/app/.agents/skills/review', false, ['codex', 'pi', 'opencode', 'antigravity']]])
})

test('a lock file that leads to a credential file is never opened, however many links are in between', t => {
  const record = { skills: { review: { source: 'PRIVATE/RECORD' } } }, skills = { '.agents/skills/review/SKILL.md': MD, 'app/.agents/skills/review/SKILL.md': MD }
  for (const [files, links, secret] of [
    [{ 'app/auth.json': record, '.agents/auth.json': record }, { 'app/skills-lock.json': 'app/auth.json', '.agents/.skill-lock.json': '.agents/auth.json' }, /auth\.json$/],
    [{ 'store/plain.json': record }, { 'store/auth.json': 'store/plain.json', 'store/hop.json': 'store/auth.json', 'app/skills-lock.json': 'store/hop.json', '.agents/.skill-lock.json': 'store/hop.json' }, /plain\.json$/], // only the step in the middle has the name
  ]) {
    const { by, opened } = load(t, { ...skills, ...files }, links)
    assert.deepEqual(['~/.agents/skills/review', '~/app/.agents/skills/review'].map(p => [by[p].cues.source, by[p].source.ref, by[p].source.kind]), Array(2).fill([null, null, 'local']))
    assert.ok(opened.length && !opened.some(p => secret.test(p)), String(opened)); assert.ok(!JSON.stringify(by).includes('PRIVATE'))
  }
})

test('the source of a skill is told without the login, the query and the fragment of its address', t => {
  const source = 'https://alice:P4SSCAN@github.com/acme/kit.git?ref=QCANARY#FCANARY'
  const { by, skills } = load(t, { '.agents/.skill-lock.json': { skills: { a: { source }, b: { source: source.replace('github.com', 'git.example.com') }, c: { source: `./here?ref=QCANARY#FCANARY` } } }, 'app/skills-lock.json': { skills: { d: { source } } },
    '.agents/skills/a/SKILL.md': MD, '.agents/skills/b/SKILL.md': MD, '.agents/skills/c/SKILL.md': MD, 'app/.agents/skills/d/SKILL.md': MD })
  assert.deepEqual(Object.values(by).map(k => [k.name, k.source.kind, k.source.ref]).sort(), [['a', 'skills-cli', 'gh:acme/kit'], ['b', 'skills-cli', 'git.example.com/acme/kit'], ['c', 'skills-cli', null], ['d', 'skills-cli', 'gh:acme/kit']])
  assert.doesNotMatch(JSON.stringify(skills), /P4SSCAN|CANARY|alice/)
})

test('a linked skill is known by the folder it comes from, unless that is a skills folder, and by names of files alone', t => {
  const { by } = load(t, { 'kit/one/SKILL.md': MD, 'kit/two/SKILL.md': MD, '.agents/skills/own/SKILL.md': MD, '.agents/skills/own/.kit.json': '{ "key": "NEVER-READ" }', '.agents/skills/own/.tokens.json': '{}', '.agents/skills/own/plain.json': '{}', 'plug/1.0/skills/in/SKILL.md': MD,
    '.claude/plugins/installed_plugins.json': { plugins: { 'plug@market': [{ installPath: '$HOME/plug/1.0' }], 'all@market': [{ installPath: '$HOME' }], 'odd@market': [null, { installPath: 7 }] } } },
  { '.claude/skills/one': 'kit/one', '.claude/skills/two': 'kit/two', '.claude/skills/own': '.agents/skills/own', '.claude/skills/in': 'plug/1.0/skills/in' })
  assert.deepEqual([by['~/kit/one'], by['~/kit/two'], by['~/.agents/skills/own'], by['~/plug/1.0/skills/in']].map(k => [k.cues.folder, k.cues.plugin]), [['~/kit', null], ['~/kit', null], [null, null], ['~/plug/1.0/skills', 'plug@market']])
  assert.deepEqual(by['~/.agents/skills/own'].cues.markers, ['.kit.json'])
  assert.ok(!JSON.stringify(by).includes('NEVER-READ'))
})

test('a skills folder that is a link itself makes no group of everything in it', t => {
  const { by } = load(t, { 'dotfiles/skills/a/SKILL.md': MD, 'dotfiles/skills/b/SKILL.md': MD }, { '.agents/skills': 'dotfiles/skills', '.claude/skills/a': 'dotfiles/skills/a', '.claude/skills/b': 'dotfiles/skills/b' })
  assert.deepEqual(Object.values(by).map(k => k.cues.folder), [null, null])
})

test('a hook knows the app it runs something of', t => {
  const run = command => [{ hooks: [{ type: 'command', command }] }]
  const { hooks } = load(t, { '.claude/settings.json': { hooks: { Stop: run('"/Applications/Acme Helper.app/Contents/x" --go'), PreToolUse: run('/Applications/Acme\\ Helper.app/Contents/y'), SessionEnd: run('echo hi') } } })
  assert.deepEqual(hooks.map(h => h.appBundle), ['Acme Helper', 'Acme Helper', null])
})

test('o on a group: off as soon as one is on for the tools that are asked, else on', () => {
  const id = 'group:skills:global:*:source:gh:acme/kit', CC = 'claude-code', CX = 'codex', both = [CC, CX], it = (name, on, here = both) => ({ name, real: `/s/${name}`, here, on })
  const asks = (who, ...items) => bulkRequest(id, { who, scope: 'user', items })?.action ?? null
  assert.deepEqual([asks('all', it('a', both), it('b', both)), asks('all', it('a', []), it('b', [])), asks('all', it('a', []), it('b', [CX]))], ['off', 'on', 'off'])
  assert.deepEqual([asks(CC, it('a', [CX])), asks(CX, it('a', [CX])), asks(CC, it('a', []), it('b', [CC]))], ['on', 'off', 'off'])
  assert.equal(asks('all', it('a', []), it('b', ['pi', 'antigravity'], [])), 'on', 'other tools do not count')
  assert.equal(asks('all', it('a', []), it('b', both, [])), 'on', 'nor does what is only in the other scope')
  assert.equal(asks('all', it('a', both, []), it('b', [], [])), 'off', 'unless all of it is there')
  assert.deepEqual(bulkRequest(id, { who: CC, scope: 'repo', items: [it('a', both)] }), { action: 'off', scope: 'repo', who: CC, items: [{ name: 'a', real: '/s/a' }] })
})
test('o is only for groups whose tools have known rules for on and off', () => {
  const items = [{ name: 'a', real: '/s/a', here: ['claude-code'], on: ['claude-code', 'pi'] }], ask = (id, who) => bulkRequest(id, { who, scope: 'user', items }), skills = 'group:skills:global:*:prefix:do'
  for (const who of ['pi', 'antigravity', 'cursor']) assert.equal(ask(skills, who), null, who)
  assert.equal(ask(`${skills}:not`, 'all'), null); assert.equal(ask('group:hooks:global:codex:event:Stop', 'all'), null); assert.equal(bulkRequest(skills, { who: 'all', scope: 'user', items: [] }), null)
  assert.equal(togglerOf('group:hooks:global:codex:event:Stop'), null); assert.deepEqual(togglerOf(skills).agents, ['claude-code', 'codex', 'opencode'])
})
test('o on a group: OpenCode counts on this Mac, and in a project only when it is asked for by itself', () => {
  const OC = 'opencode', it = (on, here = ['claude-code', OC]) => ({ name: 'a', real: '/s/a', here, on }), ask = (who, scope, ...items) => bulkRequest('group:skills:global:*:prefix:do', { who, scope, items }).action
  assert.deepEqual([ask('all', 'user', it([OC])), ask('all', 'repo', it([OC])), ask(OC, 'user', it([OC])), ask(OC, 'user', it(['claude-code'])), ask(OC, 'repo', it([OC])), ask('all', 'repo', it([OC], [OC]))], ['off', 'on', 'off', 'on', 'off', 'off'])
})
