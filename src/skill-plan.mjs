// What turning a skill on or off or deleting it means: which place in which file changes, from what to what, and what else the user has to know. Nothing is written here;
// changes.mjs carries out what this says. A plan is only made when the agents will really do as asked. Otherwise it says which file is in the way, and why.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { findProject } from './collect.mjs'
import { claudeConfigDir, codexHome } from './config-roots.mjs'
import { backupRootOf, codexRules, entryOf, identityOf, isToml, refusalOf, UNREADABLE_TOML, withoutRule } from './changes.mjs'
import { codexCommand, editCodexSkills } from './codex-app.mjs'
import { tomlBool, tomlGet } from './mcp.mjs'
import { isBlockedCredentialFile, safeReadPreview } from './redact.mjs'
import { hasOpenCode, isPattern, openCodeAgainst, openCodeFile, openCodeLayers, openCodePlaces, openCodeSharedWith, openCodeState, openCodeTurn } from './opencode-skills.mjs'
import { readSafely } from './safe-read.mjs'
import { claudeLayers, claudeState, claudeStateIf, dirsBetween, hasRelativeSkillRule, isOwnRoot, readOverrides, skillPlaces, usersOf, within } from './skill-state.mjs'

/**
 * @typedef {{ action: 'on'|'off'|'delete', scope: 'user'|'repo', who: 'all'|'claude-code'|'codex'|'opencode', folder: string, real?: string }} Request   folder: the name on disk, letter by letter. real: where the skill that was chosen really is, when others can have its name
 * @typedef {{ action: 'on'|'off', scope: 'user'|'repo', who: 'all'|'claude-code'|'codex'|'opencode', items: { name: string, real: string }[] }} BulkRequest   name: how it is called on the screen
 * @typedef {{ name: string, real: string, state: 'change'|'already'|'skipped', why: string|null, agents: string[] }} BulkItem   agents: where it changes. why: null when it is skipped because it is in none of these tools
 * @typedef {{ ok: true, label: string, changes: object[], notes: { kind: string }[], seen: any, codex: object|null }} Plan   changes: for applyChanges. codex: pass it on as `known`
 * @typedef {{ ok: false, why: string, file: string|null, elsewhere?: boolean, turnOff?: boolean, breaks?: string[] }} Refused   elsewhere: the skill is there, but in the other scope. turnOff: turning it off is the way. breaks: places that need what was to be deleted
 */

const NAMES = { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'opencode' }
const realOf = p => { try { return fs.realpathSync(p) } catch { return p } }
const isFile = p => { try { return fs.statSync(p).isFile() } catch { return false } } // a named pipe would never answer a read
const isSame = (a, b) => { try { const x = fs.statSync(a, { bigint: true }), y = fs.statSync(b, { bigint: true }); return x.dev === y.dev && x.ino === y.ino } catch { return false } } // also when a link spells the name differently
const isThere = p => { try { fs.lstatSync(p); return true } catch { return false } }
const listOf = dir => { try { return fs.readdirSync(dir) } catch { return [] } }
const unique = list => [...new Set(list)]
class Refusal extends Error { constructor(file, why, more) { super(why); this.answer = { ok: false, why, file, ...more } } }
class FileRefusal extends Refusal {} // about a whole file, whichever skill is asked for

function contextOf({ action, scope, folder, who, real }, { home = os.homedir(), cwd = process.cwd(), known = null }) {
  const at = path.resolve(cwd), project = findProject(at), where = { home, cwd: at, project }, places = skillPlaces(where)
  const show = p => p === home ? '~' : p.startsWith(home + path.sep) ? '~' + p.slice(home.length) : p
  const refuse = (file, why, more) => { throw new Refusal(file, `${show(file)} ${why}`, more) }, refuseFile = (file, why) => { throw new FileRefusal(file, `${show(file)} ${why}`) }
  const memo = new Map(), once = (key, make) => { if (!memo.has(key)) memo.set(key, make()); return memo.get(key) } // what is the same for every skill of one plan
  // Where the chosen skill is, for these tools if they have it: a place in the other scope when it has none in this one, and then a skill of the same name here is not the one that was meant.
  // Those of OpenCode are kept apart, because a deletion is not about them. In a project they only count when they are asked for: what is on there is not changed.
  const openPlaces = action !== 'delete' && ['all', 'opencode'].includes(who) && hasOpenCode(home) ? openCodePlaces(where) : [], pool = scope === 'repo' && who === 'all' ? places : [...places, ...openPlaces]
  const own = real ? pool.filter(p => p.real === realOf(real)) : [], theirs = own.filter(p => who === 'all' || p.agent === who), chosen = theirs.length ? theirs : own
  const astray = chosen.some(p => p.scope === scope) ? null : chosen[0] ?? null
  return named({ action, scope, known, astray, picked: real ? realOf(real) : null, home, cwd: at, project, where, places, openPlaces, show, refuse, refuseFile, once }, folder)
}
/** The same for the skills with this folder name. */
const named = (c, folder) => ({ ...c, folder, of: agent => (agent === 'opencode' ? c.openPlaces : c.places).filter(p => p.agent === agent && p.scope === c.scope && p.folder === folder) })

/** The undo copy of a file holds every private value that is in it. */
export function privateNote(c, file, { always = false } = {}) { // always: it is a file that can have keys in it, so that is said even when none was found
  const seen = c.once(`private ${file}`, () => isThere(file) && safeReadPreview(file, { maxLines: Infinity }))
  const found = seen && (!seen.ok || seen.blocked || seen.truncated || seen.redactedCount)
  return found ? [{ kind: 'private', file: c.show(file) }] : seen && always ? [{ kind: 'private', file: c.show(file), maybe: true }] : []
}

