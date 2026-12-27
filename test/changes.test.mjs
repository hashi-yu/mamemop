// The one way mamemop writes: what it refuses, what it leaves when it is stopped at any moment, and what an undo gives back.
//   node --test test/changes.test.mjs
//   MAMEMOP_FUZZ=claude:2000 or MAMEMOP_FUZZ=both:400 runs only the random orders (claude:101-200 for some of them). `both` asks the real codex, so test/live/skills.mjs starts it in a sandbox.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import * as C from '../src/changes.mjs'
import { setJson } from '../src/json-edit.mjs'
import { executePlan, planClean } from '../src/mutate.mjs'
import { codexProjects } from '../src/mcp.mjs'

const FUZZ = process.env.MAMEMOP_FUZZ
const unit = FUZZ ? () => {} : test
const mac = { skip: process.platform !== 'darwin' && 'extended attributes, access rules and file locks are tested on macOS' }
const ENGINE = new URL('../src/changes.mjs', import.meta.url).href, SELF = fileURLToPath(import.meta.url)
const SETTINGS = '{\n  "model": "sonnet",\n  "env": {\n    "TOKEN": "TOP-SECRET"\n  }\n}\n'
const CONFIG = 'model = "gpt"\n\n[projects."/no/such/one"]\ntrust_level = "trusted"\n\n[mcp_servers.a.env]\nTOKEN = "TOP-SECRET"\n\n[projects."/no/such/two"]\ntrust_level = "trusted"\n'

function lab(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-changes-'))), at = (...p) => path.join(home, ...p)
  const open = dir => { fs.chmodSync(dir, 0o700); for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) open(path.join(dir, e.name)) }
  t.after(() => { open(home); fs.rmSync(home, { recursive: true, force: true }) })
  const write = (rel, text, mode = 0o644) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), text); fs.chmodSync(at(rel), mode); return at(rel) }
  const read = rel => { try { return fs.readFileSync(at(rel), 'utf8') } catch { return null } }
  const settings = write('.claude/settings.json', SETTINGS, 0o640), config = write('.codex/config.toml', CONFIG)
  write('.codex/old.sh', '#!/bin/sh\n', 0o755)
  for (const n of ['alpha', 'beta']) write(`.agents/skills/${n}/SKILL.md`, 'Body.\n')
  fs.mkdirSync(at('.claude/skills'))
  fs.symlinkSync('/no/such/skill', at('.claude/skills/ghost'))
  const where = { homeDir: home }, backups = at('.mamemop-backups')
  return {
    home, at, write, read, settings, config, where, backups,
    apply: (changes, more) => C.applyChanges({ label: 'test', changes: [changes].flat() }, { ...where, ...more }), undo: (r, more) => C.undoRecord(r.id, { ...where, ...more }), look: r => C.inspectUndo(r.id, where),
    states: r => C.inspectUndo(r.id, where).rows.map(row => row.state), recover: () => C.recoverUnfinished(where),
    records: () => { try { return fs.readdirSync(backups) } catch { return [] } },
    /** Every file, folder and link in this HOME, without the backups. */
    all: () => fs.readdirSync(home, { recursive: true }).filter(rel => !rel.startsWith('.mamemop-backups')).sort().map(rel => { const s = fs.lstatSync(at(rel)); return `${rel} ${(s.mode & 0o7777).toString(8)} ${s.isSymbolicLink() ? fs.readlinkSync(at(rel)) : s.isFile() ? fs.readFileSync(at(rel), 'latin1') : ''}` }),
    /** What must never be left lying around. */
    litter: () => fs.readdirSync(home, { recursive: true }).filter(rel => /mamemop-tmp|(^|\/)\.(new|gone|lock)|\.new-|backups\/lock$/.test(rel)),
  }
}
const json = (file, name, before, after) => ({ via: 'json', file, path: ['skillOverrides', name], before, after })
const off = (l, name = 'alpha') => json(l.settings, name, undefined, 'off')
const forget = (l, n) => ({ via: 'toml-table', file: l.config, header: `[projects."/no/such/${n}"]`, block: `[projects."/no/such/${n}"]\ntrust_level = "trusted"` })
const blockOf = (l, n) => { const toml = C.tomlSections(l.read('.codex/config.toml')); return toml.block(toml.sections.find(s => s.projectPath === `/no/such/${n}`)) }
const link = (l, n = 'alpha') => ({ via: 'path', path: l.at('.claude/skills', n), before: 'absent', after: { kind: 'symlink', target: `../../.agents/skills/${n}` } })
const drop = p => ({ via: 'path', path: p, after: { kind: 'absent' } })
const edit = (file, fn) => fs.writeFileSync(file, fn(fs.readFileSync(file, 'utf8')))
const works = r => { assert.equal(r.ok, true, r.why); return r }
const refused = (r, why) => { assert.equal(r.ok, false); assert.match(r.why, why); assert.doesNotMatch(r.why, /ENOENT|TOP-SECRET/); return r }

// ---- applying and undoing ----
unit('every kind of change at once, and back to the last byte', t => {
  const l = lab(t), before = l.all()
  const r = works(l.apply([off(l), forget(l, 'one'), off(l, 'beta'), forget(l, 'two'), link(l), drop(l.at('.claude/skills/ghost')), drop(l.at('.codex/old.sh')), { via: 'path', path: l.at('.agents/skills/beta'), after: { kind: 'symlink', target: './alpha' } }]))
  assert.deepEqual(JSON.parse(l.read('.claude/settings.json')).skillOverrides, { alpha: 'off', beta: 'off' })
  assert.equal(l.read('.codex/config.toml'), 'model = "gpt"\n\n[mcp_servers.a.env]\nTOKEN = "TOP-SECRET"\n\n')
  assert.deepEqual([fs.readlinkSync(l.at('.claude/skills/alpha')), fs.readlinkSync(l.at('.agents/skills/beta')), l.read('.codex/old.sh')], ['../../.agents/skills/alpha', './alpha', null])
  assert.deepEqual(fs.readdirSync(l.at('.claude/skills')), ['alpha'])
  for (const e of [{ parentPath: l.home, name: '.mamemop-backups' }, ...fs.readdirSync(l.backups, { recursive: true, withFileTypes: true })]) {
    const s = fs.lstatSync(path.join(e.parentPath ?? e.path, e.name))
    assert.equal(s.mode & 0o777, s.isDirectory() ? 0o700 : 0o600, e.name)
  }
  assert.deepEqual([l.litter(), new Set(l.states(r))], [[], new Set(['exact'])])
  assert.equal(works(l.undo(r)).discarded, true)
  assert.deepEqual([l.all(), l.records(), fs.existsSync(l.backups)], [before, [], false])
})

