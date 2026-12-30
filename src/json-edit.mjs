// Changes one value in JSON text and leaves every other byte as it was: the order, the indentation, the line ends, a byte order mark and, where they are allowed, the comments.
// Messages never quote the text, because settings hold private values.
const BOM = '\uFEFF'
const fail = message => { throw new Error(message) }
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)
const TWICE = 'has the same key twice'

function parse(body) {
  let value
  try { value = JSON.parse(body) } catch { fail('is not valid JSON') }
  return isObject(value) ? value : fail('does not hold a JSON object')
}
const split = text => { const bom = text.startsWith(BOM) ? BOM : ''; return [bom, text.slice(bom.length)] }
const valueAt = (root, path) => path.reduce((at, key) => isObject(at) && Object.hasOwn(at, key) ? at[key] : undefined, root)

// ---- JSON with comments ----
/** The text of a file, from its bytes or already as a string. Refused when it is not UTF-8, because writing it back would change it. */
function textOf(source) {
  if (typeof source === 'string') return source.isWellFormed() ? source : fail('is not UTF-8 text')
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(source) } catch { return fail('is not UTF-8 text') }
}

/** `body` as plain JSON of the same length, so that every position is the same in both: { plain, comments: [{ start, end }] }. Whatever else is wrong with it is left for JSON.parse. */
function blank(body) {
  const comments = [], commas = [], spaces = n => ' '.repeat(n)
  let plain = '', from = 0, before = '', comma = -1 // before: the last character that counts; comma: where it is, when it is one that may be trailing
  for (let i = 0; i < body.length;) {
    const c = body[i], start = i
    if (c === '"') {
      for (i++; i < body.length && body[i] !== '"';) i += body[i] === '\\' ? 2 : 1
      if (i >= body.length) fail('is not valid JSON')
      i++
    } else if (c === '/' && (body[i + 1] === '/' || body[i + 1] === '*')) {
      if (body[i + 1] === '/') while (i < body.length && body[i] !== '\n' && body[i] !== '\r') i++
      else { const end = body.indexOf('*/', i + 2); i = end < 0 ? fail('is not valid JSON') : end + 2 }
      comments.push({ start, end: i })
      plain += body.slice(from, start) + spaces(i - start)
      from = i
      continue
    } else i++
    if (/\s/.test(c)) continue
    if ((c === '}' || c === ']') && before === ',' && comma >= 0) commas.push(comma)
    if (c === ',') comma = ['', '{', '[', ',', ':'].includes(before) ? -1 : start // nothing in front of it: {,} is a mistake, and stays one
    before = c
  }
  plain += body.slice(from)
  let out = '', at = 0
  for (const i of commas) { out += plain.slice(at, i) + ' '; at = i + 1 }
  return { plain: out + plain.slice(at), comments }
}

/** Refuses a key that is there twice in one object, at any depth: which of the two counts is not for us to say. */
function refuseTwice(node) {
  if (node.members && new Set(node.members.map(m => m.key)).size < node.members.length) fail(TWICE)
  for (const child of node.children) refuseTwice(child)
}
/** What a file with comments and trailing commas holds, and where: { bom, body, plain, comments, value }. An empty file counts as {}. */
function readJsonc(source) {
  const [bom, body] = split(textOf(source))
  if (!body.trim()) return { bom, body, plain: body, comments: [], value: {} }
  const { plain, comments } = blank(body), value = parse(plain)
  refuseTwice(scan(plain))
  return { bom, body, plain, comments, value }
}
/** Text can hold more brackets in brackets than there is room to look into. */
function bounded(run) {
  try { return run() } catch (e) { if (e instanceof RangeError) fail('is nested too deeply'); throw e }
}
/** The object in JSON with comments and trailing commas. Throws for anything that is not clear: a key twice, bytes that are not UTF-8, an open string or comment. */
export const parseJsonc = source => bounded(() => readJsonc(source).value)

// ---- reading and changing ----
/** The value at `path`, or undefined. An empty file counts as {}, as it does for Claude Code. jsonc: comments and trailing commas are allowed, and `text` can be the bytes of the file. */
export function getJson(text, path, { jsonc = false } = {}) {
  if (jsonc) return valueAt(parseJsonc(text), path)
  const [, body] = split(text)
  return body.trim() ? valueAt(parse(body), path) : undefined
}

/** Where every value of an object starts and ends. Only for text that JSON.parse has accepted. */
function scan(text) {
  let i = 0
  const space = () => { while (/\s/.test(text[i])) i++ }
  const string = () => { const from = i++; while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1; return JSON.parse(text.slice(from, ++i)) }
  function value() {
    space()
    const node = { start: i, end: 0, members: null, items: null, children: [] }, open = text[i]
    if (open === '"') string()
    else if (open !== '{' && open !== '[') while (i < text.length && !/[\s,\]}]/.test(text[i])) i++
    else {
      const members = []
      for (i++, space(); text[i] !== '}' && text[i] !== ']'; space()) {
        if (text[i] === ',') { i++; continue }
        const start = i
        let key
        if (open === '{') { key = string(); space(); i++ }
        members.push({ key, start, value: value() })
      }
      i++
      node.children = members.map(m => m.value)
      if (open === '{') node.members = members; else node.items = members
    }
    node.end = i
    return node
  }
  return value()
}

