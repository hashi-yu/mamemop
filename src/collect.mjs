// Collect layer: reads this machine and returns plain data. No display strings, no colour.
// Read-only. The only thing written is a cache under os.tmpdir().
// Secret values are never returned: only the names of the keys that hold them.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { codexProjects, parseTomlSections, tomlBool, tomlGet } from './mcp.mjs'
import { isBlockedCredentialFile, redactInline } from './redact.mjs'
import { claudeConfigDir, codexHome, piAgentDir } from './config-roots.mjs'
import { claudeLayers, dirsBetween, hasRelativeSkillRule, skillPlaces, skillRoots, skillStates } from './skill-state.mjs'
import { codexCommand, codexListSync } from './codex-app.mjs'
import { antigravityHooks } from './antigravity.mjs'

const HOME = os.homedir()
const HOME_REAL = (() => { try { return fs.realpathSync(HOME) } catch { return HOME } })()
const home = (...parts) => path.join(HOME, ...parts)
export const tilde = p => {
  const s = String(p)
  for (const root of [HOME, HOME_REAL]) {
    if (!root) continue
    if (s === root) return '~'
    if (s.startsWith(root + path.sep)) return '~' + s.slice(root.length)
  }
  return s
}
const exists = p => fs.existsSync(p)

// ---- the project a command was started in (file reads only) ----
const realOf = p => { try { return fs.realpathSync(p) } catch { return p } }
const canonicalPath = p => { try { return fs.realpathSync(p) } catch { return path.resolve(String(p)) } }
// Follow links, but never open a named pipe while waiting for a writer.
export function readText(file) {
  try {
    const stat = typeof file === 'number' ? fs.fstatSync(file) : fs.statSync(file)
    return stat.isFile() ? fs.readFileSync(file, 'utf8') : ''
  } catch { return '' }
}
const readTextSafe = file => {
  if (isBlockedCredentialFile(file)) return null
  let real
  try { real = fs.realpathSync(file) } catch { return null }
  if (isBlockedCredentialFile(real)) return null
  try {
    if (!fs.statSync(real).isFile()) return null
    return fs.readFileSync(real, 'utf8')
  } catch { return null }
}
const dedupeDirs = entries => {
  const seen = new Set(), out = []
  for (const entry of entries) {
    const key = canonicalPath(entry.path)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
  }
  return out
}
/** The Git project around `cwd`, or `cwd` itself. A linked worktree belongs to the project of its main folder. */
export function findProject(cwd) {
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git')
    if (exists(dotGit)) {
      let main = dir
      const link = /^gitdir:\s*(.+)$/m.exec(readText(dotGit)) // a folder reads as ''
      if (link) {
        const gitDir = path.resolve(dir, link[1].trim()), common = readText(path.join(gitDir, 'commondir')).trim()
        if (common && path.basename(path.resolve(gitDir, common)) === '.git') main = path.dirname(path.resolve(gitDir, common))
      }
      return { root: dir, mainReal: realOf(main), name: path.basename(main), inRepo: true }
    }
    if (path.dirname(dir) === dir) return { root: cwd, mainReal: realOf(cwd), name: path.basename(cwd) || cwd, inRepo: false }
  }
}
/** Tells whether a folder that a tool recorded is this project, under any of its names. */
export function projectTest(cwd, project) {
  const here = new Set([path.resolve(cwd), realOf(cwd), project.root, realOf(project.root), project.mainReal])
  return dir => here.has(dir) || ([...here].some(p => path.basename(p) === path.basename(dir)) && here.has(realOf(dir)))
}

/** The Git project root around cwd, or cwd itself. */
export function projectRootOf(cwd = process.cwd()) {
  const abs = path.resolve(cwd)
  return findProject(abs).root
}
/** Skill folders documented for project scopes: Codex ancestor .agents/skills, pi .pi/skills, OpenCode .opencode/skills. */
export function projectSkillDirs(cwd = process.cwd()) {
  const abs = path.resolve(cwd), root = projectRootOf(abs), entries = []
  for (const dir of dirsBetween(abs, root)) {
    const at = path.join(dir, '.agents/skills')
    entries.push({ rel: path.relative(root, at) || '.agents/skills', path: at, agent: 'codex', shared: true })
  }
  entries.push({ rel: '.pi/skills', path: path.join(root, '.pi/skills'), agent: 'pi' })
  entries.push({ rel: '.opencode/skills', path: path.join(root, '.opencode/skills'), agent: 'opencode' })
  return dedupeDirs(entries)
}
/** Codex project layers: .codex folders from the project root down to cwd. */
export function projectCodexDirs(cwd = process.cwd()) {
  const abs = path.resolve(cwd), root = projectRootOf(abs)
  return dedupeDirs(dirsBetween(abs, root).map(dir => ({ path: path.join(dir, '.codex') })))
}
/** Project add-on folders: pi .pi/extensions and OpenCode .opencode/plugins. */
export function projectPluginDirs(cwd = process.cwd()) {
  const root = projectRootOf(cwd)
  return [
    { agent: 'pi', rel: '.pi/extensions', path: path.join(root, '.pi/extensions') },
    { agent: 'opencode', rel: '.opencode/plugins', path: path.join(root, '.opencode/plugins') },
  ]
}

