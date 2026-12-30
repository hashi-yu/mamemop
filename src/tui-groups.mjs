// Which skills and hooks belong together, and which of them a folded list shows. Pure functions: no files, no terminal, no wording.
// At the end: which groups o can turn on or off as one, and who plans that. Only general signs count: where something was installed from, where it lies, what it is called. No app is known by name here.
import path from 'node:path'
import { planLater, planSkills } from './skill-plan.mjs'
import { isCredentialName, redactInline, REDACTED } from './redact.mjs'

const PAIR = 2, FEW = 3 // how many it takes: a sign that says where things come from needs two, a weaker one three

// ---- where a skill was installed from ----
const tidyPath = p => p.replace(/\/-\/.*$/, '').replace(/\/+$/, '').replace(/\.git$/i, '')
const github = p => { const [owner, name] = tidyPath(p).split('/'); return owner && name ? `gh:${owner}/${name.replace(/\.git$/i, '')}` : null }
function placeOf(text) {
  let s = text.trim().replace(/[?#].*$/s, '')
  if (!s || /^(?:[./~]|file:|[A-Za-z]:\\)/.test(s)) return null // a folder on this Mac is no place that others share
  s = s.replace(/^git\+/, '')
  const scp = !s.includes('://') && /^(?:[^/@]+@)?([^/:@]+\.[^/:@]+):(?!\d+\/)(.+)$/.exec(s) // git@host:owner/name
  if (scp) s = `ssh://${scp[1]}/${scp[2]}`
  const short = !s.includes('://') && /^(?:(?:gh|github):)?([A-Za-z0-9][A-Za-z0-9-]*\/[\w.-]+)(?:[/@].*)?$/.exec(s)
  if (short) return github(short[1])
  try {
    const url = new URL(s.includes('://') ? s : `https://${s}`), rest = url.pathname.replace(/^\/+/, '')
    if (!url.hostname.includes('.') || !rest) return null
    return /^(?:www\.|ssh\.)?github\.com$/i.test(url.hostname) ? github(rest) : tidyPath(`${url.host}/${rest}`)
  } catch { return null }
}
/** One entry of a lock file as 'gh:owner/name' or 'host/path', without a login, a query or a fragment. null when it names no place that several skills can share. */
export function sourceOf(entry) {
  const text = v => typeof v === 'string' ? v : '', type = text(entry?.sourceType)
  if (type === 'local' || type === 'node_modules') return null
  const elsewhere = type && type !== 'github' && /:\/\/|@/.test(text(entry?.sourceUrl)) // "owner/name" alone does not say that it is on another host
  const found = (elsewhere && placeOf(entry.sourceUrl)) || placeOf(text(entry?.source)) || placeOf(text(entry?.sourceUrl))
  const safe = found && redactInline(found)
  return safe && !safe.includes(REDACTED) ? safe : null
}

// ---- skills ----
/** Whether a file with this name says who put a skill there: hidden, .json, and not one that may hold a key. */
export const isMarker = name => /^\.[^/]+\.json$/i.test(name) && !isCredentialName(name)
const prefixOf = name => { const m = /^([^-:_]+)([-:_])/.exec(name); return m && [...m[1]].length >= 2 && !/^\d+$/.test(m[1]) ? { word: m[1], sign: m[2] } : null }

/** Puts items together that share a key, once there are enough of them. keysOf gives the keys of one item, or none. The largest group picks first. */
function pick(left, out, least, by, keysOf, labelOf) {
  const buckets = new Map()
  for (const item of left) for (const key of new Set(keysOf(item))) if (key) buckets.set(key, [...(buckets.get(key) || []), item])
  for (const [key, all] of [...buckets].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))) {
    const items = all.filter(item => left.has(item))
    if (items.length < least) continue
    const { label, sort } = labelOf(key, items)
    for (const item of items) { left.delete(item); out.set(item, { key, by, sort: sort || by, label }) }
  }
}
function bySide(items, sideOf, kind, rules) {
  const sides = new Map(), out = new Map()
  for (const item of items) { const side = sideOf(item); sides.set(side, [...(sides.get(side) || []), item]) }
  for (const [side, list] of sides) {
    const left = new Set(list), found = new Map()
    for (const [least, by, keysOf, labelOf] of rules) pick(left, found, least, by, keysOf, labelOf)
    for (const [item, g] of found) out.set(item, { id: `group:${kind}:${side}:${g.by}:${g.key}`, by: g.by, sort: g.sort, label: g.label })
  }
  return out
}

/**
 * Map of skill -> { id, by, sort, label }. Skills that belong to nothing are not in it. Everything of this Mac and what one project has never share a group.
 * A skill is { name, scope, cues: { plugin, source, folder, markers } }, see tui-loader.mjs.
 */
export const groupSkills = skills => bySide(skills, k => `${k.scope}:*`, 'skills', [
  [PAIR, 'plugin', k => [k.cues?.plugin], key => ({ label: key })],
  [PAIR, 'source', k => [k.cues?.source?.toLowerCase()], (key, items) => ({ label: items[0].cues.source })],
  [PAIR, 'folder', k => [k.cues?.folder], key => ({ label: key })],
  [FEW, 'marker', k => (k.cues?.markers || []).filter(isMarker), key => ({ label: key.replace(/^\./, '').replace(/\.json$/i, '') })],
  [FEW, 'prefix', k => [prefixOf(k.name)?.word], (key, items) => { const signs = new Set(items.map(k => prefixOf(k.name).sign)); return { label: signs.size === 1 ? `${key}${[...signs][0]}*` : key } }],
])

