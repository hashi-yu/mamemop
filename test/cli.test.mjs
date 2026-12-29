// The options of `mamemop` on its own, as a script gets them: run the real CLI and read what it prints.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { listBackups, planClean } from '../src/mutate.mjs'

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

for (const kind of ['unreadable', 'FIFO']) {
  test(`here and status skip ${kind} project and global instructions`, t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-instructions-'))
    t.after(() => fs.rmSync(home, { recursive: true, force: true }))
    const cwd = path.join(home, 'project')
    fs.mkdirSync(cwd)
    fs.mkdirSync(path.join(home, '.claude'))
    fs.writeFileSync(path.join(cwd, 'GEMINI.md'), 'keep me\n')
    for (const file of [path.join(cwd, 'AGENTS.md'), path.join(home, '.claude', 'CLAUDE.md')]) {
      if (kind === 'FIFO') {
        if (spawnSync('mkfifo', [file]).status !== 0) return t.skip('mkfifo unavailable')
      } else {
        fs.writeFileSync(file, 'private')
        fs.chmodSync(file, 0o000)
        if (process.getuid?.() === 0) return t.skip('root can read mode 000')
      }
    }
    const env = { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin' }
    const json = command => {
      const result = spawnSync(process.execPath, [CLI, command, '--json'], { cwd, env, encoding: 'utf8', timeout: 5000 })
      assert.ifError(result.error)
      assert.equal(result.status, 0, result.stderr)
      return JSON.parse(result.stdout)
    }
    assert.deepEqual(json('here').filter(row => row.kind === 'instruction').map(row => row.name), ['GEMINI.md'])
    assert.match(json('status').rows.find(row => row.area === 'here').detail, /^1 instructions?\b/)
  })
}

for (const [transcript, expected] of [[false, 'usage unknown'], [true, '2 unused skills']]) {
  test(`status reports ${expected} on the unused row ${transcript ? 'with' : 'without'} Claude Code transcripts`, t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-status-'))
    t.after(() => fs.rmSync(home, { recursive: true, force: true }))
    const env = { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
    for (const name of ['invoked', 'idle', 'other']) {
      fs.mkdirSync(`${home}/.agents/skills/${name}`, { recursive: true })
      fs.writeFileSync(`${home}/.agents/skills/${name}/SKILL.md`, name)
    }
    fs.mkdirSync(`${home}/.claude/projects/p`, { recursive: true })
    fs.writeFileSync(`${home}/.claude/settings.json`, '{"enabledPlugins":{"a@test":false,"b@test":false}}')
    if (transcript) fs.writeFileSync(`${home}/.claude/projects/p/session.jsonl`, '{"name":"Skill","input":{"skill":"invoked"}}\n')

    const status = (...args) => {
      const result = spawnSync(process.execPath, [CLI, 'status', ...args], { cwd: home, env, encoding: 'utf8' })
      assert.equal(result.status, 0, result.stderr)
      return result.stdout
    }
    const detail = `${expected}, 0 dead projects, 2 disabled Claude plugins`
    const row = status().split('\n').find(line => /\bunused\s+\d+/.test(line))
    assert.doesNotMatch(row, /0 unused skills/)
    assert.ok(row.includes(detail), row)
    const data = JSON.parse(status('--json'))
    assert.equal(data.rows.find(r => r.area === 'unused').detail, detail)
    assert.equal(data.summary.unusedSkills, transcript ? 2 : 0)
  })
}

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

test('skills omits the usage bar when transcripts exist but no skills are installed', t => {
  const { at, cli } = lab(t)
  const project = at('.claude/projects/demo')
  fs.mkdirSync(project, { recursive: true })
  fs.writeFileSync(path.join(project, 'session.jsonl'), '{"type":"user","message":{"role":"user","content":"Hello"}}\n')
  const { status, stdout, stderr } = cli('skills', '--no-color')
  assert.equal(status, 0, stderr)
  assert.doesNotMatch(stdout, /NaN/)
  assert.match(stdout, /^ +used +0 *$/m)
})

