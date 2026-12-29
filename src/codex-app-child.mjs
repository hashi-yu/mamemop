// Started by codex-app.mjs as `node codex-app-child.mjs <codex> <cwd> <parent pid> <limit ms> [edit]`. Copies the Codex settings to a private folder,
// asks `codex app-server` there for its skills, removes everything, and prints one JSON line.
// With `edit`, the text of config.toml and the skills to turn on or off come from stdin, and the answer has the new text and the skills before and after.
// With `each` in it, only those that Codex lists and that are not as wanted already are turned.
// It also ends, and cleans up, when the limit is over, when it gets a signal, and when its parent is gone.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { spawn } from 'node:child_process'
import { codexHome } from './config-roots.mjs'
import { isBlockedCredentialFile } from './redact.mjs'

const [, , command, cwd, parent, limit, mode] = process.argv
const job = mode === 'edit' ? JSON.parse(fs.readFileSync(0, 'utf8')) : null
let dir = null, codex = null, answer = null

function removeCopy() {
  if (dir) try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }) } catch {}
  process.stdout.write(JSON.stringify(answer) + '\n', () => process.exit(0))
}
function finish(result) {
  if (answer) return
  answer = result
  if (!codex?.pid) return removeCopy()
  try { process.kill(-codex.pid, 'SIGKILL') } catch {} // its whole group: `codex` can be a script that started the real one
  if (codex.exitCode !== null || codex.signalCode !== null) return removeCopy()
  codex.once('exit', removeCopy)
}
const realOf = p => { try { return fs.realpathSync(p) } catch { return p } }
const fail = why => finish({ ok: false, why })

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => fail('it was stopped'))
process.on('uncaughtException', () => fail('Codex could not be asked'))
process.stdout.on('error', () => process.exit(1)) // nobody is listening, and the copy is already gone
setTimeout(() => fail(`no answer within ${limit / 1000} seconds`), Math.max(0, limit - process.uptime() * 1000))
setInterval(() => { if (process.ppid !== Number(parent)) fail('it was stopped') }, 100)

/** Only the settings and the skills. Never auth.json or any other credential. */
function copySettings(from) {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mamemop-codex-${process.pid}-`))) // 0700. The number tells a later mamemop whether anyone still needs it
  const config = path.join(from, 'config.toml')
  if (job) fs.writeFileSync(path.join(dir, 'config.toml'), job.text, { mode: 0o600 })
  else if (fs.existsSync(config)) {
    if (isBlockedCredentialFile(config) || !fs.statSync(config).isFile()) throw new Error('not a settings file')
    fs.writeFileSync(path.join(dir, 'config.toml'), fs.readFileSync(config), { mode: 0o600 })
  }
  fs.mkdirSync(path.join(dir, 'skills'))
  let names = []
  try { names = fs.readdirSync(path.join(from, 'skills')) } catch {}
  // .system holds the skills that come with Codex. Codex rewrites it, and through a link that would be the real one.
  for (const name of names) if (name !== '.system') fs.symlinkSync(path.join(from, 'skills', name), path.join(dir, 'skills', name))
}

function ask() {
  const env = { ...process.env, CODEX_HOME: dir } // HOME stays: version managers find the real codex through it
  delete env.CODEX_SQLITE_HOME
  // Settings can send the database and the logs elsewhere. These keep them in the copy.
  const own = ['-c', `sqlite_home=${JSON.stringify(dir)}`, '-c', `log_dir=${JSON.stringify(path.join(dir, 'log'))}`]
  codex = spawn(command, ['app-server', '--disable', 'plugins', ...own], { cwd: dir, env, stdio: ['pipe', 'pipe', 'ignore'], detached: true })
  codex.on('error', () => fail('Codex could not be started'))
  codex.on('exit', () => fail('Codex stopped early'))
  codex.stdin.on('error', () => {})
  const send = message => codex.stdin.write(JSON.stringify(message) + '\n')
  const list = id => send({ id, method: 'skills/list', params: { cwds: [cwd], forceReload: true } })
  let edits = job?.edits ?? [], last = edits.length + 3 // 2 lists, 3 and on edit, and the last one lists again
  let before = null
  readline.createInterface({ input: codex.stdout }).on('line', line => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message?.id === 1 && message.result) {
      send({ method: 'initialized' })
      return list(2)
    }
    if (!Number.isInteger(message?.id) || message.id < 1 || message.id > last) return
    if (message.id < 3 || message.id === last) {
      const found = read(message)
      if (job?.each && found.ok && message.id === 2) {
        const now = new Map(found.skills.map(s => [realOf(s.path), s.enabled]))
        edits = edits.filter(e => now.get(realOf(e.skill)) === !e.enabled); last = edits.length + 3
      }
      if (!job || !found.ok) return finish(found)
      if (message.id === last || !edits.length) return finish({ ok: true, text: fs.readFileSync(path.join(dir, 'config.toml'), 'utf8'), before: before ?? found.skills, after: found.skills })
      before = found.skills
    } else if (message.error) return fail('Codex could not change its settings')
    const next = edits[message.id - 2]
    next ? send({ id: message.id + 1, method: 'skills/config/write', params: { path: next.skill, enabled: next.enabled } }) : list(last)
  })
  send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'mamemop', version: '1' } } })
}

// What Codex says about an error can quote the settings, so it is never passed on.
function read({ result, error }) {
  const here = result?.data?.[0]
  if (error || here?.errors?.some(e => e?.path === here.cwd)) return { ok: false, why: 'Codex could not read its settings' }
  if (!Array.isArray(here?.skills) || here.skills.some(s => typeof s?.path !== 'string' || typeof s.enabled !== 'boolean')) return { ok: false, why: 'Codex gave an answer that mamemop does not know' }
  // Skills that come with Codex or with a plugin are not in any folder that mamemop lists.
  return { ok: true, skills: here.skills.filter(s => ['user', 'repo'].includes(s.scope) && !s.pluginId).map(({ path, enabled, scope }) => ({ path, enabled, scope })) }
}

try {
  copySettings(codexHome())
  ask()
} catch { fail('the Codex settings could not be copied') }
