// Extended collect layer: here, worktrees, plugins, mcp, bloat, audit, diff, status.
// Read-only. The only thing ever written is the diff snapshot under os.tmpdir().
// Secret values are never returned: only the names of keys that hold them.
// Plain data out: English keys, no ANSI colour, no display prose, no dependencies.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { tilde, AGENTS, collectSkills, collectHooks, collectApps, SECRET_KEY, repoRoots, findProject, projectTest, parseFrontmatter, collectSkillDirs, projectSkillDirs, projectPluginDirs, projectRootOf, projectCodexDirs, readText, settingsOnlyPlugins } from './collect.mjs'
import { isBlockedCredentialFile } from './redact.mjs'
import { readMcp, parentMcpFiles, codexProjects, parseTomlSections, tomlBool, tomlKeyNames, mcpSection } from './mcp.mjs'
import { claudeConfigDir, codexHome, piAgentDir } from './config-roots.mjs'
import { antigravityHookFiles } from './antigravity.mjs'

const HOME = os.homedir()
const home = (...parts) => path.join(HOME, ...parts)
const fromTilde = p => (typeof p === 'string' && p.startsWith('~') ? path.join(HOME, p.slice(1)) : p)
const exists = p => { try { return fs.existsSync(p) } catch { return false } }
const statSafe = p => { try { return fs.statSync(p) } catch { return null } }
const lstatSafe = p => { try { return fs.lstatSync(p) } catch { return null } }
const isDir = p => { const st = statSafe(p); return !!st && st.isDirectory() }
const isFile = p => { const st = statSafe(p); return !!st && st.isFile() }
const realOf = p => { try { return fs.realpathSync(p) } catch { return p } }
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v)
const list = dir => { try { return fs.readdirSync(dir).filter(n => n !== '.DS_Store').sort() } catch { return [] } }
const readRegularFile = (file, encoding) => {
  if (!isFile(file)) return null
  try { return fs.readFileSync(file, encoding) } catch { return null }
}
const readTextSafe = file => {
  if (isBlockedCredentialFile(file)) return null
  let real
  try { real = fs.realpathSync(file) } catch { return null }
  if (isBlockedCredentialFile(real)) return null
  return readRegularFile(real, 'utf8')
}
const readJson = file => { try { return JSON.parse(readText(file)) } catch { return null } }
const unique = values => [...new Set(values)]
const preview = (values, max = 8) => values.length <= max ? values.join(', ') : `${values.slice(0, max).join(', ')}, +${values.length - max} more`

// Disk size for directories, exact byte length for files.
function duBytes(p) {
  const r = spawnSync('du', ['-sk', p], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
  if (r.error || r.status !== 0) return 0
  const kb = parseInt(String(r.stdout || '').split(/\s+/)[0] || '0', 10)
  return Number.isFinite(kb) ? kb * 1024 : 0
}
function sizeOf(p) {
  const st = statSafe(p)
  if (!st) return 0
  return st.isDirectory() ? duBytes(p) : st.size
}

const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
function git(args, { timeout = 3000 } = {}) {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout, maxBuffer: 4 * 1024 * 1024, env: GIT_ENV })
  if (r.error || r.status !== 0) return { ok: false, stdout: '' }
  return { ok: true, stdout: r.stdout || '' }
}
// Resolve a repository's worktree root, git dir and common git dir from .git entries alone.
// Returns null for non-repositories, unreadable entries and malformed or non-regular .git files.
function resolveGitRepo(start) {
  let abs
  try { abs = fs.realpathSync(path.resolve(start)) } catch { return null }
  if (!isDir(abs)) return null
  for (let dir = abs; ; dir = path.dirname(dir)) {
    const dotGit = path.join(dir, '.git')
    if (lstatSafe(dotGit)) {
      const st = statSafe(dotGit)
      if (!st) return null
      if (st.isDirectory()) return { root: dir, gitDir: dotGit, commonDir: dotGit }
      if (!st.isFile()) return null
      const firstLine = (readTextSafe(dotGit) ?? '').split(/\r?\n/, 1)[0].trim()
      const match = /^gitdir:\s*(.+)$/.exec(firstLine)
      if (!match) return null
      const gitDir = path.resolve(dir, match[1].trim())
      if (!isDir(gitDir)) return null
      let commonDir = gitDir
      const commonFile = path.join(gitDir, 'commondir')
      if (lstatSafe(commonFile)) {
        const cst = statSafe(commonFile)
        if (!cst || !cst.isFile()) return null
        const raw = readTextSafe(commonFile)?.trim()
        if (!raw) return null
        commonDir = path.resolve(gitDir, raw)
        if (!isDir(commonDir)) return null
      }
      return { root: dir, gitDir, commonDir }
    }
    if (path.dirname(dir) === dir) return null
  }
}

const projectRootCache = new Map()
export function clearProjectRootCache() {
  projectRootCache.clear()
}
export function projectRoot(cwd) {
  const abs = path.resolve(cwd || process.cwd())
  if (projectRootCache.has(abs)) return { abs, repoRoot: projectRootCache.get(abs) }
  const repo = resolveGitRepo(abs)
  const repoRoot = repo ? repo.root : null
  projectRootCache.set(abs, repoRoot)
  return { abs, repoRoot }
}

// Shared conventions from collect.mjs (SKILL_DIRS is not exported there).
const claudeDir = () => claudeConfigDir(HOME)
const codexDir = () => codexHome(HOME)
const piDir = () => piAgentDir(HOME)
const skillDirs = (cwd = process.cwd()) => collectSkillDirs(cwd)

// Measured size of a skill's per-turn catalog entry: name plus description.
// Falls back to the frontmatter block (or first line) when fields are missing.
function catalogEntryBytes(file) {
  const st = statSafe(file)
  if (!st || !st.isFile()) return 0
  let buf
  try {
    if (isBlockedCredentialFile(fs.realpathSync(file))) return 0 // SKILL.md may be a link to anything
    buf = fs.readFileSync(file)
  } catch { return 0 }
  const text = buf.toString('utf8')
  const { fields, block } = parseFrontmatter(text)
  const name = (fields.name || '').trim()
  const description = (fields.description || '').replace(/\s+/g, ' ').trim()
  if (name && description) return Buffer.byteLength(`${name}: ${description}`, 'utf8')
  if (block) return Buffer.byteLength(block, 'utf8')
  const firstLine = text.split(/\r?\n/).find(line => line.trim()) || text.slice(0, 400)
  return Buffer.byteLength(firstLine, 'utf8')
}

const splitPluginName = full => {
  const text = String(full)
  const at = text.lastIndexOf('@')
  if (at <= 0) return { name: text, marketplace: null }
  return { name: text.slice(0, at), marketplace: text.slice(at + 1) }
}

// ---- here ----
const PROJECT_INSTRUCTIONS = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.cursorrules', '.claude/CLAUDE.md', '.codex/AGENTS.md']
const globalInstructions = () => [
  path.join(claudeDir(), 'CLAUDE.md'),
  path.join(codexDir(), 'AGENTS.md'),
  home('.gemini/GEMINI.md'),
  path.join(piDir(), 'AGENTS.md'),
  home('.config/opencode/AGENTS.md'),
].map(file => ({ name: tilde(file), file }))

