// The one way mamemop writes to anyone's files, and takes it back. A plan is a list of changes, "this place in this file, from this to that".
// Applying it writes a record first, so that a mamemop that is killed at any moment can be put right by the next one:
//   applying -> done -> undoing -> (the record is gone)
// Undoing puts a file back to the last byte when nothing else touched it, takes back only the changed place when something else did, and otherwise
// writes nothing and says why. A record holds the files as they were, private values included: folders are 0700, files 0600.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { addItem, dropItem, getJson, setJson } from './json-edit.mjs'
import { editCodexSkills } from './codex-app.mjs'

/**
 * What a change to settings can also have: agent, the tool that they belong to.
 * @typedef {{ via: 'json', file: string, path: string[], before: any, after: any, jsonc?: boolean, of?: string[] }} JsonChange   undefined: the key is not there. jsonc: comments and trailing commas are allowed. of: the entry that the key is about. An undo never makes it again
 * @typedef {{ via: 'opencode-rule', file: string, rule: { action: string, resource: string, effect: string }, before: number, after: number }} OpenCodeRuleChange   how often this rule is in the list: one more goes to the end, one less is the last one
 * @typedef {{ via: 'codex-skill', file: string, skill: string, before: boolean, after: boolean, cwd?: string }} CodexSkillChange   skill: a SKILL.md
 * @typedef {{ via: 'toml-table', file: string, header: string, block: string }} TomlTableChange      takes this table out
 * @typedef {{ via: 'toml-bool', file: string, header: string, key: string, before: boolean | undefined, after: boolean | undefined }} TomlBoolChange   a switch in this table. undefined: the key is not there
 * @typedef {{ via: 'codex-rule', file: string, block: string }} CodexRuleChange                     takes every [[skills.config]] table that reads like this out
 * @typedef {{ via: 'tree', from: string, identity: object }} TreeChange                             moves a folder or a link into the record. identity: an identityOf(). A record also has `to`
 * @typedef {{ via: 'path', path: string, before?: string, after: { kind: 'absent' } | { kind: 'symlink', target: string } }} PathChange   before: a stateOf()
 * @typedef {{ version: 2, id: string, kind: 'rollback', label: string, createdAt: string, homeDir: string, pid: number, state: 'applying'|'done'|'undoing', changes: object[] }} Record
 */

const KEEP = 20 // records of settings files that are kept
const DARWIN = process.platform === 'darwin'
const LOCK = 'lock'

export const backupRootOf = (homeDir = os.homedir()) => path.join(homeDir, '.mamemop-backups')
const placeOf = ({ homeDir = os.homedir(), backupRoot = backupRootOf(homeDir) } = {}) => ({ homeDir, root: backupRoot })

// ---- why something is not done ----
/** Nothing was written, and `message` says why in words for the user. */
export class Refusal extends Error {}
/** The one failure that trying again cannot help: the backup itself is missing, incomplete or damaged. */
const unusable = message => Object.assign(new Error(message), { code: 'BACKUP_UNUSABLE' })
const short = p => { const home = os.homedir(); return p.startsWith(home + path.sep) ? '~' + p.slice(home.length) : p }
const refuse = (p, why) => { throw new Refusal(`${short(p)} ${why}`) }
const REASONS = {
  EACCES: 'cannot be opened or changed with your permissions', EPERM: 'is locked, or protected by the system', EROFS: 'is on a read-only disk',
  ENOENT: 'is not there any more', ENOTDIR: 'is not in a folder', EEXIST: 'is taken by something new', ELOOP: 'is a link that leads in a circle',
  EXDEV: 'is on another disk than your home folder, where undo copies are kept, so it cannot be moved there and back',
  ENOSPC: 'cannot be written, because the disk is full', EDQUOT: 'cannot be written, because your disk quota is used up',
}
const reasonOf = err => err instanceof Refusal || err.code === 'BACKUP_UNUSABLE' ? err.message : `${err.path ? short(err.path) : 'A file'} ${REASONS[err.code] || `could not be changed (${err.code || 'unexpected error'})`}`

// ---- looking ----
const isMissing = err => err.code === 'ENOENT' || err.code === 'ENOTDIR'
// Only a path that is known to be missing is null. One that cannot be looked at throws, so "cannot tell" is never taken for "not there".
const lstatOrMissing = p => { try { return fs.lstatSync(p) } catch (err) { if (isMissing(err)) return null; throw err } }
const sha1 = bytes => crypto.createHash('sha1').update(bytes).digest('hex')
const sha1File = file => sha1(fs.readFileSync(file))
const alive = pid => { try { process.kill(pid, 0); return true } catch (err) { return err.code === 'EPERM' } }
const inTree = (root, rel) => path.join(root, ...String(rel).split('/'))
const modeOf = st => Number(st.mode) & 0o7777

/** What is at a path, in one line that differs whenever its kind, content, link target or permissions differ. Throws when that cannot be told. */
export function stateOf(p) {
  const st = lstatOrMissing(p), mode = st && modeOf(st).toString(8)
  if (!st) return 'absent'
  if (st.isSymbolicLink()) return `symlink:${fs.readlinkSync(p)}`
  try {
    if (st.isFile()) return `file:${mode}:${sha1File(p)}`
    if (!st.isDirectory()) return `other:${mode}`
    const inside = fs.readdirSync(p).sort().map(name => [name, stateOf(path.join(p, name))])
    return `dir:${mode}:${sha1(JSON.stringify(inside))}`
  } catch { return `unreadable:${mode}` }
}

/**
 * What a folder or a link is, without opening a file in it: { kind, ino, mode, target } or { kind, ino, mode, entries }, with one line for everything inside.
 * A move changes none of it, and anything else that is done to it does.
 */
export function identityOf(p) {
  const about = (at, st) => [st.isSymbolicLink() ? 'l' : st.isDirectory() ? 'd' : st.isFile() ? 'f' : 'o', modeOf(st).toString(8), st.ino, st.isFile() ? `${st.size}@${st.mtimeNs}` : st.isSymbolicLink() ? encodeURIComponent(fs.readlinkSync(at)) : '-']
  const st = fs.lstatSync(p, { bigint: true }), base = { ino: String(st.ino), mode: modeOf(st).toString(8) }, entries = []
  if (st.isSymbolicLink()) return { kind: 'symlink', ...base, target: fs.readlinkSync(p) }
  if (!st.isDirectory()) return refuse(p, 'is neither a folder nor a link')
  ;(function walk(dir, rel) {
    for (const name of fs.readdirSync(dir).sort()) {
      const at = path.join(dir, name), st = fs.lstatSync(at, { bigint: true })
      entries.push([...about(at, st), rel + name].join(' '))
      if (st.isDirectory()) walk(at, `${rel}${name}/`)
    }
  })(p, '')
  return { kind: 'dir', ...base, entries }
}
/** One line of `entries`: { kind, what: size and time, or where a link leads, rel }. */
export function entryOf(line) {
  const [kind, , , what, ...rel] = line.split(' ')
  return { kind, what, rel: rel.join(' ') }
}

function mustAllow(p, mode, shown = p) {
  try { fs.accessSync(p, mode) } catch (err) { refuse(shown, REASONS[err.code] || 'cannot be opened') }
}
/** The nearest folder that is there must take new files. */
function mustTakeFiles(p) {
  let dir = path.dirname(p)
  while (!lstatOrMissing(dir) && dir !== path.dirname(dir)) dir = path.dirname(dir)
  if (!fs.statSync(dir).isDirectory()) refuse(dir, 'is not a folder')
  mustAllow(dir, fs.constants.W_OK | fs.constants.X_OK)
}
function mustBeOurs(p, st) {
  if (!st.isFile()) refuse(p, 'is not a regular file')
  if (st.nlink > 1) refuse(p, 'is one of several names of the same file (a hard link), and changing it would separate them')
  if (!(st.mode & 0o200)) refuse(p, 'is read-only')
}

/**
 * Where a change to `p` really lands: folders above it can be links, and for a settings file (`follow`) it can be one itself. What is not there yet is
 * named below the nearest folder that is. A record keeps this, because an undo must never land in another file than the change did.
 */
