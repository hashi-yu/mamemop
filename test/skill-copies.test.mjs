// Runs on throwaway folders only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { isMarker } from '../src/tui-groups.mjs'
import { compareCopies, copyPairs, isComparable, MAX_BYTES, MAX_FILES, pairKey, sameSkillTree } from '../src/skill-copies.mjs'

/** Two copies of a small skill. change(a, b) makes them differ from that. */
function pair(t, change = () => {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-copies-'))), [a, b] = ['a/review', 'b/review'].map(d => path.join(root, d))
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }) })
  for (const d of [a, b]) { put(d, 'SKILL.md', '# Review\n'); put(d, 'scripts/run.sh', 'echo hi\n') }
  change(a, b, root)
  return [a, b]
}
function put(dir, rel, text) { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p }
const both = f => (a, b, root) => { f(a, root); f(b, root) }

test('copies are the same, or differ in one byte, one name or one mode', t => {
  assert.equal(compareCopies(...pair(t)), 'same')
  assert.equal(compareCopies(...pair(t, a => put(a, 'SKILL.md', '# review\n'))), 'differs')
  assert.equal(compareCopies(...pair(t, a => put(a, 'extra.md', ''))), 'differs')
  assert.equal(compareCopies(...pair(t, a => fs.mkdirSync(path.join(a, 'empty')))), 'differs')
  assert.equal(compareCopies(...pair(t, a => fs.chmodSync(path.join(a, 'scripts/run.sh'), 0o755))), 'differs')
})

test('what Finder leaves behind counts for a delete, and not for the screen', t => {
  const dirs = pair(t, a => { put(a, '.DS_Store', 'x'); put(a, 'scripts/.DS_Store', 'y') })
  assert.equal(compareCopies(...dirs), 'same')
  assert.equal(sameSkillTree(...dirs), false)
  assert.equal(sameSkillTree(...pair(t)), true)
})

test('a file that may hold a key is never read, and rules a comparison out', t => {
  for (const name of ['.env', '.env.local', 'auth.json', 'credentials.json', 'secrets.yaml', 'deploy.pem', 'deep/er/.npmrc']) assert.equal(compareCopies(...pair(t, both(d => put(d, name, 'same')))), 'uncomparable', name)
  assert.equal(compareCopies(...pair(t, a => { put(a, '.env', 'x'); put(a, 'SKILL.md', 'different') })), 'uncomparable') // whatever else differs
  assert.equal(compareCopies(...pair(t, both((d, root) => { put(root, 'store/auth.json', 'k'); fs.symlinkSync(path.join(root, 'store/auth.json'), path.join(d, 'notes.json')) }))), 'uncomparable')
})

test('the same names that are no marker of a group are never opened here either', t => {
  const names = ['.auth.json', '.my-auth.json', '.oauth.json', '.credentials.json', '.my-credentials.json', '.tokens.json', '.my_token', '.client_secret.json', '.Secrets.yaml', '.env', '.env.local', '.envrc', '.secrets/plain', 'client_secret.json', 'my-credentials.json']
  for (const name of names) {
    const dirs = pair(t, both(d => put(d, name, 'same'))), opened = []
    const spies = ['readFileSync', 'openSync', 'readSync'].map(m => t.mock.method(fs, m, (...a) => { opened.push(a[0]); throw new Error('opened') }))
    const got = compareCopies(...dirs)
    for (const s of spies) s.mock.restore()
    assert.deepEqual([got, opened], ['uncomparable', []], name)
    if (/^\.[^/]+\.json$/.test(name)) assert.equal(isMarker(name), false, name)
  }
  assert.equal(compareCopies(...pair(t, both((d, root) => { put(root, 'store/.tokens.json', 'k'); fs.symlinkSync(path.join(root, 'store/.tokens.json'), path.join(d, 'notes.json')) }))), 'uncomparable')
  for (const name of ['design-tokens.md', 'tokenizer.py', 'scripts/check-secrets.sh', '.author.json', '.kit.json', 'references/authors.md']) assert.equal(compareCopies(...pair(t, both(d => put(d, name, 'same')))), 'same', name)
})