// Rules folders and override instruction files documented by each tool. Each entry keeps the agent that reads it.
const ruleFiles = (dir, ext) => list(dir).filter(name => !name.startsWith('.') && name.endsWith(ext)).map(name => path.join(dir, name))
const extraProjectInstructions = root => [
  ...ruleFiles(path.join(root, '.agents/rules'), '.md').map(file => ({ agent: 'antigravity', scope: 'project', name: path.relative(root, file), file })),
  ...ruleFiles(path.join(root, '.cursor/rules'), '.mdc').map(file => ({ agent: 'cursor', scope: 'project', name: path.relative(root, file), file })),
]
const extraGlobalInstructions = () => {
  const geminiConfig = home('.gemini/config'), pi = piDir()
  return [
    ...ruleFiles(path.join(claudeDir(), 'rules'), '.md').map(file => ({ agent: 'claude-code', scope: 'global', name: tilde(file), file })),
    ...[path.join(geminiConfig, 'AGENTS.md'), path.join(geminiConfig, 'GEMINI.md')].map(file => ({ agent: 'antigravity', scope: 'global', name: tilde(file), file })),
    ...ruleFiles(path.join(geminiConfig, 'rules'), '.md').map(file => ({ agent: 'antigravity', scope: 'global', name: tilde(file), file })),
    ...[path.join(pi, 'AGENTS.override.md'), path.join(pi, 'CLAUDE.md')].map(file => ({ agent: 'pi', scope: 'global', name: tilde(file), file })),
  ]
}
const PROJECT_CONFIGS = [
  ['.claude', 'claude-code'],
  ['.agents', 'shared'],
  ['.codex', 'codex'],
  ['.cursor', 'cursor'],
  ['.pi', 'pi'],
  ['.omp', 'omp'],
  ['.opencode', 'opencode'],
  ['.mcp.json', 'mcp'],
]

function countFiles(dir, { max = 20000, budgetMs = 250 } = {}) {
  const started = Date.now()
  let count = 0
  const stack = [dir]
  while (stack.length) {
    if (count >= max || Date.now() - started > budgetMs) break
    const current = stack.pop()
    let entries
    try { entries = fs.readdirSync(current, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (entry.name === '.git') continue
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') stack.push(path.join(current, entry.name)) }
      else count++
    }
  }
  return count
}

export function collectHere({ cwd = process.cwd() } = {}) {
  const { abs, repoRoot } = projectRoot(cwd)
  const root = repoRoot || projectRootOf(abs)

  const candidates = [
    ...PROJECT_INSTRUCTIONS.map(name => ({ scope: 'project', name, file: path.join(root, name), base: true })),
    ...globalInstructions().map(item => ({ scope: 'global', name: item.name, file: item.file, base: true })),
    ...extraProjectInstructions(root).map(item => ({ ...item, base: false })),
    ...extraGlobalInstructions().map(item => ({ ...item, base: false })),
  ]
  const instructions = []
  // One canonical file counts once when cwd === $HOME or folders overlap. Existing project/global instruction
  // aliases (AGENTS.md linked to CLAUDE.md) stay listed with their link relation.
  const seenCanonical = new Map()
  for (const item of candidates) {
    if (!exists(item.file)) continue
    if (isBlockedCredentialFile(item.file)) continue
    const linkStat = lstatSafe(item.file)
    const isLink = !!linkStat && linkStat.isSymbolicLink()
    let realPath = item.file
    try { realPath = fs.realpathSync(item.file) } catch {}
    if (isBlockedCredentialFile(realPath)) continue
    const identity = item.base ? path.basename(item.file) : null
    const prior = seenCanonical.get(realPath)
    if (prior) {
      if (!item.base || !prior.allBase || (identity !== null && prior.baseIdentities.has(identity))) continue
      prior.baseIdentities.add(identity)
    } else {
      seenCanonical.set(realPath, { allBase: !!item.base, baseIdentities: new Set(item.base ? [identity] : []) })
    }
    const buf = readRegularFile(item.file)
    if (buf === null) continue
    const text = buf.toString('utf8')
    const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
    let linkTarget = null
    if (isLink) { try { linkTarget = tilde(fs.readlinkSync(item.file)) } catch {} }
    instructions.push({
      scope: item.scope,
      name: item.name,
      path: tilde(item.file),
      realPath: tilde(realPath),
      isLink,
      linkTarget,
      bytes: buf.length,
      lines,
      sha1: crypto.createHash('sha1').update(buf).digest('hex'),
      sameAs: [],
    })
  }
  for (const row of instructions) row.sameAs = instructions.filter(other => other !== row && other.sha1 === row.sha1).map(other => other.path)

  const configs = []
  for (const [name, agent] of PROJECT_CONFIGS) {
    const p = path.join(root, name)
    const st = statSafe(p)
    if (!st) continue
    const dirEntry = st.isDirectory()
    configs.push({
      name,
      agent,
      path: tilde(p),
      isDir: dirEntry,
      fileCount: dirEntry ? countFiles(p) : 1,
      bytes: dirEntry ? duBytes(p) : st.size,
      entries: dirEntry ? list(p).slice(0, 10) : [],
    })
  }

  for (const { file, dir } of parentMcpFiles({ home: HOME, root })) {
    configs.push({ name: '.mcp.json', agent: 'mcp', path: tilde(file), isDir: false, fileCount: 1, bytes: sizeOf(file), entries: [], inheritedFrom: tilde(dir) })
  }

  const localSkills = []
  const localSkillDirs = [
    { rel: '.claude/skills', path: path.join(root, '.claude/skills') },
    ...projectSkillDirs(abs),
  ]
  const seenLocalSkillDirs = new Set()
  for (const spec of localSkillDirs) {
    const base = spec.path
    const key = realOf(base)
    if (seenLocalSkillDirs.has(key)) continue
    seenLocalSkillDirs.add(key)
    const rel = path.relative(root, base) || spec.rel
    for (const name of list(base)) {
      const p = path.join(base, name)
      const md = path.join(p, 'SKILL.md')
      if (!exists(md)) continue
      const mdText = readTextSafe(md)
      if (mdText == null) continue // never open a credential file through a skill link
      const linkStat = lstatSafe(p)
      const fields = parseFrontmatter(mdText).fields
      localSkills.push({
        name,
        dir: rel,
        path: tilde(p),
        mode: fields['disable-model-invocation'] === 'true' ? 'user' : 'auto',
        isLink: !!linkStat && linkStat.isSymbolicLink(),
      })
    }
  }

  const rows = [
    ...instructions.map(row => ({
      kind: 'instruction',
      scope: row.scope,
      name: row.name,
      path: row.path,
      bytes: row.bytes,
      detail: `${row.lines} lines${row.isLink ? ' | symlink' : ''}${row.sameAs.length ? ` | same sha1 as ${row.sameAs.length} other` : ''}`,
    })),
    ...configs.map(row => ({
      kind: 'config',
      scope: 'project',
      name: row.name,
      path: row.path,
      bytes: row.bytes,
      detail: `${row.agent} | ${row.isDir ? `${row.fileCount} files` : 'file'}${row.inheritedFrom ? ' | from a parent folder' : ''}`,
    })),
    ...localSkills.map(row => ({
      kind: 'skill',
      scope: 'project',
      name: row.name,
      path: row.path,
      bytes: sizeOf(fromTilde(row.path)),
      detail: `${row.dir} | ${row.mode}${row.isLink ? ' | symlink' : ''}`,
    })),
  ]

  return {
    cwd: tilde(abs),
    repoRoot: repoRoot ? tilde(repoRoot) : null,
    rows,
    instructions,
    configs,
    localSkills,
  }
}

// ---- worktrees ----
const WORKTREE_SKIP = new Set(['node_modules', '.git', 'Library', '.Trash'])
const MAX_DISCOVERY_DEPTH = 2
const ZERO_SHA1 = '0'.repeat(40)
const SHA1_HEX = /^[0-9a-f]{40}$/i
const FALLBACK_WORKTREE = Symbol('fallback-worktree')
const SKIP_WORKTREE = Symbol('skip-worktree')

function lstatEntry(file) {
  try { return { st: fs.lstatSync(file) } } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return { missing: true }
    return { error: true }
  }
}