unit('a project that was registered again, however it is spelled, stops the undo, and nothing changes', t => {
  const table = '[projects."/no/such/one"]\ntrust_level = "trusted"\n', mine = 'trust_level = "untrusted"\n'
  for (const again of [
    `[projects . "/no/such/one"]\n${mine}`, `[ projects."/no/such/one" ] # back\n${mine}`, `[projects.'/no/such/one']\n${mine}`, `["projects"."/no/such\\u002Fone"]\n${mine}`, `[projects."\\U0000002Fno/such/one"]\n${mine}`,
    `projects."/no/such/one".${mine}`, `[projects]\n"/no/such/one".${mine}`, `[projects]\n"/no/such/one" = { trust_level = "untrusted" }\n`, `[[projects]]\n${mine}`, 'model = "not closed\n',
  ]) {
    const l = lab(t)
    fs.writeFileSync(l.config, table)
    const r = works(l.apply(forget(l, 'one'))), manifest = () => fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8')
    fs.writeFileSync(l.config, again)
    const before = [l.all(), manifest()]
    assert.deepEqual(l.states(r), ['blocked'], again)
    refused(l.undo(r), /config\.toml (was edited after this change|has something in it that this app cannot read)/)
    assert.deepEqual([[l.all(), manifest()], l.litter()], [before, []], again)
  }
  const l = lab(t), r = works(l.apply(forget(l, 'one'))) // a table inside it is not in the way
  edit(l.config, s => s + '[projects."/no/such/one".more]\na = 1\n')
  works(l.undo(r)); assert.match(l.read('.codex/config.toml'), /\[projects\."\/no\/such\/one"\]\ntrust_level/)
})

unit('a byte order mark stays at the start of config.toml, once, wherever the table was', t => {
  const table = '[projects."/no/such/one"]\ntrust_level = "trusted"\n', other = '[other]\nx = 1\n'
  for (const eol of ['\n', '\r\n']) for (const [before, after] of [[table + other, table + other + 'y = 2\n'], [table, 'y = 2\n' + table], [other + table, other + 'y = 2\n' + table]]) {
    const l = lab(t), text = s => '\uFEFF' + s.replace(/\n/g, eol)
    fs.writeFileSync(l.config, text(before))
    const r = works(l.apply(forget(l, 'one')))
    assert.equal(l.read('.codex/config.toml').lastIndexOf('\uFEFF'), 0)
    edit(l.config, s => s + `y = 2${eol}`)
    assert.deepEqual(l.states(r), ['spot'])
    works(l.undo(r)); assert.equal(l.read('.codex/config.toml'), text(after))
  }
})

unit('a line in a longer text that looks like a table is not one', t => {
  const l = lab(t), note = 'note = """\n[projects."/no/such/one"]\n[x]\n"""\n', table = '[projects."/no/such/one"]\ntrust_level = "trusted"\n'
  fs.writeFileSync(l.config, note + table)
  const r = works(l.apply(forget(l, 'one'))); assert.equal(l.read('.codex/config.toml'), note)
  edit(l.config, s => 'a = 1\n' + s)
  works(l.undo(r)); assert.equal(l.read('.codex/config.toml'), 'a = 1\n' + note + table)
})

const NOTE = 'developer_instructions = """\n[projects . "/no/such/one"]\njust text\n"""\n', DEAD = '[projects."/no/such/one"]\ntrust_level = "trusted"\n'
unit('TOML 1.1: tables written over several lines are read, and text that looks like a table stays', t => {
  const inline = '[other]\ninfo = { # why\n  name = "ok", # a comment\n\n  list = [\n    { a = 1, },\n  ], more = {\n  },\n}\nat = 07:32\nesc = "\\e\\x41"\n'
  for (const eol of ['\n', '\r\n']) {
    const l = lab(t), text = (NOTE + inline).replace(/\n/g, eol), dead = DEAD.replace(/\n/g, eol), plan = () => planClean({ homeDir: l.home, kinds: ['dead-project'] }).rows
    fs.writeFileSync(l.config, text)
    assert.deepEqual([plan(), codexProjects(text)], [[], []])
    const before = l.all(), change = forget(l, 'one')
    refused(l.apply(change), /was changed since the preview/); assert.deepEqual([l.all(), l.records()], [before, []])
    fs.writeFileSync(l.config, text + dead)
    assert.deepEqual([plan().length, codexProjects(text + dead)], [1, ['/no/such/one']])
    const { results: [done], backupDir } = executePlan(plan(), { apply: true, homeDir: l.home })
    assert.deepEqual([done.status, l.read('.codex/config.toml')], ['applied', text])
    edit(l.config, s => s + `later = 1${eol}`)
    works(l.undo({ id: path.basename(backupDir) })); assert.equal(l.read('.codex/config.toml'), `${text}later = 1${eol}${dead}`)
  }
})

unit('a config.toml that cannot be read as a whole is never changed, and it says so', t => {
  for (const odd of ['info = { name = "ok"\n', 'a = 1\na = 2\n', 'when = someday\n', 'text = """\nnot closed\n', '[a]\n[a]\n']) for (const text of [odd + NOTE + DEAD, NOTE + DEAD + odd]) {
    const l = lab(t)
    fs.writeFileSync(l.config, text)
    const before = l.all(), rows = planClean({ homeDir: l.home, kinds: ['dead-project'] }).rows
    assert.deepEqual(rows.map(r => [r.target, r._op, /cannot read/.test(r.blocked)]), [['~/.codex/config.toml', null, true]])
    assert.deepEqual(executePlan(rows, { apply: true, homeDir: l.home }).results.map(r => r.status), ['skipped-blocked'])
    refused(l.apply([link(l), forget(l, 'one')]), /config\.toml has something in it that this app cannot read/)
    assert.throws(() => C.tomlSections(text))
    assert.deepEqual([l.all(), l.records()], [before, []])
  }
  const l = lab(t), r = works(l.apply(forget(l, 'one'))) // and an undo does not guess either
  edit(l.config, s => s + 'info = {\n')
  const now = l.all()
  refused(l.undo(r), /config\.toml has something in it that this app cannot read/); assert.deepEqual([l.all(), l.records()], [now, [r.id]])
})

