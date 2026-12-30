// Where OpenCode looks for skills, and which of them its settings turn off. File reads only: OpenCode is never started, and nothing is written.
// Kept apart from skillRoots() in skill-state.mjs: what is there decides which copies and links a deletion is about.
// A settings file can hold keys of providers, so what is in one is never part of a message, and {env:...} and {file:...} are never filled in.
import fs from 'node:fs'
import path from 'node:path'
import { opencodeConfigDir } from './config-roots.mjs'
import { parseJsonc } from './json-edit.mjs'
import { isBlockedCredentialFile, isCredentialName } from './redact.mjs'
import { dirsBetween, strongest } from './skill-state.mjs'

const MAX_LINKS = 40, MAX_BYTES = 4 * 1024 * 1024
const ENV = ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_PERMISSION'] // settings from elsewhere, with a rank that is not known here
const EFFECTS = { allow: 'on', ask: 'on', deny: 'off' } // it asks when the skill is used, so the AI knows about it
const NAMES = ['opencode.json', 'opencode.jsonc'] // the later one is stronger
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const realOf = p => { try { return fs.realpathSync(p) } catch { return null } }
const missing = e => ['ENOENT', 'ENOTDIR'].includes(e.code)

// ---- folders ----
/** Every folder from the top of the disk down to `cwd`: { dir, scope }. OpenCode does not stop at the project. scope: 'repo' in the project, 'user' for the home folder, 'parent' for the others above the project. */
function ancestors({ home, cwd, project }) {
  const user = realOf(home) ?? home, inProject = new Set(dirsBetween(cwd, project.root))
  return dirsBetween(cwd, path.parse(path.resolve(cwd)).root).map(dir => ({ dir, scope: (realOf(dir) ?? dir) === user ? 'user' : inProject.has(dir) ? 'repo' : 'parent' }))
}
/** The folders where OpenCode looks for skills: [{ agent, scope, dir }]. It does not know CLAUDE_CONFIG_DIR. */
export function openCodeRoots(where) {
  const seen = new Set(), own = opencodeConfigDir(where.home)
  return [
    ...[path.join(where.home, '.claude/skills'), path.join(where.home, '.agents/skills'), path.join(own, 'skills'), path.join(own, 'skill')].map(dir => ({ scope: 'user', dir })),
    ...ancestors(where).flatMap(({ dir, scope }) => ['.claude/skills', '.agents/skills', '.opencode/skills'].map(rel => ({ scope, dir: path.join(dir, rel) }))),
  ].filter(({ dir }) => { const key = realOf(dir) ?? dir; return !seen.has(key) && seen.add(key) }).map(root => ({ agent: 'opencode', ...root }))
}
/** Every place of every skill that OpenCode finds: [{ agent, scope, folder, entry, real }]. It goes by the name of the folder or, for a link, of the link. */
export function openCodePlaces(where) {
  return openCodeRoots(where).flatMap(({ agent, scope, dir }) => {
    let names = []
    try { names = fs.readdirSync(dir) } catch {}
    return names.flatMap(folder => {
      const entry = path.join(dir, folder), real = realOf(entry)
      return real && fs.existsSync(path.join(real, 'SKILL.md')) ? [{ agent, scope, folder, entry, real }] : []
    })
  })
}

// ---- files ----
/**
 * The real path of a file, or null when its name or any link on the way there speaks of keys, also a link to a folder and one that another link leads through. Only names
 * are looked at. Throws when nothing is there. A plain folder may be called after secrets, like a project about them, unless it is hidden.
 */
function openable(file) {
  const { root } = path.parse(path.resolve(file)), rest = path.resolve(file).slice(root.length).split(path.sep).map(name => ({ name, linked: false }))
  const passed = []
  let at = root, links = 0, secret = false
  while (rest.length) {
    const { name, linked } = rest.shift()
    if (!name || name === '.') continue
    if (name === '..') { at = path.dirname(at); continue }
    const next = path.join(at, name), isLink = fs.lstatSync(next).isSymbolicLink()
    passed.push(next)
    if (isCredentialName(name) && (linked || isLink || !rest.length || name.startsWith('.'))) secret = true
    if (!isLink) { at = next; continue }
    if (++links > MAX_LINKS) return null
    const target = fs.readlinkSync(next)
    if (path.isAbsolute(target)) at = path.parse(target).root
    rest.unshift(...target.split(path.sep).map(name => ({ name, linked: true })))
  }
  return secret || isBlockedCredentialFile(file) || links && passed.some(isBlockedCredentialFile) ? null : at
}
/** The bytes of a settings file, or null when it is not one to open. Throws like fs. */
function bytesOf(file) {
  const real = openable(file)
  if (real === null || !fs.statSync(real).isFile()) return null // a pipe would never end
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants, fd = fs.openSync(real, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    return stat.isFile() && stat.size <= MAX_BYTES ? fs.readFileSync(fd) : null
  } finally { fs.closeSync(fd) }
}