// Read a file under .git through the regular-file guard. Links are followed only when asked.
function readGitFile(file, { followLinks = true } = {}) {
  const entry = lstatEntry(file)
  if (entry.missing) return { state: 'missing' }
  if (!entry.st) return { state: 'error' }
  // Check every link hop before either opening the file or handing a linked HEAD to Git.
  if (isBlockedCredentialFile(file)) return { state: 'nonregular' }
  const st = entry.st
  if (st.isSymbolicLink()) {
    if (!followLinks) return { state: 'link' }
    const target = statSafe(file)
    if (!target) return { state: 'link' }
    if (target.isDirectory()) return { state: 'dir' }
    if (!target.isFile()) return { state: 'nonregular' }
  } else if (st.isDirectory()) {
    return { state: 'dir' }
  } else if (!st.isFile()) {
    return { state: 'nonregular' }
  }
  const text = readRegularFile(file, 'utf8')
  return text === null ? { state: 'error' } : { state: 'ok', text }
}

function parseGitConfigValue(raw) {
  let out = ''
  let quoted = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quoted) {
      if (ch === '\\') {
        const next = raw[++i]
        if (next === undefined) return null
        if (next === 'n') out += '\n'
        else if (next === 't') out += '\t'
        else if (next === 'b') out += '\b'
        else if (next === '\\' || next === '"') out += next
        else return null
        continue
      }
      if (ch === '"') { quoted = false; continue }
      out += ch
      continue
    }
    if (ch === '"') { quoted = true; continue }
    if (ch === '#' || ch === ';') break
    if (ch === '\\') return null
    out += ch
  }
  return quoted ? null : out.trim()
}

// Only the settings that decide whether the main worktree and its refs can be read as sha1 files.
function parseWorktreeConfig(text) {
  const values = new Map()
  let section = null
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue
    if (trimmed.startsWith('[')) {
      const m = /^\[\s*([A-Za-z0-9-]+)(?:\s+("(?:\\.|[^"\\])*"))?\s*\](?:\s*(?:[#;].*)?)?$/.exec(trimmed)
      if (!m) return null
      section = m[2] ? `${m[1].toLowerCase()} ${m[2]}` : m[1].toLowerCase()
      if (section === 'include' || section.startsWith('includeif')) return null
      continue
    }
    if (!section) return null
    if (section !== 'core' && section !== 'extensions') continue
    const m = /^([A-Za-z][A-Za-z0-9-]*)(?:\s*=\s*(.*))?$/.exec(trimmed)
    if (!m) return null
    let value = 'true'
    if (m[2] !== undefined) {
      value = parseGitConfigValue(m[2])
      if (value === null) return null
    }
    values.set(`${section}.${m[1].toLowerCase()}`, value)
  }
  return values
}

function directWorktreeConfig(gitDir) {
  const file = readGitFile(path.join(gitDir, 'config'))
  if (file.state !== 'ok') return file.state === 'nonregular' ? SKIP_WORKTREE : FALLBACK_WORKTREE
  const values = parseWorktreeConfig(file.text)
  if (!values) return FALLBACK_WORKTREE
  const boolOf = value => {
    if (value === undefined) return false
    const v = value.trim().toLowerCase()
    if (['true', 'yes', 'on', '1'].includes(v)) return true
    if (['false', 'no', 'off', '0', ''].includes(v)) return false
    return null
  }
  const bare = boolOf(values.get('core.bare'))
  if (bare !== false) return FALLBACK_WORKTREE
  if (values.has('core.worktree')) return FALLBACK_WORKTREE
  const version = values.get('core.repositoryformatversion')
  if (version !== undefined && !/^[01]$/.test(version.trim())) return FALLBACK_WORKTREE
  const objectFormat = values.get('extensions.objectformat')
  if (objectFormat !== undefined && objectFormat.trim().toLowerCase() !== 'sha1') return FALLBACK_WORKTREE
  const refStorage = values.get('extensions.refstorage')
  if (refStorage !== undefined && refStorage.trim().toLowerCase() !== 'files') return FALLBACK_WORKTREE
  if (values.has('extensions.compatobjectformat')) return FALLBACK_WORKTREE
  const worktreeConfig = boolOf(values.get('extensions.worktreeconfig'))
  if (worktreeConfig === null) return FALLBACK_WORKTREE
  if (worktreeConfig && !lstatEntry(path.join(gitDir, 'config.worktree')).missing) return FALLBACK_WORKTREE
  const knownExtensions = new Set(['objectformat', 'refstorage', 'compatobjectformat', 'worktreeconfig', 'preciousobjects', 'partialclone'])
  for (const key of values.keys()) {
    if (!key.startsWith('extensions.')) continue
    if (!knownExtensions.has(key.slice('extensions.'.length))) return FALLBACK_WORKTREE
  }
  return null
}

function isSafeBranchRef(ref) {
  if (!ref.startsWith('refs/heads/')) return false
  const rest = ref.slice('refs/heads/'.length)
  if (!rest || rest.endsWith('.') || rest.endsWith('/')) return false
  return rest.split('/').every(part => part && part !== '.' && part !== '..' && !part.startsWith('.') && !part.endsWith('.lock') && /^[A-Za-z0-9._@+-]+$/.test(part))
}

function lookupPackedRef(text, ref) {
  let found = null
  for (const line of String(text).split(/\r?\n/)) {
    if (!line) continue
    if (line.startsWith('#')) continue
    if (line.startsWith('^')) {
      if (!SHA1_HEX.test(line.slice(1).trim())) return FALLBACK_WORKTREE
      continue
    }
    const gap = line.indexOf(' ')
    if (gap <= 0) return FALLBACK_WORKTREE
    const oid = line.slice(0, gap)
    const name = line.slice(gap + 1).trim()
    if (!SHA1_HEX.test(oid) || !name) return FALLBACK_WORKTREE
    if (name === ref) found = oid.toLowerCase()
  }
  return found || ZERO_SHA1
}

function resolveDirectBranchRef(gitDir, ref) {
  const loose = readGitFile(path.join(gitDir, ...ref.split('/')))
  if (loose.state === 'ok') {
    const oid = loose.text.trim()
    return SHA1_HEX.test(oid) ? oid.toLowerCase() : FALLBACK_WORKTREE
  }
  if (loose.state === 'missing') {
    const packed = readGitFile(path.join(gitDir, 'packed-refs'))
    if (packed.state === 'missing') return ZERO_SHA1
    if (packed.state === 'ok') return lookupPackedRef(packed.text, ref)
    return packed.state === 'nonregular' ? SKIP_WORKTREE : FALLBACK_WORKTREE
  }
  return loose.state === 'nonregular' ? SKIP_WORKTREE : FALLBACK_WORKTREE
}

function resolveDirectHead(gitDir) {
  const headFile = readGitFile(path.join(gitDir, 'HEAD'), { followLinks: false })
  if (headFile.state === 'nonregular') return SKIP_WORKTREE
  if (headFile.state !== 'ok') return FALLBACK_WORKTREE
  const text = headFile.text.trim()
  const sym = /^ref:\s*(\S+)$/.exec(text)
  if (sym) {
    const ref = sym[1]
    if (!isSafeBranchRef(ref)) return FALLBACK_WORKTREE
    const head = resolveDirectBranchRef(gitDir, ref)
    if (head === FALLBACK_WORKTREE || head === SKIP_WORKTREE) return head
    return { head, branch: ref.slice('refs/heads/'.length), detached: false }
  }
  if (!SHA1_HEX.test(text)) return FALLBACK_WORKTREE
  return { head: text.toLowerCase(), branch: null, detached: true }
}

