// What clean and fix would do, and the redacted export. How files are written and how a change is undone is in changes.mjs.
// Every function defaults to dry-run: zero writes happen unless `apply: true` is passed.
// Secret values are never logged, returned, or included in export backups.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { codexProjects, fileReader, jsonReader } from './mcp.mjs'
import { isBlockedCredentialFile, redactInline, safeReadPreview } from './redact.mjs'
import { applyChanges, inspectUndo, readRecords, refusalOf, isToml, stateOf, tomlSections, undoRecord, UNREADABLE_TOML } from './changes.mjs'

export const CLEAN_KINDS = ['dead-project', 'broken-symlink', 'orphan-hook', 'disabled-plugin']
export const FIX_KINDS = ['missing-link', 'duplicate-skill', 'sync-instructions']
export const SKILL_DIRS = [
  '.agents/skills',
  '.claude/skills',
  '.codex/skills',
  '.pi/agent/skills',
  '.config/opencode/skills',
  '.gemini/skills',
  '.gemini/config/skills',
]
const LINK_TARGET_DIRS = ['.claude/skills', '.gemini/config/skills']
const HOOK_APPS = { orca: 'Orca', herdr: 'herdr', t3: 'T3 Code', bb: 'bb', paseo: 'paseo', takt: 'takt' }
function hookAppOf(name) {
  const low = String(name || '').toLowerCase()
  for (const key in HOOK_APPS) if (new RegExp(`(^|[^a-z])${key}([^a-z]|$)`).test(low)) return HOOK_APPS[key]
  return null
}

const lstatOrNull = p => { try { return fs.lstatSync(p) } catch { return null } }
const existsLstat = p => lstatOrNull(p) !== null
const realOf = p => { try { return fs.realpathSync(p) } catch { return p } }
// A settings file can be a link into a dotfiles folder. What is edited is the file behind it.
const editTarget = file => lstatOrNull(file)?.isSymbolicLink() ? realOf(file) : file
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
const git = (dir, ...args) => execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500, maxBuffer: 1 << 24, env: GIT_ENV }).trim()
const readJsonOrNull = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }

// A 1-line `@<relative-file>` include (as Claude Code reads from CLAUDE.md) is an
// intentional reference to another instruction file, not a diverged duplicate.
// The reference is kept unnormalized so the OS resolves it exactly as Claude Code would.
function includeRefOf(filePath) {
  let text = ''
  try { text = fs.readFileSync(filePath, 'utf8') } catch { return null }
  const trimmed = text.trim()
  if (!trimmed || /[\r\n]/.test(trimmed)) return null
  const match = /^@(\S+)$/.exec(trimmed)
  if (!match) return null
  const ref = match[1]
  return path.isAbsolute(ref) ? ref : path.dirname(filePath) + path.sep + ref
}

function isIncludeOf(fromPath, toPath) {
  const refPath = includeRefOf(fromPath)
  if (!refPath) return false
  let refStat, toStat
  try {
    refStat = fs.statSync(refPath)
    toStat = fs.statSync(toPath)
  } catch { return false }
  return refStat.isFile() && toStat.isFile() && refStat.dev === toStat.dev && refStat.ino === toStat.ino
}

function tilde(p, homeDir) {
  const home = String(homeDir || os.homedir()).replace(/[\\/]+$/, '')
  if (p === home) return '~'
  if (p.startsWith(home + path.sep)) return '~' + p.slice(home.length)
  return p
}

function normalizeKinds(kinds, allowed, label) {
  if (kinds == null) return [...allowed]
  const list = Array.isArray(kinds) ? kinds : [kinds]
  const wanted = new Set()
  for (const kind of list) {
    if (!allowed.includes(kind)) throw new Error(`unknown ${label} kind "${kind}" (use ${allowed.join(', ')})`)
    wanted.add(kind)
  }
  return allowed.filter(k => wanted.has(k))
}

function bytesOfTree(p) {
  const st = lstatOrNull(p)
  if (!st) return 0
  if (st.isSymbolicLink()) return 0
  if (st.isFile()) return st.size
  if (!st.isDirectory()) return 0
  let total = 0
  let names = []
  try { names = fs.readdirSync(p) } catch { return 0 }
  for (const name of names) total += bytesOfTree(path.join(p, name))
  return total
}

// ---- Action shape ----

export function publicAction(action) {
  const out = {}
  for (const [key, value] of Object.entries(action)) {
    if (key.startsWith('_')) continue
    out[key] = value
  }
  return out
}

