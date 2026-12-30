// Compares mamemop with the real Claude Code, the real Codex and the real OpenCode. Not part of `npm test`: it needs the first two on PATH (the last one only for its own case), and macOS.
//   node test/live/skills.mjs --case state [--only <shape>]    what is on and off, against the lists of the agents
//   node test/live/skills.mjs --case toggle [--only <shape>]   turning a skill on or off, against the lists of the agents before, after and once undone
//   node test/live/skills.mjs --case opencode [--only <shape>] the same with OpenCode, against the skills it tells the model about
//   node test/live/skills.mjs --case delete [--only <shape>]   deleting a skill, against the same lists; also from another volume (a disk image that is made and detached again) and one that Git tracks
//   node test/live/skills.mjs --case write [--only <shape>]    Codex edits config.toml for a change, and the undo gives every byte and attribute back
//   node test/live/skills.mjs --case fuzz                      random orders of changes, deletes and installs: 2000 with Claude Code, 400 with both
//   node test/live/skills.mjs --case full                      a full disk, on a disk image that is made and detached again
//   node test/live/skills.mjs --case race                      something else that never stops saving the same file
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
const CASE = arg('--case')
if (!['state', 'toggle', 'opencode', 'delete', 'write', 'fuzz', 'full', 'race'].includes(CASE)) { console.error('usage: node test/live/skills.mjs --case state|toggle|opencode|delete|write|fuzz|full|race [--only <shape>]'); process.exit(2) }

const LAB = fs.realpathSync(fs.mkdtempSync('/private/tmp/mm-live.'))
const PROFILE = path.join(LAB, 'sandbox.sb')
const own = (...parts) => JSON.stringify(path.join(REAL_HOME, ...parts))
fs.writeFileSync(PROFILE, `(version 1)
(allow default)
(deny file-write* (subpath ${own()}))
(deny file-read* (subpath ${own('.claude')}) (subpath ${own('.agents')}) (subpath ${own('.config/opencode')}) (subpath ${own('.local/share/opencode')}) (literal ${own('.claude.json')}) (literal ${own('.codex/auth.json')}) (literal ${own('.codex/config.toml')}) (literal ${own('.codex/hooks.json')}) (subpath ${own('Library/Keychains')}))
(allow process-exec (literal "/bin/ps") (with no-sandbox))
(deny process-exec (literal "/usr/bin/security"))
`)