// Main single-worktree repos can be read from HEAD and refs without spawning git.
function directWorktreeEntries(repo) {
  if (!repo) return FALLBACK_WORKTREE
  const dotGit = path.join(repo.root, '.git')
  const dotEntry = lstatEntry(dotGit)
  if (!dotEntry.st || !dotEntry.st.isDirectory()) return FALLBACK_WORKTREE
  if (path.resolve(repo.gitDir) !== path.resolve(dotGit)) return FALLBACK_WORKTREE
  if (path.resolve(repo.commonDir) !== path.resolve(repo.gitDir)) return FALLBACK_WORKTREE
  if (!lstatEntry(path.join(repo.gitDir, 'reftable')).missing) return FALLBACK_WORKTREE

  const worktreesEntry = lstatEntry(path.join(repo.gitDir, 'worktrees'))
  if (!worktreesEntry.missing) {
    if (!worktreesEntry.st || !worktreesEntry.st.isDirectory()) return FALLBACK_WORKTREE
    let names
    try { names = fs.readdirSync(path.join(repo.gitDir, 'worktrees')) } catch { return FALLBACK_WORKTREE }
    if (names.length) return FALLBACK_WORKTREE
  }

  const config = directWorktreeConfig(repo.gitDir)
  if (config !== null) return config

  const head = resolveDirectHead(repo.gitDir)
  if (head === FALLBACK_WORKTREE || head === SKIP_WORKTREE) return head

  return [{
    path: repo.root,
    head: head.head,
    branch: head.branch,
    isBare: false,
    detached: head.detached,
    locked: false,
    prunable: false,
  }]
}

function discoverRepos() {
  const found = []
  const visit = (dir, depth) => {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory() || WORKTREE_SKIP.has(entry.name)) continue
      const p = path.join(dir, entry.name)
      if (exists(path.join(p, '.git'))) found.push(p)
      if (depth < MAX_DISCOVERY_DEPTH) visit(p, depth + 1)
    }
  }
  for (const root of repoRoots()) visit(root, 1)
  return found
}

function codexProjectPaths() {
  return codexProjects(readText(path.join(codexDir(), 'config.toml'))).map(fromTilde)
}

function claudeProjectPaths() {
  const doc = readJson(home('.claude.json'))
  const projects = doc && doc.projects && typeof doc.projects === 'object' && !Array.isArray(doc.projects) ? doc.projects : null
  return projects ? Object.keys(projects).map(fromTilde) : []
}

function parseWorktreePorcelain(text) {
  const entries = []
  let current = null
  const flush = () => {
    if (!current || !current.path) return
    entries.push({
      path: current.path,
      head: current.head || null,
      branch: current.branch ? current.branch.replace(/^refs\/heads\//, '') : null,
      isBare: !!current.isBare,
      detached: !!current.detached,
      locked: !!current.locked,
      prunable: !!current.prunable,
    })
  }
  for (const line of String(text || '').split('\n')) {
    if (line.trim() === '') { flush(); current = null; continue }
    const gap = line.indexOf(' ')
    const key = gap < 0 ? line : line.slice(0, gap)
    const value = gap < 0 ? '' : line.slice(gap + 1)
    if (key === 'worktree') { flush(); current = { path: value }; continue }
    if (!current) continue
    if (key === 'HEAD') current.head = value
    else if (key === 'branch') current.branch = value
    else if (key === 'bare') current.isBare = true
    else if (key === 'detached') current.detached = true
    else if (key === 'locked') current.locked = true
    else if (key === 'prunable') current.prunable = true
  }
  flush()
  return entries
}

function countDirty(wtPath) {
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-C', wtPath, 'status', '--porcelain'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1200, maxBuffer: 2 * 1024 * 1024, env: GIT_ENV })
  if (r.error || r.status !== 0) return null
  const out = r.stdout || ''
  if (!out) return 0
  let count = 0
  for (const line of out.split('\n')) {
    if (!line.trim()) continue
    count++
    if (count >= 500) break
  }
  return count
}

export function collectWorktrees({ cwd = process.cwd() } = {}) {
  const abs = path.resolve(cwd)
  const { repoRoot } = projectRoot(cwd)
  const candidates = [...discoverRepos(), ...codexProjectPaths().filter(p => exists(p)), ...claudeProjectPaths().filter(p => exists(p))]
  if (repoRoot && exists(repoRoot)) candidates.push(repoRoot)
  if (exists(abs)) candidates.push(abs)

  // Deduplicate by realpath of the shared git common dir.
  const repos = new Map()
  for (const candidate of candidates) {
    const repo = resolveGitRepo(candidate)
    if (!repo) continue
    let common
    try { common = fs.realpathSync(repo.commonDir) } catch { common = path.resolve(repo.commonDir) }
    if (!repos.has(common)) repos.set(common, { probe: candidate, repo })
  }

  const rows = []
  let repoCount = 0
  for (const { probe, repo } of repos.values()) {
    let entries = directWorktreeEntries(repo)
    if (entries === SKIP_WORKTREE) continue
    if (entries === FALLBACK_WORKTREE) {
      const listing = git(['-C', probe, 'worktree', 'list', '--porcelain'], { timeout: 4000 })
      if (!listing.ok) continue
      entries = parseWorktreePorcelain(listing.stdout)
    }
    if (!entries.length) continue
    repoCount++
    const mainPath = entries[0].path
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]
      const wtExists = exists(entry.path)
      const dirtyCount = wtExists && !entry.isBare ? countDirty(entry.path) : null
      rows.push({
        repo: path.basename(mainPath),
        repoPath: tilde(mainPath),
        path: tilde(entry.path),
        exists: wtExists,
        branch: entry.branch,
        head: entry.head,
        isMain: i === 0,
        isBare: entry.isBare,
        detached: entry.detached,
        locked: entry.locked,
        prunable: entry.prunable,
        dirtyCount,
      })
    }
  }

  const totals = {
    repos: repoCount,
    worktrees: rows.length,
    linked: rows.filter(r => !r.isMain).length,
    dirty: rows.filter(r => typeof r.dirtyCount === 'number' && r.dirtyCount > 0).length,
    prunable: rows.filter(r => r.prunable).length,
    missing: rows.filter(r => !r.exists).length,
  }
  return { rows, totals }
}

// ---- plugins ----
export function collectPlugins({ cwd = process.cwd() } = {}) {
  const rows = []

  // Claude Code: enabledPlugins + installed_plugins.json.
  const settings = readJson(path.join(claudeDir(), 'settings.json')) || {}
  const enabledMap = settings.enabledPlugins && typeof settings.enabledPlugins === 'object' ? settings.enabledPlugins : {}
  const installedDoc = readJson(path.join(claudeDir(), 'plugins/installed_plugins.json')) || {}
  const installedMap = installedDoc.plugins && typeof installedDoc.plugins === 'object' ? installedDoc.plugins : {}
  const installedNames = new Set()
  const seenEntries = new Set()
  for (const [full, rawEntries] of Object.entries(installedMap)) {
    installedNames.add(full)
    const { name, marketplace } = splitPluginName(full)
    const entries = Array.isArray(rawEntries) ? rawEntries : (rawEntries && typeof rawEntries === 'object' ? [rawEntries] : [])
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue
      const scope = entry.scope || null
      const installPath = entry.installPath || null
      const key = [full, scope || '', installPath || ''].join('|')
      if (seenEntries.has(key)) continue
      seenEntries.add(key)
      const onDisk = !!installPath && exists(installPath)
      rows.push({
        agent: 'claude-code',
        name,
        marketplace,
        enabled: enabledMap[full] === true,
        scope,
        version: entry.version || null,
        installedAt: entry.installedAt || null,
        path: installPath ? tilde(installPath) : null,
        size: onDisk ? sizeOf(installPath) : 0,
        onDisk,
      })
    }
  }
  for (const [full, enabled] of Object.entries(enabledMap)) {
    if (installedNames.has(full)) continue
    const { name, marketplace } = splitPluginName(full)
    rows.push({
      agent: 'claude-code',
      name,
      marketplace,
      enabled: enabled === true,
      scope: null,
      version: null,
      installedAt: null,
      path: null,
      size: 0,
      onDisk: false,
    })
  }

  // Codex: [plugins."name@marketplace"] sections in config.toml.
  const codexCache = path.join(codexDir(), 'plugins/cache')
  for (const section of parseTomlSections(readText(path.join(codexDir(), 'config.toml')))) {
    const m = /^plugins\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/.exec(section.name)
    if (!m) continue
    const full = m[1] || m[2] || m[3]
    const { name, marketplace } = splitPluginName(full)
    let cachePath = null
    let version = null
    if (marketplace) {
      const candidate = path.join(codexCache, marketplace, name)
      if (exists(candidate)) {
        cachePath = candidate
        const versions = list(candidate).filter(v => isDir(path.join(candidate, v)))
        if (versions.length) version = versions[versions.length - 1]
      }
    }
    rows.push({
      agent: 'codex',
      name,
      marketplace,
      enabled: tomlBool(section.lines, 'enabled'), // null when the settings do not say
      scope: 'user',
      version,
      installedAt: null,
      path: cachePath ? tilde(cachePath) : null,
      size: cachePath ? sizeOf(cachePath) : 0,
      onDisk: !!cachePath,
    })
  }

  // pi: extension files and folders; opencode: plugin files and folders (global and project).
  const addOnDirs = [
    { agent: 'pi', dir: path.join(piDir(), 'extensions'), scope: 'user' },
    { agent: 'opencode', dir: home('.config/opencode/plugins'), scope: 'user' },
    ...projectPluginDirs(cwd).map(({ agent, path: at }) => ({ agent, dir: at, scope: 'project' })),
  ]
  const seenAddOns = new Set()
  for (const { agent, dir, scope } of addOnDirs) {
    for (const name of list(dir)) {
      const p = path.join(dir, name)
      if (!exists(p) || isBlockedCredentialFile(p)) continue
      const key = `${agent}\0${realOf(p)}`
      if (seenAddOns.has(key)) continue
      seenAddOns.add(key)
      rows.push({
        agent,
        name,
        marketplace: null,
        enabled: true,
        scope,
        version: null,
        installedAt: null,
        path: tilde(p),
        size: sizeOf(p),
        onDisk: true,
      })
    }
  }

  const claudeStore = path.join(claudeDir(), 'plugins')
  const totals = {
    total: rows.length,
    enabled: rows.filter(r => r.enabled).length,
    disabled: rows.filter(r => r.enabled === false).length,
    storeSize: exists(claudeStore) ? sizeOf(claudeStore) : rows.reduce((sum, r) => sum + (r.size || 0), 0),
  }
  return { rows, totals }
}