// ---- folders that are searched for Git projects ----
const STANDARD_REPO_ROOTS = ['Projects', 'projects', 'Code', 'code', 'Developer', 'dev', 'src', 'repos', 'work', 'workspace', 'workspaces', 'git', 'GitHub']
/** Existing folders from MAMEMOP_REPO_ROOTS and the standard list. By real path: on most Macs ~/Projects and ~/projects are one folder. */
export function repoRoots() {
  const fromEnv = (process.env.MAMEMOP_REPO_ROOTS || '').split(path.delimiter).map(s => s.trim()).filter(Boolean).map(s => path.resolve(s.replace(/^~(?=\/|$)/, HOME)))
  return [...new Set([...fromEnv, ...STANDARD_REPO_ROOTS.map(d => home(d))].flatMap(p => { try { return fs.statSync(p).isDirectory() ? [fs.realpathSync.native(p)] : [] } catch { return [] } }))]
}
const list = dir => { try { return fs.readdirSync(dir).filter(n => n !== '.DS_Store') } catch { return [] } }
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
function readJson(file, fallback = {}) {
  try {
    const value = JSON.parse(readText(file))
    return isRecord(value) ? value : {}
  } catch { return fallback }
}
const run = (cmd, args, opt = {}) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28, ...opt }) } catch (e) { return e.stdout || '' }
}
const onPath = cmd => run('which', [cmd]).trim() !== ''
const day = ms => new Date(ms).toISOString().slice(0, 10)
const sha1 = file => crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex')
const dirSize = p => exists(p) ? parseInt(run('du', ['-sk', p]).split(/\s/)[0] || '0') * 1024 : 0
const progress = text => process.stderr.write(`  ${text}\n`)

const CACHE = path.join(os.tmpdir(), 'mamemop-cache')
export const cachePath = name => path.join(CACHE, name + '.json')
function safeCacheFile(stat) {
  return stat.isFile() && stat.uid === process.getuid() && stat.nlink === 1
}
function withCacheFile(file, write, use) {
  try {
    let dir = fs.lstatSync(CACHE, { throwIfNoEntry: false })
    if (!dir && write) {
      fs.mkdirSync(CACHE, { mode: 0o700 })
      dir = fs.lstatSync(CACHE)
    }
    if (!dir?.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o022)) return null
    const entry = fs.lstatSync(file, { throwIfNoEntry: false })
    if (entry ? !safeCacheFile(entry) : !write) return null

    // Recheck the opened file before reading or truncating it.
    const { O_RDONLY, O_WRONLY, O_CREAT, O_NOFOLLOW, O_NONBLOCK } = fs.constants
    const flags = write ? O_WRONLY | O_CREAT : O_RDONLY
    const fd = fs.openSync(file, flags | O_NOFOLLOW | O_NONBLOCK, 0o600)
    try {
      const stat = fs.fstatSync(fd)
      return safeCacheFile(stat) ? use(fd, stat) : null
    } finally { fs.closeSync(fd) }
  } catch { return null }
}
export function readCache(file, maxAge = Infinity) {
  return withCacheFile(file, false, (fd, stat) =>
    Date.now() - stat.mtimeMs < maxAge ? readJson(fd, null) : null)
}
export function writeCache(file, value) {
  withCacheFile(file, true, fd => {
    fs.ftruncateSync(fd)
    fs.writeFileSync(fd, JSON.stringify(value))
  })
}
function cached(name, hours, compute) {
  const file = cachePath(name)
  const hit = readCache(file, hours * 3600e3)
  if (hit) return hit
  const value = compute()
  writeCache(file, value)
  return value
}
/** Cache name for transcript usage, keyed by the resolved CLAUDE_CONFIG_DIR. The default profile keeps usage.json. */
export function usageCacheName(homeDir = HOME) {
  const dir = claudeConfigDir(homeDir)
  if (dir === path.resolve(homeDir, '.claude')) return 'usage'
  let real = dir
  try { real = fs.realpathSync(dir) } catch {}
  return 'usage-' + crypto.createHash('sha1').update(real).digest('hex').slice(0, 16)
}

// `name` is also the key used in the ask cache.
export const AGENTS = [
  { id: 'claude-code', abbr: 'CC', name: 'Claude Code' },
  { id: 'codex', abbr: 'CX', name: 'Codex' },
  { id: 'pi', abbr: 'PI', name: 'pi' },
  { id: 'opencode', abbr: 'OC', name: 'opencode' },
  { id: 'antigravity', abbr: 'AG', name: 'Antigravity' },
]
export function collectSkillDirs(cwd = process.cwd()) {
  return dedupeDirs([
    { rel: '.agents/skills', path: home('.agents/skills'), shared: true },
    { rel: '.claude/skills', path: path.join(claudeConfigDir(HOME), 'skills') },
    { rel: '.codex/skills', path: path.join(codexHome(HOME), 'skills'), codex: true },
    { rel: '.pi/agent/skills', path: path.join(piAgentDir(HOME), 'skills') },
    { rel: '.config/opencode/skills', path: home('.config/opencode/skills') },
    { rel: '.gemini/skills', path: home('.gemini/skills') },
    { rel: '.gemini/config/skills', path: home('.gemini/config/skills') },
    { rel: '/etc/codex/skills', path: '/etc/codex/skills', codex: true },
    ...projectSkillDirs(cwd),
  ])
}
const skillDirs = (cwd = process.cwd()) => collectSkillDirs(cwd)
export const LINK_DIR_AGENT = { '~/.claude/skills': 'cc', '~/.gemini/config/skills': 'ag', '~/.codex/skills': 'cx', '~/.pi/agent/skills': 'pi', '~/.config/opencode/skills': 'oc' }
export function linkDirAgent(dir) {
  const map = {
    [tilde(path.join(claudeConfigDir(HOME), 'skills'))]: 'cc',
    [tilde(home('.gemini/config/skills'))]: 'ag',
    [tilde(path.join(codexHome(HOME), 'skills'))]: 'cx',
    [tilde(path.join(piAgentDir(HOME), 'skills'))]: 'pi',
    [tilde(home('.config/opencode/skills'))]: 'oc',
  }
  return map[dir] || LINK_DIR_AGENT[dir] || '??'
}
const APPS = { orca: 'Orca', herdr: 'herdr', t3: 'T3 Code', bb: 'bb', paseo: 'paseo', takt: 'takt' }
export const APP_DIRS = { Orca: ['.orca', 'Library/Application Support/orca'], 'T3 Code': ['.t3'], bb: ['.bb'], herdr: ['.herdr'], paseo: ['.paseo'] }
export const APP_STATES = ['installed', 'running-no-app', 'missing']