/** The shared settings of this project that `file` really is, or null. A link is followed when it is written, and what others share must not change through it. */
export function sharedAs({ project, cwd }, file) {
  const known = unique([project.root, project.mainReal, ...dirsBetween(cwd, project.root)].filter(Boolean)).map(dir => path.join(dir, '.claude/settings.json')).find(p => isSame(p, file))
  if (known) return known
  const real = realOf(file), inProject = [project.root, project.mainReal].filter(Boolean).some(dir => within(real, realOf(dir)))
  return inProject && within(real, path.join(path.dirname(real), 'settings.json')) && path.basename(path.dirname(real)) === '.claude' ? real : null
}

// ---- Claude Code: a word for the folder name, in the settings of the user or in the project's own that are not shared ----
function planClaude(c) {
  const { action, scope, folder, refuse, refuseFile, show } = c, layers = c.once('layers', () => claudeLayers(c.where))
  const file = scope === 'user' ? path.join(claudeConfigDir(c.home), 'settings.json') : path.join(c.project.root, '.claude/settings.local.json')
  if (folder === '__proto__') refuse(file, 'cannot hold this folder name: Claude Code passes over it')
  if (scope === 'repo') {
    const shared = c.once('shared', () => sharedAs(c, file))
    if (shared) refuseFile(file, `is the same file as ${show(shared)}, which everyone in this project shares. Please make it a file of its own first`)
  }
  const layer = layers.find(l => scope === 'user' ? l.kind === 'user' : l.kind !== 'user' && l.file === file)
  if (!layer) refuseFile(file, `does not count here: in a subfolder of a worktree, Claude Code does not read it. Start mamemop in ${show(c.project.root)} instead`)
  if (layer.status === 'ignored') refuseFile(file, `is not used by Claude Code: ${layer.why}. Please correct that first`)

  const before = Object.hasOwn(layer.overrides, folder) ? layer.overrides[folder] : undefined, isOff = s => s.value === 'off'
  const now = claudeState(scope === 'user' ? [layer] : layers, folder), stronger = s => refuse(s.by, `is stronger, and has this skill ${isOff(s) ? 'off' : 'on'}. This change would have no effect here`)
  if (isOff(now) === (action === 'off')) {
    const here = claudeState(layers, folder)
    if (isOff(here) !== isOff(now)) stronger(here)
    if (action === 'on' && now.value !== 'on') refuse(now.by, `has this skill at "${now.value}", which is on already. Turning it on would lose that`)
    return null
  }
  // Without a word of its own, a file leaves the skill to the weaker ones. If those say off, it has to say on itself: shared settings are never touched.
  const after = action === 'off' ? ['off'] : before === undefined ? ['on'] : scope === 'user' ? [undefined] : [undefined, 'on']
  const works = after.findIndex(value => isOff(claudeStateIf(layers, layer, folder, value)) === (action === 'off'))
  if (works < 0) stronger(claudeStateIf(layers, layer, folder, after.at(-1)))
  const change = { via: 'json', agent: 'claude-code', file, path: ['skillOverrides', folder], before, after: after[works] }, why = refusalOf(change)
  if (why) throw new FileRefusal(file, why)
  return { changes: [change], notes: [...claudeNotes(c, change), ...privateNote(c, file)] }
}
function claudeNotes(c, { file, before }) {
  const { scope, folder, project, places } = c, notes = [], mine = c.of('claude-code'), claude = places.filter(p => p.agent === 'claude-code')
  if (before !== undefined && !['on', 'off'].includes(before)) notes.push({ kind: 'value-lost', value: before })
  const twins = claude.filter(p => p.folder === folder && !mine.includes(p)).map(p => p.entry)
  if (twins.length) notes.push({ kind: 'same-name', paths: twins.map(c.show) })
  const commands = commandsOf(c)
  if (commands.length) notes.push({ kind: 'command', paths: commands.map(c.show) })
  const others = unique(claude.filter(p => p.folder !== folder && p.scope === scope && mine.some(m => m.real === p.real)).map(p => p.folder))
  if (others.length) notes.push({ kind: 'other-name', names: others })
  if (scope === 'repo') notes.push(...localNotes(c, file))
  return notes
}
/** What is to be known about the settings of a project that are not shared. */
export function localNotes(c, file) {
  const { project } = c, notes = []
  if (realOf(project.root) !== project.mainReal) notes.push({ kind: 'this-worktree' })
  else if (hasWorktrees(project)) notes.push({ kind: 'all-worktrees' })
  if (project.inRepo && !isThere(file) && c.once('untracked', () => spawnSync('git', ['-C', project.root, 'check-ignore', '-q', '--', file], { stdio: 'ignore', timeout: 2000 }).status === 1)) notes.push({ kind: 'untracked', file: c.show(file) })
  return notes
}
/** Commands of Claude Code with the name of the skill. */
const commandsOf = c => unique([path.join(claudeConfigDir(c.home), 'commands'), ...dirsBetween(c.cwd, c.project.root).map(dir => path.join(dir, '.claude/commands'))]).map(dir => path.join(dir, `${c.folder}.md`)).filter(isThere)
const hasWorktrees = ({ root }) => listOf(path.join(root, '.git/worktrees')).length > 0

