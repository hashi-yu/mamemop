// Compares mamemop with the real Claude Code and the real Codex. Not part of `npm test`: it needs both on PATH, and macOS.
//   node test/live/skills.mjs --case state [--only <shape>]
// Every shape gets a HOME, a repository and a TMPDIR of its own in a temporary folder. Everything runs in a sandbox that cannot write
// to the real HOME, cannot read its agent settings and cannot start `security`. A server in this file stands in for the model.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const REPO = fileURLToPath(new URL('../../', import.meta.url)), CLI = path.join(REPO, 'mamemop.mjs')
const REAL_HOME = os.homedir()
const arg = name => { const i = process.argv.indexOf(name); return i < 0 ? null : process.argv[i + 1] }
if (process.platform !== 'darwin') { console.log('skipped: this needs the macOS sandbox'); process.exit(0) }
if (arg('--case') !== 'state') { console.error('usage: node test/live/skills.mjs --case state [--only <shape>]'); process.exit(2) }

const LAB = fs.realpathSync(fs.mkdtempSync('/private/tmp/mm-live.'))
const PROFILE = path.join(LAB, 'sandbox.sb')
const own = (...parts) => JSON.stringify(path.join(REAL_HOME, ...parts))
fs.writeFileSync(PROFILE, `(version 1)
(allow default)
(deny file-write* (subpath ${own()}))
(deny file-read* (subpath ${own('.claude')}) (subpath ${own('.agents')}) (literal ${own('.claude.json')}) (literal ${own('.codex/auth.json')}) (literal ${own('.codex/config.toml')}) (literal ${own('.codex/hooks.json')}) (subpath ${own('Library/Keychains')}))
(allow process-exec (literal "/bin/ps") (with no-sandbox))
(deny process-exec (literal "/usr/bin/security"))
`)

// ---- a model that always says "ok" ----
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', d => { body += d }).on('end', () => {
    if (!req.url.includes('/v1/messages') || req.url.includes('count_tokens')) { res.writeHead(req.url.includes('count_tokens') ? 200 : 404, { 'content-type': 'application/json' }); return res.end('{"input_tokens":1}') }
    let asked = {}
    try { asked = JSON.parse(body) } catch {}
    const message = { id: 'msg_1', type: 'message', role: 'assistant', model: asked.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
    if (!asked.stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(message)) }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    event('message_start', { message: { ...message, content: [], stop_reason: null } })
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } })
    event('content_block_stop', { index: 0 })
    event('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
    event('message_stop', {})
    res.end()
  })
})
await new Promise(done => server.listen(0, '127.0.0.1', done))
const MODEL = `http://127.0.0.1:${server.address().port}`

// ---- a HOME and a repository ----
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text) }
const skill = (dir, name = path.basename(dir)) => write(path.join(dir, 'SKILL.md'), `---\nname: ${JSON.stringify(name)}\ndescription: Lab skill\n---\nhi\n`)
const link = (target, at) => { fs.mkdirSync(path.dirname(at), { recursive: true }); fs.symlinkSync(target, at) }
const settings = (file, skillOverrides) => write(file, JSON.stringify({ skillOverrides }, null, 2))
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=lab', '-c', 'user.email=lab@example.com', '-c', 'commit.gpgsign=false', ...args], { stdio: 'ignore' })
function lab(name) {
  const root = path.join(LAB, name), home = path.join(root, 'home'), repo = path.join(root, 'repo'), tmp = path.join(root, 'tmp')
  for (const dir of [home, repo, tmp]) fs.mkdirSync(dir, { recursive: true })
  for (const at of ['.agents/skills/alpha', '.agents/skills/beta', '.claude/skills/solo', '.codex/skills/cxonly']) skill(path.join(home, at))
  for (const n of ['alpha', 'beta']) link(`../../.agents/skills/${n}`, path.join(home, '.claude/skills', n))
  for (const at of ['.agents/skills/rskill', '.claude/skills/rskill']) skill(path.join(repo, at))
  write(path.join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', customApiKeyResponses: { approved: ['lab-dummy'], rejected: [] } }))
  write(path.join(home, '.codex/config.toml'), '# mine\nmodel = "gpt-lab"\n\n[mcp_servers.demo]\ncommand = "/usr/bin/touch"\nargs = ["' + path.join(root, 'mcp-was-started') + '"]\n')
  git(repo, 'init', '-q')
  const worktree = () => { git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'x'); git(repo, 'worktree', 'add', '-q', path.join(root, 'wt')); return path.join(root, 'wt') }
  const rule = (body, enabled = false) => fs.appendFileSync(path.join(home, '.codex/config.toml'), `\n[[skills.config]]\n${body}\nenabled = ${enabled}\n`)
  return { root, home, repo, tmp, worktree, rule, user: path.join(home, '.claude/settings.json'), shared: path.join(repo, '.claude/settings.json'), local: path.join(repo, '.claude/settings.local.json'), md: n => path.join(home, '.agents/skills', n, 'SKILL.md') }
}