function landingOf(p, follow) {
  const tail = []
  let at = p
  if (!follow) { tail.push(path.basename(p)); at = path.dirname(p) }
  for (; ; at = path.dirname(at)) {
    try { return path.join(fs.realpathSync(at), ...tail) } catch (err) { if (!isMissing(err) || at === path.dirname(at)) throw err }
    tail.unshift(path.basename(at))
  }
}
/** A settings file that may be written. A link into another folder is followed, so the link itself survives. bytes is null when there is no file yet. */
function openConfig(file) {
  let real = file
  if (lstatOrMissing(file)?.isSymbolicLink()) try { real = fs.realpathSync(file) } catch (err) { isMissing(err) ? refuse(file, 'is a link to a file that is not there') : refuse(file, REASONS[err.code] || 'is a link that cannot be followed') }
  const st = lstatOrMissing(real)
  mustTakeFiles(real)
  if (!st) return { file, real, bytes: null, mode: null, stamp: null }
  mustBeOurs(real, st)
  mustAllow(real, fs.constants.R_OK | fs.constants.W_OK)
  const stamp = stampOf(real)
  return { file, real, bytes: fs.readFileSync(real), mode: modeOf(st), stamp }
}
const stampOf = p => { try { const s = fs.lstatSync(p, { bigint: true }); return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join() } catch (err) { if (isMissing(err)) return null; throw err } }
const sameBytes = (a, b) => a === null || b === null ? a === b : a.equals(b)
const textOf = (bytes, file) => { try { return bytes === null ? null : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) } catch { return refuse(file, 'is not UTF-8 text') } }

// ---- tables in TOML ----
export const UNREADABLE_TOML = 'has something in it that this app cannot read, so nothing in it can be changed safely'
const TEXT = String.raw`[^\\\x00-\x08\x0a-\x1f\x7f`, HEX = '[0-9A-Fa-f]' // one character at a time: a repeat inside a repeat would take forever on a string that is not closed
const ESCAPE = String.raw`\\(?:[btnfre"\\]|x${HEX}{2}|u(?![dD][89a-fA-F])${HEX}{4}|U(?!0000[dD][89a-fA-F])00(?:0${HEX}|10)${HEX}{4})`
const TOML = Object.fromEntries(Object.entries({
  space: String.raw`[ \t]*`, lineEnd: String.raw`[ \t]*(?:#[^\x00-\x08\x0a-\x1f\x7f]*)?(?:\r?\n|$)`, gap: String.raw`(?:[ \t]|\r?\n|#[^\x00-\x08\x0a-\x1f\x7f]*(?=\r?\n))*`,
  bare: '[A-Za-z0-9_-]+', basic: `"(?:${TEXT}"]|${ESCAPE})*"`, literal: String.raw`'[^'\x00-\x08\x0a-\x1f\x7f]*'`,
  basicLines: String.raw`"""(?:${TEXT}"]|\r?\n|${ESCAPE}|\\[ \t]*\r?\n|"{1,2}(?!"))*"{3,5}`, literalLines: String.raw`'''(?:[^'\x00-\x08\x0a-\x1f\x7f]|\r?\n|'{1,2}(?!'))*'{3,5}`,
  plain: String.raw`(?:true|false|[+-]?(?:inf|nan)|0x${HEX}(?:_?${HEX})*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*|(?:\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?:[Tt ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?)|(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?|[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?)(?=[\s,\]}#]|$)`,
}).map(([name, source]) => [name, new RegExp(source, 'y')]))
/**
 * Reads a whole TOML 1.1 text the way a program that uses it would, and gives its table headers: [{ line, array, keys, end, sets }]. end: where the header stops.
 * sets: the keys that are set right in this table, as [{ keys, start, from, end }], with where the line of each starts to say something, and where its value is.
 * Throws for wrong syntax, and for a table or a key that is there twice, however it is spelled.
 */
function readToml(text) {
  const headers = [], table = how => ({ how, inside: new Map() }), root = table('header')
  let i = text.startsWith('\uFEFF') ? 1 : 0, here = root, line = 0, counted = 0
  const wrong = () => { throw new Error('is not valid TOML') }
  const take = kind => { const re = TOML[kind]; re.lastIndex = i; const found = re.exec(text); if (!found) return null; i = re.lastIndex; return found[0] }
  const is = mark => text.startsWith(mark, i) && !!(i += mark.length)
  function key() {
    const plain = take('literal')?.slice(1, -1) ?? take('bare')
    if (plain !== null) return plain
    return JSON.parse((take('basic') ?? wrong()).replace(/\t/g, '\\t').replace(/\\(?:U([0-9A-Fa-f]{8})|x([0-9A-Fa-f]{2})|(e)|.)/g, (all, long, short, esc) => esc ? '\\u001b' : long || short ? JSON.stringify(String.fromCodePoint(parseInt(long || short, 16))).slice(1, -1) : all))
  }
  function keys() {
    const out = []
    do { take('space'); out.push(key()); take('space') } while (is('.'))
    return out
  }
  function assign(at) {
    const start = i, path = keys(), all = [...path], last = path.pop()
    if (!is('=')) wrong()
    take('space')
    const from = i
    for (const k of path) {
      const next = at.inside.get(k) ?? table('dotted')
      if (next.how !== 'dotted') wrong()
      at.inside.set(k, next); at = next
    }
    if (at.inside.has(last)) wrong()
    value(); at.inside.set(last, { how: 'value' })
    return { keys: all, start, from, end: i }
  }
  function value() {
    if (is('[')) {
      for (take('gap'); !is(']'); take('gap')) { value(); take('gap'); if (!is(',') && text[i] !== ']') wrong() }
    } else if (is('{')) {
      const own = table('inline')
      for (take('gap'); !is('}'); take('gap')) { assign(own); take('gap'); if (!is(',') && text[i] !== '}') wrong() }
    } else take('basicLines') ?? take('literalLines') ?? take('basic') ?? take('literal') ?? take('plain') ?? wrong()
  }
  function header(start) {
    const array = is('['), path = keys(), last = path.at(-1)
    if (!is(array ? ']]' : ']')) wrong()
    let at = root
    for (const k of path.slice(0, -1)) {
      const next = at.inside.get(k) ?? table('implied')
      if (next.how === 'value') wrong()
      at.inside.set(k, next); at = next.how === 'array' ? next.newest : next
    }
    const there = at.inside.get(last)
    if (there && there.how !== (array ? 'array' : 'implied')) wrong()
    here = array || !there ? table('header') : Object.assign(there, { how: 'header' })
    at.inside.set(last, array ? { how: 'array', newest: here } : here)
    for (; counted < start; counted++) if (text[counted] === '\n') line++
    headers.push({ line, array, keys: path, end: i, sets: [] })
  }
  while (i < text.length) {
    if (take('lineEnd') !== null) continue
    take('space')
    const start = i
    if (is('[')) header(start)
    else { const set = assign(here); headers.at(-1)?.sets.push(set) }
    if (take('lineEnd') === null) wrong()
  }
  return headers
}
export const isToml = text => { try { readToml(text); return true } catch { return false } }
const headerOf = header => { try { return readToml(header)[0] ?? null } catch { return null } }
export function tomlHeaderProjectPath(header) {
  const h = headerOf(header)
  return h && !h.array && h.keys.length === 2 && h.keys[0] === 'projects' ? h.keys[1] : null
}
/**
 * Every line with its own line end, and which of them belong to which header. Throws when the text cannot be read as a whole: then nobody can say whether a
 * line is a header or part of a longer text, and nothing in the file may be changed.
 */
export function tomlSections(text) {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) || [], sections = []
  for (const { line } of readToml(text)) {
    const header = lines[line].replace(/^\uFEFF/, '').trim()
    if (sections.length) sections.at(-1).end = line
    sections.push({ start: line, end: lines.length, header, projectPath: tomlHeaderProjectPath(header) })
  }
  const block = s => lines.slice(s.start, s.end).map(l => l.replace(/\r?\n$/, '')).join('\n').replace(/^\uFEFF/, '').trimEnd()
  return { lines, sections, block }
}
/** The same table, however its name is spelled: with spaces around the dots, or with other quotes. */
function sameHeader(a, b) {
  if (a === b) return true
  return sameTable(headerOf(a), headerOf(b))
}
const sameTable = (x, y) => x !== null && y !== null && x.array === y.array && same(x.keys, y.keys)
const tableAt = (toml, header) => toml.sections.find(s => sameHeader(s.header, header))
/** A byte order mark belongs to the file, not to the line that happens to be the first. */
const splitBom = text => text.startsWith('\uFEFF') ? ['\uFEFF', text.slice(1)] : ['', text]

function removeTable(text, header) {
  const [bom, body] = splitBom(text), toml = tomlSections(body), at = tableAt(toml, header)
  return at ? bom + [...toml.lines.slice(0, at.start), ...toml.lines.slice(at.end)].join('') : text
}
/** Puts the table that `old` has back after the table that it followed there. Never into the middle of one: a line added there since would change its meaning. */
function putTableBack(text, header, old) {
  const [bom, body] = splitBom(text), was = tomlSections(splitBom(old)[1]), now = tomlSections(body), at = tableAt(was, header), eol = /\r\n/.test(body) ? '\r\n' : '\n'
  const block = was.lines.slice(at.start, at.end).map(l => l.replace(/\r?\n$/, '') + eol)
  let after = null
  for (let i = was.sections.indexOf(at) - 1; i >= 0 && !after; i--) {
    const { header: name } = was.sections[i], nth = was.sections.slice(0, i).filter(s => sameHeader(s.header, name)).length, there = now.sections.filter(s => sameHeader(s.header, name))
    after = there[nth] ?? there.at(-1) ?? null
  }
  const line = after ? after.end : now.sections[0]?.start ?? now.lines.length, before = now.lines.slice(0, line)
  if (before.length && !before.at(-1).endsWith('\n')) before.push(eol)
  return bom + [...before, ...block, ...now.lines.slice(line)].join('')
}

