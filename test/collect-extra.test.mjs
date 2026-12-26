// projectRoot() memoization: repeated lookups reuse one git rev-parse spawn. Run: npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { claudeConfigDir, codexHome, piAgentDir } from '../src/config-roots.mjs'

const MODULE = new URL('../src/collect-extra.mjs', import.meta.url).href
const COLLECT = new URL('../src/collect.mjs', import.meta.url).href
const LOADER = new URL('../src/tui-loader.mjs', import.meta.url).href
const CONFIG_ENV = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR']
const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()

function probeDir(t, name) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mamemop-rootcache-${name}-`)))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bin = path.join(root, 'bin')
  const log = path.join(root, 'git.log')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$GIT_LOG"\nexec "$REAL_GIT" "$@"\n`)
  fs.chmodSync(path.join(bin, 'git'), 0o755)
  const env = {
    ...process.env,
    HOME: root,
    GIT_LOG: log,
    REAL_GIT: realGit,
    GIT_CEILING_DIRECTORIES: root,
    PATH: bin + ':' + process.env.PATH,
  }
  for (const k of CONFIG_ENV) delete env[k]
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
  const run = (body, cwd = root) => {
    const script = `const path = await import('node:path'); const { projectRoot, clearProjectRootCache } = await import(${JSON.stringify(MODULE)}); ${body}`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd, env, encoding: 'utf8', timeout: 15000 })
    assert.equal(r.error, undefined, String(r.error))
    assert.equal(r.status, 0, r.stderr)
    return r.stdout
  }
  return { root, run, calls }
}

test('projectRoot memoizes the git toplevel for repeated calls inside a repo', t => {
  const h = probeDir(t, 'repo')
  const repo = path.join(h.root, 'repo')
  const sub = path.join(repo, 'sub', 'dir')
  fs.mkdirSync(sub, { recursive: true })
  execFileSync(realGit, ['init', '-q', repo])
  const out = JSON.parse(h.run(`
    const sub = ${JSON.stringify(sub)};
    const results = [projectRoot(sub), projectRoot(sub + '/'), projectRoot(path.join(sub, '.')), projectRoot()];
    clearProjectRootCache();
    const afterClear = projectRoot(sub);
    console.log(JSON.stringify({ results, afterClear }));
  `, sub))
  assert.deepEqual(out.results, Array(4).fill({ abs: sub, repoRoot: repo }))
  assert.deepEqual(out.afterClear, { abs: sub, repoRoot: repo })
  assert.equal(h.calls().length, 2, 'one git spawn before clearProjectRootCache() and one after')
})

test('projectRoot memoizes non-git directories as null without spawning again', t => {
  const h = probeDir(t, 'plain')
  const plain = path.join(h.root, 'plain', 'dir')
  fs.mkdirSync(plain, { recursive: true })
  const out = JSON.parse(h.run(`
    const plain = ${JSON.stringify(plain)};
    const results = [projectRoot(plain), projectRoot(plain + '/'), projectRoot(path.join(plain, '.'))];
    console.log(JSON.stringify(results));
  `))
  assert.deepEqual(out, Array(3).fill({ abs: plain, repoRoot: null }))
  assert.equal(h.calls().length, 1, 'a cached non-git result must not spawn git again')
})

