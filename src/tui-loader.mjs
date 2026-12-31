// Collect layer for the TUI, in two phases so the first frame never waits for a subprocess.
// Read-only: writes nothing but the Codex answer under os.tmpdir(). Data only: all wording lives in tui-copy.mjs.
// Secret values are never returned: only the names of the keys that hold them.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { AGENTS, claudeFacts, codexFacts, parseCodexSkills, safeCodexSkill, tilde, APP_DIRS, ownerOf, appKey, detectSkillOrigin, isInStandardSkillDir, repoRoots, findProject, projectTest, skillFrontmatter, usageCacheName, readText } from './collect.mjs'
import { collectBloat, plaintextKeys } from './collect-extra.mjs'
import { isBlockedCredentialFile, redactInline, redactRule } from './redact.mjs'
import { readOverview } from './capabilities.mjs'
import { readMcp, fileReader, jsonReader, codexProjects, parseTomlSections, tomlBool } from './mcp.mjs'
import { claudeConfigDir, codexHome, opencodeConfigDir, piAgentDir } from './config-roots.mjs'
import { claudeState, dirsBetween, skillPlaces, skillStates, within } from './skill-state.mjs'
import { openCodeLayers, openCodePlaces, openCodeRoots, openCodeStateOf } from './opencode-skills.mjs'
import { readSafely } from './safe-read.mjs'
import { codexList } from './codex-app.mjs'
import { compareCopies, copyPairs, isComparable, pairKey } from './skill-copies.mjs'
import { countSkillUses } from './skill-usage.mjs'
import { codexPluginRoot, pluginContents } from './plugin-contents.mjs'
import { isMarker, sourceOf } from './tui-groups.mjs'
import { antigravityHooks } from './antigravity.mjs'

const execFileAsync = promisify(execFile)
// Browsing must not touch a repository: no index refresh, no fsmonitor daemon.
const GIT_ENV = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
const git = (dir, args, timeout) => execFileAsync('git', ['-c', 'core.fsmonitor=false', '-C', dir, ...args], { timeout, env: GIT_ENV, maxBuffer: 1 << 24 })
const cacheFile = name => path.join(os.tmpdir(), 'mamemop-cache', `${name}.json`)
const HOME = os.homedir()
const home = (...parts) => path.join(HOME, ...parts)
const fromTilde = p => p.startsWith('~') ? path.join(HOME, p.slice(1)) : p
const exists = p => { try { return fs.existsSync(p) } catch { return false } }
const timeOf = ms => ms > 0 && Number.isFinite(ms) ? ms : null // some file systems do not know when a file was made
const statSafe = p => { try { return fs.statSync(p) } catch { return null } }
const lstatSafe = p => { try { return fs.lstatSync(p) } catch { return null } }
const list = dir => { try { return fs.readdirSync(dir).filter(n => n !== '.DS_Store').sort() } catch { return [] } }
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v)
// A settings file can hold anything under any key. What does not have the expected shape counts as not there.
const entriesOf = v => isObject(v) ? Object.entries(v) : [], listOf = v => Array.isArray(v) ? v.filter(isObject) : [], textOf = v => typeof v === 'string' ? v : ''
// A link can give a credential file any name, so where it leads is looked at before anything is opened.
const readJson = file => { try { return isBlockedCredentialFile(file) ? null : JSON.parse(readText(file)) } catch { return null } }

const claudeDir = () => claudeConfigDir(HOME)
const codexDir = () => codexHome(HOME)
const piDir = () => piAgentDir(HOME)
const skillDirSpecs = () => [
  { rel: '.agents/skills', at: home('.agents/skills') },
  { rel: '.claude/skills', at: path.join(claudeDir(), 'skills') },
  { rel: '.codex/skills', at: path.join(codexDir(), 'skills') },
  { rel: '.pi/agent/skills', at: path.join(piDir(), 'skills') },
  ...['skills', 'skill'].map(name => ({ rel: `.config/opencode/${name}`, at: path.join(opencodeConfigDir(HOME), name) })),
  { rel: '.gemini/skills', at: home('.gemini/skills') },
  { rel: '.gemini/config/skills', at: home('.gemini/config/skills') },
]
// Where each tool looks for skills, under HOME and under a project folder. Several tools read the shared folder themselves.
export const TOOL_SKILL_DIRS = {
  'claude-code': ['.claude/skills'],
  codex: ['.agents/skills', '.codex/skills'],
  pi: ['.agents/skills', '.pi/agent/skills'],
  opencode: ['.agents/skills', '.claude/skills', '.config/opencode/skills', '.config/opencode/skill', '.opencode/skills'],
  antigravity: ['.agents/skills', '.gemini/skills', '.gemini/config/skills'],
}
const STATE_TOOLS = ['claude-code', 'codex', 'opencode'] // the ones whose own rules for on and off are known
// Files a tool runs by itself, like hooks, but which are plugins to that tool: [agent, folder, what it calls them]
const addOnDirs = () => [
  ['pi', path.join(piDir(), 'extensions'), 'extension'],
  ['opencode', home('.config/opencode/plugins'), 'plugin'],
]
const NESTED_SKILL_DIRS = ['.claude/skills', '.agents/skills', '.codex/skills', '.opencode/skills'] // Claude Code, Codex and OpenCode also read theirs in every folder between the project and where they start
const REPO_SKILL_DIRS = [...NESTED_SKILL_DIRS, '.gemini/skills']
const REPO_FILES = [
  ['CLAUDE.md', 'claude-code'], ['.claude/CLAUDE.md', 'claude-code'], ['.claude/settings.json', 'claude-code'], ['.claude/settings.local.json', 'claude-code'], ['.mcp.json', 'claude-code'],
  ['AGENTS.md', 'shared'], ['.codex/AGENTS.md', 'codex'], ['.codex/config.toml', 'codex'], ['GEMINI.md', 'antigravity'],
]
// Moments at which a tool does not look at the matcher of a hook, by its own documentation.
const NO_MATCHER = {
  'claude-code': new Set(['UserPromptSubmit', 'PostToolBatch', 'Stop', 'TeammateIdle', 'TaskCreated', 'TaskCompleted', 'WorktreeCreate', 'WorktreeRemove', 'MessageDisplay', 'CwdChanged']),
  codex: new Set(['UserPromptSubmit', 'Stop', 'Interrupt', 'PreModelRequest', 'PostModelRequest']),
}
const heedsMatcher = (agent, event) => agent === 'antigravity' ? event === 'PreToolUse' || event === 'PostToolUse' : !NO_MATCHER[agent]?.has(event)
const IF_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied', 'PreSkillShellCommand']) // where Claude Code looks at the "if" of a hook
const THROWAWAY = new Set(['test', 'tests', 'playground', 'toy'])

