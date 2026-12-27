import test from 'node:test'
import assert from 'node:assert/strict'
import { createDecoder } from '../src/tui-input.mjs'
import { modeOf } from '../src/tui-theme.mjs'

const ST = '\x1b\\', BEL = '\x07'
const DARK = `\x1b]11;rgb:1212/1818/1212${ST}`, LIGHT = `\x1b]11;rgb:fafa/fafa/fafa${ST}`
const IMAGES = `\x1b_Gi=31;OK${ST}`, NO_IMAGES = `\x1b_Gi=31;ENOTSUP:query/for quiet jars${ST}`, CURSOR = '\x1b[1;2R', CELL = '\x1b[6;34;17t', DEVICE = '\x1b[?62;22;52c'
/** Feeds the pieces and says what came out: keys as they are, everything else by its type. */
function decode(...pieces) {
  const d = createDecoder(), events = pieces.flatMap(p => d.feed(p))
  return { events, keys: events.filter(e => e.type === 'key').map(e => e.key), types: events.filter(e => e.type !== 'key').map(e => e.type), open: d.open, d }
}
const modes = events => events.filter(e => e.type === 'background').map(e => modeOf(e.rgb))

test('the background colour: 1 to 4 digits, either end, dark or light', () => {
  for (const end of [ST, BEL]) for (const [colour, mode] of [
    ['rgb:0/0/0', 'dark'], ['rgb:f/f/f', 'light'], ['rgb:12/18/12', 'dark'], ['rgb:fa/fa/fa', 'light'], ['rgb:fff/fff/fff', 'light'], ['rgb:1212/1818/1212', 'dark'], ['rgb:D3D3/E4E4/CCCC', 'light'], ['rgba:ffff/ffff/ffff/8000', 'light'],
  ]) {
    const { events, keys, open } = decode(`\x1b]11;${colour}${end}`)
    assert.deepEqual([modes(events), keys, open], [[mode], [], null], colour)
  }
  for (const [digits, value] of [['8', 136], ['88', 136], ['888', 136], ['8888', 136], ['0', 0], ['ffff', 255]]) assert.deepEqual(decode(`\x1b]11;rgb:${digits}/${digits}/${digits}${BEL}`).events[0].rgb.map(v => Math.round(v * 1e6) / 1e6), [value, value, value])
})

test('answers that are not one of ours are no keys, and no background', () => {
  for (const text of [`\x1b]11;rgb:12345/0/0${ST}`, `\x1b]11;?${ST}`, `\x1b]10;rgb:ffff/ffff/ffff${ST}`, `\x1b]11;nonsense${BEL}`, `\x1b_Gi=7;OK${ST}`, DEVICE, '\x1b[?2026;2$y']) assert.deepEqual([decode(text).keys, decode(text).types], [[], ['other']], JSON.stringify(text))
  assert.deepEqual(decode(IMAGES, NO_IMAGES).events, [{ type: 'graphics', ok: true }, { type: 'graphics', ok: false }])
  assert.deepEqual(decode('\x1b[24;110R').events, [{ type: 'cursor', row: 24, col: 110 }])
})

test('answers in any two pieces, or one character at a time, with keys around them: no key too many and none lost', () => {
  const all = [LIGHT, `\x1b]11;rgb:00/00/00${BEL}`, IMAGES, NO_IMAGES, DEVICE, CELL, '\x1b[I', CURSOR].join('')
  const want = { keys: ['j', '\x1b[A', 'q'], types: ['background', 'background', 'graphics', 'graphics', 'other', 'cell', 'focus', 'cursor'] }, text = `j\x1b[A${all}q`
  const check = (...pieces) => { const { keys, types, open, events } = decode(...pieces); assert.deepEqual({ keys, types }, want, JSON.stringify(pieces)); assert.equal(open, null); assert.deepEqual(modes(events), ['light', 'dark']) }
  check(text)
  for (let i = 1; i < text.length; i++) check(text.slice(0, i), text.slice(i))
  check(...text)
  assert.deepEqual(decode(`j${DARK}q${IMAGES}é🫘`).keys, ['j', 'q', 'é', '🫘'])
})