function makeActionFactory(command, rows) {
  const counts = new Map()
  return (kind, fields) => {
    const n = (counts.get(kind) || 0) + 1
    counts.set(kind, n)
    const action = {
      id: `${kind}:${n}`,
      command,
      kind,
      target: fields.target,
      summary: fields.summary,
      detail: fields.detail ?? '',
      sizeBytes: fields.sizeBytes ?? null,
      reversible: fields.reversible !== false,
      blocked: fields.blocked ?? null,
      _op: fields._op ?? null,
    }
    rows.push(action)
    return action
  }
}

function totalsOf(rows, kinds) {
  const byKind = {}
  for (const kind of kinds) byKind[kind] = 0
  for (const row of rows) byKind[row.kind] = (byKind[row.kind] || 0) + 1
  const blocked = rows.filter(r => r.blocked).length
  return { total: rows.length, applicable: rows.length - blocked, blocked, byKind }
}

// The strings in a TOML text, with basic-string escapes decoded, so a hook named
// "notif\u0079.sh" or split by a line-ending backslash still counts as a reference
// to notify.sh. Only called on text isToml() accepted, so every string is closed
// and every escape is a real one. (The raw text is checked too, so a name in a
// comment or a bare key still keeps its script, as before.)
function tomlStrings(text) {
  const values = []
  const decode = (body, multiline) => {
    const out = multiline ? body.replace(/^\r?\n/, '') : body
    let result = ''
    for (let i = 0; i < out.length; i++) {
      if (out[i] !== '\\') { result += out[i]; continue }
      if (multiline) { // a line-ending backslash joins the next line, whitespace and all
        let j = i + 1
        while (out[j] === ' ' || out[j] === '\t') j++
        if (out[j] === '\r') j++
        if (out[j] === '\n') { i = j; while (i + 1 < out.length && /[ \t\r\n]/.test(out[i + 1])) i++; continue }
      }
      const esc = out[i + 1], hex = { x: 2, u: 4, U: 8 }[esc]
      if (hex) { result += String.fromCodePoint(parseInt(out.slice(i + 2, i + 2 + hex), 16)); i += hex + 1; continue }
      result += { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b' }[esc] ?? esc
      i++
    }
    return result
  }
  for (let i = 0; i < text.length;) {
    const ch = text[i]
    if (ch === '#') { const end = text.indexOf('\n', i); i = end < 0 ? text.length : end + 1; continue }
    const quote = text.startsWith('"""', i) ? '"""' : text.startsWith("'''", i) ? "'''" : ch === '"' || ch === "'" ? ch : null
    if (!quote) { i++; continue }
    const basic = quote[0] === '"', multiline = quote.length === 3
    let j = i + quote.length, body = null
    while (j < text.length) {
      if (basic && text[j] === '\\') { j += 2; continue }
      if (text.startsWith(quote, j)) {
        // A multiline string may end with one or two quotes of its own before the closing three.
        let run = quote.length
        if (multiline) while (text[j + run] === quote[0]) run++
        body = text.slice(i + quote.length, j + run - quote.length)
        j += run
        break
      }
      j++
    }
    if (body === null) break // unreachable on valid TOML; never guess past an unclosed string
    values.push(basic ? decode(body, multiline) : multiline ? body.replace(/^\r?\n/, '') : body)
    i = j
  }
  return values
}

// ---- clean planning ----

export function planClean({ homeDir = os.homedir(), kinds = null, appsDir = '/Applications', backupRoot = path.join(homeDir, '.mamemop-backups'), cwd = process.cwd() } = {}) {
  void backupRoot
  void cwd
  const wanted = normalizeKinds(kinds, CLEAN_KINDS, 'clean')
  const rows = []
  const add = makeActionFactory('clean', rows)

  const read = fileReader()
  const codexDir = path.join(homeDir, '.codex')
  const configFile = path.join(codexDir, 'config.toml')
  const settingsFile = path.join(homeDir, '.claude', 'settings.json')
  const readJson = jsonReader(read)
  if (wanted.includes('dead-project')) {
    const config = read(configFile)
    if (config) {
      const { text } = config
      const readable = isToml(text), toml = readable ? tomlSections(text) : { sections: [] }
      // Without knowing for sure what is a table, nothing is taken out. It only says that there may be something.
      if (!readable && codexProjects(text).some(p => !fs.existsSync(p))) add('dead-project', { target: '~/.codex/config.toml', summary: 'dead Codex project entries cannot be removed', detail: `~/.codex/config.toml ${UNREADABLE_TOML}`, sizeBytes: null, reversible: false, blocked: UNREADABLE_TOML, _op: null })
      for (const sec of toml.sections) {
        if (sec.projectPath == null) continue
        if (fs.existsSync(sec.projectPath)) continue
        const block = toml.lines.slice(sec.start, sec.end).join('').replace(/\r?\n$/, '')
        const shown = tilde(sec.projectPath, homeDir)
        add('dead-project', {
          target: shown,
          summary: 'remove dead Codex project entry',
          detail: `[projects."${shown}"] in ~/.codex/config.toml`,
          sizeBytes: Buffer.byteLength(block),
          reversible: true,
          blocked: null,
          _op: { type: 'remove-config-sections', file: configFile, projects: [sec.projectPath], header: sec.header, block: toml.block(sec) },
        })
      }
    }
  }

  if (wanted.includes('broken-symlink')) {
    for (const dirRel of SKILL_DIRS) {
      const dir = path.join(homeDir, dirRel)
      let names = []
      try { names = fs.readdirSync(dir).sort() } catch { continue }
      for (const name of names) {
        if (name === '.DS_Store') continue
        const p = path.join(dir, name)
        const st = lstatOrNull(p)
        if (!st || !st.isSymbolicLink()) continue
        if (fs.existsSync(p)) continue
        let linkTarget = ''
        try { linkTarget = fs.readlinkSync(p) } catch {}
        add('broken-symlink', {
          target: tilde(p, homeDir),
          summary: 'remove dangling skill symlink',
          detail: `points to missing path ${linkTarget}`,
          sizeBytes: linkTarget ? Buffer.byteLength(linkTarget) : null,
          reversible: true,
          blocked: null,
          _op: { type: 'remove-symlink', path: p, before: stateOf(p) },
        })
      }
    }
  }

  if (wanted.includes('orphan-hook')) {
    // Only classify scripts when every existing reference source is readable.
    const config = existsLstat(configFile) ? read(configFile)?.text : ''
    const sources = [
      path.join(codexDir, 'hooks.json'),
      settingsFile,
      path.join(homeDir, '.claude', 'settings.local.json'),
    ].filter(existsLstat).map(file => readJson(file))
    // A config.toml that cannot be read as TOML may still name a hook in a way
    // the raw text does not show, so it keeps every candidate, like malformed JSON.
    const configReadable = config != null && isToml(config)
    const references = [config, ...(configReadable ? tomlStrings(config) : []), ...sources.map(source => source?.text)]
    const pending = sources.map(source => source?.doc)
    while (pending.length) {
      const value = pending.pop()
      if (typeof value === 'string') references.push(value)
      else if (value && typeof value === 'object') {
        for (const child of Object.values(value)) pending.push(child)
      }
    }
    let installedApps = []
    try { installedApps = fs.readdirSync(appsDir) } catch {}
    const appInstalled = app => {
      const norm = String(app).toLowerCase().replace(/\s+/g, '')
      return installedApps.some(entry => entry.toLowerCase().replace(/\s+/g, '').includes(norm))
    }
    let names = []
    if (configReadable && sources.every(source => source?.plain)) try { names = fs.readdirSync(codexDir).sort() } catch {}
    for (const name of names) {
      if (!name.endsWith('.sh')) continue
      const p = path.join(codexDir, name)
      const st = lstatOrNull(p)
      if (!st || st.isDirectory()) continue
      if (references.some(text => text.includes(name))) continue
      const app = hookAppOf(name)
      if (app && appInstalled(app)) continue
      add('orphan-hook', {
        target: tilde(p, homeDir),
        summary: app ? `remove orphan ${app} hook` : 'remove unreferenced codex hook script',
        detail: app ? `${app} is not installed in ${tilde(appsDir, homeDir)}` : 'not referenced in ~/.codex/hooks.json, ~/.codex/config.toml or ~/.claude/settings.json',
        sizeBytes: st.isFile() ? st.size : null,
        reversible: true,
        blocked: null,
        _op: { type: 'remove-file', path: p, before: stateOf(p) },
      })
    }
  }

  if (wanted.includes('disabled-plugin')) {
    const settings = readJson(settingsFile)?.doc
    const plugins = settings && settings.enabledPlugins && typeof settings.enabledPlugins === 'object' ? settings.enabledPlugins : null
    if (plugins) {
      for (const [name, value] of Object.entries(plugins)) {
        if (value !== false) continue
        add('disabled-plugin', {
          target: name,
          summary: 'remove disabled plugin from enabledPlugins',
          detail: `~/.claude/settings.json enabledPlugins["${name}"] = false`,
          sizeBytes: null,
          reversible: true,
          blocked: null,
          _op: { type: 'prune-settings-key', file: settingsFile, key: name },
        })
      }
    }
  }

  return { rows, totals: totalsOf(rows, wanted) }
}

// ---- fix planning ----

function linkStyleForDir(dir) {
  let names = []
  try { names = fs.readdirSync(dir) } catch { return 'absolute' }
  let absolute = 0
  let relative = 0
  for (const name of names) {
    const p = path.join(dir, name)
    const st = lstatOrNull(p)
    if (!st || !st.isSymbolicLink()) continue
    let target = ''
    try { target = fs.readlinkSync(p) } catch { continue }
    if (target.startsWith('/')) absolute++
    else relative++
  }
  return relative > absolute ? 'relative' : 'absolute'
}

function makeSymlinkTarget(linkPath, realTarget, style) {
  return style === 'relative' ? path.relative(path.dirname(linkPath), realTarget) : realTarget
}

const skillReview = 'Skill directories differ or could not be verified — inspect manually'

function sameSkillTree(left, right) {
  const seen = new Set()
  const directoryId = st => `${st.dev}:${st.ino}`
  function sameLink(a, b) {
    const target = fs.readlinkSync(a)
    if (target.includes('\uFFFD') || target !== fs.readlinkSync(b)) return false
    // Resolve through intermediate links too. Broken links and loops fail closed.
    const x = fs.realpathSync.native(a), y = fs.realpathSync.native(b)
    if (seen.has(directoryId(fs.statSync(x))) || seen.has(directoryId(fs.statSync(y)))) return false
    if (path.isAbsolute(target)) return x === y
    const rel = path.relative(fs.realpathSync.native(left), x)
    return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel) &&
      rel === path.relative(fs.realpathSync.native(right), y)
  }
  function compare(a, b, root = false) {
    const x = fs.lstatSync(a), y = fs.lstatSync(b)
    if (x.isDirectory() && y.isDirectory()) {
      // Also reject two skill roots that alias the same directory through a parent link.
      for (const st of [x, y]) {
        const id = directoryId(st)
        if (seen.has(id)) return false
        seen.add(id)
      }
      const names = fs.readdirSync(a).sort(), other = fs.readdirSync(b).sort()
      const same = names.length === other.length && names.every((name, i) =>
        name === other[i] && !name.includes('\uFFFD') && compare(path.join(a, name), path.join(b, name)))
      seen.delete(directoryId(x))
      seen.delete(directoryId(y))
      return same
    }
    if (root) return false
    if (x.isSymbolicLink() && y.isSymbolicLink()) return sameLink(a, b)
    return x.isFile() && y.isFile() && (x.mode & 0o111) === (y.mode & 0o111) &&
      x.size === y.size && fs.readFileSync(a).equals(fs.readFileSync(b))
  }
  try { return compare(left, right, true) } catch { return false }
}

