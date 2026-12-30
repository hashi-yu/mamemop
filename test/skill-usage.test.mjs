// Runs on a throwaway HOME and TMPDIR only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

const BASE = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-usage-')))
process.env.TMPDIR = BASE // before collect.mjs is loaded: its cache is in there
for (const name of ['CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR']) delete process.env[name]
process.on('exit', () => fs.rmSync(BASE, { recursive: true, force: true }))
const { countSkillUses, usageFile, usesInLine, WINDOW_MS } = await import('../src/skill-usage.mjs')

const NOW = Date.parse('2026-12-30T12:00:00Z'), DAY = 864e5
const at = ms => new Date(ms).toISOString()
const tool = (skill, id, ms = NOW - DAY, name = 'Skill') => JSON.stringify({ type: 'assistant', timestamp: at(ms), message: { content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id, name, input: { skill } }] } })
const typed = (skill, uuid, ms = NOW - DAY, before = '') => JSON.stringify({ type: 'user', uuid, timestamp: at(ms), message: { content: `${before}<command-name>/${skill}</command-name>\n<command-args></command-args>` } })

let made = 0
const NAMES = ['guide', 'other', 'edge', 'old', 'last', 'huge', 'far', 'hidden', 'later']
/** A home folder with these chat files: { path below projects: text }. */
function home(files) {
  const dir = path.join(BASE, `home-${++made}`), projects = path.join(dir, '.claude/projects'), cache = path.join(BASE, `mamemop-cache/usage-test-${made}.json`)
  fs.mkdirSync(projects, { recursive: true })
  const put = (rel, text, ms = NOW - DAY) => { const p = path.join(projects, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); fs.utimesSync(p, ms / 1000, ms / 1000); return p }
  for (const [rel, text] of Object.entries(files)) put(rel, Array.isArray(text) ? text.join('\n') + '\n' : text)
  const read = [], count = async (more = {}) => { read.length = 0; const map = await countSkillUses({ homeDir: dir, now: NOW, cache, names: NAMES, onRead: f => read.push(path.basename(f)), ...more }); return map && Object.fromEntries([...map].sort()) }
  return { dir, projects, cache, put, read, count }
}

test('counts skills the AI started and commands that were typed, below every project folder', async () => {
  const h = home({ 'a/one.jsonl': [tool('guide', 't1'), typed('guide', 'u1'), typed('pack:other', 'u2', NOW - DAY, '<command-message>other</command-message>\n')], 'a/chat/subagents/two.jsonl': [tool('pack:guide', 't2')], 'a/notes.txt': [tool('guide', 't3')] })
  assert.deepEqual(await h.count(), { guide: 3, other: 1 })
  const list = JSON.stringify({ type: 'user', uuid: 'u', timestamp: at(NOW), message: { content: [{ type: 'text', text: '<command-name>/guide</command-name>' }] } })
  assert.equal(usesInLine(list)[0][0], 'guide')
})

test('what is only quoted does not count', async () => {
  const quote = `look: ${tool('guide', 'x')} and <command-name>/guide</command-name>`, line = (type, content) => JSON.stringify({ type, uuid: 'q' + type, timestamp: at(NOW - DAY), message: { content } })
  const h = home({ 'a/one.jsonl': [line('user', quote), line('assistant', [{ type: 'text', text: quote }]), line('assistant', '<command-name>/guide</command-name>'), line('user', [{ type: 'tool_result', content: '<command-name>/guide</command-name>' }]),
    line('user', [{ type: 'text', text: 'hi' }, { type: 'text', text: '<command-name>/guide</command-name>' }]), line('system', '<command-name>/guide</command-name>'), line('user', [{ type: 'tool_use', name: 'Skill', id: 'z', input: { skill: 'guide' } }]),
    tool('guide', 'r', NOW - DAY, 'Read'), JSON.stringify({ type: 'assistant', timestamp: at(NOW), message: { content: [{ type: 'tool_use', id: 'w', name: 'Write', input: { name: 'Skill', skill: 'guide' } }] } }).replace('"name":"Write"', '"name":"Write","x":{"name":"Skill"}')] })
  assert.deepEqual(await h.count(), {})
})

