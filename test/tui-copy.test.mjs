import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { brings, FACT, HOOK_MOMENT, hookRuns, LABEL, skillDates, skillUse, SPEECH, VALUE } from '../src/tui-copy.mjs'
import { THEMES, themeTitle } from '../src/tui-theme.mjs'
import { wrap } from '../src/tui.mjs'

// Every way the bean can say something that depends on a number, a name or a place.
const WAYS = {
  secrets: [[1], [2], [999]], checks: [[1], [2], [999]], group: [[2], [999]], tidy: [[true], [false]],
  waiting: [[LABEL.checkingFolders], [LABEL.checkingCodex], [LABEL.askingCodex], [LABEL.checkingSkills]],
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

test('hookRuns: when a hook runs, and what it waits for', () => {
  const cases = [
    ['PreToolUse', null, null, 'before the AI takes an action'],
    ['PreToolUse', 'Bash', null, 'before the AI uses Bash'],
    ['PreToolUse', '^Bash$', null, 'before the AI uses Bash'],
    ['PreToolUse', 'Edit|Write', null, 'before the AI uses Edit or Write'],
    ['PreToolUse', '^(Edit|Write)$', null, 'before the AI uses Edit or Write'],
    ['PreToolUse', 'Edit, Write | NotebookEdit', null, 'before the AI uses Edit, Write or NotebookEdit'],
    ['PreToolUse', 'mcp__memory__.*', null, 'before the AI uses a tool matching mcp__memory__.*'],
    ['PreToolUse', '^Edit|Write$', null, 'before the AI uses a tool matching ^Edit|Write$'],
    ['PreToolUse', '|', null, 'before the AI uses a tool matching |'],
    ['PreToolUse', 'Bash', 'Bash(git *)', 'before the AI uses Bash, only for Bash(git *)'],
    ['PreToolUse', null, 'Bash(git *)', 'before the AI takes an action, only for Bash(git *)'],
    ['PostToolUse', 'Write', null, 'after the AI uses Write'],
    ['PostToolUseFailure', 'Bash', null, 'after Bash fails'],
    ['PermissionRequest', 'Bash', null, 'when the AI asks permission to use Bash'],
    ['SessionStart', 'startup|resume', null, 'when a chat starts (startup, resume)'],
    ['SubagentStart', '^my-plugin:reviewer$', null, 'when a helper AI starts (matching ^my-plugin:reviewer$)'],
    ['Stop', null, null, 'when the AI finishes'],
    ['SomethingNew', 'Bash', null, ''],
    ['constructor', null, null, ''],
  ]
  for (const [event, matcher, only, says] of cases) assert.equal(hookRuns({ event, matcher, only }), says, `${event} ${matcher} ${only}`)
  for (const event of Object.keys(HOOK_MOMENT)) for (const matcher of [null, 'one', 'one.*']) assert.doesNotMatch(hookRuns({ event, matcher, only: null }), /symlink|override|\brepo\b|context|token|undefined|null/i)
})

test('skillDates: days where this Mac is, and the second one only when it is another day', () => {
  const at = Date.parse('2026-09-01T20:00:00Z'), hour = 3600e3
  const inZone = (TZ, facts) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `const { skillDates } = await import(${JSON.stringify(new URL('../src/tui-copy.mjs', import.meta.url).href)}); console.log(JSON.stringify(skillDates(${JSON.stringify(facts)})))`], { env: { ...process.env, TZ }, encoding: 'utf8' }))
  assert.deepEqual(inZone('Asia/Tokyo', { addedMs: at, updatedMs: at + hour }), [['Added', 'Sep 2, 2026']])
  assert.deepEqual(inZone('UTC', { addedMs: at, updatedMs: at + hour }), [['Added', 'Sep 1, 2026']])
  assert.deepEqual(inZone('UTC', { addedMs: at, updatedMs: at + 5 * hour }), [['Added', 'Sep 1, 2026'], ['Updated', 'Sep 2, 2026']]) // the same day in Tokyo
  assert.deepEqual(inZone('Asia/Tokyo', { addedMs: at, updatedMs: at + 5 * hour }), [['Added', 'Sep 2, 2026']])
  for (const bad of [0, -1, NaN, Infinity, null, undefined]) {
    assert.deepEqual(skillDates({ addedMs: bad, updatedMs: bad }), [], String(bad))
    assert.deepEqual(skillDates({ addedMs: bad, updatedMs: at }).map(f => f[0]), ['Updated'], String(bad))
  }
})

test('what goes without saying has no words', () => {
  assert.equal(VALUE.origin.local, undefined)
  for (const gone of ['length', 'keys', 'check']) assert.equal(FACT[gone], undefined, gone)
})

test('skillUse: how often, and nothing moves when the last 30 days are known', () => {
  const lastUsedAt = Date.now() - 2 * 864e5, use = (uses, last30, more, room) => skillUse({ uses, last30, lastUsedAt: uses ? lastUsedAt : null, inClaude: true, ...more }, room)
  for (const last30 of [null, 0, 3]) for (const inClaude of [true, false]) assert.deepEqual(use(null, last30, { inClaude }), [])
  for (const last30 of [null, 0]) {
    assert.deepEqual(use(0, last30), [['Used', 'never in Claude Code']])
    assert.deepEqual(use(0, last30, { inClaude: false }), [])
    assert.deepEqual(use(5, last30), [['Used', '5 times, last 2 days ago']])
    assert.deepEqual(use(5, last30, { lastUsedAt: null }), [['Used', '5 times']])
  }
  assert.deepEqual(use(12, 3), [['Used', '12 times, 3 in the last 30 days']])
  assert.deepEqual(use(1, 1), [['Used', '1 time, 1 in the last 30 days']])
  assert.deepEqual(use(2, 3), [['Used', '3 times, 3 in the last 30 days']])
  assert.deepEqual(use(0, 3), [['Used', '3 times, 3 in the last 30 days']]) // never to say "never" of what was just counted
  assert.deepEqual(use(0, 3, { inClaude: false }), [])
  assert.deepEqual(use(12, 12, {}, 31), [['Used', '12 times,'], ['', '12 in the last 30 days']])
  for (const uses of [0, 1, 9, 10, 99, 100, 9999]) for (const last30 of [0, 1, uses]) if (last30 <= Math.max(uses, 1)) {
    const before = use(uses, null, {}, 31), after = use(uses, last30, {}, 31)
    assert.equal(after.length, before.length, `${uses} ${last30}`)
    for (const [, words] of [...before, ...after]) assert.ok(words.length <= 31, words)
  }
})

test('brings: what there is of each kind, without the kinds there is nothing of', () => {
  const none = { skills: 0, commands: 0, agents: 0, hooks: 0, mcp: 0 }
  assert.equal(brings({ ...none, skills: 3, commands: 1, hooks: 1, mcp: 2 }), '3 skills, 1 command, 1 hook, 2 MCP servers')
  assert.equal(brings({ skills: 1, commands: 2, agents: 1, hooks: 2, mcp: 1 }), '1 skill, 2 commands, 1 helper agent, 2 hooks, 1 MCP server')
  for (const nothing of [none, null, undefined]) assert.equal(brings(nothing), '')
})
