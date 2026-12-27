// Interactive view for `mamemop tui`: a list on the left to choose from, and on the right what the selected row really holds. Keyboard only.
// Read-only until a previewed change is confirmed; every write goes through mutate.mjs, which saves an undo copy first.
// Every piece is drawn at an absolute position, so a terminal that disagrees about a character's width
// can never shift its neighbours. Importing this file does nothing; runTui() owns the terminal until it exits.
import fs from 'node:fs'
import os from 'node:os'
import { loadPhase1, startPhase2, TOOL_SKILL_DIRS } from './tui-loader.mjs'
import { tilde } from './collect.mjs'
import { ORDER } from './capabilities.mjs'
import { FIX_KINDS, planClean, planFix, planImpact, executePlan, restoreBackup } from './mutate.mjs'
import { safeReadPreview, redactInline, stripAnsiControls } from './redact.mjs'
import { findScript, isMarkdown, outline } from './tui-preview.mjs'
import { createTheme, nextTheme, saveTheme, startTheme, iconSet, colorDepth, isUtf8, startBackground, modeOf, THEMES, ICON, BOLD, RESET } from './tui-theme.mjs'
import { createDecoder } from './tui-input.mjs'
import * as T from './tui-copy.mjs'

const AMB = 2 // budget every East Asian Ambiguous character at its widest; safe in every terminal
const MIN_COLS = 110, MIN_ROWS = 24 // below this there is only a notice that asks for more room
const WIDTH_PROBE = '\x1b[1;1H─\x1b[6n' // asks where the cursor is after one such character
const ASK_CURSOR = '\x1b[1;1H\x1b[6n' // the same without the character, for a terminal without UTF-8
const ASK_BACKGROUND = '\x1b]11;?\x1b\\', ASK_GRAPHICS = '\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\' // the background colour, and whether it can show images
const ANSWER_MS = 80 // how long a question is open, and the first frame waits for the background colour
// How long the rest of something may take. Esc may be the start of an answer: that is likely while a question is open, and later it is nearly always the key. Either way a key is answered in under 200 ms.
const ESC_MS = 30, ESC_ASKED_MS = 60, PIECE_MS = 1000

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
function wrap(s, w) {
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
export function runTui({ color = true, theme: wanted, icons, background } = {}) {
  const stateFd = Number(process.env.MAMEMOP_TUI_STATE_FD) || 0
  const utf8 = isUtf8(process.env), depth = color ? colorDepth(process.env, process.stdout.getColorDepth?.() ?? 8) : 1
  const DOT = utf8 ? ' · ' : ', '

  // ---- data -> pages ----
  let state = loadPhase1()
  let scope = 'global' // or 'repo': only what belongs to the project this was started in
  const memo = new Map() // what was worked out from `state`, until something in it changes
  function cached(key, make) {
    if (!memo.has(key)) memo.set(key, make())
    return memo.get(key)
  }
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
    const skills = s.skills.filter(k => k.inProject).map(k => ({ ...k, linked: Object.fromEntries(s.agents.map(a => [a.id, k.linked[a.id] || k.inProject.linked[a.id]])), disabledIn: k.inProject.disabledIn, loaded: {} }))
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
   * One row of a list: { id, name, facts, mark, note, dim, size, tool, find, go, read, fix, view, todo }.
   * mark: 'secret' or 'attention' (note says what for), or 'off'. size: [text, share of the biggest]. tool: what its heading says, for the search. find: more words the search may match.
   * keep: its facts tell it from the next one, so its name gives way. apart: only what does that, for the search. go: { tab, sub, sel } or read: a file is where Enter leads. fix: what f would fix.
   * view() gives the blocks beside it, todo() what can only be done by hand.
   */
  const row = (id, name, facts = '', more = {}) => ({ id, name: clean(name).trim() || T.LABEL.noName, facts: clean(facts), mark: null, note: '', dim: false, find: '', view: () => [], ...more })
  const H = (head, icon = null) => ({ head: clean(head), icon }), GAP = { gap: true }, SAY = say => ({ say })
  const grouped = groups => groups.filter(g => g[1].length).flatMap(([title, rows, icon], i) => [...(i ? [GAP] : []), ...(title ? [H(title, icon)] : []), ...rows])
  const itemsOf = rows => rows.filter(r => r.id)
  const OFF = { mark: 'off', dim: true }
  const badges = list => list.length ? [{ badges: list }] : []
  /** The badges of an item: always on a page of all tools. On the page of one tool only when others have the item too, because its own badge says nothing there. */
  const ownBadges = (tab, list) => tab !== 'all' && list.every(b => b.tool === tab) ? [] : badges([...list].sort((a, b) => (b.tool === tab) - (a.tool === tab)))
  const names = (list, items, icon = null) => items.length ? [{ list, items, icon }] : []
  /** What a file is made of, under one heading. */
  function inside(id) {
    const { path } = parseFile(id.slice('file:'.length)), o = readable(path) && outlineOf(id)
    if (!o) return []
    const size = h => o.kind === 'sections' ? h.open ? T.VIEW.atLeastEntries(h.count) : T.VIEW.entries(h.count) : h.open ? T.VIEW.atLeast(h.count) : T.VIEW.lines(h.count), least = Math.min(...o.items.map(h => h.level))
    const lines = o.items.length ? o.items.map(h => [h.line, '  '.repeat(Math.min(3, h.level - least)) + clean(h.text), size(h)]) : o.kind === 'script' ? o.code.slice(0, 8).map(l => [l.line, clean(l.text), '']) : []
    const read = o.kind === 'headings' ? preview(id) : wholeFile(id), after = read.truncated ? [{ text: T.VIEW.cut(read.lines.length), quiet: true }] : []
    if (!lines.length) return o.singles.length ? [{ text: T.VIEW.singles(o.singles.map(clean).join(', ')), quiet: true, most: 2 }, ...after] : after
    return [{ code: T.LABEL.inFile(base(path)), lines }, ...after]
  }

  // ── Skills ── A tool has a skill (on), has it turned off, or does not have it.
  const isOff = (k, t) => !!k.disabledIn[t], isOn = (k, t) => !isOff(k, t) && !!(k.linked[t] || k.loaded[t])
  const skillBadges = k => tools().flatMap(t => isOn(k, t) ? [{ tool: t }] : isOff(k, t) ? [{ tool: t, off: true }] : [])
  function skillRow(k, tab, facts, more = {}) {
    const V = T.VALUE, F = T.FACT, id = 'skill:' + k.path, size = measuredItem('skill', k.path), own = here() ? false : k.scope === 'repo'
    const from = V.origin[k.source.kind]?.(k.source.ref)
    return row(id, k.name, facts, { read: `file:${k.skillFile}`, find: k.description, ...more, view: () => [
      ...badges(skillBadges(k).sort((a, b) => (b.tool === tab) - (a.tool === tab))),
      ...(k.description ? [{ text: k.description, most: 4, description: true }] : []),
      { facts: [[F.starts, k.mode !== 'user' ? V.auto : k.loaded.codex && isOn(k, 'codex') ? V.manualInCodex : V.manual], ...(k.uses ? [[F.used, V.times(k.uses, k.lastUsedAt)]] : []),
        ...(size ? [[F.memory, T.diskSize(size.bytes)]] : []), ...(from ? [[F.source, from]] : []), ...scopeFact(own || here()), [F.where, k.path]] },
      ...(more.fix && fixFor(more.fix) ? [{ text: T.SKILL.notLinked, quiet: true }] : []),
      ...inside(`file:${k.skillFile}`),
    ] })
  }
  function skillsPage(tab) {
    const s = scoped(), L = T.LABEL, name = agentName(tab)
    if (tab === 'all') {
      const rows = s.skills.map(k => {
        const on = count(tools(), t => isOn(k, t)), off = tools().some(t => isOff(k, t))
        return skillRow(k, tab, on ? T.TAG.tools(on) : off ? T.TAG.off : '', on ? {} : off ? OFF : { dim: true })
      })
      return [...rows, ...tools().flatMap(t => extraRows(t, 'skills', tab))]
    }
    const used = k => tab === 'claude-code' && k.uses ? T.TAG.used(k.uses, k.lastUsedAt) : T.TAG.on
    const on = [...s.skills.filter(k => isOn(k, tab)).map(k => skillRow(k, tab, used(k))), ...extraRows(tab, 'skills', tab)]
    const none = s.skills.filter(k => !isOn(k, tab) && !isOff(k, tab)).map(k => skillRow(k, tab, '', { dim: true, fix: tab === 'claude-code' ? 'skill:' + k.path : undefined }))
    if (!on.length && !s.skills.length) return []
    return grouped([[L.onIn(name), on.length ? on : [SAY(L.none)], 'on'], [L.offIn(name), s.skills.filter(k => isOff(k, tab)).map(k => skillRow(k, tab, T.TAG.off, OFF)), 'off'], [L.notIn(name), none]])
  }

  // ── MCP servers, hooks, plugins and files: rows for one tool, or for every tool ──
  function mcpRow(m, tab, facts) {
    const F = T.FACT, places = [m, ...m.others.map(o => ({ ...state.mcp.find(x => x.id === o.id), different: o.differs }))]
    const seen = new Map()
    for (const p of places) if (tools().includes(p.agent) || p.agent === 'cursor') seen.set(p.agent, { tool: p.agent, off: !p.enabled && seen.get(p.agent)?.off !== false })
    return row('mcp:' + m.id, m.name, facts, { ...(m.enabled ? {} : OFF), on: m.enabled, tool: agentName(m.agent), keep: true, find: `${m.target} ${m.file}`,
      read: m.canOpen && readable(m.file) ? `file:${m.file}${m.focus ? '#' + m.focus : ''}` : undefined,
      view: () => [...ownBadges(tab, [...seen.values()]),
        { facts: [...(m.target ? [[F.connects, m.target]] : []), ...(m.envKeys.length ? [[F.envNames, m.envKeys.join(', ')]] : []), ...scopeFact(m.scope === 'repo'), [F.where, m.file]] },
        ...(m.canOpen ? [] : [{ text: T.MCP.neverOpened, quiet: true }]),
        ...(m.others.length ? names(T.MCP.heading, places.map(p => ({ name: agentName(p.agent), val: p.target,
          sub: join(T.MCP.where(base(p.file), p.scope === 'repo', state.project.inRepo), !p.different ? '' : p.different.length ? T.MCP.different(p.different.map(x => T.MCP.parts[x]).join(', ')) : T.MCP.same) })), 'settings') : []),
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
      return { ...mcpRow(m, tab, file && sw(all) > 30 ? facts(false) : all), apart: file && join(twin && projectName(), file) }
    })
  }
  const goneApp = app => state.apps.find(a => a.app === app)?.state === 'missing'
  function hookRow(h, tab) {
    const F = T.FACT, gone = goneApp(h.by), moment = T.hookMoment(h.event, h.unused), script = h.event === 'script' ? h.file : scriptOf(h), file = script && script !== h.file && readable(script) ? script : h.file
    return row('hook:' + h.id, h.script, join(h.unused ? T.TAG.notUsed : moment || T.HOOK_KIND[h.event] || h.event, !here() && h.scope === 'repo' && projectName()), { ...(gone ? { mark: 'attention', note: T.TAG.leftover } : {}), on: !h.unused, tool: agentName(h.agent), fix: 'hook:' + h.id, find: `${h.by || ''} ${h.file} ${h.event} ${moment}`,
      read: readable(file) ? `file:${file}${file === h.file && h.event !== 'script' ? '#hooks' : ''}` : undefined,
      todo: () => gone && !fixFor('hook:' + h.id) ? T.FINDINGS.hook.todo() : null,
      view: () => [...ownBadges(tab, [{ tool: h.agent }]), ...(gone ? [leftoverAlert(h.by, [h])] : []),
        { facts: [...(h.event === 'script' ? [[F.runs, moment]] : [[F.event, h.event]]), ...(script ? [[F.script, script]] : []), ...(h.by ? [[F.addedBy, h.by]] : []), ...scopeFact(h.scope === 'repo'), ...(script === h.file ? [] : [[F.writtenIn, h.file]])] },
        ...(script && readable(script) ? inside(`file:${script}`) : [])] })
  }
  const leftoverAlert = (app, wrote) => ({ alert: 'attention', say: T.FINDINGS.hook.say({ app }), why: T.FINDINGS.hook.why({ unused: wrote.every(h => h.unused) }) })
  function pluginRow(p, tab) {
    const F = T.FACT, gone = goneApp(p.by), off = p.enabled === false
    const from = p.project ? shortNames(state.plugins.filter(x => x.project).map(x => x.project)).get(p.project) : p.marketplace
    return row('plugin:' + p.id, p.name, join(p.enabled === null ? T.TAG.notStated : off ? T.TAG.off : T.TAG.on, from, !here() && !p.project && p.scope === 'repo' && projectName()), { ...(off ? OFF : {}), ...(gone ? { mark: 'attention', note: T.TAG.leftover } : {}), on: !off, tool: agentName(p.agent), fix: 'plugin:' + p.id, find: `${p.marketplace || ''} ${p.project || ''} ${p.by || ''}`,
      read: readable(p.configFile) ? `file:${p.configFile}` : undefined,
      view: () => [...ownBadges(tab, [{ tool: p.agent, off }]), ...(gone ? [leftoverAlert(p.by, [p])] : []),
        { facts: [...(p.by ? [[F.addedBy, p.by]] : []), ...(p.marketplace ? [[F.source, p.marketplace]] : []), ...(p.version ? [[F.version, p.version]] : []), ...(p.project ? [[F.project, p.project]] : scopeFact(p.scope === 'repo')), [F.where, p.configFile]] },
        ...(base(p.configFile) === p.name ? inside(`file:${p.configFile}`) : [])] }) // a file of its own, not the settings that list it
  }
  /** What only capabilities.mjs found of one capability: a file, or something a settings file lists. */
  function extraRows(tool, cap, tab) {
    const items = (state.overview[tool].caps[cap]?.items || []).filter(i => !here() || i.scope === 'repo')
    return items.map(i => {
      if (!i.entry) { const f = fileRow(i.path, tab, { id: i.id, own: i.scope === 'repo' }); return cap === 'instructions' ? f : { ...f, name: clean(i.label), facts: clean(join(cap === 'skills' && T.TAG.on, !here() && i.scope === 'repo' && projectName())), tool: agentName(tool), on: true, view: () => [...ownBadges(tab, [{ tool }]), ...f.view().filter(b => !b.badges)] } }
      return row(i.id, i.label, join(T.CAP.listedIn(base(i.path)), !here() && i.scope === 'repo' && projectName()), { tool: agentName(tool), on: true, find: i.path, read: readable(i.path) ? `file:${i.path}` : undefined,
        view: () => [...ownBadges(tab, [{ tool }]), { facts: [...scopeFact(i.scope === 'repo'), [T.FACT.listedIn, i.path]] }] })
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
    const keys = secretsIn(path), broken = brokenFiles().some(b => b.path === path), room = listWidth() - 22, F = T.FACT, dead = path === state.codexConfigFile ? scoped().deadProjects : []
    const bad = keys.length ? { mark: 'secret', note: T.HEAD.keys(keys.length) } : broken ? { mark: 'attention', note: T.TAG.unreadable(1) } : {}
    const told = keys.length ? T.FINDINGS.secret : broken ? T.FINDINGS.broken : null, data = { keys, project: own }
    return row(id, pathEnd(own && inProject(path) || path, room), bad.note ? '' : T.fileKind(path), { ...bad, find: path, read: readable(path) ? `file:${path}` : undefined, fix: dead.length ? 'folders' : undefined, todo: () => told?.todo(data), view: () => {
      const size = measuredItem('instruction', path), p = readable(path) && preview('file:' + path)
      return [...ownBadges(tab, agentsOf(path).map(tool => ({ tool }))), ...(told ? [{ alert: bad.mark, say: told.say(data), why: told.why(data) }] : []),
        { facts: [...(size ? [[F.memory, T.diskSize(size.bytes)]] : []), ...(p?.ok && !p.blocked ? [[F.length, T.VIEW.length(T.VIEW.lines(p.totalLines), p.redactedCount)]] : []), ...scopeFact(own), [F.where, path]] },
        ...names(T.LABEL.remembered, dead.map(d => ({ name: d }))), ...inside('file:' + path)]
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
    if (cap === 'hooks') return [...own(s.hooks).map(h => hookRow(h, tab)), ...extra]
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
    const rows = rowsFor(cap, tab, tab), on = rows.filter(r => r.on), off = rows.filter(r => !r.on)
    if (cap === 'hooks') return off.length && on.length ? grouped([[T.LABEL.on, on, 'on'], [T.LABEL.notUsed, off]]) : rows
    return grouped([[T.LABEL.on, on, 'on'], [T.LABEL.off, off, 'off']])
  }

  // ── Apps, Worktrees, Chat Memory: lists that only All has ──
  function appRow(a) {
    const gone = a.state === 'missing' && a.wrote.length > 0, hooks = a.wrote.filter(h => !h.plugin), first = hooks[0] || a.wrote[0], fixable = () => fixFor('app:' + a.app)
    return row('app:' + a.app, a.app, T.APP_STATE[a.state], { ...(gone ? { mark: 'attention', note: T.TAG.leftover } : {}), find: a.dirs.join(' '), fix: 'app:' + a.app,
      go: first && { tab: 'all', sub: first.plugin ? 'plugins' : 'hooks', sel: first.plugin ? 'plugin:' + first.plugin.id : 'hook:' + first.id },
      todo: () => gone && !fixable() ? T.FINDINGS.hook.todo() : null, view: () => appView(a, gone) })
  }
  const appView = (a, gone) => [...badges(tools().filter(t => a.wrote.some(h => h.agent === t)).map(tool => ({ tool }))), ...(gone ? [leftoverAlert(a.app, a.wrote)] : []),
    ...(a.dirs.length ? [{ facts: a.dirs.map((d, i) => [i ? '' : T.FACT.folder, d]) }] : []), ...names(T.LABEL.added, a.wrote.map(h => ({ name: h.script, val: `${agentName(h.agent)} ${T.HOOK_KIND[h.event] || 'hook'}` })), 'settings')]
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
    return grouped(Object.entries(group).map(([k, list]) => [k === 'unknown' && s.loading.worktrees ? T.GROUP.stillChecking : T.GROUP[k], list.map(worktreeRow), 'projects']))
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
      return { ...r, facts: '', note: '', mark: null, size: [T.diskSize(x.bytes), x.bytes / most] }
    })
    return [...memoryNote(), ...grouped([['', rows], [T.MEMORY.unknownSize, mcpRows(m.servers, tab)]])]
  }

  // ── What is worth a look, and only that: a key in plain text, work that is only here, what a removed app left, a broken shortcut, a file nobody can read ──
  const findings = () => cached(`findings ${scope}`, () => {
    const s = scoped(), out = [], W = T.FINDINGS
    const add = (key, id, data, facts, more) => out.push(row('find:' + id, W[key].title(data), facts, { mark: key === 'secret' ? 'secret' : 'attention', tools: [], ...more }))
    const alert = (key, data = {}) => ({ alert: key === 'secret' ? 'secret' : 'attention', say: W[key].say(data), why: W[key].why(data) })
    for (const k of s.secretKeys) {
      const { key, file, agent, location } = k, own = k.scope === 'repo', name = keyName(k), data = { key: name, keys: [name], file: base(file), project: own }
      const part = !location ? 'env' : state.mcp.find(m => m.file === file && m.name === k.server)?.focus // null: the whole file is shown
      add('secret', `secret:${key}:${file}${location ? '#' + location : ''}`, data, agentName(agent), { tools: [agent], read: `file:${file}${part ? `#${part}:${key}` : ''}`, find: file, todo: () => W.secret.todo(data), view: () => [...badges([{ tool: agent }]), alert('secret', data), { facts: [...scopeFact(own), [T.FACT.where, file], ...(location ? [[T.FACT.listedIn, clean(location)]] : [])] }] })
    }
    const risky = s.worktrees.filter(w => w.onlyHere), projects = new Set(risky.map(w => w.repoPath)).size
    if (projects && !s.loading.worktrees) add('changes', 'changes', { n: projects, here: here() }, T.TAG.git, { go: { tab: 'all', sub: 'worktrees' }, view: () => [alert('changes'), ...names(T.LABEL.folders, risky.map(w => ({ name: worktreeName(w), val: worktreeTag(w) })), 'projects')] })
    for (const a of s.apps) if (a.wrote.length && a.state === 'missing') {
      const r = appRow(a)
      add('hook', 'hook:' + a.app, { app: clean(a.app), n: a.wrote.length, plugins: count(a.wrote, h => h.plugin) }, '', { tools: [...new Set(a.wrote.map(h => h.agent))], go: r.go, fix: r.fix, todo: r.todo, view: () => appView(a, true) })
    }
    for (const l of s.brokenLinks) add('shortcut', 'shortcut:' + l.path, { name: clean(l.name) }, '', { tools: tools().filter(t => TOOL_SKILL_DIRS[t].some(d => l.path.includes(`/${d}/`))).slice(0, l.path.includes('/.agents/') ? 9 : 1), link: l, fix: 'link:' + l.path, find: l.path, todo: () => fixFor('link:' + l.path) ? null : W.shortcut.todo(), view: () => [alert('shortcut'), { facts: [[T.FACT.where, l.path], [T.FACT.pointsTo, l.target]] }] })
    for (const b of brokenFiles()) add('broken', 'broken:' + b.path, { file: base(b.path.replace(/\/$/, '')) }, b.tools.length === 1 ? agentName(b.tools[0]) : '', { tools: b.tools, read: readable(b.path) ? `file:${b.path}` : undefined, find: b.path, todo: () => W.broken.todo(), view: () => [...badges(b.tools.map(tool => ({ tool }))), alert('broken'), { facts: [...scopeFact(b.scope === 'repo'), [T.FACT.where, b.path]] }] })
    return out.sort((a, b) => (b.mark === 'secret') - (a.mark === 'secret'))
  })
  const about = kind => findings().filter(f => f.id.startsWith(`find:${kind}:`))
  const totals = () => ({ keys: count(findings(), f => f.mark === 'secret'), check: count(findings(), f => f.mark !== 'secret') })
  /** What a row that stands for many files says about them: its mark, what for, and why. */
  function filesMark(tool = null) {
    const own = f => !tool || f.tools.includes(tool), keys = about('secret').filter(own), broken = about('broken').filter(own)
    if (!keys.length && !broken.length) return {}
    return { mark: keys.length ? 'secret' : 'attention', note: keys.length ? T.HEAD.keys(keys.length) : T.TAG.unreadable(broken.length) }
  }

  // ── The page of one tool ──
  const KEY_TWO = { 'claude-code': ['model', 'mode'], codex: ['model', 'sandbox'], pi: ['provider', 'model'], opencode: ['model', 'agent'], antigravity: ['model', 'mode'] }
  /** The settings that say most about a tool, as "opus, acceptEdits". Values were checked in capabilities.mjs. */
  const keySettings = tool => (state.overview[tool].settings[scope]?.rows || []).filter(r => KEY_TWO[tool].includes(r.id) && r.state === 'value').sort((a, b) => KEY_TWO[tool].indexOf(a.id) - KEY_TWO[tool].indexOf(b.id)).map(r => r.value).join(', ')
  function settingFacts(tool) {
    const from = state.overview[tool].settings[scope], S = T.SETTING
    return from ? [...from.rows.map(r => [S.name[r.id], r.state === 'value' ? r.value : S[r.state], r.state !== 'value']), ...from.files.map((f, i) => [i ? '' : S.writtenIn, f.state === 'ok' ? f.path : S.file[f.state](f.path)])] : []
  }
  const SHARED = ['skills', 'mcp', 'hooks', 'plugins', 'files'] // lists that every tool has, so they stay open when the tool changes
  const nameOfCap = (tool, cap) => T.CAP.ofTool[tool]?.[cap] || T.CAPABILITY[cap].name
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
  function setUpRow(tool, cap, c) {
    const id = `cap:${tool}/${cap}`, name = nameOfCap(tool, cap), partly = c.doubts.length ? [{ text: T.CAP.partly(c.doubts.map(d => d.path).join(', ')), quiet: true }] : []
    const rows = SHARED.includes(cap) ? itemsOf(sharedPage(cap, tool)) : extraRows(tool, cap, tool)
    if (rows.length === 1 && !SHARED.includes(cap)) { // one file: nothing to choose from, so it is read right here
      const [only] = rows, item = c.spec.items.find(i => i.id === only.id), size = cap === 'instructions' && measuredItem('instruction', item.path)
      return { ...only, id, name, facts: join(clean(item.label), size && T.diskSize(size.bytes)), view: () => [...only.view(), ...partly] }
    }
    const off = rows.filter(r => r.mark === 'off'), none = rows.filter(r => r.dim && r.mark !== 'off'), on = rows.filter(r => !r.dim), countOnly = !['skills', 'mcp', 'plugins'].includes(cap)
    const links = cap === 'skills' ? about('shortcut').filter(f => f.tools.includes(tool)) : [], left = rows.filter(r => r.note === T.TAG.leftover), W = T.FINDINGS.shortcut
    const list = (title, items, icon, mark) => names(title, items.map(r => ({ name: r.name, val: cap === 'hooks' ? r.facts : '', mark: r.mark === 'attention' ? r.mark : mark, dim: !!mark })), icon)
    return row(id, name, countOnly ? String(rows.length) : T.CAP.onOff(on.length, off.length), { go: { tab: tool, sub: cap }, ...(links.length ? { mark: 'attention', note: T.TAG.brokenLinks(links.length), fix: 'links:' + tool } : left.length ? { mark: 'attention', note: T.TAG.leftovers(left.length) } : {}),
      todo: () => links.length && !fixFor('links:' + tool) ? W.todo() : null,
      view: () => [...(links.length ? [{ alert: 'attention', say: links.length === 1 ? W.title({ name: clean(links[0].link.name) }) : T.TAG.brokenLinks(links.length), why: W.why() }] : []),
        ...(off.length ? [...list(T.LABEL.on, on, 'on'), ...list(T.LABEL.off, off, 'off', 'off')] : list(null, on)), ...(on.length || off.length || !none.length ? [] : [{ text: T.LABEL.none, quiet: true }]), ...partly] })
  }
  function unsetRow(tool, cap, { spec: { main, example } }) {
    const C = T.CAP, place = here() && main.repo ? main.repo : main.global
    const told = T.explain('cap:' + cap, { tool: agentName(tool), state: 'unset', at: place + (example || ''), folder: !example && place.endsWith('/'), plugins: capability(tool, 'plugins')?.state === 'set' ? C.onePlugin(tool) : '', inProject: here() })
    const similar = tools().filter(t => t !== tool).map(t => [t, capability(t, cap)]).filter(([, c]) => c?.state === 'set').map(([t, c]) => ({ name: agentName(t), val: String(c.total) }))
    return row(`cap:${tool}/${cap}`, nameOfCap(tool, cap), '', { dim: true, todo: () => [told.todo], todoTitle: T.LABEL.howTo, view: () => [{ text: told.means }, { text: told.matters, quiet: true },
      { facts: [...(main.global ? [[C.forAllProjects, main.global]] : []), ...(main.repo ? [[C.forOneProject, C.inFolder(main.repo)]] : [])] }, ...names(T.LABEL.similar, similar, 'settings')] })
  }
  function toolPage(tool) {
    const C = T.CAP, set = [], unset = [], unsure = [], from = state.overview[tool].settings[scope], file = from?.files.find(f => f.state !== 'absent' && readable(f.path))
    for (const cap of ORDER) {
      const name = nameOfCap(tool, cap), id = `cap:${tool}/${cap}`
      if (cap === 'memory') { const m = memoryOf(tool); if (m.measured.length || m.servers.length) set.push(row(id, name, memoryFacts(m), { go: { tab: tool, sub: 'memory' }, view: () => memoryView(m) })); continue }
      if (cap === 'files') {
        const rows = itemsOf(sharedPage('files', tool)), bad = rows.filter(r => r.note), look = bad.find(r => r.mark === 'secret') || bad[0]
        if (rows.length) set.push(row(id, name, String(rows.length), { go: { tab: tool, sub: 'files' }, ...filesMark(tool), todo: look?.todo, view: () => [...(look ? look.view().filter(b => b.alert) : []), ...names(null, rows.map(r => ({ name: r.name, mark: r.mark })))] }))
        continue
      }
      const c = capability(tool, cap)
      if (!c) continue
      if (c.state === 'set') set.push(setUpRow(tool, cap, c))
      else if (c.state === 'global') set.push(row(id, name, C.forAll, { dim: true, view: () => [{ text: C.forAllLong }] }))
      else if (c.spec.old || here() && !c.spec.main.repo) continue // never suggested, or not a thing a project can have
      else if (c.state === 'unsure') unsure.push(row(id, name, C.notRead, { dim: true, view: () => [{ facts: c.doubts.map(d => [d.broken ? C.broken : C.unknown, d.path]) }] }))
      else unset.push(unsetRow(tool, cap, c))
    }
    const key = from ? [row('set:key', T.LABEL.keySettings, keySettings(tool), { read: file && `file:${file.path}`, view: () => [{ facts: settingFacts(tool) }, ...(file?.state === 'ok' ? inside(`file:${file.path}`) : [])] })] : []
    return grouped([['', key], [C.setUp, set, 'settings'], [C.unsure, unsure], [here() ? C.notHere : C.notYet, unset]])
  }

  // ── The first page ──
  function catRow(id, facts, more = {}) {
    const go = { tab: 'all', sub: id }, bare = here() ? T.SCOPE.none : T.SCOPE.emptyMac
    const shorten = r => ({ name: id === 'files' ? base(r.find) : r.name, val: id === 'hooks' || id === 'worktrees' ? r.facts : id === 'memory' ? r.size?.[0] || r.facts : '', mark: ['secret', 'attention'].includes(r.mark) ? r.mark : null })
    return row('cat:' + id, T.CATEGORY[id], facts, { go, ...more, view: () => { // names only, and only of what is on: everything else is one Enter away
      const rows = page('all', id).rows, out = []
      for (const r of rows) {
        if (r.head) out.push({ list: r.head, icon: r.icon, items: [] })
        else if (r.id && !r.dim) { if (!out.length) out.push({ list: null, items: [] }); out.at(-1).items.push(shorten(r)) }
      }
      const shown = out.filter(b => b.items.length)
      return shown.length ? shown : [{ text: rows.some(r => r.id) ? T.LABEL.allOff : rows.find(r => r.say)?.say || (id === 'worktrees' && state.loading.worktrees ? T.VALUE.checking : bare), quiet: true }]
    } })
  }
  const pending = () => state.loading.codex ? T.LABEL.checkingCodex : state.loading.worktrees ? T.LABEL.checkingFolders : ''
  const moodOf = ({ keys, check }) => keys ? 'secret' : check ? 'attention' : 'tidy'
  function firstRow() {
    const n = totals(), { keys, check } = n, mood = moodOf(n), wait = pending(), F = T.FACT
    const [say, more] = mood === 'tidy' && wait ? T.MASCOT.waiting(wait) : T.MASCOT[mood](mood === 'tidy' ? here() : keys || check) // it is not all tidy before everything was looked at
    return row('mac', scopeName(), [keys && T.HEAD.keys(keys), check && T.HEAD.check(check)].filter(Boolean).join(', ') || wait || T.HEAD.tidy, { view: () => {
      const s = scoped(), p = state.project, tree = state.worktrees.find(w => w.path === p.path), sets = [[s.skills.length, 'skill'], [s.mcp.length, 'MCP server'], [s.hooks.length, 'hook'], [s.plugins.length, 'plugin'], [filesOf(null).length, 'file']].filter(([x]) => x)
      const facts = here() ? [[F.folder, p.path], ...(tree ? [[F.branch, tree.branch]] : []), [T.SCOPE.setHere, sets.length ? T.VALUE.counts(sets) : T.SCOPE.emptyHere]] : tools().map(t => [agentName(t), keySettings(t) || T.SETTING.absent, !keySettings(t)])
      const found = [...(keys ? [[F.keys, String(keys)]] : []), ...(check ? [[F.check, String(check)]] : [])]
      return [{ bean: mood, say, more }, ...(facts.length ? [{ facts, short: true }] : []), ...(found.length ? [{ facts: found }] : [])]
    } })
  }
  function allPage() {
    const s = scoped(), n = id => String(itemsOf(page('all', id).rows).length), left = (id, own) => { const rows = itemsOf(page('all', id).rows).filter(r => r.note === T.TAG.leftover); return rows.length ? { mark: 'attention', note: T.TAG.leftovers(rows.length) } : own || {} }
    const links = about('shortcut').length, risky = count(s.worktrees, w => w.onlyHere), most = Math.max(0, ...tools().map(t => memoryOf(t).bytes))
    return [firstRow(), GAP, H(T.LABEL.settings, 'settings'),
      catRow('skills', n('skills'), links ? { mark: 'attention', note: T.TAG.brokenLinks(links) } : {}), catRow('mcp', n('mcp')), catRow('hooks', n('hooks'), left('hooks')), catRow('plugins', n('plugins'), left('plugins')), catRow('apps', n('apps')),
      catRow('memory', most ? T.MEMORY.most(most) : state.memory ? T.LABEL.none.toLowerCase() : memoryFacts({ measured: [] })), catRow('files', n('files'), filesMark()),
      GAP, H(T.LABEL.projects, 'projects'), catRow('worktrees', s.loading.worktrees && !s.worktrees.length ? T.VALUE.checking : n('worktrees'), risky && !s.loading.worktrees ? { mark: 'attention', note: T.TAG.onlyHere(risky) } : {}),
      ...(findings().length ? [GAP, H(T.LABEL.look, 'look'), ...findings()] : [])]
  }
  /** { title, crumbs, rows }. tab: 'all' or a tool. sub: the list open in it, or null. */
  const page = (tab, sub) => cached(`page ${scope} ${tab} ${sub} ${size().cols}`, () => {
    const root = tab === 'all' ? T.LABEL.all : agentName(tab)
    if (!sub) return { title: root, crumbs: [root], rows: tab === 'all' ? allPage() : toolPage(tab), everything: tab === 'all' }
    const [list, tool] = sub.split('/')
    if (tool) return { title: agentName(tool), crumbs: [root, T.CATEGORY.memory, agentName(tool)], rows: memoryOfTool(tool, tab) }
    const title = clean(tab === 'all' ? T.CATEGORY[list] : SHARED.includes(list) ? T.OF_TOOL[list] || (list === 'plugins' ? nameOfCap(tab, list) : T.CATEGORY[list]) : nameOfCap(tab, list))
    const rows = SHARED.includes(list) ? sharedPage(list, tab) : list === 'memory' ? tab === 'all' ? memoryPage() : memoryOfTool(tab, tab) : list === 'apps' ? scoped().apps.map(appRow) : list === 'worktrees' ? worktreesPage() : extraRows(tab, list, tab)
    return { title, crumbs: [root, title], rows }
  })
  const hit = (r, q) => cached(`text ${scope} ${r.id} ${r.facts}`, () => clean([r.name, r.facts, r.note, r.tool || '', clean(r.find)].join('\n')).toLowerCase()).includes(q) // cleaned, so a hidden value cannot be guessed by searching
  // One list over every category. A row stands alone here, so it says what its heading says elsewhere.
  function searchAll(q) {
    const seen = new Set(), groups = [[T.LABEL.look, findings(), 'look'], [T.LABEL.aiTools, tools().map(t => row('tab:' + t, agentName(t), keySettings(t), { go: { tab: t, sub: null }, view: () => [{ facts: settingFacts(t) }] }))],
      ...['skills', 'mcp', 'hooks', 'plugins', 'files', 'apps', 'worktrees'].map(sub => [T.CATEGORY[sub], itemsOf(page('all', sub).rows).map(r => r.tool ? { ...r, facts: join(r.tool, r.apart || r.facts) } : r)])]
    return grouped(groups.map(([title, rows, icon]) => [title, rows.filter(r => hit(r, q) && !seen.has(r.id) && seen.add(r.id)), icon]))
  }

  // ---- changes: what f can fix, planned and carried out by mutate.mjs ----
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

  // What covers the page: the key help, or one change at a time: idle -> preview -> result -> idle. Only a confirmed preview, or u on a result, writes anything.
  //   help:    {}
  //   preview: { fix, actions, impact } to apply, or { undo, rows } to undo; seen = it has been on screen, so keys typed blind cannot confirm it
  //   result:  { lines, undo? }
  // undo outlives them: the changes made in this session, latest last.
  let change = { phase: 'idle' }
  const undo = []
  const canStart = () => change.phase === 'idle' && !state.loading.codex // a reload would throw Codex's answer away
  const attempt = fn => { try { return fn() } catch { return null } }
  function proposal(id) { // everything the preview tells the user, so that it can be compared with the truth when they answer
    const fix = fixFor(id), actions = (fix && attempt(() => plan(fix))) || []
    return { id, fix, actions, impact: planImpact(actions) }
  }
  const sameProposal = (a, b) => { const all = c => JSON.stringify([c.fix && [...c.fix.wanted, c.fix.total], c.actions, c.impact]); return all(a) === all(b) }
  function previewFix(p, note = '') { change = { phase: 'preview', ...p, note, scroll: 0, seen: false } }
  const fromTilde = p => p.replace(/^~(?=\/|$)/, os.homedir())
  const onDisk = p => attempt(() => fs.lstatSync(fromTilde(p)))
  const drop = last => undo.splice(undo.indexOf(last), 1)
  // u was pressed. `atOnce` skips the preview when nothing else has changed since.
  function startUndo(last, atOnce = false) {
    let now = null
    try { now = restoreBackup({ id: last.id }) } catch (e) { if (e.code !== 'BACKUP_UNUSABLE') return undoFailed(last) }
    atOnce && now?.rows.every(r => !r.changed) ? applyUndo(last, now.seen) : previewUndo(last, now)
  }
  const undoFailed = last => finish(false, T.RESULT.undoFailed, [T.RESULT.undoFailedWhy(last.path)]) // last stays in undo, so u works again
  // `now` is what would be undone, and what is on disk at this moment; null when the undo copy is unusable.
  function previewUndo(last, now, note = '') {
    if (!now) drop(last) // or it would stand in the way of the changes before it
    change = { phase: 'preview', undo: last, rows: now?.rows, expect: now?.seen, note, scroll: 0, seen: false }
  }
  function finish(ok, title, lines, more = {}) { change = { phase: 'result', ok, title, lines: lines.filter(Boolean), scroll: 0, seen: false, ...more } }

  function applyFix() {
    const { actions, id } = change
    load() // what is on disk now decides, not what was there when the preview opened
    const now = proposal(id)
    if (!sameProposal(now, change)) { startLoading(); return previewFix(now, T.PREVIEW_CHANGE.moved) }
    const { fix } = now
    const run = attempt(() => executePlan(actions, { apply: true, label: 'tui' }))
    const done = run ? run.results.filter(r => r.status === 'applied').length : 0, failed = actions.length - done
    const backupId = run?.backupDir && base(run.backupDir)
    if (!done) {
      const cleared = !backupId || attempt(() => restoreBackup({ id: backupId, apply: true, discard: true }))?.discarded // no change, so no copy to keep
      reload()
      return finish(false, T.RESULT.failed, [T.RESULT.failedWhy, !cleared && T.RESULT.copyKept(tilde(run.backupDir))])
    }
    const last = { id: backupId, path: tilde(run.backupDir), from: view().row?.id, title: T.CHANGE[fix.kind].done(done) }
    undo.push(last)
    reload()
    finish(true, last.title, [failed && `${T.RESULT.partly(failed)}. ${T.RESULT.failedWhy}`, T.RESULT.undoHint, change.impact.privateFiles.length && T.RESULT.privateKept], { undo: last })
  }
  function applyUndo(last, expect) {
    let back, error
    try { back = restoreBackup({ id: last.id, apply: true, discard: true, expect }) } catch (e) { error = e }
    if (back?.moved) return previewUndo(last, back, T.PREVIEW_CHANGE.moved)
    const lost = error?.code === 'BACKUP_UNUSABLE'
    if (back || lost) drop(last)
    reload(last.from)
    if (lost) return finish(false, T.RESULT.undoImpossible, [T.PREVIEW_CHANGE.undoGone(last.path)])
    if (error) return undoFailed(last)
    finish(true, T.RESULT.undone, [`${T.PREVIEW_CHANGE.undoes}: ${last.title}.`, back.discarded ? T.RESULT.copyDeleted : T.RESULT.copyKept(last.path)])
  }
  /** What a preview or a result says, as rows of [[x, text, style]]. */
  function changeLines(w) {
    const P = T.PREVIEW_CHANGE, c = change, out = [], gap = () => out.push([])
    const say = (text, s = '') => out.push(...wrap(clean(text), w).map(l => [[0, l, s]]))
    const facts = list => { const all = list.flatMap(([k, values]) => values.map((v, i) => [i ? '' : k, v])), col = Math.max(...all.map(f => sw(f[0]))) + 3; gap(); for (const [k, v] of all) wrap(clean(v), w - col).forEach((l, i) => out.push([[0, i ? '' : k, theme.ink.quiet], [col, l, '']])) }
    const warn = list => { if (list.length) { gap(); say(P.checkFirst, BOLD); for (const text of list) say(text) } }
    if (c.phase === 'result') {
      say(c.title, BOLD)
      for (const text of c.lines) { gap(); say(text) }
      if (c.undo) facts([[P.savedTo, [c.undo.path]]])
      return out
    }
    say(c.undo ? P.undoHeading : P.heading, theme.ink.keys + BOLD)
    gap()
    if (c.note) { say(c.note, BOLD); gap() }
    if (c.undo) {
      if (!c.rows) { say(P.undoGone(c.undo.path), BOLD); return out }
      say(P.undoTitle, BOLD); say(P.undoEffect)
      facts([[P.undoes, [c.undo.title]], [P.restores, c.rows.map(r => tilde(r.path))]])
      warn(c.rows.filter(r => r.changed).map(r => P.editedSince(tilde(r.path))))
      return out
    }
    if (!c.actions.length) { say(P.nothing, BOLD); say(P.nothingWhy); return out }
    const kind = c.fix.kind, words = T.CHANGE[kind], targets = c.actions.map(nameOf), left = c.fix.total - targets.length
    const file = { 'dead-project': state.codexConfigFile, 'disabled-plugin': '~/.claude/settings.json' }[kind]
    const reads = { 'missing-link': ['claude-code'], 'disabled-plugin': ['claude-code'], 'broken-symlink': [...new Set(targets.flatMap(toolsReading))] }[kind] || ['codex']
    say(words.title(targets.length), BOLD); say(words.effect)
    facts([[words.items, targets], ...(file ? [[P.file, [file]]] : []), [P.tools, [reads.map(agentName).join(', ')]], [P.savedTo, ['~/.mamemop-backups']]])
    warn([
      ...c.impact.folders.map(f => [f, [f.hasRemote === false && P.noCopy, f.changed && P.unsaved(f.changed), f.commits && f.hasRemote && P.notSent(f.commits), [f.hasRemote, f.changed, f.commits].includes(null) && P.unknown].filter(Boolean)])
        .filter(([, all]) => all.length).map(([f, all]) => P.folder(f.path, all.join(', '))),
      ...c.impact.privateFiles.map(P.privateFile),
      ...(left > 0 ? [P.left(left)] : []),
    ])
    return out
  }
  const confirmable = () => change.phase === 'preview' && !!(change.undo ? change.rows : change.actions.length)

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
  // The gate always reads and hides the same part of a file. For counting what is in it, all of that part is needed.
  const wholeFile = id => preview(id, Infinity)
  const outlineOf = id => once(`outline ${id}`, () => { // of a file, or null when it has no parts to name
    const { path, focus } = parseFile(id.slice('file:'.length)), p = isMarkdown(path) ? preview(id) : wholeFile(id)
    return p.ok && !p.blocked ? outline(path, p, focus) : null
  })
  /** The file a hook runs, from the redacted text of the settings that start it. null when they do not name one. */
  const scriptOf = h => once(`script ${h.id}`, () => {
    const found = findScript(wholeFile(`file:${h.file}#hooks`), h.event, h.script)
    return found && tilde(found.replace(/^\$(?:\{HOME\}|HOME)(?=\/)/, '~').replace(/^\$(?:\{CLAUDE_PROJECT_DIR\}|CLAUDE_PROJECT_DIR)(?=\/)/, () => state.project.path))
  })

  // ---- navigation state ----
  let trail = [{ tab: 'all', sub: null, find: null }] // the pages from the first one of a tab to the open one. find: what is searched for on it, or null
  let reader = null // the file that is open over the page: { id, scroll, ... }
  let typing = false
  const chosen = new Map() // page -> the id of its selected row
  const top = () => trail.at(-1)
  const keyOf = p => `${p.tab}:${p.sub || ''}${p.find != null ? '?' : ''}`
  function rowsOf(p) {
    const { rows, everything } = page(p.tab, p.sub), q = (p.find || '').trim().toLowerCase(), out = []
    if (!q) return rows
    if (everything) return searchAll(q)
    let head = null
    for (const r of rows) {
      if (r.head) head = r
      else if (r.id && hit(r, q)) { if (head) out.push(...(out.length ? [GAP] : []), head); head = null; out.push(r) }
    }
    return out
  }
  function view() {
    const p = top(), rows = rowsOf(p), items = itemsOf(rows), key = keyOf(p), at = items.findIndex(r => r.id === chosen.get(key))
    if (!chosen.has(key) && items.length) chosen.set(key, items[0].id) // tracked by id: background loading reorders rows under the cursor
    return { ...page(p.tab, p.sub), rows, items, at: Math.max(0, at), row: items[Math.max(0, at)] || null, searching: p.find != null }
  }
  const fixable = r => !!(r?.fix && canStart() && fixFor(r.fix))

  // ---- rendering ----
  let theme
  const wear = name => { theme = createTheme({ name, color, depth, utf8, icons: iconSet(process.env, icons) }) }
  wear(startTheme(wanted))
  let themePicked = false // until the next key, the row of the tabs names the theme that t just picked
  let ambiguous = 2 // cells the terminal gives to a character like "─": 2 is safe until it has answered WIDTH_PROBE
  const asked = startBackground(background)
  let mode = asked === 'auto' ? 'dark' : asked, images = false // what the terminal has told: its background, and whether it can show images. No screen depends on them yet
  const size = () => ({ cols: process.stdout.columns || MIN_COLS, rows: process.stdout.rows || MIN_ROWS }) // a terminal that does not say must not be stuck on the notice
  const tooSmall = ({ cols, rows } = size()) => cols < MIN_COLS || rows < MIN_ROWS
  const listWidth = () => Math.max(52, Math.min(68, Math.floor(size().cols * 0.4 / 8) * 8 - 4)) // one width per terminal size, never per screen
  const M = 2
  let frameNo = 0, forceClear = false, lastPage = 10 // lastPage: how far PageUp and PageDown go
  /** As many lines as wrap() gives, but about equally long: "A key is sitting / out in the open.", not "A key is sitting out in / the open." */
  function even(t, w) {
    let lines = wrap(t, w)
    for (let n = w - 1; n > 0; n--) { const less = wrap(t, n); if (less.length > lines.length) break; lines = less }
    return lines
  }

  function draw() { // { out: [{ row, x, t, s }], info: what the tests are told }
    const { cols, rows } = size(), out = [], ink = theme.ink, ascii = !utf8, small = tooSmall({ cols, rows }), phase = change.phase
    const info = { theme: theme.name, set: ascii ? 'ascii' : iconSet(process.env, icons), ascii, cols, rows, ambiguous, background: mode, images, scope, small, mode: 'two', phase, frames: [], bubble: null, paint: [], icons: [], tabs: [], list: [], foot: [], said: null, crumb: '', sel: null, typing, summary: null, ready: !Object.values(state.loading).some(Boolean) }
    const put = p => { if (p.row >= 0 && p.row < rows && p.t) out.push(p) }
    /** Words, cut to w cells. Gives the cell after them. raw: lines of a file, which the gate has already cleaned. */
    const words = (row, x, w, t, s = '', raw = false) => { t = raw ? plain(String(t ?? '')) : clean(t); if (w > 0 && t) put({ row, x, t: cut(t, w), s }); return x + Math.min(Math.max(0, w), sw(t)) }
    const icon = (row, x, name) => { const m = theme.icon(name); if (!m.t) return x; put({ row, x, t: m.t, s: m.s }); info.icons.push({ name, row, x }); return x + ICON } // gives where its words start
    /** A heading and its line. Its words start at `from`: in the list always after the cells of the cursor, elsewhere right after its icon if it has one. */
    const heading = (row, x, w, t, name, from) => { const after = name ? icon(row, x, name) : x; from ??= after; const at = words(row, from, x + w - from - 2, t, ink.head + BOLD) + 1; if (at < x + w) put(theme.rule(row, at, x + w - at, ambiguous)) }
    const box = o => { const title = cut(clean(o.title), o.w - 10); info.frames.push({ x: o.x, y: o.y, w: o.w, h: o.h, tx: o.x + (o.here ? 5 : 3), title, here: !!o.here }); theme.frame({ ...o, title, countCells: sw(o.count || ''), ambiguous }).forEach(put) }
    const pill = (row, x, t, of, kind) => { const p = theme.pill(t, of), w = sw(t) + 2; put({ row, x, ...p }); if (theme.fills) info.paint.push({ kind, x, y: row, w, h: 1 }); return x + w }
    const beans = (row, x, share, room, on) => { const b = theme.bar(share, room, { row: on }), step = ascii ? 1 : 2; for (let k = 0; k < b.n; k++) { const p = k < b.full ? b.on : b.off; put({ row, x: x + k * step, t: [...p.t][0], s: p.s }) } } // each at its own place, since terminals disagree about how wide it is
    const footer = keys => {
      const F = T.FOOTER, keyW = k => /^[↑↓←→]+$/.test(k) && !ascii ? theme.room(k.length, ambiguous) : theme.key(k).length + 1
      const fits = l => l.reduce((n, [k, label]) => n + 3 + keyW(k) + F[label].length, M - 3) <= cols - 1
      if (!color || !fits(keys)) keys = keys.filter(([k]) => k !== 't') // without colour it changes nothing you can see. And it is the first to go when there is no room for all: ? still names it
      let x = M
      for (const [i, [k, label]] of keys.entries()) {
        const kw = keyW(k), text = F[label]
        if (x + (i ? 3 : 0) + kw + text.length > cols - 1) { info.footCut = true; break }
        if (i) { put({ row: rows - 1, x: x + 1, t: theme.sign('dot'), s: ink.quiet }); x += 3 }
        put({ row: rows - 1, x, t: theme.key(k), s: ink.keys + BOLD }); put({ row: rows - 1, x: x + kw, t: text, s: ink.quiet })
        info.foot.push({ key: k, label: text, x, w: kw + text.length }); x += kw + text.length
      }
    }
    /** The bean, and beside it what it says. Gives the rows this takes. */
    const speak = (row, x, w, mood, say, more) => {
      const b = theme.bean(row, x, mood, ambiguous), bx = x + b.w + 1, lines = even(more, w - b.w - 7), room = Math.max(...[say, ...lines].map(sw)) + 6, y = row + (b.h > 4 ? 1 : 0), h = lines.length + 3
      b.pieces.forEach(put)
      if (b.filled) info.paint.push({ kind: 'bean', x, y: row, w: b.w, h: b.h })
      info.bubble = { x: bx, y, w: room, h, tail: y + 2 }
      theme.bubble({ ...info.bubble, ambiguous }).forEach(put)
      words(y + 1, bx + 3, room - 6, say, ink.keys + BOLD); lines.forEach((l, i) => words(y + 2 + i, bx + 3, room - 6, l))
      return Math.max(b.h, y - row + h)
    }
    const frameY = 2, h = rows - 3, y0 = frameY + 1, bodyH = rows - 5, listW = listWidth(), div = M + listW + 3, wall = ascii ? 1 : ambiguous // wall: the cells a frame takes on its right side

    if (small) notice()
    else {
      const v = view(), title = phase === 'idle' ? null : T.DIALOG[phase === 'help' ? 'help' : change.undo && phase === 'preview' || change.title === T.RESULT.undone ? 'undo' : 'fix']
      Object.assign(info, { page: keyOf(top()), index: v.at, items: v.items.length, filter: top().find, sel: v.row?.id || null })
      header([...v.crumbs, ...(title ? [title] : reader ? [base(parseFile(reader.id).path)] : [])])
      tabs()
      if (title) dialog(title)
      else if (reader) file()
      else two(v)
    }
    return { out, info }

    // Where you are and what stands out, right on top of the frames.
    function header(crumbs) {
      const n = totals(), say = [...(n.keys ? [['secret', T.HEAD.keys(n.keys)]] : []), ...(n.check ? [['attention', T.HEAD.check(n.check)]] : [])], place = cut(clean(scopeName()), 28), wait = pending() || (state.codexFailed && !here() ? T.LABEL.codexFailed : '')
      if (!say.length && !pending()) say.push(['tidy', T.HEAD.tidy])
      const right = say.reduce((sum, [, t]) => sum + ICON + sw(t) + 5, say.length ? -1 : 0) + sw(place), from = cols - M - right
      let x = icon(0, M, 'brand')
      for (const { t, s } of theme.brand) x = words(0, x, 9, t, s)
      for (const c of crumbs) { put({ row: 0, x: x + 1, t: theme.sign('step'), s: ink.mark }); x = words(0, x + 3, from - x - 6, c) }
      info.crumb = cut(clean(crumbs.at(-1)), 60)
      if (wait && from - sw(wait) - 4 > x + 2) words(0, from - sw(wait) - 4, 60, wait, ink.quiet)
      x = from
      say.forEach(([m, t], i) => { x = icon(0, x, m); x = words(0, x, 40, t, theme.icon(m).ink + (m === 'tidy' ? '' : BOLD)); if (i < say.length - 1) { put({ row: 0, x: x + 2, t: theme.sign('dot'), s: ink.quiet }); x += 5 } else x += 4 })
      words(0, x, 40, place, ink.quiet)
    }
    function tabs() {
      const open = top().tab
      let x = M - 1 // so the name of the first tab starts right below the name of the app
      for (const [i, id] of ['all', ...tools()].entries()) {
        const own = findings().filter(f => f.tools.includes(id)), name = id === 'all' ? T.LABEL.all : agentName(id)
        if (own.length) x = icon(1, x + 1, own.some(f => f.mark === 'secret') ? 'secret' : 'attention') // beside the tab, never on its colour
        const from = x
        if (id === open) x = pill(1, x, name, id, 'tab')
        else { words(1, x + 1, 20, name); x += sw(name) + 2 }
        info.tabs.push({ id, x: from, w: x - from, open: id === open })
        if (!i && tools().length) { put({ row: 1, x: x + 1, t: theme.sign('dot'), s: ink.quiet }); x += 3 } else x += 1
      }
      if (!themePicked) return
      // At the right end, where there is always room for the name at least. Nothing moves for it.
      const [lead, name] = T.HEAD.theme(theme.name), more = color ? T.HEAD.themeOf(THEMES.indexOf(name) + 1, THEMES.length) : T.HEAD.noColors, free = cols - M - x - 1
      const parts = [[lead, name, more], [lead, name, ''], ['', name, '']].find(p => p.join('').length <= free)
      if (!parts) return
      let at = cols - M - parts.join('').length
      info.said = { x: at, w: parts.join('').length }
      parts.forEach((t, i) => { put({ row: 1, x: at, t, s: i === 1 ? ink.keys + BOLD : ink.quiet }); at += t.length })
    }

    function two(v) {
      const r = v.row, rx = div + 3, rw = cols - div - 4 - wall, L = T.LABEL, q = top().find, F = here() ? 'mac' : state.project.inRepo ? 'project' : 'folder'
      lastPage = Math.max(1, bodyH - 2)
      const search = v.searching ? cut(`${v.everything ? L.searchAll : `${L.search} ${v.title}`}: ${plain(q)}`, div - 13) + (typing ? '_' : '') : ''
      box({ here: true, x: 0, y: frameY, w: div - 1, h, title: search || v.title, count: v.items.length > 1 ? L.position(v.at + 1, v.items.length) : '' })
      if (v.rows.some(x => x.id || x.say || x.head)) list(v)
      else words(y0, M + ICON + 1, listW - 5, q ? L.noMatch(plain(q)) : L.empty, ink.quiet)
      box({ x: div, y: frameY, w: cols - div, h, title: r ? r.name : v.searching ? L.noMatchTitle : v.title })
      if (r) detail(r, rx, rw)
      else words(y0, rx, rw, v.searching ? L.hiddenNeverFound : here() ? T.SCOPE.emptyHere : T.SCOPE.emptyMac, ink.quiet)
      footer(typing ? [['Type', 'toSearch'], ['Enter', 'done'], ['Esc', 'clear']] : [
        ...(v.items.length > 1 ? [['↑↓', 'move']] : []), ...(r?.go ? [['Enter', 'open']] : r?.read ? [['Enter', 'read']] : []),
        ...(v.searching ? [['Esc', 'clear']] : trail.length > 1 ? [['←', 'back']] : []), ...(fixable(r) ? [['f', 'fix']] : []), ...(undo.length && canStart() ? [['u', 'undo']] : []),
        ...(tools().length ? [['Tab', 'tool']] : []), ['/', v.everything ? 'searchAll' : 'search'], ['p', F], ['t', 'theme'], ['?', 'keys'], ['q', 'quit'],
      ])
    }
    function list({ rows: all, row: sel }) {
      const marks = all.some(r => r.mark) ? ICON : 0, px = M + ICON + marks, pw = M + listW - 1 - px, w = pw - 2, nameX = px + 1 // nameX is the same on every row, selected or not
      const from = Math.max(0, all.indexOf(sel)), start = Math.max(0, Math.min(from - bodyH + 1 + (from < all.length - 1 ? 1 : 0), all.length - bodyH)), shown = all.slice(start, start + bodyH)
      if (all.length > bodyH) info.cut = { above: start, below: Math.max(0, all.length - start - bodyH) }
      const BEANS = 20, sized = all.filter(r => r.size), sizeW = Math.max(0, ...sized.map(r => sw(r.size[0]))), sizeX = Math.min(Math.max(0, ...sized.map(r => sw(r.name))), w - 2 - BEANS - 1 - sizeW)
      const group = i => { let a = i, b = i; while (a > 0 && all[a - 1].id) a--; while (b < all.length && all[b].id) b++; return all.slice(a, b).filter(r => !r.size) }
      const factsOf = r => sw(r.facts) + (r.note ? sw(r.note) + (r.facts ? 2 : 0) : 0)
      let near = null
      shown.forEach((r, i) => {
        const y = y0 + i
        if (!r.id) near = null
        if (r.head) return heading(y, M, listW - 1, r.head, r.icon, M + ICON)
        if (r.say) return words(y, nameX, w, r.say, ink.quiet)
        if (!r.id) return
        if (!near) { const told = group(start + i).filter(factsOf); near = Math.max(0, Math.min(w - 2 - Math.max(0, ...told.map(factsOf)), Math.max(0, ...told.map(g => sw(g.name))))) } // facts stand in a column with room for all of them. Beside a longer name they start right after it
        const on = r === sel, R_ = theme.row, nameS = on ? R_.name : r.dim ? ink.quiet : '', factS = on ? R_.facts : ink.quiet
        info.list.push({ row: y, id: r.id, x: M, w: listW, nameX, name: r.name, facts: r.size ? r.size[0] : r.facts, note: r.note, mark: r.mark, dim: r.dim, on })
        if (r.mark) icon(y, M + ICON, r.mark)
        if (on) {
          icon(y, M, 'cursor'); put({ row: y, x: px, t: ' '.repeat(pw), s: R_.bar })
          if (theme.fills) info.paint.push({ kind: 'row', x: px, y, w: pw, h: 1 })
        }
        if (r.size) {
          words(y, nameX, sizeX, r.name, nameS)
          beans(y, nameX + sizeX + 2, r.size[1], BEANS, on)
          return void words(y, nameX + sizeX + 2 + BEANS + 1, sizeW, r.size[0], factS)
        }
        const factsW = factsOf(r) ? 2 + factsOf(r) : 0, nameW = Math.min(sw(r.name), Math.max(w - factsW, r.keep ? 8 : Math.ceil(w * 0.6))), end = nameX + w
        words(y, nameX, nameW, r.name, nameS)
        const noteW = r.note ? sw(r.note) + 2 : 0, fx = nameX + Math.max(near, nameW) + 2, after = words(y, fx, end - fx - (r.facts ? noteW : 0), r.facts, factS) // when there is not room for both, the quiet facts give way
        if (r.note) words(y, r.facts ? after + 2 : fx, noteW, r.note, on ? R_.name : theme.icon(r.mark).ink)
      })
    }
    function detail(r, x, w) {
      const blocks = r.view().filter(b => !b.facts || b.facts.length), todo = (r.todo?.() || []).flatMap(t => wrap(clean(t), w)), end = y0 + bodyH - (todo.length ? todo.length + 2 : 0)
      const lose = n => { info.lost = (info.lost || 0) + n }, factCol = b => Math.max(...b.facts.map(f => sw(clean(f[0])))) + 3
      // First how many rows each block needs. What says something about the item is shown whole. Lists share the rows that are left.
      const lines = new Map(), subOf = it => it.sub ? wrap(clean(it.sub), w - ICON - 2).slice(0, 3) : [], rowsOfItem = it => 1 + subOf(it).length
      for (const b of blocks) {
        if (b.badges) { let bx = 0, n = 1; for (const g of b.badges) { const bw = sw(badgeText(g)) + 2; if (bx && bx + bw > w) { bx = 0; n++ } bx += bw + 1 } lines.set(b, n) }
        else if (b.bean) { const probe = theme.bean(0, 0, b.bean, ambiguous), n = even(b.more, w - probe.w - 7).length + 3; lines.set(b, Math.max(probe.h, n + (probe.h > 4 ? 1 : 0))) }
        else if (b.alert) { b.lines = wrap(clean(b.why), w - ICON); lines.set(b, 1 + b.lines.length) }
        else if (b.text) { const full = clean(b.text); b.lines = b.most ? summarize(full, w, b.most) : wrap(full, w); if (b.description) info.summary = { full, lines: b.lines, w }; lines.set(b, b.lines.length) }
        else if (b.facts) { const col = factCol(b); b.lines = b.facts.flatMap(([label, value, quiet]) => { const all = b.short ? [cut(clean(value), w - col)] : wrap(clean(value), w - col); if (all.length > 3) { all.length = 3; all[2] = cut(all[2] + ELL.repeat(w), w - col) } return all.map((l, i) => [i ? '' : label, l, quiet]) }); lines.set(b, b.lines.length) }
      }
      const open = blocks.filter(b => !lines.has(b)), needs = b => b.code ? 1 + b.lines.length : (b.list ? 1 : 0) + b.items.reduce((n, it) => n + rowsOfItem(it), 0), least = b => (b.code || b.list ? 2 : 1)
      let room = bodyH - (todo.length ? todo.length + 2 : 0) - (blocks.length - 1) - [...lines.values()].reduce((a, b) => a + b, 0)
      const given = new Map(open.map(b => [b, Math.min(needs(b), least(b))]))
      room -= [...given.values()].reduce((a, b) => a + b, 0)
      for (let more = true; room > 0 && more;) { more = false; for (const b of open) if (room > 0 && given.get(b) < needs(b)) { given.set(b, given.get(b) + 1); room--; more = true } }
      let y = y0
      for (const [i, b] of blocks.entries()) {
        if (i) y++
        if (y + (given.has(b) ? least(b) : 1) > end) { if (!given.has(b)) lose(1); else { info.more = (info.more || 0) + (b.items || b.lines).length; if (i) y-- } continue } // a list without room for a single row goes as a whole
        if (b.badges) {
          let bx = x
          for (const g of b.badges) {
            const text = badgeText(g), bw = sw(text) + 2
            if (bx > x && bx + bw > x + w) { bx = x; y++ }
            if (g.off) { put({ row: y, x: bx, ...theme.offTag(text) }); bx += bw } else bx = pill(y, bx, text, g.tool, 'badge')
            bx++
          }
          y++
        } else if (b.bean) y += speak(y, x, w, b.bean, b.say, b.more)
        else if (b.alert) {
          const at = icon(y, x, b.alert)
          words(y++, at, x + w - at, b.say, theme.icon(b.alert).ink + BOLD)
          for (const l of b.lines) words(y++, at, x + w - at, l)
        } else if (b.text) for (const l of b.lines) { if (y < end) words(y, x, w, l, b.quiet ? ink.quiet : ''); else lose(1); y++ }
        else if (b.facts) {
          const col = factCol(b)
          for (const [label, value, quiet] of b.lines) { if (y < end) { words(y, x, col - 1, label, ink.quiet); words(y, x + col, w - col, value, quiet ? ink.quiet : '') } else lose(1); y++ }
        } else block(b, Math.min(given.get(b), end - y))
      }
      if (todo.length) { const at = y0 + bodyH - todo.length; heading(at - 1, x, w, r.todoTitle || T.LABEL.toDo); todo.forEach((t, i) => words(at + i, x, w, t)) }

      function block(b, room) { // a list, or the parts of a file, in `room` rows
        const left = n => { words(y++, b.code ? x + 6 : ix, w - ICON, T.LABEL.more(n), ink.quiet); info.more = (info.more || 0) + n }, stop = y + room, ix = x + (!b.code && (b.list && b.icon && theme.icon(b.icon).t || b.items.some(it => it.mark)) ? ICON : 0)
        if (b.code || b.list) heading(y++, x, w, b.code || b.list, b.icon)
        if (b.code) {
          const nowhere = Math.max(...b.lines.map(l => sw(l[2])))
          for (const [n, [line, t, meta]] of b.lines.entries()) {
            if (y === stop - 1 && n < b.lines.length - 1) return left(b.lines.length - n)
            words(y, x, 4, String(line).padStart(4), ink.quiet); words(y, x + 6, w - 7 - nowhere - (nowhere ? 1 : 0), t)
            words(y, x + w - sw(meta), sw(meta), meta, ink.quiet)
            y++
          }
          return
        }
        const texts = b.items.map(it => ({ name: clean(it.name), val: clean(it.val || '') })), valW = Math.max(0, ...texts.map(t => sw(t.val))), inner = x + w - ix, bars = b.items.some(it => it.bar)
        const cells = bars ? Math.min(20, Math.floor((inner - 12 - valW - 3) / 2) * 2) : 0, col = Math.min(Math.max(...texts.map(t => sw(t.name))), Math.max(Math.floor(inner / 3), inner - 2 - valW - (bars ? cells + 1 : 0)))
        for (const [n, it] of b.items.entries()) {
          const size = rowsOfItem(it), others = b.items.length - n
          if (y + size > stop - (others > 1 ? 1 : 0)) return left(others)
          if (it.mark) icon(y, ix - ICON, it.mark)
          words(y, ix, texts[n].val || bars ? col : inner, texts[n].name, it.dim ? ink.quiet : '')
          if (bars) beans(y, ix + col + 2, it.bar, cells, false)
          if (texts[n].val) words(y, ix + col + 2 + (bars ? cells + 1 : 0), inner - col - 2 - (bars ? cells + 1 : 0), texts[n].val, ink.quiet)
          subOf(it).forEach((l, i) => words(y + 1 + i, ix + 2, inner - 2, l, ink.quiet))
          y += size
        }
      }
    }
    function badgeText(g) { const name = agentName(g.tool); return g.off ? T.TAG.offTag(name) : name }

    function file() {
      const f = reader, { path, focus, mark } = parseFile(f.id.slice('file:'.length)), p = preview(f.id), P = T.PREVIEW, w = cols - M - 1 - wall, room = bodyH - 2
      info.mode = 'reader'; info.page = f.id
      if (f.wrapW !== w || !f.lines) { // long lines go on in the next row
        const at = f.lines?.[f.scroll]?.at
        f.wrapW = w
        f.lines = !p.ok ? [] : p.lines.flatMap((l, i) => wrap(plain(l), w - 7).map((t, j) => ({ t, n: j ? '' : String(i + 1), at: i + 1, bold: /^#+\s/.test(l) && isMarkdown(path), mark: !!mark && l.includes(`"${mark}"`) })))
        if (at) f.scroll = Math.max(0, f.lines.findIndex(l => l.at === at))
      }
      const last = Math.max(0, f.lines.length - room)
      if (f.scroll == null) { const m = f.lines.findIndex(l => l.mark); f.scroll = m >= room ? m - Math.floor(room / 2) : 0 } // a key that was pointed at is in view
      f.scroll = Math.max(0, Math.min(f.scroll, last)); lastPage = Math.max(1, room - 1)
      Object.assign(info, { scroll: f.scroll, lines: f.lines.length })
      box({ here: true, x: 0, y: frameY, w: cols, h, title: base(path), count: last ? P.position(f.lines[f.scroll].at, p.totalLines) : '' })
      const notes = [p.redactedCount && P.hidden(p.redactedCount), focus && P.part(focus), p.truncated && P.short(p.lines.length)].filter(Boolean).join('   '), at = words(y0, M, w - (notes ? sw(notes) + 3 : 0), pathEnd(path, w - (notes ? sw(notes) + 3 : 0)), ink.quiet)
      if (notes) words(y0, at + 3, w, notes, ink.quiet)
      if (!p.ok) words(y0 + 2, M, w, P.missing)
      f.lines.slice(f.scroll, f.scroll + room).forEach((l, i) => { words(y0 + 2 + i, M, 4, l.n.padStart(4), l.mark ? ink.keys + BOLD : ink.quiet, true); words(y0 + 2 + i, M + 6, w - 6, l.t, l.bold || l.mark ? BOLD : '', true) })
      footer([...(last ? [['↑↓', 'scroll']] : []), ['←', 'back'], ['t', 'theme'], ['?', 'keys'], ['q', 'quit']])
    }
    function dialog(title) {
      const w = cols - M - 1 - wall
      info.mode = 'dialog'; info.page = phase === 'help' ? 'help' : 'change:' + phase
      box({ here: true, x: 0, y: frameY, w: cols, h, title })
      if (phase === 'help') {
        T.KEYS.forEach(([k, text], i) => {
          let kx = M
          for (const part of k.split(' ')) { put({ row: y0 + i, x: kx, t: theme.key(part), s: ink.keys + BOLD }); kx += ascii ? theme.key(part).length + 1 : /^[↑↓←→]$/.test(part) ? 2 : part.length + 1 }
          words(y0 + i, M + 13, w - 13, text + (k !== 't' ? '' : color ? T.KEYS_THEME.now(theme.name) : T.KEYS_THEME.off))
        })
        const y = y0 + T.KEYS.length + 1
        heading(y, M, w, T.MARKS.heading)
        T.MARKS.rows.forEach(([m, text], i) => { const mx = M + (i % 2) * 26, my = y + 1 + Math.floor(i / 2); words(my, icon(my, mx, m), 22, text) })
        if (T.ICON_HELP[info.set]) words(y + 4, M, w, T.ICON_HELP[info.set], ink.quiet)
        return footer([['t', 'theme'], ['?', 'close'], ['q', 'quit']])
      }
      const done = phase === 'result', from = done ? ICON : 0, all = changeLines(w - from)
      change.more = Math.max(0, all.length - bodyH); change.scroll = Math.max(0, Math.min(change.scroll, change.more)); lastPage = Math.max(1, bodyH - 1)
      all.slice(change.scroll, change.scroll + bodyH).forEach((pieces, i) => pieces.forEach(([x, t, s]) => words(y0 + i, M + from + x, w - from - x, t, s)))
      if (done && !change.scroll) icon(y0, M, change.ok ? 'on' : 'attention')
      footer([...(done ? [['Enter', 'close'], ...(change.undo ? [['u', 'undo']] : [])] : [...(confirmable() ? [['Enter', 'apply']] : []), ['Esc', 'cancel']]), ...(change.more ? [['↑↓', 'scroll']] : []), ['q', 'quit']])
    }
    function notice() { // all there is until the window is large enough. The page below it stays as it is
      const N = T.SMALL, now = N.size(cols, rows), least = N.least(MIN_COLS, MIN_ROWS)
      Object.assign(info, { mode: 'notice', page: keyOf(top()), filter: top().find, sel: chosen.get(keyOf(top())) || null })
      if (cols < 42 || rows < 11) {
        const lines = wrap(N.short(MIN_COLS, MIN_ROWS, cols, rows), Math.max(8, cols - M * 2)), y = Math.max(0, Math.floor(rows / 2) - 1)
        lines.slice(0, Math.max(1, rows - 1 - y)).forEach((l, i) => words(y + i, M, cols - M, l, BOLD))
        return footer([['q', 'quit']])
      }
      const ask = cols >= MIN_COLS ? N.taller : rows >= MIN_ROWS ? N.wider : N.bigger
      let x = icon(0, M, 'brand')
      for (const { t, s } of theme.brand) x = words(0, x, 9, t, s)
      if (cols < 64 || rows < 14) {
        words(2, M, cols - M - 1, ask, ink.keys + BOLD)
        ;[[N.now, now], [N.needed, least]].forEach(([a, b], i) => { words(3 + i, M, 8, a, ink.quiet); words(3 + i, M + 9, cols - M - 10, b) })
        words(6, M, cols - M - 1, N.opens)
        words(8, M, cols - M - 1, N.noRoom, ink.quiet); words(9, M, cols - M - 1, N.command, ink.good + BOLD)
        return footer([['q', 'quit']])
      }
      const w = Math.min(cols - M * 2, 64), bx = Math.floor((cols - w) / 2), y = 2 + Math.floor((rows - 3 - 11) / 2), used = speak(y, bx, w, 'attention', ask, N.opens)
      const line = (row, parts) => { let lx = bx + 1; for (const [t, s] of parts) lx = words(row, lx, bx + w - lx, t, s) + 1 }
      line(y + used + 1, [[N.now, ink.quiet], [now, ''], [' ', ''], [N.needed, ink.quiet], [least, '']])
      line(y + used + 2, [[N.noRoomShort, ink.quiet], [N.command, ink.good + BOLD], [N.prints, ink.quiet]])
      footer([['q', 'quit']])
    }
  }
  function render() {
    const { rows } = size(), { out, info } = draw()
    let bytes = '\x1b[?2026h' // synchronized update: one atomic frame
    if (forceClear) { bytes += '\x1b[2J'; forceClear = false }
    for (let r = 0; r < rows; r++) bytes += `\x1b[${r + 1};1H\x1b[2K`
    for (const p of out) bytes += `\x1b[${p.row + 1};${p.x + 1}H${p.s}${p.t}${RESET}` // every piece is placed on its own, so a width disagreement can never shift its neighbour
    process.stdout.write(bytes + '\x1b[?2026l')
    change.seen = change.phase !== 'idle' && !info.small // only what was really on screen can be confirmed, and a notice in between takes that back
    if (stateFd) try { fs.writeSync(stateFd, JSON.stringify({ f: ++frameNo, seen: change.seen, ...info }) + '\n') } catch {}
  }
  const update = () => { memo.clear(); render() } // something in `state` has changed

  // ---- input ----
  function move(d) {
    if (reader) { reader.scroll += d; return }
    const { items, at } = view()
    if (items.length) chosen.set(keyOf(top()), items[Math.max(0, Math.min(items.length - 1, at + d))].id)
  }
  function open() {
    const { row: r } = view()
    if (reader || !r) return
    typing = false
    if (r.go) {
      trail.push({ tab: r.go.tab, sub: r.go.sub, find: null })
      if (r.go.sel) chosen.set(keyOf(top()), r.go.sel)
    } else if (r.read) reader = { id: r.read, scroll: null }
  }
  function endSearch() { // the row that was found stays selected, when the whole list has it too
    const p = top(), found = chosen.get(keyOf(p))
    chosen.delete(keyOf(p))
    p.find = null; typing = false
    if (found && page(p.tab, p.sub).rows.some(r => r.id === found)) chosen.set(keyOf(p), found)
  }
  function back() {
    if (reader) reader = null
    else if (top().find != null) endSearch()
    else if (trail.length > 1) trail.pop()
  }
  function nextTab(d) { // the same list, of the next tool
    const ids = ['all', ...tools()], { tab, sub } = top(), id = ids[(ids.indexOf(tab) + d + ids.length) % ids.length]
    trail = [{ tab: id, sub: null, find: null }, ...(SHARED.includes(sub) ? [{ tab: id, sub, find: null }] : [])]
    reader = null; typing = false
  }
  function switchTheme() { // only this key ever saves a theme. Where that is not possible, the theme still holds until the end
    wear(nextTheme(theme.name))
    saveTheme(theme.name)
    themePicked = true
  }
  let stopLoading = () => {}
  const knownApps = new Map() // what was found out about each app, even about one whose last file was just deleted: an undo brings it back
  function refresh() {
    if (state.loading.codex) return
    reload(undefined, { runCodex: true })
    if (asked === 'auto') ask(ASK_BACKGROUND, 'background')
  }
  // Read everything again. The cursor goes to `want`, or stays on its row, or moves to the nearest row that is left.
  function reload(want, options) { load(want, options); startLoading(options) }
  const startLoading = ({ runCodex = false } = {}) => { stopLoading = startPhase2(state, update, { runCodex }); memo.clear() }
  function load(want, { runCodex = false } = {}) {
    const { items, at } = view(), ids = items.map(r => r.id)
    stopLoading()
    const old = state
    state = loadPhase1()
    Object.assign(state, { worktrees: old.worktrees, memory: old.memory }) // keep showing what we have until the new answers arrive
    if (!runCodex) state.codexFailed = old.codexFailed
    for (const a of old.apps) if (a.state !== 'checking') knownApps.set(a.app, a.state)
    for (const a of state.apps) if (a.state === 'checking') a.state = knownApps.get(a.app) || a.state
    memo.clear(); previews.clear()
    if (reader) { reader.lines = null; if (!onDisk(parseFile(reader.id.slice('file:'.length)).path)) reader = null } // the file went away
    if (![top().tab, top().sub?.split('/')[1] || 'all'].every(t => t === 'all' || tools().includes(t))) { trail = [{ tab: 'all', sub: null, find: null }]; typing = false; return } // so did the tool
    const left = new Set(itemsOf(rowsOf(top())).map(r => r.id)), next = [want, ...ids.slice(at), ...ids.slice(0, at).reverse()].find(id => left.has(id))
    if (next) chosen.set(keyOf(top()), next)
  }
  const KEYS = { '[A': 'up', '[B': 'down', '[C': 'right', '[D': 'left', '[5~': 'pageUp', '[6~': 'pageDown', '[Z': 'backTab' }
  const STEP = { up: () => -1, down: () => 1, pageUp: () => -lastPage, pageDown: () => lastPage }
  function handleChange(k, nav) { // while the help, a preview or a result is open, no other key does anything
    const c = change, yes = k === '\r' || k === 'y'
    if (STEP[nav]) c.scroll = (c.scroll || 0) + STEP[nav]()
    else if (k === 'q') quit(0)
    else if (k === '\x1b' || k === '\x7f' || nav === 'left' || c.phase === 'result' && k === '\r' || c.phase === 'help' && k === '?') change = { phase: 'idle' }
    else if (c.phase === 'help' && k === 't') switchTheme() // the marks it explains change with the theme
    else if (c.phase === 'preview' && yes && c.seen && confirmable()) c.undo ? applyUndo(c.undo, c.expect) : applyFix()
    else if (c.phase === 'result' && k === 'u' && c.undo && c.seen) startUndo(c.undo, true)
  }
  function handle(k) {
    if (k === '\x03') quit(130)
    if (tooSmall()) { if (k === 'q') quit(0); return } // no key may act on a page that nobody sees
    themePicked = false
    const nav = k[0] === '\x1b' ? KEYS[k.slice(1).replace('O', '[')] : null
    if (change.phase !== 'idle') return handleChange(k, nav)
    if (typing) {
      const p = top(), before = p.find
      if (k === '\x1b' || nav === 'left') return endSearch()
      if (k === '\r') { typing = false; if (!p.find.trim()) endSearch(); return }
      if (nav || k === '\t') typing = false
      else {
        if (k === '\x7f') p.find = [...seg.segment(p.find)].slice(0, -1).map(x => x.segment).join('')
        else if (!k.startsWith('\x1b') && k >= ' ') p.find += k
        if (p.find !== before) chosen.delete(keyOf(p)) // the best match, not whatever was selected before
        return
      }
    }
    if (STEP[nav]) return move(STEP[nav]())
    if (nav === 'right' || k === '\r') return open()
    if (nav === 'left' || k === '\x1b' || k === '\x7f') return back()
    if (k === '\t' || nav === 'backTab') return nextTab(nav ? -1 : 1)
    if (k === '?') { change = { phase: 'help', scroll: 0 }; return }
    if (k === 't') return switchTheme()
    if (k === 'r') return refresh()
    if (k === 'q') quit(0)
    if (reader) return // the other keys are about the list below it
    if (k === 'p') scope = here() ? 'global' : 'repo'
    else if (k === '/') { top().find ??= ''; typing = true }
    else if (k === 'f') { const { row: r } = view(); if (fixable(r)) previewFix(proposal(r.fix)) }
    else if (k === 'u' && canStart() && undo.length) startUndo(undo.at(-1))
  }
  const decoder = createDecoder()
  let waiting = null, question = null // question: the answer that comes last, and how long to expect it
  function ask(questions, last) { question = { last, until: Date.now() + ANSWER_MS }; process.stdout.write(questions) }
  function take(events) {
    for (const e of events) {
      if (e.type === question?.last) question = null
      if (e.type === 'key') { start(); handle(e.key) } // whoever is typing does not wait for an answer
      else if (e.type === 'background' && asked === 'auto') { mode = modeOf(e.rgb); start() }
      else if (e.type === 'graphics') images = e.ok
      else if (e.type === 'cursor') { // answers come in the order of the questions, so a terminal that skipped the background does not know it
        if (e.row === 1 && (e.col === 2 || e.col === 3)) ambiguous = e.col - 1
        start()
      }
    }
    if (started && events.length) render()
  }
  function onData(s) {
    clearTimeout(waiting)
    take(decoder.feed(s))
    if (decoder.open) waiting = setTimeout(() => take(decoder.flush()), decoder.open === 'answer' ? PIECE_MS : Date.now() < question?.until ? ESC_ASKED_MS : ESC_MS)
  }

  // ---- terminal lifecycle ----
  let restored = true // until the alternate screen is entered
  function cleanup() {
    if (restored) return
    restored = true
    try { process.stdin.setRawMode(false) } catch {}
    try { process.stdout.write('\x1b[?2026l\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1049l') } catch {}
  }
  function quit(code) { cleanup(); process.exit(code) }
  process.on('exit', cleanup)
  for (const [sig, n] of [['SIGINT', 2], ['SIGTERM', 15], ['SIGHUP', 1]]) process.on(sig, () => quit(128 + n))
  const crash = e => { cleanup(); console.error(T.LABEL.crashed, String(e?.stack || e).split('\n').map(redactInline).join('\n')); process.exit(1) }
  process.on('uncaughtException', crash)
  process.on('unhandledRejection', crash)

  restored = false
  process.stdin.setRawMode(true)
  process.stdin.setEncoding('utf8') // keeps characters split across reads whole
  process.stdin.on('data', onData)
  process.stdout.on('resize', () => { forceClear = true; memo.clear(); if (started) render() })
  process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[2J')
  const outer = !(process.env.TMUX || process.env.STY || process.env.ZELLIJ) // tmux and screen take the question about images for a new title of the window
  ask((asked === 'auto' ? ASK_BACKGROUND : '') + (outer ? ASK_GRAPHICS : '') + (utf8 ? WIDTH_PROBE : ASK_CURSOR), 'cursor')
  let started = false
  const patience = setTimeout(start, ANSWER_MS)
  if (asked !== 'auto') start()
  function start() { // first interactive frame: file reads only
    if (started) return
    started = true
    clearTimeout(patience)
    render()
    stopLoading = startPhase2(state, update)
    if (process.env.MAMEMOP_TUI_SIMULATE_CRASH === '1') setTimeout(() => { throw new Error('simulated crash after first render') }, 60)
  }
}
