// Asks Codex itself which skills are on, with `codex app-server` and its skills/list, and has it turn one on or off in a text. Codex runs on a
// throwaway copy of its settings, so the real CODEX_HOME is never written to and no MCP server is started. The copy and the process belong to codex-app-child.mjs,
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

// ---- turning a skill on or off ----
const SECTION = /^\s*\[/, RULE = /^\s*\[\[\s*skills\s*\.\s*config\s*\]\]/
/** The lines that are not part of a [[skills.config]] rule, without empty lines and without the comments right above a rule, which Codex takes away with it. */
function otherLines(text) {
  const kept = []
  let inRule = false
  for (const line of text.split('\n').map(l => l.trim()).filter(Boolean)) {
    if (SECTION.test(line)) {
      inRule = RULE.test(line)
      if (inRule) while (kept.at(-1)?.startsWith('#')) kept.pop()
    }
    if (!inRule || !/^(\[|path\s*=|name\s*=|enabled\s*=)/.test(line)) kept.push(line)
  }
  return kept
}
function losesLines(before, after) {
  const left = new Map()
  for (const line of after.split('\n').map(l => l.trim())) left.set(line, (left.get(line) || 0) + 1)
  return otherLines(before).some(line => { const n = left.get(line) || 0; left.set(line, n - 1); return n < 1 })
}
/** `after`, with the line ends that `before` has. Lines at the start and at the end that Codex left alone keep exactly their own. */
function withLineEnds(before, after) {
  const cut = text => text.match(/[^\n]*\n|[^\n]+$/g) || [], old = cut(before), plain = old.map(l => l.replace(/\r\n$/, '\n')), now = cut(after), eol = before.includes('\r\n') ? '\r\n' : '\n'
  let head = 0, tail = 0
  while (head < now.length && head < old.length && now[head] === plain[head]) head++
  while (tail < now.length - head && tail < old.length - head && now.at(-1 - tail) === plain.at(-1 - tail)) tail++
  return [...old.slice(0, head), ...now.slice(head, now.length - tail).map(l => l.replace(/\n$/, eol)), ...old.slice(old.length - tail)].join('')
}

/**
 * What the text of a config.toml becomes when Codex itself turns skills on or off in it: edits is [{ skill: path of a SKILL.md, enabled }].
 * Nothing but a temporary copy is written. { ok: true, text, before, after }, the last two with every skill that Codex lists: Map of real SKILL.md path to
 * on or off. Or { ok: false, why }: Codex gave no usable answer, the edit has no effect, or it would change anything else too.
 * each: a skill that Codex does not list, or that stays as it was, is no reason to refuse the others. Compare before and after for each of them. Those that are as
 * wanted already are left alone, so that they get no rule.
 */
export function editCodexSkills(text, edits, { cwd = process.cwd(), each = false } = {}) {
  const refused = why => ({ ok: false, why }), codex = codexCommand()
  if (!codex) return refused(NOT_FOUND.reason)
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '', body = text.slice(bom.length), plain = body.replace(/\r\n/g, '\n'), [cmd, args] = command(codex, cwd)
  const { stdout } = spawnSync(cmd, [...args, 'edit'], { input: JSON.stringify({ text: plain, edits, each }), encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: LIMIT_MS + GRACE_MS, maxBuffer: 1 << 26 })
  let answer
  try { answer = JSON.parse(stdout) } catch { return refused('Codex could not be asked') }
  if (!answer.ok) return refused(answer.why)
  const states = list => new Map(list.map(s => [realOf(s.path), s.enabled])), before = states(answer.before), after = states(answer.after), wanted = new Map(edits.map(e => [realOf(e.skill), e.enabled]))
  if (!edits.length) return { ok: true, text, before, after }
  if (!each) for (const skill of wanted.keys()) if (!before.has(skill)) return refused('Codex does not list this skill')
  if (losesLines(plain, answer.text)) return refused('Codex would drop other lines from this file')
  if (!each) for (const [skill, enabled] of wanted) if (after.get(skill) !== enabled) return refused('another rule in this file decides about this skill, so the change would not take effect')
  if (before.size !== after.size || [...before].some(([skill, on]) => !wanted.has(skill) && after.get(skill) !== on)) return refused('Codex would change other skills too')
  return { ok: true, text: bom + withLineEnds(body, answer.text), before, after }
}
