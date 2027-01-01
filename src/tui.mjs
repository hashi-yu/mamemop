// Interactive view for `mamemop tui`: three columns, the kinds of things there are, the items of one kind, and what the selected item really holds. Keyboard only.
// Read-only until a previewed change is confirmed, or o turns a skill on or off in a way that needs no preview; an MCP server always has one; every write goes through changes.mjs, which saves an undo copy first. Only a change that was interrupted is put back without asking.
// Every piece is drawn at an absolute position, so a terminal that disagrees about a character's width
// can never shift its neighbours, and every cell gets its background as a blank before that. Importing this file does nothing; runTui() owns the terminal until it exits.
import fs from 'node:fs'
import os from 'node:os'
import { loadPhase1, startPhase2, TOOL_SKILL_DIRS } from './tui-loader.mjs'
import { tilde } from './collect.mjs'
import { ORDER } from './capabilities.mjs'
import { FIX_KINDS, planClean, planFix, planImpact, executePlan, restoreBackup } from './mutate.mjs'
import { applyChanges, recoverUnfinished } from './changes.mjs'
import { asksCodex, isQuick, planLater, planSkill } from './skill-plan.mjs'
import { planMcp } from './mcp-plan.mjs'
import { safeReadPreview, redactInline, stripAnsiControls } from './redact.mjs'
import { findScript, isMarkdown } from './tui-preview.mjs'
import { surfaces, nextTheme, saveTheme, startTheme, themeTitle, THEMES, iconSet, isUtf8, startBackground, modeOf, symbol, meter, SLOT, halfRuns, beanImage, DELETE_IMAGES } from './tui-theme.mjs'
import { createDecoder } from './tui-input.mjs'
import { bulkRequest, foldRows, gather, groupFacts, groupHooks, groupSkills, sideOf, startsOpen, togglerOf } from './tui-groups.mjs'
import { compareCopies, isComparable, pairKey } from './skill-copies.mjs'
import { claudeConfigDir, codexHome } from './config-roots.mjs'
import * as T from './tui-copy.mjs'

const AMB = 2 // budget every East Asian Ambiguous character at its widest; safe in every terminal
const MIN_COLS = 110, MIN_ROWS = 24 // below this there is only a notice that asks for more room
const WIDTH_PROBE = '\x1b[1;1H─\x1b[6n' // asks where the cursor is after one such character
const ASK_CURSOR = '\x1b[1;1H\x1b[6n' // the same without the character, for a terminal without UTF-8
const ASK_PLACE = '\x1b[6n' // where the cursor is. Answers come in the order of the questions, so this one says that nothing more comes
const ASK_CELL = '\x1b[16t' // how many pixels a cell has
const ASK_BACKGROUND = '\x1b]11;?\x1b\\', ASK_GRAPHICS = '\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\' // the background colour, and whether it can show images
const ANSWER_MS = 80 // how long a question is open, and the first frame waits for the background colour
// How long the rest of something may take. Esc may be the start of an answer: that is likely while a question is open, and later it is nearly always the key. Either way a key is answered in under 200 ms.
const ESC_MS = 30, ESC_ASKED_MS = 60, PIECE_MS = 1000
const REPEAT_MS = 300 // how long o rests after it has changed something: a key that is held down must not turn a skill back again
const LATE_MS = 200 // how long to wait at the end for answers that are still on their way, so that none is typed into the shell

// ---- display width ----
const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
const ZERO_RE = /^[\p{Mn}\p{Me}\p{Cf}]$/u
const R = (a, b = a) => [a, b]
const WIDE = [R(0x1100, 0x115f), R(0x2e80, 0x303e), R(0x3041, 0x33ff), R(0x3400, 0x4dbf), R(0x4e00, 0xa4cf), R(0xa960, 0xa97f), R(0xac00, 0xd7a3),
  R(0xf900, 0xfaff), R(0xfe10, 0xfe19), R(0xfe30, 0xfe6f), R(0xff01, 0xff60), R(0xffe0, 0xffe6), R(0x16fe0, 0x18cff), R(0x1aff0, 0x1b2ff),
  R(0x1f000, 0x1faff), R(0x20000, 0x3fffd)]
// Superset of East Asian Ambiguous: over-budgeting is always safe with CUP rendering.
const AMBIG = [R(0xa1), R(0xa4), R(0xa7, 0xa8), R(0xaa), R(0xae), R(0xb0, 0xb4), R(0xb6, 0xba), R(0xbc, 0xbf), R(0xc6), R(0xd0), R(0xd7, 0xd8),
  R(0xde, 0xe1), R(0xe6), R(0xe8, 0xea), R(0xec, 0xed), R(0xf0), R(0xf2, 0xf3), R(0xf7, 0xfa), R(0xfc), R(0xfe), R(0x101), R(0x111), R(0x113),
  R(0x11b), R(0x126, 0x127), R(0x12b), R(0x131, 0x133), R(0x138), R(0x13f, 0x142), R(0x144), R(0x148, 0x14b), R(0x14d), R(0x152, 0x153),
  R(0x166, 0x167), R(0x16b), R(0x1ce), R(0x1d0), R(0x1d2), R(0x1d4), R(0x1d6), R(0x1d8), R(0x1da), R(0x1dc), R(0x251), R(0x261), R(0x2c4),
  R(0x2c7), R(0x2c9, 0x2cb), R(0x2cd), R(0x2d0), R(0x2d8, 0x2db), R(0x2dd), R(0x2df), R(0x391, 0x3a9), R(0x3b1, 0x3c9), R(0x401), R(0x410, 0x44f),
  R(0x451), R(0x2010, 0x2027), R(0x2030, 0x203e), R(0x2074), R(0x207f, 0x2084), R(0x20ac), R(0x2100, 0x27bf), R(0x2b00, 0x2bff),
  R(0xe000, 0xf8ff), R(0xfffd)]
const inR = (t, cp) => { for (const [a, b] of t) if (cp >= a && cp <= b) return true; return false }
function cpw(cp) {
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0
  if (cp < 0x7f) return 1
  if (cp === 0xad) return 1
  if (cp >= 0x1160 && cp <= 0x11ff) return 0 // Hangul conjoining V/T jamo
  if (ZERO_RE.test(String.fromCodePoint(cp))) return 0
  if (inR(WIDE, cp)) return 2
  if (inR(AMBIG, cp)) return AMB
  return 1
}
const gwCache = new Map()
// Width BUDGET of one grapheme = worst case over terminals: sum of per-codepoint widths (legacy wcwidth
// terminals render ZWJ/skin-tone sequences unjoined), VS16 promoted to 2.
function gw(g) {
  if (g.length === 1) { const c = g.charCodeAt(0); if (c >= 0x20 && c < 0x7f) return 1 }
  let w = gwCache.get(g)
  if (w !== undefined) return w
  w = 0
  for (const ch of g) w += cpw(ch.codePointAt(0))
  if (g.includes('\ufe0f') && w < 2) w = 2
  gwCache.set(g, w)
  return w
}
const widths = new Map() // the same words are measured again for every frame
function sw(s) {
  let w = widths.get(s)
  if (w !== undefined) return w
  w = 0
  for (const { segment } of seg.segment(s)) w += gw(segment)
  if (widths.size > 9999) widths.clear()
  widths.set(s, w)
  return w
}
const ELL = '…'
/** At most w budget cells of s, never splitting a grapheme. */
function cut(s, w) {
  if (sw(s) <= w) return s.trimEnd()
  let acc = gw(ELL), out = ''
  if (w < acc) return ''
  for (const { segment: g } of seg.segment(s)) {
    if ((acc += gw(g)) > w) break
    out += g
  }
  return out.replace(/(?: ·)? *$/, '') + ELL // no separator without a second part
}
// Break at spaces, or between wide characters; never start a line with closing punctuation.
const NO_START = /^[、。，．・：；！？）」』】〕》〉ー々,.:;!?)\]}]/u
export function wrap(s, w) {
  const out = []
  let line = [], acc = 0, brk = 0 // brk = index in `line` where a break is allowed
  for (const { segment: g } of seg.segment(s)) {
    const x = gw(g)
    if (acc + x > w && line.length) {
      const at = g === ' ' ? line.length : brk > 0 ? brk : line.length
      out.push(line.slice(0, at).join('').trimEnd())
      line = line.slice(at)
      while (line[0] === ' ') line.shift()
      acc = line.reduce((n, c) => n + gw(c), 0)
      brk = 0
      if (g === ' ') { if (line.length) { line.push(g); acc += x; brk = line.length } continue }
    }
    if (x >= 2 && line.length && !NO_START.test(g)) brk = line.length
    line.push(g); acc += x
    if (g === ' ' || g === '/') brk = line.length
  }
  if (line.length || !out.length) out.push(line.join('').trimEnd())
  return out
}
const sentenceSeg = new Intl.Segmenter('ja', { granularity: 'sentence' })
// Whole sentences that fit in maxLines. Only when the first sentence alone is too long: full lines ending in an ellipsis.
function summarize(text, w, maxLines) {
  let kept = ''
  for (const { segment } of sentenceSeg.segment(text)) {
    if (wrap((kept + segment).trim(), w).length > maxLines) break
    kept += segment
  }
  if (kept.trim()) return wrap(kept.trim(), w)
  const lines = wrap(text, w - gw(ELL)).slice(0, maxLines)
  lines[maxLines - 1] = lines[maxLines - 1].replace(/[\s,、]+$/, '') + ELL
  return lines
}
// Text that already went through the gate: only make it safe to print.
const plain = s => stripAnsiControls(s ?? '').replace(/\t/g, '  ').replace(/\n/g, ' ')
const cleaned = new Map()
// Everything else on screen, whatever its source, goes through the gate here.
function clean(s) {
  s = String(s ?? '')
  let out = cleaned.get(s)
  if (out === undefined) cleaned.set(s, out = plain(redactInline(s)))
  return out
}

/**
 * Take over the terminal and show the interactive view. Needs a TTY on stdin and stdout; ends the process itself.
 * theme, icons and background: what --theme, --icons and --background say.
 * For the tests only: MAMEMOP_TUI_STATE_FD=<n> writes one JSON line per frame to that file descriptor,
 * MAMEMOP_TUI_SIMULATE_CRASH=1 throws after the first frame.
 */