// ---- mcp ----
export function collectMcp({ cwd = process.cwd() } = {}) {
  const { abs, repoRoot } = projectRoot(cwd)
  const { rows: found, malformed } = readMcp({ home: HOME, root: repoRoot || abs, isHere: projectTest(abs, findProject(abs)) })
  const rows = found.map(({ agent, scope, name, transport, target, enabled, envKeys, file, differs, inheritedFrom }) => ({ agent, scope, name, transport, target, enabled, envKeys, file: tilde(file), differs, inheritedFrom: inheritedFrom && tilde(inheritedFrom) }))
  const byAgent = {}
  for (const row of rows) byAgent[row.agent] = (byAgent[row.agent] || 0) + 1
  return { rows, malformed: malformed.map(tilde), totals: { total: rows.length, byAgent } }
}

// ---- bloat ----
const globalInstructionLoads = () => [
  { agent: 'claude-code', scope: 'global', file: path.join(claudeDir(), 'CLAUDE.md') },
  { agent: 'codex', scope: 'global', file: path.join(codexDir(), 'AGENTS.md') },
  { agent: 'antigravity', scope: 'global', file: home('.gemini/GEMINI.md') },
  { agent: 'pi', scope: 'global', file: path.join(piDir(), 'AGENTS.md') },
  { agent: 'opencode', scope: 'global', file: home('.config/opencode/AGENTS.md') },
].map(item => ({ ...item, name: tilde(item.file) })).concat(extraGlobalInstructions())
// What opencode reads while the file above does not exist.
const opencodeFallback = () => {
  const file = path.join(claudeDir(), 'CLAUDE.md')
  return { agent: 'opencode', scope: 'global', name: tilde(file), file, shared: true }
}
const PROJECT_INSTRUCTION_LOADS = [
  { agent: 'claude-code', scope: 'project', name: 'CLAUDE.md' },
  ...['codex', 'pi', 'opencode'].map(agent => ({ agent, scope: 'project', name: 'AGENTS.md' })),
]

// With skills, mcp and root given it only reads files: no subprocess, no Codex.
export function collectBloat({ cwd = process.cwd(), skills: sharedSkills = null, mcp: sharedMcp = null, root: knownRoot = null } = {}) {
  const skills = sharedSkills || collectSkills({ cwd })
  const rows = []

  // Per-turn skill catalog entries for every agent with a loaded skill list.
  const catalogBytes = new Map()
  const entryBytesFor = skill => {
    if (!catalogBytes.has(skill.path)) {
      catalogBytes.set(skill.path, catalogEntryBytes(path.join(fromTilde(skill.path), 'SKILL.md')))
    }
    return catalogBytes.get(skill.path)
  }
  const agentOrder = AGENTS.map(a => a.id)
  const ensureAgent = id => { if (!agentOrder.includes(id)) agentOrder.push(id) }
  for (const agent of skills.agents) {
    if (!Array.isArray(agent.skills)) continue
    ensureAgent(agent.id)
    for (const skill of skills.rows) {
      if (skill.loaded[agent.id] !== true) continue
      const bytes = entryBytesFor(skill)
      rows.push({
        kind: 'skill',
        agent: agent.id,
        name: skill.name,
        bytes,
        tokens: Math.ceil(bytes / 4),
        status: skill.mode === 'user' ? 'leak' : 'expected',
        mode: skill.mode,
        path: skill.path,
      })
    }
  }

  // Exact instruction file bytes (global and current-project).
  let root = knownRoot
  if (!root) { const { abs, repoRoot } = projectRoot(cwd); root = repoRoot || projectRootOf(abs) }
  const instructionFiles = [
    ...[...globalInstructionLoads(), ...(isFile(home('.config/opencode/AGENTS.md')) ? [] : [opencodeFallback()])].map(item => ({ ...item, path: item.file })),
    ...PROJECT_INSTRUCTION_LOADS.map(item => ({ ...item, path: path.join(root, item.name) })),
    ...extraProjectInstructions(root).map(item => ({ ...item, path: item.file })),
  ]
  const seenInstructionLoads = new Set()
  for (const item of instructionFiles) {
    const st = statSafe(item.path)
    if (!st || !st.isFile()) continue
    if (isBlockedCredentialFile(item.path)) continue
    const realPath = realOf(item.path)
    if (isBlockedCredentialFile(realPath)) continue
    const key = `${item.agent}\0${realPath}`
    if (seenInstructionLoads.has(key)) continue
    seenInstructionLoads.add(key)
    ensureAgent(item.agent)
    const bytes = st.size
    rows.push({
      kind: 'instruction',
      agent: item.agent,
      scope: item.scope,
      name: item.name,
      path: tilde(item.path),
      bytes,
      tokens: Math.ceil(bytes / 4),
      ...(item.shared ? { shared: true } : {}),
    })
  }

  // MCP server counts are unmeasured: bytes and tokens stay null and estimated is true.
  const mcp = sharedMcp || collectMcp({ cwd })
  for (const [agent, count] of Object.entries(mcp.totals.byAgent)) {
    ensureAgent(agent)
    rows.push({
      kind: 'mcp',
      agent,
      name: 'MCP servers',
      count,
      bytes: null,
      tokens: null,
      estimated: true,
    })
  }

  const agents = agentOrder.map(id => {
    const mine = rows.filter(r => r.agent === id)
    const skillRows = mine.filter(r => r.kind === 'skill')
    const leaked = skillRows.filter(r => r.status === 'leak')
    const expected = skillRows.filter(r => r.status === 'expected')
    const measured = mine.filter(r => typeof r.bytes === 'number')
    return {
      agent: id,
      totalBytes: measured.reduce((sum, r) => sum + r.bytes, 0),
      totalTokens: measured.reduce((sum, r) => sum + r.tokens, 0),
      leakedBytes: leaked.reduce((sum, r) => sum + r.bytes, 0),
      leakedTokens: leaked.reduce((sum, r) => sum + r.tokens, 0),
      leakedSkills: leaked.length,
      expectedSkills: expected.length,
      instructionBytes: mine.filter(r => r.kind === 'instruction').reduce((sum, r) => sum + r.bytes, 0),
      mcpCount: mcp.totals.byAgent[id] || 0,
    }
  })

  const measured = rows.filter(r => typeof r.bytes === 'number')
  const leakedRows = rows.filter(r => r.status === 'leak')
  const totals = {
    totalBytes: measured.reduce((sum, r) => sum + r.bytes, 0),
    totalTokens: measured.reduce((sum, r) => sum + r.tokens, 0),
    leakedBytes: leakedRows.reduce((sum, r) => sum + r.bytes, 0),
    leakedTokens: leakedRows.reduce((sum, r) => sum + r.tokens, 0),
    leakedSkills: leakedRows.length,
  }
  return { rows, agents, totals }
}

