// What each agent makes of a skill: on, off, or something in between. File reads only: no subprocess, and nothing is written.
// Claude Code goes by the folder name of a skill, as it is spelled on disk. Codex goes by the real path of its SKILL.md.
import fs from 'node:fs'
import path from 'node:path'
import { isBlockedCredentialFile } from './redact.mjs'
import { claudeConfigDir, codexHome } from './config-roots.mjs'
import { parseTomlSections } from './mcp.mjs'

const VALUES = new Set(['on', 'off', 'name-only', 'user-invocable-only'])
const realOf = p => { try { return fs.realpathSync(p) } catch { return null } }
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)

/** Every folder from `root` down to `cwd`. */
export function dirsBetween(cwd, root) {
  const dirs = [], top = path.resolve(root)
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    dirs.push(dir)
    if (dir === top || path.dirname(dir) === dir) return dirs.reverse()
  }
}

/** The folders where Claude Code and Codex look for skills: [{ agent, scope, dir }]. `project` is what findProject(cwd) gives. */
export function skillRoots({ home, cwd, project }) {
  const roots = [
    { agent: 'claude-code', scope: 'user', dir: path.join(claudeConfigDir(home), 'skills') },
    { agent: 'codex', scope: 'user', dir: path.join(home, '.agents/skills') },
    { agent: 'codex', scope: 'user', dir: path.join(codexHome(home), 'skills') },
    ...dirsBetween(cwd, project.root).flatMap(dir => [
      { agent: 'claude-code', scope: 'repo', dir: path.join(dir, '.claude/skills') },
      { agent: 'codex', scope: 'repo', dir: path.join(dir, '.agents/skills') },
      { agent: 'codex', scope: 'repo', dir: path.join(dir, '.codex/skills') },
    ]),
  ]
  const seen = new Set()
  return roots.filter(({ agent, dir }) => { // in the home folder, a project folder can be the user's own
    const key = `${agent}:${realOf(dir) ?? dir}`
    return !seen.has(key) && seen.add(key)
  })
}

/** Every place of every skill: [{ agent, scope, folder, entry, real }]. One skill can have several. */
export function skillPlaces(where) {
  return skillRoots(where).flatMap(({ agent, scope, dir }) => {
    let names = []
    try { names = fs.readdirSync(dir) } catch {}
    return names.flatMap(folder => {
      const entry = path.join(dir, folder), real = realOf(entry)
      return real && fs.existsSync(path.join(real, 'SKILL.md')) ? [{ agent, scope, folder, entry, real }] : []
    })
  })
}

// ---- Claude Code ----
function readOverrides(file) {
  const ignored = why => ({ status: 'ignored', why, overrides: {} }), absent = { status: 'absent', why: null, overrides: {} }
  if (isBlockedCredentialFile(file)) return ignored('it cannot be read')
  let text
  try {
    if (!fs.statSync(file).isFile()) return ignored('it is not a regular file')
    text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  } catch (e) { return ['ENOENT', 'ENOTDIR'].includes(e.code) ? absent : ignored('it cannot be read') }
  let doc = {}
  if (text.trim()) try { doc = JSON.parse(text) } catch { return ignored('it is not valid JSON') }
  if (!isObject(doc)) return ignored('it does not hold a JSON object')
  if (!Object.hasOwn(doc, 'skillOverrides')) return { status: 'ok', why: null, overrides: {} }
  const overrides = doc.skillOverrides
  if (!isObject(overrides)) return ignored('skillOverrides is not an object')
  const bad = Object.keys(overrides).find(name => name !== '__proto__' && !VALUES.has(overrides[name])) // Claude Code drops that one key before it looks
  return bad === undefined ? { status: 'ok', why: null, overrides } : ignored(`skillOverrides has a value for "${bad}" that is not ${[...VALUES].join(', ')}`)
}