// ---- a model that always says "ok" ----
const told = new Map() // for each lab, by the key it sends: everything OpenCode sent to the model
function asOpenAI(req, res, body) {
  const lab = req.headers.authorization?.replace('Bearer ', ''), part = (delta, more = {}) => `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'lab', choices: [{ index: 0, delta, finish_reason: null, ...more }] })}\n\n`
  told.set(lab, [...(told.get(lab) ?? []), body])
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end(`${part({ role: 'assistant', content: 'ok' })}${part({}, { finish_reason: 'stop' })}data: [DONE]\n\n`)
}
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', d => { body += d }).on('end', () => {
    if (req.url.endsWith('/chat/completions')) return asOpenAI(req, res, body)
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
if (CASE === 'opencode') link(fs.realpathSync(find('opencode') || find('opencode', [path.join(REAL_HOME, '.opencode/bin')]) || assert.fail('opencode is not on PATH')), path.join(BIN, 'opencode'))
const envOf = (l, more = {}) => ({ HOME: l.home, PATH, TMPDIR: l.tmp, TERM: 'xterm-256color', LANG: 'en_US.UTF-8', SHELL: '/bin/bash', USER: 'lab', ANTHROPIC_API_KEY: 'lab-dummy', ANTHROPIC_BASE_URL: MODEL, OPENAI_API_KEY: 'lab-dummy', DISABLE_AUTOUPDATER: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ...more })
function run(l, cwd, env, ...command) { return runFor(60000, l, cwd, env, ...command) }
function runFor(timeout, l, cwd, env, ...command) {
  return new Promise(resolve => {
    const child = spawn('/usr/bin/sandbox-exec', ['-f', PROFILE, ...command], { cwd, env: envOf(l, env), stdio: ['ignore', 'pipe', 'pipe'], timeout })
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
/** Ids of the skills that OpenCode tells the model about, from the first message of a chat. With all of them off there is no list. */
async function openCodeSkills(l, cwd) {
  told.delete(path.basename(l.root))
  const { code, out, err } = await run(l, cwd, {}, 'opencode', 'run', '--standalone', '--model', 'lab/lab', 'hi'), chat = (told.get(path.basename(l.root)) ?? []).map(text => JSON.parse(text)).find(m => m.tools?.length) // the other one is about a title
  assert.ok(code === 0 && chat, `OpenCode ended with ${code} and did not ask the model: ${(err || out).slice(0, 300)}`)
  return new Set([...JSON.stringify(chat.messages).matchAll(/<id>(.*?)<\/id>/g)].map(m => m[1]))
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
    // A project's page only tells what its own folders do. Of a skill of the user that is also linked from the project, the page of the whole Mac has the rest.
    const said = k.codex ?? (row.path.startsWith('~/') ? loader.mac.find(x => x.path === row.path)?.codex ?? null : null)
    if (codex && said !== want) bad(`TUI, Codex, ${row.name}: ${said}, not ${want}`)
    if (listed.has(row.path) && cc && k.claude !== (cc.value === 'off' ? 'off' : 'on')) bad(`TUI, Claude Code, ${row.name}: ${k.claude}, not ${cc.value}`)
  }
  for (const n of claude) if (fs.existsSync(path.join(l.home, '.claude/skills', n)) && !env.CLAUDE_CONFIG_DIR && !seen.has(n)) bad(`Claude Code lists ${n}, mamemop does not`)
  for (const md of truth.keys()) if (!seen.has(md)) bad(`Codex lists ${path.relative(l.root, md)}, mamemop does not`)
  return { claude, codex: truth }
}

// ---- writing: the engine of mamemop, in the sandbox, with a disposable HOME ----
const ENGINE = JSON.stringify(new URL('../../src/changes.mjs', import.meta.url).href), JSON_EDIT = JSON.stringify(new URL('../../src/json-edit.mjs', import.meta.url).href)
const DRIVER = `const C = await import(${ENGINE}), [verb, arg] = process.argv.slice(1)
  console.log(JSON.stringify(verb === 'undo' ? C.undoRecord(arg) : C.applyChanges({ label: 'live', changes: JSON.parse(arg) })))`
async function engine(l, verb, arg) {
  const { out, err } = await run(l, l.repo, {}, 'node', '--input-type=module', '-e', DRIVER, verb, typeof arg === 'string' ? arg : JSON.stringify(arg))
  try { return JSON.parse(out) } catch { return { ok: false, why: `crashed: ${err.slice(0, 500)}` } }
}
const sh = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' })
/** Everything about a settings file that an undo has to give back: a link and where it leads, bytes, mode, extended attributes, access rules. */
const everything = f => { const real = fs.realpathSync(f), st = fs.lstatSync(real); return { link: fs.lstatSync(f).isSymbolicLink() ? fs.readlinkSync(f) : null, bytes: fs.readFileSync(real, 'latin1'), mode: st.mode, attributes: sh('/usr/bin/xattr', '-lx', real), rules: sh('/bin/ls', '-le', real).split('\n').slice(1).join('\n') } }
const leftovers = (...dirs) => dirs.filter(fs.existsSync).flatMap(dir => fs.readdirSync(dir, { recursive: true }).filter(n => /mamemop-tmp|mamemop-codex-|mamemop-backups\/.|(^|\/)\.(new|gone|lock)-/.test(n)))
const configOf = l => path.join(l.home, '.codex/config.toml'), reshape = (l, fn) => fs.writeFileSync(configOf(l), fn(fs.readFileSync(configOf(l), 'utf8')))
const claudeChange = (l, name, before, after) => ({ via: 'json', file: l.user, path: ['skillOverrides', name], before, after })
const codexChange = (l, name, on) => ({ via: 'codex-skill', file: configOf(l), skill: l.md(name), before: !on, after: on, cwd: l.repo })
// name: [what is set up, the skill to change (default alpha), turn it on (default off), why it has to be refused]
const WRITES = {
  plain: [() => {}],
  'crlf-bom': [l => reshape(l, s => '\uFEFF' + s.replace(/\n/g, '\r\n'))],
  'crlf-bom-on': [l => { l.rule(`path = "${l.md('alpha')}"`); reshape(l, s => '\uFEFF' + s.replace(/\n/g, '\r\n')) }, { on: true }],
  'linked-config': [l => { fs.mkdirSync(path.join(l.home, 'dotfiles')); fs.renameSync(configOf(l), path.join(l.home, 'dotfiles/config.toml')); link('../dotfiles/config.toml', configOf(l)) }],
  'literal-on': [l => l.rule(`path = '${l.md('alpha')}'`), { on: true }],
  'tilde-on': [l => l.rule('path = "~/.agents/skills/alpha/SKILL.md"'), { on: true, either: true }],
  'name-on': [l => l.rule('name = "alpha"'), { on: true, either: true }],
  comment: [l => { fs.appendFileSync(configOf(l), '\n# why I turned this off'); l.rule(`path = "${l.md('alpha')}"`); fs.appendFileSync(configOf(l), '\n[tools]\n# keep me\nweb_search = true\n') }, { on: true }],
  'comment-in-rule': [l => { l.rule(`path = "${l.md('alpha')}" # mine`); fs.appendFileSync(configOf(l), '# keep me too\n[tools]\nweb_search = true\n') }, { on: true, either: true }],
  'inline-loses': [l => write(configOf(l), `[skills]\nconfig = [ { path = "${l.md('beta')}", enabled = false } ] # keep\n`), { why: /Codex would/ }],
  quote: [l => skill(path.join(l.home, '.agents/skills/a"b')), { name: 'a"b' }],
  backslash: [l => skill(path.join(l.home, '.agents/skills/x-back\\slash')), { name: 'x-back\\slash' }],
  'no-file': [l => fs.rmSync(configOf(l))],
  both: [l => { write(l.user, '{\n  "model": "sonnet"\n}\n') }, { both: true }],
}
async function writes(l, bad, name) {
  const [setup, { name: skillName = 'alpha', on = false, why, either, both } = {}] = WRITES[name], file = configOf(l)
  setup(l)
  const files = [file, ...(both ? [l.user] : [])].filter(fs.existsSync)
  for (const f of files) { const real = fs.realpathSync(f); fs.chmodSync(real, 0o640); sh('/usr/bin/xattr', '-w', 'com.example.tag', 'red', real); sh('/bin/chmod', '+a', 'everyone allow read', real) }
  const was = files.map(everything), md = fs.realpathSync(l.md(skillName)), before = await codexSkills(l, l.repo)
  if (before.get(md) !== (on ? 'off' : 'on')) return bad(`the setup is wrong: Codex says ${before.get(md)}`)
  const changes = [codexChange(l, skillName, on), ...(both ? [claudeChange(l, 'alpha', undefined, 'off'), claudeChange(l, 'solo', undefined, 'off')] : [])], r = await engine(l, 'apply', changes)
  const unchanged = () => files.length ? assert.deepEqual(files.map(everything), was) : assert.ok(!fs.existsSync(file))
  if (!r.ok && (why || either)) {
    if (!/Codex would|another rule/.test(r.why) || why && !why.test(r.why)) bad(`refused for another reason: ${r.why}`)
    unchanged(); if (leftovers(l.home, l.tmp).length) bad(`left behind: ${leftovers(l.home, l.tmp)}`)
    return `refused: ${r.why}`
  }
  if (!r.ok || why) return bad(r.ok ? 'was not refused' : r.why)
  const after = await codexSkills(l, l.repo), wanted = on ? 'on' : 'off'
  if (after.get(md) !== wanted) bad(`Codex says ${after.get(md)}, not ${wanted}`)
  for (const [k, v] of before) if (k !== md && after.get(k) !== v) bad(`${k} went from ${v} to ${after.get(k)}`)
  if (both) { const list = await claudeSkills(l, l.repo); for (const n of ['alpha', 'solo']) if (list.has(n)) bad(`Claude Code still offers ${n}`); if (!list.has('beta')) bad('Claude Code lost beta') }
  if (name.startsWith('crlf')) { const t = fs.readFileSync(file, 'utf8'); if (!t.startsWith('\uFEFF') || /[^\r]\n/.test(t)) bad('line ends or the mark at the start were lost') }
  if (name === 'comment' && !fs.readFileSync(file, 'utf8').includes('# keep me')) bad('a comment was lost')
  const now = files.map(everything); now.forEach((f, i) => assert.deepEqual({ ...f, bytes: 0 }, { ...was[i], bytes: 0 }))
  const back = await engine(l, 'undo', r.id)
  if (!back.ok) return bad(`undo: ${back.why}`)
  unchanged(); if (leftovers(l.home, l.tmp).length) bad(`left behind: ${leftovers(l.home, l.tmp)}`)
  if ((await codexSkills(l, l.repo)).get(md) !== before.get(md)) bad('Codex says something else after the undo')
}

// ---- turning skills on and off: planned, applied and undone by mamemop, and looked at by the agents each time ----
const PLAN = JSON.stringify(new URL('../../src/skill-plan.mjs', import.meta.url).href)
const TOGGLE = `const C = await import(${ENGINE}), { planSkill } = await import(${PLAN}), [request, cwd] = process.argv.slice(1).map(x => JSON.parse(x)), where = { cwd }
  const plan = planSkill(request, where), again = known => { const p = planSkill(request, { ...where, known }); return p.ok ? p : null }
  const r = plan.ok ? C.applyChanges(() => again(plan.codex), { expect: plan.seen }) : null
  console.log(JSON.stringify({ plan, r: r && { ok: r.ok, why: r.why, moved: r.moved, id: r.id } }))`
const LATER = l => ({ [l.user]: ['"mine": 1', '"mine": 2'], [l.local]: ['"mine": 1', '"mine": 2'], [configOf(l)]: ['# mine', '# mine too'] })
// name: { set: what is set up, as in SHAPES, folder, scope, who, action, no: why it has to be refused, note: a note it has to have }
const TOGGLED = {}
for (const [scope, folder] of [['user', 'alpha'], ['repo', 'rskill']]) for (const who of ['all', 'claude-code', 'codex']) for (const action of ['off', 'on']) {
  TOGGLED[`${scope}-${who}-${action}`] = { folder, scope, who, action, set(l) {
    if (action === 'off') return
    settings(scope === 'user' ? l.user : l.local, { [folder]: 'off', beta: 'name-only' })
    l.rule(`path = "${scope === 'user' ? l.md('alpha') : path.join(l.repo, '.agents/skills/rskill/SKILL.md')}"`)
  } }
}
Object.assign(TOGGLED, {
  later: { later: true, set: l => { write(l.user, '{\n  "mine": 1\n}\n') } },
  'later-on': { later: true, action: 'on', set: l => { write(l.user, '{\n  "mine": 1,\n  "skillOverrides": {\n    "alpha": "off"\n  }\n}\n'); l.rule(`path = "${l.md('alpha')}"`) } },
  'later-repo': { later: true, folder: 'rskill', scope: 'repo', set: l => { write(l.local, '{\n  "mine": 1\n}\n') } },
  'wt-main-off': { folder: 'rskill', scope: 'repo', note: 'all-worktrees', set: l => { l.worktree() } },
  'wt-on': { folder: 'rskill', scope: 'repo', who: 'claude-code', action: 'on', no: /is stronger, and has this skill off/, set: SHAPES['wt-on'] },
  'wt-off': { folder: 'rskill', scope: 'repo', who: 'claude-code', no: /is stronger, and has this skill on/, set: SHAPES['wt-off'] },
  'wt-own': { folder: 'rskill', scope: 'repo', note: 'this-worktree', set: l => ({ cwd: l.worktree() }) },
  'wt-sub': { folder: 'rskill', scope: 'repo', who: 'claude-code', no: /does not count here/, set: l => ({ cwd: sub(l.worktree()) }) },
  'sub-local': { folder: 'rskill', scope: 'repo', who: 'claude-code', set: l => ({ cwd: sub(l.repo) }) },
  'shared-on-vs-user-off': { who: 'claude-code', no: /is stronger, and has this skill on/, set: l => settings(l.shared, { alpha: 'on' }) },
  'shared-off': { folder: 'rskill', scope: 'repo', who: 'claude-code', action: 'on', set: l => settings(l.shared, { rskill: 'off' }) },
  'link-off': { folder: 'skill-l', set: l => { skill(path.join(l.home, 'dot/linked'), 'skill-l'); for (const d of ['.agents', '.claude']) link(path.join(l.home, 'dot/linked'), path.join(l.home, d, 'skills/skill-l')) } },
  'link-on': { folder: 'skill-l', who: 'codex', action: 'on', set: SHAPES['link-on'] },
  linkoff: { folder: 'x-l', who: 'codex', set: l => { skill(path.join(l.home, 'dot/x-l')); link(path.join(l.home, 'dot/x-l'), path.join(l.home, '.agents/skills/x-l')) } },
  'literal-on': { who: 'codex', action: 'on', set: SHAPES['literal-on'] },
  'link-spelled-elsewhere': { who: 'codex', action: 'on', set: SHAPES['link-spelled-elsewhere'] },
  'name-rule-on': { who: 'codex', action: 'on', no: /by hand/, set: SHAPES['name-rule-on'] },
  'tilde-on': { who: 'codex', action: 'on', no: /by hand/, set: SHAPES['tilde-on'] },
  'two-spellings-on': { who: 'codex', action: 'on', no: /by hand/, set: l => { l.rule(`path = "${l.md('alpha')}"`); l.rule('path = "~/.agents/skills/alpha/SKILL.md"') } },
  'inline-loses': { who: 'codex', no: /Codex would/, set: SHAPES['inline-rule'] },
  comment: { who: 'codex', action: 'on', note: 'comment-lost', set: l => { fs.appendFileSync(configOf(l), '\n# why I turned this off'); l.rule(`path = "${l.md('alpha')}"`) } },
  'crlf-bom': { set: l => { reshape(l, s => '\uFEFF' + s.replace(/\n/g, '\r\n')); write(l.user, '\uFEFF{\r\n  "model": "sonnet"\r\n}\r\n') } },
  empty: { who: 'claude-code', set: SHAPES.empty },
  backslash: { folder: 'x-back\\slash', who: 'codex', set: l => skill(path.join(l.home, '.agents/skills/x-back\\slash')) },
  'codex-skills-dir': { folder: 'cxonly', who: 'codex', set: () => {} },
  'codexcopy-off': { who: 'codex', set: l => skill(path.join(l.home, '.codex/skills/alpha')) },
  'claude-config-dir': { folder: 'elsewhere', who: 'claude-code', set: SHAPES['claude-config-dir'] },
  'codex-home': { folder: 'moved', who: 'codex', set: SHAPES['codex-home'] },
  'codex-shim': { folder: 'alpha', who: 'codex', set: SHAPES['codex-shim'] },
  'no-codex': { set: SHAPES['no-codex'] },
  'invalid-value': { folder: 'solo', who: 'claude-code', no: /value for "alpha"/, set: SHAPES['invalid-value'] },
  null: { who: 'claude-code', no: /not an object/, set: SHAPES.null },
  proto: { folder: '__proto__', who: 'claude-code', no: /cannot hold this folder name/, set: l => skill(path.join(l.home, '.claude/skills/__proto__')) },
  case: { folder: 'x-gamma', note: 'not-there', set: l => { skill(path.join(l.home, '.claude/skills/x-Gamma')); skill(path.join(l.home, '.agents/skills/x-gamma')) } },
  'nameonly-on': { who: 'claude-code', action: 'on', no: /on already/, set: SHAPES['nameonly-on'] },
  'nameonly-off': { who: 'claude-code', note: 'value-lost', set: SHAPES['nameonly-on'] },
  'command-twin': { who: 'claude-code', note: 'command', set: l => write(path.join(l.home, '.claude/commands/alpha.md'), 'FROM-COMMAND\n') },
  profile: { who: 'codex', note: 'profile', set: l => write(path.join(l.home, '.codex/work.config.toml'), '[[skills.config]]\nname = "alpha"\nenabled = true\n') },
  'same-name': { folder: 'solo', scope: 'repo', who: 'claude-code', note: 'same-name', set: l => skill(path.join(l.repo, '.claude/skills/solo')) },
})
async function toggles(l, bad, name) {
  const { set, folder = 'alpha', scope = 'user', who = 'all', action = 'off', no, note, later } = TOGGLED[name], more = set(l) || {}, cwd = [more.cwd || l.repo].flat()[0], env = more.env || {}, hasCodex = more.codex !== false
  const claudeDir = env.CLAUDE_CONFIG_DIR || path.join(l.home, '.claude'), codexDir = env.CODEX_HOME || path.join(l.home, '.codex')
  const files = [path.join(claudeDir, 'settings.json'), path.join(codexDir, 'config.toml'), l.shared, l.local, path.join(l.root, 'wt/.claude/settings.local.json')], there = files.filter(fs.existsSync)
  for (const f of there) { fs.chmodSync(f, 0o640); sh('/usr/bin/xattr', '-w', 'com.example.tag', 'red', f); sh('/bin/chmod', '+a', 'everyone allow read', f) }
  const all = () => files.map(f => fs.existsSync(f) ? everything(f) : null), was = all(), look = when => check(l, cwd, text => bad(`${when}: ${text}`), { env, codex: hasCodex }), before = await look('before')
  const { out, err } = await run(l, cwd, env, 'node', '--input-type=module', '-e', TOGGLE, JSON.stringify({ action, scope, who, folder }), JSON.stringify(cwd))
  if (!out) return bad(`crashed: ${err.slice(0, 500)}`)
  const { plan, r } = JSON.parse(out), clean = () => { const left = leftovers(l.home, l.tmp, l.repo); if (left.length) bad(`left behind: ${left}`) }
  if (no) {
    if (plan.ok || !no.test(plan.why)) bad(plan.ok ? 'was not refused' : `refused for another reason: ${plan.why}`)
    assert.deepEqual(all(), was); clean()
    return `refused: ${plan.why?.replaceAll(l.root, '')}`
  }
  if (!r?.ok) return bad(`${plan.why || r?.why || 'moved'}`)
  if (note && !plan.notes.some(n => n.kind === note)) bad(`no word about ${note}: ${plan.notes.map(n => n.kind)}`)
  // What the agents themselves say: the skills that were meant have changed, and no other one has.
  const after = await look('after'), codexMoved = new Set(plan.changes.filter(c => c.via === 'codex-skill').map(c => fs.realpathSync(c.skill))), claudeMoved = plan.changes.some(c => c.via === 'json')
  if (who !== 'codex' && !claudeMoved && name !== 'case' || who !== 'claude-code' && hasCodex && !codexMoved.size) bad('not everything that was asked for is in the plan')
  for (const n of new Set([...before.claude, ...after.claude])) if (n !== folder && before.claude.has(n) !== after.claude.has(n)) bad(`Claude Code: ${n} changed too`)
  if (claudeMoved && (after.claude.has(folder) !== (action === 'on') || before.claude.has(folder) === after.claude.has(folder))) bad(`Claude Code ${after.claude.has(folder) ? 'has' : 'does not have'} ${folder}`)
  if (!claudeMoved && before.claude.has(folder) !== after.claude.has(folder)) bad('Claude Code changed, and was not meant to')
  for (const [md, state] of before.codex) if (after.codex.get(md) !== (codexMoved.has(md) ? action : state) || codexMoved.has(md) && state === action) bad(`Codex: ${path.relative(l.root, md)} went from ${state} to ${after.codex.get(md)}`)
  all().forEach((f, i) => was[i] && f && assert.deepEqual({ ...f, bytes: 0 }, { ...was[i], bytes: 0 }))
  const edits = later ? Object.entries(LATER(l)).filter(([f]) => plan.changes.some(c => c.file === f)) : []
  for (const [f, [from, to]] of edits) { const text = fs.readFileSync(f, 'utf8'); assert.ok(text.includes(from), f); fs.writeFileSync(f, text.replace(from, to)) }
  const undo = await runFor(60000, l, cwd, env, 'node', '--input-type=module', '-e', DRIVER, 'undo', r.id), back = JSON.parse(undo.out || '{}')
  if (!back.ok) return bad(`undo: ${back.why || undo.err.slice(0, 300)}`)
  clean()
  const end = await look('undone')
  assert.deepEqual([[...end.claude].sort(), [...end.codex].sort()], [[...before.claude].sort(), [...before.codex].sort()])
  // Every byte, mode, attribute and access rule. With an edit made since: the same, with that edit in it.
  assert.deepEqual(all(), was.map((f, i) => { const edit = edits.find(([file]) => file === files[i]); return edit ? { ...f, bytes: f.bytes.replace(...edit[1]) } : f }))
  if (later && edits.length !== new Set(plan.changes.map(c => c.file)).size) bad('not every file was edited')
  return `${plan.changes.length} change${plan.changes.length > 1 ? 's' : ''}${later ? ', undone around later edits' : ''}`
}

// ---- the same with OpenCode, whose settings have a comment and a key of a provider ----
const openCodeDir = l => path.join(l.home, '.config/opencode'), CORE = l => `"model": "lab/lab",
  "provider": { "lab": { "npm": "@ai-sdk/openai-compatible", "options": { "baseURL": "${MODEL}/v1", "apiKey": "${path.basename(l.root)}" }, "models": { "lab": {} } } }`
const conf = (more = '', name = 'opencode.json') => l => write(path.join(openCodeDir(l), name), `{\n  ${CORE(l)}${more && `,\n  ${more}`}\n}\n`), inRepo = text => l => write(path.join(l.repo, 'opencode.json'), text)
const DENY = '"permission": { "skill": { "alpha": "deny" } }', rules = (...all) => `"permissions": [${all.map(([resource, effect]) => `{ "action": "skill", "resource": "${resource}", "effect": "${effect}" }`).join(', ')}]`
// name: { set, folder, scope, who, action, no, note } as in TOGGLED; file: the one that has to change (default opencode.json); via: how
const OPENCODE = {
  plain: { set: conf() },
  'all-tools': { who: 'all', set: conf() },
  on: { action: 'on', set: conf(DENY) },
  'jsonc-comment': { file: 'opencode.jsonc', set: conf('// mine\n  "permission": { "bash": "allow", }, // and mine', 'opencode.jsonc') },
  'two-files': { file: 'opencode.jsonc', set: l => { conf()(l); write(path.join(openCodeDir(l), 'opencode.jsonc'), '{\n  // mine\n}\n') } },
  text: { set: conf('"permission": { "skill": "allow" }') },
  'text-on': { action: 'on', set: conf('"permission": { "skill": "deny" }') },
  'pattern-on': { action: 'on', set: conf('"permission": { "skill": { "al*": "deny" } }') },
  ask: { note: 'opencode-value-lost', set: conf('"permission": { "skill": { "alpha": "ask" } }') },
  rule: { via: 'opencode-rule', set: conf(rules(['beta', 'allow'])) },
  'rule-on': { via: 'opencode-rule', action: 'on', set: conf(rules(['alpha', 'deny'], ['beta', 'allow'])) },
  'rule-pattern-on': { via: 'opencode-rule', action: 'on', set: conf(rules(['*', 'deny'])) },
  'claude-folder': { folder: 'solo', set: conf() },
  'project-stronger': { no: /is stronger, and has this skill on/, set: l => { conf()(l); inRepo('{ "permission": { "skill": { "alpha": "allow" } } }')(l) } },
  'project-says-off': { action: 'on', no: /is stronger, and has this skill off/, set: l => { conf()(l); inRepo(`{ ${DENY} }`)(l) } },
  'project-scope': { folder: 'rskill', scope: 'repo', no: /everyone in the project shares/, set: l => { conf()(l); inRepo('{}')(l) } },
  'project-all-tools': { folder: 'rskill', scope: 'repo', who: 'all', note: 'opencode-project', stays: true, set: l => { conf()(l); inRepo('{}')(l) } },
}
async function openCodeToggles(l, bad, name) {
  const { set, folder = 'alpha', scope = 'user', who = 'opencode', action = 'off', no, note, stays, file = 'opencode.json', via = 'json' } = OPENCODE[name]
  set(l)
  const target = path.join(openCodeDir(l), file), files = ['opencode.json', 'opencode.jsonc'].map(n => path.join(openCodeDir(l), n)).concat(path.join(l.repo, 'opencode.json'), l.user, configOf(l)), all = () => files.map(f => fs.existsSync(f) ? everything(f) : null)
  for (const f of files.filter(fs.existsSync)) { fs.chmodSync(f, 0o640); sh('/usr/bin/xattr', '-w', 'com.example.tag', 'red', f) }
  const skillFiles = () => fingerprint(...['.agents', '.claude/skills'].map(d => path.join(l.home, d)), path.join(l.repo, '.agents'), path.join(l.repo, '.claude/skills')), was = all(), wasSkills = skillFiles(), before = await openCodeSkills(l, l.repo), clean = () => { const left = leftovers(l.home, l.tmp, l.repo); if (left.length) bad(`left behind: ${left}`) }
  if (!no && !stays && before.has(folder) === (action === 'on')) return bad('the setup is wrong')
  assert.deepEqual(all(), was, 'OpenCode changed its own settings')
  const { out, err } = await run(l, l.repo, {}, 'node', '--input-type=module', '-e', TOGGLE, JSON.stringify({ action, scope, who, folder }), JSON.stringify(l.repo))
  if (!out) return bad(`crashed: ${err.slice(0, 500)}`)
  const { plan, r } = JSON.parse(out)
  if (no) {
    if (plan.ok || !no.test(plan.why)) bad(plan.ok ? 'was not refused' : `refused for another reason: ${plan.why}`)
    assert.deepEqual(all(), was); clean()
    return `refused: ${plan.why?.replaceAll(l.root, '')}`
  }
  if (!r?.ok) return bad(plan.why || r?.why || 'moved')
  if (note && !plan.notes.some(n => n.kind === note)) bad(`no word about ${note}: ${plan.notes.map(n => n.kind)}`)
  const own = plan.changes.filter(c => c.agent === 'opencode'), after = await openCodeSkills(l, l.repo)
  if (own.length !== (stays ? 0 : 1) || own.some(c => c.file !== target || c.via !== via)) bad(`changed in another way: ${own.map(c => `${c.via} ${c.file}`)}`)
  if (after.has(folder) !== (stays || action === 'on')) bad(`OpenCode ${after.has(folder) ? 'has' : 'does not have'} ${folder}`)
  if (!name.includes('pattern') && name !== 'text-on') for (const n of new Set([...before, ...after])) if (n !== folder && before.has(n) !== after.has(n)) bad(`OpenCode: ${n} changed too`)
  if (skillFiles() !== wasSkills) bad('a skill folder was touched')
  if (was[files.indexOf(target)]?.bytes.includes('// mine') && !fs.readFileSync(target, 'utf8').includes('// mine')) bad('a comment was lost')
  const undo = JSON.parse((await run(l, l.repo, {}, 'node', '--input-type=module', '-e', DRIVER, 'undo', r.id)).out || '{}')
  if (!undo.ok) return bad(`undo: ${undo.why}`)
  assert.deepEqual(all(), was); clean()
  assert.deepEqual([...await openCodeSkills(l, l.repo)].sort(), [...before].sort())
  return `${plan.changes.length} change${plan.changes.length > 1 ? 's' : ''}`
}

// ---- deleting: the same, and everything that was moved has to come back as the very same files ----
const CC = { who: 'claude-code' }, CX = { who: 'codex' }, IN_REPO = { scope: 'repo' }, homeSkill = (l, at) => skill(path.join(l.home, at)), homeLink = (l, target, at) => link(target.startsWith('.') ? target : path.join(l.home, target), path.join(l.home, at))
/** What a skill folder can hold that a copy would lose: modes, times, attributes, access rules, a read-only folder, two names of one file, a pipe, a link. */
function rich(dir) {
  write(path.join(dir, 'scripts/run.sh'), '#!/bin/sh\n'); write(path.join(dir, 'fixed/note.txt'), 'x'); fs.linkSync(path.join(dir, 'fixed/note.txt'), path.join(dir, 'second-name.txt')); fs.symlinkSync('scripts/run.sh', path.join(dir, 'go')); sh('/usr/bin/mkfifo', path.join(dir, 'pipe'))
  sh('/usr/bin/xattr', '-w', 'com.example.tag', 'red', path.join(dir, 'SKILL.md')); sh('/usr/bin/xattr', '-w', 'com.example.tag', 'blue', dir); sh('/bin/chmod', '+a', 'everyone allow read', path.join(dir, 'scripts/run.sh'))
  fs.chmodSync(path.join(dir, 'scripts/run.sh'), 0o751); fs.chmodSync(path.join(dir, 'fixed/note.txt'), 0o400); fs.chmodSync(path.join(dir, 'fixed'), 0o555)
  for (const f of ['scripts/run.sh', 'scripts', '.']) fs.utimesSync(path.join(dir, f), 1e9, 1e9)
}
const TREE_ONLY = f => !/(^|\/)(\.git|\.system|\.mamemop-backups)(\/|$)/.test(f)
/** path to everything about it, for all skills, links and commands. The times of the folders that something was taken out of are not the user's. */
function whole(l) {
  const roots = ['.agents', '.claude/skills', '.claude/commands', '.codex/skills', 'dot', '.pi', '.cursor', '.config/opencode', '.gemini'].map(d => path.join(l.home, d)).concat(l.repo, path.join(l.root, 'wt')).filter(fs.existsSync), all = {}
  for (const root of roots) {
    const inside = ['.', ...fs.readdirSync(root, { recursive: true })].filter(TREE_ONLY).sort()
    for (const f of inside) {
      const at = path.join(root, f), s = fs.lstatSync(at, { bigint: true })
      all[at] = [s.ino, s.mode, s.nlink, s.isDirectory() ? '' : s.size, s.mtimeNs, s.isSymbolicLink() ? fs.readlinkSync(at) : s.isFile() ? crypto.createHash('sha1').update(fs.readFileSync(at)).digest('hex') : ''].join(' ')
    }
    all[`${root}: attributes and access rules`] = sh('/usr/bin/xattr', '-slx', ...inside.map(f => path.join(root, f)).filter(f => !fs.lstatSync(f).isFIFO())) + sh('/bin/ls', '-leR', root).split('\n').map(line => line.replace(/^(\S{10}\S*)\s.*\s(\S+)$/, '$1 $2')).filter(line => /^ \d+: |^\S{10}\S* /.test(line)).join('\n')
  }
  return all
}
const NO = /this would stop working: .*You can turn it off instead/
// As in TOGGLED, and: keeps: agents that still have a skill with this name afterwards; note: one or more; command: a command takes over the name;
// meddle: what somebody does before the undo, gives what puts it right again; set may give free, which is called at the end
const DELETED = {}
for (const scope of ['user', 'repo']) for (const who of ['all', 'claude-code', 'codex']) DELETED[`${scope}-${who}`] = { folder: scope === 'user' ? 'cp' : 'rskill', scope, who, set(l) {
  const base = scope === 'user' ? l.home : l.repo, dirs = ['.claude', '.agents'].map(d => path.join(base, d, 'skills', this.folder))
  for (const dir of dirs) { if (scope === 'user') skill(dir); rich(dir) }
  settings(scope === 'user' ? l.user : l.local, { [this.folder]: 'off', beta: 'name-only' }); l.rule(`path = "${path.join(dirs[1], 'SKILL.md')}"`); l.rule(`path = "${l.md('beta')}"`)
} }
const chain = l => { homeSkill(l, 'dot/x-ch'); homeLink(l, 'dot/x-ch', '.agents/skills/x-ch'); homeLink(l, '../../.agents/skills/x-ch', '.claude/skills/x-ch') }, parentlink = l => { fs.rmSync(path.join(l.home, '.claude/skills'), { recursive: true }); homeLink(l, '../.agents/skills', '.claude/skills') }
const aside = (from, then = () => () => {}) => { fs.renameSync(from, `${from}.aside`); const undo = then(); return () => { undo(); fs.renameSync(`${from}.aside`, from) } }
Object.assign(DELETED, {
  linked: { set: l => rich(path.dirname(l.md('alpha'))) },
  'linked-claude-code': { ...CC, note: ['link-only', 'stays'], set: () => {} },
  'linked-codex': { ...CX, no: NO, set: () => {} },
  chain: { folder: 'x-ch', note: 'link-only', set: chain },
  'chain-codex': { folder: 'x-ch', ...CX, no: NO, set: chain },
  difname: { folder: 'x-bar', no: NO, set: l => { homeSkill(l, '.agents/skills/x-bar'); homeLink(l, '../../.agents/skills/x-bar', '.claude/skills/x-foo') } },
  repo2user: { folder: 'x-u', ...CX, no: NO, set: l => { homeSkill(l, '.agents/skills/x-u'); link(path.join(l.home, '.agents/skills/x-u'), path.join(l.repo, '.claude/skills/x-u')) } },
  user2repo: { folder: 'x-r', ...CC, ...IN_REPO, no: NO, set: l => { skill(path.join(l.repo, '.claude/skills/x-r')); link(path.join(l.repo, '.claude/skills/x-r'), path.join(l.home, '.claude/skills/x-r')) } },
  repodir: { folder: 'solo', ...CC, ...IN_REPO, no: /is there for all projects/, set: l => { fs.rmSync(path.join(l.repo, '.claude/skills'), { recursive: true }); link(path.join(l.home, '.claude/skills'), path.join(l.repo, '.claude/skills')) } },
  homerepo: { ...IN_REPO, no: /is your home folder/, set: l => { git(l.home, 'init', '-q'); return { cwd: l.home } } },
  gstack: { folder: 'x-pack', ...CC, no: NO, set: l => { homeSkill(l, '.claude/skills/x-pack'); homeSkill(l, '.claude/skills/x-pack/x-inner'); link(path.join(l.home, '.claude/skills/x-pack/x-inner/SKILL.md'), path.join(l.home, '.claude/skills/x-inner/SKILL.md')) } },
  nested: { folder: 'x-pack', ...CC, note: 'inside', set: l => { homeSkill(l, '.claude/skills/x-pack'); homeSkill(l, '.claude/skills/x-pack/deep/x-inner') } },
  parentlink: { set: parentlink },
  'parentlink-codex': { ...CX, no: NO, set: parentlink },
  dotfiles: { folder: 'b', ...CC, ...IN_REPO, no: /is really .*You can turn it off instead/, set: l => { homeSkill(l, 'dot/skills/b'); const cwd = path.join(l.repo, 'sub'); link(path.join(l.home, 'dot/skills'), path.join(cwd, '.claude/skills')); return { cwd } } },
  'shared-link': { folder: 'rskill', ...CC, ...IN_REPO, note: 'setting-stays', set: l => { const cwd = path.join(l.repo, 'sub'), file = path.join(cwd, '.claude/settings.json'); settings(file, { rskill: 'off' }); link(file, l.local); return { cwd } } },
  'codexcopy-delete': { set: l => homeSkill(l, '.codex/skills/alpha') },
  codexlink: { folder: 'cxonly', set: SHAPES.codexlink },
  'codexlink-codex': { folder: 'cxonly', ...CX, no: NO, set: SHAPES.codexlink },
  otheragents: { folder: 'beta', note: 'breaks', set: l => ['.pi/agent', '.cursor', '.config/opencode', '.gemini/config'].forEach(d => link(path.join(l.home, '.agents/skills/beta'), path.join(l.home, d, 'skills/beta'))) },
  case: { folder: 'x-gamma', note: 'not-there', set: TOGGLED.case.set },
  twin: { folder: 'solo', ...CC, note: ['stays', 'setting-kept'], set: l => { skill(path.join(l.repo, '.claude/skills/solo')); settings(l.user, { solo: 'off' }) } },
  'del-user-twin': { folder: 'solo', ...CC, keeps: true, note: 'stays', set: l => skill(path.join(l.repo, '.claude/skills/solo')) },
  'del-repo-twin': { folder: 'solo', ...CC, ...IN_REPO, keeps: true, note: 'stays', set: l => skill(path.join(l.repo, '.claude/skills/solo')) },
  cwd: { folder: 'rskill', ...CC, ...IN_REPO, no: /mamemop was started in/, set: l => { const cwd = path.join(l.repo, '.claude/skills/rskill/scripts'); fs.mkdirSync(cwd); return { cwd } } },
  uchg: { folder: 'solo', ...CC, no: /locked|cannot be opened or changed/, set: l => { const dir = path.join(l.home, '.claude/skills/solo'); sh('/usr/bin/chflags', 'uchg', dir); return { free: () => sh('/usr/bin/chflags', 'nouchg', dir) } } },
  'uchg-settings': { folder: 'solo', ...CC, no: /locked/, set: l => { settings(l.user, { solo: 'off' }); sh('/usr/bin/chflags', 'uchg', l.user); return { free: () => sh('/usr/bin/chflags', 'nouchg', l.user) } } },
  backupgone: { folder: 'solo', ...CC, set: () => {}, meddle: (l, record) => aside(path.join(record, 'data', fs.readdirSync(path.join(record, 'data')).find(n => n.startsWith('tree-')))) },
  parentswap: { folder: 'solo', ...CC, set: () => {}, meddle: l => aside(path.join(l.home, '.claude/skills'), () => { const at = path.join(l.home, '.claude/skills'); fs.mkdirSync(path.join(l.root, 'else')); fs.symlinkSync(path.join(l.root, 'else'), at); return () => { assert.deepEqual(fs.readdirSync(at), []); fs.unlinkSync(at) } }) },
  parentro: { folder: 'solo', ...CC, set: () => {}, meddle: l => { const at = path.join(l.home, '.claude/skills'), { mode } = fs.statSync(at); fs.chmodSync(at, 0o555); return () => fs.chmodSync(at, mode) } },
  parentmoved: { folder: 'solo', ...CC, set: () => {}, meddle: l => aside(path.join(l.home, '.claude/skills'), () => { const at = path.join(l.home, '.claude/skills'); fs.symlinkSync('skills.aside', at); return () => fs.unlinkSync(at) }) },
  reinstalled: { folder: 'solo', ...CC, set: () => {}, meddle: l => { const at = path.join(l.home, '.claude/skills/solo'); skill(at); return () => fs.rmSync(at, { recursive: true }) } },
  'link-delete': { folder: 'skill-l', set: SHAPES['link-on'] },
  'command-twin': { folder: 'solo', ...CC, note: 'command-runs', command: true, set: l => write(path.join(l.home, '.claude/commands/solo.md'), 'FROM-COMMAND\n') },
  'quote-delete': { folder: 'x-q"u', ...CX, set: l => { const dir = path.join(l.home, '.agents/skills/x-q"u'); skill(dir); l.rule(`path = '${dir}/SKILL.md'`) } },
  'tilde-delete': { folder: 'beta', note: 'rule-stays', set: l => l.rule('path = "~/.agents/skills/beta/SKILL.md"') },
  'empty-delete': { set: SHAPES.empty },
  ctor: { folder: 'constructor', ...CC, set: SHAPES['ctor-off'] },
  'no-codex': { set: SHAPES['no-codex'] },
  'codex-home': { folder: 'moved', ...CX, set: SHAPES['codex-home'] },
  'claude-config-dir': { folder: 'quiet', ...CC, set: SHAPES['claude-config-dir'] },
  worktree: { folder: 'rskill', ...IN_REPO, note: ['one-worktree', 'stays'], set: l => { l.worktree() } },
  // Git has nothing to say about it once it is undone
  tracked: { folder: 'rskill', ...IN_REPO, tracked: true, set: l => { for (const d of ['.claude', '.agents']) write(path.join(l.repo, d, 'skills/rskill/scripts/run.sh'), '#!/bin/sh\n'); fs.chmodSync(path.join(l.repo, '.claude/skills/rskill/scripts/run.sh'), 0o755); git(l.repo, 'add', '-A'); git(l.repo, 'commit', '-qm', 'x') } },
  // The project is on another volume than HOME, where the undo copy is. A move is not possible, and a copy would lose things.
  'other-volume': { folder: 'rskill', ...IN_REPO, no: /another disk|other disk|another volume/, set(l) {
    const image = path.join(LAB, 'other.dmg'), disk = path.join(LAB, 'other-disk'); fs.mkdirSync(disk)
    sh('/usr/bin/hdiutil', 'create', '-size', '8m', '-fs', 'HFS+', '-volname', 'mmother', '-quiet', image); sh('/usr/bin/hdiutil', 'attach', image, '-mountpoint', disk, '-nobrowse', '-quiet')
    const free = () => {
      try { sh('/usr/bin/hdiutil', 'detach', disk, '-quiet') } catch { sh('/usr/bin/hdiutil', 'detach', disk, '-force', '-quiet') }
      assert.ok(!sh('/usr/bin/hdiutil', 'info').includes(image) && !sh('/sbin/mount').includes(disk), 'the disk image is still attached'); fs.rmSync(image)
    }
    try { fs.cpSync(l.repo, path.join(disk, 'repo'), { recursive: true }); assert.notEqual(fs.statSync(disk).dev, fs.statSync(l.home).dev); l.repo = path.join(disk, 'repo'); l.local = path.join(l.repo, '.claude/settings.local.json'); l.shared = path.join(l.repo, '.claude/settings.json') } catch (err) { free(); throw err }
    return { free }
  } },
})
async function deletes(l, bad, name) {
  const shape = DELETED[name], { folder = 'alpha', scope = 'user', who = 'all', no, note = [], keeps, command, meddle, tracked } = shape, more = shape.set(l) || {}
  try {
    const cwd = more.cwd || l.repo, env = more.env || {}, hasCodex = more.codex !== false, wt = path.join(l.root, 'wt')
    const files = [path.join(env.CLAUDE_CONFIG_DIR || path.join(l.home, '.claude'), 'settings.json'), path.join(env.CODEX_HOME || path.join(l.home, '.codex'), 'config.toml'), l.shared, l.local]
    for (const f of tracked || no ? [] : files.filter(fs.existsSync)) { fs.chmodSync(f, 0o640); sh('/usr/bin/xattr', '-w', 'com.example.tag', 'red', f); sh('/bin/chmod', '+a', 'everyone allow read', f) }
    const set = () => files.map(f => fs.existsSync(f) ? everything(f) : null), status = () => tracked ? sh('git', '-C', l.repo, 'status', '--porcelain') : '', every = () => fingerprint(l.home, l.repo, wt)
    const look = when => check(l, cwd, text => bad(`${when}: ${text}`), { env, codex: hasCodex }), before = await look('before'), gitBefore = status()
    if (gitBefore) bad(`the setup is wrong: ${gitBefore}`)
    const was = [whole(l), set(), every()], real = f => { try { return fs.realpathSync(f) } catch { return null } }
    const mds = [path.join(l.home, '.agents/skills'), path.join(l.home, '.codex/skills'), path.join(env.CODEX_HOME || l.home, 'skills'), path.join(l.repo, '.agents/skills')].filter(dir => dir.startsWith(l.repo) === (scope === 'repo')).map(dir => real(path.join(dir, folder, 'SKILL.md')))
    const { out, err } = await run(l, cwd, env, 'node', '--input-type=module', '-e', TOGGLE, JSON.stringify({ action: 'delete', scope, who, folder }), JSON.stringify(cwd))
    if (!out) return bad(`crashed: ${err.slice(0, 500)}`)
    const { plan, r } = JSON.parse(out), clean = () => { const left = leftovers(l.home, l.tmp, l.repo); if (left.length) bad(`left behind: ${left}`) }
    if (no) {
      if (plan.ok || !no.test(plan.why)) bad(plan.ok ? 'was not refused' : `refused for another reason: ${plan.why}`)
      assert.deepEqual([whole(l), set(), every()], was); clean(); await look('refused')
      return `refused: ${plan.why?.replaceAll(l.root, '').replaceAll(LAB, '')}`
    }
    if (!r?.ok) return bad(`${plan.why || r?.why || 'moved'}`)
    for (const kind of [note].flat()) if (!plan.notes.some(n => n.kind === kind)) bad(`no word about ${kind}: ${plan.notes.map(n => n.kind)}`)
    // Only what was meant is gone, in the lists of the agents themselves
    const moved = plan.changes.filter(c => c.via === 'tree').map(c => c.from), after = await look('after'), sorted = x => [...x].sort()
    if (!moved.length || moved.some(p => fs.lstatSync(p, { throwIfNoEntry: false }))) bad(`still there: ${moved}`)
    if (!command) assert.deepEqual(sorted(after.claude), sorted(before.claude).filter(n => who === 'codex' || keeps || n !== folder))
    assert.deepEqual(sorted(after.codex), sorted(before.codex).filter(([md]) => who === 'claude-code' || !mds.includes(md)))
    if (tracked && !status()) bad('Git did not see the delete')
    if (meddle) {
      const record = path.join(l.home, '.mamemop-backups', path.basename(r.id)), right = meddle(l, record), now = every(), no = await engine(l, 'undo', r.id)
      if (no.ok || !no.why) bad('the undo was not refused')
      if (every() !== now) bad('the refused undo changed something')
      right()
    }
    const undo = await run(l, cwd, env, 'node', '--input-type=module', '-e', DRIVER, 'undo', r.id), back = JSON.parse(undo.out || '{}')
    if (!back.ok) return bad(`undo: ${back.why || undo.err.slice(0, 300)}`)
    clean()
    // Settings are saved as new files, as every change does it: everything() has compared them. A folder that something was taken out of has another time.
    const parents = [...moved, ...files].flatMap(p => [path.dirname(p), real(path.dirname(p))]), strip = (all, list) => Object.fromEntries(Object.entries(all).filter(([p]) => !files.includes(p)).map(([p, v]) => [p, list.includes(p) ? v.split(' ').filter((_, i) => i !== 4).join(' ') : v]))
    assert.deepEqual([strip(whole(l), parents), set()], [strip(was[0], parents), was[1]])
    if (status() !== gitBefore) bad(`Git: ${status()}`)
    const end = await look('undone')
    assert.deepEqual([sorted(end.claude), sorted(end.codex)], [sorted(before.claude), sorted(before.codex)])
    return `${moved.length} moved${plan.changes.length > moved.length ? `, ${plan.changes.length - moved.length} settings` : ''}${meddle ? ', undone once it was possible again' : ''}${tracked ? ', git status is empty again' : ''}`
  } finally { more.free?.(); for (const f of fs.existsSync(l.root) ? fs.readdirSync(l.root, { recursive: true }) : []) if (path.basename(f) === 'fixed') fs.chmodSync(path.join(l.root, f), 0o755) }
}

async function fuzz() {
  const parts = [['claude', 1, 1000], ['claude', 1001, 2000], ...Array.from({ length: 6 }, (_, i) => ['both', Math.floor(i * 400 / 6) + 1, Math.floor((i + 1) * 400 / 6)])], l = lab('fuzz')
  let seen = 0
  const queue = [...parts], work = async () => {
    for (let next; (next = queue.shift());) {
      const [kind, from, to] = next, { code, out } = await runFor(1.8e6, l, l.repo, { MAMEMOP_FUZZ: `${kind}:${from}-${to}` }, 'node', '--test', path.join(REPO, 'test/changes.test.mjs'))
      if (code !== 0 || !out.includes(`${to - from + 1} random orders`)) problems.push(`${kind} ${from}-${to}: ${out.slice(0, 3000)}`); else seen += to - from + 1
      console.log(`${code ? 'FAIL' : 'ok  '} ${kind}, seeds ${from} to ${to}`)
    }
  }
  await Promise.all(Array.from({ length: 4 }, work))
  if (leftovers(l.tmp).length) problems.push(`left behind: ${leftovers(l.tmp)}`)
  return `${seen} of 2400 random orders without a violation`
}

/** Leaves 0 to 140 KB on a small disk image that holds HOME, and then changes and undoes. */
async function full() {
  const image = path.join(LAB, 'full.dmg'), disk = path.join(LAB, 'disk'), filler = path.join(disk, 'filler'), l = lab('full'), counts = { ok: 0, refused: 0 }
  fs.mkdirSync(disk)
  sh('/usr/bin/hdiutil', 'create', '-size', '8m', '-fs', 'HFS+', '-volname', 'mmfull', '-quiet', image); sh('/usr/bin/hdiutil', 'attach', image, '-mountpoint', disk, '-nobrowse', '-quiet')
  try {
    const home = path.join(disk, 'home'), on = { ...l, home, user: path.join(home, '.claude/settings.json') }
    const all = () => fs.readdirSync(home, { recursive: true }).sort().map(f => { const at = path.join(home, f), s = fs.lstatSync(at); return `${f} ${s.mode} ${s.isSymbolicLink() ? fs.readlinkSync(at) : s.isFile() ? crypto.createHash('sha1').update(fs.readFileSync(at)).digest('hex') : ''}` }).filter(f => !f.startsWith('.mamemop-backups'))
    const fill = free => { const fd = fs.openSync(filler, 'w'); for (const size of [65536, 4096, 512]) try { for (;;) fs.writeSync(fd, Buffer.alloc(size, 1)) } catch {} fs.closeSync(fd); fs.truncateSync(filler, Math.max(0, fs.statSync(filler).size - free * 1024)) }
    for (const verb of ['apply', 'undo']) for (let free = 0; free <= 140; free += 4) {
      fs.rmSync(home, { recursive: true, force: true }); fs.cpSync(l.home, home, { recursive: true, verbatimSymlinks: true })
      write(on.user, JSON.stringify({ model: 'sonnet', pad: 'x'.repeat(30000) }, null, 2)); write(path.join(home, '.agents/skills/beta/big.txt'), 'x'.repeat(20000))
      const changes = [claudeChange(on, 'solo', undefined, 'off'), { via: 'path', path: path.join(home, '.claude/skills/alpha'), after: { kind: 'absent' } }, { via: 'path', path: path.join(home, '.agents/skills/beta'), after: { kind: 'symlink', target: 'alpha' } }]
      const id = verb === 'undo' ? (await engine(on, 'apply', changes)).id : null, before = all()
      fill(free)
      const r = await engine(on, verb, id ?? changes), at = `${verb} with ${free} KB left`
      fs.rmSync(filler)
      if (r.ok) { counts.ok++; if (JSON.stringify(all()) === JSON.stringify(before)) problems.push(`${at}: nothing was changed`); continue }
      counts.refused++
      if (!/the disk is full/.test(r.why)) problems.push(`${at}: ${r.why}`)
      try { assert.deepEqual(all(), before) } catch (err) { problems.push(`${at}: refused, but files changed: ${err.message}`) }
      const left = leftovers(home).filter(n => verb === 'apply' || !n.startsWith(`.mamemop-backups/${id}`))
      if (left.length) problems.push(`${at}: left behind: ${left}`)
      if (verb === 'undo') { const again = await engine(on, 'undo', id); if (!again.ok) problems.push(`${at}: with room again, the undo says ${again.why}`) }
    }
  } finally { try { sh('/usr/bin/hdiutil', 'detach', disk, '-quiet') } catch { sh('/usr/bin/hdiutil', 'detach', disk, '-force', '-quiet') } }
  if (sh('/usr/bin/hdiutil', 'info').includes(LAB) || sh('/sbin/mount').includes(LAB)) problems.push('the disk image is still attached')
  if (!counts.refused || !counts.ok) problems.push('the sizes do not cover both a refusal and a success')
  return `full disk: ${counts.refused} refused with nothing changed, ${counts.ok} had room; the disk image is detached`
}

const TOGGLES = `const C = await import(${ENGINE}), { getJson } = await import(${JSON_EDIT}), fs = await import('node:fs'), [which, times, file, skill, cwd] = process.argv.slice(1)
  const count = { ok: 0, refused: 0, broken: [] }, isOff = () => fs.readFileSync(file, 'utf8').includes(JSON.stringify(skill) + '\\nenabled = false')
  for (let i = 0; i < +times; i++) {
    let change
    if (which === 'claude') { const before = getJson(fs.readFileSync(file, 'utf8'), ['skillOverrides', 'alpha']); change = { via: 'json', file, path: ['skillOverrides', 'alpha'], before, after: before === undefined ? 'off' : undefined } }
    else { const off = isOff(); change = { via: 'codex-skill', file, skill, before: !off, after: off, cwd } }
    const r = C.applyChanges({ label: 'race', changes: [change] })
    r.ok ? count.ok++ : count.refused++
    if (r.kept || !r.ok && !/just now|at the same moment|since the preview/.test(r.why)) count.broken.push(r.why)
    await new Promise(done => setTimeout(done, 2))
  }
  console.log(JSON.stringify(count))`
const SAVER = `const fs = require('fs'), [which, file, stop] = process.argv.slice(1); let i = 0
  ;(function save() {
    const text = fs.readFileSync(file, 'utf8')
    fs.writeFileSync(file + '.w', which === 'claude' ? text.replace(/\\n}\\n$/, ',\\n  "k' + i + '": 1\\n}\\n') : text + '# k' + i + '.\\n'); fs.renameSync(file + '.w', file); i++
    fs.existsSync(stop) ? console.log(i) : setTimeout(save, which === 'claude' ? Math.random() * 4 : 30 + Math.random() * 120)
  })()`
/** Another program reads the file, adds a line and saves it, over and over, much more often than any real one. How many of its saves does a change of ours swallow? */
async function race() {
  const said = []
  for (const [which, rounds, times] of [['claude', 5, 300], ['codex', 1, 40]]) {
    let saves = 0, lost = 0, ok = 0, refused = 0
    for (let round = 0; round < rounds; round++) {
      const l = lab(`race-${which}-${round}`), file = which === 'claude' ? l.user : configOf(l), stop = path.join(l.root, 'stop')
      if (which === 'claude') write(file, '{\n  "model": "sonnet"\n}\n')
      const saver = run(l, l.repo, {}, 'node', '-e', SAVER, which, file, stop)
      await new Promise(done => setTimeout(done, 150))
      const { out, err } = await run(l, l.repo, {}, 'node', '--input-type=module', '-e', TOGGLES, which, String(times), file, l.md('alpha'), l.repo)
      write(stop, '')
      const n = +(await saver).out, text = fs.readFileSync(file, 'utf8'), count = out ? JSON.parse(out) : { ok: 0, refused: 0, broken: [err.slice(0, 500)] }
      if (which === 'claude') JSON.parse(text)
      saves += n; ok += count.ok; refused += count.refused
      for (let i = 0; i < n; i++) if (!text.includes(which === 'claude' ? `"k${i}"` : `# k${i}.`)) lost++
      problems.push(...count.broken.map(why => `${which}: ${why}`), ...leftovers(l.tmp, path.join(l.home, '.claude'), path.join(l.home, '.codex')).map(n => `${which}: left behind: ${n}`))
    }
    if (!saves || !ok || lost / saves > 3 / 617) problems.push(`${which}: too many saves were lost, or nothing happened`)
    said.push(`${which}: ${lost} of ${saves} saves from elsewhere lost, ${ok} changes made, ${refused} refused`)
  }
  return said.join('\n')
}

const started = Date.now(), only = arg('--only')
let summary = ''
try {
  const shapes = { state: SHAPES, toggle: TOGGLED, opencode: OPENCODE, delete: DELETED, write: WRITES }[CASE]
  if (shapes) {
    const queue = Object.keys(shapes).filter(name => !only || only.split(',').includes(name)), count = queue.length
    const work = async () => {
      for (let name; (name = queue.shift());) {
        const l = lab(name), found = []
        let note
        if (CASE === 'state') { const more = SHAPES[name](l) || {}; for (const cwd of [more.cwd || l.repo].flat()) await check(l, cwd, text => found.push(`${name} in ${path.relative(l.root, cwd)}: ${text}`), more) }
        else try { note = await ({ toggle: toggles, opencode: openCodeToggles, delete: deletes, write: writes }[CASE])(l, text => { found.push(`${name}: ${text}`) }, name) } catch (err) { found.push(`${name}: ${err.stack}`) }
        problems.push(...found)
        console.log(`${found.length ? 'FAIL' : 'ok  '} ${name}${note ? `, ${note}` : ''}${found.map(p => '\n     ' + p).join('')}`)
      }
    }
    await Promise.all(Array.from({ length: 4 }, work)) // the shapes share nothing
    summary = CASE === 'state' ? `${compared} answers compared with the agents, ${inTui} in the TUI, ${unknown} unknown because of a relative rule` : CASE === 'toggle' ? `${count} shapes turned on or off and undone, ${compared} answers compared with the agents` : CASE === 'opencode' ? `${count} shapes turned on or off and undone in OpenCode, or refused` : CASE === 'delete' ? `${count} shapes deleted and undone, or refused, ${compared} answers compared with the agents` : `${count} shapes changed by Codex itself and undone`
  } else summary = await { fuzz, full, race }[CASE]()
  let running = ''
  try { running = execFileSync('pgrep', ['-fl', `codex-app-child|app-server.*${path.basename(LAB)}`], { encoding: 'utf8' }) } catch {}
  if (running.includes(path.basename(LAB))) problems.push(`still running: ${running}`)
} finally {
  server.close()
  fs.rmSync(LAB, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}
if (!['state', 'toggle', 'opencode', 'delete', 'write'].includes(CASE)) for (const p of problems) console.log(`FAIL ${p}`)
console.log(`${summary}, ${problems.length} ${CASE === 'state' ? 'mismatches' : 'problems'}, ${Math.round((Date.now() - started) / 1000)} s`)
process.exit(problems.length ? 1 : 0)
