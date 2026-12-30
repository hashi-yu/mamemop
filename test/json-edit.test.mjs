// One value in a settings file changes, and every other byte stays.
import test from 'node:test'
import assert from 'node:assert/strict'
import { addItem, dropItem, getJson, parseJsonc, setJson } from '../src/json-edit.mjs'

const ALPHA = ['skillOverrides', 'alpha'], off = text => setJson(text, ALPHA, 'off')

test('cc-crlf: line ends stay CRLF, also in what is added', () => {
  const text = '{\r\n  "model": "sonnet"\r\n}\r\n'
  assert.equal(off(text), '{\r\n  "model": "sonnet",\r\n  "skillOverrides": {\r\n    "alpha": "off"\r\n  }\r\n}\r\n')
})

test('bom: a byte order mark stays, and only one', () => {
  assert.equal(off('\uFEFF{"model":"sonnet"}'), '\uFEFF{"model":"sonnet","skillOverrides":{"alpha":"off"}}')
  assert.equal(getJson('\uFEFF{"a":1}', ['a']), 1)
  assert.equal(off('\uFEFF'), '\uFEFF{\n  "skillOverrides": {\n    "alpha": "off"\n  }\n}\n')
})

test('empty: an empty file counts as {}, and an empty object that was there stays', () => {
  for (const text of ['', ' \n', '{}\n']) assert.deepEqual(JSON.parse(off(text)), { skillOverrides: { alpha: 'off' } })
  assert.equal(getJson('', ALPHA), undefined)
  assert.equal(setJson('{\n  "skillOverrides": {\n    "alpha": "off"\n  }\n}\n', ALPHA, undefined), '{\n  "skillOverrides": {}\n}\n')
  assert.equal(setJson('{ "skillOverrides": {} }', ALPHA, undefined), '{ "skillOverrides": {} }')
})

test('an empty object with only space in it takes a key', () => {
  for (const text of ['{ }', ' { } ', '{\n  \n}', '{\r\n\r\n}\r\n', '\uFEFF{\t}']) for (const path of [['a'], ['a', 'b']]) assert.equal(getJson(setJson(text, path, 3), path), 3, JSON.stringify(text))
  assert.equal(setJson('{ }', ['a'], 3), '{\n  "a": 3\n}')
  assert.equal(setJson('{"a":{ }}', ['b'], 3), '{"a":{ },"b":3}')
})

test('ctor: names that every object has are only what the file says', () => {
  const text = '{"skillOverrides":{}}'
  for (const name of ['constructor', 'toString', '__proto__']) {
    const path = ['skillOverrides', name]
    assert.equal(getJson(text, path), undefined)
    assert.equal(setJson(text, path, undefined), text)
    const next = setJson(text, path, 'off')
    assert.equal(next, `{"skillOverrides":{"${name}":"off"}}`)
    assert.equal(getJson(next, path), 'off')
    assert.equal(setJson(next, path, undefined), text)
  }
})

test('null: what is not an object is not replaced by one', () => {
  for (const value of ['null', '[]', '"x"', '1']) assert.throws(() => off(`{"skillOverrides":${value}}`), /something else than an object at "skillOverrides"/)
  for (const text of ['null', '[]', '1']) assert.throws(() => off(text), /does not hold a JSON object/)
})

test('badval: values of others stay as they are, whatever they are', () => {
  assert.equal(off('{"skillOverrides":{"beta":"off","solo":false}}'), '{"skillOverrides":{"beta":"off","solo":false,"alpha":"off"}}')
})

test('text that is not JSON is refused, and never quoted', () => {
  for (const text of ['{"token":"TOP-SECRET",}', '{"token":TOP-SECRET}', '// TOP-SECRET\n{}']) {
    for (const run of [() => off(text), () => getJson(text, ALPHA)]) assert.throws(run, err => err.message === 'is not valid JSON')
  }
})