// ---- clean, fix and backup --restore on a disposable HOME ----
const CONFIG = 'model = "x"\n\n[projects."/no/such/one"]\ntrust_level = "trusted"\n\n[projects."/no/such/two"]\ntrust_level = "trusted"\n'
function lab(t, timeout) {
  const home = fs.realpathSync(fs.mkdtempSync(`${os.tmpdir()}/mamemop-cli-`)), at = (...p) => path.join(home, ...p), config = at('.codex/config.toml')
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  for (const dir of ['.codex', '.claude', 'tmp']) fs.mkdirSync(at(dir))
  fs.writeFileSync(config, CONFIG)
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: home, timeout, env: { HOME: home, TMPDIR: at('tmp'), PATH: '/usr/bin:/bin', NO_COLOR: '1' }, encoding: 'utf8' })
  const json = (...args) => { const r = cli(...args, '--json'); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout) }
  const read = () => fs.readFileSync(config, 'utf8'), backups = () => { try { return fs.readdirSync(at('.mamemop-backups')) } catch { return [] } }
  const tree = () => fs.readdirSync(home, { recursive: true }).filter(f => !f.startsWith('tmp')).sort().map(f => { const s = fs.lstatSync(at(f)); return `${f} ${s.mode} ${s.isFile() ? s.mtimeMs : ''} ${s.isFile() ? fs.readFileSync(at(f), 'utf8') : ''}` })
  const interrupt = id => { const f = at('.mamemop-backups', id, 'manifest.json'); fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), state: 'applying', pid: 99999999 })) }
  return { home, at, config, cli, json, read, backups, tree, interrupt }
}
const clean = ['clean', '--kind', 'dead-project', '--apply']

for (const rel of ['.codex/config.toml', '.codex/hooks.json', '.claude/settings.json']) {
  for (const mode of ['FIFO', 'unreadable']) test(`clean skips ${mode} ${rel} in dry-run and apply`, t => {
    const l = lab(t, 5000), file = l.at(rel)
    fs.unlinkSync(l.config)
    if (rel.startsWith('.codex/')) fs.writeFileSync(l.at('.codex/notify.sh'), 'echo hello')
    if (mode === 'FIFO') {
      assert.equal(spawnSync('mkfifo', [file]).status, 0)
    } else {
      const text = rel === '.codex/config.toml' ? 'notify = ["notify.sh"]\n' + CONFIG
        : rel === '.codex/hooks.json' ? '{"command":"notify.sh"}' : '{"enabledPlugins":{"example":false}}'
      fs.writeFileSync(file, text)
      fs.chmodSync(file, 0)
      try { fs.accessSync(file, fs.constants.R_OK); return t.skip('process can read mode 000') } catch {}
    }
    assert.deepEqual(l.json('clean'), [])
    assert.deepEqual(l.json('clean', '--apply').results, [])
    assert.equal(fs.lstatSync(file).isFIFO(), mode === 'FIFO')
    if (rel.startsWith('.codex/')) assert.ok(fs.existsSync(l.at('.codex/notify.sh')))
  })
}

const localSettings = path.join('.claude', 'settings.local.json')
for (const mode of ['FIFO', 'unreadable', 'directory', 'credential symlink']) {
  test(`clean preserves hooks with ${mode} settings.local.json`, t => {
    const l = lab(t, 5000), file = l.at(localSettings), script = l.at('.codex/notify.sh')
    fs.writeFileSync(script, 'echo hello')
    if (mode === 'FIFO') {
      assert.equal(spawnSync('mkfifo', [file]).status, 0)
    } else if (mode === 'unreadable') {
      fs.writeFileSync(file, '{}', { mode: 0 })
      try { fs.accessSync(file, fs.constants.R_OK); return t.skip('process can read mode 000') } catch {}
    } else if (mode === 'directory') {
      fs.mkdirSync(file)
    } else {
      const target = l.at('.codex/auth.json')
      fs.writeFileSync(target, '{}')
      fs.symlinkSync(target, file)
    }
    const args = ['clean', '--kind', 'orphan-hook']
    assert.deepEqual(l.json(...args), [])
    assert.deepEqual(l.json(...args, '--apply').results, [])
    assert.equal(fs.readFileSync(script, 'utf8'), 'echo hello')
  })
}