const normalizeAppName = name => String(name || '').toLowerCase().replace(/\.app$/i, '').replace(/\s+/g, '')
export const appKey = app => {
  const norm = normalizeAppName(app)
  for (const key in APPS) if (normalizeAppName(APPS[key]) === norm) return key
  return norm
}

// Any known companion app, or an app named by an /Applications/<Name>.app path in a hook command.
export function ownerOf(text) {
  const raw = String(text || '')
  const bundle = /\/Applications\/([^/]+?)\.app(?:\/|$|\s)/i.exec(raw)
  if (bundle) {
    const name = bundle[1].trim()
    const norm = normalizeAppName(name)
    const known = Object.values(APPS).find(app => normalizeAppName(app) === norm)
    return known || name
  }
  const low = raw.toLowerCase()
  for (const key in APPS) if (new RegExp(`(^|[^a-z])${key}([^a-z]|$)`).test(low)) return APPS[key]
  return null
}

// ---- universal skill origin detection (pure fs, no subprocess) ----
const cleanGitRemote = raw => {
  let u = String(raw || '').trim()
  if (!u) return null
  u = u.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1') // strip userinfo from scheme://user:pass@host
  u = u.replace(/^[^/@:]+:[^/@]+@/, '') // strip user:pass@ from scp-like remotes
  return u.replace(/[?#].*$/, '') || null
}

function ancestorDirs(start, maxParents = 5) {
  const dirs = []
  let dir = start
  for (let i = 0; i <= maxParents; i++) {
    if (!dir || dir === HOME || dir === HOME_REAL || path.dirname(dir) === dir) break
    dirs.push(dir)
    dir = path.dirname(dir)
  }
  return dirs
}

function packageOrigin(dir) {
  const file = path.join(dir, 'package.json')
  if (!exists(file)) return null
  const pkg = readJson(file)
  if (!pkg || typeof pkg.name !== 'string' || !pkg.name.trim()) return null
  return { kind: 'package', ref: pkg.version ? `${pkg.name}@${pkg.version}` : pkg.name, record: tilde(file) }
}

function gitOriginOf(dir) {
  const dotGit = path.join(dir, '.git')
  let st
  try { st = fs.statSync(dotGit) } catch { return null }
  let gitDir = null
  try {
    if (st.isDirectory()) gitDir = dotGit
    else if (st.isFile()) {
      const link = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'))
      if (link) gitDir = path.resolve(dir, link[1].trim())
    }
  } catch { return null }
  if (!gitDir) return null
  let cfgFile = path.join(gitDir, 'config')
  if (!exists(cfgFile)) { // a linked worktree keeps its config in the common dir
    const common = readText(path.join(gitDir, 'commondir')).trim()
    if (common) cfgFile = path.join(path.resolve(gitDir, common), 'config')
  }
  const text = readText(cfgFile)
  const section = /\[remote\s+"origin"\]([\s\S]*?)(?=\r?\n\s*\[|$)/.exec(text)
  const url = section && /^\s*url\s*=\s*(.+?)\s*$/m.exec(section[1])
  if (!url) return null
  const ref = cleanGitRemote(url[1].replace(/^["']|["']$/g, ''))
  return ref ? { kind: 'git', ref, record: null } : null
}

const appBundleOrigin = real => {
  const m = /^\/Applications\/([^/]+)\.app(?:\/|$)/.exec(real)
  return m ? { kind: 'app-bundle', ref: `${m[1]}.app`, record: null } : null
}

/** Find where a skill really comes from: enclosing package, enclosing git remote, or app bundle. */
export function detectSkillOrigin(real) {
  for (const dir of ancestorDirs(real)) {
    const pkg = packageOrigin(dir)
    if (pkg) return pkg
    const git = gitOriginOf(dir)
    if (git) return git
    const bundle = appBundleOrigin(real)
    if (bundle) return bundle
  }
  return null
}

// True when a real path lives inside one of the standard skills folders (global or project scoped).
export function isInStandardSkillDir(real, cwd = process.cwd(), dirs = skillDirs(cwd)) {
  return dirs.some(({ path: base }) => {
    let root = base
    try { root = fs.realpathSync(base) } catch {}
    return real === root || real.startsWith(root + path.sep)
  })
}

// ---- skills ----
export function skillFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text.replace(/^\uFEFF/, ''))
  return match ? { block: match[0], lines: match[1].split(/\r?\n/) } : { block: '', lines: [] }
}

/** Frontmatter fields with single-line, quoted and block scalar (>, |) values. */
export function parseFrontmatter(text) {
  const { block, lines } = skillFrontmatter(text)
  const fields = {}
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i])
    if (!kv) continue
    let value = kv[2].trim()
    if (/^[|>][+-]?$/.test(value)) {
      const folded = value.startsWith('>')
      const parts = []
      while (i + 1 < lines.length && !/^[A-Za-z0-9_-]+:/.test(lines[i + 1]) && (/^\s/.test(lines[i + 1]) || lines[i + 1] === '')) {
        parts.push(lines[++i].replace(/^\s+/, ''))
      }
      value = parts.join(folded ? ' ' : '\n').trim()
    } else if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    fields[kv[1]] = value
  }
  return { fields, block }
}

function frontmatter(file) {
  const text = readTextSafe(file)
  if (text == null) return null
  return parseFrontmatter(text).fields
}

// Same files as `find <root> -name SKILL.md -not -path '*/node_modules/*'`, without spawning find.
// Symlinks are not followed (except a SKILL.md link to a regular file), and unreadable trees end quietly.
function findSkillFiles(root) {
  const files = []
  let rootStat
  try { rootStat = fs.lstatSync(root) } catch { return files }
  if (!rootStat.isDirectory()) return files
  const stack = [{ path: root, dir: true }]
  while (stack.length) {
    const item = stack.pop()
    if (!item.dir) {
      try {
        if (fs.statSync(item.path).isFile() && !item.path.includes('/node_modules/')) files.push(item.path)
      } catch {}
      continue
    }
    let entries
    try { entries = fs.readdirSync(item.path, { withFileTypes: true }) } catch { continue }
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i]
      const p = path.join(item.path, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') stack.push({ path: p, dir: true })
      } else if (entry.name === 'SKILL.md') {
        stack.push({ path: p, dir: false })
      }
    }
  }
  return files
}

