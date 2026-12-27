import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { THEMES, PALETTES, TOOL, QUIET, ICONS, ICON, PIXELS, isTheme, themeCalled, nextTheme, themeFile, readTheme, saveTheme, startTheme, createTheme, renderMascot, isUtf8, iconSet, colorDepth, SURFACE_THEMES, resolveSurfaceTheme, surfaces, BACKGROUNDS, startBackground, luminance, modeOf, BOLD, DIM } from '../src/tui-theme.mjs'

const TEN = ['bean', 'berry', 'citrus', 'peach', 'matcha', 'playdate', 'honey', 'strawberry', 'arcade', 'sand'], MOODS = ['secret', 'attention', 'tidy']
/** The colours a text sets, read the way a terminal reads them: 38;5;106 is one text colour, and not a background as well. */
function colours(text) {
  const front = [], back = []
  for (const [, code] of text.matchAll(/\x1b\[([\d;]*)m/g)) for (let p = code.split(';').map(Number); p.length;) {
    const n = p.shift()
    if (n === 38 || n === 48) (n === 38 ? front : back).push(p.splice(0, p[0] === 5 ? 2 : 4).slice(1).join())
    else if (n >= 30 && n <= 37 || n >= 90 && n <= 97) front.push(n)
    else if (n >= 40 && n <= 47 || n >= 100 && n <= 107) back.push(n)
  }
  return { front, back }
}
const LOOKS = [1, 2].flatMap(ambiguous => [{}, { icons: 'nerd' }, { depth: 4 }, { depth: 4, icons: 'nerd' }, { color: false }, { utf8: false }, { utf8: false, color: false }].map(look => ({ ambiguous, ...look })))
/** Everything a theme draws that is not filled: { row, x, t, s }. */
const lines = (T, ambiguous) => [T.frame({ here: true, x: 0, y: 2, w: 56, h: 21, title: 'All', count: '1 of 12', ambiguous }), T.frame({ x: 57, y: 2, w: 53, h: 21, title: 'This Mac', ambiguous }), T.bubble({ x: 79, y: 4, w: 25, h: 5, tail: 6, ambiguous }), T.rule(5, 14, 39, ambiguous),
  Object.keys(ICONS).map(name => ({ row: 0, x: 0, ...T.icon(name) })), T.brand.map(p => ({ row: 0, x: 0, ...p })), T.offTag('Claude Code: off'), [.001, .5, 1].flatMap(v => { const b = T.bar(v, 20); return [b.on, b.off] })].flat()
const filled = T => [T.pill('All', 'all'), ...Object.keys(TOOL).map(t => T.pill(t, t))]

test('ten names, and t goes round them', () => {
  assert.deepEqual(THEMES, TEN)
  assert.deepEqual(THEMES.map(nextTheme), [...TEN.slice(1), 'bean'])
  for (const name of [...Object.getOwnPropertyNames(Object.prototype), '', 'Bean', 'bean ', 'retro', null, undefined, true, ['bean'], {}]) { assert.equal(isTheme(name), false, String(name)); assert.equal(createTheme({ name }).name, 'bean') }
})

test('a theme of an earlier version is bean, any other name is no theme', () => {
  for (const name of TEN) assert.equal(themeCalled(name), name)
  for (const name of ['retro', 'pastel', 'toy']) assert.equal(themeCalled(name), 'bean')
  for (const name of [...Object.getOwnPropertyNames(Object.prototype), '', 'Retro', 'nope', null, undefined, true, ['bean']]) assert.equal(themeCalled(name), null, String(name))
})

test('the themes differ in colours and in nothing else', () => {
  for (const { ambiguous, ...look } of LOOKS) {
    const of = name => { const T = createTheme({ name, ...look }); return { T, shape: JSON.stringify([...lines(T, ambiguous), ...filled(T)].map(({ row, x, t }) => [row, x, t])), style: JSON.stringify([...lines(T, ambiguous).map(p => p.s), T.ink, T.row]) } }
    const all = TEN.map(of), where = JSON.stringify({ ambiguous, ...look })
    assert.equal(new Set(all.map(a => a.shape)).size, 1, where)
    assert.equal(new Set(all.map(a => a.style)).size, look.color === false ? 1 : TEN.length, where)
    for (const mood of MOODS) assert.equal(new Set(all.map(({ T }) => JSON.stringify(T.bean(3, 60, mood, ambiguous)))).size, 1, where)
    for (const tool of Object.keys(TOOL)) assert.equal(new Set(all.map(({ T }) => JSON.stringify(T.pill('x', tool)))).size, 1, where)
  }
})

test('only pills, the selected row and the bean fill the background, and never with the 16 colours of the terminal or without colour', () => {
  for (const name of TEN) for (const { ambiguous, ...look } of LOOKS) {
    const T = createTheme({ name, ...look }), fills = look.color !== false && look.depth !== 4
    assert.deepEqual(colours(lines(T, ambiguous).map(p => p.s + p.t).join('')).back, [])
    assert.equal(T.fills, fills)
    for (const s of [...filled(T).map(p => p.s), ...Object.values(T.row)]) assert.equal(colours(s).back.length, fills ? 1 : 0)
    if (look.color === false) assert.deepEqual(colours([...lines(T, ambiguous), ...filled(T), ...T.bean(3, 60, 'secret', ambiguous).pieces].map(p => p.s + p.t).join('')), { front: [], back: [] })
  }
})

// WCAG 2: contrast of a fixed colour number on a background
const rgb = n => n >= 232 ? Array(3).fill(8 + 10 * (n - 232)) : [Math.floor((n - 16) / 36), Math.floor((n - 16) / 6) % 6, (n - 16) % 6].map(i => [0, 95, 135, 175, 215, 255][i])
const light = c => c.map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((n, v, i) => n + v * [.2126, .7152, .0722][i], 0)
const contrast = (a, b) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + .05) / (y + .05) }
const TERMINALS = ['16191d', '1a1b26', '1e1e1e', '212734', '282c34', 'ffffff', 'fbf9f3'].map(h => [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16)))