// ---- Codex: a rule for the real path of a SKILL.md, always in the settings of the user ----
const COMMENT = /^\s*#|["'\w]\s+#/
/** How many lines with a comment are not in the text any more. */
function lostComments(before, after) {
  const left = new Map()
  for (const line of after.split(/\r?\n/)) left.set(line, (left.get(line) || 0) + 1)
  return before.split(/\r?\n/).filter(line => { const n = left.get(line) || 0; left.set(line, n - 1); return n < 1 && COMMENT.test(line) }).length
}
/** What Codex makes of its settings with these skills turned on or off. `known`: what it said before. The same question is not asked twice. */
function askCodex(text, skills, enabled, { cwd, known }) {
  const key = crypto.createHash('sha1').update(JSON.stringify([text, skills, enabled, cwd])).digest('hex')
  if (known?.key === key) return known
  const said = editCodexSkills(text, skills.map(skill => ({ skill, enabled })), { cwd })
  return said.ok ? { key, ok: true, was: skills.map(skill => said.before.get(skill)), comments: lostComments(text, said.text) } : { key, ok: false, why: said.why }
}
/** The same for many skills in one question: each has a state before and after, and one that Codex does not turn is no reason against the others. */
function askCodexEach(text, skills, enabled, { cwd, known }) {
  const key = crypto.createHash('sha1').update(JSON.stringify(['each', text, skills, enabled, cwd])).digest('hex')
  if (known?.key === key) return known
  const said = editCodexSkills(text, skills.map(skill => ({ skill, enabled })), { cwd, each: true })
  return said.ok ? { key, ok: true, was: skills.map(skill => said.before.get(skill) ?? null), now: skills.map(skill => said.after.get(skill) ?? null), comments: lostComments(text, said.text) } : { key, ok: false, why: said.why }
}
function codexConfig({ home, refuse }) {
  const file = path.join(codexHome(home), 'config.toml')
  let text = ''
  if (isThere(file)) {
    if (isBlockedCredentialFile(file)) refuse(file, 'cannot be read')
    try { if (!fs.statSync(file).isFile()) refuse(file, 'is not a regular file'); text = fs.readFileSync(file, 'utf8') } catch (err) { if (err instanceof Refusal) throw err; refuse(file, err.code === 'ENOENT' ? 'is a link to a file that is not there' : 'cannot be read') }
  }
  return { file, text }
}
/** The settings of Codex, once it is sure that they can be changed at all. */
function codexToChange(c) {
  const { refuse } = c, { file, text } = codexConfig(c)
  if (!codexCommand()) refuse(file, 'can only be changed by Codex itself, and the codex command was not found')
  if (hasRelativeSkillRule(text)) refuse(file, 'has a skill rule with a relative path, so it is not known which skill that is about. Please write the whole path first')
  // The same look at the file that comes before the change, without asking Codex once more.
  const why = refusalOf({ via: 'path', path: realOf(file), after: { kind: 'absent' } })
  if (why) throw new Refusal(file, why)
  return { file, text }
}
const BY_NAME = '. That is usually a rule with a name or with ~. Please change it by hand first'
function planCodex(c) {
  const { action, refuse } = c, { file, text } = codexToChange(c), enabled = action === 'on'
  let skills = unique(c.of('codex').map(p => realOf(path.join(p.real, 'SKILL.md')))), said = askCodex(text, skills, enabled, c)
  if (said.ok && said.was.includes(enabled)) { // some are as they should be already, and must not get a rule
    skills = skills.filter((_, i) => said.was[i] !== enabled)
    if (!skills.length) return null
    said = askCodex(text, skills, enabled, c)
  }
  if (!said.ok) refuse(file, `could not be changed by Codex: ${said.why}${/^another rule/.test(said.why) ? BY_NAME : ''}`)
  return { changes: codexChanges(c, file, skills), notes: codexNotes(c, file, skills, said.comments), said }
}
const codexChanges = (c, file, skills) => skills.map(skill => ({ via: 'codex-skill', agent: 'codex', file, skill, before: c.action !== 'on', after: c.action === 'on', cwd: c.cwd }))
function codexNotes(c, file, skills, comments) {
  const { scope } = c, notes = [], root = realOf(c.project.root) + path.sep, outside = skills.filter(p => !p.startsWith(root))
  if (scope === 'repo') notes.push({ kind: 'user-file', file: c.show(file) })
  if (scope === 'repo' && outside.length) notes.push({ kind: 'linked', paths: outside.map(c.show) })
  if (scope === 'repo' && (hasWorktrees(c.project) || realOf(c.project.root) !== c.project.mainReal)) notes.push({ kind: 'one-folder' })
  if (comments) notes.push({ kind: 'comment-lost', file: c.show(file), n: comments })
  const profiles = listOf(path.dirname(file)).filter(n => n.endsWith('.config.toml')).map(n => path.join(path.dirname(file), n)).filter(f => { try { return !isBlockedCredentialFile(f) && isFile(f) && /skills/.test(fs.readFileSync(f, 'utf8')) } catch { return false } })
  if (profiles.length) notes.push({ kind: 'profile', files: profiles.map(c.show) })
  notes.push(...privateNote(c, file))
  return notes
}