test('config root helpers read env at call time, trim, expand ~ and fall back on blanks', () => {
  const saved = Object.fromEntries(CONFIG_ENV.map(k => [k, process.env[k]]))
  try {
    for (const k of CONFIG_ENV) delete process.env[k]
    const home = os.homedir()
    assert.equal(claudeConfigDir(), path.resolve(home, '.claude'))
    assert.equal(codexHome(), path.resolve(home, '.codex'))
    assert.equal(piAgentDir(), path.resolve(home, '.pi/agent'))
    process.env.CLAUDE_CONFIG_DIR = '  ~/alt-claude  '
    process.env.CODEX_HOME = '~/alt-codex/../codex-root'
    process.env.PI_CODING_AGENT_DIR = '  /tmp/../custom-pi-root  '
    assert.equal(claudeConfigDir(), path.join(home, 'alt-claude'))
    assert.equal(codexHome(), path.resolve(home, 'codex-root'))
    assert.equal(piAgentDir(), '/custom-pi-root')
    for (const k of CONFIG_ENV) process.env[k] = '   '
    assert.equal(claudeConfigDir(), path.resolve(home, '.claude'))
    assert.equal(codexHome(), path.resolve(home, '.codex'))
    assert.equal(piAgentDir(), path.resolve(home, '.pi/agent'))
    assert.equal(claudeConfigDir('/home/other'), '/home/other/.claude')
  } finally {
    for (const k of CONFIG_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  }
})

function configFixture(t, name) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mamemop-roots-${name}-`)))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const home = path.join(base, 'home'), tmp = path.join(base, 'tmp'), repo = path.join(home, 'projects/app')
  fs.mkdirSync(repo, { recursive: true })
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
  fs.mkdirSync(tmp, { recursive: true })
  const write = (rel, body, mode = 0o644) => {
    const file = path.isAbsolute(rel) ? rel : path.join(home, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body))
    fs.chmodSync(file, mode)
    return file
  }
  const script = `
    const { collectSkills, collectHooks, collectUnused } = await import(${JSON.stringify(COLLECT)})
    const { collectHere, collectPlugins, collectMcp, collectBloat, collectAudit } = await import(${JSON.stringify(MODULE)})
    const { loadPhase1 } = await import(${JSON.stringify(LOADER)})
    const cwd = process.cwd()
    const skills = collectSkills(), hooks = collectHooks(), unused = collectUnused()
    const here = collectHere({ cwd }), plugins = collectPlugins(), mcp = collectMcp({ cwd })
    const bloat = collectBloat({ cwd, skills, mcp })
    const audit = collectAudit({ cwd, skills, hooks })
    const phase1 = loadPhase1({ cwd })
    console.log(JSON.stringify({ skills, hooks, unused, here, plugins, mcp, bloat, audit, phase1 }))
  `
  const run = (env, cwd = repo) => {
    const baseEnv = { HOME: home, TMPDIR: tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1', ...env }
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd, env: baseEnv, encoding: 'utf8', timeout: 20000 })
    assert.equal(r.error, undefined, String(r.error))
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }
  return { base, home, tmp, repo, write, run }
}

const skillFile = name => `---\nname: ${name}\ndescription: Skill ${name}.\n---\n# ${name}\n`

test('CLAUDE_CONFIG_DIR, CODEX_HOME and PI_CODING_AGENT_DIR redirect collectors and the TUI loader', t => {
  const fx = configFixture(t, 'custom')
  fx.write('alt-claude/settings.json', {
    model: 'opus-alt', permissions: { defaultMode: 'plan' },
    env: { MY_API_KEY: 'placeholder-value-for-audit' },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo claude-alt' }] }] },
    enabledPlugins: { 'alt-off@m': false, 'alt-on@m': true },
    mcpServers: { 'claude-alt-server': { command: 'npx' } },
  })
  fx.write('alt-claude/settings.local.json', { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo claude-local' }] }] } })
  fx.write('alt-claude/CLAUDE.md', '# custom claude\n')
  fx.write('alt-claude/skills/alt-cc/SKILL.md', skillFile('alt-cc'))
  fx.write('alt-claude/plugins/installed_plugins.json', { plugins: { 'alt-on@m': [{ version: '1.0.0' }] } })
  fx.write('alt-codex/config.toml', 'model = "gpt-alt"\n[projects."/no/such/alt-project"]\ntrust_level = "trusted"\n[mcp_servers.cx-alt-server]\ncommand = "npx"\n[plugins."cx-alt@m"]\nenabled = true\n')
  fx.write('alt-codex/hooks.json', { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo codex-alt' }] }] } })
  fx.write('alt-codex/AGENTS.md', '# custom codex\n')
  fx.write('alt-codex/skills/alt-cx/SKILL.md', skillFile('alt-cx'))
  fx.write('alt-codex/helper.sh', '#!/bin/sh\necho alt helper\n', 0o755)
  fx.write('alt-pi/settings.json', { defaultProvider: 'alt', defaultModel: 'alt-model', defaultThinkingLevel: 'high' })
  fx.write('alt-pi/AGENTS.md', '# custom pi\n')
  fx.write('alt-pi/mcp.json', { mcpServers: { 'pi-alt-server': { command: 'npx' } } })
  fx.write('alt-pi/extensions/alt-ext.ts', 'export default function alt() {}\n')
  fx.write('alt-pi/skills/alt-pi-skill/SKILL.md', skillFile('alt-pi-skill'))
  // Default home files must not be read while the overrides are set.
  fx.write('.claude/settings.json', { model: 'old-claude', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo old-claude' }] }] }, enabledPlugins: { 'old-off@m': false } })
  fx.write('.claude/CLAUDE.md', '# old claude\n')
  fx.write('.claude/skills/old-cc/SKILL.md', skillFile('old-cc'))
  fx.write('.codex/config.toml', '[mcp_servers.cx-old-server]\ncommand = "npx"\n')
  fx.write('.codex/hooks.json', { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo old-codex' }] }] } })
  fx.write('.codex/AGENTS.md', '# old codex\n')
  fx.write('.codex/skills/old-cx/SKILL.md', skillFile('old-cx'))
  fx.write('.pi/agent/settings.json', { defaultProvider: 'old', defaultModel: 'old-model' })
  fx.write('.pi/agent/AGENTS.md', '# old pi\n')
  fx.write('.pi/agent/mcp.json', { mcpServers: { 'pi-old-server': { command: 'npx' } } })
  fx.write('.pi/agent/extensions/old-ext.ts', 'export default function old() {}\n')
  fx.write('.pi/agent/skills/old-pi/SKILL.md', skillFile('old-pi'))

  const out = fx.run({ CLAUDE_CONFIG_DIR: '~/alt-claude', CODEX_HOME: '  ~/alt-codex  ', PI_CODING_AGENT_DIR: '~/alt-pi' })
  const hookFiles = out.hooks.rows.map(h => h.file)
  for (const file of ['~/alt-claude/settings.json', '~/alt-claude/settings.local.json', '~/alt-codex/hooks.json', '~/alt-codex/helper.sh', '~/alt-pi/extensions/alt-ext.ts']) {
    assert.ok(hookFiles.includes(file), file)
  }
  assert.ok(out.hooks.rows.some(h => h.what.includes('claude-alt')) && out.hooks.rows.some(h => h.what.includes('codex-alt')))
  assert.ok(!hookFiles.some(f => f.startsWith('~/.claude/') || f.startsWith('~/.codex/') || f.startsWith('~/.pi/agent/')))

  assert.deepEqual(out.skills.rows.map(r => [r.name, r.path]).sort(), [
    ['alt-cc', '~/alt-claude/skills/alt-cc'],
    ['alt-cx', '~/alt-codex/skills/alt-cx'],
    ['alt-pi-skill', '~/alt-pi/skills/alt-pi-skill'],
  ])
  assert.ok(out.unused.rows.some(r => r.kind === 'secret' && r.name === 'MY_API_KEY' && r.file === '~/alt-claude/settings.json'))
  assert.ok(out.unused.rows.some(r => r.kind === 'plugin' && r.name === 'alt-off@m'))
  assert.ok(out.unused.rows.some(r => r.kind === 'project' && r.name === '/no/such/alt-project'))

  for (const file of ['~/alt-claude/CLAUDE.md', '~/alt-codex/AGENTS.md', '~/alt-pi/AGENTS.md']) {
    assert.ok(out.here.instructions.some(i => i.scope === 'global' && i.path === file), file)
  }
  assert.ok(!out.here.instructions.some(i => ['~/.claude/CLAUDE.md', '~/.codex/AGENTS.md', '~/.pi/agent/AGENTS.md'].includes(i.path)))

  const pluginNames = out.plugins.rows.map(p => `${p.agent}:${p.name}`)
  for (const name of ['claude-code:alt-on', 'claude-code:alt-off', 'codex:cx-alt', 'pi:alt-ext.ts']) assert.ok(pluginNames.includes(name), name)
  assert.ok(!pluginNames.some(n => n.includes('old')))
  assert.ok(out.plugins.rows.find(p => p.agent === 'pi' && p.name === 'alt-ext.ts').path === '~/alt-pi/extensions/alt-ext.ts')

  assert.deepEqual(out.mcp.rows.map(r => [r.agent, r.name, r.file]).sort(), [
    ['claude-code', 'claude-alt-server', '~/alt-claude/settings.json'],
    ['codex', 'cx-alt-server', '~/alt-codex/config.toml'],
    ['pi', 'pi-alt-server', '~/alt-pi/mcp.json'],
  ].sort())

  const bloatPaths = out.bloat.rows.map(r => r.path)
  for (const file of ['~/alt-claude/CLAUDE.md', '~/alt-codex/AGENTS.md', '~/alt-pi/AGENTS.md']) assert.ok(bloatPaths.includes(file), file)
  assert.ok(!bloatPaths.includes('~/.claude/CLAUDE.md') && !bloatPaths.includes('~/.codex/AGENTS.md'))
  assert.ok(out.audit.rows.some(r => r.category === 'secret' && r.target === '~/alt-claude/settings.json' && r.summary.includes('MY_API_KEY')))

  const p1 = out.phase1
  assert.ok(p1.hooks.some(h => h.agent === 'claude-code' && h.file === '~/alt-claude/settings.json'))
  assert.ok(p1.hooks.some(h => h.agent === 'codex' && h.file === '~/alt-codex/hooks.json'))
  assert.ok(p1.hooks.some(h => h.agent === 'codex' && h.file === '~/alt-codex/helper.sh'))
  assert.ok(p1.plugins.some(p => p.agent === 'claude-code' && p.name === 'alt-on' && p.configFile === '~/alt-claude/settings.json'))
  assert.ok(p1.plugins.some(p => p.agent === 'codex' && p.name === 'cx-alt' && p.configFile === '~/alt-codex/config.toml'))
  assert.ok(p1.plugins.some(p => p.agent === 'pi' && p.name === 'alt-ext.ts' && p.configFile === '~/alt-pi/extensions/alt-ext.ts'))
  for (const file of ['~/alt-claude/settings.json', '~/alt-claude/settings.local.json', '~/alt-codex/config.toml', '~/alt-codex/hooks.json', '~/alt-claude/CLAUDE.md', '~/alt-codex/AGENTS.md', '~/alt-pi/AGENTS.md']) {
    assert.ok(p1.configFiles.some(f => f.scope === 'global' && f.path === file), file)
  }
  assert.ok(!p1.configFiles.some(f => ['~/.claude/settings.json', '~/.codex/config.toml', '~/.pi/agent/AGENTS.md'].includes(f.path)))
  assert.deepEqual(p1.secretKeys.map(k => [k.key, k.file, k.agent, k.scope]), [['MY_API_KEY', '~/alt-claude/settings.json', 'claude-code', 'global']])
  assert.ok(p1.skills.some(s => s.name === 'alt-cc' && s.linked['claude-code'] === true))
  assert.ok(p1.skills.some(s => s.name === 'alt-cx' && s.linked.codex === true))
  assert.ok(p1.skills.some(s => s.name === 'alt-pi-skill' && s.linked.pi === true))
  assert.ok(!p1.skills.some(s => s.name.startsWith('old-')))
  assert.equal(p1.codexConfigFile, '~/alt-codex/config.toml')
  assert.deepEqual(p1.deadProjects, ['/no/such/alt-project'])
  const setting = (tool, id) => p1.overview[tool].settings.global.rows.find(r => r.id === id)
  assert.equal(setting('claude-code', 'model').value, 'opus-alt')
  assert.equal(setting('codex', 'model').value, 'gpt-alt')
  assert.equal(setting('pi', 'provider').value, 'alt')
  assert.ok(p1.overview['claude-code'].caps.instructions.items.some(i => i.path === '~/alt-claude/CLAUDE.md'))
})

test('blank config root overrides fall back to home paths across collectors and the TUI loader', t => {
  const fx = configFixture(t, 'blank')
  fx.write('.claude/settings.json', {
    model: 'home-claude', env: { HOME_API_KEY: 'placeholder-value' },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo home-claude' }] }] },
    enabledPlugins: { 'home-on@m': true }, mcpServers: { 'cc-home-server': { command: 'npx' } },
  })
  fx.write('.claude/CLAUDE.md', '# home claude\n')
  fx.write('.claude/skills/home-cc/SKILL.md', skillFile('home-cc'))
  fx.write('.codex/config.toml', 'model = "home-codex"\n[mcp_servers.cx-home-server]\ncommand = "npx"\n')
  fx.write('.codex/hooks.json', { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo home-codex' }] }] } })
  fx.write('.codex/AGENTS.md', '# home codex\n')
  fx.write('.codex/skills/home-cx/SKILL.md', skillFile('home-cx'))
  fx.write('.pi/agent/settings.json', { defaultProvider: 'home', defaultModel: 'home-pi' })
  fx.write('.pi/agent/AGENTS.md', '# home pi\n')
  fx.write('.pi/agent/mcp.json', { mcpServers: { 'pi-home-server': { command: 'npx' } } })
  fx.write('.pi/agent/extensions/home-ext.ts', 'export default function home() {}\n')
  fx.write('.pi/agent/skills/home-pi/SKILL.md', skillFile('home-pi'))

  const out = fx.run({ CLAUDE_CONFIG_DIR: '   ', CODEX_HOME: '\t', PI_CODING_AGENT_DIR: '' })
  const hookFiles = out.hooks.rows.map(h => h.file)
  for (const file of ['~/.claude/settings.json', '~/.codex/hooks.json', '~/.pi/agent/extensions/home-ext.ts']) assert.ok(hookFiles.includes(file), file)
  assert.deepEqual(out.skills.rows.map(r => r.name).sort(), ['home-cc', 'home-cx', 'home-pi'])
  for (const file of ['~/.claude/CLAUDE.md', '~/.codex/AGENTS.md', '~/.pi/agent/AGENTS.md']) {
    assert.ok(out.here.instructions.some(i => i.scope === 'global' && i.path === file), file)
  }
  assert.deepEqual(out.mcp.rows.map(r => [r.agent, r.name, r.file]).sort(), [
    ['claude-code', 'cc-home-server', '~/.claude/settings.json'],
    ['codex', 'cx-home-server', '~/.codex/config.toml'],
    ['pi', 'pi-home-server', '~/.pi/agent/mcp.json'],
  ].sort())
  assert.ok(out.plugins.rows.some(p => p.agent === 'pi' && p.name === 'home-ext.ts' && p.path === '~/.pi/agent/extensions/home-ext.ts'))
  assert.ok(out.audit.rows.some(r => r.category === 'secret' && r.target === '~/.claude/settings.json'))
  const p1 = out.phase1
  for (const file of ['~/.claude/settings.json', '~/.codex/config.toml', '~/.pi/agent/AGENTS.md', '~/.claude/CLAUDE.md', '~/.codex/AGENTS.md']) {
    assert.ok(p1.configFiles.some(f => f.scope === 'global' && f.path === file), file)
  }
  assert.deepEqual(p1.secretKeys.map(k => [k.key, k.file, k.agent, k.scope]), [['HOME_API_KEY', '~/.claude/settings.json', 'claude-code', 'global']])
  assert.ok(p1.skills.some(s => s.name === 'home-cc' && s.linked['claude-code'] === true))
  assert.ok(p1.skills.some(s => s.name === 'home-cx' && s.linked.codex === true))
  assert.ok(p1.skills.some(s => s.name === 'home-pi' && s.linked.pi === true))
  assert.equal(p1.overview['claude-code'].settings.global.rows.find(r => r.id === 'model').value, 'home-claude')
  assert.equal(p1.overview.codex.settings.global.rows.find(r => r.id === 'model').value, 'home-codex')
  assert.equal(p1.overview.pi.settings.global.rows.find(r => r.id === 'provider').value, 'home')
})

test('usage cache is keyed by resolved CLAUDE_CONFIG_DIR', t => {
  const fx = configFixture(t, 'usage-cache')
  const writeTranscript = (dir, skill) => {
    const line = JSON.stringify({ name: 'Skill', input: { skill } })
    fx.write(`${dir}/projects/session.jsonl`, `${line}\n${line}\n${skill === 'beta' ? line + '\n' : ''}`)
  }
  writeTranscript('profiles/a', 'alpha')
  writeTranscript('profiles/b', 'beta')
  const use = dir => {
    const script = `const { collectAll } = await import(${JSON.stringify(COLLECT)}); console.log(JSON.stringify(collectAll().usage))`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: fx.repo, env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1', CLAUDE_CONFIG_DIR: dir }, encoding: 'utf8', timeout: 20000,
    })
    assert.equal(r.error, undefined, String(r.error))
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }
  assert.deepEqual(use('~/profiles/a'), { alpha: 2 })
  assert.deepEqual(use('~/profiles/b'), { beta: 3 })
  assert.deepEqual(use('~/profiles/a'), { alpha: 2 })
  assert.deepEqual(use('~/profiles/b'), { beta: 3 })
})

test('collectHere skips blocked credential files without reading them', t => {
  const fx = configFixture(t, 'blocked-here')
  const sentinel = 'COLLECTHERE_BLOCKED_SENTINEL'
  fx.write('alt-claude/.credentials.json', JSON.stringify({ apiKey: sentinel }), 0o000)
  fs.mkdirSync(path.join(fx.home, 'alt-claude'), { recursive: true })
  fs.symlinkSync('.credentials.json', path.join(fx.home, 'alt-claude/CLAUDE.md'))
  fx.write('store.json', JSON.stringify({ apiKey: sentinel }))
  fx.write('alt-pi/placeholder', '')
  fs.symlinkSync('../store.json', path.join(fx.home, 'alt-pi/models.json'))
  fs.symlinkSync('models.json', path.join(fx.home, 'alt-pi/AGENTS.md'))
  fx.write('projects/app/CLAUDE.md', 'Project instructions\n')
  const script = `const { collectHere } = await import(${JSON.stringify(MODULE)}); console.log(JSON.stringify(collectHere({ cwd: process.cwd() })))`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: fx.repo,
    env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1', CLAUDE_CONFIG_DIR: '~/alt-claude', PI_CODING_AGENT_DIR: '~/alt-pi' },
    encoding: 'utf8', timeout: 20000,
  })
  assert.equal(r.error, undefined, String(r.error))
  assert.equal(r.status, 0, r.stderr)
  const here = JSON.parse(r.stdout)
  assert.ok(here.instructions.some(i => i.path === '~/projects/app/CLAUDE.md'))
  assert.ok(!here.instructions.some(i => i.path === '~/alt-claude/CLAUDE.md' || i.path === '~/alt-pi/AGENTS.md'))
  assert.ok(!r.stdout.includes(sentinel))
})

function runDiff({ home, tmp, repo }, ...args) {
  const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
  const env = { HOME: home, TMPDIR: tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
  const result = spawnSync(process.execPath, [cli, 'diff', ...args], { cwd: repo, env, encoding: 'utf8', timeout: 15000 })
  assert.ifError(result.error)
  return result
}

for (const args of [[], ['--json']]) {
  test(`${['diff', ...args].join(' ')} rejects a symlinked cache without writing through it`, t => {
    const fx = configFixture(t, 'diff-link')
    const target = path.join(fx.tmp, 'target')
    const snapshot = fx.write(path.join(target, 'snapshot.json'), 'untouched')
    fs.symlinkSync(target, path.join(fx.tmp, 'mamemop-cache'))
    const result = runDiff(fx, ...args)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, 'mamemop: Invalid snapshot directory\n')
    assert.deepEqual(fs.readdirSync(target), ['snapshot.json'])
    assert.equal(fs.readFileSync(snapshot, 'utf8'), 'untouched')
  })
}

test('diff initializes a snapshot and diff --save replaces it in a regular cache', t => {
  const fx = configFixture(t, 'diff-save')
  const file = path.join(fx.tmp, 'mamemop-cache', 'snapshot.json')
  const first = runDiff(fx)
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /first snapshot saved/)
  const original = fs.readFileSync(file, 'utf8')
  fx.write('.claude/skills/new-skill/SKILL.md', skillFile('new-skill'))
  const saved = runDiff(fx, '--save')
  assert.equal(saved.status, 0, saved.stderr)
  assert.match(saved.stdout, /saved as the new baseline/)
  assert.notEqual(fs.readFileSync(file, 'utf8'), original)
})

// ---- plaintext keys: the TUI and the CLI must name the same ones ----
const CLI = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
const value = label => `placeholder-${label}-value`
/** The keys of the TUI loader, checked against audit and status, and without any value. */
function sameKeys(fx, env = {}) {
  const out = fx.run(env), rows = out.audit.rows.filter(r => r.category === 'secret'), keys = out.phase1.secretKeys
  const told = keys.map(k => `plaintext env key ${k.key} in ${k.file}${k.location ? ` (${k.location})` : ''}`)
  assert.deepEqual(told.sort(), rows.map(r => r.summary).sort())
  const status = spawnSync(process.execPath, [CLI, 'status', '--json'], { cwd: fx.repo, env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1', ...env }, encoding: 'utf8', timeout: 20000 })
  assert.equal(status.status, 0, status.stderr)
  assert.equal(JSON.parse(status.stdout).summary.secrets, keys.length)
  for (const text of [JSON.stringify(out.phase1), JSON.stringify(out.audit), status.stdout]) assert.ok(!text.includes('placeholder-'), 'a value came out')
  return keys.map(k => [k.key, k.file, k.agent, k.scope, k.server])
}
const codexConfig = `model = "gpt"\n[mcp_servers.docs]\ncommand = "npx"\n[mcp_servers.docs.env]\nDOCS_API_KEY = "${value('docs')}"\nREGION = "east"\n[mcp_servers."my.search".env]\nDOCS_API_KEY = "${value('search')}"\n`

test('a plaintext key that only Codex has reaches the TUI, also with CODEX_HOME', t => {
  const fx = configFixture(t, 'codex-key')
  fx.write('.codex/config.toml', codexConfig)
  const want = file => [['DOCS_API_KEY', file, 'codex', 'global', 'docs'], ['DOCS_API_KEY', file, 'codex', 'global', 'my.search']]
  assert.deepEqual(sameKeys(fx), want('~/.codex/config.toml'))
  fx.write('moved/config.toml', codexConfig)
  fx.write('.codex/config.toml', '[mcp_servers.old.env]\nOLD_API_KEY = "x"\n')
  assert.deepEqual(sameKeys(fx, { CODEX_HOME: '~/moved' }), want('~/moved/config.toml'))
})

test('plaintext keys in settings.local.json and .mcp.json reach the TUI', t => {
  const fx = configFixture(t, 'other-keys')
  fx.write('.claude/settings.local.json', { env: { LOCAL_TOKEN: value('local'), REGION: 'east' } })
  fx.write('projects/app/.mcp.json', { mcpServers: { web: { command: 'npx', env: { WEB_API_KEY: value('web') }, environment: { WEB_SECRET: value('environment') } } } })
  const local = ['LOCAL_TOKEN', '~/.claude/settings.local.json', 'claude-code', 'global', null], mcp = '~/projects/app/.mcp.json'
  assert.deepEqual(sameKeys(fx), [local, ['WEB_API_KEY', mcp, 'claude-code', 'repo', 'web'], ['WEB_SECRET', mcp, 'claude-code', 'repo', 'web']])
  fx.write('projects/app/.mcp.json', { bare: { command: 'npx', env: { BARE_API_KEY: value('bare') } } })
  assert.deepEqual(sameKeys(fx), [local, ['BARE_API_KEY', mcp, 'claude-code', 'repo', 'bare']])
})

test('plaintext keys in Claude Code settings are still found, on this Mac and in the project', t => {
  const fx = configFixture(t, 'claude-keys')
  fx.write('.claude/settings.json', { env: { HOME_API_KEY: value('home') } })
  fx.write('projects/app/.claude/settings.json', { env: { TEAM_API_KEY: value('team') } })
  fx.write('projects/app/.claude/settings.local.json', { env: { MY_PASSWORD: value('mine') } })
  assert.deepEqual(sameKeys(fx), [
    ['HOME_API_KEY', '~/.claude/settings.json', 'claude-code', 'global', null],
    ['TEAM_API_KEY', '~/projects/app/.claude/settings.json', 'claude-code', 'repo', null],
    ['MY_PASSWORD', '~/projects/app/.claude/settings.local.json', 'claude-code', 'repo', null],
  ])
  assert.deepEqual(sameKeys({ ...fx, repo: fx.home, run: env => fx.run(env, fx.home) }), [['HOME_API_KEY', '~/.claude/settings.json', 'claude-code', 'global', null]])
})

test('settings of an unexpected shape hold no plaintext keys and break nothing', t => {
  const fx = configFixture(t, 'odd-keys')
  fx.write('.claude/settings.json', { env: ['API_KEY'] })
  fx.write('.claude/settings.local.json', '{ "env": ')
  fx.write('.codex/config.toml', '[mcp_servers.docs.env\nAPI_KEY')
  for (const doc of ['null', '[]', '"API_KEY"', { mcpServers: null }, { mcpServers: { a: null, b: ['x'], c: { env: 'API_KEY' } } }]) {
    fx.write('projects/app/.mcp.json', doc)
    assert.deepEqual(sameKeys(fx), [])
  }
  fs.rmSync(path.join(fx.repo, '.mcp.json'))
  fs.symlinkSync('/dev/zero', path.join(fx.repo, '.mcp.json')) // a repository can hold such a link
  assert.deepEqual(sameKeys(fx), [])
})

function inventoryCommand(fx, command) {
  const args = command === 'json' ? [command] : [command, '--json']
  const env = { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: fx.repo, env, encoding: 'utf8', timeout: 20000 })
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(r.stderr, /TypeError|file:\/\//)
  assert.ok(!(r.stdout + r.stderr).includes(fx.base))
  return JSON.parse(r.stdout)
}

for (const file of ['.agents/.skill-lock.json', '.claude/settings.json', '.codex/hooks.json', 'usage.json', 'ask.json']) {
  test(`inventory tolerates null in ${file}`, t => {
    const fx = configFixture(t, 'null')
    fx.write('.agents/skills/sample/SKILL.md', skillFile('sample'))
    fx.write(file.startsWith('.') ? file : path.join(fx.tmp, 'mamemop-cache', file), null)
    assert.deepEqual(inventoryCommand(fx, 'json').hooks, [])
  })
}

test('inventory ignores non-object usage caches', t => {
  const fx = configFixture(t, 'usage')
  for (const value of [[1], '"abc"', 42, true]) {
    fx.write(path.join(fx.tmp, 'mamemop-cache/usage.json'), value)
    assert.deepEqual(inventoryCommand(fx, 'json').usage, {})
  }
})

test('inventory skips malformed hooks and keeps valid siblings for both agents', t => {
  const fx = configFixture(t, 'hooks')
  const hooks = {
    PreToolUse: null, PostToolUse: { command: 'bad' },
    Stop: [null, 1, 'bad', [], { hooks: { command: 'bad' } }, { hooks: [
      null, false, 'bad', [], {}, { command: { toString: 1 } }, { type: { toString: 1 } },
      { command: 1, type: 'command' }, { command: 'bad', type: [] }, { command: 'echo ok' },
    ] }],
  }
  fx.write('.claude/settings.json', { hooks })
  fx.write('.claude/settings.local.json', { hooks: { Start: [{ hooks: [{ type: 'prompt' }] }] } })
  fx.write('.codex/hooks.json', { hooks })
  for (const command of ['status', 'hooks', 'skills', 'audit', 'unused', 'json']) {
    const result = inventoryCommand(fx, command)
    if (command === 'hooks' || command === 'json') {
      const rows = command === 'hooks' ? result : result.hooks
      assert.deepEqual(rows.map(r => [r.agent, r.what]), [
        ['claude-code', 'Stop: echo ok'], ['claude-code', 'Start: prompt'], ['codex', 'Stop: echo ok'],
      ])
    }
  }
  fx.write('.claude/settings.json', { hooks: [hooks.Stop] })
  fx.write('.codex/hooks.json', hooks)
  assert.deepEqual(inventoryCommand(fx, 'hooks').map(r => r.what), ['Start: prompt', 'Stop: echo ok'])
})

for (const command of ['status', 'skills']) {
  test(`${command} leaves a symlinked cache directory untouched`, t => {
    const fx = configFixture(t, 'cache-dir-link')
    const target = path.join(fx.tmp, 'target')
    const usage = fx.write(path.join(target, 'usage.json'), 'sentinel')
    fs.symlinkSync(target, path.join(fx.tmp, 'mamemop-cache'))
    inventoryCommand(fx, command)
    assert.equal(fs.readFileSync(usage, 'utf8'), 'sentinel')
    assert.deepEqual(fs.readdirSync(target), ['usage.json'])
  })
}

test('status leaves a symlinked usage cache and its target untouched', t => {
  const fx = configFixture(t, 'cache-file-link')
  const cache = path.join(fx.tmp, 'mamemop-cache')
  fs.mkdirSync(cache)
  const target = fx.write('external', 'sentinel')
  const link = path.join(cache, 'usage.json')
  fs.symlinkSync(target, link)
  inventoryCommand(fx, 'status')
  assert.equal(fs.readFileSync(target, 'utf8'), 'sentinel')
  assert.equal(fs.readlinkSync(link), target)
})

for (const kind of ['directory', 'file']) {
  test(`inventory ignores valid cache data behind a ${kind} symlink`, t => {
    const fx = configFixture(t, 'cache-read-link')
    const cache = path.join(fx.tmp, 'mamemop-cache')
    const target = path.join(fx.tmp, 'target')
    for (const [name, data] of Object.entries({
      'usage.json': { 'linked-skill': 12 },
      'ask.json': { 'Claude Code': { skills: ['linked-skill'] } },
      'codex-native.json': { skills: ['linked-skill'] },
    })) fx.write(path.join(target, name), data)
    if (kind === 'directory') fs.symlinkSync(target, cache)
    else {
      fs.mkdirSync(cache)
      for (const name of fs.readdirSync(target)) fs.symlinkSync(path.join(target, name), path.join(cache, name))
    }
    const { usage, agents } = inventoryCommand(fx, 'json')
    assert.deepEqual(usage, {})
    assert.ok(agents.every(agent => !agent.skills?.includes('linked-skill')))
  })
}