test('words can be read and lines can be seen on dark and on light terminals', () => {
  const need = { keys: 3, head: 3, good: 3, secret: 3, attention: 3, here: 1.9, brand: 1.9, app: 1.9, cursor: 1.9, mark: 1.9, bubble: 1.9 }
  for (const [name, { pill: [fill, front, second], line, ...roles }] of [...Object.entries(PALETTES), ['every theme', { pill: [0, 0, 0], line: [0, 0], keys: QUIET }]]) {
    for (const [role, [n]] of Object.entries(roles)) if (n) for (const bg of TERMINALS) assert.ok(contrast(rgb(n), bg) >= need[role], `${name} ${role} ${n} on ${bg}: ${contrast(rgb(n), bg)}`)
    if (fill) assert.ok(contrast(rgb(front), rgb(fill)) >= 7 && contrast(rgb(second), rgb(fill)) >= 4.5, `${name} pill`)
  }
  for (const [tool, [back, front]] of Object.entries(TOOL)) assert.ok(contrast(rgb(front), rgb(back)) >= 4, tool)
})

test('nothing else has the colour of a warning, and nothing has the colour of a tool', () => {
  const tools = Object.values(TOOL).map(([back]) => back), num = c => +`${c}`.split(';').pop()
  for (const [name, { pill, ...roles }] of Object.entries(PALETTES)) {
    for (const warning of ['secret', 'attention']) for (const [role, code] of Object.entries(roles)) if (role !== warning) for (const i of [0, 1]) assert.notEqual(num(code[i]), num(roles[warning][i]), `${name} ${role}`)
    for (const [n] of [pill, QUIET, ...Object.values(roles)]) assert.ok(!tools.includes(n), `${name} ${n}`)
    const used = colours(lines(createTheme({ name, icons: 'nerd' }), 1).map(p => p.s).join('')).front.map(Number); assert.ok(used.length && !used.some(n => tools.includes(n)), name)
  }
})