// ---- OpenCode: a permission for the folder name, always in the settings for all projects ----
/** The settings of OpenCode, once it is sure what they say and that they can be changed: { layers, file, text }. */
const openCodeToChange = c => c.once('opencode', () => {
  const { show, refuseFile } = c, layers = openCodeLayers(c.where), bad = layers.find(l => l.status === 'unknown'), file = openCodeFile(c.home)
  if (bad) throw new FileRefusal(bad.file, `It is not known what opencode does here${bad.file ? `. ${show(bad.file)}` : ''}: ${bad.why}`)
  const shared = openCodeSharedWith(layers, file, c)
  if (shared) refuseFile(file, shared === file ? 'counts for a project too, where everyone shares it. So this app does not change it here' : `is the same file as ${show(shared)}, which everyone in this project shares. Please make it a file of its own first`)
  const why = refusalOf({ via: 'path', path: realOf(file), after: { kind: 'absent' } })
  if (why) throw new FileRefusal(file, why)
  let bytes = null
  if (isThere(file)) try { bytes = readSafely(file) ?? refuseFile(file, 'cannot be read') } catch (err) { if (err instanceof Refusal) throw err; refuseFile(file, err.code === 'ENOENT' ? 'is a link to a file that is not there' : 'cannot be read') }
  return { layers, file, text: bytes ? new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) : '' }
})
function planOpenCode(c) {
  const { action, folder, refuse, show } = c, config = openCodeToChange(c), { layers, file } = config
  if (isPattern(folder)) refuse(file, 'cannot hold this folder name: opencode would take it for more than one skill')
  const isWanted = some => openCodeState(some, folder).value === action
  if (isWanted(layers) && isWanted(layers.filter(l => l.scope === 'user'))) return null
  const { change, layers: then, against } = openCodeTurn(config, folder, action)
  if (!change) {
    const by = against.by ?? file, own = by === file, v1 = against.v1 ? ' in version 1 of opencode' : ''
    refuse(by, `${own ? 'has another rule that is stronger' : 'is stronger'}${v1}, and has this skill ${against.value}. This change would have no effect ${v1 ? 'there' : 'here'}`)
  }
  const wrong = refusalOf(change)
  if (wrong) throw new FileRefusal(file, wrong)
  return { changes: [change], notes: [...openCodeNotes(c, change, openCodeState(then, folder).agents), ...privateNote(c, file, { always: true })] }
}
function openCodeNotes(c, change, agents) {
  const { folder, show, openPlaces, picked } = c, notes = [], mine = c.of('opencode'), real = mine.some(p => p.real === picked) ? picked : mine[0].real, twins = openPlaces.filter(p => p.folder === folder && p.real !== real)
  if (change.before === 'ask' && change.path.at(-1) === folder) notes.push({ kind: 'opencode-value-lost', value: change.before })
  if (twins.length) notes.push({ kind: 'opencode-same-name', paths: twins.map(p => show(p.entry)) })
  const others = unique(openPlaces.filter(p => p.folder !== folder && p.scope === c.scope && mine.some(m => m.real === p.real)).map(p => p.folder))
  if (others.length) notes.push({ kind: 'opencode-other-name', names: others })
  if (agents.length) notes.push({ kind: 'opencode-agent', names: agents })
  const called = unique(mine.map(nameOf).filter(name => name && name !== folder))
  if (change.via === 'json' && called.length) notes.push({ kind: 'opencode-v1-name', names: called })
  return notes
}
/** The name that a SKILL.md gives itself, or undefined. */
const nameOf = p => /^name:\s*["']?(.*?)["']?\s*$/m.exec(headOf(p))?.[1]
const SHARED_BY_ALL = 'In a project, opencode reads this from opencode.json, which everyone in the project shares. So this app does not change it here'
/** Is this about a skill that OpenCode has in the project, and nothing else? */
function isOnlyShared({ action, scope, astray, places, openPlaces, picked }, who, found) {
  if (action === 'delete') return false
  if (who === 'opencode') return scope === 'repo' ? astray?.scope !== 'user' : astray?.scope === 'repo'
  if (who !== 'all') return false
  const inProject = openPlaces.some(p => p.scope === 'repo' && p.real === picked) && !places.some(p => p.real === picked)
  return inProject && (scope === 'repo' || !!astray)
}
/** What becomes of a skill in OpenCode when the others change in a project: nothing, and that is said when it is not as wanted there. */
function openCodeLeft(c) {
  if (c.scope !== 'repo' || !c.of('opencode').length) return []
  const { value } = openCodeState(c.once('opencode layers', () => openCodeLayers(c.where)), c.folder)
  return value === c.action ? [] : [{ kind: 'opencode-project', state: value }]
}

// ---- deleting: the folder or the link goes into the undo copy, and with it the settings that were only about it ----
/** What goes. Two names of one place, as when a whole skills folder is a link, are one. */
function targetsOf(c, agents) {
  const chosen = agents.flatMap(c.of), targets = new Map()
  for (const p of chosen) {
    const at = path.join(realOf(path.dirname(p.entry)), p.folder)
    if (!targets.has(at)) targets.set(at, { ...p, at })
  }
  return { chosen, targets: [...targets.values()] }
}
const mdOf = p => realOf(path.join(p.real, 'SKILL.md'))
/** The rules that Codex has for these skills by their path, and the text without them. Those with ~ or a name are about whatever is installed there later too, so they stay. */
function rulesFor(c) {
  const going = c.of('codex'), left = c.places.filter(p => p.agent === 'codex' && !going.includes(p)), mds = unique(going.map(mdOf)), { file, text } = codexConfig(c)
  if (!mds.length || !/skills/.test(text)) return { file, text, mds, rest: text, blocks: [], shared: [] }
  let all = []
  try { all = codexRules(text) } catch { c.refuse(file, UNREADABLE_TOML) }
  const lead = block => { const p = tomlGet(block.split('\n'), 'path'); return typeof p === 'string' && path.isAbsolute(p) ? realOf(p) : null }
  const shared = left.filter(p => mds.includes(mdOf(p))), free = mds.filter(md => !shared.some(p => mdOf(p) === md)), blocks = unique(all.filter(b => free.includes(lead(b))))
  return { file, text, mds: free, rest: blocks.reduce(withoutRule, text), blocks, shared: all.some(b => mds.includes(lead(b))) ? shared : [] }
}
/** Would a rule that stays turn the skill off again, if it came back? Without asking Codex. */
function staysOff(c, rest, mds) {
  const rules = codexRules(rest).map(b => b.split('\n')).filter(l => tomlBool(l, 'enabled') === false), names = c.of('codex').filter(p => mds.includes(mdOf(p))).flatMap(p => [path.basename(path.dirname(mdOf(p))), nameOf(p)])
  const inline = /^\s*(skills\s*\.\s*)?config\s*=/m.test(rest) && mds.some(md => rest.includes(JSON.stringify(md)) || rest.includes(`'${md}'`))
  return inline || rules.some(l => { const p = tomlGet(l, 'path'), name = tomlGet(l, 'name'); return typeof p === 'string' && p.startsWith('~') ? mds.includes(realOf(path.join(c.home, p.slice(1)))) : name !== null && names.includes(name) })
}
/** The first lines of a SKILL.md. It can be a link to a file with passwords, and that is not opened. */
function headOf(p) {
  const file = mdOf(p)
  if ([path.join(p.entry, 'SKILL.md'), file].some(isBlockedCredentialFile)) return ''
  try { return isFile(file) ? fs.readFileSync(file, 'utf8').slice(0, 4096) : '' } catch { return '' }
}

function deleteRules(c) {
  const { refuse, show } = c, { file, text, mds, rest, blocks, shared } = rulesFor(c), changes = blocks.map(block => ({ via: 'codex-rule', agent: 'codex', file, block })), notes = []
  let said = null
  if (blocks.length) {
    if (!codexCommand()) refuse(file, 'has a rule for this skill. Only Codex can tell whether it can go, and the codex command was not found')
    const why = refusalOf(changes[0])
    if (why) throw new Refusal(file, why)
    const key = crypto.createHash('sha1').update(JSON.stringify([rest, c.cwd])).digest('hex')
    if (c.known?.key === key) said = c.known
    else {
      const answer = editCodexSkills(rest, [], { cwd: c.cwd })
      said = answer.ok ? { key, ok: true, off: mds.some(md => answer.before.get(md) === false) } : { key, ok: false, why: answer.why }
    }
    if (!said.ok) refuse(file, `could not be checked by Codex: ${said.why}`)
    notes.push(...privateNote(c, file))
  }
  if (shared.length) notes.push({ kind: 'rule-kept', file: show(file), paths: shared.map(p => show(p.entry)) })
  if (mds.length && /skills/.test(rest) && (said ? said.off : staysOff(c, rest, mds))) notes.push({ kind: 'rule-stays', file: show(file) })
  return { changes, notes, said }
}
/** Claude Code goes by the name. So its setting only goes when no other skill has that name, here or in another worktree that reads the same file. */
function deleteOverride(c, twins) {
  const { scope, folder, project, show } = c, file = scope === 'user' ? path.join(claudeConfigDir(c.home), 'settings.json') : path.join(project.root, '.claude/settings.local.json')
  const others = claudeLayers(c.where).filter(l => !isSame(l.file, file) && l.file !== file && Object.hasOwn(l.overrides, folder) && l.overrides[folder] === 'off').map(l => ({ kind: 'setting-stays', file: show(l.file) }))
  const { status, why, overrides } = readOverrides(file), shared = scope === 'repo' ? sharedAs(c, file) : null
  if (status === 'ignored') return { changes: [], notes: [{ kind: 'setting-unread', file: show(file), why }] }
  if (folder === '__proto__' || !Object.hasOwn(overrides, folder)) return { changes: [], notes: twins.length ? [] : others }
  if (twins.length) return { changes: [], notes: overrides[folder] === 'off' ? [{ kind: 'setting-kept', file: show(file) }] : [] }
  if (shared) return { changes: [], notes: overrides[folder] === 'off' ? [{ kind: 'setting-stays', file: show(shared) }] : [] }
  const change = { via: 'json', agent: 'claude-code', file, path: ['skillOverrides', folder], before: overrides[folder], after: undefined }, wrong = refusalOf(change)
  if (wrong) throw new Refusal(file, wrong)
  return { changes: [change], notes: [...others, ...privateNote(c, file)] }
}
/** Skills with this name in the other folders that Git has checked out from the same project. */
function inOtherWorktrees({ project, folder }) {
  const main = project.mainReal, here = realOf(project.root)
  const roots = [main, ...listOf(path.join(main, '.git/worktrees')).flatMap(name => { const file = path.join(main, '.git/worktrees', name, 'gitdir'); try { return isFile(file) ? path.dirname(fs.readFileSync(file, 'utf8').trim()) : [] } catch { return [] } })]
  return unique(roots.map(realOf)).filter(dir => dir !== here).map(dir => path.join(dir, '.claude/skills', folder)).filter(p => isFile(path.join(p, 'SKILL.md')))
}
function planDelete(c, agents) {
  const { scope, folder, project, places, show, refuse } = c, { chosen, targets } = targetsOf(c, agents), notes = [], goes = new Set(chosen.map(p => `${p.agent}:${p.entry}`)), root = backupRootOf(c.home)
  // What is reached through a link above it is not a copy of ours: moving it would take it away from wherever that leads.
  const away = targets.find(t => !isOwnRoot(path.dirname(t.entry), c.where))
  if (away) refuse(away.entry, `is really ${show(away.at)}, because a folder above it is a link that leads out of the skill folders. Deleting it would take away the original. You can turn it off instead`, { turnOff: true })
  const changes = targets.map(({ agent, entry }) => {
    try { return { via: 'tree', agent, from: entry, identity: identityOf(entry) } } catch (err) { if (!err.code) throw err; return refuse(entry, 'cannot be read completely, so it cannot be moved safely') }
  })
  // What must not be hurt by it
  const folders = targets.filter((_, i) => changes[i].identity.kind === 'dir')
  for (const t of folders) if (within(realOf(c.cwd), t.at)) refuse(t.entry, 'is the folder that mamemop was started in, or above it. Please start mamemop somewhere else')
  const users = usersOf(targets.map(t => t.at), c.where), hurt = users.filter(p => p.scope !== 'other' && !goes.has(`${p.agent}:${p.entry}`))
  if (hurt.length) {
    const breaks = unique(hurt.map(p => `${show(p.entry)} (${NAMES[p.agent]})`))
    refuse(targets[0].entry, `cannot be deleted alone, because this would stop working: ${breaks.join(', ')}. You can turn it off instead`, { turnOff: true, breaks })
  }
  for (const change of changes) { const why = refusalOf(change, { homeDir: c.home }); if (why) throw new Refusal(change.from, why) }

  // What stays, and what becomes of it
  const links = targets.filter((t, i) => changes[i].identity.kind === 'symlink' && !folders.some(f => within(t.real, f.at)))
  if (links.length) notes.push({ kind: 'link-only', paths: unique(links.map(t => show(t.real))) })
  const inside = unique(changes.flatMap(({ identity }) => (identity.entries ?? []).map(entryOf).filter(e => e.kind !== 'd' && e.rel.endsWith('/SKILL.md')).map(e => path.basename(path.dirname(e.rel)))))
  if (inside.length) notes.push({ kind: 'inside', names: inside })
  const isGoing = p => goes.has(`${p.agent}:${p.entry}`), twins = places.filter(p => !isGoing(p) && p.folder === folder && agents.includes(p.agent)), same = places.filter(p => !isGoing(p) && !twins.includes(p) && targets.some(t => t.real === p.real))
  const claudeGoes = agents.includes('claude-code'), elsewhere = claudeGoes && scope === 'repo' ? inOtherWorktrees(c) : [], claudeTwins = [...twins.filter(p => p.agent === 'claude-code').map(p => p.entry), ...elsewhere]
  const stay = unique([...twins, ...same].map(p => p.entry).concat(elsewhere))
  if (stay.length) notes.push({ kind: 'stays', paths: stay.map(show) })
  if (claudeGoes) {
    const part = deleteOverride(c, claudeTwins), commands = commandsOf(c)
    changes.push(...part.changes); notes.push(...part.notes)
    if (commands.length && !claudeTwins.length) notes.push({ kind: 'command-runs', name: folder, paths: commands.map(show) })
  }
  const rules = agents.includes('codex') ? deleteRules(c) : { changes: [], notes: [], said: null }
  changes.push(...rules.changes); notes.push(...rules.notes)
  // OpenCode goes by the name too, and what it has set for it is not looked after here.
  const open = hasOpenCode(c.home) && openCodeState(openCodeLayers(c.where), folder)
  if (open && open.value === 'off') notes.push({ kind: 'opencode-stays', file: show(open.by) })
  const broken = users.filter(p => p.scope === 'other')
  if (broken.length) notes.push({ kind: 'breaks', places: broken.map(p => ({ agent: p.agent, path: show(p.entry) })) })
  if (scope === 'repo' && project.inRepo && hasWorktrees(project)) notes.push({ kind: 'one-worktree' })
  notes.push({ kind: 'copy-stays' })
  if (isThere(path.join(c.home, '.git')) && spawnSync('git', ['-C', c.home, 'check-ignore', '-q', '--', path.join(root, 'x')], { stdio: 'ignore', timeout: 2000 }).status === 1) notes.push({ kind: 'copy-untracked' })
  notes.push({ kind: 'not-searched' })
  return { changes, notes, said: rules.said }
}

/** Codex is on this Mac when there is something to run, or settings of it. */
const hasCodex = home => !!codexCommand() || isThere(path.join(codexHome(home), 'config.toml'))
/** Does this plan need an answer from Codex? Then it takes a while, and planLater() is the one to call from a screen. */
export function asksCodex(request, where = {}) {
  if (['claude-code', 'opencode'].includes(request.who) || !codexCommand()) return false
  const c = contextOf(request, where)
  if (c.astray) return false
  if (request.action !== 'delete') return c.of('codex').length > 0
  try { return rulesFor(c).blocks.length > 0 } catch (err) { if (err instanceof Refusal) return false; throw err }
}

/** Every place that a request for one skill is about, when skills in different folders share its name: whatever is done to the chosen one is done to them too. */
function copiesNote(c, agents) {
  const at = [...new Map(agents.flatMap(c.of).map(p => [p.entry, p])).values()]
  return new Set(at.map(p => p.real)).size > 1 ? [{ kind: 'copies', places: at.map(p => ({ path: c.show(p.entry), real: p.real, chosen: p.real === c.picked })) }] : []
}
const QUIET = new Set(['not-there', 'already', 'private', 'user-file'])
/** Can this plan for one skill be carried out without showing it first? Only when it does what it looks like: any note that is not known to be harmless has to be read before. */
export const isQuick = plan => plan.ok && plan.notes.every(n => QUIET.has(n.kind))

/** The tools that a request is about, of those that are set up here. */
function agentsFor(c, who) {
  const { action, scope, project, home, refuse } = c
  if (scope === 'repo' && realOf(project.root) === realOf(home)) refuse(project.root, 'is your home folder, so there is no project here with settings of its own')
  const isHere = { 'claude-code': true, codex: action === 'delete' || hasCodex(home), opencode: action !== 'delete' && hasOpenCode(home) }
  if (who === 'opencode' && action === 'delete') throw new Refusal(null, 'This app does not delete skills for opencode alone')
  if (who !== 'all' && !isHere[who]) throw new Refusal(null, `${NAMES[who]} is not set up on this Mac`)
  if (who === 'all') return Object.keys(NAMES).filter(agent => isHere[agent] && !(agent === 'opencode' && scope === 'repo'))
  return [who]
}

const PLANS = { 'claude-code': planClaude, codex: planCodex, opencode: planOpenCode }
const listed = names => names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]
/** The plan for one skill folder, or why there is none. Only reads. @returns {Plan | Refused} */
export function planSkill(request, where = {}) {
  const c = contextOf(request, where), { action, scope, folder, refuse } = c
  try {
    const agents = agentsFor(c, request.who), found = agents.filter(agent => c.of(agent).length)
    const inOtherScope = p => refuse(p.entry, scope === 'user' ? 'belongs to this project, not to all projects' : 'is there for all projects, and not a skill of this one', { elsewhere: true })
    // What is only in the project can be turned on or off in opencode nowhere, and what is there for all projects can be on This Mac.
    if (isOnlyShared(c, request.who, found)) throw new Refusal(null, SHARED_BY_ALL)
    if (found.length && c.astray) inOtherScope(c.astray)
    if (!found.length) {
      const near = [...c.places, ...c.openPlaces].filter(p => agents.includes(p.agent)), other = near.find(p => p.folder === folder), spelled = near.find(p => p.scope === scope && p.folder.toLowerCase() === folder.toLowerCase())
      if (other) inOtherScope(other)
      if (spelled) refuse(spelled.entry, `is spelled differently from "${folder}", and the spelling counts`)
      throw new Refusal(null, `${listed(agents.map(a => NAMES[a]))} ${agents.length > 1 ? 'have' : 'has'} no skill folder with the name "${folder}" here`)
    }
    const changes = [], notes = copiesNote(c, found)
    let said = null
    if (action === 'delete') {
      const part = planDelete(c, found)
      changes.push(...part.changes); notes.push(...agents.filter(a => !found.includes(a)).map(agent => ({ kind: 'not-there', agent })), ...part.notes); said = part.said
    } else for (const agent of agents) {
      if (!found.includes(agent)) { notes.push({ kind: 'not-there', agent }); continue }
      const part = PLANS[agent](c)
      if (!part) { notes.push({ kind: 'already', agent, action }); continue }
      changes.push(...part.changes); notes.push(...part.notes); said = part.said ?? said
    }
    const left = request.who === 'all' && action !== 'delete' ? openCodeLeft(c) : []
    if (!changes.length) throw new Refusal(null, `This skill is ${action} already${left.length ? `, apart from opencode. ${SHARED_BY_ALL}` : ''}`)
    notes.push(...left)
    return { ok: true, label: `skill-${action}`, changes, notes, seen: JSON.parse(JSON.stringify([changes, notes])), codex: said }
  } catch (err) { if (err instanceof Refusal) return err.answer; throw err }
}