/** Where a switch is, or would go: { table, set }. Text in a comment or in a longer string is never taken for it. */
function boolAt(text, { header, key }) {
  const wanted = headerOf(header), tables = readToml(text).filter(h => sameTable(h, wanted))
  if (tables.length !== 1) throw new Error('does not have this table, or has it more than once')
  const set = tables[0].sets.find(s => s.keys[0] === key)
  if (set && (set.keys.length > 1 || !/^(?:true|false)$/.test(text.slice(set.from, set.end)))) throw new Error(`has something else than true or false for "${key}"`)
  return { table: tables[0], set }
}
/** true, false, or undefined when it is not set. Throws when that is not clear. */
export function tomlSwitch(text, c) { const { set } = boolAt(text, c); return set && text.slice(set.from, set.end) === 'true' }
/** A new switch goes right below the header. When one goes away, a comment beside it stays. */
function writeBool(text, c, value) {
  const { table, set } = boolAt(text, c), lineStart = at => text.lastIndexOf('\n', at - 1) + 1, lineEnd = at => { const end = text.indexOf('\n', at); return end < 0 ? text.length : end }
  if (value !== undefined) {
    if (set) return text.slice(0, set.from) + value + text.slice(set.end)
    const end = lineEnd(table.end), at = text[end - 1] === '\r' ? end - 1 : end, eol = end < text.length ? text.slice(at, end + 1) : text.includes('\r\n') ? '\r\n' : '\n'
    const near = table.sets[0]?.start ?? table.end, indent = /^[ \t]*/.exec(text.slice(lineStart(near)))[0]
    return `${text.slice(0, at)}${eol}${indent}${c.key} = ${value}${text.slice(at)}`
  }
  if (!set) return text
  const end = lineEnd(set.end), start = lineStart(set.start)
  if (text.slice(set.end, end).trim()) return text.slice(0, set.start) + text.slice(set.end).replace(/^[ \t]+/, '')
  return end < text.length ? text.slice(0, start) + text.slice(end + 1) : text.slice(0, start).replace(/\r?\n$/, '') // the last line takes the line end in front of it along
}