export function runTui({ theme: wanted, icons, background } = {}) {
  const stateFd = Number(process.env.MAMEMOP_TUI_STATE_FD) || 0
  const utf8 = isUtf8(process.env), set = utf8 ? iconSet(process.env, icons) : 'ascii'
  const DOT = utf8 ? ' · ' : ', '

  // ---- data -> pages ----
  let state = withCursor(loadPhase1())
  /** Cursor has no overview of its own: what is known about it are its MCP servers. Here it becomes a tool like the others. */
  function withCursor(state) {
    const files = new Map(state.mcp.filter(m => m.agent === 'cursor').map(m => [m.file, { path: m.file, scope: m.scope }]))
    const found = files.size > 0 || fs.existsSync(`${os.homedir()}/.cursor`)
    return { ...state, agents: [...state.agents, { id: 'cursor', name: T.TOOL.cursor }], overview: { ...state.overview, cursor: { found, caps: {}, settings: {}, files: [...files.values()] } } }
  }
  let scope = 'global' // or 'repo': only what belongs to the project this was started in
  const memo = new Map() // what was worked out from `state`, until something in it changes
  function cached(key, make) {
    if (!memo.has(key)) memo.set(key, make())
    return memo.get(key)
  }
  const attempt = fn => { try { return fn() } catch { return null } }
  const count = (list, f) => list.filter(f).length
  const base = p => p.split('/').pop()
  const join = (...facts) => facts.filter(Boolean).join(DOT)
  const here = () => scope === 'repo'
  // The same data, cut down to the active scope. Lists and findings read this.
  const scoped = () => cached(`scoped ${scope}`, () => {
    const s = state
    if (!here()) return s
    const own = list => list.filter(x => x.scope === 'repo')
    // Inside a project a tool sees its global links and the project's own. Tools were asked outside of it, so what they answered does not count here.
    const skills = s.skills.filter(k => k.inProject).map(k => ({ ...k, linked: Object.fromEntries(s.agents.map(a => [a.id, k.linked[a.id] || k.inProject.linked[a.id]])), disabledIn: k.inProject.disabledIn, states: k.inProject.states, loaded: {} }))
    return { ...s, skills, missingClaudeSkills: [], hooks: own(s.hooks), plugins: own(s.plugins), mcp: own(s.mcp), configFiles: own(s.configFiles), brokenLinks: own(s.brokenLinks), secretKeys: own(s.secretKeys), deadProjects: [],
      apps: s.apps.map(a => ({ ...a, wrote: a.wrote.filter(h => h.scope === 'repo') })).filter(a => a.wrote.length), worktrees: s.worktrees.filter(w => w.isCurrentRepo) }
  })
  const tools = () => cached('tools', () => state.agents.filter(a => state.overview[a.id]?.found).map(a => a.id)) // the ones on this Mac, in either scope
  const agentName = id => state.agents.find(a => a.id === id)?.name || T.TOOL[id] || id
  const projectName = () => cut(clean(state.project.name), 16)
  const scopeName = () => here() ? T.SCOPE.here(state.project) : T.SCOPE.mac
  const scopeFact = repo => repo ? [[T.FACT.scope, T.SCOPE.fact(state.project)]] : [] // being global is the normal case, so it goes without saying
  // Shortest path ending that tells same-named files and folders apart: work/app vs personal/app.
  function shortNames(paths) {
    const out = new Map(), all = [...new Set(paths)]
    for (const p of all) {
      const parts = p.split('/')
      let n = 1
      while (n < parts.length && all.some(q => q !== p && q.split('/').slice(-n).join('/') === parts.slice(-n).join('/'))) n++
      out.set(p, parts.slice(-n).join('/'))
    }
    return out
  }
  const inProject = p => p.startsWith(state.project.path + '/') ? p.slice(state.project.path.length + 1) : null
  /** A path in at most w cells. Its end says more than its start. */
  function pathEnd(p, w) {
    const text = clean(p), parts = text.split('/')
    if (sw(text) <= w) return text
    while (parts.length > 1 && sw([ELL, ...parts].join('/')) > w) parts.shift()
    return [ELL, ...parts].join('/')
  }

  /**
   * One row of a list: { id, name, title, facts, mark, note, state, dim, size, tool, find, go, read, fix, view, todo }.
   * mark: 'secret' or 'attention' (note says what for). state: 'on' or 'off', for what can be either. title: its name where there is more room. size: [text, share of the biggest]. tool: what its heading says, for the search. find: more words the search may match.
   * keep: its facts tell it from the next one, so its name gives way. apart: only what does that, for the search. go: { tab, sub, sel } or read: a file is where Enter leads. fix: what f would fix. toggle: the skill that o would turn on or off. gone: the one that d would delete. globalToo: a skill that is there for all projects as well.
   * view() gives the blocks beside it, todo() what can only be done by hand.
   * group: what it belongs to, see gather() in tui-groups.mjs. fold: only on the row that stands for a group, the group itself. bulk: { id, name, paths } of a group that o would turn on or off as one. server: the MCP server that it would.
   */
  const row = (id, name, facts = '', more = {}) => ({ id, name: clean(name).trim() || T.LABEL.noName, facts: clean(facts), mark: null, note: '', state: null, dim: false, find: '', view: () => [], ...more })
  const H = head => ({ head: clean(head) }), GAP = { gap: true }, SAY = say => ({ say })
  const grouped = groups => groups.filter(g => g[1].length).flatMap(([title, rows], i) => [...(i ? [GAP] : []), ...(title ? [H(title)] : []), ...rows])
  const itemsOf = rows => rows.filter(r => r.id)
  const OFF = { state: 'off', dim: true }
  const statusFact = state => state ? [[T.FACT.status, T.TAG[state]]] : []
  const badges = list => list.length ? [{ badges: list }] : []
  /** The badges of an item: always on a page of all tools. On the page of one tool only when others have the item too, because its own badge says nothing there. */
  const ownBadges = (tab, list) => tab !== 'all' && list.every(b => b.tool === tab) ? [] : badges([...list].sort((a, b) => (b.tool === tab) - (a.tool === tab)))
  const names = (list, items) => items.length ? [{ list, items }] : []

  // ── Skills ── A tool has a skill (on), has it turned off, or does not have it.
  const isOff = (k, t) => !!k.disabledIn[t], isUnsure = (k, t) => k.states[t]?.value === 'unknown' && !!k.linked[t], isOn = (k, t) => !isOff(k, t) && !isUnsure(k, t) && !!(k.linked[t] || k.loaded[t])
  /** What decided on or off, and what could not be used or asked. */
  function stateNotes(k, tab) {
    const S = T.SKILL, out = [], at = tab === 'all' ? tools() : [tab], inMain = file => state.skillFacts.layers.some(l => l.file === file && l.kind === 'main-local')
    for (const t of at) {
      const st = k.states[t]
      if (st?.value === 'off') out.push(S.offBy(agentName(t), st.by, inMain(st.by)))
      if (t === 'opencode' && st) {
        const there = k.statesHere.opencode
        if (st.value === 'unknown') out.push(S.openCode(st.by, st.reason))
        else if (st.agents.length) out.push(S.openCodeAgents(st.agents.map(clean)))
        if (!here() && there && there.value !== st.value) out.push(there.value === 'unknown' ? S.openCode(there.by, there.reason) : S.here(T.SCOPE.fact(state.project), there.value === 'on', there.by, false, agentName(t)))
        continue
      }
      if (t === 'codex' && st) {
        if (isUnsure(k, t)) out.push(S.relative(st.by))
        else if (st.value === 'unknown') out.push(S.refused)
        else if (state.codexUnconfirmed) out.push(S.unconfirmed(state.codexUnconfirmed))
      } else if (st && Object.hasOwn(S, st.value)) out.push(S[st.value])
    }
    if (at.includes('claude-code') && k.states['claude-code']) {
      const now = k.states['claude-code'], there = k.statesHere['claude-code']
      if (!here() && there && there.value !== now.value) out.push(S.here(T.SCOPE.fact(state.project), there.value !== 'off', there.by, inMain(there.by)))
      for (const f of state.ignoredSettings) if (f.own || here() || k.scope === 'repo') out.push(S.ignored(f.file, f.why))
    }
    return out.map(text => ({ text, quiet: true }))
  }
  const DELETES = ['claude-code', 'codex'] // whose skills d deletes. OpenCode reads them too, and has hardly any of its own
  /** Whom o or, when it is about gone, d can be about: 'all', and each tool whose rules for on and off are known. */
  const whoList = (gone = false) => ['all', ...DELETES, ...(!gone && tools().includes('opencode') ? ['opencode'] : [])]
  const homeIsProject = attempt(() => fs.realpathSync(state.project.root) === fs.realpathSync(os.homedir())) // then there is no project apart from the user's own settings
  /** The tools that a request changes. In a project OpenCode is only asked for by itself, to say why it is not: what it has set there is shared. */
  const toolsOf = (who, gone = false) => who === 'all' ? whoList(gone || here()).slice(1) : [who]
  const placesOf = (k, who, gone) => k.places.all.filter(p => p.scope === (here() ? 'repo' : 'user') && toolsOf(who, gone).includes(p.agent))
  const isFor = (k, tab, who) => who.includes(tab) && !(here() && homeIsProject) && k.places.all.some(p => (tab === 'all' ? who : [tab]).includes(p.agent))
  const togglable = (k, tab) => isFor(k, tab, whoList()), deletable = (k, tab) => isFor(k, tab, whoList(true))
  const skillBadges = k => tools().flatMap(t => isOn(k, t) ? [{ tool: t }] : isOff(k, t) ? [{ tool: t, off: true }] : [])
  /** Does this tool have a skill of this name for all projects too: the same folder, or a copy of it? */
  const isGlobalToo = (k, tab) => cached(`global skills ${tab}`, () => new Set(state.skills.filter(s => s.scope !== 'repo' && s.linked[tab]).map(s => s.name))).has(k.name)
  const inClaude = k => !!(k.linked['claude-code'] || k.loaded['claude-code'])
  const recentUses = k => state.last30 && (state.last30.get(k.name) || 0) // null: not counted yet
  function skillRow(k, tab, facts, more = {}) {
    const copies = copiesTag(k)
    const V = T.VALUE, F = T.FACT, id = 'skill:' + k.path, size = measuredItem('skill', k.path), own = here() ? false : k.scope === 'repo'
    const from = V.origin[k.source.kind]?.(k.source.ref), at = tab === 'all' ? tools() : [tab], state = at.some(t => isOn(k, t)) ? 'on' : at.some(t => isOff(k, t)) ? 'off' : null, unsure = !state && at.some(t => isUnsure(k, t))
    return row(id, k.name, join(facts, copies), { copies, state, dim: state !== 'on', read: `file:${k.skillFile}`, find: k.description, toggle: togglable(k, tab) ? k.path : undefined, gone: deletable(k, tab) ? k.path : undefined, globalToo: isGlobalToo(k, tab), ...more, view: () => [
      ...ownBadges(tab, skillBadges(k)),
      ...(k.description ? [{ text: k.description, most: 4, description: true }] : []),
      { facts: [[F.status, state ? T.TAG[state] : unsure ? T.SETTING.unchecked : tab === 'all' ? T.TAG.notInAny : T.LABEL.notIn(agentName(tab))], [F.starts, k.mode !== 'user' ? V.auto : k.loaded.codex && isOn(k, 'codex') ? V.manualInCodex : V.manual], ...T.skillUse({ uses: k.uses, lastUsedAt: k.lastUsedAt, last30: recentUses(k), inClaude: inClaude(k) }, widths().detail - PAD * 2 - VALUE),
        ...(size ? [[F.memory, T.diskSize(size.bytes)]] : []), ...T.skillDates(k), ...(from ? [[F.source, from]] : []), ...scopeFact(own || here()), [F.where, k.path]] },
      ...stateNotes(k, tab),
      ...copiesView(k),
      ...(more.fix && fixFor(more.fix) ? [{ text: T.SKILL.notLinked, quiet: true }] : []),
    ] })
  }
  // ── The same skill in several folders ──
  const foldersOf = k => k.entries.map(e => e.folder)
  const namesakes = () => cached('namesakes', () => { const by = new Map(); for (const k of state.skills) for (const n of new Set(foldersOf(k))) by.set(n, [...(by.get(n) || []), k]); return by })
  /** Other skills with the name of this one, wherever they are. A link to the same folder is not another skill. */
  const copiesOf = k => [...new Set(foldersOf(k).flatMap(n => namesakes().get(n) || []))].filter(o => o.path !== k.path)
  const compared = (k, o) => state.copies.get(pairKey(k.path, o.path)) // undefined: not yet
  /** What a list says about copies side by side. That one is for all projects and one for this project is said elsewhere. */
  function copiesTag(k) {
    const listed = cached(`skill paths ${scope}`, () => new Set(scoped().skills.map(o => o.path))), beside = copiesOf(k).filter(o => o.scope === k.scope && listed.has(o.path))
    return !beside.length ? '' : beside.some(o => compared(k, o) === 'differs') ? T.COPIES.differ : T.COPIES.count(beside.length + 1)
  }
  function copiesView(k) {
    const others = copiesOf(k), C = T.COPIES, w = widths().detail - PAD * 2
    if (!others.length) return []
    const readers = o => tools().filter(t => o.entries.some(e => e.tools.includes(t))), all = [...others, k], twice = tools().map(t => [t, count(all, o => readers(o).includes(t))]).filter(([, n]) => n > 1)
    return [...names(C.heading, all.map(o => {
      const by = readers(o).map(agentName).join(', '), links = o.entries.filter(e => e.link && e.path !== o.path).map(e => e.path)
      return { name: pathEnd(o.path, w), sub: join(o === k ? C.thisOne : C[compared(k, o)] || (state.loading.copies ? T.VALUE.checking : C.uncomparable), by || C.nobody, links.length && C.linkedFrom(links.slice(0, 2).join(', '), links.length - 2)) }
    })), ...twice.map(([t, n]) => ({ text: C.looksIn(agentName(t), n, all.length), quiet: true }))]
  }

  // ── Groups ── What belongs together has one row, which opens and closes. Pages hold every item, and rowsNow() leaves out what is folded.
  const folds = new Map() // `${scope} ${id of a group}` -> whether it is open, once somebody has opened or closed it. It outlives a reload
  const isOpen = g => folds.get(`${scope} ${g.id}`) ?? startsOpen(g)
  const setOpen = (g, open) => folds.set(`${scope} ${g.id}`, open)
  const groupOfSkill = () => cached(`skill groups ${scope}`, () => new Map([...groupSkills(scoped().skills)].map(([k, g]) => ['skill:' + k.path, g])))
  const groupOfHook = () => cached(`hook groups ${scope}`, () => {
    const real = p => attempt(() => fs.realpathSync(p)) || p, bases = [claudeConfigDir(), codexHome(), `${os.homedir()}/.gemini/config`, ...['.claude', '.codex', '.agents'].map(d => `${fromTilde(state.project.path)}/${d}`)]
    return new Map([...groupHooks(scoped().hooks, { scriptOf, roots: [...bases, ...bases.map(real)].map(tilde) })].map(([h, g]) => ['hook:' + h.id, g]))
  })
  /** The row that stands for a group on one page. rows: its rows on that page. */
  function groupRow(g, rows, tab, { kind, places, agents = [], event = [], not = false }) {
    const G = T.GROUPED, F = T.FACT, { total, on, off, other } = groupFacts(rows.map(r => r.state)), own = g.id.split(':')[2] === 'repo'
    const facts = join(not ? G.count(total, kind) : on === total ? G.allOn(on) : off === total ? G.allOff(off) : G.someOn(on, total), !here() && own && projectName())
    const spots = [...new Set(places)], states = rows.map(r => [r.state, r]), bytes = kind === 'skill' ? rows.map(r => measuredItem('skill', r.id.slice('skill:'.length))).filter(m => m && (tab === 'all' || tab in m.tools)).reduce((n, m) => n + m.bytes, 0) : 0
    const status = (on, off, other) => [on && G.on(on), off && G.off(off), other && G.neither(other)].filter(Boolean).join(', ')
    const strong = strongest(rows)
    return row(g.id, pathEnd(g.label, widths().items - 7 - sw(facts) - 2), facts, { title: clean(g.label), mark: strong, dim: !on, fold: g, bulk: !not && rows.some(r => r.toggle) ? { id: g.id, name: clean(g.label), paths: rows.map(r => r.id.slice('skill:'.length)) } : undefined, view: () => [
      ...badges(agents.filter(a => a.on).map(a => ({ tool: a.tool }))),
      { facts: [[F.groupedBy, G.by[g.sort](g.label)], [F.items, G.count(total, kind)], ...(not ? [] : [[F.status, status(on, off, other)]]), ...(agents.length > 1 ? agents.filter(a => whoList().includes(a.tool) && a.on + a.off).map(a => [agentName(a.tool), status(a.on, a.off, 0)]) : []),
        ...(event.length ? [[F.event, [...new Set(event)].map(e => G.times(e, count(event, x => x === e))).join(', ')]] : []),
        ...(kind === 'skill' ? [[F.memory, bytes ? T.diskSize(bytes) : state.memory ? G.noMemory : state.loading.memory ? T.VALUE.checking : T.MEMORY.notMeasured]] : [])] },
      { facts: [...scopeFact(own || here()), ...spots.slice(0, 3).map((p, i) => [i ? '' : F.where, p]), ...(spots.length > 3 ? [['', T.LABEL.more(spots.length - 3)]] : [])] },
      ...names(G.heading, states.map(([s, r]) => ({ name: r.name, val: s ? T.TAG[s] : '' }))),
    ] })
  }
  const skillById = () => cached(`skills by id ${scope}`, () => new Map(scoped().skills.map(k => ['skill:' + k.path, k])))
  const parentOf = p => p.slice(0, Math.max(1, p.lastIndexOf('/')))
  /** Rows of skills with those of a group together. not: they are the ones this tool does not have. */
  function gatherSkills(rows, tab, not = false) {
    const byId = skillById()
    return gather(rows, r => { const g = groupOfSkill().get(r.id); return g && not ? { ...g, id: g.id + ':not' } : g }, (g, list) => {
      const all = list.map(r => byId.get(r.id)), at = tab === 'all' ? tools() : [tab]
      return groupRow(g, list, tab, { kind: 'skill', not, places: all.map(k => parentOf(k.path)), agents: at.map(tool => ({ tool, on: count(all, k => isOn(k, tool)), off: count(all, k => isOff(k, tool)) })) })
    })
  }
  function gatherHooks(hooks, tab) {
    const byId = new Map(hooks.map(h => ['hook:' + h.id, h]))
    return gather(hooks.map(h => hookRow(h, tab)), r => groupOfHook().get(r.id), (g, list) => {
      const all = list.map(r => byId.get(r.id))
      return groupRow(g, list, tab, { kind: 'hook', places: all.map(h => { const s = scriptOf(h); return s && s.includes('/') ? parentOf(s) : h.file }), agents: tab === 'all' ? [{ tool: all[0].agent, on: list.length, off: 0 }] : [], event: all.map(h => h.event) })
    })
  }

  /** Shortcuts that lead nowhere, on top of the skills they were for. */
  const brokenSkills = tab => itemsOf(page(tab, 'look').rows).filter(f => f.id.startsWith('find:shortcut:'))
  function skillsPage(tab) {
    const s = scoped(), L = T.LABEL, name = agentName(tab)
    if (tab === 'all') {
      const rows = s.skills.map(k => {
        const on = count(tools(), t => isOn(k, t)), off = tools().some(t => isOff(k, t))
        return skillRow(k, tab, on ? T.TAG.tools(on) : off ? T.TAG.off : tools().some(t => isUnsure(k, t)) ? T.SETTING.unchecked : T.TAG.notInAny)
      })
      return [...brokenSkills(tab), ...gatherSkills(rows, tab), ...tools().flatMap(t => extraRows(t, 'skills', tab))]
    }
    const used = k => tab === 'claude-code' && k.uses ? T.TAG.used(Math.max(k.uses, recentUses(k) || 0), k.lastUsedAt) : T.TAG.on
    // A group has one row, also when some of it is on and some is off. Only what the tool does not have stays apart.
    const has = k => isOn(k, tab) || isOff(k, tab) || isUnsure(k, tab), sideIn = r => r.state || 'unsure'
    const there = gatherSkills(s.skills.filter(has).map(k => skillRow(k, tab, isOn(k, tab) ? used(k) : isOff(k, tab) ? T.TAG.off : T.SETTING.unchecked)), tab), states = new Map()
    for (const r of there) if (r.group) states.set(r.group.id, [...(states.get(r.group.id) || []), sideIn(r)])
    const part = side => there.filter(r => (r.group ? sideOf(states.get(r.group.id)) : sideIn(r)) === side), on = [...part('on'), ...extraRows(tab, 'skills', tab)]
    const none = gatherSkills(s.skills.filter(k => !has(k)).map(k => skillRow(k, tab, '', { fix: tab === 'claude-code' ? 'skill:' + k.path : undefined })), tab, true)
    if (!on.length && !s.skills.length) return brokenSkills(tab)
    return grouped([['', brokenSkills(tab)], [L.onIn(name), on.length ? on : [SAY(L.none)]], [L.offIn(name), part('off')], [L.unsureIn(name), part('unsure')], [L.notIn(name), none], ['', tab === 'codex' && !here() ? L.builtIn.map(SAY) : []]])
  }

  // ── MCP servers, hooks, plugins and files: rows for one tool, or for every tool ──
  function mcpRow(m, tab, facts) {
    const F = T.FACT, places = [m, ...m.others.map(o => ({ ...state.mcp.find(x => x.id === o.id), different: o.differs }))]
    const seen = new Map(), keys = state.secretKeys.filter(k => k.server === m.name && k.file === m.file).map(k => clean(k.key)), told = { keys, project: m.scope === 'repo' && !m.inherited }, W = T.FINDINGS.secret, status = m.enabled ? 'on' : 'off'
    for (const p of places) if (tools().includes(p.agent) || p.agent === 'cursor') seen.set(p.agent, { tool: p.agent, off: !p.enabled && seen.get(p.agent)?.off !== false })
    return row('mcp:' + m.id, m.name, facts, { state: status, dim: !m.enabled, ...(keys.length ? { mark: 'secret', note: T.TAG.plainKeys(keys.length), todo: () => W.todo(told) } : {}), tool: agentName(m.agent), keep: true, find: `${m.target} ${m.file}`,
      read: m.canOpen && readable(m.file) ? `file:${m.file}${m.focus ? '#' + m.focus : ''}` : undefined,
      view: () => [...ownBadges(tab, [...seen.values()]), ...(keys.length ? [{ alert: 'secret', say: W.say(told), why: W.why(told) }] : []),
        { facts: [...statusFact(status), ...(m.target ? [[F.connects, m.target]] : []), ...(m.envKeys.length ? [[F.envNames, m.envKeys.join(', ')]] : []), ...scopeFact(m.scope === 'repo'), [F.where, m.file]] },
        ...(m.inherited ? [{ text: T.MCP.inherited(m.file), quiet: true }] : []),
        ...(m.canOpen ? [] : [{ text: T.MCP.neverOpened, quiet: true }]),
        ...(m.others.some(o => o.differs.length) ? names(T.MCP.heading, places.map(p => ({ name: agentName(p.agent), val: p.target,
          sub: join(p.inherited ? T.MCP.whereAbove(p.file) : T.MCP.where(base(p.file), p.scope === 'repo', state.project.inRepo), !p.different ? '' : p.different.length ? T.MCP.different(p.different.map(x => T.MCP.parts[x]).join(', ')) : T.MCP.same) }))) : []),
      ] })
  }
  /** Servers as rows. Beside each: on or off, whether it is set up differently elsewhere, its project, and its file when only that tells it from the next one. */
  function mcpRows(servers, tab) {
    const alike = m => `${m.agent}\n${m.scope}\n${m.name}`, files = new Map()
    for (const m of servers) files.set(alike(m), [...(files.get(alike(m)) || []), m.file])
    return servers.map(m => {
      const same = [...new Set(files.get(alike(m)))], file = same.length > 1 ? shortNames(same).get(m.file) : ''
      const facts = differs => join(m.enabled ? T.TAG.on : T.TAG.off, differs && T.MCP.differs, !here() && m.scope === 'repo' && projectName(), file), all = facts(m.differs.length > 0)
      const twin = m.scope === 'repo' && servers.some(o => o.scope !== 'repo' && o.agent === m.agent && o.name === m.name && base(o.file) === base(m.file))
      return { ...mcpRow(m, tab, file && sw(all) > 30 ? facts(false) : all), server: m.id, apart: file && join(twin && projectName(), file) }
    })
  }
  const goneApp = app => state.apps.find(a => a.app === app)?.state === 'missing'
  const hooksPart = h => h.agent === 'antigravity' ? '' : '#hooks' // its hooks.json holds nothing else, and has no such key
  function hookRow(h, tab) {
    const F = T.FACT, gone = goneApp(h.by), moment = T.hookMoment(h.event, h.unused), runs = h.event === 'script' ? moment : T.hookRuns(h), script = h.event === 'script' ? h.file : scriptOf(h), file = script && script !== h.file && readable(script) ? script : h.file
    return row('hook:' + h.id, h.script, join(h.unused ? T.TAG.notUsed : moment || T.HOOK_KIND[h.event] || h.event, !here() && h.scope === 'repo' && projectName()), { ...(gone ? { mark: 'attention', note: T.TAG.leftover } : {}), state: h.unused ? 'off' : 'on', dim: !!h.unused, tool: agentName(h.agent), fix: 'hook:' + h.id, find: `${h.by || ''} ${h.file} ${h.event} ${moment} ${h.matcher || ''}`,
      read: readable(file) ? `file:${file}${file === h.file && h.event !== 'script' ? hooksPart(h) : ''}` : undefined,
      todo: () => gone && !fixFor('hook:' + h.id) ? T.FINDINGS.hook.todo() : null,
      view: () => [...ownBadges(tab, [{ tool: h.agent }]), ...(gone ? [leftoverAlert(h.by, [h])] : []),
        { facts: [...statusFact(h.unused ? 'off' : 'on'), ...(runs ? [[F.runs, runs]] : []), ...(h.event === 'script' ? [] : [[F.event, h.event]]), ...(script ? [[F.script, script]] : []), ...(h.by ? [[F.addedBy, h.by]] : []), ...scopeFact(h.scope === 'repo'), ...(script === h.file ? [] : [[F.writtenIn, h.file]])] }] })
  }
  const leftoverAlert = (app, wrote) => ({ alert: 'attention', say: T.FINDINGS.hook.say({ app }), why: T.FINDINGS.hook.why({ unused: wrote.every(h => h.unused) }) })
  function pluginRow(p, tab) {
    const F = T.FACT, gone = goneApp(p.by), off = p.enabled === false, brings = T.brings(state.contents.get(p.id))
    const from = p.project ? shortNames(state.plugins.filter(x => x.project).map(x => x.project)).get(p.project) : p.marketplace
    return row('plugin:' + p.id, p.name, join(p.enabled === null ? T.TAG.notStated : off ? T.TAG.off : T.TAG.on, from, !here() && !p.project && p.scope === 'repo' && projectName()), { ...(off ? OFF : p.enabled ? { state: 'on' } : {}), ...(gone ? { mark: 'attention', note: T.TAG.leftover } : {}), tool: agentName(p.agent), fix: 'plugin:' + p.id, find: `${p.marketplace || ''} ${p.project || ''} ${p.by || ''}`,
      read: readable(p.configFile) ? `file:${p.configFile}` : undefined,
      view: () => [...ownBadges(tab, [{ tool: p.agent, off }]), ...(gone ? [leftoverAlert(p.by, [p])] : []),
        { facts: [[F.status, p.enabled === null ? T.TAG.notStated : off ? T.TAG.off : T.TAG.on], ...(brings ? [[F.brings, brings]] : []), ...(p.by ? [[F.addedBy, p.by]] : []), ...(p.marketplace ? [[F.source, p.marketplace]] : []), ...(p.version ? [[F.version, p.version]] : []), ...(p.project ? [[F.project, p.project]] : scopeFact(p.scope === 'repo')), [F.where, p.configFile]] }] })
  }
  /** What only capabilities.mjs found of one capability: a file, or something a settings file lists. */
  function extraRows(tool, cap, tab) {
    const items = (state.overview[tool].caps[cap]?.items || []).filter(i => !here() || i.scope === 'repo'), on = ['skills', 'mcp', 'hooks', 'plugins'].includes(cap) ? 'on' : null // the others are files, which are neither
    return items.map(i => {
      if (!i.entry) { const f = fileRow(i.path, tab, { id: i.id, own: i.scope === 'repo' }); return cap === 'instructions' ? f : { ...f, name: clean(i.label), facts: clean(join(cap === 'skills' && T.TAG.on, !here() && i.scope === 'repo' && projectName())), tool: agentName(tool), state: on, view: () => [...ownBadges(tab, [{ tool }]), ...(on ? [{ facts: statusFact(on) }] : []), ...f.view().filter(b => !b.badges)] } }
      return row(i.id, i.label, join(T.CAP.listedIn(base(i.path)), !here() && i.scope === 'repo' && projectName()), { tool: agentName(tool), state: on, find: i.path, read: readable(i.path) ? `file:${i.path}` : undefined,
        view: () => [...ownBadges(tab, [{ tool }]), { facts: [...statusFact(on), ...scopeFact(i.scope === 'repo'), [T.FACT.listedIn, i.path]] }] })
    })
  }
  const agentsOf = path => cached(`agents of ${path}`, () => {
    const m = measuredItem('instruction', path), found = new Set([...Object.keys(m?.tools || {}), ...state.configFiles.filter(c => c.path === path).map(c => c.agent)])
    for (const [agent, { caps, files }] of Object.entries(state.overview)) if ([...files, ...Object.values(caps).flatMap(c => c.items)].some(x => x.path === path)) found.add(agent)
    for (const b of brokenFiles()) if (b.path === path) b.tools.forEach(t => found.add(t))
    return tools().filter(t => found.has(t))
  })
  /** A key by its name, and by its MCP server too when several in one file use the same name. */
  const keyName = k => clean(k.key) + (state.secretKeys.some(o => o !== k && o.file === k.file && o.key === k.key) ? ` (${clean(k.server)})` : '')
  const secretsIn = path => state.secretKeys.filter(k => k.file === path).map(keyName)
  function fileRow(path, tab, { id = 'file:' + path, own = false } = {}) {
    const keys = secretsIn(path), broken = brokenFiles().some(b => b.path === path), room = widths().items - 7, F = T.FACT, dead = path === state.codexConfigFile ? scoped().deadProjects : []
    const bad = keys.length ? { mark: 'secret', note: T.TAG.plainKeys(keys.length) } : broken ? { mark: 'attention', note: T.TAG.unreadable } : {}
    const told = keys.length ? T.FINDINGS.secret : broken ? T.FINDINGS.broken : null, data = { keys, project: own }
    return row(id, pathEnd(own && inProject(path) || path, room), bad.note ? '' : T.fileKind(path), { ...bad, find: path, read: readable(path) ? `file:${path}` : undefined, fix: dead.length ? 'folders' : undefined, todo: () => told?.todo(data), view: () => {
      const size = measuredItem('instruction', path)
      return [...ownBadges(tab, agentsOf(path).map(tool => ({ tool }))), ...(told ? [{ alert: bad.mark, say: told.say(data), why: told.why(data) }] : []),
        { facts: [...(size ? [[F.memory, T.diskSize(size.bytes)]] : []), ...scopeFact(own), [F.where, path]] },
        ...names(T.LABEL.remembered, dead.map(d => ({ name: d })))]
    } })
  }
  // Settings files that are there and could not be read, with the tools they belong to.
  const brokenFiles = () => cached(`broken ${scope}`, () => {
    const out = new Map()
    for (const tool of tools()) for (const where of here() ? ['repo'] : ['global', 'repo']) {
      const { settings, caps } = state.overview[tool]
      for (const { path, bad } of [...(settings[where]?.files || []).map(f => ({ path: f.path, bad: f.state === 'broken' })), ...Object.values(caps).flatMap(c => c.unsure[where]).map(u => ({ path: u.path, bad: u.broken }))]) {
        if (!bad) continue
        if (!out.has(path)) out.set(path, { path, scope: where, tools: [] })
        if (!out.get(path).tools.includes(tool)) out.get(path).tools.push(tool)
      }
    }
    return [...out.values()]
  })
  /** The settings files of one tool, or of all of them: { path, scope, agent }. Of one tool without its instructions and scripts, which have rows of their own. */
  function filesOf(tool) {
    const s = scoped(), out = new Map(), add = (path, scope, agent) => { if (!out.has(path)) out.set(path, { path, scope, agent }) }
    for (const f of s.configFiles) if (!tool || f.agent === tool && !/\.(?:md|sh)$/.test(f.path)) add(f.path, f.scope, f.agent)
    for (const t of tool ? [tool] : tools()) for (const f of state.overview[t].files) if (!here() || f.scope === 'repo') add(f.path, f.scope, t)
    for (const b of brokenFiles()) if (!tool || b.tools.includes(tool)) add(b.path, b.scope, b.tools[0])
    return [...out.values()]
  }
  /** Rows of one list for one tool. on: false goes below, under a heading of its own. */
  function rowsFor(cap, tool, tab) {
    const s = scoped(), own = list => list.filter(x => x.agent === tool), order = [true, null, false]
    const extra = state.overview[tool] ? extraRows(tool, cap, tab) : []
    if (cap === 'mcp') return [...mcpRows(own(s.mcp).sort((a, b) => b.enabled - a.enabled), tab), ...extra]
    if (cap === 'hooks') return [...gatherHooks(own(s.hooks), tab), ...extra]
    if (cap === 'plugins') return [...own(s.plugins).sort((a, b) => order.indexOf(a.enabled) - order.indexOf(b.enabled)).map(p => pluginRow(p, tab)), ...extra]
    return extra
  }
  function sharedPage(cap, tab) {
    if (cap === 'skills') return skillsPage(tab)
    if (cap === 'files') {
      const files = filesOf(tab === 'all' ? null : tab).map(f => ({ ...f, row: { ...fileRow(f.path, tab, { own: f.scope === 'repo' }), tool: agentName(f.agent) } })), of = f => files.filter(f).map(x => x.row)
      if (tab !== 'all') return [...of(f => f.scope !== 'repo'), ...of(f => f.scope === 'repo')]
      return grouped([[T.SCOPE.here(state.project), of(f => f.scope === 'repo')], ...['shared', ...tools(), null].map(t => [t ? agentName(t) : '', of(f => f.scope !== 'repo' && (t ? f.agent === t : f.agent !== 'shared' && !tools().includes(f.agent)))])])
    }
    if (tab === 'all') {
      const s = scoped(), ids = [...new Set([...tools(), ...(s[cap] || []).map(x => x.agent)])]
      return grouped(ids.map(t => [agentName(t), rowsFor(cap, t, tab)]))
    }
    const rows = rowsFor(cap, tab, tab), on = rows.filter(r => r.state !== 'off'), off = rows.filter(r => r.state === 'off')
    return grouped([[T.LABEL.on, on], [cap === 'hooks' ? T.LABEL.notUsed : T.LABEL.off, off]])
  }

  // ── Apps, Worktrees, Chat Memory: lists that only All has ──
  function appRow(a) {
    const gone = a.state === 'missing' && a.wrote.length > 0, hooks = a.wrote.filter(h => !h.plugin), first = hooks[0] || a.wrote[0], fixable = () => fixFor('app:' + a.app)
    return row('app:' + a.app, a.app, T.APP_STATE[a.state], { ...(gone ? { mark: 'attention', note: T.TAG.leftover } : {}), find: a.dirs.join(' '), fix: 'app:' + a.app,
      go: first && { tab: 'all', sub: first.plugin ? 'plugins' : 'hooks', sel: first.plugin ? 'plugin:' + first.plugin.id : 'hook:' + first.id },
      todo: () => gone && !fixable() ? T.FINDINGS.hook.todo() : null, view: () => appView(a, gone) })
  }
  const appView = (a, gone) => [...badges(tools().filter(t => a.wrote.some(h => h.agent === t)).map(tool => ({ tool }))), ...(gone ? [leftoverAlert(a.app, a.wrote)] : []),
    ...(a.dirs.length ? [{ facts: a.dirs.map((d, i) => [i ? '' : T.FACT.folder, d]) }] : []), ...names(T.LABEL.added, a.wrote.map(h => ({ name: h.script, val: `${agentName(h.agent)} ${T.HOOK_KIND[h.event] || 'hook'}` })))]
  const unchecked = w => !w.exists || w.changedFiles == null || w.commits == null
  function worktreeTag(w) { // two facts at most: where the commits are, then what else could be lost, or how old it is
    const G = T.TAG
    if (!w.exists) return G.missingFolder
    if (!w.onlyHere && unchecked(w)) return ''
    if (!w.onlyHere && !w.hasRemote) return G.empty
    const old = w.lastTouchedMs ? G.age(w.lastTouchedMs) : '', unsaved = w.changedFiles ? G.unsaved(w.changedFiles) : ''
    const parts = w.hasRemote === false ? [G.noCopy, w.commits ? G.commits(w.commits) : unsaved] : w.commits ? [G.notSent(w.commits), unsaved || old] : [unsaved || G.synced, old]
    return join(...parts)
  }
  function worktreeName(w) {
    const repo = shortNames(state.worktrees.map(x => x.repoPath)).get(w.repoPath)
    return w.isMain && /^(main|master)$/.test(w.branch) ? repo : `${repo} / ${w.branch}`
  }
  function worktreeRow(w) {
    const F = T.FACT, V = T.VALUE, waiting = unchecked(w) && state.loading.worktrees, C = T.FINDINGS.changes
    return row('wt:' + w.path, worktreeName(w), worktreeTag(w), { ...(w.onlyHere ? { mark: 'attention' } : {}), find: `${w.repo} ${w.branch} ${w.path}`, todo: () => w.onlyHere ? C.todo({ noRemote: w.hasRemote === false, commits: w.commits }) : null, view: () => [
      ...(w.onlyHere ? [{ alert: 'attention', say: C.say(), why: C.why() }] : []),
      { facts: [[F.branch, w.branch], ...(!w.exists ? [] : waiting ? [[F.online, V.checking]] : [[F.online, V.online(w.hasRemote, w.commits, w.otherCommits)], [F.edits, V.filesChanged(w.changedFiles)], ...(w.lastTouchedMs ? [[F.lastEdit, V.age(w.lastTouchedMs)]] : [])]), ...(w.isMain ? [] : [[F.copyOf, w.repoPath]]), [F.where, w.path]] },
    ] })
  }
  function worktreesPage() {
    const s = scoped(), loss = w => w.commits + w.changedFiles, group = { onlyHere: [], synced: [], emptyProjects: [], unknown: [] }
    for (const w of s.worktrees) group[w.onlyHere ? 'onlyHere' : unchecked(w) ? 'unknown' : w.hasRemote ? 'synced' : 'emptyProjects'].push(w)
    group.onlyHere.sort((a, b) => a.throwaway - b.throwaway || loss(b) - loss(a)) // most to lose first
    return grouped(Object.entries(group).map(([k, list]) => [k === 'unknown' && s.loading.worktrees ? T.GROUP.stillChecking : T.GROUP[k], list.map(worktreeRow)]))
  }
  // What fills a chat of one tool at its start, in the active scope: what was measured, biggest first, then the servers, whose size nobody knows.
  const measuredItem = (kind, path) => state.memory?.[scope].find(x => x.kind === kind && x.path === path)
  const memoryOf = tool => cached(`memory ${scope} ${tool}`, () => {
    const measured = (state.memory?.[scope] || []).filter(m => tool in m.tools && (m.kind !== 'skill' || state.skills.some(k => k.path === m.path))) // after a reload, until it is measured again
    return { measured, bytes: measured.reduce((sum, m) => sum + m.bytes, 0), servers: scoped().mcp.filter(m => m.enabled && m.agent === tool), upTo: measured.some(m => !m.tools[tool]) }
  })
  const memoryFacts = ({ measured, bytes }) => measured.length ? T.diskSize(bytes) : state.loading.memory && !state.memory ? T.VALUE.checking : T.MEMORY.notMeasured
  const memoryNote = () => state.memory ? [] : [SAY(state.loading.memory ? T.VALUE.checking : T.MEMORY.failed)]
  // Instructions go by the name of their file, and by its folder too where two have the same.
  const memoryName = (x, all) => x.kind === 'instruction' ? shortNames(all.filter(o => o.kind === 'instruction').map(o => o.path)).get(x.path) : x.name
  const memoryView = m => [...(m.measured.length ? [{ list: null, items: m.measured.map(x => ({ name: memoryName(x, m.measured), bar: x.bytes / m.measured[0].bytes, val: T.diskSize(x.bytes) })) }] : [{ text: memoryFacts(m), quiet: true }]),
    ...(m.servers.length ? [{ facts: [[T.MEMORY.servers, T.MEMORY.serversCount(m.servers.length)]] }] : []), ...(m.upTo ? [{ text: T.MEMORY.maybe, quiet: true }] : [])]
  function memoryPage() {
    const all = tools().map(t => ({ t, m: memoryOf(t) })).filter(({ m }) => m.measured.length || m.servers.length).sort((a, b) => b.m.bytes - a.m.bytes), most = all[0]?.m.bytes || 1
    return [...memoryNote(), ...all.map(({ t, m }) => row('memory:' + t, agentName(t), m.bytes ? '' : memoryFacts(m), { size: m.bytes ? [T.diskSize(m.bytes), m.bytes / most] : undefined, go: { tab: 'all', sub: 'memory/' + t }, view: () => [...badges([{ tool: t }]), ...memoryView(m)] }))]
  }
  function memoryOfTool(tool, tab) {
    const m = memoryOf(tool), most = m.measured[0]?.bytes || 1, s = scoped()
    const rows = m.measured.map(x => {
      const skill = x.kind === 'skill' && s.skills.find(k => k.path === x.path), r = skill ? skillRow(skill, tab === 'all' ? tool : tab, '') : { ...fileRow(x.path, tab, { own: x.scope === 'repo' }), name: clean(memoryName(x, m.measured)) }
      return { ...r, facts: '', note: '', mark: null, state: null, dim: false, size: [T.diskSize(x.bytes), x.bytes / most] }
    })
    return [...memoryNote(), ...grouped([['', rows], [T.MEMORY.unknownSize, mcpRows(m.servers, tab).map(r => ({ ...r, mark: null, state: null, server: undefined }))]])]
  }

  // ── What is worth a look, and only that: a key in plain text, work that is only here, what a removed app left, a broken shortcut, a file nobody can read ──
  const findings = () => cached(`findings ${scope}`, () => {
    const s = scoped(), out = [], W = T.FINDINGS
    const add = (key, id, data, tool, more) => out.push(row('find:' + id, W[key].name(data), W[key].sub(data, tool), { title: clean(W[key].title(data)), mark: key === 'secret' ? 'secret' : 'attention', tools: [], ...more }))
    const alert = (key, data = {}) => ({ alert: key === 'secret' ? 'secret' : 'attention', say: W[key].say(data), why: W[key].why(data) })
    for (const k of s.secretKeys) {
      const { key, file, agent, location } = k, own = k.scope === 'repo', name = keyName(k), data = { key: name, keys: [name], file: base(file), project: own && !k.inherited }
      const part = !location ? 'env' : state.mcp.find(m => m.file === file && m.name === k.server)?.focus // null: the whole file is shown
      add('secret', `secret:${key}:${file}${location ? '#' + location : ''}`, data, agentName(agent), { tools: [agent], read: `file:${file}${part ? `#${part}:${key}` : ''}`, find: file, todo: () => W.secret.todo(data), view: () => [...badges([{ tool: agent }]), alert('secret', data), { facts: [...scopeFact(own), [T.FACT.where, file], ...(location ? [[T.FACT.listedIn, clean(location)]] : [])] }] })
    }
    const risky = s.worktrees.filter(w => w.onlyHere), projects = new Set(risky.map(w => w.repoPath)).size
    if (projects && !s.loading.worktrees) add('changes', 'changes', { n: projects, here: here() }, '', { go: { tab: 'all', sub: 'worktrees' }, view: () => [alert('changes'), ...names(T.LABEL.folders, risky.map(w => ({ name: worktreeName(w), val: worktreeTag(w) })))] })
    for (const a of s.apps) if (a.wrote.length && a.state === 'missing') {
      const r = appRow(a)
      add('hook', 'hook:' + a.app, { app: clean(a.app), n: a.wrote.length, plugins: count(a.wrote, h => h.plugin) }, '', { tools: [...new Set(a.wrote.map(h => h.agent))], go: r.go, fix: r.fix, todo: r.todo, view: () => appView(a, true) })
    }
    for (const l of s.brokenLinks) add('shortcut', 'shortcut:' + l.path, { name: clean(l.name) }, '', { tools: tools().filter(t => TOOL_SKILL_DIRS[t]?.some(d => l.path.includes(`/${d}/`))).slice(0, l.path.includes('/.agents/') ? 9 : 1), link: l, fix: 'link:' + l.path, find: l.path, todo: () => fixFor('link:' + l.path) ? null : W.shortcut.todo(), view: () => [alert('shortcut'), { facts: [[T.FACT.where, l.path], [T.FACT.pointsTo, l.target]] }] })
    for (const b of brokenFiles()) add('broken', 'broken:' + b.path, { file: base(b.path.replace(/\/$/, '')) }, b.tools.length === 1 ? agentName(b.tools[0]) : '', { tools: b.tools, read: readable(b.path) ? `file:${b.path}` : undefined, find: b.path, todo: () => W.broken.todo(), view: () => [...badges(b.tools.map(tool => ({ tool }))), alert('broken'), { facts: [...scopeFact(b.scope === 'repo'), [T.FACT.where, b.path]] }] })
    return out.sort((a, b) => (b.mark === 'secret') - (a.mark === 'secret'))
  })
  const about = kind => findings().filter(f => f.id.startsWith(`find:${kind}:`))
  const totals = () => ({ keys: count(findings(), f => f.mark === 'secret'), check: count(findings(), f => f.mark !== 'secret') })

  // ── The kinds of things a tool has, or all of them together: the first column ──
  const KEY_TWO = { 'claude-code': ['model', 'mode'], codex: ['model', 'sandbox'], pi: ['provider', 'model'], opencode: ['model', 'agent'], antigravity: ['model', 'mode'], cursor: [] }
  /** The settings that say most about a tool, as "opus, acceptEdits". Values were checked in capabilities.mjs. */
  const keySettings = tool => (state.overview[tool].settings[scope]?.rows || []).filter(r => KEY_TWO[tool].includes(r.id) && r.state === 'value').sort((a, b) => KEY_TWO[tool].indexOf(a.id) - KEY_TWO[tool].indexOf(b.id)).map(r => r.value).join(', ')
  function settingFacts(tool) {
    const from = state.overview[tool].settings[scope], S = T.SETTING
    return from ? [...from.rows.map(r => [S.name[r.id], r.state === 'value' ? r.value : S[r.state], r.state !== 'value']), ...from.files.map((f, i) => [i ? '' : S.writtenIn, f.state === 'ok' ? f.path : S.file[f.state](f.path)])] : []
  }
  const SHARED = ['skills', 'mcp', 'hooks', 'plugins', 'files'] // lists that every tool has
  const nameOfCap = (tool, cap) => T.CAP.ofTool[tool]?.[cap] || (cap === 'files' ? T.CAPABILITY.files.name : T.CATEGORY[cap] || T.CAPABILITY[cap].name)
  /**
   * One capability of one tool in the active scope, or null when the tool has none: { rows, spec, state, doubts }. state: set, unset, unsure (something could not be read),
   * or global (set up, but not in this project). Only what every place was read for without trouble can be unset.
   */
  function capability(tool, cap) {
    const spec = state.overview[tool].caps[cap]
    if (!spec) return null
    const lists = { skills: k => k.linked[tool] || k.loaded[tool] || k.disabledIn[tool], hooks: x => x.agent === tool, mcp: x => x.agent === tool, plugins: x => x.agent === tool }[cap]
    const total = (part, items) => items.length + (lists ? count(part[cap], lists) : 0), doubts = [...spec.unsure.global, ...spec.unsure.repo]
    const mine = total(scoped(), spec.items.filter(i => !here() || i.scope === 'repo'))
    return { spec, total: mine, doubts: mine ? doubts.filter(d => d.broken) : doubts, state: mine ? 'set' : here() && total(state, spec.items) ? 'global' : doubts.length ? 'unsure' : 'unset' }
  }
  function unsetRow(tool, cap, { spec: { main, example } }) {
    const C = T.CAP, place = here() && main.repo ? main.repo : main.global
    const told = T.explain('cap:' + cap, { tool: agentName(tool), state: 'unset', at: place + (example || ''), folder: !example && place.endsWith('/'), plugins: capability(tool, 'plugins')?.state === 'set' ? C.onePlugin(tool) : '', inProject: here() })
    const similar = tools().filter(t => t !== tool).map(t => [t, capability(t, cap)]).filter(([, c]) => c?.state === 'set').map(([t, c]) => ({ name: agentName(t), val: String(c.total) }))
    return row(`cap:${tool}/${cap}`, nameOfCap(tool, cap), '', { unset: true, todo: () => [told.todo], todoTitle: T.LABEL.howTo, view: () => [{ text: told.means }, { text: told.matters, quiet: true },
      { facts: [...(main.global ? [[C.forAllProjects, main.global]] : []), ...(main.repo ? [[C.forOneProject, C.inFolder(main.repo)]] : [])] }, ...names(T.LABEL.similar, similar)] })
  }
  /** The mark of a row that stands for others: the strongest one of theirs. */
  const strongest = rows => ['secret', 'attention'].find(m => rows.some(r => r.mark === m)) || null
  /**
   * One row of the first column: { id, key, name, count, mark, dim, list, item }. key: the kind, whichever tool it is of.
   * list: the kind opens a list in the second column. If not, item is what there is to see about it.
   */
  const keyOf = id => id.split(/[:/]/).pop()
  const alone = (id, item, more = {}) => ({ id, key: keyOf(id), name: item.name, count: '', mark: item.mark, dim: false, item, ...more })
  function listed(tab, id, name, more = {}) {
    const rows = page(tab, keyOf(id)).rows, items = itemsOf(rows)
    if (!items.length) return alone(id, row(id, name, '', { view: () => [{ text: rows.find(r => r.say)?.say || (state.loading.worktrees && keyOf(id) === 'worktrees' ? T.VALUE.checking : here() ? T.SCOPE.none : T.SCOPE.emptyMac), quiet: true }, ...(here() ? [{ text: T.SCOPE.emptyHere, quiet: true }] : [])] }), { dim: true, count: more.count ?? '0' })
    return { id, key: keyOf(id), name, count: String(items.length), mark: strongest(items), dim: false, list: true, ...more }
  }
  const looks = tab => itemsOf(page(tab, 'look').rows).length ? [listed(tab, 'look', T.LABEL.look)] : []
  const pending = () => state.loading.codex ? T.LABEL.checkingCodex : state.loading.worktrees ? T.LABEL.checkingFolders : state.loading.codexStates ? T.LABEL.checkingCodex : ''

  function firstKind() {
    const F = T.FACT, scoping = here() ? T.SCOPE.short(state.project) : T.SCOPE.mac
    return alone('mac', row('mac', scoping, '', { title: clean(scopeName()), view: () => {
      const s = scoped(), p = state.project, tree = state.worktrees.find(w => w.path === p.path), sets = [[s.skills.length, 'skill'], [s.mcp.length, 'MCP server'], [s.hooks.length, 'hook'], [s.plugins.length, 'plugin'], [filesOf(null).length, 'file']].filter(([x]) => x)
      const facts = here() ? [[F.folder, p.path], ...(tree ? [[F.branch, tree.branch]] : []), [T.SCOPE.setHere, sets.length ? T.VALUE.counts(sets) : T.SCOPE.emptyHere]]
        : tools().map(t => t === 'cursor' ? [agentName(t), T.TAG.servers(count(s.mcp, m => m.agent === t)), true] : [agentName(t), keySettings(t) || T.SETTING.absent, !keySettings(t)])
      return facts.length ? [{ facts, short: true }] : []
    } }))
  }
  function allKinds() {
    const s = scoped(), most = Math.max(0, ...tools().map(t => memoryOf(t).bytes)), cat = (id, more) => listed('all', 'cat:' + id, T.CATEGORY[id], more)
    return [firstKind(), ...looks('all'), GAP, cat('skills'), cat('mcp'), cat('hooks'), cat('plugins'), cat('apps'), cat('memory', { count: most ? T.MEMORY.short(most) : '' }), cat('files'),
      GAP, cat('worktrees', s.loading.worktrees && !s.worktrees.length ? { count: '' } : {})]
  }
  function keyKind(tool) {
    const from = state.overview[tool].settings[scope], file = from?.files.find(f => f.state !== 'absent' && readable(f.path))
    return alone('set:key', row('set:key', T.LABEL.keySettings, keySettings(tool), { read: file && `file:${file.path}`, view: () => [...(from ? [{ facts: settingFacts(tool) }] : [{ text: tool === 'cursor' ? T.SETTING.cursor : T.SETTING.unchecked, quiet: true }])] }))
  }
  function setUpKind(tool, cap, c) {
    const id = `cap:${tool}/${cap}`, name = nameOfCap(tool, cap), partly = c.doubts.length ? [{ text: T.CAP.partly(c.doubts.map(d => d.path).join(', ')), quiet: true }] : []
    const rows = SHARED.includes(cap) ? [] : extraRows(tool, cap, tool)
    if (rows.length === 1) { // one file: nothing to choose from, so it is shown right here
      const [only] = rows, item = c.spec.items.find(i => i.id === only.id)
      return alone(id, { ...only, id, name, facts: clean(item.label), view: () => [...only.view(), ...partly] })
    }
    const has = SHARED.includes(cap) ? itemsOf(page(tool, cap).rows).filter(r => !r.dim || r.state) : rows // a skill that this tool does not have is in the list, but not one of its own
    return listed(tool, id, name, { count: String(has.length) })
  }
  function toolKinds(tool) {
    const C = T.CAP, set = [], unset = [], unsure = []
    for (const cap of ORDER) {
      const name = nameOfCap(tool, cap), id = `cap:${tool}/${cap}`
      if (cap === 'memory') { const m = memoryOf(tool); if (m.measured.length || m.servers.length) set.push(listed(tool, id, name, { count: m.bytes ? T.MEMORY.short(m.bytes) : '' })); continue }
      if (cap === 'files') { if (itemsOf(page(tool, 'files').rows).length) set.push(listed(tool, id, name)); continue }
      if (tool === 'cursor') { if (cap === 'mcp') set.push(listed(tool, id, name)); continue }
      const c = capability(tool, cap)
      if (!c) continue
      if (c.state === 'set') set.push(setUpKind(tool, cap, c))
      else if (c.state === 'global') set.push(alone(id, row(id, name, C.forAll, { view: () => [{ text: C.forAllLong }] }), { dim: true }))
      else if (c.spec.old || here() && !c.spec.main.repo) continue // never suggested, or not a thing a project can have
      else if (c.state === 'unsure') unsure.push(alone(id, row(id, name, C.notRead, { view: () => [{ facts: c.doubts.map(d => [d.broken ? C.broken : C.unknown, d.path]) }] }), { dim: true }))
      else unset.push(alone(id, unsetRow(tool, cap, c), { dim: true }))
    }
    return grouped([['', [keyKind(tool), ...looks(tool)]], ['', set], [C.unsure, unsure], [here() ? C.notHere : C.notYet, unset]])
  }
  const kinds = tab => cached(`kinds ${scope} ${tab} ${size().cols}`, () => tab === 'all' ? allKinds() : toolKinds(tab))

  /** { title, rows } of one list. sub: a kind, 'look', or 'memory/' and a tool. */
  const page = (tab, sub) => cached(`page ${scope} ${tab} ${sub} ${size().cols}`, () => {
    const [list, tool] = sub.split('/')
    if (tool) return { title: agentName(tool), rows: memoryOfTool(tool, tab) }
    if (list === 'look') return { title: T.LABEL.look, rows: tab === 'all' ? findings() : findings().filter(f => f.tools.includes(tab)).map(f => ({ ...f, view: () => f.view().filter(b => !b.badges?.every(g => g.tool === tab)) })) }
    const title = clean(tab === 'all' ? T.CATEGORY[list] : nameOfCap(tab, list))
    const rows = SHARED.includes(list) ? sharedPage(list, tab) : list === 'memory' ? tab === 'all' ? memoryPage() : memoryOfTool(tab, tab) : list === 'apps' ? scoped().apps.map(appRow) : list === 'worktrees' ? worktreesPage() : extraRows(tab, list, tab)
    return { title, rows }
  })
  const hit = (r, q) => cached(r, () => clean([r.name, r.title || '', r.facts, r.note, r.tool || '', clean(r.find)].join('\n')).toLowerCase()).includes(q) // cleaned, so a hidden value cannot be guessed by searching
  // One list over every kind of a tab. A row stands alone here, so it says what its heading says elsewhere.
  const everything = tab => cached(`everything ${scope} ${tab} ${size().cols}`, () => {
    const seen = new Set(), fresh = r => !seen.has(r.id) && seen.add(r.id), items = sub => itemsOf(page(tab, sub).rows)
    if (tab === 'all') return grouped([[T.LABEL.look, findings()], [T.LABEL.aiTools, tools().map(t => row('tab:' + t, agentName(t), keySettings(t), { go: { tab: t }, view: () => [{ facts: settingFacts(t) }] }))],
      ...['skills', 'mcp', 'hooks', 'plugins', 'files', 'apps', 'worktrees'].map(sub => [T.CATEGORY[sub], items(sub).map(r => r.tool ? { ...r, facts: join(r.tool, r.apart || r.facts) } : r)])].map(([title, rows]) => [title, rows.filter(fresh)]))
    const all = itemsOf(kinds(tab))
    return grouped([['', all.filter(k => !k.list).map(k => ({ ...k.item, id: 'kind:' + k.key, find: `${k.item.find} ${k.item.facts}`, go: k.item.read ? undefined : { tab, sub: k.key } }))], ...all.filter(k => k.list && k.key !== 'memory').map(k => [k.name, items(k.key)])].map(([title, rows]) => [title, rows.filter(fresh)]))
  })

  // ---- changes: what f can fix, planned and carried out by mutate.mjs, and what o turns on or off and d deletes, planned by skill-plan.mjs ----
  /** What f would fix for one id: { kind, wanted: the targets by name, total: how many items the id stands for }, or null. */
  function fixFor(id) {
    const i = id.indexOf(':'), group = i < 0 ? id : id.slice(0, i), key = id.slice(i + 1), s = state
    const fix = (kind, all, can, target) => { const wanted = all.filter(can).map(target); return wanted.length ? { kind, wanted: new Set(wanted), total: all.length } : null }
    const scripts = list => fix('orphan-hook', list, h => h.unused && (!h.by || goneApp(h.by)), h => h.file) // "checking…" may still turn out to be running
    const links = list => fix('broken-symlink', list, l => l.scope !== 'repo', l => l.path)
    switch (group) {
      case 'skill': return fix('missing-link', s.missingClaudeSkills.filter(k => k.path === key), () => true, k => `~/.claude/skills/${k.name}`)
      case 'folders': return fix('dead-project', scoped().deadProjects, () => true, p => p)
      case 'app': return scripts(scoped().apps.find(a => a.app === key)?.wrote || [])
      case 'hook': return scripts(s.hooks.filter(h => h.id === key))
      // Taking an installed plugin off this list could turn it back on, so only leftovers count.
      case 'plugin': return fix('disabled-plugin', s.plugins.filter(p => p.id === key), p => p.agent === 'claude-code' && p.enabled === false && !p.installed && p.scope === 'global', p => p.marketplace ? `${p.name}@${p.marketplace}` : p.name)
      case 'link': return links(s.brokenLinks.filter(l => l.path === key))
      case 'links': return links(about('shortcut').filter(f => f.tools.includes(key)).map(f => f.link))
    }
    return null
  }
  const nameOf = action => action.kind === 'dead-project' ? tilde(action._op.projects[0]) : action.target
  function plan({ kind, wanted }) {
    const make = FIX_KINDS.includes(kind) ? planFix : planClean
    return make({ kinds: [kind] }).rows.filter(a => !a.blocked && wanted.has(nameOf(a)))
  }
  const toolsReading = link => Object.keys(TOOL_SKILL_DIRS).filter(t => TOOL_SKILL_DIRS[t].some(d => link.startsWith(`~/${d}/`)))

  // What covers the page: the key help, or one change at a time: idle -> preview -> result -> idle. o for one skill is idle -> working -> idle, with the list in view, or goes on with a preview when there is something to read first.
  // Only o for one skill, a confirmed preview, and u on a result or right after such an o write anything.
  //   help:    {}
  //   working: { toggle, request, plan, from: the list, its selected row and where that is, as they were }
  //   preview: { fix, actions, impact } or { toggle, request, plan } to apply, the only way for an MCP server, or { undo, rows } to undo; seen = it has been on screen, so keys typed blind cannot confirm it
  //   result:  { lines, undo? }
  // undo outlives them: the changes made in this session, latest last. quick: made by o without a preview, and nobody has moved since, so that u needs none either.
  let change = { phase: 'idle' }
  const undo = []
  const canStart = () => change.phase === 'idle' && !state.loading.codex // a reload would throw Codex's answer away
  function proposal(id) { // everything the preview tells the user, so that it can be compared with the truth when they answer
    const fix = fixFor(id), actions = (fix && attempt(() => plan(fix))) || []
    return { id, fix, actions, impact: planImpact(actions) }
  }
  const sameProposal = (a, b) => { const all = c => JSON.stringify([c.fix && [...c.fix.wanted, c.fix.total], c.actions, c.impact]); return all(a) === all(b) }
  function previewFix(p, note = '') { change = { phase: 'preview', ...p, note, scroll: 0, seen: false } }
  /** The screen and the row somebody looks at. */
  const spot = () => JSON.stringify([scope, place(), listKey(), query(), !!reader, view().row?.id])
  const noQuickUndo = () => { for (const last of undo) last.quick = false }
  const fromTilde = p => p.replace(/^~(?=\/|$)/, os.homedir())
  const onDisk = p => attempt(() => fs.lstatSync(fromTilde(p)))
  const drop = last => undo.splice(undo.indexOf(last), 1)
  // u was pressed. `atOnce` skips the preview when nothing else has changed since.
  function startUndo(last, atOnce = false) {
    let now = null
    try { now = restoreBackup({ id: last.id }) } catch (e) { if (e.code !== 'BACKUP_UNUSABLE') return undoFailed(last) }
    atOnce && now?.rows.every(r => !r.changed) ? applyUndo(last, now.seen, last.quick) : previewUndo(last, now)
  }
  const undoFailed = (last, why) => finish(false, T.RESULT.undoFailed, [why && sentence(why), T.RESULT.undoFailedWhy(last.path)]) // last stays in undo, so u works again
  const sentence = why => why.replace(/[^.]$/, '$&.')
  // `now` is what would be undone, and what is on disk at this moment; null when the undo copy is unusable.
  function previewUndo(last, now, note = '') {
    if (!now) drop(last) // or it would stand in the way of the changes before it
    change = { phase: 'preview', undo: last, rows: now?.rows, blocked: [...new Set(now?.rows.filter(r => r.state === 'blocked').map(r => r.why))], expect: now?.seen, note, scroll: 0, seen: false }
  }
  function finish(ok, title, lines, more = {}) { change = { phase: 'result', ok, title, lines: lines.filter(Boolean), scroll: 0, seen: false, ...more } }

  function applyFix() {
    const { id } = change
    let now = null
    // What is on disk now decides, not what was there when the preview opened. Asked once no other mamemop can write.
    const run = executePlan([], { apply: true, label: 'tui', again() { load(); now = proposal(id); return sameProposal(now, change) ? now.actions : null } })
    if (run.moved) { startLoading(); return previewFix(now, T.PREVIEW_CHANGE.moved) }
    const done = run.results.filter(r => r.status === 'applied').length, failed = run.results.length - done, why = [...new Set(run.results.map(r => r.error).filter(Boolean))].map(sentence).join(' ')
    const backupId = run.backupDir && base(run.backupDir)
    if (!done) {
      reload()
      return finish(false, T.RESULT.failed, [why || run.why, backupId && T.PREVIEW_CHANGE.copyIn(tilde(run.backupDir))])
    }
    const { fix } = now
    const last = { id: backupId, path: tilde(run.backupDir), from: { ...place(), id: current()?.id }, title: T.CHANGE[fix.kind].done(done) }
    undo.push(last)
    reload()
    last.to = place()
    finish(true, last.title, [failed && `${T.RESULT.partly(failed)}. ${why}`, T.RESULT.undoHint, change.impact.privateFiles.length && T.RESULT.privateKept], { undo: last })
  }
  function applyUndo(last, expect, quick = false) { // quick: the bean says that it went well, and the list stays in view
    let back, error
    try { back = restoreBackup({ id: last.id, apply: true, expect }) } catch (e) { error = e }
    if (back?.moved) return previewUndo(last, back, T.PREVIEW_CHANGE.moved)
    const lost = error?.code === 'BACKUP_UNUSABLE'
    if (back?.applied || lost) drop(last)
    noQuickUndo() // what was changed before that is no longer what somebody has just done
    if (last.to && Object.keys(last.to).every(k => place()[k] === last.to[k])) ({ kind, drill, focus } = last.from) // back to where it was fixed, when nobody has moved since
    reload(last.from?.id)
    if (lost) return finish(false, T.RESULT.undoImpossible, [T.PREVIEW_CHANGE.undoGone(last.path)])
    if (!back?.applied) return undoFailed(last, back?.why)
    const broken = back.rows.filter(r => r.dangling).map(r => tilde(r.path))
    if (broken.length) return finish(false, T.RESULT.undoneBroken, [T.RESULT.undoneBrokenWhy(broken), T.RESULT.copyStays(last.path)], { undoing: true })
    const edited = back.rows.some(r => r.state === 'spot')
    if (quick && !edited && back.discarded) { change = { phase: 'idle' }; said = 'undone'; return }
    finish(true, edited ? T.RESULT.undoneOnly : T.RESULT.undone, [`${T.PREVIEW_CHANGE.undoes}: ${last.title}.`, back.discarded ? T.RESULT.copyDeleted : T.RESULT.copyKept(last.path)], { undoing: true })
  }

  // ── o: a skill or a group on or off, d: delete a skill ── { toggle: { path, name, who, gone: true for d } or { bulk, name, who }, request, plan: what skill-plan.mjs says, null while it is made }
  const where = () => ({ home: os.homedir(), cwd: state.cwd })
  let stopPlanning = () => {}
  const whoNow = () => tab
  /** What o would ask for: on when it is off in all of these tools, else off. */
  function toggleOf(path, who = whoNow(), gone = false) {
    const k = scoped().skills.find(k => k.path === path), places = placesOf(k, who, gone), agents = [...new Set(places.map(p => p.agent))]
    const names = agents.map(a => places.filter(p => p.agent === a).map(p => p.folder)), shared = [k.name, ...names.flat()].find(n => names.length && names.every(l => l.includes(n)))
    return { action: gone ? 'delete' : agents.some(t => isOn(k, t)) || !agents.length && (who === 'all' ? whoList(gone).slice(1) : [who]).some(t => isOn(k, t)) ? 'off' : 'on', scope: here() ? 'repo' : 'user', who, folder: shared ?? names.flat()[0] ?? k.name, real: fromTilde(k.path) }
  }
  /** The same for a group: always about all of it, whatever is folded. null when o is not for it. */
  function bulkOf({ id, paths }, who = whoNow()) {
    const all = paths.flatMap(p => skillById().get('skill:' + p) ?? [])
    return bulkRequest(id, { who, scope: here() ? 'repo' : 'user', items: all.map(k => ({ name: k.name, real: fromTilde(k.path), here: k.places.all.filter(p => p.scope === (here() ? 'repo' : 'user')).map(p => p.agent), on: tools().filter(t => isOn(k, t)) })) })
  }
  /** The same for an MCP server: one place in one file, whatever page it is on. */
  function serverOf(id) {
    const m = state.mcp.find(m => m.id === id)
    return { action: m.enabled ? 'off' : 'on', agent: m.agent, scope: m.scope, name: m.name, file: fromTilde(m.file), inherited: m.inherited }
  }
  const requestOf = r => r.bulk ? bulkOf(r.bulk) : r.toggle ? toggleOf(r.toggle) : r.server ? serverOf(r.server) : null
  const startServer = id => { const request = serverOf(id); stopPlanning(); stopPlanning = () => {}; change = { phase: 'preview', toggle: { server: id, name: clean(request.name) }, request, plan: planMcp(request, where()), note: '', scroll: 0, seen: false } }
  function previewToggle(toggle, note = '') {
    const { bulk } = toggle, request = bulk ? bulkOf(bulk, toggle.who) : toggleOf(toggle.path, toggle.who, toggle.gone), c = change = { phase: 'preview', toggle, request, plan: null, note, scroll: 0, seen: false }
    stopPlanning(); stopPlanning = () => {}
    if (!bulk && !asksCodex(request, where())) { c.plan = planSkill(request, where()); return }
    const make = bulk ? togglerOf(bulk.id).later : planLater
    stopPlanning = make(request, where(), plan => { if (change === c) { Object.assign(c, { plan, seen: false }); render() } }) // an answer for a preview that is gone is none
  }
  const skillToggle = (path, gone = false) => ({ path, gone, name: clean(scoped().skills.find(k => k.path === path).name), who: whoNow() })
  /** o on one skill. What is asked for is settled here, so moving on while Codex thinks does not change it. */
  function toggleAtOnce(path) {
    const toggle = skillToggle(path), request = toggleOf(path, toggle.who), c = change = { phase: 'working', toggle, request, plan: null, from: { key: listKey(), id: view().row.id, spot: spot() } }
    stopPlanning(); stopPlanning = () => {}
    const go = plan => {
      c.plan = plan
      if (isQuick(plan)) return applyToggle()
      backToRow(c); change = { phase: 'preview', toggle, request, plan, note: '', scroll: 0, seen: false }
    }
    if (!asksCodex(request, where())) return go(planSkill(request, where()))
    stopPlanning = planLater(request, where(), plan => setImmediate(function next() { // keys that are waiting go first, and Esc is only known to be one after a moment
      if (change !== c || leaving) return
      if (decoder.open) return void setTimeout(next, 5)
      go(plan); render()
    }))
  }
  const backToRow = c => { if (c.from) chosen.set(c.from.key, c.from.id) }
  const startBulk = bulk => previewToggle({ bulk, name: bulk.name, who: whoNow() })
  /** y was pressed. Codex is asked once more for the change itself, so that is said on the screen first. */
  function confirmToggle() {
    const c = change
    if (!c.plan.codex) return applyToggle()
    c.applying = true
    setImmediate(() => { if (change === c && !leaving) { applyToggle(); render() } })
  }
  function applyToggle() {
    const c = change, { toggle, request } = c, quick = c.phase === 'working', make = toggle.server ? planMcp : toggle.bulk ? togglerOf(toggle.bulk.id).now : planSkill
    let now = null
    const run = applyChanges(() => (now = make(request, { ...where(), known: c.plan.codex })).ok ? now : null, { expect: c.plan.seen })
    if (!run.ok) backToRow(c)
    if (run.moved) { change = { phase: 'preview', toggle, request, plan: now, note: T.PREVIEW_CHANGE.moved, scroll: 0, seen: false }; return }
    if (!run.ok) { reload(); return finish(false, T.RESULT.failed, [sentence(run.why), run.kept && T.PREVIEW_CHANGE.copyIn(tilde(run.kept))], { toggle }) }
    const last = { id: run.id, path: tilde(run.dir), from: { ...place(), id: quick ? c.from.id : current()?.id }, to: place(), title: toggle.bulk ? T.BULK.done(request.action, now.items.filter(i => i.state === 'change').length, toggle.name) : (toggle.server ? T.MCP_TOGGLE : T.TOGGLE).done(request.action, toggle.name) }
    noQuickUndo(); undo.push(last)
    if (quick || toggle.server) { // the preview has said everything there is to read, so the list comes back with the row as it is now
      last.spot = quick ? c.from.spot : spot(); last.quick = spot() === last.spot
      reload()
      change = { phase: 'idle' }; refreshing = false; said = request.action === 'on' ? 'turnedOn' : 'turnedOff'; resting = 'next'
      return
    }
    reload(last.from.id)
    if (toggle.gone) return finish(true, `${last.title} (${whoText(request)})`, [T.TOGGLE.deletedChats, T.RESULT.undoHint, T.TOGGLE.copyKept(last.path), now.notes.some(n => n.kind === 'private' && !n.maybe) && T.RESULT.privateKept], { undo: last, toggle })
    finish(true, `${last.title} (${whoText(request)})`, [now.changes.some(x => x.via === 'codex-skill') && T.TOGGLE.newChats, T.RESULT.undoHint, now.notes.some(n => n.kind === 'private' && !n.maybe) && T.RESULT.privateKept], { undo: last, toggle })
  }
  const whoText = ({ who, action }) => T.TOGGLE.who(toolsOf(who, action === 'delete').map(agentName))
  const copiesIn = c => c.plan?.ok && c.plan.notes.find(n => n.kind === 'copies')?.places || []
  const pairOf = (c, p) => pairKey(tilde(c.request.real), tilde(p.real))
  /** Paths, each with how its copy compares to the selected one. Without copies: as they are. */
  function withCopies(c, paths) {
    const places = new Map(copiesIn(c).map(p => [p.path, p])), C = T.COPIES, col = Math.min(60, Math.max(0, ...paths.map(sw)))
    return !places.size ? paths : paths.map(path => {
      const p = places.get(path)
      return !p ? path : `${path}${' '.repeat(Math.max(0, col - sw(path)) + 2)}${p.chosen ? C.selected : C[c.verdicts?.get(p.real)] || T.VALUE.checking}`
    })
  }
  /** Does a preview still have to say how the copies compare? Until it has, there is nothing to confirm. */
  const isComparing = c => c.phase === 'preview' && !!c.toggle && copiesIn(c).length > 0 && !c.compared
  /**
   * What the list knows about the copies can be old, so a preview never shows it. Once it is on the screen they are compared, one at a time, so that a key is answered in between.
   * y works REPEAT_MS after the last answer was drawn: one that comes sooner was pressed before anybody could read it.
   */
  function compareAgain(c) {
    if (c.verdicts || !isComparing(c)) return
    c.verdicts = new Map()
    const todo = [...new Map(copiesIn(c).filter(p => !p.chosen).map(p => [p.real, p])).values()], known = new Map()
    const comparable = dir => { if (!known.has(dir)) known.set(dir, isComparable(dir)); return known.get(dir) }
    setImmediate(function next() {
      if (change !== c || leaving) return
      const p = todo.shift()
      if (p) { const says = compareCopies(c.request.real, p.real, comparable); c.verdicts.set(p.real, says); state.copies.set(pairOf(c, p), says); memo.clear() }
      render()
      if (todo.length) return void setImmediate(next)
      setTimeout(() => setImmediate(() => { if (change === c && !leaving) { c.compared = true; render() } }), REPEAT_MS) // keys that are waiting go first
    })
  }
  function serverLines(c, { say, facts, warn, gap }) {
    const P = T.PREVIEW_CHANGE, W = T.TOGGLE, M = T.MCP_TOGGLE, { request, plan } = c, about = [[W.target, [agentName(request.agent)]], [T.FACT.scope, [request.scope === 'repo' ? T.SCOPE.fact(state.project) : M.allProjects]]]
    say(M.title(request.action, c.toggle.name), 'body', true)
    if (!plan.ok) {
      gap(); say(W.cannot, 'body', true); say(sentence(plan.why))
      facts([...about, ...(plan.file ? [[W.inFile, [tilde(plan.file)]]] : [])])
      gap(); say(M.goBack, 'muted')
      return
    }
    const said = x => W.value(x.via === 'json' ? x.path.join('.') : `${x.header.slice(1, -1)}.${x.key}`, x.before, x.after)
    facts([...about, [P.file, [tilde(plan.changes[0].file), ...plan.changes.map(said)]], [P.savedTo, ['~/.mamemop-backups']]])
    gap(); say(M.newChats)
    warn(plan.notes.flatMap(n => n.kind === 'private' ? [P.privateFile(n.file, n.maybe)] : M.note[n.kind] ? [M.note[n.kind](n)] : W.note[n.kind] ? [W.note[n.kind](n)] : []))
  }
  function toggleLines(c, { say, facts, warn, gap }) {
    if (c.toggle.server) return serverLines(c, { say, facts, warn, gap })
    const P = T.PREVIEW_CHANGE, W = T.TOGGLE, { request, plan } = c
    const about = [[W.target, [whoText(request)]], [T.FACT.scope, [scopeName()]]]
    if (c.toggle.bulk) return bulkLines(c, { say, facts, warn, gap, about })
    say(W.title(request.action, c.toggle.name), 'body', true)
    if (!plan || c.applying) { facts(about); gap(); say(plan ? W.applying : W.checking); return }
    if (!plan.ok) {
      gap(); say(W.cannot, 'body', true); say(sentence(plan.why))
      facts([...about, ...(plan.file ? [[W.inFile, [tilde(plan.file)]]] : [])])
      gap(); say(plan.elsewhere ? W.pickScope : plan.turnOff ? W.turnOff : W.pickTab, 'muted')
      return
    }
    if (request.action === 'delete') {
      const gone = plan.changes.filter(x => x.via === 'tree').map(x => tilde(x.from)), files = [...new Set(plan.changes.filter(x => x.file).map(x => x.file))], also = [...new Set(gone.flatMap(toolsReading))].filter(t => !DELETES.includes(t))
      facts([...about, [W.moves, withCopies(c, gone)], ...files.map(f => [P.file, [tilde(f), ...new Set(plan.changes.filter(x => x.file === f).map(x => x.via === 'json' ? W.value(x.path.join('.'), x.before, x.after) : W.noRule))]]), ...(also.length ? [[W.also, [also.map(agentName).join(', ')]]] : []), [P.savedTo, ['~/.mamemop-backups']]])
      return warn(plan.notes.filter(n => n.kind !== 'copies').flatMap(n => n.kind === 'private' ? [P.privateFile(n.file, n.maybe)] : W.note[n.kind] ? [W.note[n.kind](n)] : []))
    }
    const mine = agent => plan.changes.filter(x => x.agent === agent), said = x => x.via === 'json' ? W.value(x.path.join('.'), x.before, x.after) : x.via === 'opencode-rule' ? W.openCodeRule(x.rule, x.after > x.before) : W.rule(tilde(x.skill), x.after)
    facts([...about, ...whoList().slice(1).filter(a => mine(a).length).map(a => [agentName(a), [tilde(mine(a)[0].file), ...mine(a).map(said)]]), ...(copiesIn(c).length ? [[W.copies, withCopies(c, copiesIn(c).map(p => p.path))]] : []), [P.savedTo, ['~/.mamemop-backups']]])
    const far = plan.notes.find(n => n.kind === 'user-file')
    if (far) { gap(); say(W.userFile(far.file), 'good', true) }
    warn(plan.notes.flatMap(n => n.kind === 'private' ? [P.privateFile(n.file, n.maybe)] : W.note[n.kind] ? [W.note[n.kind](n)] : []))
  }
  /** The same for a group: how many change and where, then everything that does not, and at the end every skill that does. */
  function bulkLines(c, { say, facts, warn, gap, about }) {
    const P = T.PREVIEW_CHANGE, W = T.TOGGLE, B = T.BULK, { request: { action }, plan, toggle: { name } } = c, items = plan?.items || [], turned = items.filter(i => i.state === 'change')
    say(turned.length ? B.title(action, turned.length, items.length, name) : B.asks(action, name), 'body', true)
    if (!plan || c.applying) { facts(about); gap(); say(!plan ? B.checking : plan.codex ? W.applying : B.checking); return }
    const why = new Map(), left = [], already = count(items, i => i.state === 'already'), nowhere = items.filter(i => i.state === 'skipped' && !i.why)
    for (const i of items) if (i.why) why.set(i.why, [...(why.get(i.why) || []), i.name])
    if (already) left.push(B.already(action, already))
    if (nowhere.length) left.push(B.notHere(nowhere.map(i => i.name)))
    for (const [text, names] of why) left.push(B.stays(names, sentence(text)))
    if (!plan.ok) {
      gap(); say(W.cannot, 'body', true); say(sentence(plan.why))
      facts([...about, ...(plan.file ? [[W.inFile, [tilde(plan.file)]]] : [])])
      if (left.length) { gap(); left.forEach(text => say(text)) }
      gap(); say(plan.elsewhere ? W.pickScope : W.pickTab, 'muted')
      return
    }
    const fileOf = agent => tilde(plan.changes.find(x => x.agent === agent).file)
    facts([...about, ...whoList().slice(1).map(a => [a, count(turned, i => i.agents.includes(a))]).filter(([, n]) => n).map(([a, n]) => [agentName(a), [B.file(fileOf(a), n)]]), [P.savedTo, [B.copy('~/.mamemop-backups')]]])
    const far = plan.notes.find(n => n.kind === 'user-file'), others = action === 'off' ? tools().filter(t => turned.some(i => { const k = skillById().get('skill:' + tilde(i.real)); return k && !i.agents.includes(t) && isOn(k, t) }) && !(t === 'opencode' && plan.notes.some(n => n.kind === 'opencode-project'))) : []
    if (far) { gap(); say(W.userFile(far.file), 'good', true) }
    warn([...left, ...(others.length ? [B.staysOn(others.map(agentName))] : []), ...plan.notes.flatMap(n => n.kind === 'private' ? [P.privateFile(n.file, n.maybe)] : B.note[n.kind] ? [B.note[n.kind](n)] : [])])
    facts([[B.skills, [turned.map(i => i.name).join(', ')]]])
  }
  /** Once, right after the first screen: a mamemop that was stopped in the middle of a change left a record of it. */
  function putBackUnfinished() {
    const found = attempt(recoverUnfinished) || []
    if (!found.length) return
    const stuck = found.filter(r => !r.ok), back = found.filter(r => r.ok)
    load()
    finish(!stuck.length, stuck.length ? T.RESULT.notRecovered : T.RESULT.recovered, [...stuck.flatMap(r => [sentence(r.why), T.RESULT.notRecoveredWhy(tilde(r.dir))]), ...back.map(r => T.RESULT.recoveredWhy(r.label))], { undoing: true })
    render()
  }
  /** What a preview or a result says, as rows of [[x, text, colour, bold]]. */
  function changeLines(w) {
    const P = T.PREVIEW_CHANGE, c = change, out = [], gap = () => out.push([])
    const say = (text, ink = 'body', bold = false) => out.push(...wrap(clean(text), Math.min(w, 96)).map(l => [[0, l, ink, bold]]))
    const facts = list => { const all = list.flatMap(([k, values]) => values.map((v, i) => [i ? '' : k, v])), col = Math.max(...all.map(f => sw(f[0]))) + 3; gap(); for (const [k, v] of all) wrap(clean(v), w - col).forEach((l, i) => out.push([[0, i ? '' : k, 'muted'], [col, l, 'body']])) }
    const warn = list => { if (list.length) { gap(); say(P.checkFirst, 'body', true); for (const text of list) say(text) } }
    if (c.phase === 'result') {
      say(c.title, 'body', true)
      for (const text of c.lines) { gap(); say(text) }
      if (c.undo) facts([[P.savedTo, [c.undo.path]]])
      return out
    }
    say(c.undo ? P.undoHeading : P.heading, 'good', true)
    gap()
    if (c.note) { say(c.note, 'body', true); gap() }
    if (c.toggle) { toggleLines(c, { say, facts, warn, gap }); return out }
    if (c.undo) {
      if (!c.rows) { say(P.undoGone(c.undo.path), 'body', true); return out }
      if (c.blocked.length) {
        say(P.undoBlocked, 'body', true)
        for (const why of c.blocked) { gap(); say(sentence(why)) }
        facts([[P.undoes, [c.undo.title]], [P.savedTo, [c.undo.path]]])
        return out
      }
      say(P.undoTitle, 'body', true); say(c.rows.some(r => r.changed) ? P.undoOnly : P.undoEffect)
      facts([[P.undoes, [c.undo.title]], [P.restores, c.rows.map(r => tilde(r.path))]])
      warn(c.rows.filter(r => r.changed).map(r => P.editedSince(tilde(r.path))))
      return out
    }
    if (!c.actions.length) { say(P.nothing, 'body', true); say(P.nothingWhy); return out }
    const kind = c.fix.kind, words = T.CHANGE[kind], targets = c.actions.map(nameOf), left = c.fix.total - targets.length
    const file = { 'dead-project': state.codexConfigFile, 'disabled-plugin': '~/.claude/settings.json' }[kind]
    const reads = { 'missing-link': ['claude-code'], 'disabled-plugin': ['claude-code'], 'broken-symlink': [...new Set(targets.flatMap(toolsReading))] }[kind] || ['codex']
    say(words.title(targets.length), 'body', true); say(words.effect)
    facts([[words.items, targets], ...(file ? [[P.file, [file]]] : []), [P.tools, [reads.map(agentName).join(', ')]], [P.savedTo, ['~/.mamemop-backups']]])
    warn([
      ...c.impact.folders.map(f => [f, [f.hasRemote === false && P.noCopy, f.changed && P.unsaved(f.changed), f.commits && f.hasRemote && P.notSent(f.commits), [f.hasRemote, f.changed, f.commits].includes(null) && P.unknown].filter(Boolean)])
        .filter(([, all]) => all.length).map(([f, all]) => P.folder(f.path, all.join(', '))),
      ...c.impact.privateFiles.map(P.privateFile),
      ...(left > 0 ? [P.left(left)] : []),
    ])
    return out
  }
  const confirmable = () => change.phase === 'preview' && !!(change.toggle ? change.plan?.ok && !change.applying && !isComparing(change) : change.undo ? change.rows && !change.blocked.length : change.actions.length)

  // ---- files ----
  const previews = new Map() // what was read from files, and what was made of it, until the next refresh
  function once(key, make) {
    if (!previews.has(key)) previews.set(key, make())
    return previews.get(key)
  }
  function parseFile(key) { // path[#jsonKey[:highlightedName]]
    const m = /^(.*?)(?:#([A-Za-z_]+)(?::(.+))?)?$/.exec(key)
    return { path: m[1], focus: m[2] || null, mark: m[3] || null }
  }
  const readable = path => once(`is ${path}`, () => { try { return fs.statSync(fromTilde(path)).isFile() } catch { return false } })
  const preview = (id, maxLines = 400) => once(`${maxLines} ${id}`, () => { // lazy; ALWAYS through the redaction gate
    const { path, focus } = parseFile(id.slice('file:'.length))
    return safeReadPreview(path, { maxLines, jsonFocusKey: focus })
  })
  /** The file a hook runs, from the redacted text of the settings that start it. null when they do not name one. */
  const scriptOf = h => once(`script ${h.id}`, () => {
    const found = findScript(preview(`file:${h.file}${hooksPart(h)}`, Infinity), h.event, h.script)
    return found && tilde(found.replace(/^\$(?:\{HOME(?::?-)?\}|HOME)(?=\/)/, '~').replace(/^\$(?:\{CLAUDE_PROJECT_DIR\}|CLAUDE_PROJECT_DIR)(?=\/)/, () => state.project.path))
  })

  // ---- where you are ----
  let tab = 'all', kind = 'mac' // the open tab, and the key of the selected row of the first column
  let drill = null // the tool whose part of Chat Memory is open in the second column
  let focus = 0 // the column you move in: 0 is the kinds, 1 is the items
  let find = null // the search: { q, all: over every kind of the tab, from: the column it was started in }
  let typing = false
  let reader = null // the file that is open over the columns: { id, scroll, ... }
  const chosen = new Map(), scrolls = new Map() // list -> the id of its selected item, and its first line on the screen
  const place = () => ({ tab, kind, drill, focus })
  const kindNow = () => { const all = itemsOf(kinds(tab)); return all.find(k => k.key === kind) || all[0] }
  const listKey = () => `${tab}:${find?.all ? '' : drill ? `memory/${drill}` : kind}${find ? '?' : ''}`
  /** Loading in the background, a refresh or a fix can take away what was selected. */
  function settle() {
    const now = kindNow()
    if (now.key !== kind) { kind = now.key; focus = 0; drill = null; if (find && !find.all) { find = null; typing = false } }
    if (!now.list && !find) { focus = 0; drill = null }
  }
  const query = () => (find?.q || '').trim().toLowerCase()
  const allNow = () => find?.all ? everything(tab) : kindNow().list ? page(tab, drill ? `memory/${drill}` : kind).rows : []
  /** all: every row there is, with every group open. rows: the ones to show. A search shows what it finds without groups, so that nothing it finds is folded away. */
  function rowsNow() {
    const list = allNow(), all = foldRows(list, () => true), q = query(), rows = []
    if (!q) return { all, rows: find?.all ? [] : foldRows(list, isOpen) }
    let head = null
    for (const r of list) {
      if (r.head) head = r
      else if (r.id && hit(r, q)) { if (head) rows.push(...(rows.length ? [GAP] : []), head); head = null; rows.push(r) }
    }
    return { all, rows }
  }
  /** Where else a search without matches has some, as lines. Through hit() like the list itself, so a hidden value is not found there either. */
  function elsewhere() {
    const q = query(), now = scope
    const line = (where, at, rows) => { scope = at; try { const n = count(itemsOf(rows()), r => hit(r, q)); return n ? [T.LABEL.matchesIn(n, where)] : [] } finally { scope = now } }
    const L = T.LABEL, near = [...(tab !== 'all' ? line(L.all, now, () => everything('all')) : []), ...(here() ? line(T.SCOPE.mac, 'global', allNow) : [])] // what Tab and what p would lead to
    return near.length || !here() ? near : line(L.allOnMac, 'global', () => everything('all'))
  }
  /** The row that shows an item: its own, or that of its group while that is folded. */
  const shownAs = (id, all, items) => items.some(r => r.id === id) ? id : all.find(r => r.id === id)?.group?.id
  /** Opens the group of an item that is about to be selected. */
  function reveal(id) { const r = allNow().find(r => r.id === id); if (r?.group) setOpen(r.group, true) }
  function view() {
    settle()
    const { all, rows } = rowsNow(), items = itemsOf(rows), key = listKey(), at = items.findIndex(r => r.id === shownAs(chosen.get(key), all, items))
    if (!chosen.has(key) && items.length) chosen.set(key, items[0].id) // tracked by id: background loading reorders rows under the cursor
    return { all, rows, items, at: Math.max(0, at), row: items[Math.max(0, at)] || null }
  }
  /** What the third column is about. */
  const current = () => { const { row: r } = view(), k = kindNow(); return find || k.list ? r : k.item }
  const fixable = r => !!(r?.fix && canStart() && fixFor(r.fix))
  const canFix = () => { const r = current(); return (focus === 1 || !kindNow().list) && fixable(r) }
  const canToggle = () => focus === 1 && canStart() && !!(current() && requestOf(current()))
  const canDelete = () => focus === 1 && canStart() && !!current()?.gone

  // ---- rendering ----
  let theme = startTheme(wanted)
  let said = null // what just happened, until the next key: 'theme', 'fresh', 'turnedOn', 'turnedOff' or 'undone'
  let resting = false // whether o does nothing, because it has just changed something. 'next': its time starts with the next frame
  let rested = null
  /** o works again after REPEAT_MS without one. Those that came while something else kept this busy are read first, which is what setImmediate waits for. */
  function rest() {
    const mine = rested = {}
    resting = 'timed'
    setTimeout(() => setImmediate(() => { if (mine === rested) { resting = false; if (stateFd) render() } }), REPEAT_MS) // drawn again only to tell a test
  }
  let refreshing = false // r was pressed, and not everything has answered yet
  let ambiguous = 2 // cells the terminal gives to a character like "─": 2 is safe until it has answered WIDTH_PROBE
  const asked = startBackground(background)
  let mode = asked === 'auto' ? 'dark' : asked, images = false, cell = null // what the terminal has told: its background, whether it can show images, and how many pixels a cell has
  const size = () => ({ cols: process.stdout.columns || MIN_COLS, rows: process.stdout.rows || MIN_ROWS }) // a terminal that does not say must not be stuck on the notice
  const tooSmall = ({ cols, rows } = size()) => cols < MIN_COLS || rows < MIN_ROWS
  const clamp = (least, n, most) => Math.max(least, Math.min(n, most))
  function widths() { // one set for each size of the terminal, never for a screen
    const { cols } = size(), kinds = clamp(25, Math.floor(cols * 0.18), 28), items = clamp(35, Math.floor(cols * 0.32), 52)
    return { kinds, items, detail: cols - kinds - items }
  }
  const PAD = 3, VALUE = 13 // blanks beside the words of the third column, and where its values start
  const TOP = 3 // the first row of a list
  let frameNo = 0, taken = 0, lastPage = 10 // taken: how many keys and answers of the terminal were handled, so that a test can tell the frame after one of them from a frame that something in the background drew. lastPage: how far PageUp and PageDown go
  const BEAN_X = 2, BEAN_W = 10 // where the bean starts, and cells from the left of the bean to what it says. In no terminal is the picture wider

  /** What the bean says now: { mood, icon, words: [first words, the rest] }. */
  function speech() {
    const S = T.SPEECH, phase = change.phase, say = (words, icon = null, mood = 'tidy') => ({ words, icon, mood })
    if (phase === 'working') return say(S.waiting(T.LABEL.askingCodex))
    if (refreshing) return say(S.waiting(pending() || T.LABEL.checkingFolders))
    if (said === 'theme') return say(S.theme(themeTitle(theme), THEMES.indexOf(theme) + 1, THEMES.length))
    if (phase === 'idle' && ['turnedOn', 'turnedOff', 'undone'].includes(said)) return say(S[said])
    if (phase === 'help') return say(S.help)
    if (phase === 'preview' && change.toggle) return !change.plan || change.applying ? say(S.waiting(change.toggle.bulk && !change.plan?.codex ? T.LABEL.checkingSkills : T.LABEL.checkingCodex)) : isComparing(change) ? say(S.waiting(T.LABEL.checkingSkills)) : change.plan.ok ? say(S.preview) : say(S.cannot, null, 'attention')
    if (phase === 'preview') return change.undo ? say(S.undoPreview) : say(S.preview)
    if (phase === 'result') return !change.ok ? say(S.failed, null, 'attention') : say(change.undo ? S.fixed : S.undone)
    if (reader) return say(preview(reader.id).redactedCount ? S.hiddenFile : S.file)
    if (said === 'fresh') return say(state.codexFailed ? S.almostFresh : S.fresh)
    const r = current(), k = kindNow()
    if (find && !find.q.trim()) return say(S.search)
    if (!r) return say(S.noMatch)
    if (!find && k.key === 'mac') {
      const { keys, check } = totals(), wait = pending()
      return keys ? say(S.secrets(keys), 'secret', 'secret') : check ? say(S.checks(check), 'attention', 'attention') : wait ? say(S.waiting(wait)) : say(S.tidy(here()), 'tidy') // it is not all tidy before everything was looked at
    }
    if (!find && k.key === 'worktrees' && state.loading.worktrees && !k.list) return say(S.waiting(T.LABEL.checkingFolders))
    if (r.mark) return say(S[r.mark], r.mark, r.mark)
    if (r.fold) return say(S.group(r.fold.count))
    if (r.state === 'off') return say(S.off, 'off')
    if (r.unset) return say(S.unset, 'off')
    return say(S.fine, r.state)
  }

  /**
   * One screen: { back: the background of every cell, pieces: [{ row, x, t, ink, bold }], bean: { mood, x, y } or null, info: what the tests are told }.
   * A piece has the background of the cell it starts in.
   */
  function draw() {
    const { cols, rows } = size(), C = surfaces(tab, theme, mode), W = widths(), small = tooSmall({ cols, rows }), phase = change.phase, covered = !['idle', 'working'].includes(phase), ascii = !utf8
    const v = view(), k = kindNow(), split = !!(find || k.list) // split: there is a second column
    const back = Array.from({ length: rows }, () => Array(cols).fill(C.bg)), pieces = []
    const info = { theme, set, ascii, cols, rows, ambiguous, measured, background: mode, images, cell, scope, small, mode: 'columns', phase, widths: W, tab, kind, focus, split, page: focus || find ? listKey() : `${tab}:`, sel: focus || find ? v.row?.id || null : k.id, item: v.row?.id || null, index: 0, items: 0, filter: find ? find.q : null, typing, icons: [], tabs: [], kinds: [], list: [], heads: [], facts: [], foot: [], area: null, speech: null, detail: null, density: 0, position: '', summary: null, title: '', ready: !refreshing && !Object.values(state.loading).some(Boolean) && phase !== 'working' && !(phase === 'preview' && change.toggle && (!change.plan || change.applying || isComparing(change))), settled: !resting }
    const fill = (x, y, w, h, c) => { for (let r = Math.max(0, y); r < Math.min(rows, y + h); r++) back[r].fill(c, Math.max(0, x), Math.min(cols, x + w)) }
    const put = (row, x, t, ink = 'body', bold = false) => { if (row >= 0 && row < rows && x < cols && t) pieces.push({ row, x, t, ink: C[ink] || ink, bold }) }
    /** Words, cut to w cells. Gives the cell after them. raw: lines of a file, which the gate has already cleaned. */
    const words = (row, x, w, t, ink = 'body', bold = false, raw = false) => { t = raw ? plain(String(t ?? '')) : clean(t); if (w <= 0 || !t) return x; t = cut(t, w); put(row, x, t, ink, bold); return x + sw(t) }
    const atRight = (row, end, t, ink = 'muted', bold = false) => { const x = end - shownWidth(t); put(row, x, t, ink, bold); return x }
    /** The cells these words really take, for what must end in one column. sw() keeps two for a character that some terminals draw one cell wide. */
    const shownWidth = t => ambiguous === 1 ? [...seg.segment(t)].reduce((n, { segment: g }) => n + (g.length === 1 && inR(AMBIG, g.codePointAt(0)) ? 1 : gw(g)), 0) : sw(t)
    /** A symbol in its slot of 3 cells. Gives where its words start, which is the same when there is none. */
    const icon = (row, x, name, ink = null) => {
      const s = name && symbol(name, set)
      if (s?.t) { put(row, x, s.t + ' ', ink || s.role, set !== 'nerd' && name in { secret: 1, attention: 1 }); info.icons.push({ name, row, x, plain: !!ink }) }
      return x + SLOT
    }
    /** A share of the biggest as beans, and its size after them. */
    const measure = (row, x, share, text) => {
      const { n, step } = meter(set, ambiguous), full = clamp(1, Math.round(share * n), n) // never empty, so a small share is still seen
      for (let i = 0; i < n; i++) { const s = symbol(i < full ? 'bean' : 'off', set); put(row, x + i * step, ascii && i >= full ? '-' : s.t + (set === 'nerd' ? ' ' : ''), s.role) } // each at its own place, since terminals disagree about how wide it is
      info.icons.push({ name: 'meter', row, x, full, n, step })
      atRight(row, x + n * step + 1 + 7, clean(text).replace(/ bytes?$/, ' B')) // 7 cells, up to '99.9 KB'
    }
    const keyText = t => utf8 ? t : ({ '↑↓': 'Up/Down', '↑': 'Up', '↓': 'Down', '←': 'Left', '→': 'Right' })[t] || t
    const keyWidth = t => /^[↑↓←→]+$/.test(t) && utf8 ? (ambiguous === 2 ? 2 * t.length : t.length + 1) : keyText(t).length + 1 // the blank after it included
    /** The keys that do something here. ? and q always stand at the right end; the others move closer together when there are many. */
    function footer(keys) {
      const F = T.FOOTER, wide = ([t, label]) => keyWidth(t) + F[label].length, total = (l, gap) => l.reduce((n, k) => n + wide(k) + gap, -gap)
      const isFixed = k => !small && ['?', 'q'].includes(k[0]), fixed = keys.filter(isFixed), rest = keys.filter(k => !isFixed(k)), from = fixed.length ? cols - 2 - total(fixed, 3) : cols
      const lay = (l, x, gap, end) => { for (const [t, label] of l) {
        const w = wide([t, label])
        if (x + w > end) { info.footCut = true; break }
        put(rows - 1, x, keyText(t), 'body', true); put(rows - 1, x + keyWidth(t), F[label], 'muted')
        info.foot.push({ key: t, label: F[label], x, w }); x += w + gap
      } }
      const gap = [3, 2, 1].find(g => 2 + total(rest, g) + g <= from) ?? 1
      lay(rest, 2, gap, from - 1); lay(fixed, from, 3, cols)
    }
    // The bean is at the bottom left: below the kinds, or below what takes the whole width. Its picture is in the same cells on both, so it never moves.
    const wide = covered || !!reader, kindRows = kinds(tab).length, room = rows - 2 - TOP, FULL = rows >= 30 ? 7 : 6, WORDS = 3 // FULL: 3 rows of words, 3 for the picture, and a blank one when there is room
    const areaH = wide ? rows >= 30 ? 5 : 3 : kindRows <= room - FULL ? FULL : WORDS, areaY = rows - 2 - areaH // where the kinds need the rows of the picture, only the words stay
    const floor = wide ? areaY - TOP : room // rows for the third column, or for what takes the whole width
    const halves = utf8 && ambiguous === 1 // where a half block takes two cells it would run into its neighbours, so there everything stays whole
    let bean = null

    if (small) notice()
    else {
      top()
      if (covered) { whole(); phase === 'help' ? help() : dialog() }
      else if (reader) { whole(); file() }
      else columns()
      band()
      speak()
    }
    return { back, pieces, bean, info }

    /** Half of the cells of a row in colour c, the 'top' or the 'bottom' one. The other half keeps its background. Where words are (or beside them) nothing is drawn. */
    function half(row, x, w, c, side) {
      const said = pieces.filter(p => p.row === row && !/^[▀▄]/.test(p.t)).map(p => [p.x - 1, p.x + sw(p.t) + 1])
      for (const run of halfRuns(back[row], x, w, c => said.some(([a, b]) => c >= a && c < b))) put(row, run.x, (side === 'top' ? '▀' : '▄').repeat(run.n), c)
    }
    /** Below the tabs: the upper half in the colour of the open one, the lower half as what is below it. */
    function band() {
      if (!halves) return fill(0, 1, cols, 1, C.tab.bg)
      back[1] = [...back[2]]; half(1, 0, cols, C.tab.bg, 'top')
    }

    // The tabs, and at the right end what this is and where it looks.
    function top() {
      let x = 1
      for (const id of ['all', ...tools()]) {
        const own = findings().filter(f => f.tools.includes(id)), name = id === 'all' ? T.LABEL.all : agentName(id), open = id === tab, w = sw(name) + 2 + (own.length ? SLOT : 0)
        fill(x, 0, w, 1, open ? C.tab.bg : C.kinds)
        if (own.length) icon(0, x + 1, strongest(own), open ? C.tab.fg : null)
        put(0, x + 1 + (own.length ? SLOT : 0), name, open ? C.tab.fg : 'body', open)
        info.tabs.push({ id, x, w, open, mark: strongest(own) }); x += w + 1
      }
      const free = cols - 2 - x - 1, app = T.APP_NAME, whole = clean(scopeName()), named = app.length + 2 + sw(whole) <= free, name = named ? whole : cut(whole, free)
      const from = atRight(0, cols - 2, name)
      info.scopeText = name
      if (!named) return
      const at = from - app.length - 2
      put(0, at, app.slice(0, 4), 'good', true); put(0, at + 4, app.slice(4), 'body', true)
      if (at - SLOT > x) icon(0, at - SLOT, 'brand')
    }
    function whole() { fill(0, 2, cols, rows - 4, C.detail); info.detail = { x: 0, y: 2, w: cols, h: areaY - 2 } }

    function columns() {
      const itemX = W.kinds, detailX = split ? W.kinds + W.items : W.kinds
      fill(0, 2, W.kinds, rows - 4, C.kinds)
      if (split) fill(itemX, 2, W.items, rows - 4, C.items)
      fill(detailX, 2, cols - detailX, rows - 4, C.detail)
      info.detail = { x: detailX, y: 2, w: cols - detailX, h: rows - 4 }
      kindList(room - areaH)
      if (split) itemList(itemX, room)
      const r = current(), x = detailX + PAD, w = cols - detailX - PAD * 2
      if (r) detail(r, x, w)
      else if (query()) elsewhere().forEach((t, i) => words(TOP + i, x, w, t, 'muted')) // that hidden values are never searched, the bean says
      else words(TOP, x, w, find ? T.LABEL.typeToSearch : here() ? T.SCOPE.emptyHere : T.SCOPE.emptyMac, 'muted')
      lastPage = focus ? Math.max(1, Math.floor(room / Math.max(1, info.density)) - 1) : 10
      footer(phase === 'working' ? [...(v.items.length > 1 ? [['↑↓', 'move']] : []), ['Esc', 'cancel'], ['q', 'quit']] : typing ? [['Type', 'toSearch'], ...(v.items.length ? [['Enter', 'done']] : []), ['Esc', 'clear']] : [
        ...(find ? [['Esc', 'clear']] : focus ? [['←', drill ? 'back' : 'column']] : k.list ? [['→', 'column']] : k.item.read ? [['Enter', 'read']] : []),
        ...(!focus || v.items.length > 1 ? [['↑↓', 'move']] : []),
        ...(focus && r?.fold ? [['Enter', isOpen(r.fold) ? 'fold' : 'unfold']] : focus && r?.go ? [['Enter', 'open']] : focus && r?.read ? [['Enter', 'read']] : []),
        ...(canFix() ? [['f', 'fix']] : []), ...(canToggle() ? [['o', requestOf(current()).action === 'on' ? 'turnOn' : 'turnOff']] : []), ...(canDelete() ? [['d', 'delete']] : []), ...(undo.length && canStart() ? [['u', 'undo']] : []),
        ...(tools().length ? [['Tab', 'agent']] : []), ['/', tab === 'all' && (find ? find.all : !focus) ? 'searchAll' : 'search'], ['?', 'keys'], ['q', 'quit'],
      ])
    }
    /** The selected row takes the colour of the column it leads to. The column you move in has a mark at its left edge. */
    function select(x, y, w, h, c, active) { fill(x, y, w, h, c); if (active) { fill(x, y, 1, h, C.mark); info.cursor = { x, y, h } } }
    function kindList(room) {
      const all = kinds(tab), at = all.indexOf(k), end = W.kinds - 2, start = at <= 2 ? 0 : clamp(0, at - room + 2, Math.max(0, all.length - room))
      if (all.length > room) atRight(rows - 2, end, info.kindPosition = T.LABEL.position(itemsOf(all).indexOf(k) + 1, itemsOf(all).length))
      all.slice(start, start + room).forEach((r, i) => {
        const y = TOP + i
        if (r.head) { words(y, 2, end - 2, r.head, 'muted'); return void info.heads.push({ row: y, x: 2, text: r.head }) }
        if (!r.id) return
        const on = r === k && !find?.all, count = r.count, x = icon(y, 2, r.mark)
        if (on) select(0, y, W.kinds, 1, split ? C.items : C.detail, !focus && !find)
        words(y, x, end - x - (count ? sw(count) + 1 : 0), r.name, r.dim && !on ? 'muted' : 'body', on)
        if (count) atRight(y, end, count, 'muted', on)
        info.kinds.push({ row: y, id: r.id, key: r.key, name: r.name, count, mark: r.mark, dim: r.dim, on, nameX: x })
      })
    }
    /** What is known about an item, below its name. A sprout already says "on", so there the word gives way to how far it reaches: what Scope says beside it, where only being global goes without saying. */
    function belowName(r) {
      const facts = r.facts.split(DOT), at = facts[0] === r.tool ? 1 : 0
      if (r.mark || r.state !== 'on' || facts[at] !== T.TAG.on) return r.facts
      const more = facts.slice(at + 1).map(f => f === T.MCP.differs ? T.MCP.setupsDiffer : f), own = cached(r.view, () => r.view().some(b => b.facts?.some(f => f[0] === T.FACT.scope)))
      return join(...facts.slice(0, at), ...(more.length && !(own && more.length === 1 && more[0] === projectName()) ? more : [!own ? '' : r.globalToo ? T.TAG.alsoProject : T.TAG.onlyProject]))
    }
    function itemList(x, room) {
      const end = x + W.items - 2, nameX = x + 2 + SLOT, w = end - nameX, all = v.all.filter(r => !r.gap), list = v.rows.filter(r => !r.gap)
      if (find) {
        const label = (tab !== 'all' ? T.LABEL.searchIn(agentName(tab)) : find.all ? T.LABEL.searchAll : T.LABEL.search) + ': ', n = find.q.trim() ? String(v.items.length) : '', from = words(2, x + 2, w, label.trim(), 'muted') + 1, space = end - from - 1 - (n ? n.length + 2 : 0)
        let q = plain(find.q)
        if (sw(q) > space) { const all = [...seg.segment(q)].map(s => s.segment); while (all.length && sw(ELL + all.join('')) > space) all.shift(); q = ELL + all.join('') } // the end is what is being typed
        put(2, from, q, 'body', true); if (typing) put(2, from + sw(q), '_', 'muted'); if (n) atRight(2, end, n)
      } else if (drill) { put(2, x + 2, keyText('←')[0], 'muted'); words(2, words(2, nameX, w, T.CATEGORY.memory, 'muted') + 2, w, agentName(drill), 'body', true) }
      info.items = v.items.length; info.index = v.at
      if (!list.length) return words(TOP, x + 2, end - x - 2, find?.q.trim() ? T.LABEL.noMatch(plain(find.q)) : find ? '' : T.LABEL.empty, 'muted')
      const h = info.density = all.length * 3 <= room ? 3 : all.length * 2 <= room ? 2 : 1 // from the whole list, so that no row changes its height during a search
      const airy = h === 2 || h === 1 && list.length + count(list, (r, i) => i && r.head) <= room // a blank before each heading: in a list of single lines only when all of it still fits
      const heights = list.map((r, i) => r.head ? h === 3 || airy && i ? 2 : 1 : r.id ? h : h === 3 && !list[i + 1]?.say ? 2 : 1), tops = [] // among items of 3 rows a line of words, such as "None", has a blank below it too
      const total = heights.reduce((sum, n) => { tops.push(sum); return sum + n }, 0), at = Math.max(0, list.indexOf(v.row)), key = listKey()
      const first = at && list[at - 1].head ? tops[at - 1] : tops[at], last = tops[at] + h + (at < list.length - 1 && total > room ? 1 : 0)
      let start = Math.min(scrolls.get(key) || 0, first)
      if (last > start + room) start = last - room
      scrolls.set(key, start = clamp(0, start, Math.max(0, total - room)))
      if (total > room) atRight(rows - 2, end, info.position = T.LABEL.position(v.at + 1, v.items.length))
      // One line has room for the name only. What stands at its right end: a size, and what tells it from another row with the same name.
      const twins = new Set(), names = new Set()
      let group = 0
      for (const r of all) { if (r.head) group++; else if (r.id) { const key = `${group} ${r.name} ${r.tool || ''}`; names.has(key) ? twins.add(key) : names.add(key); r.twin = key } }
      const hint = r => {
        if (r.size) return r.size[0]
        if (r.fold) return r.facts
        if (r.copies && sw(r.name) + sw(r.copies) + 4 <= w) return r.copies
        const tool = find?.all && tab === 'all' ? r.tool || '' : '', own = !twins.has(r.twin) ? '' : r.apart || r.facts.split(' · ').filter(p => ![T.TAG.on, T.TAG.off, T.MCP.differs, r.tool].includes(p)).join(' · '), room = w - sw(r.name) - 2
        return [own, own && ELL + [...own].slice(-Math.max(1, room - 2)).join(''), tool].find((t, i) => t && sw(t) <= room && (i !== 1 || room >= 8)) || ''
      }
      let onRow = null
      list.forEach((r, i) => {
        const y = TOP + tops[i] - start, two = h > 1 && y + 1 < TOP + room
        if (y < TOP || y >= TOP + room) return
        if (r.head) { const line = y + (airy && i ? 1 : 0); if (line >= TOP + room) return; words(line, x + 2, end - x - 2, r.head, 'muted'); return void info.heads.push({ row: line, x: x + 2, text: r.head }) }
        if (r.say) return void words(y, nameX, w, r.say, 'muted')
        const on = r === v.row, sub = join(r.note, belowName(r)), right = h > 1 ? '' : hint(r), sign = r.mark || (r.fold ? isOpen(r.fold) ? 'open' : 'closed' : r.state), into = r.group && !query() ? 2 : 0 // what is in a group stands a little further in, in the column of the names
        if (on) { select(x, y, W.items, two ? 2 : 1, C.detail, focus === 1); onRow = y }
        icon(y, x + 2, sign)
        words(y, nameX + into, w - into - (right ? sw(right) + 2 : 0), r.name, r.dim && !on ? 'muted' : 'body', on)
        if (right) atRight(y, end, right, 'muted', on)
        if (two) r.size ? measure(y + 1, nameX, r.size[1], r.size[0]) : words(y + 1, nameX + into, w - into, sub, 'muted', on)
        info.list.push({ row: y, id: r.id, name: r.name, facts: r.size ? r.size[0] : r.facts, below: two && !r.size ? sub : '', note: r.note, mark: r.mark, state: r.fold ? isOpen(r.fold) ? 'open' : 'closed' : r.state, group: r.fold?.id || r.group?.id || null, into, dim: !!r.dim, on, right, nameX, h: two ? 2 : 1 })
      })
      if (halves && h === 3 && onRow != null) for (const [row, side] of [[onRow - 1, 'bottom'], [onRow + 2, 'top']]) { // half a row more above and below it, in the blank rows around it
        half(row, x + 1, W.items - 1, C.detail, side); half(row, x, 1, focus === 1 ? C.mark : C.detail, side)
      }
    }

    /** What is known about an item, in two groups: what it is, and from Scope on where it is. */
    function inTwo(b) {
      const at = b.facts ? b.facts.findIndex(f => f[0] === T.FACT.scope) : -1
      return at > 1 ? [{ ...b, facts: b.facts.slice(0, at) }, { ...b, facts: b.facts.slice(at) }] : [b]
    }
    /** The third column: the name, why it is worth a look, what is known, what is in it, and what you can do. When there is little room the blanks go first, then the ends of the lists, then whole lists, then the ends of long texts. */
    function detail(r, x, full) {
      const w = Math.min(full, 96), view = r.view().flatMap(inTwo).filter(b => !b.facts || b.facts.length), todo = (r.todo?.() || []).flatMap(t => wrap(clean(t), w))
      const title = r.title || r.name, col = Math.max(VALUE, ...view.flatMap(b => b.facts || []).map(f => sw(clean(f[0])) + 2)) // one column for the values of an item, further right when one of its labels is long
      info.title = title
      const line = (...parts) => parts // [cells from the left, words, colour, bold, { icon } or { badge } or { share }]
      const cutAt = (all, n, w) => all.length <= n ? all : [...all.slice(0, n - 1), sw(all[n - 1] + ELL) <= w ? all[n - 1] + ELL : cut(all[n - 1] + ELL, w)]
      function build(most, each) { // most: lines of a description. each: lines of one value
        const out = [], names = cutAt(wrap(clean(title), w), 2, w).map(l => line([0, l, 'body', true]))
        const [first, ...rest] = view[0]?.badges ? view : [null, ...view]
        if (first) {
          let bx = names.length === 1 ? sw(names[0][0][1]) + 2 : 0
          const all = first.badges.map(g => ({ g, w: sw(badgeText(g)) + 2 }))
          if (names.length > 1 || bx + all.reduce((n, b) => n + b.w + 1, -1) > w) { names.push(line()); bx = 0 }
          for (const { g, w: bw } of all) { if (bx && bx + bw > w) { names.push(line()); bx = 0 } names.at(-1).push([bx, badgeText(g), null, false, { badge: g }]); bx += bw + 1 }
        }
        out.push({ lines: names })
        for (const b of rest) {
          if (b.alert) out.push({ near: true, lines: [line([0, '', null, false, { icon: b.alert }], [SLOT, cut(clean(b.say), w - SLOT), symbol(b.alert, set).role, true]), ...wrap(clean(b.why), w - SLOT).map(l => line([SLOT, l]))] })
          else if (b.text) {
            const text = clean(b.text), lines = b.most ? summarize(text, w, Math.min(b.most, most)) : wrap(text, w)
            if (b.description) info.summary = { full: text, lines, w, most: Math.min(b.most, most) }
            out.push({ lines: lines.map(l => line([0, l, b.quiet ? 'muted' : 'body'])) })
          } else if (b.facts) out.push({ lines: b.facts.flatMap(([label, value, quiet]) => {
            const text = clean(value), room = full - col, sign = label === T.FACT.status && ['on', 'off'].includes(text) && text
            return (b.short ? [cut(text, room)] : cutAt(wrap(text, Math.min(room, 110)), each, Math.min(room, 110))).map((l, i) => line(...(i ? [] : [[0, clean(label), 'muted']]), [col, l, quiet ? 'muted' : 'body'], ...(sign ? [[col + sw(l) + 2, '', null, false, { icon: sign }]] : [])))
          }) })
          else {
            const all = b.items.map(it => ({ ...it, name: clean(it.name), val: clean(it.val || '') })), bars = all.some(it => it.bar), vals = all.some(it => it.val), { n, step } = meter(set, ambiguous)
            const nameW = Math.min(Math.max(...all.map(it => sw(it.name))), Math.max(VALUE - 2, w - (bars ? n * step + 10 : 22))), vx = bars ? nameW + 2 : Math.max(col, nameW + 2)
            const subX = vals ? vx : 2 // a note stands below the value it is about
            out.push({ head: b.list && clean(b.list), units: all.map(it => {
              const [val, ...rest] = it.val && !it.bar ? cutAt(wrap(it.val, w - vx), Math.min(2, each), w - vx) : []
              return [line([0, cut(it.name, it.val || it.bar ? nameW : w)], ...(it.bar ? [[vx, it.val, null, false, { share: it.bar }]] : val ? [[vx, val, 'muted']] : [])),
                ...rest.map(l => line([vx, l, 'muted'])), ...(it.sub ? wrap(clean(it.sub), w - subX).slice(0, 3).map(l => line([subX, l, 'muted'])) : [])]
            }) })
          }
        }
        if (todo.length) out.push({ todo: true, lines: [line([0, r.todoTitle || T.LABEL.toDo, 'body', true]), ...todo.map(l => line([0, l]))] })
        return out
      }
      const few = b => Math.min(b.units.flat().length, Math.max(3, b.units[0].length + (b.units.length > 1 ? 1 : 0))) // rows of a list that are always there: its first entry whole, and how many more there are
      const least = b => b.lines ? b.lines.length : (b.head ? 1 : 0) + few(b), sum = (l, f) => l.reduce((n, b, i) => n + f(b, i), 0)
      const gap = (b, i, tight) => !i || b.near ? 0 : tight === 0 ? 1 : tight === 1 ? +!!(b.todo || b.units || i === 1) : 0, need = (l, tight) => sum(l, least) + sum(l, (b, i) => gap(b, i, tight))
      let blocks
      for (const [most, each] of [[4, 3], [3, 3], [2, 2], [1, 1]]) { blocks = build(most, each); if (sum(blocks.filter(b => b.lines), least) <= floor) break }
      let hidden = 0
      while (need(blocks, 2) > floor && blocks.some(b => b.units)) { const last = blocks.findLast(b => b.units); hidden += last.units.length; blocks = blocks.filter(b => b !== last) }
      const tight = [0, 1, 2].find(t => need(blocks, t) <= floor) ?? 2
      let spare = floor - need(blocks, tight), y = TOP
      if (spare < 0) info.lost = -spare
      blocks.forEach((b, i) => {
        y += gap(b, i, tight)
        let lines = b.lines
        if (!lines) {
          const units = b.units, all = units.flat().length, more = clamp(0, all - few(b), spare), room = few(b) + more
          spare -= more; lines = b.head ? [line([0, b.head, 'body', true])] : []
          let used = 0, n = 0
          while (n < units.length && used + units[n].length + (n < units.length - 1 ? 1 : 0) <= room) { lines.push(...units[n]); used += units[n].length; n++ }
          if (n < units.length) { lines.push(line([0, T.LABEL.more(units.length - n), 'muted'])); hidden += units.length - n }
        }
        for (const parts of lines) {
          if (y < TOP + floor) for (const [dx, t, ink, bold, extra] of parts) {
            if (extra?.icon) icon(y, x + dx, extra.icon)
            else if (extra?.share) measure(y, x + dx, extra.share, t)
            else if (extra?.badge) badge(y, x + dx, extra.badge)
            else put(y, x + dx, t, ink || 'body', !!bold)
          }
          if (parts[0]?.[2] === 'muted' && parts[1]?.[0] === col) info.facts.push({ row: y, x: x + col, label: parts[0][1] })
          y++
        }
      })
      if (hidden) info.more = hidden
    }
    function badgeText(g) { const name = agentName(g.tool); return g.off ? T.TAG.offTag(name) : name }
    function badge(y, x, g) {
      const t = badgeText(g)
      if (g.off) return put(y, x, `[${t}]`, 'muted')
      const { bg, fg } = surfaces(g.tool, theme, mode).tab
      fill(x, y, sw(t) + 2, 1, bg); put(y, x, ` ${t} `, fg); (info.badges ||= []).push({ tool: g.tool, x, y, w: sw(t) + 2 })
    }

    // At the bottom left, and nothing else ever goes in there. Below the kinds the words stand above the picture, and over the whole width beside it.
    function speak() {
      const s = speech(), y = wide ? areaY + (areaH - 3 >> 1) : areaY, at = wide ? BEAN_X + BEAN_W : BEAN_X, from = wide || s.icon ? at + SLOT : at, moreX = wide ? from : at, end = wide ? cols - PAD : W.kinds - 2, more = wrap(clean(s.words[1]), end - moreX).slice(0, 2)
      fill(0, areaY, wide ? cols : W.kinds, areaH, wide ? C.detail : C.kinds)
      if (s.icon) icon(y, at, s.icon)
      words(y, from, end - from, s.words[0], 'good', true)
      more.forEach((l, i) => words(y + 1 + i, moreX, end - moreX, l, 'muted'))
      info.area = { x: 0, y: areaY, w: wide ? cols : W.kinds, h: areaH }; info.kindRows = kindRows; info.speech = { icon: s.icon, say: s.words[0], more: more.join(' '), x: from, y, mood: s.mood }
      if (wide) bean = { mood: s.mood, x: BEAN_X, y }
      else if (areaH === FULL) bean = { mood: s.mood, x: BEAN_X, y: areaY + WORDS } // also without images, so that nothing moves when the terminal answers late
    }

    function file() {
      const f = reader, { path, focus: part, mark } = parseFile(f.id.slice('file:'.length)), p = preview(f.id), P = T.PREVIEW, x = PAD, w = cols - PAD * 2, y0 = TOP + 2, room = areaY - y0, textX = x + 5 + SLOT
      info.mode = 'reader'; info.page = f.id; info.sel = null
      if (f.wrapW !== w || !f.lines) { // long lines go on in the next row
        const at = f.lines?.[f.scroll]?.at
        f.wrapW = w
        f.lines = !p.ok ? [] : p.lines.flatMap((l, i) => wrap(plain(l), cols - PAD - textX).map((t, j) => ({ t, n: j ? '' : String(i + 1), at: i + 1, bold: /^#+\s/.test(l) && isMarkdown(path), mark: !!mark && l.includes(`"${mark}"`) })))
        if (at) f.scroll = Math.max(0, f.lines.findIndex(l => l.at === at))
      }
      const last = Math.max(0, f.lines.length - room)
      if (f.scroll == null) { const m = f.lines.findIndex(l => l.mark); f.scroll = m >= room ? m - Math.floor(room / 2) : 0 } // a key that was pointed at is in view
      f.scroll = clamp(0, f.scroll, last); lastPage = Math.max(1, room - 1)
      const position = last ? P.position(f.lines[f.scroll].at, p.totalLines) : '', nameEnd = words(2, x, w - sw(position) - 3, info.title = base(path), 'body', true)
      Object.assign(info, { scroll: f.scroll, lines: f.lines.length, position })
      const free = cols - PAD - nameEnd - 3 - (position ? sw(position) + 3 : 0)
      if (free > 8) words(2, nameEnd + 3, free, pathEnd(path, free), 'muted')
      if (position) atRight(2, cols - PAD, position)
      words(3, x, w, [p.redactedCount && P.hidden(p.redactedCount), part && P.part(part), p.truncated && P.short(p.lines.length)].filter(Boolean).join('   '), 'muted')
      if (!p.ok) words(y0, x, w, P.missing)
      f.lines.slice(f.scroll, f.scroll + room).forEach((l, i) => {
        const y = y0 + i
        put(y, x, l.n.padStart(4), l.mark ? 'exposed' : 'muted', l.mark); if (l.mark) icon(y, x + 5, 'secret')
        words(y, textX, cols - PAD - textX, l.t, 'body', l.bold || l.mark, true)
      })
      footer([...(last ? [['↑↓', 'scroll']] : []), ['←', 'back'], ...(tools().length ? [['Tab', 'agent']] : []), ['?', 'keys'], ['q', 'quit']])
    }
    function help() {
      const x = PAD, textX = x + 11, legend = 84
      info.mode = 'dialog'; info.page = 'help'; info.sel = null
      words(2, x, 40, info.title = T.DIALOG.help, 'body', true)
      T.KEYS.forEach(([t, text], i) => {
        let kx = x
        for (const part of t.split(' ')) { put(TOP + i, kx, keyText(part), 'body', true); kx += keyWidth(part) }
        words(TOP + i, Math.max(kx + 1, ascii ? textX + 4 : textX), legend - textX - 2, text + (t === 't' ? T.KEYS_THEME(themeTitle(theme)) : ''))
      })
      words(2, legend, cols - legend, T.MARKS.heading, 'body', true)
      T.MARKS.rows.forEach(([m, text], i) => words(TOP + i, icon(TOP + i, legend, m), cols - legend - SLOT - 1, text))
      if (T.ICON_HELP[set]) words(Math.min(TOP + T.KEYS.length + 1, areaY - 1), x, cols - PAD * 2, T.ICON_HELP[set], 'muted')
      footer([['t', 'theme'], ['?', 'close'], ['q', 'quit']])
    }
    function dialog() {
      const done = phase === 'result', x = PAD, from = done ? SLOT : 0, w = cols - PAD * 2 - from, all = changeLines(w)
      info.mode = 'dialog'; info.page = 'change:' + phase; info.sel = null
      words(2, x, w, info.title = T.DIALOG[(done ? change.undoing : change.undo) ? 'undo' : change.toggle ? change.toggle.gone ? 'delete' : 'toggle' : 'fix'], 'muted')
      change.more = Math.max(0, all.length - floor); change.scroll = clamp(0, change.scroll, change.more); lastPage = Math.max(1, floor - 1)
      all.slice(change.scroll, change.scroll + floor).forEach((parts, i) => parts.forEach(([dx, t, ink, bold]) => words(TOP + i, x + from + dx, w - dx, t, ink, bold)))
      if (done && !change.scroll) icon(TOP, x, change.ok ? 'on' : 'attention')
      footer([...(done ? [['Enter', 'close'], ...(change.undo ? [['u', 'undo']] : [])] : [...(confirmable() ? [[change.toggle ? 'y' : 'Enter', 'apply']] : []), ...(change.toggle && !change.toggle.server && !change.applying ? [['Tab', 'tools']] : []), ['Esc', 'cancel']]), ...(change.more ? [['↑↓', 'scroll']] : []), ['q', 'quit']])
    }
    function notice() { // all there is until the window is large enough. What was open stays as it is
      const N = T.SMALL, now = N.size(cols, rows), least = N.least(MIN_COLS, MIN_ROWS), M = 2
      fill(0, 0, cols, rows, C.detail)
      Object.assign(info, { mode: 'notice', split: false })
      if (cols < 42 || rows < 11) {
        const lines = wrap(N.short(MIN_COLS, MIN_ROWS, cols, rows), Math.max(8, cols - M * 2)), y = Math.max(0, Math.floor(rows / 2) - 1)
        lines.slice(0, Math.max(1, rows - 1 - y)).forEach((l, i) => words(y + i, M, cols - M, l, 'body', true))
        return footer([['q', 'quit']])
      }
      const ask = cols >= MIN_COLS ? N.taller : rows >= MIN_ROWS ? N.wider : N.bigger, x = Math.max(M, Math.floor((cols - 44) / 2)), y = 1 + Math.floor((rows - 10) / 2)
      put(0, M, T.APP_NAME.slice(0, 4), 'good', true); put(0, M + 4, T.APP_NAME.slice(4), 'body', true)
      words(y, x, cols - x - 1, ask, 'good', true); words(y + 1, x, cols - x - 1, N.opens)
      ;[[N.now, now], [N.needed, least]].forEach(([a, b], i) => { words(y + 3 + i, x, 8, a, 'muted'); words(y + 3 + i, x + 9, cols - x - 10, b) })
      words(y + 6, x, cols - x - 1, N.noRoom, 'muted'); words(y + 7, x, cols - x - 1, N.command, 'good', true)
      footer([['q', 'quit']])
    }
  }

  let shown = [], repaint = true // the rows as they are on the screen, and whether the screen must be cleared first
  let drawn = null // the image on the screen, by what it was made from
  let sent = false // whether any image was ever sent: a terminal without images must not be asked to delete one
  const SGR = {}
  const rgb = hex => SGR[hex] ||= [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)).join(';')
  function render() {
    if (leaving) return
    const { back, pieces, bean, info } = draw(), byRow = back.map(() => [])
    for (const p of pieces) byRow[p.row].push(p)
    let bytes = '\x1b[?2026h' // synchronized update: one atomic frame
    if (repaint) { bytes += (drawn ? DELETE_IMAGES : '') + '\x1b[0m\x1b[2J'; shown = []; drawn = null; repaint = false }
    const picture = images && bean ? { ...bean, key: [bean.mood, mode, back[bean.y][bean.x], cell?.w, cell?.h, bean.x, bean.y].join() } : null, stays = !!picture && picture.key === drawn?.key
    if (drawn && !stays) { bytes += DELETE_IMAGES; drawn = null } // before anything is printed where it was. Another colour behind it counts too
    back.forEach((line, r) => {
      // Every cell gets its own background as a blank: what erasing does with colours differs between terminals.
      const under = picture && r >= picture.y && r < picture.y + 3 ? line[picture.x] : null, skip = under && stays // where the picture stays, nothing is printed over it: some terminals would cut it out
      let row = ''
      for (let x = 0; x < line.length;) {
        if (skip && x === picture.x) { x += BEAN_W - 1; continue }
        let end = x + 1
        while (end < line.length && line[end] === line[x] && !(skip && end === picture.x)) end++
        row += `\x1b[${r + 1};${x + 1}H\x1b[0;48;2;${rgb(line[x])}m${' '.repeat(end - x)}`
        x = end
      }
      for (const p of byRow[r]) row += `\x1b[${r + 1};${p.x + 1}H\x1b[0;${p.bold ? '1;' : ''}38;2;${rgb(p.ink)};48;2;${rgb(line[p.x])}m${p.t}` // every piece is placed on its own, so a width disagreement can never shift its neighbour
      const same = row.replaceAll(`\x1b[${r + 1};`, '\x1b[')
      if (shown[r] !== same || under && !skip && !stays) { bytes += row; shown[r] = same }
    })
    bytes += '\x1b[0m'
    if (picture && !stays) { bytes += `\x1b[${picture.y + 1};${picture.x + 1}H${beanImage(bean.mood, mode, cell)}`; drawn = picture; sent = true }
    process.stdout.write(bytes + '\x1b[?2026l')
    change.seen = change.phase !== 'idle' && !info.small // only what was really on screen can be confirmed, and a notice in between takes that back
    if (stateFd) try { fs.writeSync(stateFd, JSON.stringify({ f: ++frameNo, taken, seen: change.seen, picture: drawn?.key || null, ...info }) + '\n') } catch {}
    if (resting === 'next') rest()
    if (change.seen && change.phase === 'preview') compareAgain(change)
  }
  const QUIETLY = new Set(['usage', 'contents']) // what the bean waits for with nobody
  function update() { // something in `state` has changed
    memo.clear()
    if (refreshing && !Object.entries(state.loading).some(([what, busy]) => busy && !QUIETLY.has(what))) { refreshing = false; said = 'fresh' }
    render()
  }

  // ---- input ----
  const between = (list, at, d) => list[clamp(0, at + d, list.length - 1)]
  function move(d) {
    if (reader) { reader.scroll += d; return }
    if (!focus && !find) { const all = itemsOf(kinds(tab)); kind = between(all, all.indexOf(kindNow()), d).key; drill = null; return }
    const { items, at } = view()
    if (items.length) chosen.set(listKey(), between(items, at, d).id)
  }
  const openFile = id => { reader = { id, scroll: null } }
  function toggleFold(g, open = !isOpen(g)) { setOpen(g, open); chosen.set(listKey(), g.id) }
  function open(key) {
    if (reader) return
    typing = false
    const k = kindNow()
    if (!focus && !find) { if (k.list) focus = 1; else if (k.item.read) openFile(k.item.read); return }
    const { row: r, items, at } = view()
    if (r?.fold) { if (key === 'right' && isOpen(r.fold)) chosen.set(listKey(), items[at + 1].id); else toggleFold(r.fold) }
    else if (r?.go) follow(r.go)
    else if (r?.read) openFile(r.read)
  }
  function follow(go) { // to another list: of the open tab when that has it, or else of the one that surely does
    const [list, tool] = (go.sub || '').split('/')
    const has = list && itemsOf(kinds(tab)).some(k => k.key === list) && (!go.sel || page(tab, list).rows.some(r => r.id === go.sel))
    find = null; drill = null
    if (!has) tab = go.tab
    if (!list) { kind = itemsOf(kinds(tab))[0].key; focus = 0; return }
    kind = list; drill = tool || null; focus = kindNow().list ? 1 : 0
    if (go.sel) { chosen.set(listKey(), go.sel); reveal(go.sel) }
  }
  function startSearch() {
    if (!find) { find = { q: '', all: !focus, from: focus }; focus = 1 }
    typing = true
  }
  function endSearch() { // the row that was found stays selected, when the whole list has it too
    const found = chosen.get(listKey()), { from, all } = find
    chosen.delete(listKey()); find = null; typing = false; focus = from
    if (!all && found && page(tab, drill ? `memory/${drill}` : kind).rows.some(r => r.id === found)) { chosen.set(listKey(), found); reveal(found) }
  }
  function goBack() {
    if (reader) reader = null
    else if (find) endSearch()
    else if (drill) drill = null
    else focus = 0
  }
  function nextTab(d) { // the same kind, of the next tool
    const ids = ['all', ...tools()]
    if (find) endSearch()
    tab = ids[(ids.indexOf(tab) + d + ids.length) % ids.length]; drill = null; reader = null
    const all = itemsOf(kinds(tab)), same = all.find(k => k.key === kind)
    if (!same) kind = all[0].key
    if (!same?.list) focus = 0
  }
  function switchTheme() { // only this key ever saves a theme. Where that is not possible, the theme still holds until the end
    theme = nextTheme(theme)
    saveTheme(theme)
    said = 'theme'
  }
  function switchScope() {
    scope = here() ? 'global' : 'repo'
    if (drill && !memoryPage().some(r => r.id === 'memory:' + drill)) drill = null
    settle()
  }
  let stopLoading = () => {}
  const knownApps = new Map() // what was found out about each app, even about one whose last file was just deleted: an undo brings it back
  function refresh() {
    if (state.loading.codex) return
    refreshing = true; shown = []
    reload(undefined, { runCodex: true })
    ask({ all: true })
  }
  // Read everything again. The cursor goes to `want`, or stays on its row, or moves to the nearest row that is left.
  function reload(want, options) { load(want, options); startLoading(options) }
  const startLoading = ({ runCodex = false } = {}) => { stopLoading = startPhase2(state, update, { runCodex }); memo.clear() }
  function load(want, { runCodex = false } = {}) {
    const { items, at } = view(), ids = items.map(r => r.id)
    stopLoading()
    const old = state
    state = withCursor(loadPhase1())
    Object.assign(state, { worktrees: old.worktrees, memory: old.memory, copies: new Map(old.copies), last30: old.last30, contents: new Map(old.contents) }) // keep showing what we have until the new answers arrive
    if (!runCodex) state.codexFailed = old.codexFailed
    for (const a of old.apps) if (a.state !== 'checking') knownApps.set(a.app, a.state)
    for (const a of state.apps) if (a.state === 'checking') a.state = knownApps.get(a.app) || a.state
    memo.clear(); previews.clear()
    if (reader) { reader.lines = null; if (!onDisk(parseFile(reader.id.slice('file:'.length)).path)) reader = null } // the file went away
    if (![tab, drill || 'all'].every(t => t === 'all' || tools().includes(t))) { tab = 'all'; kind = 'mac'; drill = null; focus = 0; find = null; typing = false; return } // so did the tool
    const now = rowsNow(), left = itemsOf(now.rows), next = [want, ...ids.slice(at), ...ids.slice(0, at).reverse()].map(id => shownAs(id, now.all, left)).find(Boolean)
    if (next) chosen.set(listKey(), next)
  }
  const KEYS = { '[A': 'up', '[B': 'down', '[C': 'right', '[D': 'left', '[5~': 'pageUp', '[6~': 'pageDown', '[Z': 'backTab' }
  const LETTERS = { j: 'down', k: 'up' } // for hands that know them from elsewhere. In a search they are letters
  const STEP = { up: () => -1, down: () => 1, pageUp: () => -lastPage, pageDown: () => lastPage }
  function handleChange(k, nav) { // while the help, a preview or a result is open, no other key does anything
    const c = change, yes = k === 'y' || k === '\r' && !c.toggle // what o and d change takes the y
    if (STEP[nav]) c.scroll = (c.scroll || 0) + STEP[nav]()
    else if (k === 'q') quit(0)
    else if (k === '\x1b' || k === '\x7f' || nav === 'left' || c.phase === 'result' && k === '\r' || c.phase === 'help' && k === '?') { stopPlanning(); change = { phase: 'idle' } }
    else if (c.phase === 'help' && k === 't') switchTheme()
    else if (c.phase === 'preview' && yes && c.seen && confirmable()) c.toggle ? confirmToggle() : c.undo ? applyUndo(c.undo, c.expect) : applyFix()
    else if (c.phase === 'preview' && c.toggle && !c.toggle.server && k === '\t' && !c.applying) { const all = whoList(c.toggle.gone); previewToggle({ ...c.toggle, who: all[(all.indexOf(c.toggle.who) + 1) % all.length] }) }
    else if (c.phase === 'result' && k === 'u' && c.undo && c.seen) startUndo(c.undo, true)
  }
  /** While Codex is asked about what o wants, the list can be looked at. Every other key would be meant for a screen that may be another one by then. */
  function handleWorking(k, nav) {
    if (STEP[nav]) move(STEP[nav]())
    else if (k === 'q') quit(0)
    else if (k === '\x1b') cancelWorking()
  }
  function cancelWorking() { stopPlanning(); change = { phase: 'idle' }; said = null }
  function handle(k) {
    act(k)
    const last = undo.at(-1)
    if (last?.quick && change.phase !== 'working' && spot() !== last.spot) last.quick = false // somewhere else, u asks first: nobody can see there what it would do
  }
  function act(k) {
    if (k === '\x03') return quit(130)
    if (change.phase === 'working' && k === '\x1b') return cancelWorking() // also below the notice: it stops something, and nothing may be written after it
    if (tooSmall()) { if (k === 'q') quit(0); return } // no key may act on a page that nobody sees
    const saidBefore = said
    said = null
    settle()
    let nav = k[0] === '\x1b' ? KEYS[k.slice(1).replace('O', '[')] : null
    if (change.phase === 'working') return handleWorking(k, nav || LETTERS[k])
    if (change.phase !== 'idle') return handleChange(k, nav || LETTERS[k])
    if (typing) {
      const before = find.q
      if (k === '\x1b' || nav === 'left') return endSearch()
      if (k === '\r') { typing = false; if (!find.q.trim()) endSearch(); return }
      if (nav || k === '\t') typing = false
      else {
        if (k === '\x7f') find.q = [...seg.segment(find.q)].slice(0, -1).map(x => x.segment).join('')
        else if (!k.startsWith('\x1b') && k >= ' ') find.q += k
        if (find.q !== before) { chosen.delete(listKey()); scrolls.delete(listKey()) } // the best match, not whatever was selected before
        return
      }
    }
    nav ||= LETTERS[k]
    if (STEP[nav]) return move(STEP[nav]())
    if (nav === 'right' || k === '\r') return open(nav)
    if (nav === 'left' || k === '\x1b' || k === '\x7f') return goBack()
    if (k === '\t' || nav === 'backTab') return nextTab(nav ? -1 : 1)
    if (k === '?') { change = { phase: 'help', scroll: 0 }; return }
    if (k === 't') return switchTheme()
    if (k === 'r') return refresh()
    if (k === 'q') return quit(0)
    if (reader) return // the other keys are about the columns below it
    if (k === 'p') switchScope()
    else if (k === '/') startSearch()
    else if (k === 'f') { if (canFix()) previewFix(proposal(current().fix)) }
    else if (k === 'o') {
      const r = current()
      if (resting) { if (resting === 'timed') rest(); said = saidBefore } // it is still held down
      else if (canToggle()) r.bulk ? startBulk(r.bulk) : r.server ? startServer(r.server) : toggleAtOnce(r.toggle)
    }
    else if (k === 'd') { if (canDelete()) previewToggle(skillToggle(current().gone, true)) }
    else if (k === 'u' && canStart() && undo.length) startUndo(undo.at(-1), !!undo.at(-1).quick)
  }

  // ---- what the terminal is asked ----
  const decoder = createDecoder()
  const outer = !(process.env.TMUX || process.env.STY || process.env.ZELLIJ) // tmux and screen take the question about images for a new title of the window
  let waiting = null
  const questions = [] // when each round of questions was asked that is not over yet. A round ends with the answer where the cursor is
  const due = ms => questions.some(at => Date.now() - at < ms)
  /** all: also the background, and whether there are images. width: also how wide "─" is, which needs the first cell of the screen, so only before there is anything on it. */
  function ask({ all = false, width = false } = {}) {
    questions.push(Date.now())
    process.stdout.write(ASK_CELL + (all && asked === 'auto' ? ASK_BACKGROUND : '') + (all && outer ? ASK_GRAPHICS : '') + (width ? utf8 ? WIDTH_PROBE : ASK_CURSOR : ASK_PLACE))
  }
  let measured = false // whether the answer about the width is in
  function take(events) {
    for (const e of events) {
      if (e.type === 'cursor') questions.shift()
      if (leaving) continue
      if (e.type === 'key') { start(); handle(e.key) } // whoever is typing does not wait for an answer
      else if (e.type === 'background' && asked === 'auto') { mode = modeOf(e.rgb); start() }
      else if (e.type === 'graphics') images = e.ok && outer
      else if (e.type === 'cell') cell = { w: e.w, h: e.h }
      else if (e.type === 'focus') { if (e.on && outer && (!images || !cell) && !due(1000)) ask({ all: true }) } // some terminals answer only while they can be seen
      else if (e.type === 'cursor') { // answers come in the order of the questions, so a terminal that skipped the background does not know it
        if (!measured && e.row === 1 && (e.col === 2 || e.col === 3)) ambiguous = e.col - 1
        measured = true
        start()
      }
    }
    taken += events.length
    if (started && events.length) render()
  }
  function onData(s) {
    clearTimeout(waiting)
    take(decoder.feed(s))
    if (decoder.open) waiting = setTimeout(() => take(decoder.flush()), decoder.open === 'answer' ? PIECE_MS : due(ANSWER_MS) ? ESC_ASKED_MS : ESC_MS)
  }

  // ---- terminal lifecycle ----
  let restored = true // until the alternate screen is entered
  let leaving = false
  function leaveScreen() {
    if (restored) return
    restored = true
    try { process.stdout.write((sent ? DELETE_IMAGES : '') + '\x1b[?1004l\x1b[?2026l\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1049l') } catch {} // images belong to the alternate screen, so they go first
  }
  function cleanup() { stopLoading(); stopPlanning(); leaveScreen(); try { process.stdin.setRawMode(false) } catch {} }
  function quit(code) {
    if (leaving) process.exit(code)
    leaving = true
    stopLoading(); stopPlanning() // Codex may still be thinking
    leaveScreen()
    const until = Date.now() + LATE_MS
    ;(function wait() { due(PIECE_MS) && Date.now() < until ? setTimeout(wait, 5) : process.exit(code) })() // in raw mode, where nobody reads them
  }
  process.on('exit', cleanup)
  for (const [sig, n] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]]) process.on(sig, () => quit(128 + n))
  const crash = e => { cleanup(); console.error(T.LABEL.crashed, String(e?.stack || e).split('\n').map(redactInline).join('\n')); process.exit(1) }
  process.on('uncaughtException', crash)
  process.on('unhandledRejection', crash)

  restored = false
  process.stdin.setRawMode(true)
  process.stdin.setEncoding('utf8') // keeps characters split across reads whole
  process.stdin.on('data', onData)
  process.stdout.on('resize', () => {
    if (leaving) return
    repaint = true; memo.clear()
    if (outer) ask({ all: !images || !cell }) // a cell can have another size now
    if (started) render()
  })
  process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?1004h\x1b[2J')
  ask({ all: true, width: true })
  let started = false
  const patience = setTimeout(start, ANSWER_MS)
  if (asked !== 'auto') start()
  function start() { // first interactive frame: file reads only
    if (started) return
    started = true
    clearTimeout(patience)
    render()
    putBackUnfinished()
    stopLoading = startPhase2(state, update)
    if (process.env.MAMEMOP_TUI_SIMULATE_CRASH === '1') setTimeout(() => { throw new Error('simulated crash after first render') }, 60)
  }
}