unit('an undo never lands in another file than the change did', t => {
  const change = { config: l => forget(l, 'one'), settings: l => off(l) }
  const blocked = (l, r) => { const now = l.all(), kept = l.records(); assert.deepEqual(l.states(r), ['blocked']); refused(l.undo(r), /leads somewhere else now than when it was changed/); assert.deepEqual([l.all(), l.records()], [now, kept]) }
  const swap = (file, target) => { fs.unlinkSync(file); fs.symlinkSync(target, file) }
  for (const which of ['config', 'settings']) {
    const other = which === 'config' ? 'model = "work"\n' : '{"model":"work"}\n', name = l => path.basename(l[which])
    let l = lab(t), r = works(l.apply(change[which](l))), was = fs.readFileSync(l[which]) // a file of its own becomes a link: with other content, then with the very same
    l.write('work', other); swap(l[which], '../work'); blocked(l, r)
    fs.writeFileSync(l.at('work'), was); blocked(l, r)
    fs.unlinkSync(l[which]); fs.writeFileSync(l[which], was); works(l.undo(r))

    l = lab(t); fs.mkdirSync(l.at('dotfiles')); fs.renameSync(l[which], l.at('dotfiles', name(l))); fs.symlinkSync(`../dotfiles/${name(l)}`, l[which]) // a link from the start
    const before = l.all()
    r = works(l.apply(change[which](l))); works(l.undo(r)); assert.deepEqual(l.all(), before)
    r = works(l.apply(change[which](l))); edit(l[which], s => s.replace(/\n$/, '\n\n')); assert.deepEqual(l.states(r), ['spot']); works(l.undo(r)); assert.equal(fs.readlinkSync(l[which]), `../dotfiles/${name(l)}`)
    r = works(l.apply(change[which](l))); l.write('dotfiles/other', other); swap(l[which], '../dotfiles/other'); blocked(l, r)
    swap(l[which], `../dotfiles/${name(l)}`); works(l.undo(r))
  }
  let l = lab(t), r = works(l.apply(off(l))) // the folder above it
  fs.renameSync(l.at('.claude'), l.at('mine')); fs.cpSync(l.at('mine'), l.at('theirs'), { recursive: true, verbatimSymlinks: true }); fs.symlinkSync('theirs', l.at('.claude')); blocked(l, r)
  l = lab(t); r = works(l.apply(drop(l.at('.codex/old.sh')))); fs.renameSync(l.at('.codex'), l.at('mine')); fs.mkdirSync(l.at('theirs')); fs.symlinkSync('theirs', l.at('.codex')); blocked(l, r)
  l = lab(t); r = works(l.apply(json(l.at('repo/.claude/settings.local.json'), 'alpha', undefined, 'off'))); works(l.undo(r)); assert.ok(!fs.existsSync(l.at('repo'))) // a file that was new
})

unit('clean from the command line: a settings file that is a link is blocked too once it leads elsewhere', t => {
  const l = lab(t)
  fs.mkdirSync(l.at('dotfiles')); fs.renameSync(l.config, l.at('dotfiles/a.toml')); fs.symlinkSync('../dotfiles/a.toml', l.config)
  const { backupDir } = executePlan(planClean({ homeDir: l.home, kinds: ['dead-project'] }).rows, { apply: true, homeDir: l.home }), r = { id: path.basename(backupDir) }
  l.write('dotfiles/b.toml', 'model = "work"\n'); fs.unlinkSync(l.config); fs.symlinkSync('../dotfiles/b.toml', l.config)
  const now = l.all(); refused(l.undo(r), /leads somewhere else now/); assert.deepEqual([l.all(), l.records()], [now, [r.id]])
  fs.unlinkSync(l.config); fs.symlinkSync('../dotfiles/a.toml', l.config); works(l.undo(r)); assert.equal(l.read('dotfiles/a.toml'), CONFIG)
})

unit('a new file goes away again, with the folders it needed, unless something else is in them now', t => {
  const l = lab(t), file = l.at('repo/.claude/settings.local.json'), before = l.all(), change = json(file, 'alpha', undefined, 'off')
  let r = works(l.apply(change))
  assert.deepEqual([l.read('repo/.claude/settings.local.json'), fs.statSync(file).mode & 0o777], ['{\n  "skillOverrides": {\n    "alpha": "off"\n  }\n}\n', 0o600])
  works(l.undo(r)); assert.deepEqual(l.all(), before)
  r = works(l.apply(change)); l.write('repo/mine.txt', 'x')
  works(l.undo(r)); assert.deepEqual([fs.existsSync(l.at('repo/.claude')), l.read('repo/mine.txt')], [false, 'x'])
  r = works(l.apply(change)); edit(file, s => setJson(s, ['theirs'], 1))
  works(l.undo(r)); assert.deepEqual(JSON.parse(l.read('repo/.claude/settings.local.json')), { theirs: 1 })
})

unit('CRLF, a byte order mark and permissions are the same after an undo', t => {
  const l = lab(t)
  for (const [mode, text] of [[0o600, '\uFEFF' + SETTINGS.replace(/\n/g, '\r\n')], [0o755, '{}'], [0o644, '']]) {
    l.write('.claude/settings.json', text, mode)
    const r = works(l.apply(off(l)))
    assert.equal(fs.statSync(l.settings).mode & 0o777, mode)
    works(l.undo(r)); assert.deepEqual([l.read('.claude/settings.json'), fs.statSync(l.settings).mode & 0o777], [text, mode])
  }
  l.write('.codex/config.toml', '\uFEFF' + CONFIG.replace(/\n/g, '\r\n'))
  const before = l.read('.codex/config.toml'), r = works(l.apply([forget(l, 'one'), forget(l, 'two')]))
  assert.ok(!/[^\r]\n/.test(l.read('.codex/config.toml')))
  works(l.undo(r)); assert.equal(l.read('.codex/config.toml'), before)
})

