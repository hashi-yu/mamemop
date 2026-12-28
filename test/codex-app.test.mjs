// How mamemop asks Codex which skills are on, with a stand-in for `codex`. What Codex itself makes of a rule is asked of the real one in test/live/skills.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const CLI = fileURLToPath(new URL('../mamemop.mjs', import.meta.url)), APP = new URL('../src/codex-app.mjs', import.meta.url).href
const sleep = ms => new Promise(done => setTimeout(done, ms))

// The stand-in notes how it was started, lists every skill it finds the way Codex does (by real path), and turns off what `off` in its answer file names.
const FAKE = String.raw`
const fs = require('fs'), path = require('path'), H = process.env.HOME, X = process.env.CODEX_HOME, lab = path.dirname(H)
const plan = JSON.parse(fs.readFileSync(lab + '/plan.json', 'utf8'))
const files = fs.existsSync(X) ? fs.readdirSync(X).sort() : [], mode = p => (fs.statSync(p).mode & 0o777).toString(8)
fs.appendFileSync(lab + '/calls', JSON.stringify({ pid: process.pid, args: process.argv.slice(2), codexHome: X, home: H, files, mode: mode(X), configMode: files.includes('config.toml') ? mode(X + '/config.toml') : null, config: files.includes('config.toml') ? fs.readFileSync(X + '/config.toml', 'utf8') : null, skills: fs.readdirSync(X + '/skills').sort() }) + '\n')
if (plan.mode === 'die') process.exit(3)
if (plan.mode === 'hang') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); return }
if (plan.mode === 'noise') { console.log('not JSON'); console.log('{"method":"configWarning","params":{}}') }
const list = (dir, scope) => { let names = []; try { names = fs.readdirSync(dir) } catch {} return names.flatMap(n => { try { const p = fs.realpathSync(path.join(dir, n, 'SKILL.md')); return [{ name: n, path: p, scope: n === '.system' ? 'system' : scope, enabled: !(plan.off || []).some(o => p.endsWith(o)), pluginId: null }] } catch { return [] } }) }
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line), say = body => console.log(JSON.stringify({ id: m.id, ...body }))
  if (m.method === 'initialize') return say({ result: {} })
  if (m.method === 'skills/config/write') {
    if (plan.mode === 'die-midway') process.exit(3)
    if (plan.mode === 'hang-midway') { process.on('SIGTERM', () => {}); return }
    if (plan.mode === 'error-midway') return say({ error: { code: 1, message: 'config.toml says TOP-SECRET' } })
    const p = JSON.stringify(m.params.path), text = fs.readFileSync(X + '/config.toml', 'utf8'), kept = text.split(/^(?=\[)/m).filter(b => !(b.startsWith('[[skills.config]]') && b.includes('path = ' + p))).join('')
    fs.writeFileSync(X + '/config.toml', (plan.mode === 'loses' ? kept.replace(/^#.*\n/m, '') : kept) + (m.params.enabled ? '' : '\n[[skills.config]]\npath = ' + p + '\nenabled = false\n'))
    return say({ result: { effectiveEnabled: m.params.enabled } })
  }
  if (m.method !== 'skills/list') return
  if (plan.rules) { const text = fs.readFileSync(X + '/config.toml', 'utf8'); plan.off = [...text.matchAll(/^path = (".*")\nenabled = false$/gm)].map(x => JSON.parse(x[1])).concat(plan.always || [], plan.mode === 'too-much' && text.includes('enabled = false') ? ['beta/SKILL.md'] : []) }
  fs.writeFileSync(X + '/state.sqlite', 'x')
  const cwd = m.params.cwds[0]
  if (plan.mode === 'error') return say({ error: { code: 1, message: 'config.toml says TOP-SECRET' } })
  if (plan.mode === 'bad-config') return say({ result: { data: [{ cwd, skills: [], errors: [{ path: cwd, message: 'failed to reload config: TOP-SECRET' }] }] } })
  if (plan.mode === 'odd') return say({ result: { data: [{ cwd, skills: [{ path: 1 }], errors: [] }] } })
  const skills = [...list(H + '/.agents/skills', 'user'), ...list(X + '/skills', 'user'), ...list(cwd + '/.agents/skills', 'repo'), ...list(cwd + '/.codex/skills', 'repo')]
  say({ result: { data: [{ cwd, errors: [{ path: H + '/.agents/skills/bad/SKILL.md', message: 'x' }], skills: [...skills, { name: 'built-in', path: X + '/skills/.system/built-in/SKILL.md', scope: 'system', enabled: true }, { name: 'p:x', path: H + '/plugin/SKILL.md', scope: 'user', enabled: true, pluginId: 'p@m' }] }] } })
})
`