test('one use counts once, also in a chat that was resumed in another file', async () => {
  const h = home({ 'a/one.jsonl': [tool('guide', 't1'), tool('guide', 't1'), typed('guide', 'u1')], 'b/two.jsonl': [tool('guide', 't1'), typed('guide', 'u1'), tool('guide', 't2')] })
  assert.deepEqual(await h.count(), { guide: 3 })
  const bare = JSON.parse(tool('guide', 't')); delete bare.message.content[1].id
  h.put('c/three.jsonl', `${JSON.stringify(bare)}\n${JSON.stringify(bare)}\n`)
  assert.deepEqual(await h.count(), { guide: 4 }) // without an id, the same moment is the same use
})

test('the window is 30 days, to the millisecond, for a use and for a file', async () => {
  const edge = NOW - WINDOW_MS
  const h = home({ 'a/one.jsonl': [tool('guide', 'in', edge), tool('guide', 'out', edge - 1), tool('guide', 'now', NOW), tool('guide', 'later', NOW + 1)] })
  assert.deepEqual(await h.count(), { guide: 2 })
  h.put('a/edge.jsonl', tool('edge', 'e1') + '\n', edge); h.put('a/old.jsonl', tool('old', 'o1') + '\n', edge - 1000)
  assert.deepEqual(await h.count(), { edge: 1, guide: 2 })
  assert.deepEqual(h.read, ['edge.jsonl'])
  assert.deepEqual(await h.count({ now: NOW + DAY }), { guide: 2 }, 'what was kept ages too')
})

test('lines that are broken, or have no time, count for nothing and stop nothing', async () => {
  const noTime = JSON.stringify({ ...JSON.parse(tool('guide', 'n')), timestamp: undefined }), odd = JSON.stringify({ ...JSON.parse(tool('guide', 'm')), timestamp: 'soon' })
  const h = home({ 'a/one.jsonl': ['{"name":"Skill"', '"name":"Skill"', 'null <command-name>/', '["<command-name>/x"]', '{"type":"assistant","timestamp":"2026-12-29T00:00:00Z","message":{"content":[null,{"type":"tool_use","name":"Skill","input":null}]}}', noTime, odd, '', '\0\xff', tool('guide', 't1')] })
  assert.deepEqual(await h.count(), { guide: 1 })
  h.put('a/cut.jsonl', tool('last', 't2')) // no newline at its end
  assert.deepEqual(await h.count(), { guide: 1, last: 1 })
})

test('a line cut in two by the pieces it is read in is whole again, wherever the cut is', async () => {
  const text = ['x'.repeat(40), tool('guide', 't1'), JSON.stringify({ pad: '日本語'.repeat(20) }), typed('other', 'u1'), tool('guide', 't2')].join('\n') + '\n'
  const h = home({ 'a/one.jsonl': text })
  for (let size = 1; size <= 80; size++) assert.deepEqual(await h.count({ chunkBytes: size, cache: path.join(BASE, 'nowhere/none.json') }), { guide: 2, other: 1 }, String(size))
  const line = tool('guide', 'far') // across the real 1 MB
  for (const back of [1, 60, line.length - 1, line.length]) h.put(`b/${back}.jsonl`, `${'x'.repeat(1024 * 1024 - back - 1)}\n${line.replace('far', 'far' + back)}\n`)
  assert.deepEqual(await h.count(), { guide: 6, other: 1 })
})

test('a line over 16 MB is left out, and the one after it is not', async () => {
  const long = JSON.stringify({ ...JSON.parse(tool('huge', 'h')), pad: 'x'.repeat(16 * 1024 * 1024) })
  assert.deepEqual(await home({ 'a/one.jsonl': [tool('guide', 't1'), long, tool('guide', 't2')] }).count(), { guide: 2 })
  const line = tool('guide', 't1'), h = home({ 'a/one.jsonl': [line] })
  for (const chunkBytes of [7, 1 << 20]) {
    assert.deepEqual(await h.count({ chunkBytes, maxLineBytes: line.length, cache: '' }), { guide: 1 })
    assert.deepEqual(await h.count({ chunkBytes, maxLineBytes: line.length - 1, cache: '' }), {})
  }
})