test('the same key twice: the last one counts, and an edit without effect is refused', () => {
  assert.equal(setJson('{"a":1,"a":2}', ['a'], 3), '{"a":1,"a":3}')
  assert.throws(() => setJson('{"a":1,"a":2}', ['a'], undefined), /same key twice/)
  assert.throws(() => setJson('{"skillOverrides":{"alpha":"off"},"skillOverrides":{"alpha":"off","alpha":"on"}}', ALPHA, undefined), /same key twice/)
})

test('one line stays one line, spaced as it was', () => {
  assert.equal(off('{"a":1}'), '{"a":1,"skillOverrides":{"alpha":"off"}}')
  assert.equal(setJson('{ "a": 1, "b": 2 }', ['c'], 3), '{ "a": 1, "b": 2, "c": 3 }')
  assert.equal(setJson('{ "a": 1, "b": 2 }', ['b'], undefined), '{ "a": 1 }')
  assert.equal(setJson('{ "a": 1, "b": 2 }', ['a'], undefined), '{ "b": 2 }')
})

test('changing, adding and removing leave the bytes around them alone', () => {
  const text = '{\n\t"z" :  [1,2 , {"x": "}\\"{"}],\n\n\t"skillOverrides": {\n\t\t"beta":   "off",\n\t\t"alpha": "name-only",\n\t\t"solo": "on"\n\t},\n\t"n": 1.50e3,\n\t"\\u0061": "é"\n}'
  assert.equal(off(text), text.replace('"name-only"', '"off"'))
  assert.equal(setJson(text, ALPHA, undefined), text.replace('"alpha": "name-only",\n\t\t', ''))
  assert.equal(setJson(text, ['skillOverrides', 'solo'], undefined), text.replace(',\n\t\t"solo": "on"', ''))
  assert.equal(setJson(text, ['skillOverrides', 'new'], 'off'), text.replace('"solo": "on"', '"solo": "on",\n\t\t"new": "off"'))
  assert.equal(setJson(text, ['a'], 1), text.replace('"é"', '1'), 'an escaped key is the key it stands for')
  assert.equal(setJson(setJson(text, ['q'], { deep: [1] }), ['q'], undefined), text)
  assert.equal(setJson(text, ['missing', 'deep'], undefined), text)
})

// ---- with comments and trailing commas, as OpenCode allows them ----
const C = { jsonc: true }, BETA = ['permission', 'skill', 'beta'], deny = (text, path = BETA) => setJson(text, path, 'deny', C), drop = (text, path = BETA) => setJson(text, path, undefined, C)

test('jsonc: only when asked for', () => {
  const text = '{ "a": 1, } // x'
  assert.equal(getJson(text, ['a'], C), 1)
  for (const run of [() => getJson(text, ['a']), () => setJson(text, ['a'], 2)]) assert.throws(run, { message: 'is not valid JSON' })
})

test('jsonc: a new key goes below the last one, and the comment on that line stays with it', () => {
  assert.equal(setJson('{\n  // first\n  "a": 1 // about a\n  // the end\n}\n', ['b'], 2, C), '{\n  // first\n  "a": 1, // about a\n  "b": 2\n  // the end\n}\n')
  assert.equal(setJson('{\n  "a": 1, /* about a */ // more\n}\n', ['b'], 2, C), '{\n  "a": 1, /* about a */ // more\n  "b": 2,\n}\n')
  assert.equal(setJson('{ "a": 1, }', ['b'], 2, C), '{ "a": 1, "b": 2, }')
  assert.equal(setJson('{"a":1/*x*/}', ['b'], 2, C), '{"a":1,/*x*/"b":2}')
  assert.equal(setJson('{\n  // nothing yet\n}\n', ['a'], 1, C), '{\n  // nothing yet\n  "a": 1\n}\n')
  assert.equal(deny('{\n    "permission": {\n        "skill": { /* none */ },\n    },\n}'), '{\n    "permission": {\n        "skill": { /* none */\n            "beta": "deny"\n        },\n    },\n}')
  assert.equal(deny('{\n  /*\n        "old": 1 */\n  "model": "x"\n}'), '{\n  /*\n        "old": 1 */\n  "model": "x",\n  "permission": {\n    "skill": {\n      "beta": "deny"\n    }\n  }\n}')
})