for (const rel of ['.codex/hooks.json', path.join('.claude', 'settings.json'), localSettings]) {
  test('clean keeps scripts but still removes dead projects with malformed ' + rel, t => {
    const l = lab(t), script = l.at('.codex/notify.sh')
    fs.writeFileSync(script, 'echo hello')
    fs.writeFileSync(l.at(rel), '{"hooks":')
    assert.deepEqual(l.json('clean').map(row => row.kind), ['dead-project', 'dead-project'])
    l.json('clean', '--apply')
    assert.ok(fs.existsSync(script))
    assert.equal(l.read(), 'model = "x"\n\n')
  })

  test('clean respects escaped hook references in ' + rel + ' and restores genuine orphans', t => {
    const l = lab(t), active = l.at('.codex/notify.sh'), orphan = l.at('.codex/old.sh')
    fs.writeFileSync(active, 'echo hello')
    fs.writeFileSync(orphan, 'echo old')
    fs.writeFileSync(l.at(rel), '{"hooks":{"Stop":[{"hooks":[{"command":"sh ~\\/.codex\\/notif\\u0079.sh"}]}]}}')
    const args = ['clean', '--kind', 'orphan-hook']
    const { rows } = planClean({ homeDir: l.home, kinds: ['orphan-hook'] })
    assert.deepEqual(rows.map(row => row.target), ['~/.codex/old.sh'])
    assert.deepEqual(l.json(...args).map(row => row.target), ['~/.codex/old.sh'])
    const { backupId } = l.json(...args, '--apply')
    assert.ok(fs.existsSync(active))
    assert.ok(!fs.existsSync(orphan))
    l.json('backup', '--restore', backupId, '--apply')
    assert.equal(fs.readFileSync(orphan, 'utf8'), 'echo old')
  })
}

test('clean respects escaped hook references in config.toml and restores genuine orphans', t => {
  const l = lab(t), orphan = l.at('.codex/old.sh')
  const active = ['notify.sh', 'second.sh', 'third.sh'].map(name => l.at('.codex', name))
  for (const script of active) fs.writeFileSync(script, 'echo hello')
  fs.writeFileSync(orphan, 'echo old')
  // \u and \x escapes, and a name split by a multiline line-ending backslash:
  // none of the three names appears as plain text in the file.
  fs.writeFileSync(l.config, [
    'notify = ["sh", "~/.codex/notif\\u0079.sh", "~/.codex/secon\\x64.sh", """sh ~/.codex/thi\\',
    '  rd.sh"""]',
    '',
  ].join('\n'))
  const args = ['clean', '--kind', 'orphan-hook']
  const { rows } = planClean({ homeDir: l.home, kinds: ['orphan-hook'] })
  assert.deepEqual(rows.map(row => row.target), ['~/.codex/old.sh'])
  assert.deepEqual(l.json(...args).map(row => row.target), ['~/.codex/old.sh'])
  const { backupId } = l.json(...args, '--apply')
  for (const script of active) assert.ok(fs.existsSync(script), script)
  assert.ok(!fs.existsSync(orphan))
  l.json('backup', '--restore', backupId, '--apply')
  assert.equal(fs.readFileSync(orphan, 'utf8'), 'echo old')
})

test('clean keeps every hook script when config.toml is malformed', t => {
  const l = lab(t), script = l.at('.codex/notify.sh'), orphan = l.at('.codex/old.sh')
  fs.writeFileSync(script, 'echo hello')
  fs.writeFileSync(orphan, 'echo old')
  // The reference is escaped and the file does not parse: nothing may be
  // classified as an orphan, not even the genuinely unreferenced script.
  fs.writeFileSync(l.config, 'notify = ["sh", "~/.codex/notif\\u0079.sh"\n[broken\n')
  const args = ['clean', '--kind', 'orphan-hook']
  assert.deepEqual(planClean({ homeDir: l.home, kinds: ['orphan-hook'] }).rows, [])
  assert.deepEqual(l.json(...args), [])
  assert.deepEqual(l.json(...args, '--apply').results, [])
  assert.equal(fs.readFileSync(script, 'utf8'), 'echo hello')
  assert.equal(fs.readFileSync(orphan, 'utf8'), 'echo old')
})

test('backup --restore undoes the change and keeps what was edited since; the preview writes nothing, and the used backup goes', t => {
  const l = lab(t), { backupId: id } = l.json(...clean)
  assert.equal(l.read(), 'model = "x"\n\n')
  fs.appendFileSync(l.config, '# my later edit\n')
  const before = l.tree(), preview = l.json('backup', '--restore', id)
  assert.deepEqual([preview.applied, preview.rows.map(r => r.state), l.tree()], [false, ['spot'], before])
  assert.match(l.cli('backup', '--restore', id).stdout, /only the changed place; later edits stay/)
  const done = l.json('backup', '--restore', id, '--apply')
  assert.deepEqual([done.applied, done.discarded, l.backups()], [true, true, []])
  for (const part of ['# my later edit', '[projects."/no/such/one"]', '[projects."/no/such/two"]']) assert.ok(l.read().includes(part), part)
  const again = l.cli('backup', '--restore', id, '--apply')
  assert.equal(again.status, 1); assert.match(again.stderr, /backup not found/)
})