unit('an edit elsewhere in the file stays, and only the changed place goes back', t => {
  const l = lab(t)
  let r = works(l.apply(off(l)))
  edit(l.settings, s => setJson(s, ['theirs'], { a: 1 }))
  assert.deepEqual(l.states(r), ['spot'])
  works(l.undo(r)); assert.equal(l.read('.claude/settings.json'), setJson(SETTINGS, ['theirs'], { a: 1 }))
  // Tables go back after the one they followed. Lines that were added since never end up in another table.
  l.write('.codex/config.toml', CONFIG); r = works(l.apply([forget(l, 'one'), forget(l, 'two')]))
  edit(l.config, s => `approval = "never"\n${s}EXTRA = "mine"\n# my later edit\n`)
  works(l.undo(r))
  assert.equal(l.read('.codex/config.toml'), 'approval = "never"\n' + CONFIG.replace('TOKEN = "TOP-SECRET"\n\n', 'TOKEN = "TOP-SECRET"\n\nEXTRA = "mine"\n# my later edit\n'))
})

unit('an edit of the changed place itself is never overwritten, and then nothing else goes back either', t => {
  const l = lab(t), r = works(l.apply([off(l), link(l), forget(l, 'one')]))
  edit(l.settings, s => setJson(s, ['skillOverrides', 'alpha'], 'name-only'))
  const now = l.all()
  assert.deepEqual(l.states(r), ['blocked', 'exact', 'exact'])
  refused(l.undo(r), /settings\.json was edited after this change, in the same place/)
  assert.deepEqual([l.all(), l.records()], [now, [r.id]])
  edit(l.settings, s => setJson(s, ['skillOverrides', 'alpha'], 'off')); works(l.undo(r))
  const gone = works(l.apply(off(l))); fs.rmSync(l.settings)
  refused(l.undo(gone), /was deleted after this change/); assert.ok(!fs.existsSync(l.settings))
})

unit('a place that somebody already put back is left alone', t => {
  const l = lab(t), r = works(l.apply([off(l), link(l)]))
  edit(l.settings, s => setJson(s, ['skillOverrides', 'alpha'], undefined))
  assert.deepEqual(l.states(r), ['already', 'exact'])
  const mine = l.read('.claude/settings.json')
  works(l.undo(r)); assert.deepEqual([l.read('.claude/settings.json'), fs.existsSync(l.at('.claude/skills/alpha'))], [mine, false])
})

unit('seq 1: the same change is not undone twice', t => {
  const l = lab(t), r = works(l.apply(off(l)))
  works(l.undo(r)); edit(l.settings, s => setJson(s, ['skillOverrides', 'alpha'], 'off'))
  const mine = l.read('.claude/settings.json')
  assert.throws(() => l.undo(r), { code: 'BACKUP_UNUSABLE' })
  assert.equal(l.read('.claude/settings.json'), mine)
})

unit('seq 2, 3: the later change to a file is undone first, and then everything is back', t => {
  const l = lab(t), a = works(l.apply(off(l))), other = works(l.apply(link(l))), b = works(l.apply(off(l, 'beta'))), now = l.all()
  assert.ok(a.id < other.id && other.id < b.id)
  refused(l.undo(a), new RegExp(`later change to the same place has to be undone first: ${b.id}`))
  assert.deepEqual(l.all(), now)
  works(l.undo(other)); works(l.undo(b)); works(l.undo(a))
  assert.equal(l.read('.claude/settings.json'), SETTINGS)
  const first = works(l.apply(off(l))), on = works(l.apply(json(l.settings, 'alpha', 'off', undefined)))
  refused(l.undo(first), /undone first/); works(l.undo(on)); works(l.undo(first))
  assert.equal(l.read('.claude/settings.json'), SETTINGS)
})

unit('seq 7: what changed since the preview is not written over', t => {
  const l = lab(t), change = json(l.settings, 'alpha', 'off', undefined)
  l.write('.claude/settings.json', '{"skillOverrides":{"alpha":"name-only"}}')
  const before = l.all()
  refused(l.apply(change), /was changed since the preview/)
  let asked = 0
  const plan = seen => () => { asked++; return { label: 'x', changes: [json(l.settings, 'alpha', 'name-only', 'off')], seen } }
  const moved = C.applyChanges(plan('new'), { expect: 'old', ...l.where })
  assert.deepEqual([moved.ok, moved.moved, moved.plan.seen, asked], [false, true, 'new', 1])
  assert.deepEqual([l.all(), l.records(), fs.existsSync(l.backups)], [before, [], false])
  works(C.applyChanges(plan('same'), { expect: 'same', ...l.where }))
  const r = l.records()[0], { seen } = C.inspectUndo(r, l.where)
  edit(l.settings, s => s + ' ')
  assert.equal(C.undoRecord(r, { expect: seen, ...l.where }).moved, true)
  for (const c of [{ ...forget(l, 'one'), block: '[projects."/no/such/one"]\ntrust_level = "other"' }, { ...link(l), path: l.at('.claude/skills/ghost') }, { ...drop(l.at('.codex/old.sh')), before: 'file:755:0' }]) refused(l.apply(c), /was changed since the preview/)
})

/** Runs `fn` right after the first call of fs[name] that fits. */
function after(t, name, fits, fn) {
  const real = fs[name]
  let done = false
  t.mock.method(fs, name, (...args) => { const out = real(...args); if (!done && fits(...args)) { done = true; fn() } return out })
}
const isTemp = p => String(p).includes('.mamemop-tmp-')
unit('seq 9a, 9b, 9c: what another app saves in between stays, for each file', t => {
  for (const [change, file, save] of [[off, 'settings', s => setJson(s, ['theirs'], 1)], [l => forget(l, 'one'), 'config', s => s + '# saved by codex\n']]) {
    const l = lab(t)
    after(t, 'chmodSync', isTemp, () => edit(l[file], save))
    refused(l.apply([link(l), change(l)]), /was saved by something else just now/)
    t.mock.restoreAll()
    assert.deepEqual([fs.readFileSync(l[file], 'utf8'), fs.existsSync(l.at('.claude/skills/alpha')), l.records(), l.litter()], [save(file === 'config' ? CONFIG : SETTINGS), false, [], []])
    const r = works(l.apply([link(l), change(l)]))
    after(t, 'chmodSync', isTemp, () => edit(l[file], s => s + '\n'))
    const theirs = () => fs.readFileSync(l[file], 'utf8'), now = theirs()
    refused(l.undo(r), /was saved by something else just now/)
    t.mock.restoreAll()
    assert.deepEqual([theirs(), fs.existsSync(l.at('.claude/skills/alpha')), l.records(), l.litter()], [now + '\n', true, [r.id], []])
    works(l.undo(r))
  }
})

