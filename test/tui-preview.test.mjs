// What the TUI looks up in a file, on made-up files. Run: npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { safeReadPreview } from '../src/redact.mjs'
import { findScript, isMarkdown, rankOf } from '../src/tui-preview.mjs'

test('rank counts what is bigger, share is a part of the whole', () => {
  assert.deepEqual(rankOf(30, [50, 30, 20]), { rank: 2, of: 3, share: 0.3 })
  assert.deepEqual(rankOf(5, [5, 5]), { rank: 1, of: 2, share: 0.5 })
  assert.deepEqual(rankOf(0, [0]), { rank: 1, of: 1, share: 0 })
  assert.deepEqual(['a/SKILL.md', 'x.json', 'md'].map(isMarkdown), [true, false, false])
})

// ---- hooks: always through the gate, as on the screen ----
const inFolder = fn => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-outline-')); try { return fn((name, text) => { const file = path.join(dir, name); fs.writeFileSync(file, text); return file }) } finally { fs.rmSync(dir, { recursive: true }) } }
const gate = (file, more) => safeReadPreview(file, { maxLines: Infinity, ...more })
const secret = n => `${n}Zq81LmX0vTt5Rb7Nc2Wd9Ke4Hs6Jy3P`

test('the script of a hook is looked up in redacted settings, and never guessed', () => inFolder(write => {
  const hook = (...commands) => gate(write('s.json', JSON.stringify({ env: { A: secret('a') }, hooks: { Stop: [{ hooks: commands.map(command => ({ type: 'command', command })) }] } })), { jsonFocusKey: 'hooks' })
  assert.equal(findScript(hook(`API_KEY=${secret('a')} sh ~/hooks/x.sh --token ${secret('b')}`), 'Stop', 'x.sh'), '~/hooks/x.sh')
  assert.equal(findScript(hook('node "$HOME/my hooks/x.sh"'), 'Stop', 'x.sh'), '$HOME/my hooks/x.sh')
  assert.equal(findScript(hook('~/a/x.sh', '~/a/x.sh'), 'Stop', 'x.sh'), '~/a/x.sh')
  for (const [commands, event] of [[['~/a/x.sh', '~/b/x.sh'], 'Stop'], [['x.sh'], 'Stop'], [['~/a/x.sh'], 'SessionStart'], [['~/a/not-x.sh'], 'Stop']]) assert.equal(findScript(hook(...commands), event, 'x.sh'), null, commands.join())
  assert.equal(findScript({ lines: ['not json'] }, 'Stop', 'x.sh'), null)
  const named = gate(write('hooks.json', JSON.stringify({ lint: { PostToolUse: [{ matcher: '*', hooks: [{ command: '~/a/x.sh' }] }] }, end: { enabled: true, Stop: [{ command: `~/b/y.sh --token ${secret('c')}` }] } })))
  assert.equal(findScript(named, 'PostToolUse', 'x.sh'), '~/a/x.sh')
  assert.equal(findScript(named, 'Stop', 'y.sh'), '~/b/y.sh')
  assert.equal(findScript(named, 'Stop', 'x.sh'), null)
}))
