import test from 'node:test'
import assert from 'node:assert/strict'
import { LABEL, SPEECH } from '../src/tui-copy.mjs'
import { THEMES, themeTitle } from '../src/tui-theme.mjs'
import { wrap } from '../src/tui.mjs'

// Every way the bean can say something that depends on a number, a name or a place.
const WAYS = {
  secrets: [[1], [2], [999]], checks: [[1], [2], [999]], group: [[2], [999]], tidy: [[true], [false]],
  waiting: [[LABEL.checkingFolders], [LABEL.checkingCodex], [LABEL.checkingSkills]],
  theme: THEMES.map((id, i) => [themeTitle(id), i + 1, THEMES.length]),
}

test('all the bean says fits below the kinds of the narrowest window', () => { // 25 cells: 18 beside a symbol, 21 without one
  assert.deepEqual(Object.keys(SPEECH).filter(key => typeof SPEECH[key] === 'function').sort(), Object.keys(WAYS).sort())
  for (const [key, words] of Object.entries(SPEECH)) for (const [title, body] of typeof words === 'function' ? WAYS[key].map(way => words(...way)) : [words]) {
    assert.deepEqual(wrap(title, 18), [title], key)
    const lines = wrap(body, 21)
    assert.ok(lines.length <= 2 && lines.join(' ') === body, `${key}: ${lines.join(' | ')}`)
  }
})