test('an icon comes with one blank in its own style, in a box of three cells', () => {
  for (const name of TEN) for (const [look, set] of [[{ icons: 'nerd' }, 0], [{}, 1], [{ utf8: false }, 2], [{ utf8: false, icons: 'nerd' }, 2]]) {
    const T = createTheme({ name, ...look })
    for (const [icon, own] of Object.entries(ICONS)) { const { t, s, ink } = T.icon(icon); assert.equal(t, own[set] && own[set] + ' '); assert.equal(s, ink + (set && own[4] ? BOLD : '')); assert.ok([...t].length < ICON) }
  }
  assert.deepEqual(Object.values(ICONS).map(([nerd]) => nerd.codePointAt(0).toString(16)), ['f00e2', 'f0e62', 'f062e', 'f062c', 'f06d0', 'f111', 'f10c', 'f084', 'f421', 'f0674'])
  for (const name of TEN) { const T = createTheme({ name, utf8: false }); assert.match([...lines(T, 1), ...filled(T)].map(p => p.t).join('') + MOODS.map(m => T.bean(0, 0, m, 1).pieces.map(p => p.t).join('')).join(''), /^[\x20-\x7e]+$/) }
})

test('icons only where the terminal brings them, or where somebody asks', () => {
  for (const env of [{ TERM_PROGRAM: 'ghostty' }, { TERM_PROGRAM: 'WezTerm' }, { TERM_PROGRAM: 'Orca' }, { TERM: 'xterm-kitty' }, { TERM: 'xterm-ghostty' }]) { assert.equal(iconSet(env), 'nerd'); for (const inside of ['TMUX', 'STY', 'ZELLIJ']) assert.equal(iconSet({ ...env, [inside]: 'x' }), 'plain') }
  for (const env of [{}, { TERM_PROGRAM: 'Apple_Terminal' }, { TERM_PROGRAM: 'iTerm.app' }, { TERM_PROGRAM: 'vscode' }, { TERM: 'xterm-256color' }]) { assert.equal(iconSet(env), 'plain'); assert.equal(iconSet({ ...env, MAMEMOP_ICONS: 'nerd' }), 'nerd'); assert.equal(iconSet({ ...env, MAMEMOP_ICONS: 'plain' }, 'nerd'), 'nerd'); assert.equal(iconSet({ ...env, MAMEMOP_ICONS: 'yes' }), 'plain') }
  assert.deepEqual([colorDepth({ TERM: 'xterm-ghostty' }, 4), colorDepth({ TERM: 'xterm-ghostty' }, 24), colorDepth({ TERM: 'xterm' }, 4)], [24, 24, 4])
  assert.deepEqual([{}, { LANG: 'en_US.UTF-8' }, { LANG: 'C.utf8' }, { LANG: 'C' }, { LANG: 'en_US.UTF-8', LC_ALL: 'POSIX' }].map(isUtf8), [true, true, true, false, false])
})

// ── The file with the name of the theme ──
function sandbox(use) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-theme-'))
  try { use(dir, path.join(dir, 'config/mamemop/theme')) } finally { fs.chmodSync(dir, 0o755); fs.rmSync(dir, { recursive: true, force: true }) }
}
const tree = dir => fs.readdirSync(dir, { recursive: true }).sort()

test('the theme file is under XDG_CONFIG_HOME only when that is absolute', () => {
  assert.equal(themeFile({ XDG_CONFIG_HOME: '/x/y' }), '/x/y/mamemop/theme')
  for (const env of [{}, { XDG_CONFIG_HOME: '' }, { XDG_CONFIG_HOME: 'x/y' }, { XDG_CONFIG_HOME: '~/.config' }]) assert.equal(themeFile(env), path.join(os.homedir(), '.config/mamemop/theme'))
})