test('backup --restore gives back every byte when nobody touched the file', t => {
  const l = lab(t), { backupId: id } = l.json(...clean), text = l.cli('backup', '--restore', id, '--apply')
  assert.equal(text.status, 0, text.stderr); assert.match(text.stdout, /the change is undone/)
  assert.deepEqual([l.read(), l.backups()], [CONFIG, []])
})

test('backup --restore that is not possible changes nothing, says why and where the backup is', t => {
  const l = lab(t), { backupId: id } = l.json(...clean)
  fs.appendFileSync(l.config, '[projects."/no/such/one"]\ntrust_level = "untrusted"\n')
  const before = l.tree(), preview = l.cli('backup', '--restore', id), apply = l.cli('backup', '--restore', id, '--apply')
  assert.match(preview.stdout, /NOT POSSIBLE/); assert.doesNotMatch(preview.stdout, /to execute/)
  assert.deepEqual([apply.status, apply.stdout, l.tree()], [1, '', before])
  assert.match(apply.stderr, /nothing was changed: .*was edited after this change, in the same place\. The backup is kept in ~\/\.mamemop-backups\//)
})

test('backup listings use directory metadata for malformed manifest fields', t => {
  const l = lab(t)
  for (const [id, createdAt, label] of [['c1', 1700000000, { a: 1 }], ['c2', {}, 42]]) {
    const dir = l.at('.mamemop-backups', id)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ kind: 'rollback', createdAt, label, items: [] }))
  }
  const backups = listBackups({ homeDir: l.home })
  assert.equal(backups.length, 2)
  for (const row of backups) {
    assert.equal(row.createdAt, fs.statSync(row.path).mtime.toISOString())
    assert.equal(row.label, row.id)
  }
  const { status, stdout, stderr } = l.cli('backup')
  assert.equal(status, 0, stderr)
  assert.doesNotMatch(stdout + stderr, /TypeError|\[object Object\]/)
  assert.deepEqual(l.json('backup').backups, backups)
})

test('a backup of the first format is still read: back when untouched, refused after an edit', t => {
  const l = lab(t), dir = l.at('.mamemop-backups/2020-old'), sha = text => crypto.createHash('sha1').update(text).digest('hex'), after = 'model = "x"\n'
  const make = () => {
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true }); fs.writeFileSync(path.join(dir, 'data/file-0'), CONFIG); fs.writeFileSync(l.config, after)
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ version: 1, id: '2020-old', kind: 'rollback', createdAt: '2020-01-01T00:00:00.000Z', items: [{ path: l.config, kind: 'file', mode: 0o644, backup: 'data/file-0', after: `file:644:${sha(after)}` }] }))
  }
  fs.chmodSync(l.config, 0o644)
  make(); assert.equal(l.json('backup', '--restore', '2020-old', '--apply').applied, true); assert.equal(l.read(), CONFIG)
  make(); fs.appendFileSync(l.config, '# mine\n')
  const r = l.cli('backup', '--restore', '2020-old', '--apply')
  assert.equal(r.status, 1); assert.match(r.stderr, /was edited after this change/); assert.equal(l.read(), after + '# mine\n')
})

test('an interrupted change: commands that read only mention it and never write, and the next --apply puts it back first', t => {
  const l = lab(t), { backupId: id } = l.json(...clean)
  l.interrupt(id)
  const before = l.tree()
  for (const args of [['status'], ['json'], ['clean'], ['fix'], ['backup'], ['backup', '--restore', id]]) {
    const r = l.cli(...args)
    assert.match(r.stderr, /1 earlier change was interrupted halfway/, args.join(' ')); assert.deepEqual(l.tree(), before, args.join(' '))
  }
  const r = l.cli(...clean, '--json')
  assert.match(r.stderr, /was interrupted, so it was put back as it was before/)
  const next = JSON.parse(r.stdout)
  assert.deepEqual([next.counts.applied > 0, l.backups()], [true, [next.backupId]]) // seen again, because it was back, and then made
  l.interrupt(next.backupId)
  assert.equal(l.cli('backup', '--restore', next.backupId, '--apply').status, 0)
  assert.deepEqual([l.read(), l.backups()], [CONFIG, []])
})