function parseFrontmatter(text) {
  const { lines } = skillFrontmatter(text)
  const fields = {}
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i])
    if (!kv) continue
    let val = kv[2].trim()
    if (/^[|>][+-]?\d*$/.test(val)) val = '' // block scalar: the text is on the indented lines below
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) val += (val ? ' ' : '') + lines[++i].trim()
    fields[kv[1]] = val.replace(/^(["'])([\s\S]*)\1$/, '$2')
  }
  return fields
}

// { value, at } of an answer saved less than 24 hours ago, or null.
function loadWarmCache(name) {
  const st = statSafe(cacheFile(name))
  if (!st || Date.now() - st.mtimeMs > 24 * 3600e3) return null
  const value = readJson(cacheFile(name))
  return value && { value, at: st.mtimeMs }
}

// Ids name the thing itself, not its place in the list: after a change the same id must never mean something else.
function withIds(list, idOf) {
  const seen = new Map()
  for (const x of list) {
    const id = idOf(x), n = (seen.get(id) || 0) + 1
    seen.set(id, n)
    x.id = n > 1 ? `${id}#${n}` : id
  }
}

const realOf = p => { try { return fs.realpathSync(p) } catch { return p } }

/** Phase 1: a synchronous snapshot from file reads alone. No subprocess. Items are tagged scope 'global' or 'repo'. */
export function loadPhase1({ cwd = process.cwd() } = {}) {
  const read = fileReader(), json = jsonReader(read) // what the MCP reader needs too is read once
  const found = findProject(cwd)
  const project = { ...found, path: tilde(found.root) }
  const repo = (...parts) => path.join(project.root, ...parts)
  const claude = claudeDir(), codex = codexDir(), pi = piDir()
  const claudeSettingsFile = path.join(claude, 'settings.json'), claudeLocalFile = path.join(claude, 'settings.local.json'), claudeMdFile = path.join(claude, 'CLAUDE.md')
  const claudePluginsFile = path.join(claude, 'plugins/installed_plugins.json')
  const codexConfigFile = path.join(codex, 'config.toml'), codexAgentsFile = path.join(codex, 'AGENTS.md'), codexHooksFile = path.join(codex, 'hooks.json')
  const piAgentsFile = path.join(pi, 'AGENTS.md')
  // Started in the home folder, a "project" file can be the same file as a global one: then it is global.
  const globalReal = new Set([claudeSettingsFile, claudeLocalFile, claudeMdFile, codexConfigFile, codexAgentsFile].map(f => realOf(f)))
  const isRepoFile = rel => !!statSafe(repo(rel))?.isFile() && !globalReal.has(realOf(repo(rel)))
  const repoClaude = ['.claude/settings.json', '.claude/settings.local.json'].filter(isRepoFile).map(rel => ({ file: repo(rel), doc: json(repo(rel))?.doc || {} }))
  // Only this part of the file, and its lists of servers, are ever kept. It also holds account data.
  const { skillUsage } = json(home('.claude.json'))?.doc || {}
  const claudeSettings = json(claudeSettingsFile)?.doc || {}
  const claudeLocal = readJson(claudeLocalFile) || {}
  const codexTomlText = read(codexConfigFile)?.text || ''
  const codexSections = parseTomlSections(codexTomlText)
  // What the skills command wrote down, for this Mac and for the project: real path of a skill -> { entry, record }. It says something about the folder it manages, not about others with the same name.
  const locked = new Map()
  for (const [scope, file, dir] of [['repo', repo('skills-lock.json'), repo('.agents/skills')], ['global', home('.agents/.skill-lock.json'), home('.agents/skills')]]) {
    for (const [name, entry] of entriesOf(readJson(file)?.skills)) if (isObject(entry) && path.basename(name) === name && exists(path.join(dir, name, 'SKILL.md'))) locked.set(`${scope} ${realOf(path.join(dir, name))}`, { entry, record: tilde(file) })
  }
  const usageCache = loadWarmCache(usageCacheName(HOME))?.value
  const askCache = loadWarmCache('ask')?.value || {}
  const used = new Map() // the same skill can be recorded as "name" and "package:name"
  for (const [full, u] of entriesOf(skillUsage)) {
    if (!(u?.usageCount > 0)) continue
    const name = full.split(':').pop(), sum = used.get(name) || { uses: 0, lastUsedAt: null }
    used.set(name, { uses: sum.uses + Number(u.usageCount), lastUsedAt: Math.max(sum.lastUsedAt || 0, Number(u.lastUsedAt) || 0) || null })
  }

  // 1. Skills (fs-only)
  const byReal = new Map()
  const brokenLinks = []
  const visited = new Set()
  const where = { home: HOME, cwd: path.resolve(cwd), project: found }
  const openCodeDirs = new Set(openCodeRoots(where).map(({ dir }) => realOf(dir))) // not by name: a moved Claude Code folder is not one of them
  const skillDirs = [...skillDirSpecs().map(({ rel, at }) => ({ dir: rel, at, scope: 'global' })), ...REPO_SKILL_DIRS.map(dir => ({ dir, at: repo(dir), scope: 'repo' })),
    ...dirsBetween(cwd, project.root).slice(1).flatMap(folder => NESTED_SKILL_DIRS.map(dir => ({ dir, at: path.join(folder, dir), scope: 'repo', nested: true })))]
  // What says that skills belong together: tui-groups.mjs makes groups of it.
  const standardDirs = new Set(skillDirs.flatMap(({ at }) => [path.resolve(at), realOf(at)]))
  const pluginDirs = entriesOf((readJson(claudePluginsFile) || {}).plugins).flatMap(([full, entries]) => (Array.isArray(entries) ? entries : [entries]).filter(e => path.isAbsolute(textOf(e?.installPath))).map(e => ({ full, dir: realOf(e.installPath) })))
    .filter(({ dir }) => ![...standardDirs].some(at => within(at, dir))).sort((a, b) => b.dir.length - a.dir.length) // the innermost one first
  const cuesOf = (real, source) => {
    let names = []
    try { names = fs.readdirSync(real, { withFileTypes: true }).filter(e => e.isFile() && isMarker(e.name)).map(e => e.name) } catch {} // by name only: what is in them is never read
    return { plugin: pluginDirs.find(({ dir }) => within(real, dir))?.full ?? null, source, folder: null, markers: names }
  }
  for (const { dir, at, scope, nested } of skillDirs) {
    if (scope === 'repo' && visited.has(realOf(at))) continue
    visited.add(realOf(at))
    for (const name of list(at)) {
      const p = path.join(at, name)
      const lst = lstatSafe(p)
      if (lst?.isSymbolicLink() && !exists(p)) {
        let tgt = ''
        try { tgt = fs.readlinkSync(p) } catch {}
        brokenLinks.push({ path: tilde(p), target: tilde(tgt), name, scope })
        continue
      }
      const md = path.join(p, 'SKILL.md')
      if (!exists(md)) continue
      const real = fs.realpathSync(p)
      if (!byReal.has(real)) {
        let text = ''
        try {
          const bytes = readSafely(md, { skill: true })
          if (!bytes) continue // a link to something that may hold a key, or no file: not a skill, and nothing in its folder is looked at
          text = bytes.toString('utf8')
        } catch {} // it is there, but cannot be read
        const fm = parseFrontmatter(text)
        const mode = fm['disable-model-invocation'] === 'true' ? 'user' : 'auto'
        let source = { kind: 'unknown', ref: null, record: null }
        const lock = locked.get(`${scope} ${real}`), from = lock ? sourceOf(lock.entry) : null // never the address as it was written: it can hold a login, a query or a fragment
        if (lock) source = { kind: 'skills-cli', ref: from, record: lock.record, installedAt: textOf(lock.entry.installedAt).slice(0, 10) }
        else {
          const origin = detectSkillOrigin(real)
          if (origin) source = origin
          else if (isInStandardSkillDir(real)) source = { kind: 'local', ref: null, record: null }
        }
        byReal.set(real, {
          name,
          scope,
          inProject: null, // or { linked, disabledIn, states }: the same facts inside this project, kept apart because a global skill can be linked there too
          path: tilde(real),
          skillFile: tilde(path.join(real, 'SKILL.md')),
          description: redactInline(fm.description || ''),
          source,
          cues: cuesOf(real, from),
          entries: [], // every place where it was found: { path, folder, scope, link, tools: the ones that look there }
          addedMs: timeOf(statSafe(real)?.birthtimeMs),
          updatedMs: timeOf(statSafe(md)?.mtimeMs),
          mode,
          uses: used.get(name)?.uses ?? (usageCache ? (usageCache[name] || 0) : skillUsage ? 0 : null),
          lastUsedAt: used.get(name)?.lastUsedAt ?? null,
          loaded: {}, // asked and answered; null = never asked
          linked: {}, // found in a folder this tool reads
          disabledIn: {},
          states: {}, // what skill-state.mjs and opencode-skills.mjs say for Claude Code, Codex and OpenCode, null where that tool does not have it
          shared: false,
        })
      }
      const skill = byReal.get(real)
      const place = scope === 'repo' ? skill.inProject ||= { linked: {}, disabledIn: {}, states: {} } : skill
      if (scope === 'global' && dir === '.agents/skills') skill.shared = true
      const readers = Object.keys(TOOL_SKILL_DIRS).filter(tool => tool === 'opencode' ? openCodeDirs.has(realOf(at)) : TOOL_SKILL_DIRS[tool].includes(dir) && (!nested || STATE_TOOLS.includes(tool))), link = lst.isSymbolicLink()
      for (const tool of readers) place.linked[tool] = true
      skill.entries.push({ path: tilde(p), folder: name, scope, link, tools: readers })
      if (link && scope === skill.scope && !standardDirs.has(path.dirname(real))) skill.cues.folder = tilde(path.dirname(real))
    }
  }
  const skills = [...byReal.values()].sort((a, b) => a.name.localeCompare(b.name))
  const layers = claudeFacts(where), places = new Map()
  // Outside of this project only the user's own settings count.
  const ownLayers = layers.filter(l => l.kind === 'user' || globalReal.has(realOf(fromTilde(l.file))))
  const openCode = openCodeLayers(where).map(l => ({ ...l, file: l.file && tilde(l.file) })), ownOpenCode = openCode.filter(l => l.scope === 'user')
  for (const p of [...skillPlaces(where), ...openCodePlaces(where)]) places.set(p.real, [...(places.get(p.real) || []), p])
  for (const s of skills) {
    const all = places.get(realOf(fromTilde(s.path))) || []
    s.places = { own: all.filter(p => p.scope === 'user'), all }
    for (const place of [s, s.inProject]) for (const a of AGENTS) if (place) place.linked[a.id] ||= false
  }

  // Agents initial visibility from ask cache (codex fills in Phase 2)
  const agents = AGENTS.map(a => {
    const ans = askCache[a.name]
    if (ans && Array.isArray(ans.skills)) {
      const set = new Set(ans.skills.map(n => n.split(':').pop()))
      for (const s of skills) s.loaded[a.id] = s.scope === 'repo' ? null : set.has(s.name) // tools were asked outside this project
      return { ...a, checked: true, skills: ans.skills, total: ans.skills.length, manualLoaded: skills.filter(s => s.mode === 'user' && s.loaded[a.id]).length }
    }
    for (const s of skills) s.loaded[a.id] = null
    return { ...a, checked: false, skills: null, total: null, manualLoaded: null }
  })

  // 2. Hooks (fs-only)
  const hooks = []
  const scriptName = text => { // the script that does the work, not the launcher or its Windows twin
    const names = [...text.matchAll(/[\w.-]+\.(?:sh|js|ts|mjs|cjs|py|cmd|ps1|exe)\b/g)].map(m => m[0])
    return names.find(n => /\.(?:sh|js|ts|mjs|cjs|py)$/.test(n)) || names[0] || text.replace(/^\w+: /, '').trim().split(/\s+/)[0]
  }
  const addHook = (agent, file, event, rawWhat, scope = 'global', rawMatcher, rawIf) => {
    const safeWhat = redactInline(rawWhat), matcher = textOf(rawMatcher).trim(), only = textOf(rawIf).trim()
    hooks.push({
      scope,
      agent,
      event,
      matcher: matcher && !['*', '.*'].includes(matcher) && heedsMatcher(agent, event) ? redactRule(matcher) : null, // null: it runs every time
      only: only && agent === 'claude-code' && IF_EVENTS.has(event) ? redactRule(only) : null,
      by: ownerOf(safeWhat), // a path inside a secret names no app
      script: scriptName(safeWhat),
      appBundle: /\/Applications\/([^/"']+)\.app\//.exec(safeWhat)?.[1].replace(/\\ /g, ' ') ?? null, // it runs something of this app
      file: tilde(file),
    })
  }
  for (const [file, doc, scope] of [[claudeSettingsFile, claudeSettings], [claudeLocalFile, claudeLocal], ...repoClaude.map(c => [c.file, c.doc, 'repo'])]) {
    for (const [event, groups] of entriesOf(doc.hooks)) {
      for (const g of listOf(groups)) for (const h of listOf(g.hooks)) addHook('claude-code', file, event, `${event}: ${textOf(h.command) || textOf(h.type)}`, scope, g.matcher, h.if)
    }
  }
  const codexHooksText = readText(codexHooksFile)
  const codexHooksDoc = readJson(codexHooksFile) || {}
  for (const [event, groups] of entriesOf(codexHooksDoc.hooks || codexHooksDoc)) {
    for (const g of listOf(groups)) for (const h of listOf(g.hooks)) addHook('codex', codexHooksFile, event, `${event}: ${textOf(h.command)}`, 'global', g.matcher)
  }
  for (const name of list(codex).filter(n => n.endsWith('.sh'))) addHook('codex', path.join(codex, name), 'script', name)
  for (const { file, scope, event, command, matcher } of antigravityHooks({ home: HOME, root: project.root, json })) addHook('antigravity', file, event, `${event}: ${command}`, scope, matcher)

  withIds(hooks, h => `${h.agent}:${h.event}:${h.script}:${h.file}`)
  for (const h of hooks) h.unused = h.event === 'script' && !codexHooksText.includes(h.script) && !codexTomlText.includes(h.script)

  // Listed as plugins, never as hooks, but an app can have added them all the same.
  const addOns = addOnDirs().flatMap(([agent, dir, event]) => list(dir).map(name => {
    const file = tilde(path.join(dir, name)), by = ownerOf(`${event}: ${name}`)
    return { scope: 'global', agent, event, by, script: scriptName(redactInline(name)), file, plugin: { agent, name, marketplace: null, enabled: true, version: null, configFile: file, by } }
  }))

  // 3. Apps (fs-only; running state fills in Phase 2)
  const installedApps = list('/Applications').join(' ').toLowerCase().replace(/ /g, '')
  const appNames = [...new Set([...Object.keys(APP_DIRS), ...[...hooks, ...addOns].map(h => h.by).filter(Boolean)])]
  const apps = appNames.map(app => {
    const dirs = APP_DIRS[app] || []
    const key = appKey(app)
    const found = dirs.filter(d => exists(home(d)))
    const wrote = [...hooks, ...addOns].filter(h => h.by === app), added = wrote.filter(h => h.plugin).length
    if (!found.length && !wrote.length) return null
    const isInstalled = installedApps.includes(key)
    return {
      app,
      key,
      state: isInstalled ? 'installed' : 'checking',
      dirs: found.map(d => '~/' + d),
      hooks: wrote.length - added,
      plugins: added,
      wrote,
    }
  }).filter(Boolean)

  // 4. Plugins (fs-only)
  const plugins = [] // enabled: null when the settings do not say
  const enabledMap = claudeSettings.enabledPlugins || {}
  const installedDoc = readJson(claudePluginsFile) || {}
  const installedMap = installedDoc.plugins || {}
  const seenClaude = new Set()
  for (const [full, rawEntries] of entriesOf(installedMap)) {
    seenClaude.add(full)
    const at = full.lastIndexOf('@')
    const name = at > 0 ? full.slice(0, at) : full
    const marketplace = at > 0 ? full.slice(at + 1) : null
    const entries = Array.isArray(rawEntries) ? rawEntries : [rawEntries]
    for (const e of entries) {
      if (!e || typeof e !== 'object') continue
      plugins.push({ agent: 'claude-code', name, marketplace, enabled: enabledMap[full] === true, version: textOf(e.version) || null, project: textOf(e.projectPath) ? tilde(e.projectPath) : null, installed: true, root: path.isAbsolute(textOf(e.installPath)) ? e.installPath : null, configFile: tilde(claudeSettingsFile) })
    }
  }
  for (const [full, enabled] of entriesOf(enabledMap)) {
    if (seenClaude.has(full)) continue
    const at = full.lastIndexOf('@')
    plugins.push({ agent: 'claude-code', name: at > 0 ? full.slice(0, at) : full, marketplace: at > 0 ? full.slice(at + 1) : null, enabled: enabled === true, version: null, configFile: tilde(claudeSettingsFile) })
  }
  for (const sec of codexSections) {
    const m = /^plugins\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))$/.exec(sec.name)
    if (!m) continue
    const full = m[1] || m[2] || m[3]
    const at = full.lastIndexOf('@')
    plugins.push({ agent: 'codex', name: at > 0 ? full.slice(0, at) : full, marketplace: at > 0 ? full.slice(at + 1) : null, enabled: tomlBool(sec.lines, 'enabled'), version: null, configFile: tilde(codexConfigFile) })
  }
  plugins.push(...addOns.map(a => a.plugin))

  for (const { file, doc } of repoClaude) for (const [full, enabled] of entriesOf(doc.enabledPlugins)) {
    const at = full.lastIndexOf('@')
    plugins.push({ agent: 'claude-code', name: at > 0 ? full.slice(0, at) : full, marketplace: at > 0 ? full.slice(at + 1) : null, enabled: enabled === true, version: null, configFile: tilde(file), scope: 'repo' })
  }
  for (const p of plugins) p.scope ||= p.project && p.project === project.path ? 'repo' : 'global'
  withIds(plugins, p => `${p.agent}:${p.name}@${p.marketplace || ''}:${p.project || p.configFile}`)

  // 5. MCP (fs-only)
  const isHere = projectTest(cwd, project), servers = readMcp({ home: HOME, root: project.root, isHere, json, read }).rows, shown = servers.filter(r => !r.project || isHere(r.project))
  const mcp = shown.map(r => ({
    agent: r.agent, name: r.name, scope: r.scope === 'global' ? 'global' : 'repo', transport: r.transport, target: r.connects, enabled: r.enabled, envKeys: r.envKeys, differs: r.differs,
    file: tilde(r.file), focus: r.key, inherited: !!r.inheritedFrom, // from the .mcp.json of a folder above the project
    canOpen: !r.project, // this project's entries in ~/.claude.json sit next to its chat history, so that part is never opened
  }))
  withIds(mcp, m => `${m.file}#${m.name}`)
  mcp.forEach((m, i) => { m.others = shown[i].others.map(o => ({ id: mcp[shown.indexOf(servers[o.at])].id, differs: o.differs })) })

  // 6. Folders Codex remembers that are gone (fs-only)
  const codexProjectPaths = codexProjects(codexTomlText)
  const deadProjects = codexProjectPaths.filter(p => !exists(p)).map(tilde)

  // 7. Config files
  const configCandidates = [
    { file: claudeSettingsFile, agent: 'claude-code' },
    { file: claudeLocalFile, agent: 'claude-code' },
    { file: codexConfigFile, agent: 'codex' },
    { file: codexHooksFile, agent: 'codex' },
    ...list(codex).filter(n => n.endsWith('.sh')).map(n => ({ file: path.join(codex, n), agent: 'codex' })),
    { file: home('.agents/.skill-lock.json'), agent: 'shared' },
    { file: claudeMdFile, agent: 'claude-code' },
    { file: codexAgentsFile, agent: 'codex' },
    { file: home('.gemini/GEMINI.md'), agent: 'antigravity' },
    { file: piAgentsFile, agent: 'pi' },
    { file: home('.config/opencode/AGENTS.md'), agent: 'opencode' },
  ]
  const configFiles = configCandidates.filter(f => exists(f.file)).map(f => ({ path: tilde(f.file), agent: f.agent, scope: 'global' }))
  configFiles.push(...REPO_FILES.filter(([rel]) => isRepoFile(rel)).map(([rel, agent]) => ({ path: tilde(repo(rel)), agent, scope: 'repo' })))

  const secretKeys = plaintextKeys(project.root).map(k => ({ ...k, file: tilde(k.file) })) // the same ones as `mamemop audit`

  const state = {
    cwd: where.cwd,
    loading: { apps: true, worktrees: true, codex: false, codexStates: true, memory: true, copies: true, usage: true, contents: true },
    copies: new Map(), // pairKey(path, path) -> what compareCopies() says about two skills with the same folder name; not in it = not compared yet
    last30: null, // name of a skill -> how often Claude Code used it in the last 30 days; null = not counted yet
    contents: new Map(), // id of a plugin -> what pluginContents() counted in it
    memory: null, // { global, repo } from measureMemory(); null = not measured (yet)
    codexCheckedAt: null,
    codexNative: null, // { names, checkedAt }: the last answer to r, as it was given
    codexUnconfirmed: null, // why Codex could not say which skills are on
    skillFacts: { layers, ownLayers, codex: codexFacts(), openCode, ownOpenCode },
    project,
    skills,
    missingClaudeSkills: [],
    agents,
    hooks,
    apps,
    plugins,
    mcp,
    worktrees: [],
    deadProjects,
    codexProjectCount: codexProjectPaths.length,
    codexConfigFile: tilde(codexConfigFile),
    brokenLinks,
    secretKeys,
    configFiles,
    overview: readOverview({ home: HOME, root: project.root, tilde, read, json }), // per tool: its key settings, and what it can be given
  }
  state.ignoredSettings = layers.filter(l => l.status === 'ignored').map(({ file, why }) => ({ file, why, own: ownLayers.some(l => l.file === file) }))
  applyStates(state)
  state.missingClaudeSkills = skills.filter(s => s.shared && !s.linked['claude-code'] && !s.disabledIn['claude-code'])
  const saved = loadWarmCache('codex-native')
  if (Array.isArray(saved?.value.skills)) applyCodex(state, saved.value.skills.filter(safeCodexSkill), saved.value.checkedAt || saved.at)
  return state
}

/** It is in a folder of Codex, and Codex says it has no such skill. */
const refused = ({ states: { codex } }) => codex?.checked === 'agent' && codex.value === 'unknown'
/** Works out what Claude Code, Codex and OpenCode make of every skill, everywhere and in this project. Again when Codex has answered. */
function applyStates(state) {
  const { layers, ownLayers, codex, openCode, ownOpenCode } = state.skillFacts
  const statesOf = (places, claude, own) => ({ ...skillStates(places, claude, codex), opencode: openCodeStateOf(places, own) })
  for (const s of state.skills) {
    const set = (place, places, from, own) => {
      place.states = statesOf(places, from, own)
      if (!place.states['claude-code'] && s.shared) { // not in Claude Code, but its settings can already say what will happen there
        const later = claudeState(from, s.name)
        if (later.value === 'off') place.states['claude-code'] = later
      }
      place.disabledIn = Object.fromEntries(STATE_TOOLS.filter(t => place.states[t]?.value === 'off').map(t => [t, true]))
      if (refused(place)) place.linked.codex = false
    }
    if (s.scope !== 'repo') set(s, s.places.own, ownLayers, ownOpenCode)
    if (s.inProject) set(s.inProject, s.places.all, layers, openCode)
    if (s.scope === 'repo') Object.assign(s, s.inProject) // it exists nowhere else
    s.statesHere = s.scope === 'repo' ? s.states : statesOf(s.places.all, layers, openCode)
  }
}

/**
 * Tells whether Codex can have loaded a skill from where it is. A list of names cannot: copies elsewhere share them. The skill is in a folder of Codex, or its
 * SKILL.md really is one that Codex lists as on or, until Codex has answered, one that lies in a folder of Codex and is not turned off in its settings.
 */
function codexReads({ skillFacts: { codex } }) {
  const roots = [home('.agents/skills'), path.join(codexDir(), 'skills'), '/etc/codex/skills'].map(realOf)
  return s => {
    if (s.linked.codex) return true
    const md = realOf(fromTilde(s.skillFile)), listed = codex?.answer?.skills
    if (listed) return !!listed.get(md)?.enabled && listed.get(md).scope !== 'repo' // what only this project links says nothing about other places
    return roots.some(root => within(md, root)) && !codex?.isOff(path.dirname(md))
  }
}

function applyCodex(state, answer, checkedAt) {
  state.codexNative = { answer, checkedAt }
  // The answer can be older than the settings. A name stays while any skill that has it is on.
  const own = name => String(name).split(':').pop(), read = new Set(state.skills.filter(codexReads(state)))
  const on = new Set([...read].filter(s => !s.disabledIn.codex).map(s => s.name)), off = new Set(state.skills.filter(s => s.disabledIn.codex).map(s => s.name))
  const names = answer.filter(n => on.has(own(n)) || !off.has(own(n)))
  const loaded = new Set(names.map(own))
  const codex = state.agents.find(a => a.id === 'codex')
  for (const s of state.skills) s.loaded.codex = s.scope === 'repo' ? null : read.has(s) && loaded.has(s.name) && !s.disabledIn.codex && !refused(s)
  Object.assign(codex, { checked: true, skills: names, total: names.length, manualLoaded: state.skills.filter(s => s.mode === 'user' && s.loaded.codex).length })
  state.codexCheckedAt = checkedAt || null
}

/**
 * What chats start with, per scope, biggest first: [{ kind: 'skill'|'instruction', path, name, scope, bytes, confirmed, tools }].
 * Sizes are those of `mamemop bloat`, but an item counts once here, however many tools load it. A skill is confirmed when
 * a tool said it loads it. One that is only linked counts too, unless it is manual-only, since a tool may well load it.
 * `tools` holds the same answer for each tool that reads the item: { [tool id]: confirmed }.
 * `shared` names the tools that only read the item because they have no such file of their own.
 * MCP servers have no known size, so they are not in here.
 */
export function measureMemory(state) {
  const measure = whole => {
    const skills = state.skills.filter(k => whole || k.inProject).map(k => (whole ? k : { ...k, ...k.inProject, loaded: {} })) // tools were asked outside this project
    const mayLoad = (k, tool) => k.loaded[tool] ?? !!(k.linked[tool] && !k.disabledIn[tool] && k.mode === 'auto')
    const { rows } = collectBloat({
      root: state.project.root,
      mcp: { totals: { byAgent: {} } },
      skills: { agents: state.agents.map(a => ({ id: a.id, skills: [] })), rows: skills.map(k => ({ ...k, loaded: Object.fromEntries(state.agents.map(a => [a.id, mayLoad(k, a.id)])) })) },
    })
    const byPath = new Map(skills.map(k => [k.path, k])), found = new Map()
    for (const { kind, agent, path, name, bytes, shared } of rows) {
      const skill = kind === 'skill' ? byPath.get(path) : null, scope = skill ? skill.scope : state.configFiles.find(f => f.path === path)?.scope
      if (!(bytes > 0) || !(whole || skill || scope === 'repo')) continue
      if (!found.has(path)) found.set(path, { kind, path, name, scope, bytes, confirmed: false, tools: {} })
      const item = found.get(path)
      item.tools[agent] = !skill || skill.loaded[agent] === true
      item.confirmed ||= item.tools[agent]
      if (shared) (item.shared ||= []).push(agent)
    }
    return [...found.values()].sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name))
  }
  return { global: measure(true), repo: measure(false) }
}