test('--theme wins over MAMEMOP_THEME, that over the saved theme, that over bean, and nothing is written', () => sandbox((dir, file) => {
  const XDG_CONFIG_HOME = path.join(dir, 'config')
  assert.equal(startTheme(undefined, { XDG_CONFIG_HOME }), 'bean')
  assert.equal(startTheme('sand', { XDG_CONFIG_HOME, MAMEMOP_THEME: 'peach' }), 'sand')
  assert.deepEqual(tree(dir), [])
  assert.equal(saveTheme('berry', file), true)
  const all = tree(dir), { mtimeMs } = fs.statSync(file)
  assert.equal(startTheme(undefined, { XDG_CONFIG_HOME }), 'berry')
  assert.equal(startTheme(undefined, { XDG_CONFIG_HOME, MAMEMOP_THEME: '' }), 'berry')
  assert.equal(startTheme(undefined, { XDG_CONFIG_HOME, MAMEMOP_THEME: 'peach' }), 'peach')
  for (const old of ['retro', 'pastel', 'toy']) { assert.equal(startTheme(old, { XDG_CONFIG_HOME, MAMEMOP_THEME: 'peach' }), 'bean'); assert.equal(startTheme(undefined, { XDG_CONFIG_HOME, MAMEMOP_THEME: old }), 'bean') }
  for (const MAMEMOP_THEME of ['nope', 'constructor', 'toString']) assert.equal(startTheme(undefined, { XDG_CONFIG_HOME, MAMEMOP_THEME }), 'bean')
  assert.deepEqual([tree(dir), fs.statSync(file).mtimeMs, fs.readFileSync(file, 'utf8')], [all, mtimeMs, 'berry\n'])
}))

test('a saved theme of an earlier version starts bean, stays as it is, and the next t replaces it', () => sandbox((dir, file) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  for (const old of ['retro', 'pastel', 'toy']) {
    fs.writeFileSync(file, old + '\n')
    const name = startTheme(undefined, { XDG_CONFIG_HOME: path.join(dir, 'config') })
    assert.deepEqual([name, fs.readFileSync(file, 'utf8')], ['bean', old + '\n'])
    assert.equal(saveTheme(nextTheme(name), file), true); assert.equal(fs.readFileSync(file, 'utf8'), 'berry\n')
  }
}))

test('saving keeps one name and nothing else, and what cannot be read is no theme', () => sandbox((dir, file) => {
  assert.equal(readTheme(file), null)
  for (const name of [...TEN, 'sand']) { assert.equal(saveTheme(name, file), true); assert.equal(fs.readFileSync(file, 'utf8'), name + '\n'); assert.equal(readTheme(file), name) }
  assert.deepEqual(tree(dir), ['config', 'config/mamemop', 'config/mamemop/theme'])
  assert.deepEqual([fs.statSync(file).mode & 0o777, fs.statSync(path.dirname(file)).mode & 0o777], [0o600, 0o700])
  for (const name of ['nope', 'toString', 'retro', '', undefined]) assert.equal(saveTheme(name, file), false)
  assert.equal(readTheme(file), 'sand')
  for (const bad of ['', 'nope', 'constructor\n', 'bean\nberry\n', Buffer.from([0xff, 0, 0xfe]), 'x'.repeat(1e5)]) { fs.writeFileSync(file, bad); assert.equal(readTheme(file), null) }
  assert.ok(saveTheme('bean', file) && fs.readFileSync(file, 'utf8') === 'bean\n') // and the next t repairs it
}))