function lab(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-codex-app-'))), at = (...parts) => path.join(root, ...parts)
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const write = (rel, body, mode) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), body, { mode }); return at(rel) }
  const skill = rel => write(`${rel}/SKILL.md`, `---\nname: ${path.basename(rel)}\ndescription: x\n---\n`)
  const link = (target, rel) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.symlinkSync(target, at(rel)) }
  const plan = value => write('plan.json', JSON.stringify(value))
  for (const dir of ['home', 'tmp', 'repo/.git', 'node']) fs.mkdirSync(at(dir), { recursive: true })
  write('bin/fake.cjs', FAKE)
  write('bin/codex', `#!/bin/sh\nexec "${process.execPath}" "${at('bin/fake.cjs')}" "$@"\n`, 0o755)
  plan({})
  const env = more => ({ HOME: at('home'), TMPDIR: at('tmp'), PATH: `${at('bin')}:/usr/bin:/bin`, NO_COLOR: '1', ...more })
  const cli = (args, more, cwd = at('repo')) => spawnSync(process.execPath, [CLI, ...args], { cwd, env: env(more), encoding: 'utf8', timeout: 15000 })
  const json = (...args) => { const r = cli([...args, '--json']); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout) }
  const calls = () => { try { return fs.readFileSync(at('calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) } catch { return [] } }
  const alive = () => calls().filter(({ pid }) => { try { process.kill(pid, 0); return true } catch { return false } }).length
  const copies = () => fs.readdirSync(at('tmp')).filter(n => n.startsWith('mamemop-codex-'))
  /** What is left of the last question, after a moment: nothing. */
  const clean = async () => { for (let i = 0; i < 40 && (alive() || copies().length); i++) await sleep(50); assert.deepEqual([alive(), copies()], [0, []]) }
  const tree = dir => fs.readdirSync(dir, { recursive: true }).sort().map(f => { const s = fs.lstatSync(path.join(dir, f)); return `${f} ${s.mode} ${s.isFile() ? fs.readFileSync(path.join(dir, f), 'utf8') : ''}` })
  return { root, at, write, skill, link, plan, env, cli, json, calls, alive, copies, clean, tree }
}
const codexOf = rows => Object.fromEntries(rows.map(r => [r.name, r.state.codex && `${r.state.codex.value}/${r.state.codex.checked}`]))
const rule = (body, enabled = false) => `[[skills.config]]\n${body}\nenabled = ${enabled}\n`

test('Codex gets a private copy: the settings and the skills, never a credential, and nothing is written to the real folder', async t => {
  const l = lab(t)
  l.write('home/.codex/config.toml', 'model = "x"\n'); l.write('home/.codex/auth.json', '{"OPENAI_API_KEY":"TOP-SECRET"}'); l.write('home/.codex/history.jsonl', 'x')
  for (const s of ['home/.codex/skills/cxonly', 'home/.codex/skills/.system/built-in', 'home/.agents/skills/alpha', 'repo/.agents/skills/rskill', 'repo/.codex/skills/rcx']) l.skill(s)
  l.plan({ off: ['cxonly/SKILL.md', 'rskill/SKILL.md'] })
  const before = l.tree(l.at('home')), rows = l.json('skills')
  assert.deepEqual(codexOf(rows), { alpha: 'on/agent', cxonly: 'off/agent', rskill: 'off/agent', rcx: 'on/agent' })
  assert.deepEqual(rows.find(r => r.name === 'cxonly').state, { 'claude-code': null, codex: { value: 'off', by: '~/.codex/config.toml', checked: 'agent', reason: null } })
  const [call, ...more] = l.calls()
  assert.deepEqual(more, [])
  assert.deepEqual(call.args.slice(0, 3), ['app-server', '--disable', 'plugins'])
  assert.deepEqual([call.files, call.skills, call.config], [['config.toml', 'skills'], ['cxonly'], 'model = "x"\n'])
  assert.deepEqual([call.mode, call.configMode, call.home], ['700', '600', l.at('home')])
  assert.equal(path.dirname(call.codexHome), l.at('tmp'))
  assert.deepEqual(l.tree(l.at('home')), before)
  await l.clean()
})

test('a config.toml that leads to a credential file is not copied', async t => {
  const l = lab(t)
  l.write('home/.codex/auth.json', 'TOP-SECRET'); l.link('auth.json', 'home/.codex/config.toml'); l.skill('home/.agents/skills/alpha')
  assert.deepEqual(codexOf(l.json('skills')), { alpha: 'on/file' })
  assert.deepEqual(l.calls(), [])
  await l.clean()
})

test('codex-home: a moved CODEX_HOME is the one that is copied', t => {
  const l = lab(t)
  l.write('home/cx/config.toml', 'model = "moved"\n'); l.skill('home/cx/skills/moved'); l.skill('home/.codex/skills/old')
  const r = l.cli(['skills', '--json'], { CODEX_HOME: l.at('home/cx') })
  assert.deepEqual(codexOf(JSON.parse(r.stdout)), { moved: 'on/agent' })
  assert.equal(l.calls()[0].config, 'model = "moved"\n')
  assert.deepEqual(fs.readdirSync(l.at('home/cx')).sort(), ['config.toml', 'skills'])
})

test('no-codex: nothing is started, and without its settings Codex is left out', t => {
  const l = lab(t), run = () => JSON.parse(l.cli(['skills', '--json'], { PATH: '/usr/bin:/bin' }).stdout)
  l.skill('home/.agents/skills/alpha')
  assert.equal(run()[0].state.codex, null)
  l.write('home/.codex/config.toml', rule('name = "alpha"'))
  const { codex } = run()[0].state
  assert.deepEqual([codex.value, codex.checked], ['off', 'file'])
  assert.match(codex.reason, /not confirmed by Codex: codex is not on PATH/)
  assert.deepEqual([l.calls(), l.copies()], [[], []])
})

test('codex-shim: a shim that needs the real HOME works, and what it started is stopped with it', async t => {
  const l = lab(t)
  l.skill('home/.agents/skills/alpha'); l.write('home/.shimrc', '')
  l.write('bin/codex', `#!/bin/sh\n[ -f "$HOME/.shimrc" ] || exit 126\n"${process.execPath}" "${l.at('bin/fake.cjs')}" "$@"\n`, 0o755)
  assert.deepEqual(codexOf(l.json('skills')), { alpha: 'on/agent' })
  await l.clean()
})

test('link-on, linkoff, codexlink, literal-on, name-rule-on, tilde-on, two-spellings-on: the answer of Codex counts, by real path, whatever the file looks like', t => {
  const l = lab(t), alpha = l.at('home/.agents/skills/alpha/SKILL.md')
  for (const s of ['home/.agents/skills/alpha', 'home/dot/linked', 'home/.codex/skills/cxonly']) l.skill(s)
  l.link(l.at('home/dot/linked'), 'home/.agents/skills/skill-l'); l.link(l.at('home/.codex/skills/cxonly'), 'home/.claude/skills/cxonly')
  const state = () => codexOf(l.json('skills')), all = { alpha: 'on/agent', 'skill-l': 'on/agent', cxonly: 'on/agent' }
  l.plan({ off: ['dot/linked/SKILL.md'] }); assert.deepEqual(state(), { ...all, 'skill-l': 'off/agent' })
  l.plan({ off: ['cxonly/SKILL.md'] }); assert.deepEqual(state(), { ...all, cxonly: 'off/agent' })
  for (const [name, text] of [['literal', rule(`path = '${alpha}'`)], ['name', rule('name = "alpha"')], ['tilde', rule('path = "~/.agents/skills/alpha/SKILL.md"')], ['two spellings', rule(`path = "${alpha}"`, true) + rule('path = "~/.agents/skills/alpha/SKILL.md"')]]) {
    l.write('home/.codex/config.toml', text)
    l.plan({ off: ['alpha/SKILL.md'] }); assert.deepEqual(state(), { ...all, alpha: 'off/agent' }, name)
    l.plan({}); assert.deepEqual(state(), all, name)
  }
})

test('a relative rule is not guessed at, and Codex is not even asked', t => {
  const l = lab(t)
  l.skill('home/.agents/skills/alpha'); l.write('home/.codex/config.toml', rule('path = "../.agents/skills/alpha/SKILL.md"'))
  const { codex } = l.json('skills')[0].state
  assert.deepEqual([codex.value, codex.by, codex.checked], ['unknown', '~/.codex/config.toml', 'file'])
  assert.deepEqual(l.calls(), [])
  assert.match(l.cli(['skills']).stdout, /on and off in Codex come from its settings file, not from Codex: a skill rule .* relative path/)
})

const FAILURES = { die: 'Codex stopped early', hang: 'no answer within 3 seconds', error: 'Codex could not read its settings', 'bad-config': 'Codex could not read its settings', odd: 'Codex gave an answer that mamemop does not know' }
for (const [mode, reason] of Object.entries(FAILURES)) {
  test(`${mode}: the file is what is left, it says so, and nothing stays behind`, async t => {
    const l = lab(t)
    l.skill('home/.agents/skills/alpha'); l.write('home/.codex/config.toml', rule('name = "alpha"')); l.plan({ mode })
    const start = performance.now(), r = l.cli(['skill', 'alpha', '--json']), ms = performance.now() - start
    assert.equal(r.status, 0, r.stderr)
    assert.ok(ms < 3500, `${ms} ms`)
    assert.deepEqual(JSON.parse(r.stdout).state.codex, { value: 'off', by: '~/.codex/config.toml', checked: 'file', reason: `not confirmed by Codex: ${reason}` })
    assert.ok(!(r.stdout + r.stderr).includes('TOP-SECRET'))
    assert.deepEqual([l.calls().length, l.alive(), l.copies()], [1, 0, []])
  })
}

test('lines that are no answer are passed over', t => {
  const l = lab(t)
  l.skill('home/.agents/skills/alpha'); l.plan({ mode: 'noise' })
  assert.deepEqual(codexOf(l.json('skills')), { alpha: 'on/agent' })
})

for (const [name, stop] of [
  ['Ctrl+C in the terminal', child => process.kill(-child.pid, 'SIGINT')],
  ['SIGTERM to mamemop alone', child => child.kill('SIGTERM')],
  ['SIGKILL to mamemop alone', child => child.kill('SIGKILL')],
]) {
  test(`${name} while Codex hangs leaves no process and no copy`, async t => {
    const l = lab(t)
    l.skill('home/.agents/skills/alpha'); l.plan({ mode: 'hang' })
    const child = spawn(process.execPath, [CLI, 'skills'], { cwd: l.at('repo'), env: l.env(), stdio: 'ignore', detached: true }), gone = new Promise(done => child.on('exit', done))
    for (let i = 0; i < 100 && !l.calls().length; i++) await sleep(20)
    assert.equal(l.alive(), 1)
    stop(child); await gone
    await l.clean()
  })
}

test('codexList does not block, and an abort stops it at once', async t => {
  const l = lab(t)
  l.skill('home/.agents/skills/alpha'); l.plan({ mode: 'hang' })
  const script = `const { codexList } = await import(${JSON.stringify(APP)}); const stop = new AbortController(); let ticks = 0
    const beat = setInterval(() => { if (++ticks === 50) stop.abort() }, 10), start = performance.now()
    const { skills } = await codexList({ signal: stop.signal }); clearInterval(beat); console.log(JSON.stringify({ skills, ticks, ms: performance.now() - start }))`
  const { skills, ticks, ms } = JSON.parse(spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: l.at('repo'), env: l.env(), encoding: 'utf8' }).stdout)
  assert.equal(skills, null)
  assert.ok(ticks >= 50 && ms < 2500, `${ticks} ticks, ${ms} ms`)
  await l.clean()
})

test('only skills and skill ask Codex', t => {
  const l = lab(t)
  l.skill('home/.agents/skills/alpha')
  for (const args of [['status'], ['bloat'], ['audit'], ['json'], ['here'], ['unused']]) { const r = l.cli([...args, '--json']); assert.equal(r.status, 0, r.stderr); assert.ok(!r.stdout.includes('"checked"'), args[0]) }
  assert.deepEqual(l.calls(), [])
  l.json('skills'); l.json('skill', 'alpha')
  assert.equal(l.calls().length, 2)
})

test('skills --json keeps every key it had, in a project it lists the skills of both agents, and it names a settings file that is not used', t => {
  const l = lab(t)
  for (const s of ['home/.agents/skills/alpha', 'repo/.claude/skills/rcc', 'repo/.codex/skills/rcx']) l.skill(s)
  l.link(l.at('home/.agents/skills/alpha'), 'home/.claude/skills/alpha')
  l.write('home/.claude/settings.json', '{"skillOverrides":{"alpha":"off"}}'); l.write('repo/.claude/settings.json', '{"skillOverrides":{"rcc":false}}')
  const rows = l.json('skills'), alpha = rows.find(r => r.name === 'alpha')
  assert.deepEqual(Object.keys(alpha), ['name', 'path', 'description', 'source', 'created', 'mode', 'links', 'uses', 'loaded', 'state'])
  assert.deepEqual(rows.map(r => r.name).sort(), ['alpha', 'rcc', 'rcx'])
  assert.deepEqual([alpha.state['claude-code'].value, alpha.state['claude-code'].by], ['off', '~/.claude/settings.json'])
  assert.equal(rows.find(r => r.name === 'rcc').state['claude-code'].value, 'on')
  assert.match(l.cli(['skills']).stdout, /Claude Code does not use .*repo\/\.claude\/settings\.json: skillOverrides has a value for "rcc"/)
  assert.match(l.cli(['skill', 'alpha']).stdout, /state\s+claude-code off\s+set by ~\/\.claude\/settings\.json/)
})

// ---- turning a skill on or off in a text ----
const EDIT = `const { editCodexSkills } = await import(${JSON.stringify(APP)}); const { text, edits } = JSON.parse(process.argv[1]), r = editCodexSkills(text, edits)
  console.log(JSON.stringify(r.ok ? { ...r, before: [...r.before], after: [...r.after] } : r))`
const editLab = t => {
  const l = lab(t), md = n => l.at('home/.agents/skills', n, 'SKILL.md')
  for (const n of ['alpha', 'beta']) l.skill(`home/.agents/skills/${n}`)
  l.write('home/.codex/config.toml', 'model = "the real one"\n'); l.write('home/.codex/auth.json', 'TOP-SECRET')
  const args = (text, ...edits) => ['--input-type=module', '-e', EDIT, JSON.stringify({ text, edits: edits.map(([skill, enabled]) => ({ skill, enabled })) })]
  const edit = (...all) => { const r = spawnSync(process.execPath, args(...all), { cwd: l.at('repo'), env: l.env(), encoding: 'utf8', timeout: 15000 }); assert.equal(r.status, 0, r.stderr); assert.ok(!r.stdout.includes('TOP-SECRET')); return JSON.parse(r.stdout) }
  l.plan({ rules: true })
  return { ...l, md, args, edit }
}
const offRule = p => `\n[[skills.config]]\npath = ${JSON.stringify(p)}\nenabled = false\n`

test('Codex edits a private copy: the text comes back, the real folder stays as it is, and no credential goes along', async t => {
  const l = editLab(t), before = l.tree(l.at('home')), text = '# mine\nmodel = "x"\n'
  const r = l.edit(text, [l.md('alpha'), false])
  assert.deepEqual([r.ok, r.text, r.before, r.after], [true, text + offRule(l.md('alpha')), [[l.md('alpha'), true], [l.md('beta'), true]], [[l.md('alpha'), false], [l.md('beta'), true]]])
  assert.deepEqual(l.edit(r.text, [l.md('alpha'), true], [l.md('beta'), false]).text, `${text}\n${offRule(l.md('beta'))}`)
  assert.equal(l.edit(text).text, text)
  for (const call of l.calls()) assert.deepEqual([call.files, call.mode, call.configMode, call.home, path.dirname(call.codexHome)], [['config.toml', 'skills'], '700', '600', l.at('home'), l.at('tmp')])
  assert.deepEqual(l.tree(l.at('home')), before)
  await l.clean()
})

test('crlf-bom, comment, backslash: line ends, the mark at the start, comments and odd folder names survive', async t => {
  const l = editLab(t), odd = 'a"b\\c'
  l.skill(`home/.agents/skills/${odd}`)
  const text = '\uFEFF# mine\r\nmodel = "x" # why\r\n\r\n[mcp_servers.a]\r\n# in between\r\ncommand = "x"\r\n'
  const r = l.edit(text, [l.md(odd), false])
  assert.equal(r.text, text + offRule(l.md(odd)).replace(/\n/g, '\r\n'))
  assert.deepEqual(r.after.find(([p]) => p === l.md(odd)), [l.md(odd), false])
  assert.equal(l.edit('a = 1\r\nb = 2\nc = 3', [l.md('alpha'), false]).text.startsWith('a = 1\r\nb = 2\nc = 3'), true) // mixed: what Codex left alone stays
  await l.clean()
})

test('an edit is refused when Codex loses lines, when it has no effect, when it changes more, and for a skill that Codex does not list', async t => {
  const l = editLab(t), text = '# mine\nmodel = "x"\n', alpha = l.md('alpha')
  for (const [plan, skill, enabled, why] of [
    [{ mode: 'loses' }, alpha, false, 'Codex would drop other lines from this file'],
    [{ always: ['alpha/SKILL.md'] }, alpha, true, 'another rule in this file decides about this skill, so the change would not take effect'],
    [{ mode: 'too-much' }, alpha, false, 'Codex would change other skills too'],
    [{}, l.md('nowhere'), false, 'Codex does not list this skill'],
  ]) { l.plan({ rules: true, ...plan }); assert.deepEqual(l.edit(text, [skill, enabled]), { ok: false, why }) }
  await l.clean()
})

test('codex-shim: an edit goes through a shim that needs the real HOME', async t => {
  const l = editLab(t)
  l.write('home/.shimrc', ''); l.write('bin/codex', `#!/bin/sh\n[ -f "$HOME/.shimrc" ] || exit 126\n"${process.execPath}" "${l.at('bin/fake.cjs')}" "$@"\n`, 0o755)
  assert.equal(l.edit('', [l.md('alpha'), false]).ok, true)
  await l.clean()
})

test('a rule that a delete takes out of the text: Codex is only asked what it makes of the rest, and changes nothing', async t => {
  const l = editLab(t), { withoutRule, codexRules } = await import('../src/changes.mjs'), rule = n => `[[skills.config]]\npath = ${JSON.stringify(l.md(n))}\nenabled = false`
  const text = `a = 1\n\n${rule('alpha')}\n\n# mine\n${rule('beta')}\n`, rest = withoutRule(text, codexRules(text)[0])
  assert.equal(rest, `a = 1\n\n# mine\n${rule('beta')}\n`)
  l.plan({ rules: true }); const r = l.edit(rest)
  assert.deepEqual([r.ok, r.text, l.calls().at(-1).config], [true, rest, rest]); assert.deepEqual([new Map(r.before).get(l.md('alpha')), new Map(r.before).get(l.md('beta'))], [true, false])
  await l.clean()
})

for (const [mode, why] of Object.entries({ die: 'Codex stopped early', 'die-midway': 'Codex stopped early', hang: 'no answer within 3 seconds', 'hang-midway': 'no answer within 3 seconds', 'error-midway': 'Codex could not change its settings' })) {
  test(`edit, ${mode}: refused in time, and nothing stays behind`, async t => {
    const l = editLab(t), start = performance.now()
    l.plan({ rules: true, mode })
    assert.deepEqual(l.edit('a = "TOP-SECRET"\n', [l.md('alpha'), false]), { ok: false, why })
    assert.ok(performance.now() - start < 3700)
    await l.clean()
  })
}

test('SIGKILL to mamemop in the middle of an edit leaves no process and no copy', async t => {
  const l = editLab(t)
  l.plan({ rules: true, mode: 'hang-midway' })
  const child = spawn(process.execPath, l.args('a = 1\n', [l.md('alpha'), false]), { cwd: l.at('repo'), env: l.env(), stdio: 'ignore' }), gone = new Promise(done => child.on('exit', done))
  for (let i = 0; i < 100 && !l.calls().length; i++) await sleep(20)
  await sleep(100); assert.equal(l.alive(), 1)
  child.kill('SIGKILL'); await gone
  await l.clean()
})

// ---- the TUI: a list of names from Codex says nothing about a folder that Codex does not read ----
/** What the TUI makes of every skill, before and after Codex says which skills are on. `cached`: the names in its last saved answer. */
function tuiSkills(l, cached, { env, setup = '' } = {}) {
  l.write('tmp/mamemop-cache/codex-native.json', JSON.stringify({ checkedAt: Date.now(), skills: cached }))
  const script = `import fs from 'node:fs'
    ${setup}
    const { loadPhase1, startPhase2 } = await import(${JSON.stringify(new URL('../src/tui-loader.mjs', import.meta.url).href)})
    const state = loadPhase1(), see = () => ({ total: state.agents.find(a => a.id === 'codex').total, rows: Object.fromEntries(state.skills.map(k => [k.path, { loaded: k.loaded.codex, linked: k.linked.codex, off: !!k.disabledIn.codex }])) })
    const file = see()
    let done = false
    startPhase2(state, () => { if (state.loading.codexStates || done) return; done = true; process.stdout.write(JSON.stringify({ file, agent: see(), unconfirmed: state.codexUnconfirmed }), () => process.exit(0)) })`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: l.at('repo'), env: l.env(env), encoding: 'utf8', timeout: 15000 })
  assert.equal(r.status, 0, r.stderr)
  return JSON.parse(r.stdout)
}
const loadedIn = ({ rows }) => Object.keys(rows).filter(p => rows[p].loaded).sort()
const COPIES = ['.agents/skills', '.claude/skills', '.gemini/config/skills']