test('only plain files are opened: no pipe, no link, nothing that may hold a key', async t => {
  const h = home({ 'a/one.jsonl': [tool('guide', 't1')] }), outside = path.join(h.dir, 'outside')
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'far.jsonl'), tool('far', 'f1') + '\n')
  fs.symlinkSync(path.join(outside, 'far.jsonl'), path.join(h.projects, 'a/link.jsonl')); fs.symlinkSync(outside, path.join(h.projects, 'linked')); fs.symlinkSync('nothing', path.join(h.projects, 'a/gone.jsonl'))
  for (const name of ['.env.jsonl', 'credentials.jsonl', '.auth-token.jsonl', 'my-secrets.jsonl']) h.put('a/' + name, tool('hidden', name) + '\n')
  h.put('.ssh/chat.jsonl', tool('hidden', 's') + '\n')
  fs.mkdirSync(path.join(h.projects, 'a/folder.jsonl'))
  if (spawnSync('mkfifo', [path.join(h.projects, 'a/pipe.jsonl')]).status !== 0) t.diagnostic('mkfifo unavailable')
  assert.deepEqual(await h.count(), { guide: 1 })
  assert.deepEqual(h.read, ['one.jsonl'])
})

test('a projects folder on another disk is read, and one that leads through a private folder is not', async () => {
  const h = home({}), move = to => { fs.mkdirSync(to, { recursive: true }); fs.writeFileSync(path.join(to, 'one.jsonl'), tool('guide', 't1') + '\n'); fs.utimesSync(path.join(to, 'one.jsonl'), NOW / 1000, NOW / 1000); fs.rmSync(h.projects, { recursive: true }); fs.symlinkSync(to, h.projects) }
  move(path.join(h.dir, 'disk/chats')); assert.deepEqual(await h.count(), { guide: 1 })
  move(path.join(h.dir, '.ssh/chats')); assert.deepEqual(await h.count(), {})
  const far = path.join(h.dir, 'disk/chats'), hop = path.join(h.dir, '.my-token')
  fs.symlinkSync(far, hop); fs.rmSync(h.projects); fs.symlinkSync(hop, h.projects); assert.deepEqual(await h.count(), {}, 'by a private name in between')
  fs.symlinkSync(path.join(h.dir, 'disk'), path.join(h.dir, '.my-token-too')); fs.symlinkSync('.my-token-too', path.join(h.dir, 'alias'))
  fs.rmSync(h.projects); fs.symlinkSync('../alias/chats', h.projects); assert.deepEqual(await h.count(), {}, 'by a folder on the way of a link')
  fs.rmSync(h.projects); assert.deepEqual(await h.count(), {}, 'no chats at all')
})

test('nothing of a chat is kept but names, times and hashes', async () => {
  const canary = 'Zq7Canary9XkT', token = 'sk-ant-api03-' + 'Ab3dEf6hIj9k'.repeat(3)
  const chat = JSON.parse(tool('guide', canary + '-id')); chat.message.content[0].text = canary; chat.message.content[1].input.args = canary
  const h = home({ 'a/one.jsonl': [JSON.stringify(chat), typed('guide', canary + '-uuid').replace('<command-args>', '<command-args>' + canary), tool(token, 't2'), tool(`two words ${canary}`, 't3'), tool('x'.repeat(65), 't4'), typed(`${canary}!`, 'u5'), `{"note":"${canary} <command-name>/"`] })
  assert.deepEqual(await h.count(), { guide: 2 })
  const text = fs.readFileSync(h.cache, 'utf8'), { files } = JSON.parse(text), [[key, entry]] = Object.entries(files)
  assert.ok(!text.includes('Canary') && !text.includes('sk-ant') && !text.includes('one.jsonl') && !text.includes('xxxx') && !text.includes('guide'), text)
  assert.match(key, /^[0-9a-f]{24}$/)
  for (const [name, time, id] of entry[2]) { assert.match(name, /^[0-9a-f]{24}$/); assert.equal(time, NOW - DAY); assert.match(id, /^[0-9a-f]{24}$/) }
  assert.equal(fs.statSync(h.cache).mode & 0o777, 0o600)
})