// ---- audit ----
const jsonConfigFiles = (cwd = process.cwd()) => [
  path.join(claudeDir(), 'settings.json'),
  path.join(claudeDir(), 'settings.local.json'),
  path.join(codexDir(), 'hooks.json'),
  ...projectCodexDirs(cwd).map(dir => path.join(dir.path, 'hooks.json')),
  ...antigravityHookFiles({ home: HOME, root: projectRootOf(cwd) }).map(({ file }) => file),
  home('.agents/.skill-lock.json'),
  path.join(claudeDir(), 'plugins/installed_plugins.json'),
]
const RISK_PATTERNS = [
  { label: 'curl piped to sh/bash', re: /\bcurl\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i },
  { label: 'wget piped to sh/bash', re: /\bwget\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/i },
  { label: 'rm -rf on home', re: /\brm\s+-(?=[a-z]*r)(?=[a-z]*f)[a-z]+\s+(?:~|\$HOME|\$\{HOME\})(?:\/|\s|$)/i },
]

/**
 * Every plaintext key that `audit`, `status` and the TUI report: [{ key, file, agent, scope: 'global'|'repo', server, location, inherited }].
 * Names only, never a value. server and location say which MCP server of the file holds the key; null outside of MCP settings.
 * inherited: the file is in a folder above the project.
 */
export function plaintextKeys(root) {
  const found = []
  const textOf = file => isFile(file) ? readText(file) : ''
  const jsonOf = file => { try { return JSON.parse(textOf(file)) } catch { return null } }
  const add = (names, file, agent, scope, server = null, location = null, inherited = false) => {
    for (const key of names) if (SECRET_KEY.test(key)) found.push({ key, file, agent, scope, server, location, inherited })
  }
  const namesIn = table => isObject(table) ? Object.keys(table).sort() : []

  const claudeFiles = ['settings.json', 'settings.local.json'].map(name => path.join(claudeDir(), name))
  for (const file of claudeFiles) add(namesIn(jsonOf(file)?.env), file, 'claude-code', 'global')
  const codexFile = path.join(codexDir(), 'config.toml')
  for (const section of parseTomlSections(textOf(codexFile))) {
    const parsed = mcpSection(section.name)
    if (parsed?.sub === 'env') add(tomlKeyNames(section.lines), codexFile, 'codex', 'global', parsed.name, `mcp_servers.${parsed.name}.env`)
  }
  const mcpFile = path.join(root, '.mcp.json'), above = parentMcpFiles({ home: HOME, root }).map(({ file, doc }) => ({ file, doc, inherited: true }))
  for (const { file, doc, inherited } of [{ file: mcpFile, doc: jsonOf(mcpFile) }, ...above]) {
    for (const [server, def] of Object.entries((isObject(doc?.mcpServers) ? doc.mcpServers : doc) || {})) {
      for (const field of ['env', 'environment']) add(namesIn(def?.[field]), file, 'claude-code', 'repo', server, `${server}.${field}`, inherited)
    }
  }
  // Started in the home folder, a project file can be the same file as a global one: then it is global.
  const globalReal = new Set(claudeFiles.map(realOf))
  for (const name of ['settings.json', 'settings.local.json']) {
    const file = path.join(root, '.claude', name)
    if (!globalReal.has(realOf(file))) add(namesIn(jsonOf(file)?.env), file, 'claude-code', 'repo')
  }
  return found
}

function auditSecrets(root, rows) {
  for (const { key, file, location } of plaintextKeys(root)) {
    const where = tilde(file)
    rows.push({
      severity: 'bad',
      category: 'secret',
      target: where,
      summary: `plaintext env key ${key} in ${where}${location ? ` (${location})` : ''}`,
      hint: `remove the value from ${where} and export ${key} in your shell`,
    })
  }
}

function auditSymlinks(rows, cwd = process.cwd()) {
  for (const { path: base } of skillDirs(cwd)) {
    for (const name of list(base)) {
      const p = path.join(base, name)
      const linkStat = lstatSafe(p)
      if (!linkStat || !linkStat.isSymbolicLink() || exists(p)) continue
      let target = ''
      try { target = fs.readlinkSync(p) } catch {}
      rows.push({
        severity: 'warn',
        category: 'symlink',
        target: tilde(p),
        summary: `broken symlink ${name} in ${tilde(base)} -> ${tilde(target)}`,
        hint: `relink or remove ${tilde(base)}/${name}`,
      })
    }
  }
}

function auditDuplicates(rows, cwd = process.cwd()) {
  const byName = new Map()
  for (const { path: base } of skillDirs(cwd)) {
    for (const name of list(base)) {
      const p = path.join(base, name)
      if (!exists(path.join(p, 'SKILL.md'))) continue
      let real
      try { real = fs.realpathSync(p) } catch { continue }
      if (!byName.has(name)) byName.set(name, new Map())
      if (!byName.get(name).has(real)) byName.get(name).set(real, tilde(p))
    }
  }
  for (const [name, copies] of byName) {
    if (copies.size <= 1) continue
    rows.push({
      severity: 'warn',
      category: 'duplicate',
      target: name,
      summary: `skill ${name} has ${copies.size} distinct copies: ${[...copies.values()].join(', ')}`,
      hint: 'keep one copy and remove or link the others',
    })
  }
}

function auditConfigs(root, rows, cwd = process.cwd()) {
  const broken = unique(jsonConfigFiles(cwd)).filter(file => {
    if (!isFile(file) || isBlockedCredentialFile(file)) return false
    const real = realOf(file)
    if (isBlockedCredentialFile(real)) return false
    try { JSON.parse(fs.readFileSync(real, 'utf8')); return false } catch { return true }
  })
  for (const file of unique([...broken, ...readMcp({ home: HOME, root }).malformed])) {
    const spec = tilde(file)
    rows.push({
      severity: 'bad',
      category: 'config',
      target: spec,
      summary: `malformed JSON in ${spec}`,
      hint: 'fix the JSON syntax or restore the file from a backup',
    })
  }
}

function auditLeaks(skills, rows) {
  for (const agent of skills.agents) {
    if (!Array.isArray(agent.skills)) continue
    const leaked = skills.rows.filter(s => s.mode === 'user' && s.loaded[agent.id] === true).map(s => s.name)
    if (!leaked.length) continue
    rows.push({
      severity: 'bad',
      category: 'leak',
      target: agent.id,
      summary: `${agent.id} loads ${leaked.length} user-only skill${leaked.length === 1 ? '' : 's'}: ${preview(leaked)}`,
      hint: 'mamemop skills --leak',
    })
  }
}