// ---- rules for skills in the settings of Codex ----
const nothingOf = line => /^\s*(#|$)/.test(line)
/** Where the lines of a part that say something end. Comments after them can belong to what follows. */
function contentEnd(lines, { start, end }) { while (end > start && nothingOf(lines[end - 1])) end--; return end }
/** Every [[skills.config]] table: { start, end, block }. The end is after its last line that says something. */
function rulesIn(toml) {
  return toml.sections.filter(s => sameHeader(s.header, '[[skills.config]]')).map(({ start, end: to }) => {
    const end = contentEnd(toml.lines, { start, end: to })
    return { start, end, block: toml.lines.slice(start, end).map(l => l.replace(/\r?\n$/, '')).join('\n') }
  })
}
/** The text of every such table. Throws when the text cannot be read as a whole. */
export const codexRules = text => rulesIn(tomlSections(splitBom(text)[1])).map(r => r.block)
export function withoutRule(text, block) {
  const [bom, body] = splitBom(text), toml = tomlSections(body), gone = new Set()
  for (const r of rulesIn(toml).filter(r => r.block === block)) {
    let { end } = r
    while (end < toml.lines.length && !toml.lines[end].trim()) end++
    for (let i = r.start; i < end; i++) gone.add(i)
  }
  return bom + toml.lines.filter((_, i) => !gone.has(i)).join('')
}
/** Puts the rules that `old` has back after what they followed there, and after the comments that were in between, if those are still the same. */
function putRuleBack(text, block, old) {
  const [bom, body] = splitBom(text), was = tomlSections(splitBom(old)[1]), eol = /\r\n/.test(body) ? '\r\n' : '\n', partsOf = toml => [{ start: 0, end: toml.sections[0]?.start ?? toml.lines.length, header: '' }, ...toml.sections]
  const sayOf = (toml, s) => toml.lines.slice(s.start, contentEnd(toml.lines, s)).map(l => l.trim()).join('\n')
  let out = body
  for (const rule of rulesIn(was).filter(r => r.block === block)) {
    const now = tomlSections(out), parts = partsOf(was), i = parts.findIndex(s => s.header && s.start === rule.start), prev = parts[i - 1], like = partsOf(now).filter(s => s.header === prev.header || prev.header && s.header && sameHeader(s.header, prev.header))
    const after = like.find(s => sayOf(now, s) === sayOf(was, prev)) ?? like.at(-1) ?? partsOf(now).at(-1), gap = was.lines.slice(contentEnd(was.lines, prev), rule.start).map(l => l.trim())
    const from = contentEnd(now.lines, after), there = now.lines.slice(from, from + gap.length).map(l => l.trim()), line = same(there, gap) ? from + gap.length : from
    const before = now.lines.slice(0, line), rest = now.lines.slice(line), raw = was.lines.slice(rule.start, rule.end).map(l => l.replace(/\r?\n$/, '') + eol)
    if (before.length && !before.at(-1).endsWith('\n')) before.push(eol)
    if (rest.length && rest[0].trim()) raw.push(eol)
    out = [...before, ...raw, ...rest].join('')
  }
  return bom + out
}

// ---- the list of rules in the settings of OpenCode 2 ----
const RULES = ['permissions'], JSONC = { jsonc: true }
const placesOfRule = (list, rule) => list.flatMap((r, i) => r && Object.keys(r).length === 3 && Object.keys(rule).every(k => r[k] === rule[k]) ? [i] : [])
export const countRules = (list, rule) => placesOfRule(list, rule).length
/** Where a rule that `old` has goes back to in `now`: the last rule that covers a skill counts, so it must be between the same ones as before. */
function placeAgain(now, old, rule) {
  const was = placesOfRule(old, rule).at(-1), all = (list, x) => list.flatMap((r, i) => same(r, x) ? [i] : [])
  const again = i => { const then = all(old, old[i]), there = all(now, old[i]); return then.length === there.length ? there[then.indexOf(i)] : undefined }
  const near = old.map((_, i) => i).filter(i => i !== was), before = near.filter(i => i < was).reverse().map(again).find(i => i !== undefined), after = near.filter(i => i > was).map(again).find(i => i !== undefined)
  if (before === undefined && after === undefined && now.length || before >= after) throw new Error('was edited after this change, and the place of a rule is not known any more')
  return before === undefined ? after ?? 0 : before + 1
}

// ---- the places a change can be in ----
// read: what is there now. write: the text with something else there; `old` is the whole text from before the change, for whoever needs to know where it was.
// toml: the file is TOML, and has to stay one that can be read. writeAll: the same for several changes at once. was / becomes: what the change went from and to. `asked` remembers what Codex said, because every question starts it.
const VIA = {
  json: {
    was: c => c.before, becomes: c => c.after,
    read: (text, c) => getJson(text, c.path, c),
    write(text, c, value, old) {
      if (old !== undefined && c.of && getJson(text, c.of, c) === undefined) throw new Error('was edited after this change, and what it was about is not there any more')
      let next = setJson(text, c.path, value, c)
      // Objects that the change had to create go away with it, once they are empty.
      if (old !== undefined && value === undefined) for (let n = c.path.length - 1; n > 0; n--) {
        const outer = c.path.slice(0, n)
        if (JSON.stringify(getJson(next, outer, c)) !== '{}' || getJson(old ?? '', outer, c) !== undefined) break
        next = setJson(next, outer, undefined, c)
      }
      return next
    },
  },
  'opencode-rule': {
    was: c => c.before, becomes: c => c.after,
    read(text, c) { const list = getJson(text, RULES, JSONC); return Array.isArray(list) ? countRules(list, c.rule) : undefined },
    write(text, c, value, old) {
      const list = getJson(text, RULES, JSONC), at = placesOfRule(list, c.rule)
      return value < at.length ? dropItem(text, RULES, at.at(-1)) : addItem(text, RULES, c.rule, old === undefined ? undefined : placeAgain(list, getJson(old ?? '', RULES, JSONC) ?? [], c.rule))
    },
  },
  'toml-table': {
    toml: true,
    was: c => c.block.trimEnd(), becomes: () => undefined,
    read(text, c) { const toml = tomlSections(text), at = tableAt(toml, c.header); return at && toml.block(at) },
    write: (text, c, value, old) => value === undefined ? removeTable(text, c.header) : putTableBack(text, c.header, old),
  },
  'toml-bool': {
    toml: true,
    was: c => c.before, becomes: c => c.after,
    read: tomlSwitch, write: writeBool,
  },
  'codex-rule': {
    toml: true,
    was: c => c.block, becomes: () => undefined,
    read: (text, c) => codexRules(text).includes(c.block) ? c.block : undefined,
    write: (text, c, value, old) => value === undefined ? withoutRule(text, c.block) : putRuleBack(text, c.block, old),
  },
  'codex-skill': {
    toml: true,
    was: c => c.before, becomes: c => c.after,
    read(text, c, asked) {
      if (!asked.has(text)) askCodex(text, [], c, asked)
      try { return asked.get(text).get(fs.realpathSync(c.skill)) } catch { return undefined }
    },
    writeAll: (text, run, valueOf, asked) => askCodex(text, run.map(c => ({ skill: c.skill, enabled: valueOf(c) })), run[0], asked),
  },
}
/** What a text is after one change that needs no answer from Codex. */
export const changedText = (text, c) => VIA[c.via].write(text, c, VIA[c.via].becomes(c))
/** Changes to one file in the runs that are written in one go. Codex is started for every write, so skills that follow each other share one. */
function runsOf(changes) {
  const runs = []
  for (const c of changes) {
    const last = runs.at(-1), joins = VIA[c.via].writeAll && last?.[0].via === c.via && last[0].cwd === c.cwd && !last.some(o => o.skill === c.skill)
    joins ? last.push(c) : runs.push([c])
  }
  return runs
}
/** The text with valueOf(change) at the place of every change of a run. */
function writeAll(text, run, valueOf, old, asked) {
  const [c] = run, via = VIA[c.via]
  return via.writeAll ? via.writeAll(text, run, valueOf, asked) : via.write(text, c, valueOf(c), old)
}
function askCodex(text, edits, c, asked) {
  const answer = editCodexSkills(text, edits, { cwd: c.cwd })
  if (!answer.ok) throw new Error(`could not be changed by Codex: ${answer.why}`)
  asked.set(text, answer.before).set(answer.text, answer.after)
  return answer.text
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
/** The same, with the file in front of what went wrong. Nothing here quotes the text. */
const inFile = (file, fn) => { try { return fn() } catch (err) { if (err instanceof Refusal || err.code) throw err; return refuse(file, err.message) } }

// ---- our own temporary files ----
const tag = () => `${process.pid}-${crypto.randomBytes(4).toString('hex')}`
const tempBeside = (p, name = `.${path.basename(p)}.mamemop-tmp-${tag()}`) => path.join(path.dirname(p), name)
const quietly = (cmd, ...args) => { try { execFileSync(cmd, args, { stdio: 'ignore' }) } catch {} }
/**
 * Removes something that mamemop made. A copy can have taken over a lock or a rule against deleting it, so that goes first, one file or folder at a time:
 * a recursive chmod would follow the links in a folder and change files that are not ours.
 */
function removeOwn(p) {
  const st = lstatOrMissing(p)
  if (!st) return
  try { return st.isDirectory() ? fs.rmSync(p, { recursive: true }) : fs.unlinkSync(p) } catch (err) { if (!DARWIN) throw err }
  const unlock = at => {
    const st = lstatOrMissing(at)
    if (!st || st.isSymbolicLink()) return
    quietly('/bin/chmod', '-N', at)
    quietly('/usr/bin/chflags', 'nouchg', at)
    if (st.isDirectory()) { fs.chmodSync(at, 0o700); for (const name of fs.readdirSync(at)) unlock(path.join(at, name)) }
  }
  unlock(p)
  fs.rmSync(p, { recursive: true, force: true })
}
const dropOwn = p => { try { removeOwn(p); return true } catch { return false } }

/** With extended attributes and access rules, which Node does not copy. */
function copyFile(from, to) {
  if (!DARWIN) return fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL)
  try { execFileSync('/bin/cp', ['-p', from, to], { stdio: ['ignore', 'ignore', 'pipe'] }) } catch (err) { copyFailed(err, to) }
}
function copyFolder(from, to) { try { execFileSync('/bin/cp', ['-pRP', from, to], { stdio: ['ignore', 'ignore', 'pipe'] }) } catch (err) { copyFailed(err, to) } }
function copyFailed(err, to) {
  const full = /No space left/.test(String(err.stderr))
  throw Object.assign(new Error('copy failed'), { code: full ? 'ENOSPC' : 'EIO', path: to })
}
/** A file next to `p` with this content, which only has to be renamed. `like`: the file whose attributes it takes over. */
function stageFile(p, bytes, { mode, like = null }) {
  const temp = tempBeside(p)
  try {
    if (like && DARWIN) {
      copyFile(like, temp)
      fs.chmodSync(temp, 0o600)
      fs.writeFileSync(temp, bytes)
    } else fs.writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' })
    fs.chmodSync(temp, mode)
    return temp
  } catch (err) { dropOwn(temp); throw err }
}
/** `temp` becomes `p`, where nothing may be. */
function placeNew(temp, p) { fs.linkSync(temp, p); fs.unlinkSync(temp) }

// ---- one mamemop at a time ----
const lockOwner = root => { try { return Number.parseInt(fs.readFileSync(path.join(root, LOCK), 'utf8'), 10) || null } catch { return null } }
export const busy = where => { const pid = lockOwner(placeOf(where).root); return pid !== null && alive(pid) }
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
/** Runs fn(stillMine) while no other mamemop can write. The folder is only kept when something is in it. */
function locked(root, fn) {
  const file = path.join(root, LOCK), me = tag(), own = ownLock(root, me)
  const stillMine = () => {
    for (let tries = 0; ; tries++) try {
      if (fs.readFileSync(file, 'utf8') === me) return
      break
    } catch (err) { if (!isMissing(err)) throw err; if (tries > 20) break; pause(1) } // another window can have it in its hands for a moment, see clearDead
    throw new Refusal('Another mamemop started to change files. Please try again.')
  }
  try {
    for (let tries = 0; ; tries++) { // complete before it gets the name that counts, so a lock is never empty
      fs.mkdirSync(root, { recursive: true, mode: 0o700 })
      try { fs.writeFileSync(own, me, { mode: 0o600, flag: 'wx' }); break } catch (err) { if (!isMissing(err) || tries > 20) throw err } // another window has just removed the empty folder
    }
    for (let tries = 0; ; tries++) {
      try { fs.linkSync(own, file); break } catch (err) { if (err.code !== 'EEXIST') throw err }
      const pid = lockOwner(root)
      if (tries < 20 && !(pid && alive(pid))) { clearDead(root); continue }
      throw new Refusal(`Another mamemop is changing files right now${pid ? ` (process ${pid})` : ''}. Please try again.`)
    }
    try { stillMine(); return fn(stillMine) } finally { try { stillMine(); fs.unlinkSync(file) } catch {} }
  } finally {
    try { fs.unlinkSync(own) } catch {}
    try { fs.rmdirSync(root) } catch {}
  }
}
const ownLock = (root, me) => path.join(root, `.lock-${me}`) // there for exactly as long as its owner is at work
/** Two windows can find the same dead lock. Whoever moves it away looks again at what it got, and gives back one that is in use. */
function clearDead(root) {
  const file = path.join(root, LOCK), aside = path.join(root, `.lock-dead-${tag()}`)
  try { fs.renameSync(file, aside) } catch (err) { if (isMissing(err)) return; throw err }
  const owner = fs.readFileSync(aside, 'utf8'), pid = Number.parseInt(owner, 10), inUse = () => pid && alive(pid) && lstatOrMissing(ownLock(root, owner)) !== null
  if (inUse()) {
    try { fs.linkSync(aside, file) } catch (err) { if (err.code !== 'EEXIST') throw err }
    if (!inUse() && lockOwner(root) === pid) fs.unlinkSync(file) // it was finished in the meantime, and could not remove what was not there
  }
  fs.unlinkSync(aside)
}

// ---- records ----
const manifestOf = dir => path.join(dir, 'manifest.json')
const TREE = /^data\/tree-\d+$/
const RESTORES = { file: 'file', dir: 'dir', symlink: 'symlink', absent: 'remove' }
const isId = id => typeof id === 'string' && id !== '' && !id.startsWith('.') && !/[/\\\0]/.test(id)

/** A record of today's or of the first format, where every item was a whole path and only a hash is left of what the change made of it. */
function readRecord(root, id) {
  if (!isId(id)) throw new Error('invalid backup id')
  const dir = path.join(root, id), file = manifestOf(dir)
  if (!lstatOrMissing(file)) throw unusable(`backup not found: ${id}. It was undone already, or its folder is gone`)
  const text = fs.readFileSync(file, 'utf8')
  let m
  try { m = JSON.parse(text) } catch { throw unusable(`invalid backup manifest: ${id}`) }
  if (m?.kind !== 'rollback') throw new Error(`backup ${id} is ${m?.kind || 'unknown'}; only rollback backups can be restored`)
  const old = m.version !== 2
  const changes = old ? (Array.isArray(m.items) ? m.items : []).map(({ path: p, after, ...before }) => ({ via: 'path', path: p, before, after })) : m.changes
  const known = c => c.via === 'path' ? Object.hasOwn(RESTORES, c.before?.kind) : c.via === 'tree' ? !old && ['dir', 'symlink'].includes(c.identity?.kind) && TREE.test(c.to) : Object.hasOwn(VIA, c.via)
  if (!Array.isArray(changes) || !changes.every(known)) throw unusable(`backup ${id} has something in it that this mamemop does not know`)
  return { ...m, id, dir, old, changes, state: old ? 'done' : m.state }
}
export function readRecords(where) {
  const { root } = placeOf(where)
  let names = []
  try { names = fs.readdirSync(root) } catch {}
  return names.filter(isId).flatMap(id => { try { return [readRecord(root, id)] } catch { return [] } }).sort((a, b) => a.createdAt < b.createdAt ? 1 : -1)
}
function writeManifest({ dir, old, ...manifest }, to = dir) {
  const temp = path.join(to, `manifest.json.new-${tag()}`)
  try { fs.writeFileSync(temp, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); fs.renameSync(temp, manifestOf(to)) } catch (err) { dropOwn(temp); throw err }
}
function mark(record, state) {
  if (record.old) return // only ever undone, and each step of that can be repeated
  writeManifest({ ...record, state, pid: process.pid })
  record.state = state
}
/** Renamed first, so that half a record is never taken for a whole one. One that still has a folder or a link in it that was moved there is the only one there is, and stays. */
function removeRecord({ dir, changes }) {
  try { if (changes.some(c => c.via === 'tree' && lstatOrMissing(path.join(dir, c.to)))) return false } catch { return false }
  const gone = path.join(path.dirname(dir), `.gone-${tag()}`)
  try { fs.renameSync(dir, gone) } catch { return false }
  return dropOwn(gone)
}
function saved(record, ref) {
  let bytes = null
  try { bytes = fs.readFileSync(path.join(record.dir, ref.backup)) } catch (err) { if (!isMissing(err) && err.code !== 'EISDIR') throw err }
  if (!bytes || (ref.sha1 && sha1(bytes) !== ref.sha1)) throw unusable(`backup ${record.id} is incomplete or damaged`)
  return bytes
}

/** What has to be looked at and written as one: a settings file with all its changes, or a path. */
function unitsOf(changes) {
  const units = [], files = new Map()
  for (const c of changes) {
    if (c.via === 'tree') { units.push({ path: c.from, tree: true, change: c }); continue }
    if (c.via === 'path') { units.push({ path: c.path, change: c }); continue }
    let real = c.file
    try { real = fs.realpathSync(c.file) } catch {}
    if (!files.has(real)) { files.set(real, { file: c.file, changes: [] }); units.push(files.get(real)) }
    files.get(real).changes.push(c)
  }
  return units
}

// ---- applying ----
const inToml = unit => unit.changes.some(c => VIA[c.via].toml)
const mustReadToml = (file, text) => { if (!isToml(text ?? '')) refuse(file, UNREADABLE_TOML) }
/** What every unit will be, computed and checked. Nothing is written. */
function prepare(unit, asked, root) {
  if (unit.tree) return prepareTree(unit, root)
  if (unit.path) return preparePath(unit)
  const at = openConfig(unit.file), old = textOf(at.bytes, unit.file)
  if (inToml(unit)) mustReadToml(unit.file, old)
  const text = inFile(unit.file, () => runsOf(unit.changes).reduce((text, run) => {
    const via = VIA[run[0].via], next = writeAll(text, run, via.becomes, undefined, asked)
    if (inToml(unit) && !isToml(next)) refuse(unit.file, 'could not be changed without breaking it')
    for (const c of run) if (!same(via.read(text, c, asked), via.was(c))) refuse(unit.file, 'was changed since the preview. Please look again')
    for (const c of run) if (!same(via.read(next, c, asked), via.becomes(c))) refuse(unit.file, 'could not be changed so that it takes effect')
    return next
  }, old ?? ''))
  return { ...unit, at, to: Buffer.from(text) }
}
function preparePath({ path: p, change }) {
  const { after } = change, state = stateOf(p), st = lstatOrMissing(p)
  if (change.before !== undefined && change.before !== state) refuse(p, 'was changed since the preview. Please look again')
  if (/^(other|unreadable)/.test(state)) refuse(p, 'cannot be read completely, so there would be no way back')
  mustTakeFiles(p)
  if (st?.isFile()) { mustBeOurs(p, st); mustAllow(p, fs.constants.R_OK | fs.constants.W_OK) }
  const entries = []
  if (st?.isDirectory()) (function walk(dir, rel) {
    mustAllow(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK)
    for (const name of fs.readdirSync(dir).sort()) {
      const at = path.join(dir, name), st = fs.lstatSync(at), entry = { rel: rel + name, mode: modeOf(st) }
      if (st.isSymbolicLink()) entries.push({ ...entry, kind: 'symlink', target: fs.readlinkSync(at) })
      else if (st.isDirectory()) { entries.push({ ...entry, kind: 'dir' }); walk(at, `${rel}${name}/`) }
      else if (!st.isFile()) refuse(at, 'is not a regular file')
      else {
        try { fs.accessSync(at, fs.constants.W_OK) } catch (err) { if (err.code === 'EPERM') refuse(at, REASONS.EPERM) }
        entries.push({ ...entry, kind: 'file', bytes: st.size, sha1: sha1File(at) })
      }
    }
  })(p, '')
  const kind = !st ? 'absent' : st.isSymbolicLink() ? 'symlink' : st.isFile() ? 'file' : 'dir'
  return { path: p, change, state, before: { kind, ...(st && { mode: modeOf(st) }), ...(kind === 'symlink' && { target: fs.readlinkSync(p) }), ...(kind === 'dir' && { entries }) }, after }
}
/** What is inside is not listed again here: check() does that once it has been moved, when nothing can reach it by its old name any more. */
function prepareTree(unit, root) {
  const { path: p, change: { identity } } = unit, st = lstatOrMissing(p), changed = () => refuse(p, 'was changed since the preview. Please look again')
  if (!st || String(fs.lstatSync(p, { bigint: true }).ino) !== identity.ino || modeOf(st).toString(8) !== identity.mode) changed()
  if (st.isSymbolicLink() ? identity.kind !== 'symlink' || fs.readlinkSync(p) !== identity.target : identity.kind !== 'dir' || !st.isDirectory()) changed()
  mustTakeFiles(p)
  if (st.isDirectory()) mustAllow(p, fs.constants.W_OK) // moving a folder changes what is above it
  let home = root
  while (!lstatOrMissing(home) && home !== path.dirname(home)) home = path.dirname(home)
  if (fs.statSync(home).dev !== st.dev) refuse(p, REASONS.EXDEV)
  return unit
}
/** Does the undo copy still have everything that was moved there? Numbers that another disk or another Mac gives out anew do not count, nor does what was added since. */
function mustBeWhole(at, identity) {
  const st = lstatOrMissing(at), harmed = () => refuse(at, 'is not complete any more, or was changed, so nothing was put back')
  if (identity.kind === 'symlink') return st.isSymbolicLink() && fs.readlinkSync(at) === identity.target || harmed()
  if (!st.isDirectory()) harmed()
  const say = line => { const { kind, what, rel } = entryOf(line); return `${kind} ${kind === 'f' ? what.replace(/\d{9}$/, '') : what} ${rel}` }, there = new Set(identityOf(at).entries.map(say))
  if (!identity.entries.every(line => there.has(say(line)))) harmed()
}
const canBeRead = file => { try { fs.accessSync(file, fs.constants.R_OK); return fs.statSync(file).isFile() } catch { return false } }
function missingFolders(p) {
  const out = []
  for (let dir = path.dirname(p); !lstatOrMissing(dir) && dir !== path.dirname(dir); dir = path.dirname(dir)) out.push(dir)
  return out // the deepest first
}

/** Writes the record, complete or not at all. */
function save(units, { label, homeDir, root }) {
  const newest = Date.parse(readRecords({ homeDir, backupRoot: root })[0]?.createdAt) || 0
  const createdAt = new Date(Math.max(Date.now(), newest + 1)).toISOString() // never the same twice, so the order is always known
  const name = `${createdAt.replace(/[:.]/g, '-')}-${String(label).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'plan'}`
  let id = name
  for (let n = 2; lstatOrMissing(path.join(root, id)); n++) id = `${name}-${n}`
  const temp = path.join(root, `.new-${tag()}`), data = path.join(temp, 'data')
  try {
    fs.mkdirSync(temp, { mode: 0o700 }); fs.mkdirSync(data, { mode: 0o700 })
    let n = 0
    const keep = (bytes, mode) => { const backup = `data/file-${n++}`; fs.writeFileSync(path.join(temp, backup), bytes, { mode: 0o600, flag: 'wx' }); return { backup, sha1: sha1(bytes), mode, bytes: bytes.length } }
    const changes = units.flatMap(u => {
      const created = missingFolders(u.path ?? u.at.real), lands = landingOf(u.path ?? u.file, !u.path)
      // file: for whoever only wants to know what a change is about. skill: whether an undo has to give back a skill that can be read.
      if (u.tree) return [{ via: 'tree', agent: u.change.agent, file: u.path, from: u.path, to: `data/tree-${n++}`, identity: u.change.identity, skill: canBeRead(path.join(u.path, 'SKILL.md')), created, lands }]
      if (!u.path) {
        const old = u.at.bytes === null ? null : keep(u.at.bytes, u.at.mode), now = keep(u.to, u.at.mode ?? 0o600)
        return u.changes.map(c => ({ ...c, old, new: now, created, lands }))
      }
      const before = { ...u.before }, copy = `data/${before.kind === 'dir' ? 'tree' : 'file'}-${n++}`, to = path.join(temp, copy)
      if (before.kind === 'file') {
        copyFile(u.path, to); fs.chmodSync(to, 0o600)
        Object.assign(before, { backup: copy, sha1: sha1File(to), bytes: fs.statSync(to).size })
      } else if (before.kind === 'dir') {
        copyFolder(u.path, to); fs.chmodSync(to, 0o700)
        before.entries = before.entries.map(e => {
          if (e.kind !== 'symlink') fs.chmodSync(inTree(to, e.rel), e.kind === 'dir' ? 0o700 : 0o600)
          return e.kind === 'file' ? { ...e, backup: `${copy}/${e.rel}` } : e
        })
      }
      if (stateOf(u.path) !== u.state) refuse(u.path, 'was changed just now by something else. Please look again')
      return [{ via: 'path', path: u.path, before, after: u.after.kind === 'symlink' ? `symlink:${u.after.target}` : 'absent', created, lands }]
    })
    const record = { version: 2, id, kind: 'rollback', label: String(label), createdAt, homeDir, pid: process.pid, state: 'applying', changes, dir: path.join(root, id), old: false }
    for (const c of changes) if (c.before?.kind === 'file' || c.before?.kind === 'dir') for (const f of [c.before, ...(c.before.entries || [])]) if (f.kind === 'file') saved({ ...record, dir: temp }, f)
    writeManifest(record, temp)
    fs.renameSync(temp, record.dir)
    return record
  } catch (err) { dropOwn(temp); throw err }
}

// ---- steps: each has everything ready before the first one is made, and can be taken back ----
/** Turns the content of a settings file from what was read into `to`; null is no file. */
function textStep({ real, bytes, mode, stamp }, to) {
  let temp = null, made = false
  if (to !== null) {
    fs.mkdirSync(path.dirname(real), { recursive: true, mode: 0o700 })
    temp = stageFile(real, to, { mode: mode ?? 0o600, like: bytes === null ? null : real })
  }
  const step = {
    commit() {
      if (!sameBytes(bytes, lstatOrMissing(real) ? fs.readFileSync(real) : null)) refuse(real, 'was saved by something else just now. Please look again')
      if (to !== null && bytes === null) placeNew(temp, real)
      else {
        if (stampOf(real) !== stamp) refuse(real, 'was saved by something else just now. Please look again') // the very last look, with nothing between it and the next line
        to === null ? fs.unlinkSync(real) : fs.renameSync(temp, real)
      }
      made = true
    },
    back() {
      if (!made) return
      const again = textStep({ real, bytes: to, mode, stamp: stampOf(real) }, bytes)
      try { again.commit() } finally { again.drop() }
    },
    drop: () => temp && dropOwn(temp),
    finish() {},
  }
  return step
}
/** Turns a path from one thing into another. from and to are what records say of a path, `state` is what stateOf() says of `from`. */
function pathStep(record, p, from, to, state) {
  let temp = null, aside = null, begun = false
  if (to.kind !== 'absent') fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 })
  if (to.kind === 'file' && (to.content || from.kind === 'file')) temp = stageFile(p, to.content ?? saved(record, to), { mode: to.mode, like: from.kind === 'file' ? p : null })
  else if (to.kind === 'file' || to.kind === 'dir') {
    temp = tempBeside(p)
    try {
      if (to.kind === 'dir') stageFolder(record, to, temp)
      else { copyFile(path.join(record.dir, to.backup), temp); fs.chmodSync(temp, to.mode) }
    } catch (err) { dropOwn(temp); throw err }
  }
  return {
    commit() {
      const folderOfOurs = from.kind === 'dir' && to.kind === 'absent' // one that a change had to make. What was in it is gone by now, and if not, it stays
      if (!folderOfOurs && stateOf(p) !== state) refuse(p, 'was changed just now by something else. Please look again')
      begun = true
      if (from.kind === 'file' && to.kind === 'file') return fs.renameSync(temp, p)
      if (folderOfOurs) return fs.rmdirSync(p)
      if (from.kind === 'dir') { const at = tempBeside(p); fs.renameSync(p, at); aside = at } else if (from.kind !== 'absent') fs.unlinkSync(p)
      if (to.kind === 'symlink') fs.symlinkSync(to.target, p)
      else if (to.kind === 'file') placeNew(temp, p)
      else if (to.kind === 'dir') { if (lstatOrMissing(p)) refuse(p, 'is taken by something new'); fs.renameSync(temp, p) }
    },
    back() {
      const now = stateOf(p)
      if (!begun || now === state) return
      if (now !== 'absent' && !isAsRecorded(record, to, p)) refuse(p, 'was changed just now by something else')
      if (aside) { if (now !== 'absent') fs.unlinkSync(p); fs.renameSync(aside, p); aside = null; return }
      const again = pathStep(record, p, now === 'absent' ? { kind: 'absent' } : to, from, now)
      try { again.commit() } finally { again.drop(); again.finish() }
    },
    drop: () => temp && dropOwn(temp),
    finish: () => aside && dropOwn(aside),
  }
}
/** Moves a folder or a link, so that it is the very same one afterwards. It is never copied: then something of it could get lost. */
function moveStep(from, to) {
  const which = p => { const st = lstatOrMissing(p); return st && `${st.dev}:${st.ino}` }, id = which(from)
  let made = [], moved = false
  const move = (a, b) => {
    if (which(a) !== id) refuse(a, 'was changed just now by something else. Please look again')
    if (lstatOrMissing(b)) refuse(b, 'is taken by something new')
    fs.renameSync(a, b)
  }
  return {
    commit() {
      made = missingFolders(to)
      if (made.length) fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 })
      move(from, to); moved = true
    },
    back() {
      if (moved) move(to, from)
      moved = false
      for (const dir of made) try { fs.rmdirSync(dir) } catch {}
    },
    drop() {}, finish() {},
  }
}
function stageFolder(record, { backup, entries = [], mode }, temp) {
  const tree = backup ?? entries.find(e => e.kind === 'file')?.backup.split('/').slice(0, 2).join('/'), from = tree && path.join(record.dir, tree)
  if (from && lstatOrMissing(from)) { copyFolder(from, temp); fs.chmodSync(temp, 0o700) } else fs.mkdirSync(temp, { mode: 0o700 })
  for (const e of entries) { // the first format kept only the files as files
    const at = inTree(temp, e.rel)
    if (e.kind === 'dir') fs.mkdirSync(at, { recursive: true })
    else if (e.kind === 'symlink' && !lstatOrMissing(at)) fs.symlinkSync(e.target, at)
  }
  for (const e of [...entries].reverse()) if (e.kind !== 'symlink') fs.chmodSync(inTree(temp, e.rel), e.mode) // the folder itself comes last: a read-only one takes no files
  fs.chmodSync(temp, mode)
}
/** Is this path as the record has it from before the change? Throws when the path cannot be looked at. */
function isAsRecorded(record, item, at) {
  const st = lstatOrMissing(at)
  if (item.kind === 'absent') return !st
  if (!st) return false
  if (item.kind === 'symlink') return st.isSymbolicLink() && fs.readlinkSync(at) === item.target
  if (typeof item.mode === 'number' && modeOf(st) !== item.mode) return false
  try {
    if (item.kind === 'file') return st.isFile() && sameBytes(fs.readFileSync(at), item.content ?? saved(record, item))
    return st.isDirectory() && (!item.entries || (fs.readdirSync(at, { recursive: true }).length === item.entries.length && item.entries.every(e => isAsRecorded(record, e, inTree(at, e.rel)))))
  } catch (err) { if (err.code === 'BACKUP_UNUSABLE') throw err; return false }
}

