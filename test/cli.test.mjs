// The options of `mamemop` on its own, as a script gets them: run the real CLI and read what it prints.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const CLI = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: os.tmpdir(), encoding: 'utf8' })

test('--version prints the version in package.json and nothing else', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  const { status, stdout, stderr } = run('--version')
  assert.deepEqual({ status, stdout, stderr }, { status: 0, stdout: `${pkg.version}\n`, stderr: '' })
})

test('--version is an option of mamemop itself, takes no value and hides no typing mistake', () => {
  for (const [args, message] of [
    [['--version=1'], /--version takes no value/],
    [['--version', '--bogus'], /unknown option --bogus/],
    [['status', '--version'], /unknown option --version for "status"/],
  ]) {
    const { status, stdout, stderr } = run(...args)
    assert.equal(status, 1, args.join(' '))
    assert.equal(stdout, '', args.join(' '))
    assert.match(stderr, message)
  }
})

test('--help mentions --version, and where --theme, --icons and --background are explained', () => {
  const { status, stdout } = run('--help')
  assert.equal(status, 0)
  assert.match(stdout, /^ {2}--version\s+print the version/m)
  assert.match(stdout, /--theme, --icons and --background .*mamemop tui --help/)
  const tui = run('tui', '--help').stdout
  assert.match(tui, /--theme/)
  assert.match(tui, /--icons/)
  assert.match(tui, /--background/)
  assert.match(tui, /\$XDG_CONFIG_HOME\/mamemop\/theme when XDG_CONFIG_HOME is an absolute path/)
})

test('help states config-dir env vars are read-only scope on top-level, clean, fix and backup', () => {
  for (const args of [['--help'], ['clean', '--help'], ['fix', '--help'], ['backup', '--help']]) {
    const { status, stdout, stderr } = run(...args)
    assert.equal(status, 0, `${args.join(' ')}: ${stderr}`)
    assert.match(stdout, /CLAUDE_CONFIG_DIR, CODEX_HOME and PI_CODING_AGENT_DIR are respected for read-only inspection and credential protection/)
    assert.match(stdout, /clean, fix and backup ignore them and use the default ~\/\.claude, ~\/\.codex and ~\/\.pi\/agent folders\./)
  }
})

for (const kind of ['read-only directory', 'regular file']) {
  for (const args of [['--version'], ['--help'], ['status', '--json']]) {
    test(`${args.join(' ')} works with a ${kind} as TMPDIR`, () => {
      const home = fs.mkdtempSync(`${os.tmpdir()}/mamemop-cli-`)
      const tmp = `${home}/tmp`
      try {
        if (kind === 'regular file') fs.writeFileSync(tmp, 'untouched')
        else fs.mkdirSync(tmp, { mode: 0o555 })
        const env = { HOME: home, TMPDIR: tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
        const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { cwd: home, env, encoding: 'utf8' })
        assert.equal(status, 0, stderr)
        assert.doesNotMatch(stderr, /Error:|mamemop-cache/)
        if (args[0] === '--version') assert.equal(stdout, `${pkg.version}\n`)
        else if (args[0] === '--help') assert.match(stdout, /--version/)
        else assert.equal(JSON.parse(stdout).summary.skills, 0)
        if (kind === 'regular file') assert.equal(fs.readFileSync(tmp, 'utf8'), 'untouched')
      } finally {
        if (kind === 'read-only directory') fs.chmodSync(tmp, 0o755)
        fs.rmSync(home, { recursive: true, force: true })
      }
    })
  }
}

test('help and version leave a writable TMPDIR empty', t => {
  const tmp = fs.mkdtempSync(`${os.tmpdir()}/mamemop-cli-`)
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))
  for (const arg of ['--help', '--version']) {
    const result = spawnSync(process.execPath, [CLI, arg], { cwd: tmp, env: { HOME: tmp, TMPDIR: tmp } })
    assert.equal(result.status, 0)
    assert.deepEqual(fs.readdirSync(tmp), [])
  }
})

function askFixture(t) {
  const home = fs.mkdtempSync(`${os.tmpdir()}/mamemop-ask-`)
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const env = { HOME: home, TMPDIR: home, PATH: `${home}/bin:/usr/bin:/bin` }
  const cache = `${home}/mamemop-cache/ask.json`
  fs.mkdirSync(`${home}/.agents/skills/normal`, { recursive: true })
  fs.writeFileSync(`${home}/.agents/skills/normal/SKILL.md`, 'Normal skill.\n')
  const json = (...args) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { cwd: home, env, encoding: 'utf8' })
    assert.equal(status, 0, stderr)
    return JSON.parse(stdout)
  }
  return { home, cache, json }
}

test('skills --ask keeps only nonblank string names in the answer and cache', t => {
  const { home, cache, json } = askFixture(t)
  fs.mkdirSync(`${home}/bin`)
  fs.writeFileSync(`${home}/bin/claude`, `#!/bin/sh
echo '{"skills":[1,null,{},"","normal"]}'
`, { mode: 0o755 })
  const rows = json('skills', '--ask', '--json')
  assert.deepEqual(rows.map(row => row.name), ['normal'])
  assert.equal(rows[0].loaded['claude-code'], true)
  assert.deepEqual(JSON.parse(fs.readFileSync(cache, 'utf8'))['Claude Code'].skills, ['normal'])
})

for (const args of [['skills', '--json'], ['status', '--json'], ['json']]) {
  test(`${args.join(' ')} ignores invalid skill names in ask.json`, t => {
    const { home, cache, json } = askFixture(t)
    fs.mkdirSync(`${home}/mamemop-cache`)
    const skills = [1, null, {}, 'normal', true, ['nested'], '', '   ']
    fs.writeFileSync(cache, JSON.stringify({ 'Claude Code': { skills } }))
    const result = json(...args)
    if (args[0] === 'skills') assert.equal(result[0].loaded['claude-code'], true)
    if (args[0] === 'status') assert.equal(result.summary.skills, 1)
    if (args[0] === 'json') assert.deepEqual(result.agents.find(a => a.id === 'claude-code').skills, ['normal'])
  })
}


test('skills reports zero usage instead of NaN when no skills are installed', t => {
  const home = fs.mkdtempSync(`${os.tmpdir()}/mamemop-empty-skills-`)
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const env = { HOME: home, USERPROFILE: home, TMPDIR: home, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, 'skills', '--no-color'], { cwd: home, env, encoding: 'utf8' })
  assert.equal(status, 0, stderr)
  assert.match(stdout, /skills\s+0 total/)
  assert.match(stdout, /0%/)
  assert.doesNotMatch(stdout, /NaN/)
})