/**
 * Phase 2: fills in `state` in the background and calls onUpdate() after each step. Returns a function that silences it, and stops the question to Codex.
 * It asks Codex once which skills are on, on a copy of its settings. runCodex also has Codex say what it loads, which writes to its own folder and starts its
 * MCP servers, so pass it only when the user asked.
 */
export function startPhase2(state, onUpdate, { runCodex = false } = {}) {
  let cancelled = false
  const stop = new AbortController()
  const emit = () => { if (!cancelled) onUpdate() }
  const measure = () => { try { state.memory = measureMemory(state) } catch { state.memory = null } }

  setImmediate(() => { // file reads only, but not before the first frame is out
    if (cancelled) return
    measure()
    state.loading.memory = false
    emit()
    compareNext()
  })
  // Skills with the same name in several places. One name at a time, so that a key is answered in between.
  const pairs = copyPairs(state.skills.map(s => ({ real: s.path, names: s.entries.map(e => e.folder) }))), known = new Map()
  const comparable = dir => { if (!known.has(dir)) known.set(dir, isComparable(dir)); return known.get(dir) }
  function compareNext() {
    if (cancelled) return
    const next = pairs.shift()
    if (!next) { state.loading.copies = false; return emit() }
    for (const [a, b] of next) state.copies.set(pairKey(a, b), compareCopies(fromTilde(a), fromTilde(b), comparable))
    setImmediate(compareNext)
  }

  // What each plugin brings, one plugin at a time.
  const plugins = state.plugins.filter(p => p.root || p.agent === 'codex')
  setImmediate(function lookInNext() {
    if (cancelled) return
    const p = plugins.shift()
    if (!p) { state.loading.contents = false; return emit() }
    const root = p.agent === 'codex' ? codexPluginRoot(codexDir(), p.marketplace, p.name) : p.root
    state.contents.set(p.id, root && pluginContents(root, p.agent))
    setImmediate(lookInNext)
  })

  // How often each skill was used lately. Of the names in the chats, only those of skills that are here come back.
  setImmediate(async () => {
    if (cancelled) return
    const counts = await countSkillUses({ homeDir: HOME, names: state.skills.map(s => s.name), signal: stop.signal }).catch(() => null)
    if (cancelled) return
    if (counts) state.last30 = counts
    state.loading.usage = false
    emit()
  })

  // Is an app that is not installed still running?
  ;(async () => {
    await Promise.all(state.apps.map(async app => {
      if (app.state === 'installed') return
      try {
        const { stdout } = await execFileAsync('pgrep', ['-f', `/\\.${app.key}/`], { timeout: 2000 })
        app.state = stdout.trim() ? 'running-no-app' : 'missing'
      } catch {
        app.state = 'missing'
      }
    }))
    state.loading.apps = false
    emit()
  })()

  // Worktrees, then what each one holds that is not online. Local Git data only: nothing here contacts a server.
  ;(async () => {
    const SKIP = new Set(['node_modules', '.git', 'Library', '.Trash'])
    const candidates = []
    const visit = (dir, depth) => {
      let entries = []
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        if (!e.isDirectory() || SKIP.has(e.name)) continue
        const p = path.join(dir, e.name)
        if (exists(path.join(p, '.git'))) candidates.push(p)
        if (depth < 2) visit(p, depth + 1)
      }
    }
    for (const r of repoRoots()) visit(r, 1)
    if (state.project.inRepo) candidates.push(state.project.root)
    for (const p of codexProjects(readText(path.join(codexDir(), 'config.toml')))) if (exists(p)) candidates.push(p)

    const claudeDoc = readJson(home('.claude.json'))
    const claudeProjects = claudeDoc && claudeDoc.projects && typeof claudeDoc.projects === 'object' && !Array.isArray(claudeDoc.projects) ? Object.keys(claudeDoc.projects) : []
    for (const p of claudeProjects) if (exists(p)) candidates.push(p)

    const repos = new Map()
    await Promise.all(candidates.map(async c => {
      try {
        const { stdout } = await git(c, ['rev-parse', '--git-common-dir'], 2000)
        const raw = stdout.trim()
        if (!raw) return
        const common = fs.realpathSync(path.resolve(c, raw))
        if (!repos.has(common)) repos.set(common, c)
      } catch {}
    }))

    const rows = [], heads = new Map() // heads: every commit checked out somewhere in a repository
    await Promise.all([...repos.values()].map(async probe => {
      try {
        const { stdout } = await git(probe, ['worktree', 'list', '--porcelain'], 3000)
        let cur = null
        const entries = []
        const flush = () => { if (cur?.path) entries.push(cur) }
        for (const line of stdout.split('\n')) {
          if (!line.trim()) { flush(); cur = null; continue }
          const sp = line.indexOf(' ')
          const k = sp < 0 ? line : line.slice(0, sp)
          const v = sp < 0 ? '' : line.slice(sp + 1)
          if (k === 'worktree') { flush(); cur = { path: v } }
          else if (cur && k === 'branch') cur.branch = v.replace(/^refs\/heads\//, '')
          else if (cur && k === 'HEAD') cur.head = v
          else if (cur && k === 'detached') cur.detached = true
        }
        flush()
        if (!entries.length) return
        const mainPath = entries[0].path
        const isCurrentRepo = state.project.inRepo && realOf(mainPath) === state.project.mainReal
        let hasRemote = null
        try { hasRemote = !!(await git(probe, ['remote'], 3000)).stdout.trim() } catch {}
        heads.set(tilde(mainPath), entries.map(e => e.head).filter(h => h && !/^0+$/.test(h)))
        entries.forEach((e, idx) => {
          rows.push({
            repo: path.basename(mainPath),
            repoPath: tilde(mainPath),
            path: tilde(e.path),
            absPath: e.path,
            exists: exists(e.path),
            branch: e.branch || (e.detached ? `(${(e.head || '').slice(0, 7)})` : '-'),
            isMain: idx === 0,
            isCurrentRepo,
            throwaway: path.basename(mainPath).toLowerCase().split(/[^a-z]+/).some(w => THROWAWAY.has(w)),
            unborn: /^0+$/.test(e.head || ''), // no commit yet
            hasRemote,
            // null = not known (yet). commits: unsent ones, or all of them when there is no remote. otherCommits: how many are on branches not open anywhere.
            changedFiles: null,
            commits: null,
            otherCommits: 0,
            lastTouchedMs: null,
            onlyHere: false,
          })
        })
      } catch {}
    }))
    rows.sort((a, b) => a.repo.localeCompare(b.repo) || (a.isMain ? -1 : 1) || a.path.localeCompare(b.path))
    if (!state.worktrees.length) { state.worktrees = rows; emit() } // on refresh keep the old rows until counts are in

    await Promise.all(rows.map(async r => {
      if (!r.exists) return
      const count = async args => Number((await git(r.absPath, ['rev-list', '--count', ...args], 5000)).stdout.trim())
      await Promise.all([
        (async () => { const { stdout } = await git(r.absPath, ['status', '--porcelain'], 5000); r.changedFiles = stdout.trim() ? stdout.trim().split('\n').length : 0 })(),
        (async () => {
          if (r.hasRemote == null) return
          let own = 0
          if (!r.unborn && !r.hasRemote) own = await count(['HEAD'])
          else if (!r.unborn) {
            // A branch can follow another local branch, which says nothing about being online.
            const upstream = await git(r.absPath, ['rev-parse', '--symbolic-full-name', '@{u}'], 3000).then(o => o.stdout.trim(), () => '')
            own = await count(upstream.startsWith('refs/remotes/') ? ['@{u}..HEAD'] : ['HEAD', '--not', '--remotes'])
          }
          // Branches not open in any folder have no row of their own: the main folder answers for them.
          const other = r.isMain ? await count(['--branches', '--not', '--remotes', ...heads.get(r.repoPath)]) : 0
          Object.assign(r, { commits: own + other, otherCommits: other })
        })(),
        (async () => {
          const dotGit = path.join(r.absPath, '.git'), link = statSafe(dotGit)?.isFile() && /^gitdir:\s*(.+)$/m.exec(readText(dotGit))
          const index = statSafe(path.join(link ? path.resolve(r.absPath, link[1].trim()) : dotGit, 'index'))?.mtimeMs || 0
          const commit = r.unborn ? 0 : Number((await git(r.absPath, ['log', '-1', '--format=%ct'], 3000)).stdout.trim()) * 1000
          r.lastTouchedMs = Math.max(index, commit) || null
        })(),
      ].map(p => p.catch(() => {}))) // whatever fails stays null, and is never shown as safe
      r.onlyHere = r.changedFiles > 0 || r.commits > 0
    }))
    state.worktrees = rows
    state.loading.worktrees = false
    emit()
  })()

  // Which skills are on in Codex. Until it has answered, that comes from the file alone.
  ;(async () => {
    const { codex } = state.skillFacts
    if (codex && !codex.relative && state.skills.some(s => s.places.all.some(p => p.agent === 'codex'))) {
      const answer = await codexList({ cwd: state.cwd, signal: stop.signal })
      if (cancelled) return
      state.skillFacts.codex = { ...codex, answer }
      state.codexUnconfirmed = answer.reason
      applyStates(state)
      if (state.codexNative) applyCodex(state, state.codexNative.answer, state.codexNative.checkedAt)
      if (state.memory) measure()
    }
    state.loading.codexStates = false
    emit()
  })()

  // What Codex loads: explicit refresh only. The command makes Codex rewrite its own ~/.codex/models_cache.json.
  if (runCodex) {
    state.loading.codex = true
    ;(async () => {
      try {
        const { stdout } = await execFileAsync('codex', ['debug', 'prompt-input', 'x'], { cwd: os.tmpdir(), timeout: 15000, maxBuffer: 1 << 24 })
        const names = parseCodexSkills(stdout)
        if (!names.length) throw new Error('no skills in output')
        const checkedAt = Date.now()
        applyCodex(state, names, checkedAt)
        measure() // which skills Codex loads is known now
        state.codexFailed = false
        fs.mkdirSync(path.dirname(cacheFile('codex-native')), { recursive: true })
        fs.writeFileSync(cacheFile('codex-native'), JSON.stringify({ checkedAt, skills: names }))
      } catch { state.codexFailed = true }
      state.loading.codex = false
      emit()
    })()
  }

  return () => { cancelled = true; stop.abort() }
}