test('jsonc: a value changes in its place', () => {
  assert.equal(setJson('{ "a": /* was 0 */ 1 /* now */, }', ['a'], 2, C), '{ "a": /* was 0 */ 2 /* now */, }')
  assert.throws(() => setJson('{ "a": { /* why */ } }', ['a'], 2, C), { message: 'has comments inside the value that would change' })
})

test('jsonc: a key goes, and every comment stays', () => {
  const at = ['b'], three = '{\n  "a": 1, // about a\n  "b": 2, // about b\n  "c": 3 // about c\n}\n'
  assert.equal(drop(three, at), '{\n  "a": 1, // about a\n   // about b\n  "c": 3 // about c\n}\n')
  assert.equal(drop(three, ['c']), '{\n  "a": 1, // about a\n  "b": 2 // about b\n   // about c\n}\n')
  assert.equal(drop('{\n  "a": 1, // about a\n  "b": 2\n}\n', at), '{\n  "a": 1 // about a\n}\n')
  assert.equal(drop('{\r\n  "a": 1, // about a\r\n  "b": 2,\r\n}\r\n', at), '{\r\n  "a": 1, // about a\r\n}\r\n')
  assert.equal(drop('{ "a": 1, "b": 2, }', at), '{ "a": 1, }')
  assert.equal(drop('{ "b": 2, }', at), '{}')
  assert.equal(drop('{\n  "b": // why\n    2,\n  "c": 3\n}', at), '{\n  // why\n\n  "c": 3\n}')
  assert.equal(drop('{ "a": 1 /* , */, /* { */ "b": 2 /* } */ }', at), '{ "a": 1 /* , */ /* { */  /* } */ }')
  assert.equal(drop(three, ['missing', 'deep']), three)
})

test('jsonc: what looks like a comment or an end inside a string is text', () => {
  const text = '{ "url": "https://x.example/*", "a": "}\\"//", "b,}": "/* no */" /* "c": 1, } */ }'
  assert.deepEqual(parseJsonc(text), { url: 'https://x.example/*', a: '}"//', 'b,}': '/* no */' })
  assert.equal(setJson(text, ['a'], 1, C), text.replace('"}\\"//"', '1'))
})

test('jsonc: empty files, a byte order mark and bytes', () => {
  for (const text of ['', ' \n', '{}', '\uFEFF', '\uFEFF{ }\r\n']) assert.equal(getJson(deny(text), BETA, C), 'deny', JSON.stringify(text))
  assert.equal(setJson('\uFEFF{ "a": 1 /* é */ }', ['a'], 2, C), '\uFEFF{ "a": 2 /* é */ }')
  assert.equal(setJson(Buffer.from('\uFEFF{ "a": 1 /* é */ }'), ['a'], 2, C), '\uFEFF{ "a": 2 /* é */ }')
})

test('jsonc: what is not clear is refused, and never quoted', () => {
  const bad = {
    'is not valid JSON': ['{,}', '{"a":1,,}', '{"a":,}', '[,]', '{"a":[,]}', '{"a":[1,,]}', '{"a" "b"}', '{"a":1', '{"a":"TOP-SECRET}', '{"a":1} /* TOP-SECRET', '/*/ {}', '{ / }', '// TOP-SECRET', '{a:1}', "{'a':1}", '{"a":{env:TOP_SECRET}}', '{"a":{file:./TOP-SECRET}}', '{"a":{file://x}}', '{env:X}', '{"a":1}{"b":2}', '{"a":1},', '{"a":"x\ny"}', '{"a":1,\u00a0}', '{"a":TOP-SECRET}', '{"a":"\\'],
    'has the same key twice': ['{"a":1,"a":2}', '{"b":{"x":1,/**/"x":1}}', '{"b":[{"x":1,"\\u0078":2}]}', '{"__proto__":1,"__proto__":2}'],
    'does not hold a JSON object': ['[]', '1', '"x" // y', 'null'],
    'is not UTF-8 text': ['{"a":"\ud800"}', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), Buffer.from('\ufeff{"a":1}', 'utf16le')],
    'is nested too deeply': ['{"a":' + '['.repeat(200000) + ']'.repeat(200000) + '}'],
  }
  for (const [message, texts] of Object.entries(bad)) for (const text of texts) for (const run of [() => parseJsonc(text), () => getJson(text, ['a'], C), () => setJson(text, ['z'], 1, C), () => drop(text, ['a'])]) assert.throws(run, { message }, String(text).slice(0, 60))
  assert.throws(() => deny('{ "permission": "ask" /* x */ }'), { message: 'has something else than an object at "permission"' })
})