unit('a file that is replaced right after the write, without the change: everything goes back', t => {
  const l = lab(t)
  after(t, 'renameSync', (from, to) => to === l.settings, () => fs.writeFileSync(l.settings, '{"theirs":1}'))
  refused(l.apply([link(l), off(l)]), /saved by something else at the same moment/)
  t.mock.restoreAll()
  assert.deepEqual([l.read('.claude/settings.json'), fs.existsSync(l.at('.claude/skills/alpha')), l.records()], ['{"theirs":1}', false, []])
})

unit('a disk that fills up at any write: nothing changes and nothing is left', t => {
  for (const undo of [false, true]) for (let n = 1; ; n++) {
    const l = lab(t), change = [off(l), link(l), forget(l, 'one')], r = undo && works(l.apply(change)), before = l.all(), real = fs.writeFileSync
    let writes = 0
    t.mock.method(fs, 'writeFileSync', (p, body, how) => { if (++writes < n || writes > n + 1) return real(p, body, how); real(p, '', how); throw Object.assign(new Error('full'), { code: 'ENOSPC', path: p }) })
    const run = undo ? l.undo(r) : l.apply(change)
    t.mock.restoreAll()
    if (writes < n) { assert.ok(n > 4 && run.ok, `${n} ${run.why}`); break }
    refused(run, /disk is full/)
    assert.deepEqual([l.all(), l.litter(), l.records().length], [before, [], undo ? 1 : 0], `write ${n}`)
  }
})

// ---- one at a time ----
const child = (script, ...args) => spawn(process.execPath, ['--input-type=module', '-e', `import fs from 'node:fs'; const C = await import(${JSON.stringify(ENGINE)}); ${script}`, ...args], { stdio: ['pipe', 'pipe', 'inherit'] })
const closed = c => new Promise(done => c.on('close', done))
unit('seq 11: two windows that write at once both keep their word', async t => {
  let applied = 0
  await Promise.all(Array.from({ length: 5 }, async () => {
    const l = lab(t), names = ['alpha', 'beta', 'solo'], said = {}
    if (l) fs.mkdirSync(l.backups, { mode: 0o700 }), fs.writeFileSync(path.join(l.backups, 'lock'), '99999999-dead') // all of them find a dead one first
    const windows = names.map(name => child(`const [name, file, homeDir] = process.argv.slice(1); console.log('ready'); process.stdin.once('data', () => { const r = C.applyChanges({ label: name, changes: [{ via: 'json', file, path: ['skillOverrides', name], after: 'off' }] }, { homeDir }); console.log(JSON.stringify(r)); process.exit() })`, name, l.settings, l.home))
    await Promise.all(windows.map((w, i) => new Promise(ready => { said[i] = ''; w.stdout.on('data', d => { said[i] += d; ready() }) })))
    windows.forEach(w => w.stdin.write('y'))
    await Promise.all(windows.map(closed))
    const now = JSON.parse(l.read('.claude/settings.json')).skillOverrides || {}
    names.forEach((name, i) => { const r = JSON.parse(said[i].split('\n')[1]); assert.equal(now[name], r.ok ? 'off' : undefined, r.why); applied += r.ok; if (!r.ok) assert.match(r.why, /Another mamemop|saved by something else/) })
    assert.deepEqual(l.litter(), [])
  }))
  assert.ok(applied >= 5)
})

unit('a lock is never empty, a living one is respected, a dead one is not', t => {
  const l = lab(t), lock = path.join(l.backups, 'lock')
  let seen = null
  works(C.applyChanges(() => { seen = fs.readFileSync(lock, 'utf8'); refused(l.apply(link(l)), /Another mamemop is changing files right now \(process \d+\)/); assert.deepEqual(l.recover(), []); return { label: 'x', changes: [off(l)] } }, l.where))
  assert.match(seen, new RegExp(`^${process.pid}-`))
  for (const text of ['', '99999999-dead']) { fs.writeFileSync(lock, text); works(l.apply(link(l, text ? 'alpha' : 'beta'))); assert.ok(!fs.existsSync(lock)) }
})

unit('a dead lock that another window has already replaced is given back', t => {
  const l = lab(t), lock = path.join(l.backups, 'lock'), before = l.all()
  const other = `${process.ppid}-other`
  fs.mkdirSync(l.backups); fs.writeFileSync(lock, '99999999-dead'); fs.writeFileSync(path.join(l.backups, `.lock-${other}`), other)
  const real = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => { if (from === lock) fs.writeFileSync(lock, other); return real(from, to) })
  refused(l.apply(off(l)), /Another mamemop is changing files/)
  assert.deepEqual([fs.readFileSync(lock, 'utf8'), fs.readdirSync(l.backups), l.all()], [other, [`.lock-${other}`, 'lock'], before])
})

// ---- records ----
unit('seq 12, 13: 20 records of settings files stay, the others are never removed', t => {
  const l = lab(t), script = works(l.apply([drop(l.at('.codex/old.sh'))])), made = []
  for (const [id, manifest] of [['2020-01-01-v1', { version: 1, kind: 'rollback', createdAt: '2020-01-01T00:00:00.000Z', items: [] }], ['2020-01-02-export', { version: 1, kind: 'export', items: [] }]]) l.write(`.mamemop-backups/${id}/manifest.json`, JSON.stringify(manifest))
  for (let i = 0; i < 30; i++) made.push(works(l.apply(json(l.settings, 'alpha', i % 2 ? 'off' : undefined, i % 2 ? undefined : 'off'))).id)
  assert.deepEqual(l.records().sort(), ['2020-01-01-v1', '2020-01-02-export', script.id, ...made.slice(10)].sort())
  for (const r of C.readRecords(l.where).filter(r => r.version === 2)) assert.deepEqual([r.state, r.kind, r.homeDir, typeof r.pid], ['done', 'rollback', l.home, 'number'])
})

unit('backupgone: without its copy nothing is called undone', t => {
  const l = lab(t)
  for (const [change, harm] of [[off(l), d => fs.rmSync(path.join(d, 'data'), { recursive: true })], [drop(l.at('.codex/old.sh')), d => fs.appendFileSync(path.join(d, 'data', fs.readdirSync(path.join(d, 'data'))[0]), 'x')], [link(l), d => fs.rmSync(d, { recursive: true })], [forget(l, 'one'), d => fs.writeFileSync(path.join(d, 'manifest.json'), '{')]]) {
    const r = works(l.apply(change)), now = l.all()
    harm(r.dir)
    for (const run of [() => l.look(r), () => l.undo(r)]) assert.throws(run, { code: 'BACKUP_UNUSABLE' })
    assert.deepEqual(l.all(), now)
  }
  for (const id of ['', '.', '..', '../x', 'a/b', '.new-1', null]) assert.throws(() => C.inspectUndo(id, l.where), /invalid backup id/)
})