// ---- many skills in one plan ----
/** The changes for many skills, each to what the one before it leaves. The first one can turn a word for all skills into a list, which then has the others in it too. */
function openCodeChanges(c, ids) {
  if (!ids.length) return []
  const changes = [], { action } = c
  let now = openCodeToChange(c)
  for (const id of ids) {
    const { change, text, layers } = openCodeTurn(now, id, action), first = changes[0]
    if (first && typeof first.after === 'object' && change.via === 'json') first.after = { ...first.after, [id]: change.after }
    else changes.push(change)
    now = { ...now, text, layers }
  }
  if (ids.some(id => openCodeAgainst(now.layers, id, action))) c.refuseFile(now.file, 'cannot be changed for all of these skills at once')
  return changes
}
/** One note of each kind for each file, with what all of them name. */
function mergeNotes(notes) {
  const out = new Map()
  for (const note of notes) {
    const key = `${note.kind} ${note.file ?? ''}`, at = out.get(key) ?? {}
    out.set(key, Object.fromEntries(Object.entries(note).map(([k, v]) => [k, Array.isArray(v) ? unique([...(at[k] ?? []), ...v]) : v])))
  }
  return [...out.values()]
}
/**
 * The plan for many skills at once, as one change that is undone as one. A skill is known by where it really is, so one of the same name somewhere else is never taken for it.
 * A skill that one of the tools cannot turn is left out for all of them, with the reason. What is wrong with a whole settings file stops everything. Only reads, and asks Codex at most once.
 * @param {BulkRequest} request @returns {Plan & { items: BulkItem[] } | Refused & { items?: BulkItem[] }}
 */
