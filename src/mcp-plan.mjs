// What turning an MCP server on or off means: which setting in which file changes, from what to what, and what else the user has to know. Nothing is written here;
// changes.mjs carries out what this says. Only settings that belong to the user alone are ever changed: a file that a project shares is refused, also when a link leads to it.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { changedText, isToml, refusalOf, stateOf, tomlSwitch, UNREADABLE_TOML } from './changes.mjs'
import { findProject } from './collect.mjs'
import { fileReader, jsonReader, openCodePaths, parentMcpPaths, PROJECT_MCP_FILES, readMcp } from './mcp.mjs'
import { isBlockedCredentialFile } from './redact.mjs'
import { localNotes, privateNote } from './skill-plan.mjs'
import { claudeLayers, dirsBetween, within } from './skill-state.mjs'

/**
 * @typedef {{ action: 'on'|'off', agent: string, scope: 'global'|'repo', name: string, file: string, inherited?: boolean }} Request   file: the one that lists the server. inherited: it is in a folder above the project
 * @typedef {{ ok: true, label: string, changes: object[], notes: { kind: string }[], seen: any }} Plan   for applyChanges
 * @typedef {{ ok: false, why: string, file: string|null }} Refused
 */

const OFF_LIST = 'disabledMcpjsonServers', LOCAL = '.claude/settings.local.json', TWICE = 'lists this server in more than one place, so it is not clear which one counts'
const realOf = p => { try { return fs.realpathSync(p) } catch { return p } }
const isSame = (a, b) => { try { const x = fs.statSync(a, { bigint: true }), y = fs.statSync(b, { bigint: true }); return x.dev === y.dev && x.ino === y.ino } catch { return false } }
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const unique = list => [...new Set(list)]
class Refusal extends Error { constructor(file, why) { super(why); this.answer = { ok: false, why, file } } }

function contextOf({ home = os.homedir(), cwd = process.cwd() }) {
  const at = path.resolve(cwd), project = findProject(at), memo = new Map()
  const show = p => p === home ? '~' : p.startsWith(home + path.sep) ? '~' + p.slice(home.length) : p
  return { home, cwd: at, project, show, refuse: (file, why) => { throw new Refusal(file, `${show(file)} ${why}`) }, once: (key, make) => { if (!memo.has(key)) memo.set(key, make()); return memo.get(key) } }
}

/** All servers as they are now, or as they would be if `file` had this text. */
function serversOf({ home, project }, file, text) {
  const disk = fileReader(), real = file && realOf(file)
  const read = text === undefined ? disk : p => p === file || realOf(p) === real ? { text: text.replace(/^\uFEFF/, ''), real } : disk(p)
  return readMcp({ home, root: project.root, read, json: jsonReader(read) }).rows
}
const isIt = ({ agent, scope, name, file, inherited }) => r => r.agent === agent && r.name === name && r.file === file && (r.scope === 'global') === (scope === 'global') && (inherited === undefined || !!r.inheritedFrom === inherited)
/** Would the server be as wanted after these changes to one file? Asked of the same reader that fills the list. */
function works(c, request, changes) {
  const { file } = changes[0], old = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
  const row = serversOf(c, file, changes.reduce(changedText, old)).find(isIt(request))
  return !!row && row.enabled === (request.action === 'on')
}
/** Every place of a file that this project shares, whether the lists show it or not: in its folders, in those of the main worktree, and each .mcp.json above. */
function sharedFiles({ home, cwd, project }) {
  const own = unique([project.root, project.mainReal, ...dirsBetween(cwd, project.root)]).filter(dir => !within(realOf(home), realOf(dir))) // what is in the home folder is the user's own
  return [...own.flatMap(dir => PROJECT_MCP_FILES.filter(rel => rel !== LOCAL).map(rel => path.join(dir, rel))), ...parentMcpPaths({ home, root: project.root }).map(f => f.file)]
}
/** The shared file that `file` really is, or null: two links to one file somewhere else count too. */
const sharedAs = (c, file) => sharedFiles(c).find(p => isSame(p, file)) ?? null
const inProject = ({ home, project }, real) => [project.root, project.mainReal].some(dir => !within(realOf(home), realOf(dir)) && within(real, realOf(dir)))
/** What is at a path, for `seen`. Nothing is read that is, or is reached through, a file with sign-ins, and no folder is looked into. */
function lookAt(file) {
  if (isBlockedCredentialFile(file)) return [[file, 'closed']]
  return unique([file, realOf(file)]).map(p => [p, fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory() ? 'folder' : stateOf(p)])
}
function mustBeWritable(change) { const why = refusalOf(change); if (why) throw new Refusal(change.file, why) }