// ---- one thing of a list ----
const LIST = ['permissions'], RULE = { action: 'skill', resource: 'a', effect: 'deny' }, LINE = '{ "action": "skill", "resource": "a", "effect": "deny" }'
test('a list: one more or one less, written like the one beside it', () => {
  const text = '{\n  "permissions": [\n    { "action": "x" }, // one\n    // two\n    { "action": "y" } // three\n    // end\n  ]\n}\n'
  assert.equal(addItem(text, LIST, RULE), text.replace('"y" } // three', `"y" }, // three\n    ${LINE}`))
  assert.equal(addItem(text, LIST, RULE, 1), text.replace('// one', `// one\n    ${LINE},`))
  assert.equal(addItem(text, LIST, RULE, 0), text.replace('{ "action": "x"', `${LINE},\n    { "action": "x"`))
  assert.equal(addItem('{"permissions":[{"action":"x"}]}', LIST, RULE), `{"permissions":[{"action":"x"},${JSON.stringify(RULE)}]}`)
  assert.equal(addItem('{ "permissions": [], }', LIST, RULE), `{ "permissions": [${LINE}], }`)
  assert.equal(addItem('{\r\n  "permissions": [\r\n    {\r\n      "action": "x"\r\n    },\r\n  ],\r\n}', LIST, { action: 'y' }), '{\r\n  "permissions": [\r\n    {\r\n      "action": "x"\r\n    },\r\n    {\r\n      "action": "y"\r\n    },\r\n  ],\r\n}')
  assert.equal(dropItem(text, LIST, 1), text.replace('"x" }, // one', '"x" } // one').replace('{ "action": "y" } ', ' ').replace('     // three', '     // three'))
  for (const i of [0, 1, 2]) assert.equal(dropItem(addItem(text, LIST, RULE, i), LIST, i), text)
  for (const bad of ['{}', '{"permissions":{}}', '{"permissions":"TOP-SECRET"}']) assert.throws(() => addItem(bad, LIST, RULE), { message: 'has no list at "permissions"' })
})
test('a list: 5,000 random ones, and every change is only that change', () => {
  for (let seed = 1; seed <= 5000; seed++) {
    const roll = dice(seed), pick = list => list[Math.floor(roll() * list.length)], eol = pick(['\n', '\r\n']), gap = () => pick(['', ' ', eol, `// c ] , "${eol}`, '/* ], */', '', `${eol}  `])
    const list = Array.from({ length: Math.floor(roll() * 4) }, () => pick([{}, RULE, { a: [1, { b: ']' }] }, 7, 'x,]', null, []]))
    const text = `{${gap()}"p"${gap()}:${gap()}{ "permissions":${gap()}[${gap()}${list.map(v => JSON.stringify(v) + gap()).join(`,${gap()}`)}${list.length && roll() < 0.4 ? `,${gap()}` : ''}]${gap()}}${gap()}}`, at = ['p', ...LIST], note = `seed ${seed}: ${JSON.stringify(text)}`
    const i = Math.floor(roll() * (list.length + 1)), more = addItem(text, at, RULE, i)
    assert.deepEqual([getJson(more, at, C), commentsOf(more)], [list.toSpliced(i, 0, RULE), commentsOf(text)], note)
    assert.equal(sameButSpace(dropItem(more, at, i)), sameButSpace(text), note)
    if (i < list.length) { const less = dropItem(text, at, i); assert.deepEqual([getJson(less, at, C), commentsOf(less)], [list.toSpliced(i, 1), commentsOf(text)], note) }
  }
})