// ---- hooks ----
const isResolved = script => !!script && /^[~/]/.test(script)
const pluginFolder = file => /^(.*\/plugins\/[^/]+)\/hooks\.json$/.exec(file || '')?.[1]
/**
 * The same for hooks, within one agent. scriptOf(hook): the path of its script, or null. roots: the folders where agents keep their settings, which say nothing about a script in them.
 * A script that no setting names stays on its own, so that it is still seen.
 */
export function groupHooks(hooks, { scriptOf = () => null, roots = [] } = {}) {
  const none = new Set(roots.map(r => path.posix.normalize(r).replace(/\/$/, ''))), scripts = new Map()
  const at = h => { if (!scripts.has(h)) { const s = scriptOf(h); scripts.set(h, isResolved(s) ? path.posix.normalize(s) : null) } return scripts.get(h) }
  const folder = h => { const dir = at(h) && path.posix.dirname(at(h)); return dir && !none.has(dir) ? dir : null }
  const base = h => String(h.script || '').split('/').pop()
  return bySide(hooks.filter(h => h.event !== 'script'), h => `${h.scope}:${h.agent}`, 'hooks', [
    [PAIR, 'folder', h => [folder(h)], key => ({ label: key, sort: 'scripts' })],
    [PAIR, 'command', h => { const app = h.appBundle || /^\/Applications\/([^/]+)\.app\//.exec(at(h) || '')?.[1], dir = pluginFolder(h.file); return [app ? `app:${app}` : dir ? `plugin:${dir}` : null] },
      key => key.startsWith('app:') ? { label: key.slice(4), sort: 'app' } : { label: key.split('/').pop(), sort: 'plugin' }],
    [PAIR, 'script', h => [!at(h) && base(h) && !/[=<>]/.test(base(h)) ? `${h.file}#${base(h)}` : null], (key, items) => ({ label: base(items[0]) })],
    [FEW, 'event', h => [h.event], key => ({ label: key })],
  ])
}

// ---- rows ----
/**
 * The rows of one part of a list with those of a group next to each other: first the groups by their label, then the rest as it was.
 * groupOf(row): its group, or none. headOf(group, rows): the row that stands for them. Each row then has .group: { id, by, sort, label, count, head }. A single one needs no group.
 */
export function gather(rows, groupOf, headOf) {
  const members = new Map(), info = new Map()
  for (const r of rows) { const g = groupOf(r); if (g) { info.set(g.id, info.get(g.id) || g); members.set(g.id, [...(members.get(g.id) || []), r]) } }
  const groups = [...members].filter(([, list]) => list.length > 1).map(([id, list]) => ({ ...info.get(id), count: list.length, list })), taken = new Set(groups.flatMap(g => g.list))
  groups.sort((a, b) => a.label.localeCompare(b.label) || (a.id < b.id ? -1 : 1))
  return [...groups.flatMap(({ list, ...g }) => { g.head = headOf(g, list); return list.map(r => ({ ...r, group: g, find: `${r.find || ''} ${g.label}` })) }), ...rows.filter(r => !taken.has(r))]
}
/** Two are quicker seen than unfolded. */
export const startsOpen = g => g.count <= 2
/** The rows as they are shown: the head of every group, and what is in it when it is open. */
export function foldRows(rows, isOpen = startsOpen) {
  const out = [], seen = new Set()
  for (const r of rows) {
    if (r.group && !seen.has(r.group.id)) { seen.add(r.group.id); out.push(r.group.head) }
    if (!r.group || isOpen(r.group)) out.push(r)
  }
  return out
}
/** How many of them are on, off, or neither. */
export function groupFacts(states) {
  const on = states.filter(s => s === 'on').length, off = states.filter(s => s === 'off').length
  return { total: states.length, on, off, other: states.length - on - off }
}
/** Where a group goes that has rows in several parts of a list: with what is on, as soon as one of them is. Else with what could not be checked, and last with what is off. */
export const sideOf = states => states.includes('on') ? 'on' : states.every(s => s === 'off') ? 'off' : 'unsure'

// ---- turning a whole group on or off ----
/**
 * The kinds of groups that o works on, by the second part of their id. agents: the tools whose rules for on and off are known. macOnly: those that are never changed in a project. later(request, where, done): makes the plan
 * without standing still, and gives back what stops it. now(request, where): the same plan at once, for the moment it is carried out.
 * A plan is { ok, label, changes, notes, items, seen, codex }, as planSkills() gives it. The preview, the change and its undo go by that alone, so another kind only needs a line here.
 */
export const TOGGLERS = {
  skills: { agents: ['claude-code', 'codex', 'opencode'], macOnly: ['opencode'], later: planLater, now: planSkills },
}
export const togglerOf = id => TOGGLERS[id.split(':')[1]] ?? null
/**
 * What o asks for on a group: { action, scope, who, items: [{ name, real }] }, or null where it does nothing. who: one of the tools, or 'all' for every one that can be changed there.
 * items: [{ name, real, here, on }], here: the tools that have it in this scope, on: those where it is on. As for a single one: off as soon as one is on, else on.
 */
export function bulkRequest(id, { who, scope, items }) {
  const { agents = [], macOnly = [] } = togglerOf(id) ?? {}, asked = agents.filter(a => who === 'all' ? scope !== 'repo' || !macOnly.includes(a) : a === who)
  if (!asked.length || !items.length || id.endsWith(':not')) return null
  const areHere = items.some(i => i.here.some(a => asked.includes(a))), about = !areHere && who === 'all' ? agents : asked // when all of it is in the other scope, or only where nothing is changed, the plan says so
  return { action: items.some(i => i.on.some(a => about.includes(a) && (!areHere || i.here.includes(a)))) ? 'off' : 'on', scope, who, items: items.map(({ name, real }) => ({ name, real })) }
}