// sha1 of every SKILL.md shipped by a plugin store or app bundle, to spot verbatim copies.
export function shippedIndex() {
  return cached('origin', 24, () => {
    const index = {}
    for (const root of [path.join(claudeConfigDir(HOME), 'plugins'), path.join(codexHome(HOME), 'plugins'), '/Applications/Orca.app']) {
      for (const file of findSkillFiles(root)) {
        try { index[sha1(file)] ||= { path: file } } catch {}
      }
    }
    return index
  })
}

/** Match the last valid [[skills.config]] rule by skill name or exact SKILL.md path. */
export function codexDisabled(sections) {
  const fromTilde = p => p.startsWith('~') ? home(p.slice(1)) : p
  const rules = sections.filter(s => s.name === 'skills.config').flatMap(({ lines }) => {
    const file = tomlGet(lines, 'path'), name = String(tomlGet(lines, 'name') ?? '').trim(), enabled = tomlBool(lines, 'enabled')
    if (enabled == null || !file === !name) return []
    return [{ enabled, ...(name ? { name } : { path: realOf(path.resolve(codexHome(HOME), fromTilde(String(file)))) }) }]
  })
  return (name, dir) => {
    if (!rules.length) return false
    const file = realOf(path.join(dir, 'SKILL.md'))
    return rules.findLast(r => (r.name ? r.name === name : r.path === file))?.enabled === false
  }
}

/** What codexState() needs to know about Codex. answer: what Codex said, or null. null when neither Codex nor its settings are here. */
export function codexFacts(answer = null) {
  const file = path.join(codexHome(HOME), 'config.toml'), text = readTextSafe(file)
  if (text == null && !codexCommand()) return null
  const disabled = /skills/.test(text ?? '') && codexDisabled(parseTomlSections(text)), nameOf = real => frontmatter(path.join(real, 'SKILL.md'))?.name || path.basename(real)
  return { config: tilde(file), relative: hasRelativeSkillRule(text ?? ''), isOff: real => !!disabled && disabled(nameOf(real), real), answer }
}
/** Claude Code's settings files for `cwd`, with their paths as they are shown. */
export const claudeFacts = where => claudeLayers(where).map(layer => ({ ...layer, file: tilde(layer.file) }))

// moreDirs: folders to read as well. What is found only there goes into moreRows too.
function skillIndex(disabledRows, cwd = process.cwd(), moreDirs = [], moreRows = new Set()) {
  const disabledConfig = readTextSafe(path.join(codexHome(HOME), 'config.toml'))
  const disabled = disabledRows && codexDisabled(parseTomlSections(disabledConfig ?? ''))
  const lock = readJson(home('.agents/.skill-lock.json')).skills || {}
  const shipped = shippedIndex()
  const dirs = dedupeDirs([...skillDirs(cwd), ...moreDirs.map(d => ({ ...d, more: true }))])
  const sourceOf = (name, real) => {
    if (lock[name]) return { kind: 'skills-cli', ref: redactInline(lock[name].source), record: '~/.agents/.skill-lock.json', installedAt: (lock[name].installedAt || '').slice(0, 10) }
    const origin = detectSkillOrigin(real)
    if (origin) return origin
    let copy = null
    try { copy = shipped[sha1(path.join(real, 'SKILL.md'))] } catch {}
    if (copy) return { kind: 'plugin-copy', ref: tilde(path.dirname(copy.path)), record: null }
    return isInStandardSkillDir(real, cwd, dirs) ? { kind: 'local', ref: null, record: null } : { kind: 'unknown', ref: null, record: null }
  }
  const byRealPath = new Map(), ownNames = new Map()
  for (const d of dirs) for (const name of list(d.path)) {
    const p = path.join(d.path, name)
    if (!exists(path.join(p, 'SKILL.md'))) continue
    let real
    try { real = fs.realpathSync(p) } catch { continue }
    if (!byRealPath.has(real)) {
      const fm = frontmatter(path.join(real, 'SKILL.md'))
      if (!fm) continue // never open a credential file through a skill link
      const userOnly = fm['disable-model-invocation'] === 'true'
      if (disabled) ownNames.set(real, fm.name || name)
      let created = ''
      try { created = day(fs.statSync(real).birthtimeMs) } catch {}
      const description = (fm.description || '').replace(/\s+/g, ' ').trim()
      byRealPath.set(real, { name, path: tilde(real), description: redactInline(description), source: sourceOf(name, real), created, mode: userOnly ? 'user' : 'auto', links: [] })
      if (d.more) moreRows.add(byRealPath.get(real))
    }
    if (disabled && (d.shared || d.codex)) {
      const row = byRealPath.get(real)
      if (disabled(ownNames.get(real), real)) disabledRows.add(row)
    }
    let linkStat = null
    try { linkStat = fs.lstatSync(p) } catch {}
    if (linkStat?.isSymbolicLink()) {
      const row = byRealPath.get(real), link = tilde(p)
      if (row && !row.links.includes(link)) row.links.push(link)
    }
  }
  return [...byRealPath.values()]
}

function hasTranscript(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return false }
  return entries.some(e => e.isFile() && e.name.endsWith('.jsonl')) || entries.some(e => e.isDirectory() && hasTranscript(path.join(dir, e.name)))
}