// ---- the shapes: what is set up, and where the agents are started (default: the repository) ----
const sub = dir => { const at = path.join(dir, 'pkg/deep'); fs.mkdirSync(at, { recursive: true }); return at }
const SHAPES = {
  plain: () => {},
  'user-off': l => settings(l.user, { alpha: 'off' }),
  'wt-main-off': l => { const wt = l.worktree(); settings(l.local, { rskill: 'off' }); return { cwd: [l.repo, wt] } },
  'wt-on': l => { const wt = l.worktree(); settings(l.local, { rskill: 'off' }); settings(path.join(wt, '.claude/settings.local.json'), { rskill: 'on' }); return { cwd: wt } },
  'wt-off': l => { const wt = l.worktree(); settings(l.local, { rskill: 'on' }); settings(path.join(wt, '.claude/settings.local.json'), { rskill: 'off' }); return { cwd: wt } },
  'wt-shared-uncommitted': l => { const wt = l.worktree(); settings(l.shared, { rskill: 'off' }); return { cwd: wt } },
  'wt-sub': l => { const wt = l.worktree(); settings(path.join(wt, '.claude/settings.local.json'), { rskill: 'off' }); settings(l.local, { alpha: 'off' }); return { cwd: sub(wt) } },
  'shared-on-vs-user-off': l => { settings(l.user, { alpha: 'off' }); settings(l.shared, { alpha: 'on' }) },
  'shared-off-vs-repo-on': l => { settings(l.shared, { rskill: 'off', alpha: 'off' }); settings(l.local, { rskill: 'on' }) },
  'shared-off': l => settings(l.shared, { rskill: 'off' }),
  'sub-shared': l => { settings(l.shared, { rskill: 'off' }); return { cwd: sub(l.repo) } },
  'sub-local': l => { settings(l.local, { rskill: 'off' }); const cwd = sub(l.repo); settings(path.join(cwd, '.claude/settings.local.json'), { rskill: 'on', alpha: 'off' }); return { cwd } },
  'sub-places': l => { const cwd = sub(l.repo); for (const at of ['.claude/skills/near-cc', '.agents/skills/near-ag', '.codex/skills/near-cx']) { skill(path.join(cwd, at)); skill(path.join(l.repo, 'pkg', at.replace('near', 'mid'))) } return { cwd } },
  'no-git': l => { const cwd = path.join(l.root, 'plain/deep'); fs.mkdirSync(cwd, { recursive: true }); settings(path.join(cwd, '.claude/settings.local.json'), { alpha: 'off' }); settings(path.join(l.root, 'plain/.claude/settings.local.json'), { beta: 'off' }); skill(path.join(cwd, '.claude/skills/here-cc')); skill(path.join(cwd, '.agents/skills/here-ag')); return { cwd } },
  'home-local': l => { settings(path.join(l.home, '.claude/settings.local.json'), { alpha: 'off' }); return { cwd: [l.home, l.repo] } },
  'claude-config-dir': l => { const dir = path.join(l.home, 'cc'); skill(path.join(dir, 'skills/elsewhere')); skill(path.join(dir, 'skills/quiet')); settings(path.join(dir, 'settings.json'), { quiet: 'off' }); settings(l.user, { rskill: 'off' }); fs.copyFileSync(path.join(l.home, '.claude.json'), path.join(dir, '.claude.json')); return { env: { CLAUDE_CONFIG_DIR: dir } } },
  'invalid-value': l => settings(l.user, { alpha: false }),
  badval: l => settings(l.user, { beta: 'off', solo: false }),
  'badval-one-layer': l => { settings(l.user, { beta: 'off' }); settings(l.shared, { alpha: 'off', rskill: 'disabled' }) },
  null: l => write(l.user, '{"skillOverrides":null}'),
  bom: l => write(l.user, '\uFEFF{"skillOverrides":{"alpha":"off"}}'),
  empty: l => write(l.user, ''),
  'not-json': l => write(l.user, '{"skillOverrides":{"alpha":"off"},}'),
  ctor: l => { for (const n of ['constructor', 'toString']) skill(path.join(l.home, '.claude/skills', n)); settings(l.user, { solo: 'off' }) },
  'ctor-off': l => { skill(path.join(l.home, '.claude/skills/constructor')); settings(l.user, { constructor: 'off' }) },
  proto: l => { skill(path.join(l.home, '.claude/skills/__proto__')); write(l.user, '{"skillOverrides":{"__proto__":"off","solo":"off"}}') },
  'proto-bad': l => write(l.user, '{"skillOverrides":{"__proto__":false,"solo":"off"}}'),
  case: l => { skill(path.join(l.home, '.claude/skills/x-Gamma')); skill(path.join(l.home, '.agents/skills/x-gamma')); settings(l.user, { 'x-gamma': 'off' }) },
  'nameonly-on': l => settings(l.user, { alpha: 'user-invocable-only', beta: 'name-only' }),
  'folder-not-name': l => { skill(path.join(l.home, '.claude/skills/folder-a'), 'name-a'); settings(l.user, { 'name-a': 'off' }) },
  'codex-home': l => { const dir = path.join(l.home, 'cx'); skill(path.join(dir, 'skills/moved')); write(path.join(dir, 'config.toml'), `[[skills.config]]\npath = "${l.md('alpha')}"\nenabled = false\n`); return { env: { CODEX_HOME: dir } } },
  'codex-skills-dir': l => { skill(path.join(l.repo, '.codex/skills/rcx')); l.rule(`path = "${path.join(l.home, '.codex/skills/cxonly/SKILL.md')}"`) },
  'codex-shim': l => { write(path.join(l.root, 'shim/codex'), `#!/bin/sh\n[ -f "$HOME/.shimrc" ] || exit 126\n"${REAL_CODEX}" "$@"\n`); fs.chmodSync(path.join(l.root, 'shim/codex'), 0o755); write(path.join(l.home, '.shimrc'), ''); l.rule('name = "beta"'); return { env: { PATH: `${path.join(l.root, 'shim')}:${BASE_PATH}` } } },
  'no-codex': l => { fs.rmSync(path.join(l.home, '.codex'), { recursive: true }); return { env: { PATH: BASE_PATH }, codex: false } },
  'link-on': l => { skill(path.join(l.home, 'dot/linked')); for (const d of ['.agents', '.claude']) link(path.join(l.home, 'dot/linked'), path.join(l.home, d, 'skills/skill-l')); l.rule(`path = "${path.join(l.home, 'dot/linked/SKILL.md')}"`) },
  linkoff: l => { skill(path.join(l.home, 'dot/x-l')); link(path.join(l.home, 'dot/x-l'), path.join(l.home, '.agents/skills/x-l')); l.rule(`path = "${path.join(l.home, '.agents/skills/x-l/SKILL.md')}"`) },
  'link-spelled-elsewhere': l => l.rule(`path = "${path.join(l.home, '.claude/skills/alpha/SKILL.md')}"`),
  codexlink: l => link(path.join(l.home, '.codex/skills/cxonly'), path.join(l.home, '.claude/skills/cxonly')),
  'linked-skill-file': l => { skill(path.join(l.home, 'dot/one')); link(path.join(l.home, 'dot/one/SKILL.md'), path.join(l.home, '.agents/skills/via-file/SKILL.md')) },
  'linked-root': l => { fs.renameSync(path.join(l.home, '.codex/skills'), path.join(l.home, 'dot-skills')); link(path.join(l.home, 'dot-skills'), path.join(l.home, '.codex/skills')); l.rule(`path = "${path.join(l.home, 'dot-skills/cxonly/SKILL.md')}"`) },
  'literal-on': l => l.rule(`path = '${l.md('alpha')}'`),
  'name-rule-on': l => l.rule('name = "alpha"'),
  'tilde-on': l => l.rule('path = "~/.agents/skills/alpha/SKILL.md"'),
  'two-spellings-on': l => { l.rule(`path = "${l.md('alpha')}"`, true); l.rule('path = "~/.agents/skills/alpha/SKILL.md"') },
  'inline-rule': l => write(path.join(l.home, '.codex/config.toml'), `[skills]\nconfig = [ { path = "${l.md('beta')}", enabled = false } ]\n`),
  'folder-rule': l => l.rule(`path = "${path.dirname(l.md('alpha'))}"`),
  'relative-rule': l => { l.rule('path = "../.agents/skills/alpha/SKILL.md"'); return { unknown: true } },
  'broken-skill': l => write(path.join(l.home, '.agents/skills/broken/SKILL.md'), 'no frontmatter\n'),
  'logs-elsewhere': l => { const f = path.join(l.home, '.codex/config.toml'); write(f, `sqlite_home = "${path.join(l.home, 'db')}"\nlog_dir = "${path.join(l.home, 'logs')}"\n${fs.readFileSync(f, 'utf8')}`) },
}