function blockChangedSkill({ a, r }) {
  const op = a._op
  if (op?.type !== 'replace-dir-with-symlink' || sameSkillTree(op.path, op.target)) return false
  Object.assign(r, { status: 'skipped-blocked', blocked: skillReview, detail: skillReview, reversible: false })
  return true
}

export function planFix({ homeDir = os.homedir(), cwd = process.cwd(), kinds = null, backupRoot = path.join(homeDir, '.mamemop-backups') } = {}) {
  void backupRoot
  const wanted = normalizeKinds(kinds, FIX_KINDS, 'fix')
  const rows = []
  const add = makeActionFactory('fix', rows)

  if (wanted.includes('missing-link')) {
    const sourceRoot = path.join(homeDir, '.agents', 'skills')
    let names = []
    try { names = fs.readdirSync(sourceRoot).sort() } catch {}
    const styleCache = new Map()
    for (const name of names) {
      if (name === '.DS_Store') continue
      const realTarget = path.join(sourceRoot, name)
      const st = lstatOrNull(realTarget)
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue
      if (!fs.existsSync(path.join(realTarget, 'SKILL.md'))) continue
      for (const dirRel of LINK_TARGET_DIRS) {
        const linkDir = path.join(homeDir, dirRel)
        const dirSt = lstatOrNull(linkDir)
        if (!dirSt) continue
        const resolvedStat = (() => { try { return fs.statSync(linkDir) } catch { return null } })()
        if (!resolvedStat || !resolvedStat.isDirectory()) continue
        const linkPath = path.join(linkDir, name)
        if (existsLstat(linkPath)) continue
        if (!styleCache.has(linkDir)) styleCache.set(linkDir, linkStyleForDir(linkDir))
        const style = styleCache.get(linkDir)
        const target = makeSymlinkTarget(linkPath, realTarget, style)
        add('missing-link', {
          target: tilde(linkPath, homeDir),
          summary: `link skill ${name} into ${tilde(linkDir, homeDir)}`,
          detail: `symlink -> ${shownTarget(target, linkPath, homeDir)}`,
          sizeBytes: null,
          reversible: true,
          blocked: null,
          _op: { type: 'create-symlink', path: linkPath, target, style },
        })
      }
    }
  }

  if (wanted.includes('duplicate-skill')) {
    const byName = new Map()
    for (const dirRel of SKILL_DIRS) {
      const dir = path.join(homeDir, dirRel)
      let names = []
      try { names = fs.readdirSync(dir).sort() } catch { continue }
      for (const name of names) {
        if (name === '.DS_Store') continue
        const copyPath = path.join(dir, name)
        const st = lstatOrNull(copyPath)
        if (!st || st.isSymbolicLink() || !st.isDirectory()) continue
        const skillFile = path.join(copyPath, 'SKILL.md')
        if (!existsLstat(skillFile)) continue
        if (!byName.has(name)) byName.set(name, [])
        byName.get(name).push(copyPath)
      }
    }
    const duplicateNames = [...byName.keys()].sort().filter(name => byName.get(name).length > 1)
    for (const name of duplicateNames) {
      const copies = byName.get(name)
      const canonical = copies[0]
      for (const copy of copies.slice(1)) {
        const same = sameSkillTree(copy, canonical)
        add('duplicate-skill', {
          target: tilde(copy, homeDir),
          summary: same
            ? `replace duplicate skill ${name} with symlink to ${tilde(canonical, homeDir)}`
            : `resolve differing duplicate skill ${name}`,
          detail: same
            ? `identical skill directories; link to ${tilde(canonical, homeDir)}`
            : skillReview,
          sizeBytes: same ? bytesOfTree(copy) : null,
          reversible: same,
          blocked: same ? null : skillReview,
          _op: same ? { type: 'replace-dir-with-symlink', path: copy, target: canonical } : null,
        })
      }
    }
  }

  if (wanted.includes('sync-instructions')) {
    let repoRoot = cwd
    try {
      const top = execFileSync('git', ['-c', 'core.fsmonitor=false', '-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } }).trim()
      if (top) repoRoot = top
    } catch {}
    const pairs = [
      {
        context: 'global',
        a: path.join(homeDir, '.claude', 'CLAUDE.md'),
        b: path.join(homeDir, '.codex', 'AGENTS.md'),
      },
      {
        context: 'repo',
        a: path.join(repoRoot, 'CLAUDE.md'),
        b: path.join(repoRoot, 'AGENTS.md'),
      },
    ]
    for (const pair of pairs) {
      const stA = lstatOrNull(pair.a)
      const stB = lstatOrNull(pair.b)
      const aRegular = !!(stA && stA.isFile())
      const bRegular = !!(stB && stB.isFile())
      if (aRegular && !stB) {
        const target = path.relative(path.dirname(pair.b), pair.a)
        add('sync-instructions', {
          target: tilde(pair.b, homeDir),
          summary: `symlink ${path.basename(pair.b)} to ${path.basename(pair.a)}`,
          detail: `${tilde(pair.b, homeDir)} -> ${tilde(pair.a, homeDir)} (${pair.context})`,
          sizeBytes: null,
          reversible: true,
          blocked: null,
          _op: { type: 'create-symlink', path: pair.b, target },
        })
      } else if (bRegular && !stA) {
        const target = path.relative(path.dirname(pair.a), pair.b)
        add('sync-instructions', {
          target: tilde(pair.a, homeDir),
          summary: `symlink ${path.basename(pair.a)} to ${path.basename(pair.b)}`,
          detail: `${tilde(pair.a, homeDir)} -> ${tilde(pair.b, homeDir)} (${pair.context})`,
          sizeBytes: null,
          reversible: true,
          blocked: null,
          _op: { type: 'create-symlink', path: pair.a, target },
        })
      } else if (stA && stB) {
        let same = null
        try { same = fs.readFileSync(pair.a).equals(fs.readFileSync(pair.b)) } catch {}
        if (same === false && isIncludeOf(pair.a, pair.b)) same = true
        if (same === false) {
          add('sync-instructions', {
            target: tilde(pair.a, homeDir),
            summary: `${path.basename(pair.a)} and ${path.basename(pair.b)} differ`,
            detail: `${tilde(pair.a, homeDir)} vs ${tilde(pair.b, homeDir)} (${pair.context})`,
            sizeBytes: null,
            reversible: false,
            blocked: 'files differ — merge manually',
            _op: null,
          })
        }
      }
    }
  }

  return { rows, totals: totalsOf(rows, wanted) }
}

function shownTarget(target, linkPath, homeDir) {
  if (!path.isAbsolute(target)) return target
  return tilde(target, homeDir)
}

// ---- impact ----

function missingAncestors(p) {
  const out = []
  for (let dir = path.dirname(p); dir !== path.dirname(dir) && !existsLstat(dir); dir = path.dirname(dir)) out.push(dir)
  return out.reverse()
}

/** Every path the actions write to or remove, each once. */
function touchedPaths(actions) {
  const out = new Set()
  for (const { _op: op } of actions) {
    if (op.type === 'remove-config-sections' || op.type === 'prune-settings-key') out.add(editTarget(op.file))
    else if (op.type === 'create-symlink') for (const p of [...missingAncestors(op.path), op.path]) out.add(p)
    else if (['remove-symlink', 'remove-file', 'replace-dir-with-symlink'].includes(op.type)) out.add(op.path)
  }
  return [...out]
}

// Asked of the same gate that decides what may be shown. A file it cannot fully read counts as private.
function holdsPrivateValues(file) {
  const seen = safeReadPreview(file, { maxLines: Infinity })
  return !seen.ok || seen.blocked || seen.truncated || seen.redactedCount > 0
}

function gitRootOf(p) {
  let dir = path.dirname(p)
  while (!fs.existsSync(dir)) dir = path.dirname(dir)
  for (dir = realOf(dir); ; dir = path.dirname(dir)) {
    if (existsLstat(path.join(dir, '.git'))) return dir
    if (path.dirname(dir) === dir) return null
  }
}

function gitStateOf(dir) { // null = could not be checked, never "fine"
  const ask = fn => { try { return fn() } catch { return null } }
  const hasRemote = ask(() => git(dir, 'remote') !== '')
  const changed = ask(() => git(dir, 'status', '--porcelain').split('\n').filter(Boolean).length)
  const unborn = ask(() => git(dir, 'rev-parse', '-q', '--verify', 'HEAD')) === null
  return { hasRemote, changed, commits: unborn ? 0 : ask(() => Number(git(dir, 'rev-list', '--count', 'HEAD', '--not', '--remotes'))) }
}

/**
 * What applying `actions` would touch. Read-only.
 * paths: written or removed. privateFiles: hold secret-looking values, and will be copied into the backup as they are
 * (folders are not looked into).
 * folders: Git folders the change lands in, each { path, hasRemote, changed, commits }.
 */
export function planImpact(actions, { homeDir = os.homedir() } = {}) {
  const show = p => { const short = tilde(p, homeDir); return short === p ? tilde(p, realOf(homeDir)) : short }
  const touched = touchedPaths(actions.filter(a => !a.blocked && a._op))
  const roots = new Set(touched.map(gitRootOf).filter(Boolean))
  const folders = [...roots].map(dir => ({ path: show(dir), ...gitStateOf(dir) }))
  const privateFiles = touched.filter(p => lstatOrNull(p)?.isFile() && holdsPrivateValues(p)).map(show) // last: Git can take a while
  return { paths: touched.map(show), privateFiles, folders }
}

// ---- backup creation and execution ----

function isoCompact(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-')
}

function safeLabel(label) {
  const cleaned = String(label || 'plan').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return cleaned || 'plan'
}

function uniqueBackupDir(backupRoot, baseId) {
  let id = baseId
  let n = 2
  while (existsLstat(path.join(backupRoot, id))) {
    id = `${baseId}-${n}`
    n++
  }
  return id
}

/** An action as changes.mjs takes it. */
const CHANGE_OF = {
  'remove-config-sections': op => ({ via: 'toml-table', file: op.file, header: op.header, block: op.block }),
  'prune-settings-key': op => ({ via: 'json', file: op.file, path: ['enabledPlugins', op.key], before: false, after: undefined }),
  'remove-symlink': op => ({ via: 'path', path: op.path, before: op.before, after: { kind: 'absent' } }),
  'remove-file': op => ({ via: 'path', path: op.path, before: op.before, after: { kind: 'absent' } }),
  'create-symlink': op => ({ via: 'path', path: op.path, before: 'absent', after: { kind: 'symlink', target: op.target } }),
  'replace-dir-with-symlink': op => ({ via: 'path', path: op.path, after: { kind: 'symlink', target: op.target } }),
}

/**
 * Runs actions of planClean or planFix. Those that are refused by themselves fail alone; the others are made together, or not at all.
 * `again` makes the actions anew once no other mamemop can write, or gives null when they are not what the user saw. Then nothing is written and the answer has moved: true.
 */
export function executePlan(actions, { apply = false, homeDir = os.homedir(), backupRoot = path.join(homeDir, '.mamemop-backups'), label = 'plan', cwd = process.cwd(), again = null } = {}) {
  void cwd
  let list = Array.isArray(actions) ? actions : [], results = null
  if (!apply) {
    return {
      applied: false,
      backupDir: null,
      results: list.map(a => ({ ...publicAction(a), status: a.blocked ? 'blocked' : 'planned' })),
    }
  }

  let todo = []
  const plan = () => {
    if (again && !(list = again())) return null
    results = list.map(a => ({ ...publicAction(a), status: a.blocked ? 'skipped-blocked' : 'pending' }))
    todo = []
    const entries = list.map((a, i) => ({ a, r: results[i] })).filter(({ a }) => !a.blocked)
    for (const e of entries) {
      if (blockChangedSkill(e)) continue
      const change = CHANGE_OF[e.a._op?.type]?.(e.a._op), error = change ? refusalOf(change) : e.a._op ? `unknown operation ${e.a._op.type}` : 'missing operation'
      if (error) Object.assign(e.r, { status: 'failed', error })
      else todo.push({ ...e, change })
    }
    return todo.length ? { label, changes: todo.map(e => e.change) } : null
  }
  const none = () => ({ applied: true, backupDir: null, results: results ?? [] })
  if (!again && !list.some(a => !a.blocked)) { plan(); return none() }
  const run = applyChanges(plan, { homeDir, backupRoot })
  if (run.moved) return list ? none() : { applied: false, moved: true, backupDir: null, results: [] }
  results ??= list.map(a => ({ ...publicAction(a), status: 'failed', error: run.why })) // another mamemop is at work
  for (const { r } of todo) Object.assign(r, run.ok ? { status: 'applied' } : { status: 'failed', error: run.why })
  return { applied: true, backupDir: run.ok ? run.dir : run.kept ?? null, results, ...(!run.ok && { why: run.why }) }
}

// ---- backup listing ----

export function listBackups({ homeDir = os.homedir(), backupRoot = path.join(homeDir, '.mamemop-backups'), cwd = process.cwd() } = {}) {
  void cwd
  let names = []
  try { names = fs.readdirSync(backupRoot).filter(name => !name.startsWith('.')) } catch { return [] }
  const out = [], records = new Map(readRecords({ homeDir, backupRoot }).map(r => [r.id, r]))
  for (const name of names) {
    const dir = path.join(backupRoot, name)
    const st = lstatOrNull(dir)
    if (!st || !st.isDirectory()) continue
    const manifest = readJsonOrNull(path.join(dir, 'manifest.json'))
    if (!manifest) continue
    out.push({
      id: name,
      path: dir,
      createdAt: typeof manifest.createdAt === 'string' && manifest.createdAt ? manifest.createdAt : st.mtime.toISOString(),
      label: typeof manifest.label === 'string' && manifest.label ? manifest.label : name,
      kind: manifest.kind || 'unknown',
      itemCount: records.has(name) ? new Set(records.get(name).changes.map(c => c.via === 'path' ? c.path : c.file)).size : Array.isArray(manifest.items) ? manifest.items.length : 0,
      size: bytesOfTree(dir),
    })
  }
  out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  return out
}

// ---- export backup (scrubbed) ----

function skillInventory(homeDir) {
  const generatedAt = new Date().toISOString()
  const dirs = {}
  for (const dirRel of SKILL_DIRS) {
    const abs = path.join(homeDir, dirRel)
    const st = lstatOrNull(abs)
    if (!st) continue
    const resolved = (() => { try { return fs.statSync(abs) } catch { return null } })()
    if (!resolved || !resolved.isDirectory()) continue
    let names = []
    try { names = fs.readdirSync(abs).sort() } catch {}
    const entries = []
    for (const name of names) {
      if (name === '.DS_Store') continue
      const p = path.join(abs, name)
      const itemSt = lstatOrNull(p)
      if (!itemSt) continue
      if (itemSt.isSymbolicLink()) {
        let target = ''
        try { target = fs.readlinkSync(p) } catch {}
        entries.push({ name, kind: 'symlink', target })
      } else if (itemSt.isDirectory()) {
        entries.push({ name, kind: 'dir', hasSkillMd: fs.existsSync(path.join(p, 'SKILL.md')) })
      } else if (itemSt.isFile()) {
        entries.push({ name, kind: 'file' })
      }
    }
    dirs[`~/${dirRel}`] = entries
  }
  return { version: 1, generatedAt, dirs }
}

export function createExportBackup({ homeDir = os.homedir(), backupRoot = path.join(homeDir, '.mamemop-backups'), apply = false, cwd = process.cwd() } = {}) {
  void cwd
  const files = []
  const addConfigFile = (kind, relSource, backupName) => {
    const abs = path.join(homeDir, relSource)
    let st = null
    try { st = fs.statSync(abs) } catch { return }
    if (!st.isFile()) return
    const preview = safeReadPreview(abs, { maxLines: Infinity })
    if (preview.blocked && isBlockedCredentialFile(fs.realpathSync(abs))) return
    if (!preview.ok || preview.blocked || preview.truncated) throw new Error(`cannot safely export ${relSource}`)
    if (kind === 'settings') {
      // A preview can mask malformed input into valid JSON. Validate the source, but export only the preview.
      const real = fs.realpathSync(abs)
      if (isBlockedCredentialFile(real)) return
      const raw = fs.readFileSync(real, 'utf8')
      const current = fs.statSync(abs)
      if (st.dev !== current.dev || st.ino !== current.ino || st.ctimeMs !== current.ctimeMs) throw new Error(`cannot safely export ${relSource}`)
      try { JSON.parse(raw) } catch {
        console.warn('mamemop: skipped ~/.claude/settings.json (invalid JSON) to avoid leaking secrets')
        return
      }
    }
    const content = preview.lines.join('\n')
    files.push({
      kind,
      source: abs,
      sourceLabel: tilde(abs, homeDir),
      backupName,
      redacted: preview.redactedCount > 0,
      content,
      generated: false,
    })
  }

  addConfigFile('instructions', '.claude/CLAUDE.md', 'claude-CLAUDE.md')
  addConfigFile('instructions', '.codex/AGENTS.md', 'codex-AGENTS.md')
  addConfigFile('instructions', '.gemini/GEMINI.md', 'gemini-GEMINI.md')
  addConfigFile('instructions', '.config/opencode/AGENTS.md', 'opencode-AGENTS.md')
  addConfigFile('settings', '.claude/settings.json', 'claude-settings.json')
  addConfigFile('config', '.codex/config.toml', 'codex-config.toml')
  addConfigFile('hooks', '.codex/hooks.json', 'codex-hooks.json')
  addConfigFile('skill-lock', '.agents/.skill-lock.json', 'skill-lock.json')

  let inventoryRedacted = false
  const inventoryText = JSON.stringify(skillInventory(homeDir), (key, value) => {
    if (key !== 'name' && key !== 'target') return value
    const clean = redactInline(value)
    if (clean !== value) inventoryRedacted = true
    return clean
  }, 2) + '\n'
  files.push({
    kind: 'skill-inventory',
    source: null,
    sourceLabel: 'skill inventory',
    backupName: 'skill-inventory.json',
    redacted: inventoryRedacted,
    content: inventoryText,
    generated: true,
  })

  const rows = files.map(f => ({
    kind: f.kind,
    source: f.sourceLabel,
    redacted: f.redacted,
    bytes: Buffer.byteLength(f.content),
  }))

  if (!apply) return { applied: false, backupDir: null, rows }

  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 })
  const baseId = `${isoCompact()}-export`
  const backupId = uniqueBackupDir(backupRoot, baseId)
  const backupDir = path.join(backupRoot, backupId)
  fs.mkdirSync(backupDir, { mode: 0o700 })
  fs.chmodSync(backupDir, 0o700)
  const filesDir = path.join(backupDir, 'files')
  fs.mkdirSync(filesDir, { mode: 0o700 })
  fs.chmodSync(filesDir, 0o700)

  const items = []
  for (const f of files) {
    const backupRel = `files/${f.backupName}`
    const dest = path.join(backupDir, backupRel)
    fs.writeFileSync(dest, f.content, { mode: 0o600 })
    fs.chmodSync(dest, 0o600)
    items.push({
      kind: f.kind,
      source: f.sourceLabel,
      backup: backupRel,
      redacted: f.redacted,
      bytes: Buffer.byteLength(f.content),
    })
  }
  const manifest = {
    version: 1,
    id: backupId,
    kind: 'export',
    label: 'export',
    createdAt: new Date().toISOString(),
    items,
  }
  const manifestPath = path.join(backupDir, 'manifest.json')
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
  fs.chmodSync(manifestPath, 0o600)

  return { applied: true, backupDir, id: backupId, rows }
}