// ---- Claude Code: a name in the project's own settings that are not shared, and only for servers from a .mcp.json ----
function planClaude(c, request) {
  const { refuse, show, project, home, cwd } = c, { action, name } = request
  if (realOf(project.root) === realOf(home)) refuse(project.root, 'is your home folder, so there is no project here with settings of its own')
  const file = path.join(project.root, LOCAL), real = realOf(file), shared = sharedAs(c, file) ?? (path.basename(real) !== path.basename(file) && inProject(c, real) ? real : null)
  if (shared) refuse(file, `is the same file as ${show(shared)}, which everyone in this project shares. Please make it a file of its own first`)
  const layers = claudeLayers({ home, cwd, project }), read = jsonReader()
  if (!layers.some(l => l.file === file)) refuse(file, `does not count here: in a subfolder of a worktree, Claude Code does not read it. Start mamemop in ${show(project.root)} instead`)
  if (isBlockedCredentialFile(file)) refuse(file, 'cannot be read')
  const before = listIn(c, file, read)
  if (action === 'on') { // one file that has it off is enough, and the others are not for us to change
    const stronger = unique([path.join(project.root, '.claude/settings.json'), ...layers.map(l => l.file)]).filter(f => f !== file && !isSame(f, file)).find(f => listIn(c, f, read, true)?.includes(name))
    if (stronger) refuse(stronger, 'has this server off too, and this app does not change that file here. Turning it on would have no effect')
  }
  const left = (before ?? []).filter(n => n !== name), after = action === 'off' ? [...before ?? [], name] : left.length ? left : undefined
  const change = { via: 'json', agent: 'claude-code', file, path: [OFF_LIST], before, after }
  mustBeWritable(change)
  const twins = unique(serversOf(c).filter(r => r.agent === 'claude-code' && path.basename(r.file) === '.mcp.json' && r.name === name && r.file !== request.file).map(r => show(r.file)))
  return { options: [[change]], notes: [...(twins.length ? [{ kind: 'same-name', paths: twins }] : []), ...localNotes(c, file)], read: layers.map(l => l.file).concat(path.join(project.root, '.claude/settings.json')) }
}
/** The servers that a settings file of Claude Code turns off, or undefined. loose: a file that makes no sense turns nothing off. */
function listIn(c, file, read, loose = false) {
  const found = read(file)
  if (!found || loose && !isObject(found.doc)) return undefined
  if (!found.text.trim()) return undefined
  if (!isObject(found.doc)) c.refuse(file, 'is not valid JSON')
  const list = found.doc[OFF_LIST]
  if (list === undefined || Array.isArray(list) && list.every(n => typeof n === 'string')) return list
  return loose ? undefined : c.refuse(file, `has something else than a list of names for ${OFF_LIST}`)
}

// ---- the other tools: a switch beside the server, only in the settings for all projects ----
// paths: where the server is in the file. key: the switch that the tool itself knows.
const plain = key => (doc, name) => ({ key, paths: [['mcpServers', name]].filter(() => isObject(doc.mcpServers?.[name])) })
const SWITCHES = {
  cursor: plain('disabled'), antigravity: plain('disabled'), pi: plain('enabled'),
  // Under mcp.servers, the format of version 2, OpenCode goes by "disabled" and does not know "enabled".
  opencode: (doc, name) => { const paths = openCodePaths(doc, name); return { key: paths[0]?.[1] === 'servers' && paths[0].length === 3 ? 'disabled' : 'enabled', paths } },
}
const OFF = { enabled: false, disabled: true }