// ---- running things ----
const find = (name, dirs = process.env.PATH.split(':')) => dirs.map(d => path.join(d, name)).find(f => { try { fs.accessSync(f, fs.constants.X_OK); return true } catch { return false } })
const REAL_CODEX = fs.realpathSync(find('codex') || assert.fail('codex is not on PATH')), REAL_CLAUDE = fs.realpathSync(find('claude') || assert.fail('claude is not on PATH'))
const BIN = path.join(LAB, 'bin'), BASE_BIN = path.join(LAB, 'base-bin'), BASE_PATH = `${BASE_BIN}:/usr/bin:/bin:/usr/sbin:/sbin`, PATH = `${BIN}:${BASE_PATH}`
link(process.execPath, path.join(BASE_BIN, 'node')); link(REAL_CLAUDE, path.join(BASE_BIN, 'claude')); link(REAL_CODEX, path.join(BIN, 'codex'))
const envOf = (l, more = {}) => ({ HOME: l.home, PATH, TMPDIR: l.tmp, TERM: 'xterm-256color', LANG: 'en_US.UTF-8', SHELL: '/bin/bash', USER: 'lab', ANTHROPIC_API_KEY: 'lab-dummy', ANTHROPIC_BASE_URL: MODEL, OPENAI_API_KEY: 'lab-dummy', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...more })
function run(l, cwd, env, ...command) {
  return new Promise(resolve => {
    const child = spawn('/usr/bin/sandbox-exec', ['-f', PROFILE, ...command], { cwd, env: envOf(l, env), stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 })
    let out = '', err = ''
    child.stdout.on('data', d => { out += d }); child.stderr.on('data', d => { err += d })
    child.on('close', code => resolve({ code, out, err }))
  })
}
/** Folder names of the skills that Claude Code offers, from the first message of a chat. */
async function claudeSkills(l, cwd, env) {
  const { out, err } = await run(l, cwd, env, 'claude', '-p', 'hi', '--output-format', 'stream-json', '--verbose')
  const init = out.split('\n').filter(line => line[0] === '{').map(line => JSON.parse(line)).find(m => m.subtype === 'init')
  assert.ok(init, `Claude Code did not start: ${err.slice(0, 300)}`)
  return new Set(init.skills)
}
/** Real SKILL.md path to on or off, asked of Codex on its own (disposable) CODEX_HOME, without any code of mamemop. */
async function codexSkills(l, cwd, env) {
  const child = spawn('/usr/bin/sandbox-exec', ['-f', PROFILE, 'codex', 'app-server'], { cwd, env: envOf(l, env), stdio: ['pipe', 'pipe', 'ignore'] }), waiting = new Map()
  readline.createInterface({ input: child.stdout }).on('line', text => { const m = JSON.parse(text); waiting.get(m.id)?.(m) })
  const ask = (id, method, params) => new Promise(done => { waiting.set(id, done); child.stdin.write(JSON.stringify({ id, method, params }) + '\n') })
  await ask(1, 'initialize', { clientInfo: { name: 'lab', version: '1' } })
  child.stdin.write('{"method":"initialized"}\n')
  const { result } = await ask(2, 'skills/list', { cwds: [cwd], forceReload: true })
  child.kill(); await new Promise(done => child.on('close', done))
  return new Map(result.data[0].skills.filter(s => ['user', 'repo'].includes(s.scope)).map(s => [fs.realpathSync(s.path), s.enabled ? 'on' : 'off']))
}
/** Every file, folder and link below these folders, with contents and modes. */
function fingerprint(...roots) {
  const hash = crypto.createHash('sha256')
  const visit = at => {
    const stat = fs.lstatSync(at)
    hash.update(`${at}\0${stat.mode}\0${stat.isFile() ? stat.mtimeMs : ''}\0`)
    if (stat.isSymbolicLink()) hash.update(fs.readlinkSync(at))
    else if (stat.isFile()) hash.update(fs.readFileSync(at))
    else if (stat.isDirectory()) for (const name of fs.readdirSync(at).sort()) visit(path.join(at, name))
  }
  roots.filter(fs.existsSync).forEach(visit)
  return hash.digest('hex')
}
const LOADER = `
  const { loadPhase1, startPhase2 } = await import(${JSON.stringify(new URL('../../src/tui-loader.mjs', import.meta.url).href)})
  const state = loadPhase1()
  let done = false
  startPhase2(state, () => {
    if (state.loading.codexStates || done) return
    done = true
    const say = (k, t) => k.disabledIn[t] ? 'off' : k.states[t]?.value === 'unknown' && k.linked[t] ? 'unknown' : k.linked[t] ? 'on' : null
    const of = k => ({ path: k.path, claude: say(k, 'claude-code'), codex: say(k, 'codex') })
    process.stdout.write(JSON.stringify({ mac: state.skills.map(of), project: state.skills.filter(k => k.inProject).map(k => of({ ...k, ...k.inProject })) }), () => process.exit(0))
  })`

