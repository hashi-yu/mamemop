// Where OpenCode looks for skills, which of them its settings turn off, and which change to them would turn one on or off. File reads only: OpenCode is never started, and nothing is written.
// Kept apart from skillRoots() in skill-state.mjs: what is there decides which copies and links a deletion is about.
// A settings file can hold keys of providers, so what is in one is never part of a message, and {env:...} and {file:...} are never filled in.
import fs from 'node:fs'
import path from 'node:path'
import { changedText, countRules } from './changes.mjs'
import { opencodeConfigDir } from './config-roots.mjs'
import { parseJsonc } from './json-edit.mjs'
import { readSafely } from './safe-read.mjs'
import { dirsBetween, strongest } from './skill-state.mjs'

const MAX_BYTES = 4 * 1024 * 1024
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
/**
 * What one settings file says: { status: ok, absent or unknown, why, rules, agentRules: { [agent]: rules, or null when they are not clear }, permission, isV2 }. permission: only what is about
 * skills, as it is written, because OpenCode 1 puts files together by their keys. isV2: it has `permissions`, which OpenCode 1 does not take. text: read this instead of the file.
 */
function readLayer(file, text) {
  const nothing = { why: null, rules: [], agentRules: {}, permission: [], isV2: false }, unknown = why => ({ ...nothing, status: 'unknown', why })
  let bytes = text, doc
  if (text === undefined) try { bytes = readSafely(file, { maxBytes: MAX_BYTES }) } catch (e) { return missing(e) ? { ...nothing, status: 'absent' } : unknown('it cannot be read') }
  if (bytes === null) return unknown('it cannot be read')
  try { doc = parseJsonc(bytes) } catch (e) { return unknown(`it ${e.message}`) }
  try {
    const agentRules = Object.create(null), rules = rulesOf(doc)
    for (const key of ['agent', 'agents']) for (const [name, agent] of isObject(doc[key]) ? Object.entries(doc[key]) : []) {
      if (!isObject(agent) || agentRules[name] === null) continue
      try { agentRules[name] = [...(agentRules[name] ?? []), ...rulesOf(agent)] } catch (e) { if (!(e instanceof Unclear)) throw e; agentRules[name] = null }
    }
    return { status: 'ok', why: null, rules, agentRules, permission: Object.entries(doc.permission ?? {}).filter(([action]) => globMatches(action, 'skill')), isV2: doc.permissions !== undefined }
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
    ...ENV.filter(name => process.env[name]).map(name => ({ file: null, scope: 'user', status: 'unknown', why: `${name} is set`, rules: [], agentRules: {}, permission: [], isV2: false })),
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

// ---- turning a skill on or off ----
/** Is OpenCode on this Mac? It makes the folder for its settings when it is started. */
export const hasOpenCode = home => { try { return fs.statSync(opencodeConfigDir(home)).isDirectory() } catch { return false } }
const isThere = p => { try { fs.lstatSync(p); return true } catch { return false } }
/** The one file that is ever changed: the stronger one of those for all projects that are there, or a new one. */
export const openCodeFile = home => { const all = NAMES.map(name => path.join(opencodeConfigDir(home), name)); return all.findLast(isThere) ?? all[0] }
/** A name with one of these would be about other skills too, or about whatever stands in for it. */
export const isPattern = id => /[*?]/.test(id) || isFilledIn(id) || id === '__proto__'

const spotOf = file => { const dir = path.dirname(file); return realOf(file) ?? path.join(realOf(dir) ?? dir, path.basename(file)) }
/** The same layers, if `file` had this text. */
export const openCodeLayersIf = (layers, file, text) => layers.map(l => l.file && spotOf(l.file) === spotOf(file) ? { ...l, ...readLayer(l.file, text) } : l)

const isSame = (a, b) => { try { const x = fs.statSync(a, { bigint: true }), y = fs.statSync(b, { bigint: true }); return x.dev === y.dev && x.ino === y.ino } catch { return false } }
/** One place, even when nothing is there yet: the same file, or the same name in the same folder, however it is spelled. */
const isSamePlace = (a, b) => isSame(a, b) || path.basename(a) === path.basename(b) && isSame(path.dirname(a), path.dirname(b))
/**
 * The settings file of the project, or of a folder above it, that `file` is too, or null. OPENCODE_CONFIG_DIR can lead to the folder of the project, and a link to its file. In another
 * worktree, the files of the main one are shared as well. What is in the home folder itself is the user's own.
 */
export function openCodeSharedWith(layers, file, { home, project }) {
  const main = project.mainReal && !isSame(project.mainReal, home) ? ['', '.opencode'].flatMap(dir => NAMES.map(name => path.join(project.mainReal, dir, name))) : []
  return [...layers.filter(l => l.file && ['repo', 'parent'].includes(l.scope)).map(l => l.file), ...main].find(f => isSamePlace(f, file)) ?? null
}

/** What OpenCode 1 makes of the same files. It has one object for all of them: a key that is there already gets the new value and keeps its place. null when one of them stops it from starting. */
function stateInV1(layers, id) {
  if (layers.some(l => l.isV2)) return null
  const all = Object.create(null) // an object, so that keys that are numbers come first, as they do there
  for (const { file, permission } of layers) for (const [action, said] of permission) {
    if (!isObject(said)) { all[action] = { effect: said, file }; continue }
    const at = all[action] && typeof all[action].effect !== 'string' ? all[action] : all[action] = Object.create(null)
    for (const [resource, effect] of Object.entries(said)) at[resource] = { effect, file }
  }
  const rules = Object.values(all).flatMap(at => typeof at.effect === 'string' ? [{ resource: '*', ...at }] : Object.entries(at).map(([resource, rule]) => ({ resource, ...rule })))
  return judge(rules, id)
}
/** Why a skill is not as wanted ('on' or 'off') with these settings, in both versions of OpenCode: { by, value, v1 }, or null when it is. It has to be so for all projects and in this one. */
export function openCodeAgainst(layers, id, want) {
  for (const some of [layers.filter(l => l.scope === 'user'), layers]) {
    const now = openCodeState(some, id), old = stateInV1(some, id)
    if (now.value !== want) return { ...now, v1: false }
    if (old && old.value !== want) return { ...old, v1: true }
  }
  return null
}
/** What could be done to this text to turn a skill on or off, the smallest first. A file that has the list of rules of OpenCode 2 gets a rule, any other one a key, which both versions know. */
function waysTo(text, file, id, want) {
  const about = { agent: 'opencode', file }, doc = parseJsonc(text), word = want === 'off' ? 'deny' : 'allow'
  if (doc.permissions !== undefined) {
    const change = (effect, by) => { const rule = { action: 'skill', resource: id, effect }, before = countRules(doc.permissions, rule); return { via: 'opencode-rule', ...about, rule, before, after: before + by } }
    return [...(want === 'on' ? [change('deny', -1)].filter(c => c.before) : []), change(word, 1)]
  }
  const key = ['permission', 'skill'], skill = doc.permission?.skill, json = { via: 'json', jsonc: true, ...about }
  if (typeof skill === 'string') return [{ ...json, path: key, before: skill, after: { '*': skill, [id]: word } }]
  const before = skill && Object.hasOwn(skill, id) ? skill[id] : undefined
  return [...(want === 'on' && before !== undefined ? [undefined] : []), word].filter(after => after !== before).map(after => ({ ...json, path: [...key, id], before, after }))
}
/** The change to `file` that turns one skill on or off: { change, text, layers: as they are then }, or { against } when none would take effect. */
export function openCodeTurn({ layers, file, text }, id, want) {
  let against = openCodeAgainst(layers, id, want)
  for (const change of waysTo(text, file, id, want)) {
    const next = changedText(text, change), then = openCodeLayersIf(layers, file, next)
    against = openCodeAgainst(then, id, want)
    if (!against) return { change, text: next, layers: then }
  }
  return { against }
}