test('the TUI: of skills with the same name, only the one in a folder of Codex is loaded by Codex', t => {
  const l = lab(t)
  for (const dir of COPIES) l.skill(`home/${dir}/dup`)
  const { file, agent, unconfirmed } = tuiSkills(l, ['dup'])
  assert.equal(unconfirmed, null)
  for (const seen of [file, agent]) {
    assert.deepEqual(loadedIn(seen), ['~/.agents/skills/dup'])
    assert.deepEqual(Object.keys(seen.rows).filter(p => seen.rows[p].linked), ['~/.agents/skills/dup'])
    assert.equal(Object.keys(seen.rows).length, 3)
  }
})

test('the TUI: a copy elsewhere does not keep a skill loaded that is off in Codex', t => {
  const l = lab(t)
  for (const dir of COPIES) l.skill(`home/${dir}/dup`)
  l.plan({ off: ['.agents/skills/dup/SKILL.md'] })
  const { file, agent } = tuiSkills(l, ['dup'])
  assert.deepEqual([loadedIn(file), file.total], [['~/.agents/skills/dup'], 1])
  assert.deepEqual([loadedIn(agent), agent.total], [[], 0])
  assert.equal(agent.rows['~/.agents/skills/dup'].off, true)
})

test('the TUI: CODEX_HOME is a folder of Codex, and the usual one is not any more', t => {
  const l = lab(t)
  for (const dir of ['home/.codex/skills', 'home/.claude/skills', 'cx/skills']) l.skill(`${dir}/dup`)
  const { file, agent } = tuiSkills(l, ['dup'], { env: { CODEX_HOME: l.at('cx') } })
  for (const seen of [file, agent]) assert.deepEqual(loadedIn(seen), [l.at('cx/skills/dup')])
})