test('where nothing can be saved, saving fails without a word and touches nothing else', () => sandbox((dir, file) => {
  const folder = path.dirname(file), other = path.join(dir, 'other')
  fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(other, 'mine\n')
  const refused = () => { assert.equal(saveTheme('peach', file), false); assert.equal(fs.readFileSync(other, 'utf8'), 'mine\n') }
  fs.symlinkSync(other, file); refused(); assert.equal(readTheme(file), null); fs.unlinkSync(file) // a link to some other file
  fs.symlinkSync(path.join(dir, 'gone'), file); refused(); assert.equal(readTheme(file), null); assert.ok(!fs.existsSync(path.join(dir, 'gone'))); fs.unlinkSync(file)
  fs.mkdirSync(file); refused(); assert.equal(readTheme(file), null); fs.rmdirSync(file)
  assert.equal(spawnSync('/usr/bin/mkfifo', [file]).status, 0); refused(); assert.equal(readTheme(file), null); fs.unlinkSync(file) // and does not wait for the pipe
  fs.writeFileSync(file, 'berry\n', { mode: 0o000 }); refused(); assert.equal(readTheme(file), null); fs.unlinkSync(file)
  fs.chmodSync(folder, 0o555); refused(); fs.chmodSync(folder, 0o755)
  assert.equal(saveTheme('peach', path.join(other, 'mamemop/theme')), false) // a file where a folder should be
  fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'broken')); assert.equal(saveTheme('peach', path.join(dir, 'broken/mamemop/theme')), false)
}))

test('the bean has the pixels and the faces it always had', () => {
  const pixels = rows => rows.flatMap(row => { let ink = null, fill = null; const up = [], down = []
    for (const [, code, ch] of row.matchAll(/\x1b\[([\d;]*)m|([\s\S])/g)) if (code != null) for (const [c, n] of code.matchAll(/[34]8;5;(\d+)|39|49/g)) { if (c[0] === '3') ink = n ? +n : null; else fill = n ? +n : null } else { up.push({ '▀': ink, '█': ink }[ch] ?? fill); down.push({ '▄': ink, '█': ink }[ch] ?? fill) }
    assert.deepEqual([ink, fill], [null, null]); return [up, down] })
  const body = pixels(renderMascot('attention').rows), face = mood => pixels(renderMascot(mood).rows).flatMap((r, y) => r.flatMap((c, x) => c === 22 ? [[x, y]] : []))
  assert.deepEqual([body.length, ...new Set(body.map(r => r.length))], [16, 18])
  assert.deepEqual(new Set(body.flat()), new Set([null, 113, 193, 22, 217, 173, 215, 254, 251]))
  assert.deepEqual(PIXELS.M, [254, 97]) // the one colour that is not the one of assets/logo-dark.svg
  assert.deepEqual(body[8].map(c => c ?? 0), [...Array(5).fill(113), 22, 22, ...Array(7).fill(113), 0, 0, 0, 0])
  assert.deepEqual([face('secret'), face('attention'), face('tidy')], [[[3, 6], [7, 6], [3, 7], [7, 7], [5, 8]], [[4, 6], [7, 6], [5, 8], [6, 8]], [[3, 6], [4, 6], [6, 6], [7, 6], [5, 8]]])
})

// ── The surfaces of the three columns, typed in from the design ──
const MODES = ['dark', 'light'], hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16)), ratio = (a, b) => contrast(hex(a), hex(b))
const DESIGN = {
  green: { dark: '#121812 #1b261b #28392a #39513b', light: '#d3e4cc #dfecd9 #ebf4e7 #f8fcf6' },
  gray: { dark: '#151515 #202020 #303030 #454545', light: '#d9d9d9 #e4e4e4 #efefef #fafafa' },
}
const DESIGN_WORDS = { dark: '#ececec #c2c2c2 #ffa899 #f2cf5b #9ae072', light: '#1f2321 #50565a #a8211a #6f4e00 #2a621a' }
const DESIGN_ALL = { green: ['#87d75f', '#2f7d1e'], gray: ['#b1b1b1', '#383838'] }
const DESIGN_TOOLS = { // [mark on dark, mark on light, tab, its words]
  'claude-code': ['#f0883e', '#b84f00', '#d75f00', '#000000'], codex: ['#6db0ff', '#005fd7', '#005fd7', '#ffffff'], antigravity: ['#aaa6ff', '#5450c8', '#5f5fd7', '#ffffff'],
  pi: ['#c59bf3', '#704797', '#875faf', '#ffffff'], opencode: ['#00caca', '#007274', '#008787', '#ffffff'], cursor: ['#b1b1b1', '#5d5d5d', '#585858', '#ffffff'],
}
const everySurface = use => { for (const theme of ['green', 'gray']) for (const mode of MODES) for (const tab of ['all', ...Object.keys(DESIGN_TOOLS)]) use(surfaces(tab, theme, mode), theme, mode, tab) }