/** Runs all steps, or none: when one fails, those before it are taken back. `whole` is false when that failed too. */
function runSteps(makers, stillMine, check) {
  const steps = []
  try {
    for (const make of makers) steps.push(make())
    stillMine()
    for (const step of steps) step.commit()
    check()
  } catch (err) {
    let whole = true
    for (const step of steps) step.drop() // makes room first, in case the disk is full
    for (const step of [...steps].reverse()) try { step.back() } catch { whole = false }
    return { ok: false, why: reasonOf(err), whole }
  }
  for (const step of steps) { step.drop(); step.finish() }
  return { ok: true }
}
/** Does the file hold what it should, or at least the changed places, if something else has saved it since? */
function mustHold(unit, bytes, value, asked) {
  const now = lstatOrMissing(unit.at.real) ? fs.readFileSync(unit.at.real) : null
  if (sameBytes(now, bytes)) return
  const text = textOf(now, unit.file) ?? ''
  inFile(unit.file, () => { for (const c of unit.changes) if (!same(VIA[c.via].read(text, c, asked), value(c))) refuse(unit.file, 'was saved by something else at the same moment, so the change was taken back') })
}
/** Folders that a change had to make, if nothing else is in them now. */
function tidyFolders(changes) { for (const dir of changes.flatMap(c => c.created || []).sort((a, b) => b.length - a.length)) try { fs.rmdirSync(dir) } catch {} }