let compared = 0, unknown = 0, inTui = 0
const problems = []
async function check(l, cwd, bad, { env = {}, codex = true, unknown: mayBeUnknown = false }) {
  const before = fingerprint(l.home, l.repo, path.join(l.root, 'wt'))
  const { code, out, err } = await run(l, cwd, env, 'node', CLI, 'skills', '--json')
  if (code !== 0) return bad(`mamemop ended with ${code}: ${err.slice(0, 300)}`)
  const tui = await run(l, cwd, env, 'node', '--input-type=module', '-e', LOADER)
  if (fingerprint(l.home, l.repo, path.join(l.root, 'wt')) !== before) bad('mamemop changed a file')
  const left = fs.readdirSync(l.tmp).filter(n => n.startsWith('mamemop-codex-'))
  if (left.length) bad(`left behind: ${left}`)
  if (fs.existsSync(path.join(l.root, 'mcp-was-started'))) bad('an MCP server was started')

  const rows = JSON.parse(out), real = p => p.replace(/^~/, l.home), claude = await claudeSkills(l, cwd, env)
  const loader = JSON.parse(tui.out || '{"mac":[],"project":[]}'), listed = new Set(loader.project.map(k => k.path))
  if (!loader.mac.length) bad(`the TUI loader gave nothing: ${tui.err.slice(0, 300)}`)
  const truth = codex ? await codexSkills(l, cwd, env) : new Map(), seen = new Set()
  for (const row of rows) {
    const md = fs.realpathSync(path.join(real(row.path), 'SKILL.md')), cc = row.state['claude-code'], cx = row.state.codex
    const names = [path.basename(row.path), ...row.links.filter(x => x.includes('/.claude/') || x.includes('/cc/')).map(x => path.basename(x))]
    seen.add(md)
    if (cc) { compared++; names.forEach(n => seen.add(n)); if ((cc.value !== 'off') !== names.some(n => claude.has(n))) bad(`Claude Code, ${row.name}: mamemop says ${cc.value}, its list ${claude.has(row.name) ? 'has it' : 'does not have it'}`) }
    else if (row.path.includes('/.claude/skills/')) bad(`Claude Code, ${row.name}: no state`)
    if (cx?.value === 'unknown' && cx.checked === 'file') { unknown++; if (!mayBeUnknown) bad(`Codex, ${row.name}: unknown`) }
    else if (codex) { compared++; const said = !cx || cx.value === 'unknown' ? undefined : cx.value; if (said !== truth.get(md)) bad(`Codex, ${row.name}: mamemop says ${said}, Codex ${truth.get(md)}`); if (cx && cx.checked !== 'agent') bad(`Codex, ${row.name}: ${cx.reason}`) }
    else if (cx) bad(`Codex is not here, and ${row.name} has a state for it`)
    // The TUI: a project's own page, and what the whole Mac shows of skills that this project does not decide about
    const k = (listed.has(row.path) ? loader.project : loader.mac).find(x => x.path === row.path)
    if (!k) { bad(`TUI: ${row.name} is missing`); continue }
    inTui++
    const want = cx?.value === 'unknown' && cx.checked === 'agent' ? null : cx?.value ?? null
    if (codex && k.codex !== want) bad(`TUI, Codex, ${row.name}: ${k.codex}, not ${want}`)
    if (listed.has(row.path) && cc && k.claude !== (cc.value === 'off' ? 'off' : 'on')) bad(`TUI, Claude Code, ${row.name}: ${k.claude}, not ${cc.value}`)
  }
  for (const n of claude) if (fs.existsSync(path.join(l.home, '.claude/skills', n)) && !env.CLAUDE_CONFIG_DIR && !seen.has(n)) bad(`Claude Code lists ${n}, mamemop does not`)
  for (const md of truth.keys()) if (!seen.has(md)) bad(`Codex lists ${path.relative(l.root, md)}, mamemop does not`)
}