unit('a backup of the first format: exactly back when nothing was touched, and never over an edit', t => {
  const l = lab(t), before = l.all(), text = l.read('.claude/settings.json'), dir = path.join(l.backups, 'old')
  const make = () => {
    l.write('.mamemop-backups/old/data/file-0', text, 0o600); l.write('.mamemop-backups/old/data/tree-3/SKILL.md', 'Body.\n', 0o600)
    edit(l.settings, s => setJson(s, ['model'], undefined))
    fs.mkdirSync(l.at('new')); fs.symlinkSync('x', l.at('new/link')); fs.rmSync(l.at('.agents/skills/beta'), { recursive: true }); fs.symlinkSync('alpha', l.at('.agents/skills/beta'))
    const items = [{ path: l.settings, kind: 'file', backup: 'data/file-0', mode: 0o640 }, { path: l.at('new'), kind: 'absent' }, { path: l.at('new/link'), kind: 'absent' }, { path: l.at('.agents/skills/beta'), kind: 'dir', mode: 0o755, entries: [{ rel: 'SKILL.md', kind: 'file', mode: 0o644, backup: 'data/tree-3/SKILL.md' }] }]
    for (const i of items) i.after = C.stateOf(i.path)
    l.write('.mamemop-backups/old/manifest.json', JSON.stringify({ version: 1, id: 'old', kind: 'rollback', createdAt: '2020-01-01T00:00:00.000Z', items }))
  }
  make(); works(l.undo({ id: 'old' })); assert.deepEqual([l.all(), l.records()], [before, []])
  make(); edit(l.settings, s => s + '\n')
  const now = l.all()
  refused(l.undo({ id: 'old' }), /settings\.json was edited after this change/); assert.deepEqual([l.all(), fs.existsSync(dir)], [now, true])
})

// ---- stopped at any moment ----
// The child counts every call that changes the disk and kills itself before the nth one, or in the middle of it.
const KILLED = `
  const [homeDir, verb, arg, n, half] = process.argv.slice(1); let calls = 0
  for (const name of ['writeFileSync', 'renameSync', 'linkSync', 'unlinkSync', 'mkdirSync', 'rmdirSync', 'rmSync', 'symlinkSync', 'chmodSync', 'copyFileSync']) {
    const real = fs[name]
    fs[name] = (...a) => { if (++calls === +n) { if (half && name === 'writeFileSync') real(a[0], Buffer.from(a[1]).subarray(0, a[1].length >> 1), a[2]); process.kill(process.pid, 'SIGKILL') } return real(...a) }
  }
  const r = verb === 'undo' ? C.undoRecord(arg, { homeDir }) : C.applyChanges({ label: 'x', changes: JSON.parse(arg) }, { homeDir })
  process.stdout.write(r.ok ? 'done' : r.why)`
for (const [name, changes, { verb = 'apply', half = false, later = false } = {}] of [
  ['one setting', l => [off(l)]], ['one setting, half written', l => [off(l)], { half: true }],
  ['settings, tables and links', l => [off(l), forget(l, 'one'), link(l), drop(l.at('.claude/skills/ghost'))]],
  ['a script and a folder', l => [drop(l.at('.codex/old.sh')), { via: 'path', path: l.at('.agents/skills/beta'), after: { kind: 'symlink', target: 'alpha' } }]],
  ['a new file in a new folder', l => [json(l.at('repo/.claude/settings.local.json'), 'alpha', undefined, 'off')], { half: true }],
  ['undoing settings and links', l => [off(l), forget(l, 'one'), link(l)], { verb: 'undo' }],
  ['undoing a script and a folder', l => [drop(l.at('.codex/old.sh')), { via: 'path', path: l.at('.agents/skills/beta'), after: { kind: 'symlink', target: 'alpha' } }], { verb: 'undo' }],
  ['undoing after an edit elsewhere', l => [off(l), link(l)], { verb: 'undo', later: true }],
]) {
  unit(`killed at every step of ${name}: the next start puts it right`, { concurrency: false }, async t => {
    let next = 1, last = Infinity
    const work = async () => {
      for (let n; (n = next++) < last;) {
        const l = lab(t), start = l.all(), list = changes(l), r = verb === 'undo' && works(l.apply(list))
        if (later) edit(l.settings, s => setJson(s, ['theirs'], 1))
        const c = child(KILLED, l.home, verb, r ? r.id : JSON.stringify(list), n, half ? 'half' : ''), out = []
        c.stdout.on('data', d => out.push(d)); await closed(c)
        if (c.signalCode !== 'SIGKILL') { assert.equal(out.join(''), 'done'); last = Math.min(last, n); continue }
        const found = l.recover()
        assert.deepEqual(found.filter(f => !f.ok), [], `step ${n}`)
        assert.deepEqual([l.recover(), l.litter()], [[], []], `step ${n}`)
        for (const rec of C.readRecords(l.where)) { assert.equal(rec.state, 'done'); works(l.undo(rec)) } // finished before the kill, or not started: u still works
        if (later) assert.deepEqual([JSON.parse(l.read('.claude/settings.json')), fs.existsSync(l.at('.claude/skills/alpha'))], [{ ...JSON.parse(SETTINGS), theirs: 1 }, false], `step ${n}`)
        else assert.deepEqual(l.all(), start, `step ${n}`)
        assert.deepEqual(l.records(), [], `step ${n}`)
      }
    }
    await Promise.all(Array.from({ length: 6 }, work))
    assert.ok(last > 8 && last < 200, `${last} steps`)
  })
}