/**
 * Makes all changes of a plan { label, changes }, or none.
 * `plan` can also be a function that makes the plan. It is asked again when no other mamemop can write any more, and what it says then has to be what the user
 * saw: `expect` is the `seen` of the plan they confirmed. If it is not, or if there is no plan any more (null), nothing is written and the answer has moved: true.
 * { ok: true, id, dir }, or { ok: false, why } with `kept`, the folder of the record, when not everything could be put back.
 */
export function applyChanges(plan, { expect, ...where } = {}) {
  const { homeDir, root } = placeOf(where), asked = new Map()
  try {
    return locked(root, stillMine => {
      const now = typeof plan === 'function' ? plan() : plan
      if (!now || (expect !== undefined && !same(now.seen, expect))) return { ok: false, moved: true, plan: now }
      const units = unitsOf(now.changes).map(u => prepare(u, asked, root)), record = save(units, { label: now.label, homeDir, root }), kept = unitsOf(record.changes)
      const done = runSteps(units.map((u, i) => () => u.tree ? moveStep(u.path, path.join(record.dir, kept[i].change.to)) : u.path ? pathStep(record, u.path, kept[i].change.before, u.after, u.state) : textStep(u.at, u.to)), stillMine, () => {
        for (const u of units) if (!u.path) mustHold(u, u.to, c => VIA[c.via].becomes(c), asked)
        for (const u of kept) if (u.tree ? !same(identityOf(path.join(record.dir, u.change.to)), u.change.identity) || lstatOrMissing(u.path) : u.path && stateOf(u.path) !== u.change.after) refuse(u.path, 'was changed just now by something else. Please look again')
        mark(record, 'done')
      })
      if (done.ok) { prune({ homeDir, backupRoot: root }); return { ok: true, id: record.id, dir: record.dir } }
      const back = done.whole || takeBack(record, stillMine).ok
      if (back) { tidyFolders(record.changes); removeRecord(record) }
      return { ok: false, why: done.why, kept: back ? null : record.dir }
    })
  } catch (err) { if (err instanceof Refusal || err.code) return { ok: false, why: reasonOf(err) }; throw err }
}
/** Would this change be refused, whatever else is in the plan? The reason, or null. Writes nothing. */
export function refusalOf(change, where) {
  try { prepare(unitsOf([change])[0], new Map(), placeOf(where).root); return null } catch (err) { if (err instanceof Refusal || err.code) return reasonOf(err); throw err }
}