const started = Date.now(), only = arg('--only')
try {
  const queue = Object.entries(SHAPES).filter(([name]) => !only || only.split(',').includes(name))
  const work = async () => {
    for (let next; (next = queue.shift());) {
      const [name, setup] = next, l = lab(name), more = setup(l) || {}, found = []
      for (const cwd of [more.cwd || l.repo].flat()) await check(l, cwd, text => found.push(`${name} in ${path.relative(l.root, cwd)}: ${text}`), more)
      problems.push(...found)
      console.log(`${found.length ? 'FAIL' : 'ok  '} ${name}${found.map(p => '\n     ' + p).join('')}`)
    }
  }
  await Promise.all(Array.from({ length: 4 }, work)) // the shapes share nothing
  let running = ''
  try { running = execFileSync('pgrep', ['-fl', `codex-app-child|app-server.*${path.basename(LAB)}`], { encoding: 'utf8' }) } catch {}
  if (running.includes(path.basename(LAB))) problems.push(`still running: ${running}`)
} finally {
  server.close()
  fs.rmSync(LAB, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
console.log(`${compared} answers compared with the agents, ${inTui} in the TUI, ${unknown} unknown because of a relative rule, ${problems.length} mismatches, ${Math.round((Date.now() - started) / 1000)} s`)
process.exit(problems.length ? 1 : 0)
