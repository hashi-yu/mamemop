// One value in a settings file changes, and every other byte stays.
import test from 'node:test'
import assert from 'node:assert/strict'
import { getJson, setJson } from '../src/json-edit.mjs'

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