export function planSkills(request, where = {}) {
  const c = contextOf({ ...request, folder: null, real: null }, where), { action, scope, show } = c, enabled = action === 'on'
  try {
    const agents = agentsFor(c, request.who), reals = new Map(request.items.map(({ name, real }) => [realOf(real), name]))
    const items = [...reals].map(([real, name]) => {
      const all = [...c.places, ...c.openPlaces].filter(p => p.real === real && agents.includes(p.agent)), mine = all.filter(p => p.scope === scope), of = agent => mine.filter(p => p.agent === agent)
      const names = unique(of('claude-code').map(p => p.folder)), mds = unique(of('codex').map(mdOf)), ids = unique(of('opencode').map(p => p.folder))
      return { name, real, names, mds, ids, away: !mine.length && all.length > 0, why: null, parts: [] }
    })
    if (request.who === 'opencode' && scope === 'repo') throw new Refusal(null, SHARED_BY_ALL)
    const isHere = it => it.names.length + it.mds.length + it.ids.length > 0, elsewhere = scope === 'user' ? 'this project, not to all projects' : 'all projects, not only to this one'
    if (!items.some(isHere) && items.some(it => it.away)) throw new Refusal(null, `These skills belong to ${elsewhere}`, { elsewhere: true })
    for (const it of items) if (it.away) it.why = `It belongs to ${elsewhere}`

    for (const it of items) try {
      for (const folder of it.names) {
        const part = planClaude(named(c, folder))
        if (part) it.parts.push({ agent: 'claude-code', folder, ...part })
      }
      for (const id of it.ids) {
        const part = planOpenCode(named({ ...c, picked: it.real }, id))
        if (part) it.parts.push({ agent: 'opencode', id, ...part })
      }
    } catch (err) { if (!(err instanceof Refusal) || err instanceof FileRefusal) throw err; it.why = err.message }

    const asked = items.filter(it => !it.why && it.mds.length), all = unique(asked.flatMap(it => it.mds))
    let said = null, config = null
    if (all.length) {
      const { file, text } = codexToChange(c)
      if (!isToml(text)) c.refuse(file, UNREADABLE_TOML)
      config = file; said = askCodexEach(text, all, enabled, c)
      if (!said.ok) c.refuse(file, `could not be changed by Codex: ${said.why}`)
      for (const it of asked) for (const md of it.mds) {
        const i = all.indexOf(md)
        if (said.was[i] === null) it.why = 'Codex does not list this skill'
        else if (said.now[i] !== enabled) it.why = `${show(file)} has another rule that decides about this skill${BY_NAME}`
        else if (said.was[i] !== enabled) it.parts.push({ agent: 'codex', md })
      }
    }
    // One setting can be about several skills. When one of them stays as it is, so do the others.
    const holds = it => [...it.names.map(n => `name ${n}`), ...it.mds, ...it.ids.map(id => `opencode ${id}`)]
    for (let stuck = items.filter(it => it.why); stuck.length;) {
      const held = new Set(stuck.flatMap(holds))
      stuck = items.filter(it => !it.why && holds(it).some(h => held.has(h)))
      for (const it of stuck) it.why = 'It shares a setting with a skill that stays as it is'
    }

    const turned = items.filter(it => !it.why && it.parts.length), told = items.map(it => {
      const state = turned.includes(it) ? 'change' : it.why || !isHere(it) ? 'skipped' : 'already'
      return { name: it.name, real: it.real, state, why: it.why, agents: state === 'change' ? agents.filter(a => it.parts.some(p => p.agent === a)) : [] }
    })
    if (!turned.length) throw new Refusal(null, told.every(it => it.state === 'already') ? `These skills are ${action} already` : `None of these skills can be turned ${action} here`, { items: told })
    const parts = turned.flatMap(it => it.parts.map(p => ({ ...p, name: it.name }))), claude = [...new Map(parts.filter(p => p.folder !== undefined).map(p => [p.folder, p])).values()], mds = unique(parts.flatMap(p => p.md ?? [])), open = [...new Map(parts.filter(p => p.id !== undefined).map(p => [p.id, p])).values()]
    // Names that are in use for something else too. All names of a skill change here, so its own are none of them.
    const own = p => p.scope === scope && turned.some(it => it.real === p.real), twins = c.places.filter(p => p.agent === 'claude-code' && !own(p) && claude.some(x => x.folder === p.folder)), openTwins = c.openPlaces.filter(p => !own(p) && open.some(x => x.id === p.folder))
    const notes = mergeNotes([
      ...claude.flatMap(p => p.notes.filter(n => !['same-name', 'other-name'].includes(n.kind)).map(n => n.kind === 'value-lost' ? { kind: n.kind, values: [`${p.name} ("${n.value}")`] } : n)),
      ...(twins.length ? [{ kind: 'same-name', paths: twins.map(p => show(p.entry)) }] : []),
      ...(mds.length ? codexNotes(c, config, mds, said.comments) : []),
      ...open.flatMap(p => p.notes.filter(n => !['opencode-same-name', 'opencode-other-name'].includes(n.kind)).map(n => n.kind === 'opencode-value-lost' ? { kind: n.kind, values: [p.name] } : n)),
      ...(openTwins.length ? [{ kind: 'opencode-same-name', paths: openTwins.map(p => show(p.entry)) }] : []),
      ...(request.who === 'all' ? unique(c.openPlaces.filter(own).map(p => p.folder)).flatMap(folder => openCodeLeft(named(c, folder))) : []),
    ])
    const changes = [...claude.flatMap(p => p.changes), ...(mds.length ? codexChanges(c, config, mds) : []), ...openCodeChanges(c, open.map(p => p.id))]
    return { ok: true, label: `skills-${action}`, changes, notes, items: told, seen: JSON.parse(JSON.stringify([changes, notes, told])), codex: said }
  } catch (err) { if (err instanceof Refusal) return err.answer; throw err }
}