unit('recovery leaves alone what somebody edited meanwhile, says so every time, and reading never writes', t => {
  const l = lab(t), r = works(l.apply([off(l), link(l)])), file = path.join(r.dir, 'manifest.json')
  edit(file, s => s.replace('"state": "done"', '"state": "applying"').replace(/"pid": \d+/, '"pid": 99999999'))
  edit(l.settings, s => setJson(s, ['skillOverrides', 'alpha'], 'on'))
  const now = l.all(), manifest = fs.readFileSync(file, 'utf8')
  assert.deepEqual(C.unfinished(l.where).map(u => u.id), [r.id])
  for (let i = 0; i < 2; i++) {
    const [found, ...more] = l.recover()
    assert.deepEqual([found.id, found.dir, found.ok, more, l.all(), fs.readFileSync(file, 'utf8')], [r.id, r.dir, false, [], now, manifest])
    assert.match(found.why, /settings\.json was edited after this change, in the same place/)
  }
  edit(l.settings, s => setJson(s, ['skillOverrides', 'alpha'], 'off'))
  assert.deepEqual([l.recover().map(f => f.ok), l.recover(), l.read('.claude/settings.json'), fs.existsSync(l.at('.claude/skills/alpha'))], [[true], [], SETTINGS, false])
})

unit('copies of Codex settings are removed only when nobody uses them any more', t => {
  const l = lab(t), tmp = l.at('tmp')
  for (const n of [`mamemop-codex-99999999-a`, `mamemop-codex-${process.ppid}-b`, 'mamemop-codex-c', 'mamemop-changes-99999999']) l.write(`tmp/${n}/config.toml`, 'x')
  const env = { ...process.env, TMPDIR: tmp, HOME: l.home }
  execFileSync(process.execPath, ['--input-type=module', '-e', `(await import(${JSON.stringify(ENGINE)})).recoverUnfinished()`], { env })
  assert.deepEqual(fs.readdirSync(tmp).sort(), [`mamemop-codex-${process.ppid}-b`, 'mamemop-codex-c', 'mamemop-changes-99999999'].sort())
  assert.ok(!fs.existsSync(l.backups))
})

// ---- what is refused ----
unit('chmod 444, a hard link, a folder, a FIFO, no permission and a link to nowhere are refused with a reason, before anything is written', t => {
  for (const [harm, why] of [
    [f => fs.chmodSync(f, 0o444), /is read-only/], [f => fs.linkSync(f, f + '.twin'), /hard link/], [f => { fs.rmSync(f); fs.mkdirSync(f) }, /not a regular file/],
    [f => { fs.rmSync(f); execFileSync('mkfifo', [f]) }, /not a regular file/], [f => fs.chmodSync(f, 0o200), /cannot be opened/], [f => fs.chmodSync(path.dirname(f), 0o555), /cannot be opened or changed/],
    [f => { fs.rmSync(f); fs.symlinkSync('nowhere.json', f) }, /is a link to a file that is not there/], [f => { fs.rmSync(f); fs.symlinkSync(path.basename(f), f) }, /is a link that leads in a circle/],
    [f => fs.writeFileSync(f, Buffer.from([0x7b, 0xff, 0x7d])), /is not UTF-8 text/], [f => fs.writeFileSync(f, '{"a":TOP-SECRET}'), /is not valid JSON/],
  ]) {
    const l = lab(t); harm(l.settings)
    const list = () => fs.readdirSync(l.home, { recursive: true }).sort(), before = list(), st = fs.lstatSync(l.settings, { bigint: true })
    refused(l.apply([link(l), off(l)]), why)
    const now = fs.lstatSync(l.settings, { bigint: true })
    assert.deepEqual([list(), now.ino, now.mtimeNs, now.mode], [before, st.ino, st.mtimeNs, st.mode])
    assert.match(C.refusalOf(off(l)), why)
  }
  const l = lab(t), r = works(l.apply(off(l)))
  fs.chmodSync(l.settings, 0o440); refused(l.undo(r), /is read-only/); fs.chmodSync(l.settings, 0o640); works(l.undo(r))
})

unit('a settings file that is a link: the link stays, and the file behind it changes', t => {
  const l = lab(t)
  fs.mkdirSync(l.at('dotfiles')); fs.renameSync(l.settings, l.at('dotfiles/s.json')); fs.symlinkSync('../dotfiles/s.json', l.settings)
  const before = l.all(), r = works(l.apply(off(l)))
  assert.deepEqual([fs.readlinkSync(l.settings), JSON.parse(l.read('dotfiles/s.json')).skillOverrides], ['../dotfiles/s.json', { alpha: 'off' }])
  works(l.undo(r)); assert.deepEqual(l.all(), before)
  works(l.apply([off(l), json(l.at('dotfiles/s.json'), 'beta', undefined, 'off')])) // two names, one file
  assert.deepEqual(JSON.parse(l.read('dotfiles/s.json')).skillOverrides, { alpha: 'off', beta: 'off' })
})

const attributes = f => execFileSync('/bin/ls', ['-led@O', f], { encoding: 'utf8' }).replace(/^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+\d+ .*? (\/)/, '$1 $2').replace(/[ \t]+/g, ' ')
const sh = (cmd, ...args) => execFileSync(cmd, args)
unit('macOS: Finder tags and access rules survive a change and its undo', mac, t => {
  const l = lab(t), before = {}
  for (const f of [l.settings, l.config, l.at('.codex/old.sh'), l.at('.agents/skills/beta/SKILL.md'), l.at('.agents/skills/beta')]) { sh('/usr/bin/xattr', '-w', 'com.example.tag', 'red', f); sh('/bin/chmod', '+a', 'everyone allow read', f); before[f] = attributes(f) }
  assert.match(before[l.settings], /com\.example\.tag[^]*everyone allow read/)
  const r = works(l.apply([off(l), forget(l, 'one'), drop(l.at('.codex/old.sh')), { via: 'path', path: l.at('.agents/skills/beta'), after: { kind: 'symlink', target: 'alpha' } }]))
  assert.equal(attributes(l.settings), before[l.settings])
  works(l.undo(r)); for (const f in before) assert.equal(attributes(f), before[f])
})
unit('macOS: uchg and a rule against deleting are refused, and no temporary file stays', mac, t => {
  const l = lab(t), before = l.all()
  sh('/usr/bin/chflags', 'uchg', l.settings)
  refused(l.apply([link(l), off(l)]), /is locked/)
  sh('/usr/bin/chflags', 'nouchg', l.settings)
  for (const change of [off(l), drop(l.at('.codex/old.sh'))]) {
    const f = change.file ?? change.path
    sh('/bin/chmod', '+a', 'everyone deny delete', f)
    const rules = attributes(f)
    refused(l.apply([link(l), change]), /cannot be opened or changed/)
    assert.deepEqual([l.all(), l.litter(), l.records(), attributes(f)], [before, [], [], rules])
    sh('/bin/chmod', '-N', f)
  }
  const r = works(l.apply(off(l))) // and in the way of an undo
  sh('/usr/bin/chflags', 'uchg', l.settings); refused(l.undo(r), /is locked/); sh('/usr/bin/chflags', 'nouchg', l.settings)
  works(l.undo(r)); assert.deepEqual([l.all(), l.litter()], [before, []])
})