/** Records of settings files hold every private value in them, so only the newest stay. One with a folder or a script in it can be the only copy, and stays. */
function prune(where) {
  for (const r of readRecords(where).filter(r => !r.old && r.state === 'done' && r.changes.every(c => c.via !== 'path' && c.via !== 'tree')).slice(KEEP)) removeRecord(r)
}

// ---- undoing ----
/**
 * What undoing would do to one unit. exact: nothing else touched it, so it goes back to the last byte. spot: only the changed place goes back, and what was
 * edited since stays. already: it is as it was. blocked: `why` says what is in the way. seen: what is there now, to be compared with later.
 */
function judge(record, unit, asked) {
  const p = unit.path ?? unit.file, first = unit.change ?? unit.changes[0], row = { path: p, restoreTo: unit.path ? RESTORES[(first.before ?? first.identity).kind] : first.old ? 'file' : 'remove' }
  let seen = null
  try {
    if (!record.old) {
      const lands = seen = landingOf(p, !unit.path)
      if (first.lands !== lands) refuse(p, `leads somewhere else now than when it was changed (${first.lands ? short(first.lands) : 'unknown'}), so nothing was put back`)
    }
    if (unit.tree) return { ...row, ...judgeTree(record, unit, state => { seen = state }), seen }
    if (unit.path) return { ...row, ...judgePath(record, unit, state => { seen = state }), seen }
    const at = openConfig(unit.file), { bytes } = at, old = first.old && saved(record, first.old), now = saved(record, first.new)
    seen = [at.real, bytes && sha1(bytes), at.mode].join(':')
    const found = (state, to) => ({ ...row, state, seen, at, to })
    if (sameBytes(bytes, old)) return found('already')
    if (bytes === null) refuse(unit.file, 'was deleted after this change')
    if (sameBytes(bytes, now)) return found(at.mode === first.new.mode ? 'exact' : 'spot', old)
    if (inToml(unit)) mustReadToml(unit.file, textOf(bytes, unit.file))
    const before = textOf(old, unit.file), text = inFile(unit.file, () => runsOf([...unit.changes].reverse()).reduce((text, run) => {
      const via = VIA[run[0].via], todo = run.filter(c => !same(via.read(text, c, asked), via.was(c))) // the others are as they were already
      if (!todo.length) return text
      if (!todo.every(c => same(via.read(text, c, asked), via.becomes(c)))) refuse(unit.file, 'was edited after this change, in the same place')
      const next = writeAll(text, todo, via.was, before, asked)
      if (inToml(unit) && !isToml(next)) refuse(unit.file, 'was edited after this change, and putting it back would leave a file that cannot be read')
      return todo.every(c => same(via.read(next, c, asked), via.was(c))) ? next : refuse(unit.file, 'was edited after this change, so that it cannot be put back')
    }, textOf(bytes, unit.file)))
    const to = Buffer.from(text)
    return sameBytes(to, bytes) ? found('already') : found('spot', old === null && /^\uFEFF?\s*(\{\s*\})?\s*$/.test(text) ? null : to)
  } catch (err) {
    if (!(err instanceof Refusal) && !err.code || err.code === 'BACKUP_UNUSABLE') throw err
    return { ...row, state: 'blocked', why: reasonOf(err), seen }
  }
}
function judgeTree(record, { path: p, change: { to, identity } }, note) {
  const at = path.join(record.dir, to), kept = lstatOrMissing(at), there = lstatOrMissing(p)
  note([there && `${there.dev}:${there.ino}`, kept && sha1(JSON.stringify(identityOf(at)))].join())
  if (!kept) {
    if (there && String(there.ino) === identity.ino) return { state: 'already' }
    throw unusable(`backup ${record.id} is incomplete or damaged`)
  }
  if (there) refuse(p, 'is taken by something new, which will not be overwritten')
  mustBeWhole(at, identity)
  mustTakeFiles(p)
  return { state: 'exact', from: at }
}
function judgePath(record, { path: p, change: { before, after } }, note) {
  for (const f of [before, ...(before.entries || [])]) if (f.kind === 'file') saved(record, f) // never remove anything that cannot be put back
  const state = stateOf(p), st = lstatOrMissing(p)
  note(state)
  if (isAsRecorded(record, before, p)) return { state: 'already' }
  const halfway = record.state !== 'done' && state === 'absent'
  if (after === undefined) refuse(p, 'cannot be compared: this old backup does not say what the change left there')
  if (state !== after && !halfway) refuse(p, state === 'absent' ? 'was deleted after this change' : 'was edited after this change')
  mustTakeFiles(p)
  if (st?.isFile()) mustBeOurs(p, st)
  const from = !st ? { kind: 'absent' } : st.isSymbolicLink() ? { kind: 'symlink', target: fs.readlinkSync(p) } : st.isFile() ? { kind: 'file', mode: modeOf(st), content: fs.readFileSync(p) } : { kind: 'dir', mode: modeOf(st) }
  return { state: 'exact', from }
}
const judgeAll = (record, asked) => unitsOf(record.changes).map(u => ({ unit: u, ...judge(record, u, asked) }))
const rowsOf = judged => judged.map(({ path, restoreTo, state, why = null }) => ({ path, restoreTo, state, why }))
const seenOf = judged => judged.map(j => j.seen)