test('a pipe is not opened, so nothing waits for it', t => {
  const start = Date.now(), dirs = pair(t, both(d => execFileSync('mkfifo', [path.join(d, 'pipe')])))
  assert.equal(compareCopies(...dirs), 'uncomparable')
  assert.equal(compareCopies(...pair(t, both((d, root) => { const p = path.join(root, 'pipe'); if (!fs.existsSync(p)) execFileSync('mkfifo', [p]); fs.symlinkSync(p, path.join(d, 'link')) }))), 'uncomparable')
  assert.ok(Date.now() - start < 5000)
})

test('links: the same one is the same, and one that leads in a circle, nowhere or out of the copy rules it out', t => {
  const link = (to, at) => both(d => { fs.mkdirSync(path.dirname(path.join(d, at)), { recursive: true }); fs.symlinkSync(to, path.join(d, at)) })
  assert.equal(compareCopies(...pair(t, link('SKILL.md', 'README.md'))), 'same')
  assert.equal(compareCopies(...pair(t, link('scripts', 'bin'))), 'same')
  for (const [to, at] of [['.', 'self'], ['..', 'scripts/up'], ['loop', 'loop'], ['gone.md', 'broken'], ['../other', 'out']]) assert.equal(compareCopies(...pair(t, (a, b, root) => { put(root, 'a/other', 'x'); put(root, 'b/other', 'x'); link(to, at)(a, b) })), 'uncomparable', at)
  assert.equal(compareCopies(...pair(t, both(d => { for (const [x, y] of [['one', 'two'], ['two', 'one']]) { fs.mkdirSync(path.join(d, x)); fs.symlinkSync(`../${y}`, path.join(d, x, 'next')) } }))), 'uncomparable') // each leads to the other
})

test('what cannot be read is not called different', { skip: process.getuid() === 0 }, t => {
  const [a, b] = pair(t, a => fs.chmodSync(path.join(a, 'SKILL.md'), 0))
  assert.equal(compareCopies(a, b), 'uncomparable')
  const [c, d] = pair(t, a => fs.chmodSync(path.join(a, 'scripts'), 0))
  assert.equal(compareCopies(c, d), 'uncomparable')
  fs.chmodSync(path.join(c, 'scripts'), 0o755)
  assert.equal(compareCopies(c, path.join(d, 'not-there')), 'uncomparable')
})

test('a copy may have 500 files and 10 MB, and not one more', t => {
  const fill = n => both(d => { for (let i = 0; i < n; i++) put(d, `many/${i}`, '') }) // with the two that are there already
  assert.equal(compareCopies(...pair(t, fill(MAX_FILES - 2))), 'same')
  assert.equal(compareCopies(...pair(t, fill(MAX_FILES - 1))), 'uncomparable')
  const big = n => both(d => { const p = put(d, 'big', ''); fs.truncateSync(p, n) })
  assert.equal(compareCopies(...pair(t, big(MAX_BYTES - 1000))), 'same')
  assert.equal(compareCopies(...pair(t, big(MAX_BYTES))), 'uncomparable')
})

test('comparing changes nothing', t => {
  const [a, b] = pair(t), state = () => JSON.stringify([a, b].map(d => fs.readdirSync(d, { recursive: true }).map(f => { const s = fs.statSync(path.join(d, f)); return [f, s.mtimeMs, s.size, s.mode] }))), before = state()
  assert.ok(isComparable(a)); compareCopies(a, b)
  assert.equal(state(), before)
})

test('only skills that share a folder name are compared, each two of them once', () => {
  const skill = (real, ...names) => ({ real, names })
  assert.deepEqual(copyPairs([skill('/a', 'x'), skill('/b', 'y')]), [])
  assert.deepEqual(copyPairs([skill('/a', 'x', 'x', 'z'), skill('/b', 'x', 'z'), skill('/c', 'z')]).flat().map(([a, b]) => a + b), ['/a/b', '/a/c', '/b/c'])
  assert.equal(pairKey('/b', '/a'), pairKey('/a', '/b'))
})