// Invocation counts from Claude Code transcripts (the only agent whose transcripts are counted).
// null = no transcripts, so nothing is known. That is not cached: the TUI would read it as zero uses.
function usage() {
  const transcripts = realOf(path.join(claudeConfigDir(HOME), 'projects')) // grep -r does not follow a linked folder on macOS
  if (!hasTranscript(transcripts)) return null
  return cached(usageCacheName(HOME), 24, () => {
    progress('counting transcripts (first run takes about a minute)…')
    const hits = run('grep', ['-rhoE', '--include=*.jsonl', '"name":"Skill","input":\\{"skill":"[^"]+"|<command-name>/[A-Za-z0-9:_-]+', transcripts])
    const counts = {}
    for (const line of hits.split('\n')) {
      const m = /"skill":"([^"]+)"|<command-name>\/(.+)/.exec(line)
      if (m) { const name = (m[1] || m[2]).split(':').pop(); counts[name] = (counts[name] || 0) + 1 }
    }
    return counts
  })
}

// ---- which skills each agent loads ----
const QUESTION = 'Do not call any tools. Output only a JSON object, no prose: {"skills":[names of every skill in your available skills list, exactly as listed]}'

// How to ask an agent for its skill list: { cmd, args }, or { cmd, reason } when it cannot be asked.
function askPlan(id) {
  if (id === 'claude-code') return { cmd: 'claude', args: ['-p', QUESTION, '--model', 'haiku'] }
  if (id === 'opencode') return { cmd: 'opencode', args: ['run', QUESTION] }
  if (id === 'antigravity') return { cmd: 'agy', args: ['-p', QUESTION] }
  if (id === 'pi') { // pi prints nothing parsable in -p mode unless a model is given
    const settingsFile = path.join(piAgentDir(HOME), 'settings.json')
    const settings = readJson(settingsFile)
    if (!settings.defaultModel) return { cmd: 'pi', reason: `no default model in ${tilde(settingsFile)}` }
    const model = settings.defaultProvider ? `${settings.defaultProvider}/${settings.defaultModel}` : settings.defaultModel
    return { cmd: 'pi', args: ['-p', '--no-session', '--model', model, QUESTION] }
  }
  return null
}

function answerSkills(names) {
  return Array.isArray(names) ? names.filter(name => typeof name === 'string' && name.trim() !== '') : null
}

export function parseAnswer(stdout) {
  try { return answerSkills(JSON.parse(/\{[\s\S]*\}/.exec(stdout)[0]).skills) } catch { return null }
}

function askAgents() { // launches each agent once; costs tokens
  const answers = {}
  for (const agent of AGENTS) {
    const plan = askPlan(agent.id)
    if (!plan || !onPath(plan.cmd)) continue
    if (plan.reason) { answers[agent.name] = { skills: null, reason: plan.reason }; continue }
    progress(`asking ${agent.id}…`)
    const r = spawnSync(plan.cmd, plan.args, { encoding: 'utf8', timeout: 170e3, cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'ignore'] })
    const names = parseAnswer(r.stdout || '')
    answers[agent.name] = names ? { at: day(Date.now()), skills: names } : { skills: null, reason: 'no parsable answer' }
  }
  writeCache(path.join(CACHE, 'ask.json'), answers)
  return answers
}

export const safeCodexSkill = name => typeof name === 'string' && redactInline(name) === name

export function parseCodexSkills(stdout) {
  const text = stdout.replace(/\\n/g, '\n')
  return [...text.matchAll(/- ([A-Za-z0-9:_-]+): [^\n]*?\(file: r\d[^)]+\)/g)].map(m => m[1]).filter(safeCodexSkill)
}