// ---- random orders ----
// What mamemop, the user and other tools do, in any order. After every step: no file is broken, no edit from elsewhere is lost, a refusal changed nothing,
// and an undo that says it worked did. With nothing from elsewhere in between, undoing everything gives back every byte.
const random = seed => { let x = Math.imul(seed, 2654435761) >>> 0 || 1; return n => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x % n } }
function fuzz(t, seed, both) {
  const l = lab(t), r = random(seed), pick = list => list[r(list.length)], start = l.all(), made = [], mine = { settings: new Set(), config: new Set() }, repo = l.at('repo/.claude/settings.local.json')
  let elsewhere = false
  const md = n => l.at('.agents/skills', n, 'SKILL.md'), names = ['alpha', 'beta'], value = (f, n) => { const s = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8') || '{}') : {}; return s.skillOverrides?.[n] }
  if (both) l.write('.codex/config.toml', CONFIG.replace('[mcp_servers.a.env]', '[mcp_servers.a]\ncommand = "/usr/bin/true"\n\n[mcp_servers.a.env]')) // the real Codex reads it
  if (both) for (const n of names) l.write(`.agents/skills/${n}/SKILL.md`, `---\nname: ${n}\ndescription: Lab skill\n---\nhi\n`)
  const begin = both ? l.all() : start, isOff = n => l.read('.codex/config.toml').split(/^(?=\[)/m).some(b => b.startsWith('[[skills.config]]') && b.includes(JSON.stringify(md(n))) && /enabled = false/.test(b))
  const claude = () => { const f = pick([l.settings, repo]), n = pick(names), before = value(f, n); return json(f, n, before, before === undefined ? pick(['off', 'name-only']) : pick([undefined, 'on'])) }
  const codex = () => { const n = pick(names), was = !isOff(n); return { via: 'codex-skill', file: l.config, skill: md(n), before: was, after: !was, cwd: l.home } }
  const table = () => { const n = pick(['one', 'two']); return l.read('.codex/config.toml')?.includes(`/no/such/${n}"`) ? { ...forget(l, n), block: blockOf(l, n) } : null }
  const shortcut = () => { const n = pick(names), at = link(l, n); return fs.lstatSync(at.path, { throwIfNoEntry: false }) ? drop(at.path) : at }
  const say = []
  for (let step = 0, steps = 3 + r(8); step < steps; step++) {
    const now = l.all(), what = r(10)
    if (what < 5) {
      const changes = Array.from({ length: 1 + r(2) }, () => pick(both ? [claude, codex, codex, shortcut] : [claude, claude, table, shortcut])()).filter(Boolean)
      const places = changes.map(c => JSON.stringify([c.path, c.file, c.skill, c.header]))
      if (!changes.length || new Set(places).size < places.length) continue
      const run = l.apply(changes)
      say.push(`apply ${changes.map(c => `${c.via} ${c.path ?? c.header ?? c.skill} ${JSON.stringify(c.after)}`)}: ${run.why ?? 'ok'}`)
      if (!run.ok) { assert.deepEqual(l.all(), now, say.join('\n')); assert.fail(`refused: ${say.join('\n')}`) }
      for (const c of changes) if (c.block) for (const token of [...mine.config]) if (c.block.includes(token)) mine.config.delete(token) // a comment behind a table goes, and comes back, with it
      made.push({ ...run, changes })
    } else if (what < 8 && made.length) {
      const r = pick(made)
      let run
      try { run = l.undo(r) } catch (err) { assert.equal(err.code, 'BACKUP_UNUSABLE'); assert.ok(r.undone, say.join('\n')); run = { ok: false, why: 'gone' } }
      say.push(`undo ${made.indexOf(r)}: ${run.why ?? 'ok'}`)
      if (!run.ok) { assert.deepEqual(l.all(), now, say.join('\n')); continue }
      assert.ok(!r.undone); r.undone = true
      for (const c of r.changes) {
        if (c.via === 'json') assert.equal(value(c.file, c.path[1]), c.before, say.join('\n'))
        if (c.via === 'codex-skill') assert.equal(!isOff(path.basename(path.dirname(c.skill))), c.before, say.join('\n'))
        if (c.via === 'toml-table') { assert.ok(l.read('.codex/config.toml').replace(/\n+/g, '\n').includes(c.block.replace(/\n+/g, '\n')), say.join('\n')); for (const [token] of c.block.matchAll(/ext_\d+/g)) mine.config.add(token) }
      }
    } else {
      elsewhere = true
      const token = `ext_${step}`, how = r(4)
      say.push(`elsewhere ${how}`)
      if (how === 0) { edit(l.settings, s => setJson(s, [token], 1)); mine.settings.add(token) }
      else if (how === 1) { edit(l.config, s => pick([`# ${token}\n${s}`, `${s}\n# ${token}\n`, `${s}\n[projects."/${token}"]\ntrust_level = "trusted"\n`])); mine.config.add(token) }
      else if (how === 2) edit(l.settings, s => setJson(s, ['skillOverrides', pick(names)], pick(['off', 'on'])))
      else fs.rmSync(repo, { force: true })
    }
    JSON.parse(l.read('.claude/settings.json'))
    for (const [file, tokens] of Object.entries(mine)) for (const token of tokens) assert.ok(fs.readFileSync(l[file], 'utf8').includes(token), `${token} is lost\n${say.join('\n')}`)
    assert.deepEqual(l.litter(), [])
  }
  if (!elsewhere) { for (const r of made.filter(r => !r.undone).reverse()) works(l.undo(r)); assert.deepEqual(l.all(), begin, say.join('\n')) }
}
const [kind, seeds] = (FUZZ || 'claude:200').split(':'), [last, first = 1] = seeds.split('-').map(Number).reverse()
test(`${last - first + 1} random orders of changes, undos and edits from elsewhere (${kind})`, { concurrency: false }, async t => {
  for (let seed = first; seed <= last; seed++) {
    const ends = []
    try { fuzz({ after: fn => ends.push(fn) }, seed, kind === 'both') } catch (err) { err.message = `seed ${seed}: ${err.message}`; throw err } finally { ends.forEach(fn => fn()) }
  }
})