test('a name that holds a key is not counted, not given back and not written down, whatever stands around the key', async () => {
  const keys = ['prefix_ghp_' + 'D'.repeat(36), 'demo_sk-proj-' + 'D'.repeat(24), 'AKIA' + 'D'.repeat(16) + '_test', 'x.github_pat_' + 'D'.repeat(22), 'my-xoxb-' + '1'.repeat(12), 'xsk-ant-api03-' + 'D'.repeat(24), 'v1_sk-' + 'D'.repeat(30), 'a_AIza' + 'D'.repeat(35), 'pack:ghs_' + 'D'.repeat(36), 'ghp_' + 'D'.repeat(36) + ':guide', 'x' + 'a1b2c3d4'.repeat(4)]
  const h = home({ 'a/one.jsonl': keys.flatMap((k, i) => [typed(k, 'u' + i), tool(k, 't' + i)]) })
  for (const names of [undefined, keys]) for (const again of [1, 2]) {
    assert.deepEqual(await h.count({ names }), {}, String(again))
    const text = fs.readFileSync(h.cache, 'utf8'); for (const key of keys) assert.ok(!text.includes(key) && !text.includes(key.split(':').pop()), key)
  }
  const good = ['task-list', 'task-management-for-large-teams', 'ask-user', 'disk-space', 'risk-review-checklist-for-releases', 'secret-scanner', 'Asia-trip', 'i18n-helper']
  assert.deepEqual(await home({ 'a/one.jsonl': good.map((n, i) => tool(n, 'g' + i)) }).count({ names: good }), Object.fromEntries(good.map(n => [n, 1]).sort()))
})

test('no name is written down, and only the names that are asked for come back', async () => {
  const h = home({ 'a/one.jsonl': [tool('pack:guide', 't1'), tool('somebody-said-this', 't2')] })
  for (const names of [undefined, undefined, ['guide']]) { // without names what is kept does not tell them, so the file is read again
    assert.deepEqual(await h.count({ names }), names ? { guide: 1 } : { guide: 1, 'somebody-said-this': 1 })
    assert.equal(h.read.length, names ? 0 : 1); assert.doesNotMatch(fs.readFileSync(h.cache, 'utf8'), /guide|pack|somebody/)
  }
  assert.deepEqual(await h.count({ names: ['somebody-said-this'] }), { 'somebody-said-this': 1 }, 'a skill that was added later'); assert.deepEqual(h.read, [])
  assert.deepEqual(await h.count({ names: [] }), {})
})

test('names that an earlier version wrote down are gone after one start, also without any chats', async () => {
  const h = home({}); fs.mkdirSync(path.dirname(h.cache), { recursive: true }); fs.writeFileSync(h.cache, JSON.stringify({ version: 1, files: { x: [1, 1, [['somebody', 1, 'x']]] } }))
  fs.rmSync(h.projects, { recursive: true })
  assert.deepEqual(await h.count(), {}); assert.doesNotMatch(fs.readFileSync(h.cache, 'utf8'), /somebody/)
})