test('keys come at once, and only what may be more is held back', () => {
  for (const key of ['j', 'q', '\r', '\t', '\x03', '\x7f', '\x1b[A', '\x1bOA', '\x1b[5~', '\x1b[Z', '日']) { const { keys, open } = decode(key); assert.deepEqual([keys, open], [[key], null]) }
  assert.deepEqual(decode('\x1bq').keys, ['\x1b', 'q'])
  assert.deepEqual(decode('\x1b]x').keys, ['\x1b', ']', 'x'])
  for (const [text, open] of [['\x1b', 'escape'], ['\x1b[', 'escape'], ['\x1bO', 'escape'], ['\x1b[1;', 'answer'], ['\x1b]', 'answer'], ['\x1b_', 'answer'], ['\x1b]11;rgb:ff', 'answer'], [`${LIGHT.slice(0, -1)}`, 'answer'], ['\x1b_Gi=31;O', 'answer']]) assert.deepEqual([decode(text).keys, decode(text).open], [[], open], JSON.stringify(text))
})

test('when nothing more comes, Esc was a key and a piece of an answer was none', () => {
  for (const [text, keys] of [['\x1b', ['\x1b']], ['\x1b[', ['\x1b', '[']], ['\x1b]11;rgb:ff', []], ['\x1b[1;', []], ['\x1b_Gi=3', []], ['', []]]) {
    const { d } = decode(text)
    assert.deepEqual(d.flush(), keys.map(key => ({ type: 'key', key })), JSON.stringify(text))
    assert.equal(d.open, null)
    assert.deepEqual(d.feed('j'), [{ type: 'key', key: 'j' }])
  }
})

test('an answer that never ends cannot take Ctrl+C, Enter or an arrow with it', () => {
  for (const key of ['\x03', '\r', '\x1b[B']) { const { keys, types, open } = decode('\x1b]11;rgb:ff', key, 'q'); assert.deepEqual([keys, types, open], [[key, 'q'], [], null]) }
})

test('when Esc was taken for a key too early, the rest of that answer is still none', () => {
  for (const [answer, type] of [[LIGHT, 'background'], [IMAGES, 'graphics'], [CURSOR, 'cursor'], [CELL, 'cell'], ['\x1b[I', 'focus'], ['\x1b[O', 'focus']]) for (const at of [2, 3, 4, 7]) {
    const { d } = decode('\x1b')
    d.flush()
    assert.deepEqual([...d.feed(answer.slice(1, at)), ...d.feed(answer.slice(at) + 'j')].map(e => e.key ?? e.type), [type, 'j'], JSON.stringify([answer, at]))
    assert.equal(d.open, null)
  }
})

test('one character right behind that Esc is held for a moment, and is a key when nothing more comes', () => {
  for (const text of [']', '_', '[', ']1', '_G', '[6;']) {
    const { d } = decode('\x1b')
    d.flush()
    assert.deepEqual([d.feed(text), d.open], [[], 'escape'], text)
    assert.deepEqual(d.flush().map(e => e.key), [...text])
    assert.equal(d.open, null)
    assert.deepEqual(d.feed('j'), [{ type: 'key', key: 'j' }])
    assert.deepEqual(d.feed(text).map(e => e.key), [...text]) // only right behind it
  }
  const { d } = decode('\x1b[') // the pause came after the second character
  assert.deepEqual(d.flush().map(e => e.key), ['\x1b', '['])
  assert.deepEqual(d.feed('1;2Rj').map(e => e.key ?? e.type), ['cursor', 'j'])
  for (const text of ['j', ']x', '\x03', 'q', '\x1b[A']) { const { d } = decode('\x1b'); d.flush(); assert.deepEqual(d.feed(text).map(e => e.key), text === ']x' ? [']', 'x'] : [text]) }
})

test('the size of a cell and the focus are no keys', () => {
  assert.deepEqual(decode(CELL, '\x1b[I', '\x1b[O').events, [{ type: 'cell', h: 34, w: 17 }, { type: 'focus', on: true }, { type: 'focus', on: false }])
  for (const text of ['\x1b[6;0;0t', '\x1b[4;800;1200t', '\x1b[t']) assert.deepEqual(decode(text).events, [{ type: 'other' }], JSON.stringify(text))
  assert.deepEqual(decode('\x1bOA').keys, ['\x1bOA'])
})