const nativeFile = path.join(CACHE, 'codex-native.json')
const probes = new Map()
function probeCodex() {
  if (!onPath('codex')) return null
  const r = spawnSync('codex', ['debug', 'prompt-input', 'x'], {
    cwd: os.tmpdir(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 1 << 24,
  })
  const text = r.status === 0 && !r.error ? r.stdout : ''
  const skills = parseCodexSkills(text)
  if (!skills.length) return { how: 'failed', reason: 'no parsable answer', skills: null }
  writeCache(nativeFile, { checkedAt: Date.now(), skills })
  return { how: 'native', skills }
}

function codexNative(ask) {
  if (ask) {
    const key = JSON.stringify([os.homedir(), os.tmpdir(), process.env.CODEX_HOME, process.env.PATH])
    if (!probes.has(key)) probes.set(key, probeCodex())
    return probes.get(key)
  }
  // Match the TUI's 24-hour cache, including older entries without checkedAt.
  const skills = readCache(nativeFile, 24 * 3600e3)?.skills
  if (Array.isArray(skills)) return { how: 'native', skills: skills.filter(safeCodexSkill) }
  return null
}

// how: 'native' (read without a model) | 'asked' (the agent answered) | 'failed' | null (never asked)
function agentsLoaded(ask) {
  const answers = ask ? askAgents() : readCache(path.join(CACHE, 'ask.json')) ?? {}
  return AGENTS.map(agent => {
    if (agent.id === 'codex') return { ...agent, how: null, skills: null, ...codexNative(ask) }
    const answer = answers[agent.name]
    if (!answer) return { ...agent, how: null, skills: null }
    const skills = answerSkills(answer.skills)
    if (skills) return { ...agent, how: 'asked', at: answer.at, skills }
    return { ...agent, how: 'failed', reason: answer.reason || askPlan(agent.id)?.reason || 'no parsable answer', skills: null }
  })
}

const baseName = name => name.split(':').pop() // plugin skills are listed as plugin:skill

/** state: also say whether each skill is on or off in Claude Code and Codex. This starts Codex once, on a copy of its settings, and lists every folder those two read. */
export function collectSkills({ ask = false, cwd = process.cwd(), state = false } = {}) {
  const where = { home: HOME, cwd: path.resolve(cwd), project: findProject(path.resolve(cwd)) }
  const agents = agentsLoaded(ask), codex = agents.find(a => a.id === 'codex')
  const disabled = new Set(), projectRows = new Set(), counts = usage()
  const index = skillIndex(codex.skills && disabled, cwd, state ? skillRoots(where).map(r => ({ path: r.dir, codex: r.agent === 'codex' })) : [], projectRows)
  if (disabled.size) {
    const on = new Set(index.filter(s => !disabled.has(s)).map(s => s.name))
    const off = new Set([...disabled].map(s => s.name))
    codex.skills = codex.skills.filter(n => on.has(baseName(n)) || !off.has(baseName(n)))
  }
  const rows = index.map(s => {
    const loaded = {}
    for (const a of agents) loaded[a.id] = a.skills && !projectRows.has(s) ? a.skills.map(baseName).includes(s.name) : null // agents were asked outside of this project
    if (disabled.has(s)) loaded.codex = false
    return { ...s, uses: counts && (counts[s.name] || 0), loaded }
  })
  const listed = rows.filter((_, i) => !projectRows.has(index[i]))
  const names = new Set(listed.map(r => r.name)), userOnly = new Set(rows.filter(r => r.mode === 'user').map(r => r.name))
  for (const a of agents) {
    if (!a.skills) continue
    const loaded = new Set(a.skills.map(baseName))
    a.total = a.skills.length
    a.leaked = [...loaded].filter(n => userOnly.has(n)).length // user-only skills the model can still see
    a.missing = [...names].filter(n => !userOnly.has(n) && !loaded.has(n)) // auto skills the agent does not load
    a.external = [...loaded].filter(n => !names.has(n)).length // loaded from somewhere other than the skill dirs
  }
  const out = { rows, agents, usageKnown: counts !== null }
  return state ? { ...out, ...addStates(rows, where) } : out
}

/** Adds `state` to each row: { 'claude-code', codex }, null where the agent does not have the skill. Gives what the reader should know about the sources. */
function addStates(rows, where) {
  const places = skillPlaces(where), layers = claudeFacts(where), inCodex = places.some(p => p.agent === 'codex')
  let codex = codexFacts()
  if (codex && inCodex && !codex.relative) codex = { ...codex, answer: codexListSync({ cwd: where.cwd }) }
  const byReal = new Map()
  for (const p of places) byReal.set(tilde(p.real), [...(byReal.get(tilde(p.real)) || []), p])
  for (const row of rows) row.state = skillStates(byReal.get(row.path) || [], layers, codex)
  const unconfirmed = !codex || !inCodex ? null : codex.relative ? `a skill rule in ${codex.config} has a relative path` : codex.answer.reason
  return { ignoredSettings: layers.filter(l => l.status === 'ignored').map(({ file, why }) => ({ file, why })), codexUnconfirmed: unconfirmed }
}

export function collectSkill(name, { cwd = process.cwd() } = {}) {
  const { rows } = collectSkills({ cwd, state: true })
  const key = String(name).toLowerCase()
  const row = rows.find(r => r.name === name) || rows.find(r => r.name.toLowerCase() === key)
  if (!row) return { row: null, similar: rows.filter(r => r.name.toLowerCase().includes(key)).map(r => r.name).slice(0, 8) }
  return { row: { ...row, size: dirSize(row.path.replace('~', HOME)) } }
}

// ---- hooks ----
const parseJsonRecord = text => {
  if (text == null) return null
  try {
    const value = JSON.parse(text)
    return isRecord(value) ? value : null
  } catch { return null }
}
/** Parse one TOML value on a line. Quoted strings become strings; arrays and inline tables keep their shape; any bare value (number, boolean, date, malformed) is null so only quoted command strings are ever accepted. */
function parseTomlStringAt(raw, at) {
  const quote = raw[at]
  if (quote === "'") {
    if (raw.startsWith("'''", at)) {
      const end = raw.indexOf("'''", at + 3)
      return end < 0 ? { value: null, at: raw.length } : { value: raw.slice(at + 3, end), at: end + 3 }
    }
    const end = raw.indexOf("'", at + 1)
    return end < 0 ? { value: null, at: raw.length } : { value: raw.slice(at + 1, end), at: end + 1 }
  }
  const triple = raw.startsWith('"""', at)
  let out = '', i = at + (triple ? 3 : 1)
  while (i < raw.length) {
    if (triple && raw.startsWith('"""', i)) return { value: out, at: i + 3 }
    const ch = raw[i]
    if (!triple && ch === '"') return { value: out, at: i + 1 }
    if (ch === '\\') {
      const next = raw[i + 1]
      if (next === undefined) return { value: null, at: raw.length }
      if (next === 'n') { out += '\n'; i += 2; continue }
      if (next === 't') { out += '\t'; i += 2; continue }
      if (next === 'r') { out += '\r'; i += 2; continue }
      if (next === 'b') { out += '\b'; i += 2; continue }
      if (next === 'f') { out += '\f'; i += 2; continue }
      if (next === '"') { out += '"'; i += 2; continue }
      if (next === '\\') { out += '\\'; i += 2; continue }
      if (next === 'u' || next === 'U') {
        const size = next === 'u' ? 4 : 8, hex = raw.slice(i + 2, i + 2 + size)
        if (hex.length === size && /^[0-9a-fA-F]+$/.test(hex)) {
          const code = parseInt(hex, 16)
          if (code <= 0x10ffff) { out += String.fromCodePoint(code); i += 2 + size; continue }
        }
        return { value: null, at: Math.min(raw.length, i + 2 + size) }
      }
      out += next
      i += 2
      continue
    }
    if (!triple && ch === '\n') return { value: null, at: i }
    out += ch
    i++
  }
  return { value: null, at: raw.length }
}
function parseTomlValueAt(raw, startAt = 0) {
  let at = startAt
  const skip = () => { while (at < raw.length && /\s/.test(raw[at])) at++ }
  skip()
  if (at >= raw.length) return { value: null, at }
  const ch = raw[at]
  if (ch === '"' || ch === "'") return parseTomlStringAt(raw, at)
  if (ch === '[') {
    const list = []
    at++
    while (at < raw.length) {
      skip()
      if (raw[at] === ']') return { value: list, at: at + 1 }
      if (raw[at] === ',') { at++; continue }
      const from = at
      const item = parseTomlValueAt(raw, at)
      at = Math.max(item.at, from + 1)
      list.push(item.value)
      skip()
      if (raw[at] === ',') { at++; continue }
      if (raw[at] === ']') return { value: list, at: at + 1 }
      if (at < raw.length) at++
    }
    return { value: list, at }
  }
  if (ch === '{') {
    const table = {}
    at++
    while (at < raw.length) {
      skip()
      if (raw[at] === '}') return { value: table, at: at + 1 }
      if (raw[at] === ',') { at++; continue }
      let key = null
      if (raw[at] === '"' || raw[at] === "'") {
        const parsedKey = parseTomlStringAt(raw, at)
        at = Math.max(parsedKey.at, at + 1)
        key = typeof parsedKey.value === 'string' ? parsedKey.value : null
      } else {
        const m = /^[^\s=,}]+/.exec(raw.slice(at))
        if (m) { key = m[0]; at += m[0].length }
      }
      if (key == null) { if (at < raw.length) at++; continue }
      skip()
      if (raw[at] !== '=') {
        while (at < raw.length && raw[at] !== ',' && raw[at] !== '}') at++
        continue
      }
      at++
      const from = at
      const item = parseTomlValueAt(raw, at)
      at = Math.max(item.at, from + 1)
      table[key] = item.value
      skip()
      if (raw[at] === ',') { at++; continue }
      if (raw[at] === '}') return { value: table, at: at + 1 }
      if (at < raw.length) at++
    }
    return { value: table, at }
  }
  const m = /^[^\s,\]}]+/.exec(raw.slice(at))
  return { value: null, at: at + (m ? m[0].length : 1) } // bare values are not quoted strings
}
function parseTomlAssignments(lines) {
  const entries = []
  for (const line of lines) {
    const m = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*([\s\S]*)$/.exec(line)
    if (!m) continue
    entries.push([m[1] ?? m[2] ?? m[3], parseTomlValueAt(m[4]).value])
  }
  return entries
}
const unquoteTomlKey = key => String(key).trim().replace(/^["']|["']$/g, '')
/** Append hook handlers and matcher groups from typed TOML values. Only quoted command/type strings are shown. */
function appendTomlHooks(list, event, found) {
  if (!Array.isArray(list)) return
  for (const item of list) {
    if (!isRecord(item)) continue
    if (Array.isArray(item.hooks)) { appendTomlHooks(item.hooks, event, found); continue }
    const { command, type } = item
    if (command !== undefined && typeof command !== 'string') continue
    if (type !== undefined && typeof type !== 'string') continue
    const raw = (typeof command === 'string' && command) || (typeof type === 'string' && type) || null
    if (raw) found.push(`${event}: ${raw}`)
  }
}
/** Hook entries from Codex inline tables in config.toml: [hooks] arrays, [hooks.<Event>] tables and [[hooks.<Event>.hooks]]. */
function hookRowsFromToml(text) {
  const found = []
  for (const section of parseTomlSections(text ?? '')) {
    if (section.name === 'hooks') {
      for (const [key, value] of parseTomlAssignments(section.lines)) {
        const event = unquoteTomlKey(key)
        if (!event) continue
        if (Array.isArray(value)) appendTomlHooks(value, event, found)
        else if (isRecord(value)) appendTomlHooks([value], event, found)
      }
      continue
    }
    const header = /^hooks\.(.+)$/.exec(section.name)
    if (!header) continue
    const handler = /^(.*)\.hooks$/.exec(header[1])
    const event = unquoteTomlKey(handler ? handler[1] : header[1])
    if (!event) continue
    const record = Object.fromEntries(parseTomlAssignments(section.lines))
    appendTomlHooks([record], event, found)
  }
  return found
}
function hookRows(cwd = process.cwd()) {
  const rows = []
  const add = (agent, file, raw) => {
    const what = redactInline(raw)
    rows.push({ agent, by: ownerOf(what), what: what.slice(0, 60), file: tilde(file) })
  }
  function addHooks(agent, file, hooks) {
    if (!isRecord(hooks)) return
    for (const [event, groups] of Object.entries(hooks)) {
      if (!Array.isArray(groups)) continue
      for (const group of groups) {
        if (!Array.isArray(group?.hooks)) continue
        for (const hook of group.hooks) {
          if (!isRecord(hook)) continue
          const { command, type } = hook
          if (command !== undefined && typeof command !== 'string') continue
          if (type !== undefined && typeof type !== 'string') continue
          const text = command || type
          if (text) add(agent, file, `${event}: ${text}`)
        }
      }
    }
  }
  const seenFiles = new Set()
  const claimFile = file => {
    const key = canonicalPath(file)
    if (seenFiles.has(key)) return false
    seenFiles.add(key)
    return true
  }
  const addJsonHooks = (agent, file, unwrap = false) => {
    if (!claimFile(file)) return
    const doc = parseJsonRecord(readTextSafe(file))
    if (!doc) return
    addHooks(agent, file, unwrap && Object.hasOwn(doc, 'hooks') ? doc.hooks : doc)
  }
  const addTomlHooks = (agent, file) => {
    if (!claimFile(file)) return
    const text = readTextSafe(file)
    if (text == null) return
    for (const raw of hookRowsFromToml(text)) add(agent, file, raw)
  }
  const addDirEntries = (agent, dir) => {
    for (const name of list(dir)) {
      const file = path.join(dir, name)
      if (!claimFile(file) || isBlockedCredentialFile(file)) continue
      add(agent, file, name)
    }
  }
  const claudeDir = claudeConfigDir(HOME)
  for (const file of [path.join(claudeDir, 'settings.json'), path.join(claudeDir, 'settings.local.json')]) {
    if (!claimFile(file)) continue
    const doc = parseJsonRecord(readTextSafe(file))
    if (doc) addHooks('claude-code', file, doc.hooks)
  }
  const codexDir = codexHome(HOME)
  addJsonHooks('codex', path.join(codexDir, 'hooks.json'), true)
  addTomlHooks('codex', path.join(codexDir, 'config.toml'))
  for (const dir of projectCodexDirs(cwd)) {
    addJsonHooks('codex', path.join(dir.path, 'hooks.json'), true)
    addTomlHooks('codex', path.join(dir.path, 'config.toml'))
  }
  for (const name of list(codexDir).filter(n => n.endsWith('.sh'))) {
    const file = path.join(codexDir, name)
    if (claimFile(file)) add('codex', file, name)
  }
  for (const { file, event, command } of antigravityHooks({ home: HOME, root: projectRootOf(cwd) })) add('antigravity', file, `${event}: ${command}`)
  addDirEntries('pi', path.join(piAgentDir(HOME), 'extensions'))
  addDirEntries('opencode', home('.config/opencode/plugins'))
  for (const dir of projectPluginDirs(cwd)) addDirEntries(dir.agent, dir.path)
  return rows
}

// ---- apps that drive agents ----
function appRows({ sizes = true, cwd = process.cwd() } = {}) {
  const installed = list('/Applications').join(' ').toLowerCase().replace(/ /g, ''), hooks = hookRows(cwd)
  const names = [...new Set([...Object.keys(APP_DIRS), ...hooks.map(h => h.by).filter(Boolean)])]
  return names.map(app => {
    const dirs = APP_DIRS[app] || []
    const key = appKey(app), found = dirs.filter(d => exists(home(d)))
    const wrote = hooks.filter(h => h.by === app)
    if (!found.length && !wrote.length) return null
    const running = run('pgrep', ['-f', `/\\.${key}/`]).trim() !== ''
    const state = installed.includes(key) ? 'installed' : running ? 'running-no-app' : 'missing'
    return { app, state, dirs: found.map(d => '~/' + d), size: sizes ? found.reduce((sum, d) => sum + dirSize(home(d)), 0) : null, hooks: wrote.length, wrote }
  }).filter(Boolean)
}

export const collectHooks = ({ cwd = process.cwd() } = {}) => ({ rows: hookRows(cwd), apps: appRows({ sizes: false, cwd }) })
export const collectApps = ({ cwd = process.cwd() } = {}) => ({ rows: appRows({ cwd }) })

// ---- things nobody uses any more ----
export const SECRET_KEY = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i

/** Disabled plugins without files on disk, counted per command to suggest. `clean` only edits ~/.claude/settings.json: not Codex, not another CLAUDE_CONFIG_DIR. */
export function settingsOnlyPlugins(rows) {
  const file = path.join(claudeConfigDir(HOME), 'settings.json')
  const settings = realOf(file) === realOf(home('.claude/settings.json')) ? readJson(file).enabledPlugins || {} : {}
  const cleanable = r => r.agent === 'claude-code' && settings[r.marketplace ? `${r.name}@${r.marketplace}` : r.name] === false
  const found = rows.filter(r => !r.onDisk), n = found.filter(cleanable).length
  return [{ n, hint: 'mamemop clean --kind disabled-plugin' }, { n: found.length - n, hint: 'mamemop plugins --disabled' }].filter(group => group.n)
}

export function collectUnused({ cwd = process.cwd() } = {}) {
  const skills = skillIndex(undefined, cwd), counts = usage(), rows = []
  if (counts) for (const s of skills) if (!counts[s.name]) rows.push({ kind: 'skill', name: s.name, source: s.source, path: s.path })
  for (const a of appRows({ cwd })) if (a.state !== 'installed') rows.push({ kind: 'app', name: a.app, state: a.state, dirs: a.dirs, size: a.size, hooks: a.hooks })
  const claudeSettingsFile = path.join(claudeConfigDir(HOME), 'settings.json')
  const settings = readJson(claudeSettingsFile)
  const installed = readJson(path.join(claudeConfigDir(HOME), 'plugins/installed_plugins.json')).plugins || {}
  const onDisk = plugin => [installed[plugin]].flat().some(entry => !!entry?.installPath && exists(entry.installPath))
  for (const [plugin, enabled] of Object.entries(settings.enabledPlugins || {})) if (!enabled) rows.push({ kind: 'plugin', name: plugin, agent: 'claude-code', onDisk: onDisk(plugin) })
  const codexConfigFile = path.join(codexHome(HOME), 'config.toml')
  const codexConfig = readTextSafe(codexConfigFile) ?? ''
  const projects = codexProjects(codexConfig)
  for (const p of projects) if (!exists(p)) rows.push({ kind: 'project', name: tilde(p), agent: 'codex' })
  // Names only: the values are never read out of the settings object.
  for (const key of Object.keys(settings.env || {})) if (SECRET_KEY.test(key)) rows.push({ kind: 'secret', name: key, file: tilde(claudeSettingsFile) })
  return { rows, totals: { skills: skills.length, usageKnown: counts !== null, projects: projects.length, pluginStoreSize: dirSize(path.join(claudeConfigDir(HOME), 'plugins')) } }
}

export function collectAll({ cwd = process.cwd() } = {}) {
  const { rows: skills, agents } = collectSkills({ cwd })
  return { skills, agents, hooks: hookRows(cwd), apps: appRows({ cwd }), unused: collectUnused({ cwd }), usage: usage() ?? {} }
}