/** `text` with `value` at `path`; undefined removes the key. Throws when the text cannot hold it, or when it would not take effect. jsonc: as for getJson, and every comment stays. */
export function setJson(text, path, value, { jsonc = false } = {}) {
  if (jsonc) return bounded(() => setJsonc(text, path, value))
  const [bom, raw] = split(text), eol = raw.includes('\r\n') ? '\r\n' : '\n', body = raw.trim() ? raw : `{}${eol}`
  parse(body)
  const next = bom + edit({ body, plain: body, comments: [] }, path, value, eol)
  // The same key twice: the last one counts, so an edit can be without effect.
  if (JSON.stringify(getJson(next, path)) !== JSON.stringify(value)) fail(`${TWICE}, so this change would not take effect`)
  return next
}
/** `text`, with comments and trailing commas allowed, with one more value in the list at `path`: in front of number `at`, or at the end. A list that is not there is an error. */
export const addItem = (text, path, value, at) => bounded(() => changeList(text, path, list => { const i = at ?? list.length; return { at: i, value, list: list.toSpliced(i, 0, value) } }))
/** The same without the value that is number `at` in it. Every comment stays. */
export const dropItem = (text, path, at) => bounded(() => changeList(text, path, list => ({ at, value: undefined, list: list.toSpliced(at, 1) })))
function changeList(source, path, change) {
  const doc = readJsonc(source), list = valueAt(doc.value, path)
  if (!Array.isArray(list)) fail(`has no list at "${path.join('.')}"`)
  const to = change(list), eol = doc.body.includes('\r\n') ? '\r\n' : '\n'
  return checked(doc, doc.bom + edit(doc, [...path, to.at], to.value, eol), withValue(doc.value, path, to.list))
}
function setJsonc(source, path, value) {
  const old = readJsonc(source), { bom } = old, eol = old.body.includes('\r\n') ? '\r\n' : '\n'
  const doc = old.body.trim() ? old : { ...old, body: `{}${eol}`, plain: `{}${eol}` }
  return checked(doc, bom + edit(doc, path, value, eol), withValue(doc.value, path, value))
}
/** Looked at once more as a whole: this one value is different, in the order of the keys too, and every comment is there as it was. */
function checked(doc, next, want) {
  const now = readJsonc(next), said = ({ body, comments }) => JSON.stringify(comments.map(c => body.slice(c.start, c.end)))
  if (JSON.stringify(now.value) !== JSON.stringify(want) || said(now) !== said(doc)) fail('could not be changed without touching something else')
  return next
}
/** A copy of `root` with `value` at `path`. */
function withValue(root, path, value) {
  const copy = JSON.parse(JSON.stringify(root)), set = (at, key, v) => Object.defineProperty(at, key, { value: v, enumerable: true, configurable: true, writable: true }) // __proto__ is a name like any other
  if (value === undefined && valueAt(copy, path) === undefined) return copy
  const parent = path.slice(0, -1).reduce((at, key) => { if (!Object.hasOwn(at, key)) set(at, key, {}); return at[key] }, copy)
  if (value === undefined) delete parent[path.at(-1)]
  else set(parent, path.at(-1), value)
  return copy
}