// ---- disabled plugins: files on disk, or only a line in settings.json ----
const ON_DISK = n => `▲ ${n} disabled plugin${n === 1 ? '' : 's'} still on disk`
const SETTINGS_ONLY = n => `· ${n} disabled plugin${n === 1 ? '' : 's'} only listed in settings, no files on disk → mamemop clean --kind disabled-plugin`
for (const [name, settingsOnly, onDisk] of [
  ['settings-only', ['ghost@m', 'gone@m'], []],
  ['installed on disk', [], ['real@m']],
  ['mixed', ['ghost@m', 'gone@m'], ['real@m']],
]) {
  test(`disabled plugins, ${name}: plugins, status and unused agree on what is on disk`, t => {
    const l = lab(t), names = [...settingsOnly, ...onDisk]
    fs.writeFileSync(l.at('.claude/settings.json'), JSON.stringify({ enabledPlugins: { ...Object.fromEntries(names.map(n => [n, false])), 'on@m': true } }))
    fs.mkdirSync(l.at('.claude/plugins/cache/real'), { recursive: true })
    // gone@m was installed once, but its folder is no longer there.
    const installed = Object.fromEntries(names.filter(n => n !== 'ghost@m').map(n => [n, [{ scope: 'user', installPath: l.at('.claude/plugins/cache', n.split('@')[0]) }]]))
    fs.writeFileSync(l.at('.claude/plugins/installed_plugins.json'), JSON.stringify({ plugins: installed }))
    const before = l.tree()

    for (const command of ['plugins', 'status', 'unused']) {
      const { status, stdout, stderr } = l.cli(command)
      assert.equal(status, 0, stderr)
      const said = stdout.split('\n').map(line => line.trim()).filter(line => /^[▲·] \d+ disabled plugin/.test(line))
      assert.equal(said.length, (onDisk.length ? 1 : 0) + (settingsOnly.length ? 1 : 0), `${command}: ${stdout}`)
      if (onDisk.length) assert.ok(said[0].startsWith(ON_DISK(onDisk.length)), `${command}: ${said[0]}`)
      if (settingsOnly.length) assert.equal(said.at(-1), SETTINGS_ONLY(settingsOnly.length), command)
    }

    const lines = l.cli('unused', '--kind', 'plugin').stdout.split('\n')
    const line = n => lines.find(text => text.includes(n)) ?? ''
    for (const n of settingsOnly) assert.match(line(n), /disabled in claude-code, only listed in settings, no files on disk/)
    for (const n of onDisk) assert.match(line(n), /disabled in claude-code, still on disk/)
    assert.deepEqual(Object.fromEntries(l.json('unused', '--kind', 'plugin').map(r => [r.name, r.onDisk])), Object.fromEntries(names.map(n => [n, onDisk.includes(n)])))
    assert.equal(l.json('status').summary.disabledPlugins, names.length)
    assert.deepEqual(l.json('clean', '--kind', 'disabled-plugin').map(r => r.target).sort(), [...names].sort())
    assert.deepEqual(l.tree(), before)
  })
}

const CODEX_OFF = '[plugins."codex@m"]\nenabled = false\n'
for (const [name, { settings, custom, codex, env = {} }, hints, cleaned] of [
  ['the default settings.json', { settings: 'default@m' }, { clean: 1 }, ['default@m']],
  ['Codex only', { codex: true }, { plugins: 1 }, []],
  ['Codex and the default settings.json', { settings: 'default@m', codex: true }, { clean: 1, plugins: 1 }, ['default@m']],
  ['another CLAUDE_CONFIG_DIR', { settings: 'default@m', custom: 'custom@m', env: { CLAUDE_CONFIG_DIR: '~/custom' } }, { plugins: 1 }, ['default@m']],
  ['CLAUDE_CONFIG_DIR set to the default folder', { settings: 'default@m', env: { CLAUDE_CONFIG_DIR: '~/.claude' } }, { clean: 1 }, ['default@m']],
]) {
  test(`disabled plugins without files, ${name}: clean is suggested only for what it can remove`, t => {
    const l = lab(t), put = (dir, plugin) => { fs.mkdirSync(l.at(dir), { recursive: true }); fs.writeFileSync(l.at(dir, 'settings.json'), JSON.stringify({ enabledPlugins: { [plugin]: false } })) }
    fs.writeFileSync(l.config, codex ? CODEX_OFF : '')
    if (settings) put('.claude', settings)
    if (custom) put('custom', custom)
    const cli = (...args) => {
      const r = spawnSync(process.execPath, [CLI, ...args], { cwd: l.home, env: { HOME: l.home, TMPDIR: l.at('tmp'), PATH: '/usr/bin:/bin', NO_COLOR: '1', ...env }, encoding: 'utf8' })
      assert.equal(r.status, 0, r.stderr)
      return r.stdout
    }
    const line = (n, hint) => `· ${n} disabled plugin only listed in settings, no files on disk → mamemop ${hint}`
    const all = [...(hints.clean ? [line(hints.clean, 'clean --kind disabled-plugin')] : []), ...(hints.plugins ? [line(hints.plugins, 'plugins --disabled')] : [])]
    for (const command of ['plugins', 'status', 'unused']) {
      // unused lists Claude Code plugins only.
      const expected = command === 'unused' && codex ? all.filter(text => text.includes('clean')) : all
      assert.deepEqual(cli(command).split('\n').map(text => text.trim()).filter(text => /^[▲·] \d+ disabled plugin/.test(text)), expected, command)
    }
    assert.deepEqual(JSON.parse(cli('clean', '--kind', 'disabled-plugin', '--json')).map(r => r.target), cleaned)
  })
}