/** The shared file of this project that `file` really is, or null: one of its settings files, or anything in its folder. */
function projectFile(c, file) {
  const real = realOf(file)
  return sharedAs(c, file) ?? (inProject(c, real) ? real : null)
}
/** Is this a place that can be changed for the user alone? That is said before anything else. */
function mayChange(c, { agent, scope, file }) {
  const { refuse, show } = c
  if (agent === 'claude-code') return scope === 'repo' && path.basename(file) === '.mcp.json' || refuse(file, 'lists this server, and Claude Code has no switch for it there. It can only turn servers from a .mcp.json file on or off')
  if (agent !== 'codex' && !Object.hasOwn(SWITCHES, agent)) refuse(file, 'belongs to a tool that has no switch for its servers')
  if (scope !== 'global') refuse(file, 'is shared by everyone in this project, so this app does not change it')
  const shared = projectFile(c, file)
  if (shared) refuse(file, shared === file ? 'is part of this project, where everyone shares it. So this app does not change it here' : `is the same file as ${show(shared)}, which is part of this project. Please make it a file of its own first`)
}
function planSwitch(c, request) {
  const { show } = c, { action, agent, name, file } = request
  const options = agent === 'codex' ? codexOptions(c, request) : jsonOptions(c, request)
  for (const change of options.flat()) mustBeWritable(change)
  // A project can have a word of its own about the same server, and another file of the tool can list it too.
  const on = serversOf(c).filter(r => r.agent === agent && r.name === name && r.file !== file && !r.project && r.enabled !== (action === 'on')), after = serversOf(c, file, options[0].reduce(changedText, fs.readFileSync(file, 'utf8')))
  const stays = unique(on.filter(r => after.some(x => x.agent === agent && x.name === name && x.file === r.file && x.enabled === r.enabled)).map(r => show(r.file)))
  return { options, notes: stays.length ? [{ kind: 'stays-elsewhere', action, paths: stays }] : [], read: [] }
}
function codexOptions({ refuse }, { action, name, file }) {
  const text = fileReader()(file)?.text, header = `[mcp_servers.${/^[\w-]+$/.test(name) ? name : JSON.stringify(name)}]`, off = action === 'off'
  if (!isToml(text)) refuse(file, UNREADABLE_TOML)
  const said = key => { try { return tomlSwitch(text, { header, key }) } catch (err) { return refuse(file, err.message) } }
  if (!off && said('disabled')) refuse(file, 'has "disabled" for this server too, which Codex does not know. Please remove that line by hand first')
  const before = said('enabled'), turned = after => [{ via: 'toml-bool', agent: 'codex', file, header, key: 'enabled', before, after }]
  return off ? [turned(false)] : [turned(undefined), turned(true)]
}
function jsonOptions({ refuse }, { action, agent, name, file }) {
  const jsonc = agent === 'opencode' || /(?:^|[\\/])\.gemini[\\/]settings\.json$/.test(file), doc = jsonReader()(file, { comments: jsonc })?.doc, { key, paths } = SWITCHES[agent](doc, name)
  if (paths.length !== 1) refuse(file, TWICE)
  const [at] = paths, def = at.reduce((o, k) => o[k], doc), change = (key, after) => ({ via: 'json', agent, file, path: [...at, key], of: at, before: def[key], after, ...(jsonc && { jsonc }) })
  for (const k of Object.keys(OFF)) if (def[k] !== undefined && typeof def[k] !== 'boolean') refuse(file, `has something else than true or false for "${k}"`)
  if (action === 'off') return [[change(key, OFF[key])]]
  const off = Object.keys(OFF).filter(k => def[k] === OFF[k]) // one that was written by hand can be either
  return [off.map(k => change(k, undefined)), off.map(k => change(k, !OFF[k]))]
}

/** The plan for one server, or why there is none. Only reads. @returns {Plan | Refused} */
export function planMcp(request, where = {}) {
  const c = contextOf(where), { action, agent, file } = request
  try {
    if (isBlockedCredentialFile(file)) c.refuse(file, 'cannot be read')
    const rows = serversOf(c).filter(isIt(request))
    if (!rows.length) c.refuse(file, 'does not list this server any more, or cannot be read')
    mayChange(c, request)
    if (rows.length > 1) c.refuse(file, TWICE)
    if (rows[0].enabled === (action === 'on')) throw new Refusal(null, `This server is ${action} already`)
    const { options, notes, read } = (agent === 'claude-code' ? planClaude : planSwitch)(c, request)
    // Without a switch a server is on. Where taking the switch out is not enough, it is turned the other way.
    const changes = options.find(changes => works(c, request, changes))
    if (!changes) c.refuse(options[0][0].file, 'cannot be changed so that it takes effect')
    const target = changes[0].file, all = [...notes, ...privateNote(c, target, { always: true })]
    const seen = unique([file, target, ...read]).flatMap(lookAt)
    return { ok: true, label: `mcp-${action}`, changes, notes: all, seen: JSON.parse(JSON.stringify([changes, all, seen])) }
  } catch (err) {
    if (err instanceof Refusal) return err.answer
    if (err.code) return { ok: false, why: `${c.show(file)} cannot be read`, file }
    throw err
  }
}
