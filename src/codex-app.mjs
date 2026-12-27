// Asks Codex itself which skills are on, with `codex app-server` and its skills/list. Codex runs on a throwaway copy of its settings,
// so the real CODEX_HOME is never written to and no MCP server is started. The copy and the process belong to codex-app-child.mjs,
// which outlives this process for as long as it takes to remove both.
import fs from 'node:fs'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const LIMIT_MS = 3000
const GRACE_MS = 400 // for the child to start, and to clean up
const CHILD = fileURLToPath(new URL('./codex-app-child.mjs', import.meta.url))
const failed = reason => ({ skills: null, reason })

/** The codex command on PATH, or null. Looked up without starting anything. */
export function codexCommand() {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue
    const file = path.join(dir, 'codex')
    try {
      fs.accessSync(file, fs.constants.X_OK)
      if (fs.statSync(file).isFile()) return file
    } catch {}
  }
  return null
}

const realOf = p => { try { return fs.realpathSync(p) } catch { return p } }
function parse(stdout) {
  let answer
  try { answer = JSON.parse(stdout) } catch { return failed('Codex could not be asked') }
  if (!answer.ok) return failed(answer.why)
  return { skills: new Map(answer.skills.map(s => [realOf(s.path), { enabled: s.enabled, scope: s.scope }])), reason: null }
}
const command = (codex, cwd) => [process.execPath, [CHILD, codex, path.resolve(cwd), String(process.pid), String(LIMIT_MS)]]
const NOT_FOUND = failed('codex is not on PATH')

/** { skills: Map of real SKILL.md path to { enabled, scope }, reason }. skills is null when Codex gave no usable answer, and reason says why. Never rejects. */
export function codexList({ cwd = process.cwd(), signal } = {}) {
  const codex = codexCommand()
  if (!codex) return Promise.resolve(NOT_FOUND)
  return new Promise(resolve => {
    let out = ''
    const child = spawn(...command(codex, cwd), { stdio: ['ignore', 'pipe', 'ignore'] })
    const stop = () => child.kill('SIGTERM')
    const late = setTimeout(stop, LIMIT_MS + GRACE_MS)
    child.stdout.setEncoding('utf8').on('data', text => { out += text })
    const end = () => { clearTimeout(late); signal?.removeEventListener('abort', stop); resolve(parse(out)) }
    child.on('error', end)
    child.on('close', end)
    if (signal?.aborted) stop()
    else signal?.addEventListener('abort', stop, { once: true })
  })
}

/** The same for commands that print once and end. */
export function codexListSync({ cwd = process.cwd() } = {}) {
  const codex = codexCommand()
  if (!codex) return NOT_FOUND
  const [cmd, args] = command(codex, cwd)
  return parse(spawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: LIMIT_MS + GRACE_MS, maxBuffer: 1 << 26 }).stdout)
}