function auditOrphans(hooks, rows) {
  const stateOf = Object.fromEntries(hooks.apps.map(a => [a.app, a.state]))
  const groups = new Map()
  for (const hook of hooks.rows) {
    if (!hook.by) continue
    const state = stateOf[hook.by] || 'missing'
    if (state === 'installed') continue
    const key = `${hook.by}|${hook.agent}|${state}`
    if (!groups.has(key)) groups.set(key, { by: hook.by, agent: hook.agent, state, count: 0, files: [] })
    const group = groups.get(key)
    group.count++
    if (!group.files.includes(hook.file)) group.files.push(hook.file)
  }
  for (const group of groups.values()) {
    rows.push({
      severity: 'warn',
      category: 'orphan',
      target: `${group.by} -> ${group.agent}`,
      summary: `${group.by} left ${group.count} hook${group.count === 1 ? '' : 's'} in ${group.agent} but the app is ${group.state === 'running-no-app' ? 'running without an app' : 'not installed'} (${group.files.join(', ')})`,
      hint: `mamemop hooks --by ${group.by.toLowerCase()}`,
    })
  }
}

function auditSkillRisks(skills, rows) {
  const seen = new Set()
  for (const skill of skills.rows) {
    if (seen.has(skill.path)) continue
    seen.add(skill.path)
    const file = path.join(fromTilde(skill.path), 'SKILL.md')
    if (!isFile(file)) continue
    let text = ''
    try { text = fs.readFileSync(file, 'utf8') } catch { continue }
    const hits = RISK_PATTERNS.filter(pattern => pattern.re.test(text)).map(pattern => pattern.label)
    if (!hits.length) continue
    rows.push({
      severity: 'warn',
      category: 'skill-risk',
      target: skill.name,
      summary: `SKILL.md contains high-risk shell pattern (${hits.join('; ')})`,
      hint: `review ${tilde(file)} before invoking this skill`,
      heuristic: true,
    })
  }
}

export function collectAudit({ cwd = process.cwd(), skills: sharedSkills = null, hooks: sharedHooks = null } = {}) {
  const rows = []
  const { abs, repoRoot } = projectRoot(cwd)
  const root = repoRoot || projectRootOf(abs)
  auditSecrets(root, rows)
  const skills = sharedSkills || collectSkills({ cwd })
  auditLeaks(skills, rows)
  auditConfigs(root, rows, cwd)
  auditSymlinks(rows, cwd)
  auditDuplicates(rows, cwd)
  auditOrphans(sharedHooks || collectHooks({ cwd }), rows)
  auditSkillRisks(skills, rows)
  const totals = {
    bad: rows.filter(r => r.severity === 'bad').length,
    warn: rows.filter(r => r.severity === 'warn').length,
    info: rows.filter(r => r.severity === 'info').length,
    total: rows.length,
  }
  return { rows, totals }
}

// ---- diff ----
function snapshotState() {
  const skills = collectSkills()
  const skillMap = {}
  for (const skill of [...skills.rows].sort((a, b) => a.name.localeCompare(b.name))) {
    skillMap[skill.name] = {
      mode: skill.mode,
      sourceKind: skill.source.kind,
      sourceRef: skill.source.ref,
      links: [...skill.links].sort(),
    }
  }

  const hooks = collectHooks()
  const hookKeys = unique(hooks.rows.map(h => `${h.agent}|${h.by || ''}|${h.file}|${h.what}`)).sort()

  // collectHooks exposes the same app rows without the slow `du` size scan.
  const apps = {}
  for (const app of [...hooks.apps].sort((a, b) => a.app.localeCompare(b.app))) {
    apps[app.app] = { state: app.state, hooks: app.hooks, dirs: [...app.dirs].sort() }
  }

  const plugins = {}
  for (const plugin of collectPlugins().rows) plugins[`${plugin.agent}|${plugin.name}`] = plugin.enabled

  const mcp = {}
  for (const server of collectMcp().rows) mcp[`${server.agent}|${server.scope}|${server.name}`] = server.target

  const projectPaths = codexProjectPaths()
  const codexProjectsCount = {
    total: projectPaths.length,
    missing: projectPaths.filter(p => !exists(p)).length,
  }

  return { skills: skillMap, hooks: hookKeys, apps, plugins, mcp, codexProjectsCount }
}

function diffMap(kind, beforeMap, afterMap, rows) {
  const before = beforeMap && typeof beforeMap === 'object' ? beforeMap : {}
  const after = afterMap && typeof afterMap === 'object' ? afterMap : {}
  const keys = unique([...Object.keys(before), ...Object.keys(after)]).sort()
  for (const name of keys) {
    const inBefore = Object.prototype.hasOwnProperty.call(before, name)
    const inAfter = Object.prototype.hasOwnProperty.call(after, name)
    if (!inBefore && inAfter) rows.push({ kind, change: 'added', name, before: null, after: after[name] })
    else if (inBefore && !inAfter) rows.push({ kind, change: 'removed', name, before: before[name], after: null })
    else if (JSON.stringify(before[name]) !== JSON.stringify(after[name])) rows.push({ kind, change: 'changed', name, before: before[name], after: after[name] })
  }
}

function diffSet(kind, beforeList, afterList, rows) {
  const before = new Set(Array.isArray(beforeList) ? beforeList : [])
  const after = new Set(Array.isArray(afterList) ? afterList : [])
  for (const name of unique([...before, ...after]).sort()) {
    if (!before.has(name) && after.has(name)) rows.push({ kind, change: 'added', name, before: null, after: name })
    else if (before.has(name) && !after.has(name)) rows.push({ kind, change: 'removed', name, before: name, after: null })
  }
}

function diffProjects(beforeCount, afterCount, rows) {
  const before = beforeCount && typeof beforeCount === 'object' ? beforeCount : { total: 0, missing: 0 }
  const after = afterCount && typeof afterCount === 'object' ? afterCount : { total: 0, missing: 0 }
  if (before.total === after.total && before.missing === after.missing) return
  rows.push({
    kind: 'project',
    change: 'changed',
    name: 'codexProjectsCount',
    before: { total: before.total, missing: before.missing },
    after: { total: after.total, missing: after.missing },
  })
}

export class InvalidSnapshotDirectoryError extends Error {}

export function collectDiff({ save = false } = {}) {
  const dir = path.join(os.tmpdir(), 'mamemop-cache')
  const file = path.join(dir, 'snapshot.json')
  const currentAt = new Date().toISOString()
  // snapshotState can write other cache files, so validate the directory first.
  const invalid = () => new InvalidSnapshotDirectoryError('Invalid snapshot directory')
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch { throw invalid() }
  if (!lstatSafe(dir)?.isDirectory()) throw invalid()
  try { fs.chmodSync(dir, 0o700) } catch { throw invalid() }
  const state = snapshotState()
  const stat = lstatSafe(file)
  const raw = stat?.isFile() ? readJson(file) : null
  const previous = raw?.state && typeof raw.state === 'object' ? raw : null
  const migrate = previous && !previous.redactedHooks
  if (migrate) {
    // Old hook keys may end mid-credential. Keep directory baselines even if a hook now names the same app.
    previous.state.hooks = state.hooks
    previous.state.apps = Object.fromEntries([
      ...Object.entries(state.apps).filter(([, app]) => !app.dirs.length),
      ...Object.entries(previous.state.apps || {}).filter(([, app]) => app?.dirs?.length),
    ])
  }

  const rows = []
  let initialized = false
  if (!previous) {
    initialized = true
  } else {
    diffMap('skill', previous.state.skills, state.skills, rows)
    diffSet('hook', previous.state.hooks, state.hooks, rows)
    diffMap('app', previous.state.apps, state.apps, rows)
    diffMap('plugin', previous.state.plugins, state.plugins, rows)
    diffMap('mcp', previous.state.mcp, state.mcp, rows)
    diffProjects(previous.state.codexProjectsCount, state.codexProjectsCount, rows)
  }

  let saved = false
  if (initialized || save || migrate || (stat.mode & 0o777) !== 0o600) {
    const baseline = initialized || save ? { at: currentAt, state } : previous
    const temp = file + '.' + crypto.randomUUID()
    try {
      fs.writeFileSync(temp, JSON.stringify({ ...baseline, redactedHooks: true }, null, 1), { flag: 'wx', mode: 0o600 })
      fs.renameSync(temp, file)
      saved = initialized || save
    } catch {
      fs.rmSync(temp, { force: true })
    }
  }

  const totals = {
    added: rows.filter(r => r.change === 'added').length,
    removed: rows.filter(r => r.change === 'removed').length,
    changed: rows.filter(r => r.change === 'changed').length,
    total: rows.length,
  }
  return {
    baselineAt: previous ? (previous.at || null) : null,
    currentAt,
    initialized,
    saved,
    rows,
    totals,
  }
}

