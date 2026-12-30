// How many skills, commands, helper agents, hooks and MCP servers a plugin brings. Read-only, and it only ever returns numbers.
// A plugin is somebody else's folder: what leads out of it, may hold a key or is not a plain file does not count, and there is a limit to how much is looked at.
import fs from 'node:fs'
import path from 'node:path'
import { isBlockedCredentialFile, isCredentialName } from './redact.mjs'
import { within } from './skill-state.mjs'

export const MAX_ENTRIES = 2000, MAX_DEPTH = 3, MAX_JSON_BYTES = 1024 * 1024
const MAX_CHECKS = 5 * MAX_ENTRIES // per plugin: folders in folders could hold far more than anybody should wait for
const MAX_LINKS = 40, MAX_DOCUMENTS = 20
const MANIFESTS = { 'claude-code': ['.claude-plugin/plugin.json'], codex: ['.codex-plugin/plugin.json', '.claude-plugin/plugin.json'] } // the first one there counts
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v)
const listOf = v => Array.isArray(v) ? v : v == null ? [] : [v]
const mayHoldKey = (name, dir) => isCredentialName(name) && (!dir || name.startsWith('.')) // a folder such as secret-scanner is a skill about secrets

/**
 * Goes to a file or folder one name at a time, through every link and through every folder on the way of a link: { at: its real path, dir, stat }.
 * null when any name on that way may hold a key. Throws when nothing is there. from: a real path that was already looked at.
 */
export function followPath(from, rel) {
  const rest = rel.split(path.sep), names = []
  let at = from, links = 0
  while (rest.length) {
    const part = rest.shift()
    if (!part || part === '.') continue
    if (part === '..') { at = path.dirname(at); continue }
    const next = path.join(at, part)
    names.push([part, !rest.some(p => p && p !== '.')])
    if (!fs.lstatSync(next).isSymbolicLink()) { at = next; continue }
    if (++links > MAX_LINKS) return null
    const target = fs.readlinkSync(next)
    if (path.isAbsolute(target)) at = path.parse(target).root
    rest.unshift(...target.split(path.sep))
  }
  const stat = fs.lstatSync(at), dir = stat.isDirectory()
  if (names.some(([name, last]) => mayHoldKey(name, dir || !last))) return null
  if ((!dir || links) && isBlockedCredentialFile(path.join(from, rel))) return null // slow, and asked again with the whole path for whatever is in a plain folder
  return { at, dir, stat }
}

/** The names in a folder, up to the limit. */
function namesIn(dir) {
  const names = []
  let open
  try { open = fs.opendirSync(dir) } catch { return names }
  try { for (let entry; names.length < MAX_ENTRIES && (entry = open.readSync());) names.push(entry.name) } catch {} finally { open.closeSync() }
  return names
}

/** Looks around in one plugin. root: its real path. */
function reader(root) {
  let checks = 0
  const names = found => found?.dir && ++checks <= MAX_CHECKS ? namesIn(found.at) : []
  /** { at: the real path, dir } of a file or folder with this name, or null when it does not count. */
  function step(folder, name) {
    if (++checks > MAX_CHECKS) return null
    try {
      const found = followPath(folder, name)
      return found && within(found.at, root) && (found.dir || found.stat.isFile()) ? found : null
    } catch { return null }
  }
  /** The same for a path that a manifest names. It is meant from the plugin's own folder, and may not lead up or start elsewhere. */
  function find(rel) {
    if (typeof rel !== 'string' || !rel.trim() || rel.includes('\0') || path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel)) return null
    const parts = rel.split(/[\\/]/).filter(part => part && part !== '.')
    if (parts.includes('..')) return null
    return parts.reduce((found, part) => found?.dir ? step(found.at, part) : null, { at: root, dir: true })
  }
  function json(found) {
    if (!found || found.dir) return null
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants
    let fd
    try {
      fd = fs.openSync(found.at, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.size > MAX_JSON_BYTES) return null
      const buffer = Buffer.alloc(stat.size)
      let size = 0
      for (let n; size < buffer.length && (n = fs.readSync(fd, buffer, size, buffer.length - size, size)) > 0;) size += n
      const doc = JSON.parse(buffer.toString('utf8', 0, size))
      return isObject(doc) ? doc : null
    } catch { return null } finally { if (fd !== undefined) fs.closeSync(fd) }
  }
  return { step, find, names, json }
}