/** Numbers from a seed, so that a failure can be made again. */
const dice = seed => () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
const commentsOf = text => (text.match(/"(?:[^"\\]|\\.)*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g) || []).filter(m => m[0] === '/') // on its own, not with the code under test
const sameButSpace = text => text.replace(/\s/g, '')

test('jsonc: 20,000 random files, and every change is only that change', () => {
  for (let seed = 1; seed <= 20000; seed++) {
    const roll = dice(seed), pick = list => list[Math.floor(roll() * list.length)], eol = pick(['\n', '\n', '\r\n']), chance = p => roll() < p
    const KEYS = ['alpha', 'beta', 'a//b', '/*', 'x}', '__proto__', '7', 'ключ', '*', 'q"q'], WORDS = ['deny', 'https://x', '/* no */', '}', ',}', '{env:X}', '\\', '"', '// ,']
    const gap = () => { let s = ''; while (chance(0.45)) s += pick([' ', '  ', eol, '\t', `// c${Math.floor(roll() * 99)} } , "${eol}`, `/* "k": ${Math.floor(roll() * 99)}, */`, `/* *${eol} // } */`, '/**/']); return s }
    const print = (v, depth = 0) => {
      if (v === null || typeof v !== 'object') return JSON.stringify(v)
      const list = Array.isArray(v), items = list ? v.map(x => print(x, depth + 1)) : Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}${gap()}:${gap()}${print(x, depth + 1)}`)
      const lines = chance(0.5), start = () => lines ? eol + '  '.repeat(depth + 1) : ''
      return (list ? '[' : '{') + gap() + items.map(i => start() + i + gap()).join(',') + (items.length && chance(0.4) ? ',' : '') + gap() + (lines ? eol + '  '.repeat(depth) : '') + (list ? ']' : '}')
    }
    const make = depth => chance(0.45) || depth > 2 ? pick([...WORDS, 1, -2.5e3, true, null]) : chance(0.25) ? Array.from({ length: Math.floor(roll() * 3) }, () => make(depth + 1)) : object(depth)
    const object = depth => { const o = {}; for (let n = Math.floor(roll() * 4); n > 0; n--) Object.defineProperty(o, pick(KEYS), { value: make(depth + 1), enumerable: true, configurable: true, writable: true }); return o }
    const root = object(0), text = (chance(0.1) ? '\uFEFF' : '') + gap() + print(root) + gap(), note = `seed ${seed}: ${JSON.stringify(text)}`
    assert.equal(JSON.stringify(parseJsonc(text)), JSON.stringify(root), note)

    const parents = [[]]; for (let at = root, p = []; ;) { const next = Object.keys(at).filter(k => at[k] && typeof at[k] === 'object' && !Array.isArray(at[k])); if (!next.length) break; const k = pick(next); p = [...p, k]; at = at[k]; parents.push(p) }
    const path = [...pick(parents), pick(KEYS)], value = pick(['deny', 'allow', undefined]), was = getJson(text, path, C)
    if (value !== undefined && was !== null && typeof was === 'object' && commentsOf(text).length) continue // can hold comments of its own, which is a refusal tested above
    const next = setJson(text, path, value, C)
    assert.deepEqual(commentsOf(next), commentsOf(text), note)
    const want = JSON.parse(JSON.stringify(root)), parent = path.slice(0, -1).reduce((at, k) => at[k], want)
    if (value === undefined) delete parent[path.at(-1)]
    else Object.defineProperty(parent, path.at(-1), { value, enumerable: true, configurable: true, writable: true })
    assert.equal(JSON.stringify(parseJsonc(next)), JSON.stringify(want), note)
    if (was === undefined && value !== undefined) assert.equal(sameButSpace(setJson(next, path, undefined, C)), sameButSpace(text), `${note}: added and taken out again`)
  }
})