// ---- restore ----

/**
 * Undoes what a rollback backup recorded, the same way as u in the TUI. Without `apply` nothing is written.
 * rows: { path, restoreTo, state, why, changed }. state: exact, spot (only the changed place goes back), already (nothing to do) or blocked, and then `why` says what is in the way.
 * seen: what is at each path now. Pass it back as `expect` to undo only if nothing has changed since; otherwise nothing is written and the answer has moved: true.
 * After an undo the backup is deleted, so that it cannot be undone twice and no forgotten copy of a private file stays.
 * Not everything can be undone: applied is false and `why` says it, and every file is as it was. Throws when there is no usable backup (err.code is BACKUP_UNUSABLE).
 */
export function restoreBackup({ id, homeDir = os.homedir(), backupRoot = path.join(homeDir, '.mamemop-backups'), apply = false, expect = null, cwd = process.cwd() } = {}) {
  void cwd
  const run = apply ? undoRecord(id, { expect, homeDir, backupRoot }) : inspectUndo(id, { homeDir, backupRoot })
  const rows = run.rows.map(r => ({ ...r, changed: r.state === 'spot' || r.state === 'blocked' }))
  return { applied: run.ok === true, id, backupDir: run.dir, rows, seen: run.seen, ...(apply && { moved: !!run.moved, why: run.why ?? null, discarded: !!run.discarded }) }
}