test('the TUI: links count by the real path, in either direction, for a folder and for SKILL.md alone', t => {
  const l = lab(t)
  l.skill('home/.agents/skills/there'); l.link(l.at('home/.agents/skills/there'), 'home/.claude/skills/there')
  l.skill('home/.claude/skills/back'); l.link(l.at('home/.claude/skills/back'), 'home/.agents/skills/back'); l.skill('home/.gemini/config/skills/back')
  l.skill('home/.agents/skills/md'); l.link(l.at('home/.agents/skills/md/SKILL.md'), 'home/.claude/skills/md/SKILL.md'); l.skill('home/.gemini/config/skills/md')
  const want = ['~/.agents/skills/md', '~/.agents/skills/there', '~/.claude/skills/back', '~/.claude/skills/md']
  const { file, agent } = tuiSkills(l, ['there', 'back', 'md'])
  assert.deepEqual([loadedIn(file), loadedIn(agent)], [want, want])
  l.plan({ off: ['.agents/skills/md/SKILL.md'] })
  assert.deepEqual(loadedIn(tuiSkills(l, ['there', 'back', 'md']).agent), ['~/.agents/skills/there', '~/.claude/skills/back'])
  l.plan({})
  l.write('home/.codex/config.toml', `[[skills.config]]\npath = ${JSON.stringify(l.at('home/.agents/skills/md/SKILL.md'))}\nenabled = false\n`)
  assert.deepEqual(loadedIn(tuiSkills(l, ['there', 'back', 'md']).file), ['~/.agents/skills/there', '~/.claude/skills/back'])
})

test('the TUI: a link into the skills folder of the machine counts, a copy with the same name does not', t => {
  const l = lab(t)
  l.skill('etc/shared'); l.link(l.at('etc/shared'), 'home/.claude/skills/shared'); l.skill('home/.gemini/config/skills/shared')
  const setup = `const real = fs.realpathSync; fs.realpathSync = p => real(p === '/etc/codex/skills' ? ${JSON.stringify(l.at('etc'))} : p)`
  assert.deepEqual(loadedIn(tuiSkills(l, ['shared'], { setup }).file), [l.at('etc/shared')])
})

test('the TUI: a link from the project alone does not make a skill of the user one that Codex loads everywhere', t => {
  const l = lab(t)
  l.skill('home/.claude/skills/only'); l.link(l.at('home/.claude/skills/only'), 'repo/.agents/skills/only')
  const { file, agent } = tuiSkills(l, ['only'])
  assert.deepEqual([loadedIn(file), loadedIn(agent)], [[], []])
})