/** The settings files Claude Code reads when it starts in `cwd`, strongest first: [{ file, kind, status, why, overrides }]. */
export function claudeLayers({ home, cwd, project }) {
  const main = realOf(project.root) === project.mainReal ? project.root : project.mainReal
  const files = [
    { file: path.join(main, '.claude/settings.local.json'), kind: main === project.root ? 'local' : 'main-local' },
    { file: path.join(cwd, '.claude/settings.local.json'), kind: 'local' },
    { file: path.join(cwd, '.claude/settings.json'), kind: 'shared' },
    { file: path.join(claudeConfigDir(home), 'settings.json'), kind: 'user' },
  ]
  const id = ({ file }) => path.join(realOf(path.dirname(file)) ?? path.dirname(file), path.basename(file))
  return files.filter((f, i) => !files.slice(i + 1).some(later => id(later) === id(f))).map(f => ({ ...f, ...readOverrides(f.file) }))
}

/** The state of one skill folder in Claude Code: { value, by, checked, reason }. */
export function claudeState(layers, folder) {
  const reason = layers.filter(l => l.status === 'ignored').map(l => `Claude Code does not use ${l.file}: ${l.why}`).join('; ') || null
  const layer = folder === '__proto__' ? undefined : layers.find(l => Object.hasOwn(l.overrides, folder))
  return { value: layer ? layer.overrides[folder] : 'on', by: layer?.file ?? null, checked: 'file', reason }
}

/** The same, if the settings file of `layer`, one of `layers`, had `value` for this folder; undefined: nothing. So a change can be judged before it is made. */
export function claudeStateIf(layers, layer, folder, value) {
  const { [folder]: _, ...others } = layer.overrides
  return claudeState(layers.map(l => l === layer ? { ...l, overrides: value === undefined ? others : { ...others, [folder]: value } } : l), folder)
}

// ---- Codex ----
/** Whether a skill rule in config.toml has a relative path. A copy of the file elsewhere would point it at something else. */
export function hasRelativeSkillRule(text) {
  return parseTomlSections('[top]\n' + text.replace(/^\uFEFF/, '')).some(({ name, lines }) => {
    const at = name.replace(/["'\s]/g, '')
    const rules = at === 'skills.config' ? lines : at === 'skills' ? lines.filter(l => /^\s*["']?config\b/.test(l)) : at === 'top' ? lines.filter(l => /^\s*["']?skills\b/.test(l)) : []
    return [...rules.join('\n').matchAll(/(?:^|[{,\s])["']?path["']?\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/g)].some(m => !/^[/~]/.test(m[1] ?? m[2]))
  })
}

/**
 * The state of a skill in Codex, by its real folder. codex: { config, relative, isOff, answer }: the file with its rules, whether one of them is relative,
 * what the file says about a real folder, and what Codex said ({ skills, reason }, or null when it was not asked).
 */
export function codexState(real, { config, relative, isOff, answer }) {
  if (relative) return { value: 'unknown', by: config, checked: 'file', reason: `a skill rule in ${config} has a relative path` }
  if (answer?.skills) {
    const md = path.join(real, 'SKILL.md'), found = answer.skills.get(realOf(md) ?? md)
    if (!found) return { value: 'unknown', by: null, checked: 'agent', reason: 'Codex does not list this skill' }
    return { value: found.enabled ? 'on' : 'off', by: found.enabled ? null : config, checked: 'agent', reason: null }
  }
  const off = isOff(real)
  return { value: off ? 'off' : 'on', by: off ? config : null, checked: 'file', reason: answer?.reason ? `not confirmed by Codex: ${answer.reason}` : null }
}

/** The states of one skill, from all of its places: { 'claude-code', codex }, null for an agent that does not have it. On in one place is on. */
export function skillStates(places, layers, codex) {
  const pick = states => states.find(s => !['off', 'unknown'].includes(s.value)) ?? states.find(s => s.value === 'off') ?? states[0] ?? null
  const of = agent => places.filter(p => p.agent === agent)
  return { 'claude-code': pick(of('claude-code').map(p => claudeState(layers, p.folder))), codex: codex ? pick(of('codex').map(p => codexState(p.real, codex))) : null }
}