// ---- without standing still ----
const HERE = fileURLToPath(import.meta.url)
/** The same, for one skill or for many, in a process of its own, because Codex can take seconds: done(plan) is called once, unless the function that this gives back was called before. */
export function planLater(request, { home, cwd }, done) {
  let out = '', over = false
  const child = spawn(process.execPath, [HERE, 'plan'], { stdio: ['pipe', 'pipe', 'ignore'] })
  const end = () => {
    if (over) return
    over = true
    let plan
    try { plan = JSON.parse(out) } catch { plan = { ok: false, why: 'This could not be checked', file: null } }
    done(plan)
  }
  child.stdout.setEncoding('utf8').on('data', text => { out += text })
  child.on('error', end)
  child.on('close', end)
  child.stdin.on('error', () => {}) // it can be stopped before it has read everything
  child.stdin.end(JSON.stringify({ request, where: { home, cwd } })) // many skills do not fit into an argument
  return () => { over = true; child.kill('SIGTERM') }
}
if (process.argv[2] === 'plan' && process.argv[1] && realOf(process.argv[1]) === realOf(HERE)) {
  const { request, where } = JSON.parse(fs.readFileSync(0, 'utf8'))
  process.stdout.write(JSON.stringify((request.items ? planSkills : planSkill)(request, where)))
}