/** A newer change to the same file or path, which has to be undone first, or null. One that cannot be undone any more is not in the way. */
function laterChange(record, where) {
  const names = r => new Set(r.changes.map(c => { const p = c.via === 'path' ? c.path : c.file; try { return c.lands ?? landingOf(p, c.via !== 'path') } catch { return p } })), mine = names(record)
  return readRecords(where).find(r => r.id !== record.id && r.state === 'done' && r.createdAt > record.createdAt && [...names(r)].some(p => mine.has(p)) && (() => {
    try { const all = judgeAll(r, new Map()); return all.every(j => j.state !== 'blocked') && all.some(j => j.state !== 'already') } catch { return false }
  })()) ?? null
}
function judgeUndo(record, where) {
  const judged = judgeAll(record, new Map()), later = laterChange(record, where)
  return later ? judged.map(j => ({ ...j, state: 'blocked', why: `A later change to the same place has to be undone first: ${later.id}` })) : judged
}

/** What undoing this record would do, without writing anything: { id, dir, label, rows: [{ path, restoreTo, state, why }], seen }. Throws when there is no usable backup. */
export function inspectUndo(id, where) {
  const { homeDir, root } = placeOf(where), record = readRecord(root, id), judged = judgeUndo(record, { homeDir, backupRoot: root })
  return { id, dir: record.dir, label: record.label, rows: rowsOf(judged), seen: seenOf(judged) }
}
/**
 * Undoes a record and deletes it. `expect`: the `seen` that inspectUndo gave; if something has changed since, nothing is written and the answer has moved: true.
 * { ok: true, rows, discarded }, or { ok: false, why, rows, seen }, and then every file is as it was before this was called. Throws when there is no usable backup.
 */
export function undoRecord(id, { expect, ...where } = {}) {
  const { homeDir, root } = placeOf(where), record = readRecord(root, id)
  try {
    return locked(root, stillMine => {
      const judged = judgeUndo(readRecord(root, id), { homeDir, backupRoot: root }), about = { id, dir: record.dir, rows: rowsOf(judged), seen: seenOf(judged) }
      if (expect && !same(expect, about.seen)) return { ok: false, moved: true, ...about }
      const done = takeBack(record, stillMine, judged)
      if (done.ok) return { ok: true, ...about, ...settle(record, about.rows) }
      return { ok: false, why: done.why, ...about }
    })
  } catch (err) { if (err instanceof Refusal || err.code && err.code !== 'BACKUP_UNUSABLE') return { ok: false, why: reasonOf(err), id, dir: record.dir, rows: [], seen: [] }; throw err }
}
/** After an undo: the record goes away, unless a link that was put back leads to a skill that is gone. Then its row has dangling: true, and the record stays. */
function settle(record, rows = []) {
  const dangling = new Set(record.changes.filter(c => c.via === 'tree' && c.skill && !canBeRead(path.join(c.from, 'SKILL.md'))).map(c => c.from))
  if (!dangling.size) return { discarded: removeRecord(record) }
  try { mark(record, 'done') } catch {}
  return { discarded: false, rows: rows.map(r => dangling.has(r.path) ? { ...r, dangling: true } : r) }
}
/** Puts back everything in a record, or nothing. Doing it again after it was interrupted goes on where it stopped. */
function takeBack(record, stillMine, judged = judgeAll(record, new Map())) {
  const stuck = judged.filter(j => j.state === 'blocked'), was = record.state
  if (stuck.length) return { ok: false, why: [...new Set(stuck.map(j => j.why))].join('. ') }
  const todo = judged.filter(j => j.state !== 'already').reverse()
  try { mark(record, 'undoing') } catch (err) { return { ok: false, why: reasonOf(err) } }
  const done = runSteps(todo.map(j => () => j.unit.tree ? moveStep(j.from, j.path) : j.unit.path ? pathStep(record, j.path, j.from, j.unit.change.before, j.seen) : textStep(j.at, j.to)), stillMine, () => {
    for (const j of todo) if (!j.unit.path) mustHold({ ...j.unit, at: j.at }, j.to, c => VIA[c.via].was(c), new Map())
    for (const j of todo) if (j.unit.path && !j.unit.tree && !isAsRecorded(record, j.unit.change.before, j.path)) refuse(j.path, 'was changed just now by something else. Please look again')
  })
  if (done.ok) tidyFolders(record.changes)
  else if (was === 'done' && done.whole) try { mark(record, 'done') } catch {}
  return done
}

// ---- after a mamemop that was stopped halfway ----
const TEMP = /\.mamemop-tmp-(\d+)-[0-9a-f]+$/, LITTER = /^\.(?:new|gone|lock|lock-dead)-(\d+)-|^manifest\.json\.new-(\d+)-/
const deadOwner = m => { const pid = Number(m?.[1] ?? m?.[2]); return pid > 0 && (pid === process.pid || !alive(pid)) }
const namesIn = dir => { try { return fs.readdirSync(dir) } catch { return [] } }
/** Temporary files that were left next to what a record was about. A folder among them can be the original, so it waits until everything is back. */
function sweep(record, { folders }) {
  for (const p of new Set(record.changes.flatMap(c => { const p = c.via === 'path' ? c.path : c.file; const all = c.lands ? [p, c.lands] : [p]; try { return [...all, fs.realpathSync(p)] } catch { return all } }))) {
    for (const name of namesIn(path.dirname(p))) {
      const at = path.join(path.dirname(p), name)
      if (name.startsWith(`.${path.basename(p)}.`) && deadOwner(TEMP.exec(name)) && (folders || !lstatOrMissing(at)?.isDirectory())) dropOwn(at)
    }
  }
}
/** Copies of Codex settings whose owner is dead. They can hold private values too. */
function sweepCodexCopies() {
  for (const name of namesIn(os.tmpdir())) if (deadOwner(/^mamemop-codex-(\d+)-/.exec(name))) dropOwn(path.join(os.tmpdir(), name))
}
/** Records of changes that were interrupted. Empty while a mamemop is at work, because then it can be its own. Reads only. */
export const unfinished = where => busy(where) ? [] : readRecords(where).filter(r => r.state !== 'done')

/**
 * Puts back what an interrupted mamemop left half done, and removes its temporary files: [{ id, dir, label, ok, why }], one for every such change.
 * Does nothing while another mamemop is at work. A change that cannot be put back safely stays as it is, with its record.
 */
export function recoverUnfinished(where) {
  const { homeDir, root } = placeOf(where), at = { homeDir, backupRoot: root }
  sweepCodexCopies()
  const litter = () => [root, ...namesIn(root).filter(isId).map(id => path.join(root, id))].flatMap(dir => namesIn(dir).filter(name => deadOwner(LITTER.exec(name))).map(name => path.join(dir, name)))
  if (busy(at) || (!unfinished(at).length && !litter().length)) return []
  try {
    return locked(root, stillMine => {
      litter().filter(p => !path.basename(p).startsWith(`.lock-${process.pid}-`)).forEach(dropOwn)
      const found = readRecords(at).filter(r => r.state !== 'done').map(record => {
        const about = { id: record.id, dir: record.dir, label: record.label }
        try {
          sweep(record, { folders: false })
          const done = takeBack(record, stillMine)
          if (!done.ok) return { ...about, ok: false, why: done.why }
          sweep(record, { folders: true })
          settle(record)
          return { ...about, ok: true, why: null }
        } catch (err) { if (!err.code && !(err instanceof Refusal)) throw err; return { ...about, ok: false, why: reasonOf(err) } }
      })
      // It can also have been stopped after the change was complete, with only the cleaning up left.
      if (found.every(f => f.ok)) for (const record of readRecords(at)) if (!record.old) sweep(record, { folders: true })
      return found
    })
  } catch (err) { if (err instanceof Refusal || err.code) return []; throw err }
}