// ---- lazy TUI loading and async main ----
const TUI_URL = new URL('../src/tui.mjs', import.meta.url).href
function lazyTuiFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-lazy-tui-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  const loader = path.join(root, 'block-tui.mjs')
  fs.writeFileSync(loader, `const TUI_URL = ${JSON.stringify(TUI_URL)}
export async function resolve(specifier, context, nextResolve) {
  const result = await nextResolve(specifier, context)
  if (result.url === TUI_URL) throw new Error('src/tui.mjs was loaded')
  return result
}
`)
  let n = 0
  const env = () => {
    const tmp = path.join(root, `tmp-${n++}`)
    fs.mkdirSync(tmp)
    return { HOME: home, TMPDIR: tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
  }
  const spawn = (nodeArgs, args) => spawnSync(process.execPath, [...nodeArgs, CLI, ...args], { cwd: home, env: env(), encoding: 'utf8' })
  return {
    loader, home, root,
    plain: (...args) => spawn([], args),
    blocked: (...args) => spawn(['--no-warnings', '--experimental-loader', loader], args),
    node: (nodeArgs, code) => spawnSync(process.execPath, [...nodeArgs, code], { cwd: home, env: env(), encoding: 'utf8' }),
  }
}

test('non-TUI commands are identical and never load src/tui.mjs at startup', t => {
  const f = lazyTuiFixture(t)
  const control = f.node(['--no-warnings', '--experimental-loader', f.loader, '--input-type=module', '-e', `import(${JSON.stringify(TUI_URL)})`])
  assert.notEqual(control.status, 0)
  assert.match(control.stderr, /src\/tui\.mjs was loaded/)
  for (const args of [
    ['--version'], ['--help'], ['status', '--json'], ['bloat', '--json'], ['skills', '--json'], ['json'],
    ['tui', '--help'], ['tui', '--json'], ['tui'],
  ]) {
    const blocked = f.blocked(...args), plain = f.plain(...args)
    assert.deepEqual([blocked.status, blocked.stdout, blocked.stderr], [plain.status, plain.stdout, plain.stderr], args.join(' '))
  }
  for (const args of [['status', '--json'], ['bloat', '--json'], ['tui', '--help']]) {
    const result = f.blocked(...args)
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`)
    assert.equal(result.stderr, '', args.join(' '))
  }
})

test('async main keeps exit codes and error formatting for bad input and runtime errors', t => {
  const f = lazyTuiFixture(t)
  for (const [args, message] of [
    [['nope'], /^mamemop: unknown command "nope" \(see mamemop --help\)\n$/],
    [['status', '--bogus'], /^mamemop: unknown option --bogus for "status" \(see mamemop status --help\)\n$/],
    [['skill'], /^mamemop: "skill" needs <name> \(see mamemop skill --help\)\n$/],
    [['skill', 'no-such-skill'], /^mamemop: no skill named "no-such-skill"\n$/],
    [['tui', '--json'], /^mamemop: tui has no JSON output \(use mamemop json\)\n$/],
    [['tui', '--theme', 'nope'], /^mamemop: unknown theme "nope"/],
    [['tui'], /^mamemop: tui needs an interactive terminal \(TTY\)\n$/],
  ]) {
    const { status, stdout, stderr } = f.plain(...args)
    assert.equal(status, 1, args.join(' '))
    assert.equal(stdout, '', args.join(' '))
    assert.match(stderr, message, args.join(' '))
  }
  const ok = f.plain('--help')
  assert.deepEqual([ok.status, ok.stderr], [0, ''])
  assert.match(ok.stdout, /^mamemop/)
})