// ---- status ----
export function collectStatus({ cwd = process.cwd() } = {}) {
  const skills = collectSkills({ cwd })
  const hooks = collectHooks({ cwd })
  const appRows = hooks.apps
  const worktrees = collectWorktrees({ cwd })
  const plugins = collectPlugins({ cwd })
  const mcp = collectMcp({ cwd })
  const bloat = collectBloat({ cwd, skills, mcp })
  const audit = collectAudit({ cwd, skills, hooks })
  const here = collectHere({ cwd })

  const userOnlySkills = skills.rows.filter(r => r.mode === 'user').length
  const unusedSkills = skills.rows.filter(r => r.uses === 0).length
  const leakedNames = new Set()
  for (const agent of skills.agents) {
    if (!Array.isArray(agent.skills)) continue
    for (const row of skills.rows) if (row.mode === 'user' && row.loaded[agent.id] === true) leakedNames.add(row.name)
  }
  const leakedSkills = leakedNames.size

  const deadProjects = codexProjectPaths().filter(p => !exists(p)).length
  const claudeSettings = readJson(path.join(claudeDir(), 'settings.json')) || {}
  const claudeDisabledPlugins = Object.values(claudeSettings.enabledPlugins || {}).filter(v => !v).length
  const claudeSecrets = Object.keys(claudeSettings.env || {}).filter(k => SECRET_KEY.test(k)).length
  const secretDetail = claudeSecrets ? `, ${claudeSecrets} plaintext secret${claudeSecrets === 1 ? '' : 's'}` : ''
  const secrets = audit.rows.filter(r => r.category === 'secret').length
  const installedApps = appRows.filter(a => a.state === 'installed').length
  const appsNonInstalled = appRows.length - installedApps
  const unusedCount = unusedSkills + appsNonInstalled + claudeDisabledPlugins + deadProjects + claudeSecrets
  const enabledPlugins = plugins.rows.filter(p => p.enabled).length
  const disabledPlugins = plugins.totals.disabled
  const disabledOnDisk = plugins.rows.filter(p => p.enabled === false && p.onDisk).length
  const dirtyWorktrees = worktrees.rows.filter(r => typeof r.dirtyCount === 'number' && r.dirtyCount > 0).length
  const appState = Object.fromEntries(appRows.map(a => [a.app, a.state]))
  const orphanHooks = hooks.rows.filter(h => h.by && (appState[h.by] || 'missing') !== 'installed').length
  const mcpDisabled = mcp.rows.filter(r => !r.enabled).length

  const summary = {
    skills: skills.rows.length,
    userOnlySkills,
    unusedSkills,
    leakedSkills,
    hooks: hooks.rows.length,
    apps: appRows.length,
    appsNonInstalled,
    plugins: plugins.rows.length,
    disabledPlugins,
    mcp: mcp.rows.length,
    worktrees: worktrees.rows.length,
    dirtyWorktrees,
    deadProjects,
    secrets,
    auditBad: audit.totals.bad,
    auditWarn: audit.totals.warn,
    cwd: here.cwd,
    repoRoot: here.repoRoot,
  }

  const rows = [
    { area: 'skills', count: skills.rows.length, issues: leakedSkills, detail: `${userOnlySkills} user-only, ${skills.usageKnown ? `${unusedSkills} unused` : 'usage unknown'}, ${leakedSkills} leaked` },
    { area: 'hooks', count: hooks.rows.length, issues: orphanHooks, detail: `${appRows.length} apps, ${orphanHooks} orphan hooks` },
    { area: 'apps', count: appRows.length, issues: appsNonInstalled, detail: `${installedApps} installed, ${appsNonInstalled} without app` },
    { area: 'unused', count: unusedCount, issues: deadProjects + claudeDisabledPlugins, detail: `${skills.usageKnown ? `${unusedSkills} unused skills` : 'usage unknown'}, ${deadProjects} dead projects, ${claudeDisabledPlugins} disabled Claude plugins${secretDetail}` },
    { area: 'here', count: here.rows.length, issues: 0, detail: `${here.instructions.length} instructions, ${here.configs.length} configs, ${here.localSkills.length} local skills` },
    { area: 'worktrees', count: worktrees.rows.length, issues: dirtyWorktrees + worktrees.totals.prunable + worktrees.totals.missing, detail: `${worktrees.totals.repos} repos, ${worktrees.totals.linked} linked, ${dirtyWorktrees} dirty, ${worktrees.totals.missing} missing` },
    { area: 'plugins', count: plugins.rows.length, issues: disabledPlugins, detail: `${enabledPlugins} enabled, ${disabledPlugins} disabled` },
    { area: 'mcp', count: mcp.rows.length, issues: mcpDisabled + mcp.malformed.length, detail: Object.entries(mcp.totals.byAgent).map(([agent, count]) => `${agent}: ${count}`).join(', ') || 'none' },
    { area: 'bloat', count: bloat.rows.length, issues: bloat.totals.leakedSkills, detail: `${bloat.totals.totalBytes} bytes, ${bloat.totals.totalTokens} tokens, ${bloat.totals.leakedBytes} leaked bytes` },
    { area: 'audit', count: audit.totals.total, issues: audit.totals.bad + audit.totals.warn, detail: `${audit.totals.bad} bad, ${audit.totals.warn} warn, ${audit.totals.info} info` },
  ]

  const findings = []
  const push = (level, area, text, hint) => findings.push({ level, area, text, hint })
  for (const row of audit.rows) {
    if (row.severity === 'bad') push('bad', row.category, row.summary, row.hint)
    else if (row.severity === 'warn') push('warn', row.category, row.summary, row.hint)
  }
  if (dirtyWorktrees) push('warn', 'worktrees', `${dirtyWorktrees} worktree${dirtyWorktrees === 1 ? '' : 's'} with uncommitted changes`, 'mamemop worktrees --dirty')
  if (worktrees.totals.prunable) push('warn', 'worktrees', `${worktrees.totals.prunable} worktree${worktrees.totals.prunable === 1 ? '' : 's'} can be pruned`, 'git worktree prune')
  if (worktrees.totals.missing) push('warn', 'worktrees', `${worktrees.totals.missing} worktree path${worktrees.totals.missing === 1 ? '' : 's'} missing`, 'mamemop worktrees --missing')
  if (deadProjects) push('warn', 'projects', `codex remembers ${deadProjects} project${deadProjects === 1 ? '' : 's'} that no longer exist`, 'mamemop unused --kind project')
  if (disabledOnDisk) push('warn', 'plugins', `${disabledOnDisk} disabled plugin${disabledOnDisk === 1 ? '' : 's'} still on disk`, 'mamemop plugins --disabled')
  for (const { n, hint } of settingsOnlyPlugins(plugins.rows.filter(p => p.enabled === false))) push('info', 'plugins', `${n} disabled plugin${n === 1 ? '' : 's'} only listed in settings, no files on disk`, hint)
  if (appsNonInstalled) push('warn', 'apps', `${appsNonInstalled} app${appsNonInstalled === 1 ? '' : 's'} have folders or hooks but no app`, 'mamemop apps --state missing')
  if (unusedSkills) push('warn', 'skills', `${unusedSkills} of ${skills.rows.length} skills not used in Claude Code`, 'mamemop skills --unused')

  if (!findings.length) {
    push('ok', 'all', 'nothing to flag', '')
  } else {
    const rank = { bad: 0, warn: 1, info: 2, ok: 3 }
    findings.sort((a, b) => rank[a.level] - rank[b.level])
    findings.splice(12)
  }

  return { summary, rows, findings }
}