// ---- rules ----
/** Does a pattern with * and ? cover all of `text`? In as many steps as they are long at most multiplied, whatever the pattern. */
export function globMatches(pattern, text) {
  let p = 0, t = 0, star = -1, from = 0
  while (t < text.length) {
    if (pattern[p] === '*') { star = p++; from = t } // first, because a name can hold a * of its own
    else if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) { p++; t++ }
    else if (star >= 0) { p = star + 1; t = ++from }
    else return false
  }
  while (pattern[p] === '*') p++
  return p === pattern.length
}
class Unclear extends Error {}
const unclear = why => { throw new Unclear(why) }
const isFilledIn = text => /\{(?:env|file):/.test(text)
const effectOf = v => typeof v === 'string' && Object.hasOwn(EFFECTS, v) ? v : unclear('it has a permission that is not allow, ask or deny')
const patternOf = v => typeof v === 'string' && !isFilledIn(v) ? v : unclear('it has a permission for something that is not a plain name')
/** The rules about skills in one place that has permissions, weakest first: [{ resource, effect }]. All others are looked at too: OpenCode can drop a whole file for one mistake. */
function rulesOf({ permission, permissions, tools }) {
  const rules = [], add = (action, resource, effect) => { if (globMatches(patternOf(action), 'skill')) rules.push({ resource: patternOf(resource), effect: effectOf(effect) }); else effectOf(effect) }
  if (tools !== undefined && (!isObject(tools) || Object.keys(tools).some(name => globMatches(patternOf(name), 'skill')))) unclear('it turns the skill tool itself on or off')
  if (permission !== undefined) {
    if (!isObject(permission)) unclear('its permission is not a list of tools')
    for (const [action, said] of Object.entries(permission)) for (const [resource, effect] of isObject(said) ? Object.entries(said) : [['*', said]]) add(action, resource, effect)
  }
  if (permissions !== undefined) {
    if (!Array.isArray(permissions) || !permissions.every(isObject)) unclear('its permissions are not a list of rules')
    for (const { action, resource, effect } of permissions) add(action, resource, effect)
  }
  return rules
}
/** What one settings file says: { status: ok, absent or unknown, why, rules, agentRules: { [agent]: rules, or null when they are not clear } }. */
function readLayer(file) {
  const nothing = { why: null, rules: [], agentRules: {} }, unknown = why => ({ ...nothing, status: 'unknown', why })
  let bytes, doc
  try { bytes = bytesOf(file) } catch (e) { return missing(e) ? { ...nothing, status: 'absent' } : unknown('it cannot be read') }
  if (!bytes) return unknown('it cannot be read')
  try { doc = parseJsonc(bytes) } catch (e) { return unknown(`it ${e.message}`) }
  try {
    const agentRules = Object.create(null), rules = rulesOf(doc)
    for (const key of ['agent', 'agents']) for (const [name, agent] of isObject(doc[key]) ? Object.entries(doc[key]) : []) {
      if (!isObject(agent) || agentRules[name] === null) continue
      try { agentRules[name] = [...(agentRules[name] ?? []), ...rulesOf(agent)] } catch (e) { if (!(e instanceof Unclear)) throw e; agentRules[name] = null }
    }
    return { status: 'ok', why: null, rules, agentRules }
  } catch (e) { return unknown(e instanceof Unclear ? e.message : 'it cannot be read') }
}

/**
 * The settings files OpenCode reads when it starts in `cwd`, weakest first: [{ file, scope, status, why, rules, agentRules }]. First the ones for all projects, then opencode.json(c)
 * of every folder from the top down, then .opencode/opencode.json(c) of every folder. A variable that brings settings from elsewhere is one more, without a file.
 */
export function openCodeLayers(where) {
  const dirs = ancestors(where), own = opencodeConfigDir(where.home)
  const files = [{ dir: own, scope: 'user' }, ...dirs, ...dirs.map(({ dir, scope }) => ({ dir: path.join(dir, '.opencode'), scope }))].flatMap(({ dir, scope }) => NAMES.map(name => ({ file: path.join(dir, name), scope })))
  return [
    ...files.map(f => ({ ...f, ...readLayer(f.file) })),
    ...ENV.filter(name => process.env[name]).map(name => ({ file: null, scope: 'user', status: 'unknown', why: `${name} is set`, rules: [], agentRules: {} })),
  ]
}

/** The last rule that covers `id` counts: { value: on or off, by: its file }. Without one, a skill is on. */
function judge(rules, id) {
  const rule = rules.findLast(r => globMatches(r.resource, id))
  return { value: rule ? EFFECTS[rule.effect] : 'on', by: rule?.file ?? null }
}
/**
 * The state of one skill in OpenCode, by the name of its folder: { value: on, off or unknown, by, checked, reason, agents }. agents: those of OpenCode whose own rules, which come
 * after all others, make it different or are not clear.
 */
export function openCodeState(layers, id) {
  const bad = layers.find(l => l.status === 'unknown')
  if (bad) return { value: 'unknown', by: bad.file, checked: 'file', reason: bad.why, agents: [] }
  const common = layers.flatMap(l => l.rules.map(r => ({ ...r, file: l.file }))), found = judge(common, id)
  const agents = [...new Set(layers.flatMap(l => Object.keys(l.agentRules)))].filter(name => {
    const own = layers.map(l => Object.hasOwn(l.agentRules, name) ? l.agentRules[name] : [])
    return own.includes(null) || judge([...common, ...own.flat()], id).value !== found.value
  })
  return { ...found, checked: 'file', reason: null, agents }
}
/** The same for one skill with all of its places, null when OpenCode does not have it. */
export const openCodeStateOf = (places, layers) => strongest(places.filter(p => p.agent === 'opencode').map(p => openCodeState(layers, p.folder)))
