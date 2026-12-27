// Changes one value in JSON text and leaves every other byte as it was: the order, the indentation, the line ends and a byte order mark.
// Messages never quote the text, because settings hold private values.
const BOM = '\uFEFF'
const fail = message => { throw new Error(message) }
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)

function parse(body) {
  let value
  try { value = JSON.parse(body) } catch { fail('is not valid JSON') }
  return isObject(value) ? value : fail('does not hold a JSON object')
}
const split = text => { const bom = text.startsWith(BOM) ? BOM : ''; return [bom, text.slice(bom.length)] }
const valueAt = (root, path) => path.reduce((at, key) => isObject(at) && Object.hasOwn(at, key) ? at[key] : undefined, root)

/** The value at `path`, or undefined. An empty file counts as {}, as it does for Claude Code. */
export function getJson(text, path) {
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
    const node = { start: i, end: 0, members: null }, open = text[i]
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
      if (open === '{') node.members = members
    }
    node.end = i
    return node
  }
  return value()
}

/** `text` with `value` at `path`; undefined removes the key. Throws when the text cannot hold it, or when it would not take effect. */
export function setJson(text, path, value) {
  const [bom, raw] = split(text), eol = raw.includes('\r\n') ? '\r\n' : '\n', body = raw.trim() ? raw : `{}${eol}`
  parse(body)
  const next = bom + edit(body, path, value, eol)
  // The same key twice: the last one counts, so an edit can be without effect.
  if (JSON.stringify(getJson(next, path)) !== JSON.stringify(value)) fail('has the same key twice, so this change would not take effect')
  return next
}

function edit(body, path, value, eol) {
  let node = scan(body), depth = 0
  for (; depth < path.length; depth++) {
    if (!node.members) fail(`has something else than an object at "${path.slice(0, depth).join('.')}"`)
    const at = node.members.findLastIndex(m => m.key === path[depth])
    if (at < 0) break
    const { members } = node, member = members[at]
    if (depth === path.length - 1 && value === undefined) {
      const [from, to] = at < members.length - 1 ? [member.start, members[at + 1].start] : at ? [members[at - 1].value.end, member.value.end] : [node.start + 1, node.end - 1]
      return body.slice(0, from) + body.slice(to)
    }
    node = member.value
  }
  if (value === undefined) return body

  const unit = /\n([ \t]+)"/.exec(body)?.[1] ?? '  ', oneLine = text => !text.includes('\n')
  const lineIndent = at => /^[ \t]*/.exec(body.slice(body.lastIndexOf('\n', at - 1) + 1))[0]
  const print = (v, indent) => JSON.stringify(v, null, unit).replace(/\n/g, eol + indent)
  if (depth === path.length) return body.slice(0, node.start) + (oneLine(body.trim()) ? JSON.stringify(value) : print(value, lineIndent(node.start))) + body.slice(node.end)

  const { members } = node, last = members.at(-1), key = JSON.stringify(path[depth])
  const missing = path.slice(depth + 1).reduceRight((inner, name) => ({ [name]: inner }), value)
  if (members.length ? oneLine(body.slice(node.start, node.end)) : oneLine(body.trim()) && scan(body).members.length) {
    const space = /^"(?:[^"\\]|\\.)*"\s*:\s/.test(body.slice((last ?? scan(body).members[0]).start)) ? ' ' : ''
    const added = `${key}:${space}${JSON.stringify(missing)}`
    return last ? `${body.slice(0, last.value.end)},${space}${added}${body.slice(last.value.end)}` : `${body.slice(0, node.start + 1)}${added}${body.slice(node.end - 1)}`
  }
  const outer = lineIndent(node.start), indent = last ? lineIndent(last.start) : outer + unit, added = `${eol}${indent}${key}: ${print(missing, indent)}`
  return last ? `${body.slice(0, last.value.end)},${added}${body.slice(last.value.end)}` : `${body.slice(0, node.start + 1)}${added}${eol}${outer}${body.slice(node.end - 1)}`
}