function countSkills({ step, find, names }, manifest) {
  const files = new Set()
  const add = folder => { const file = folder?.dir && step(folder.at, 'SKILL.md'); if (file && !file.dir) files.add(file.at); return !!file && !file.dir }
  const addAll = folder => { for (const name of names(folder)) add(step(folder.at, name)) }
  addAll(find('skills'))
  if (!files.size) add(find('.'))
  for (const rel of listOf(manifest.skills)) { const folder = find(rel); add(folder) || addAll(folder) } // a skill, or a folder of them
  return files.size
}

/** Commands or helper agents: one Markdown file each. What the manifest says takes the place of the usual folder. */
function countTexts({ step, find, names }, said, usual) {
  const files = new Set()
  let written = 0 // in the manifest itself
  const add = (found, depth) => {
    if (!found) return
    if (!found.dir) { if (/\.md$/i.test(found.at)) files.add(found.at); return }
    if (depth <= MAX_DEPTH) for (const name of names(found)) add(step(found.at, name), depth + 1)
  }
  if (isObject(said)) for (const one of Object.values(said).slice(0, MAX_ENTRIES)) { if (typeof one?.content === 'string') written++; else add(find(one?.source), 1) }
  else for (const rel of said == null ? [usual] : listOf(said)) add(find(rel), 1)
  return files.size + written
}

const handlers = doc => Object.values(isObject(doc?.hooks) ? doc.hooks : isObject(doc) ? doc : {}).flatMap(groups => Array.isArray(groups) ? groups : [])
  .reduce((n, group) => n + (Array.isArray(group?.hooks) ? group.hooks.filter(isObject).length : 0), 0)
const isServer = v => isObject(v) && ['command', 'url', 'httpUrl', 'type'].some(key => typeof v[key] === 'string')
const servers = doc => isObject(doc?.mcpServers) ? Object.keys(doc.mcpServers).filter(name => isObject(doc.mcpServers[name])) : Object.keys(doc || {}).filter(name => isServer(doc[name]))

/** What a usual file and the manifest say together: each file once, and what is written in the manifest itself. */
function documents({ find, json }, said, usual) {
  const seen = new Set()
  return [usual, ...listOf(said)].slice(0, MAX_DOCUMENTS).map(one => {
    if (isObject(one)) return one
    const file = find(one)
    if (!file || seen.has(file.at)) return null
    seen.add(file.at)
    return json(file)
  }).filter(Boolean)
}

/** { skills, commands, agents, hooks, mcp }: how many of each. null when the folder cannot be read. agent: whose plugin it is. */
export function pluginContents(folder, agent = 'claude-code') {
  try {
    const found = isBlockedCredentialFile(folder) ? null : followPath(path.parse(path.resolve(folder)).root, path.resolve(folder)), root = found?.at
    if (!found?.dir) return null
    fs.accessSync(root, fs.constants.R_OK | fs.constants.X_OK)
    const look = reader(root), manifest = look.json((MANIFESTS[agent] || []).map(look.find).find(Boolean)) || {}
    return {
      skills: countSkills(look, manifest),
      commands: countTexts(look, manifest.commands, 'commands'),
      agents: countTexts(look, manifest.agents, 'agents'),
      hooks: documents(look, manifest.hooks, 'hooks/hooks.json').reduce((n, doc) => n + handlers(doc), 0),
      mcp: new Set(documents(look, manifest.mcpServers, '.mcp.json').flatMap(servers)).size,
    }
  } catch { return null }
}

/** The folder of a Codex plugin, or null. Codex keeps one for each version and does not say here which one it uses, so there has to be only one. */
export function codexPluginRoot(codexDir, marketplace, name) {
  if ([marketplace, name].some(part => typeof part !== 'string' || !part || part.startsWith('.') || /[\\/\0]/.test(part))) return null
  const cache = path.join(codexDir, 'plugins/cache'), at = path.join(cache, marketplace, name)
  const versions = namesIn(at).filter(version => { try { return !version.startsWith('.') && fs.statSync(path.join(at, version)).isDirectory() } catch { return false } })
  if (versions.length !== 1) return null
  try {
    const root = path.join(at, versions[0])
    return within(fs.realpathSync(root), fs.realpathSync(cache)) ? root : null // not the real path: pluginContents() looks at the way there too
  } catch { return null }
}