/** plain: `body` as plain JSON of the same length. comments: where they are in it. A number at the end of `path` is a place in a list: a value goes in front of what is there, and undefined takes that out. */
function edit({ body, plain, comments }, path, value, eol) {
  const root = scan(plain), within = (from, to) => comments.filter(c => c.start >= from && c.end <= to)
  /** Where the comma after a value is, past any space and comments, or -1. */
  const commaAfter = i => {
    for (let c; ; i = c ? c.end : i + 1) { c = comments.find(c => c.start === i); if (!c && !/\s/.test(body[i])) return body[i] === ',' ? i : -1 }
  }
  const cutOut = ({ start, end, members, items }, at) => {
    const list = members ?? items, member = list[at], [from, to] = at < list.length - 1 ? [member.start, list[at + 1].start] : at ? [list[at - 1].value.end, member.value.end] : [start + 1, end - 1]
    return within(from, to).length ? removeBeside(member, list[at - 1]) : body.slice(0, from) + body.slice(to)
  }
  let node = root, depth = 0
  for (; depth < path.length; depth++) {
    if (node.items && typeof path[depth] === 'number') { if (value === undefined) return cutOut(node, path[depth]); break }
    if (!node.members) fail(`has something else than an object at "${path.slice(0, depth).join('.')}"`)
    const at = node.members.findLastIndex(m => m.key === path[depth])
    if (at < 0) break
    if (depth === path.length - 1 && value === undefined) return cutOut(node, at)
    node = node.members[at].value
  }
  if (value === undefined) return body

  /** Takes a member and one comma out, and leaves the comments around and inside it where they are. */
  function removeBeside({ start, value: { end } }, before) {
    const after = commaAfter(end), comma = after < 0 && before ? commaAfter(before.value.end) : after
    // What stays of the member itself: its comments, and the line end that closes a // comment.
    const kept = within(start, end).map(c => body.slice(c.start, c.end) + (body[c.start + 1] === '/' ? /^\r?\n?/.exec(body.slice(c.end))[0] : '')).join(' ')
    if (after >= 0 && !body.slice(end, after).trim()) end = after + 1
    const line = body.lastIndexOf('\n', start - 1) + 1, rest = /^[ \t]*\r?\n/.exec(body.slice(end))
    const alone = !kept && line > 0 && rest && !body.slice(line, start).trim()
    const cuts = [alone ? [line, end + rest[0].length, ''] : [start, end, kept], ...(comma >= 0 && !(comma >= start && comma < end) ? [[comma, comma + 1, '']] : [])].sort((a, b) => b[0] - a[0])
    return cuts.reduce((text, [from, to, stays]) => text.slice(0, from) + stays + text.slice(to), body)
  }

  const inComment = i => comments.some(c => i >= c.start && i < c.end)
  const unit = [...body.matchAll(/\n([ \t]+)"/g)].find(m => !inComment(m.index + m[0].length - 1))?.[1] ?? '  ', oneLine = text => !text.includes('\n')
  const lineIndent = at => /^[ \t]*/.exec(body.slice(body.lastIndexOf('\n', at - 1) + 1))[0]
  const print = (v, indent) => JSON.stringify(v, null, unit).replace(/\n/g, eol + indent)
  if (depth === path.length) {
    if (within(node.start, node.end).length) fail('has comments inside the value that would change')
    return body.slice(0, node.start) + (oneLine(body.trim()) ? JSON.stringify(value) : print(value, lineIndent(node.start))) + body.slice(node.end)
  }

  const inList = !!node.items, members = node.members ?? node.items, place = inList ? path[depth] : members.length, last = members[place - 1], next = members[place], beside = last ?? next
  const missing = path.slice(depth + 1).reduceRight((inner, name) => ({ [name]: inner }), value), label = space => inList ? '' : `${JSON.stringify(path[depth])}:${space}`
  const spaced = space => !space ? JSON.stringify(missing) : `{ ${Object.entries(missing).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(', ')} }` // one thing of a list, as the one beside it
  const written = (indent, space) => inList && (!beside || oneLine(body.slice(beside.start, beside.value.end))) ? spaced(space) : print(missing, indent)
  const small = members.length ? oneLine(body.slice(node.start, node.end)) : oneLine(body.trim()) && root.members.length
  const listSpace = inList && (!beside || !/^\{"/.test(body.slice(beside.start))) ? ' ' : ''
  if (!last && next) { // in front of everything in a list
    const indent = lineIndent(next.start)
    return `${body.slice(0, next.start)}${small ? spaced(listSpace) : written(indent, listSpace)},${small ? ' ' : eol + indent}${body.slice(next.start)}`
  }
  // The new member goes after the last one, its comma if it has one, and the comments that belong to it: those on the same line. In an object without members, after all comments.
  const end = last ? last.value.end : node.start + 1, comma = last ? commaAfter(end) : -1, after = within(comma < 0 ? end : comma + 1, next ? next.start : node.end)
  let at = comma < 0 ? end : comma + 1
  for (const c of after) if (!last || oneLine(body.slice(at, c.start))) at = c.end
  const before = body.slice(0, end) + (last && comma < 0 ? ',' : '') + body.slice(end, at), close = comma < 0 ? '' : ','
  const bare = !last && !after.length // nothing in it but space, which goes
  if (small) {
    const space = inList ? listSpace : /^"(?:[^"\\]|\\.)*"\s*:\s/.test(body.slice((last ?? root.members[0]).start)) ? ' ' : ''
    return `${before}${last ? space : ''}${label(space)}${inList ? spaced(space) : JSON.stringify(missing)}${close}${body.slice(bare ? node.end - 1 : at)}`
  }
  const outer = lineIndent(node.start), indent = last ? lineIndent(last.start) : outer + unit, added = `${eol}${indent}${label(' ')}${written(indent, listSpace)}${close}`
  return before + added + (last || !bare && !oneLine(body.slice(at, node.end)) ? body.slice(at) : eol + outer + body.slice(node.end - 1))
}