test('the surfaces, marks, tabs and words are those of the design', () => {
  assert.deepEqual(SURFACE_THEMES, ['green', 'gray'])
  assert.deepEqual(Object.keys(TOOL).sort(), Object.keys(DESIGN_TOOLS).sort())
  everySurface((s, theme, mode, tab) => {
    const i = MODES.indexOf(mode), tool = DESIGN_TOOLS[tab]
    assert.equal([s.bg, s.kinds, s.items, s.detail].join(' '), DESIGN[theme][mode])
    assert.equal([s.body, s.muted, s.exposed, s.check, s.good].join(' '), DESIGN_WORDS[mode])
    assert.equal(s.mark, tool ? tool[i] : DESIGN_ALL[theme][i])
    assert.deepEqual(s.tab, tool ? { bg: tool[2], fg: tool[3] } : { bg: DESIGN_ALL[theme][i], fg: ['#000000', '#ffffff'][i] })
  })
})

test('every word can be read on every surface, and every mark can be seen', () => {
  everySurface((s, theme, mode, tab) => {
    for (const on of ['bg', 'kinds', 'items', 'detail']) {
      for (const role of ['body', 'muted', 'exposed', 'check', 'good']) assert.ok(ratio(s[role], s[on]) >= 4.5, `${theme} ${mode} ${role} on ${on}: ${ratio(s[role], s[on])}`)
      assert.ok(ratio(s.mark, s[on]) >= 3, `${theme} ${mode} mark of ${tab} on ${on}: ${ratio(s.mark, s[on])}`)
    }
    assert.ok(ratio(s.tab.fg, s.tab.bg) >= (tab === 'opencode' ? 4.3 : 4.5), `${theme} ${mode} tab ${tab}: ${ratio(s.tab.fg, s.tab.bg)}`)
  })
})

test('every theme name of before is green now, and the ten themes of today stay', () => {
  for (const name of [...TEN, 'retro', 'pastel', 'toy', 'green', 'nope', 'constructor', '', null, undefined]) assert.equal(resolveSurfaceTheme(name), 'green')
  assert.equal(resolveSurfaceTheme('gray'), 'gray')
  assert.deepEqual(surfaces('all', 'berry', 'dark'), surfaces('all', 'green', 'dark'))
  assert.deepEqual(THEMES, TEN)
})

test('a background is light above a luminance of 0.18', () => {
  assert.deepEqual([luminance([0, 0, 0]), Math.round(luminance([255, 255, 255]) * 1e9) / 1e9], [0, 1])
  assert.deepEqual([[117, 117, 117], [118, 118, 118]].map(c => [luminance(c) > .18, modeOf(c)]), [[false, 'dark'], [true, 'light']])
  for (const theme of SURFACE_THEMES) for (const mode of MODES) for (const on of ['bg', 'kinds', 'items', 'detail']) assert.equal(modeOf(hex(surfaces('all', theme, mode)[on])), mode)
})

test('--background, then MAMEMOP_BACKGROUND, then auto', () => {
  assert.deepEqual(BACKGROUNDS, ['auto', 'dark', 'light'])
  for (const [flag, env, want] of [[undefined, undefined, 'auto'], [undefined, 'light', 'light'], ['dark', 'light', 'dark'], ['auto', 'light', 'auto'], [undefined, 'pink', 'auto'], [undefined, '', 'auto'], ['light', 'pink', 'light']]) assert.equal(startBackground(flag, env === undefined ? {} : { MAMEMOP_BACKGROUND: env }), want)
})