test('only files that changed are read again, and files that went away are forgotten', async () => {
  const h = home({ 'a/one.jsonl': [tool('guide', 't1')], 'a/two.jsonl': [tool('other', 't2')] })
  assert.deepEqual(await h.count(), { guide: 1, other: 1 }); assert.equal(h.read.length, 2)
  const written = fs.statSync(h.cache).mtimeMs
  assert.deepEqual(await h.count(), { guide: 1, other: 1 }); assert.deepEqual(h.read, [])
  assert.equal(fs.statSync(h.cache).mtimeMs, written)
  h.put('a/one.jsonl', [tool('guide', 't1'), tool('guide', 't3')].join('\n') + '\n')
  assert.deepEqual(await h.count(), { guide: 2, other: 1 }); assert.deepEqual(h.read, ['one.jsonl'], 'another size')
  h.put('a/two.jsonl', tool('later', 't2') + '\n', NOW - DAY / 2)
  assert.deepEqual(await h.count(), { guide: 2, later: 1 }); assert.deepEqual(h.read, ['two.jsonl'], 'another time')
  fs.rmSync(path.join(h.projects, 'a/two.jsonl'))
  assert.deepEqual(await h.count(), { guide: 2 }); assert.equal(Object.keys(JSON.parse(fs.readFileSync(h.cache, 'utf8')).files).length, 1)
})

test('a cache that is broken, planted or not ours is not believed', async () => {
  const h = home({ 'a/one.jsonl': [tool('guide', 't1')] })
  await h.count()
  const good = JSON.parse(fs.readFileSync(h.cache, 'utf8')), [key] = Object.keys(good.files), [size, time, [use]] = good.files[key]
  const bad = ['', '{', 'null', '[]', '{"version":2}', '{"version":2,"files":[]}', JSON.stringify({ ...good, version: 1 }),
    ...[null, [], [size, time], [size, time, {}], [size, time, [null]], [size, time, [['two words', use[1], use[2]]]], [size, time, [['sk-ant-api03-' + 'Ab3dEf6hIj9k'.repeat(3), use[1], use[2]]]], [size, time, [['guide', use[1], use[2]]]], [size, time, [[use[0], 'now', use[2]]]], [size, time, [[use[0], use[1], 'raw id']]]].map(entry => JSON.stringify({ version: 2, files: { [key]: entry } }))]
  for (const text of bad) {
    fs.writeFileSync(h.cache, text)
    assert.deepEqual(await h.count(), { guide: 1 }, text); assert.deepEqual(h.read, ['one.jsonl'], text)
    assert.deepEqual(JSON.parse(fs.readFileSync(h.cache, 'utf8')), good, 'and it is mended')
  }
  const other = path.join(BASE, 'other.json'); fs.writeFileSync(other, 'mine'); fs.rmSync(h.cache); fs.symlinkSync(other, h.cache)
  assert.deepEqual(await h.count(), { guide: 1 }); assert.equal(fs.readFileSync(other, 'utf8'), 'mine')
})

test('it stops between two reads, gives nothing and leaves no half-done cache', async () => {
  const h = home({ 'a/one.jsonl': [tool('guide', 't1')], 'a/two.jsonl': [tool('guide', 't2')] })
  const now = new AbortController(); now.abort()
  assert.equal(await h.count({ signal: now.signal }), null); assert.deepEqual(h.read, [])
  const later = new AbortController(), seen = []
  assert.equal(await h.count({ signal: later.signal, onRead: f => { seen.push(f); later.abort() } }), null)
  assert.equal(seen.length, 1); assert.ok(!fs.existsSync(h.cache))
  const midway = new AbortController(), long = home({ 'a/long.jsonl': 'x'.repeat(4096) + '\n' + tool('guide', 't') + '\n' })
  setImmediate(() => midway.abort())
  assert.equal(await long.count({ signal: midway.signal, chunkBytes: 1 }), null)
})

test('each settings folder has a cache of its own', t => {
  t.after(() => { delete process.env.CLAUDE_CONFIG_DIR })
  assert.equal(usageFile(path.join(BASE, 'x')), path.join(BASE, 'mamemop-cache/skill-usage.json'))
  process.env.CLAUDE_CONFIG_DIR = path.join(BASE, 'work')
  assert.match(usageFile(path.join(BASE, 'x')), /\/skill-usage-[0-9a-f]{16}\.json$/)
})
