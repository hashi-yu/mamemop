import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { THEMES, THEME_NAMES, DEFAULT_THEME, PIXELS, SYMBOLS, SLOT, BEAN_ROWS, DELETE_IMAGES, isTheme, themeTitle, themeCalled, nextTheme, themeFile, readTheme, saveTheme, startTheme, surfaces, halfRuns, symbol, meter, beanPixels, renderMascot, beanImage, isUtf8, iconSet, colorDepth, BACKGROUNDS, startBackground, luminance, modeOf } from '../src/tui-theme.mjs'

const OLD = ['bean', 'berry', 'citrus', 'peach', 'matcha', 'playdate', 'honey', 'strawberry', 'arcade', 'sand', 'retro', 'pastel', 'toy'], MOODS = ['secret', 'attention', 'tidy']

test('two names, and t goes from one to the other', () => {
  assert.deepEqual([THEMES, DEFAULT_THEME], [['gray', 'green'], 'gray'])
  assert.deepEqual(THEMES.map(nextTheme), ['green', 'gray'])
  assert.deepEqual([THEMES.map(themeTitle), THEME_NAMES], [['stone', 'matcha'], ['stone', 'matcha']])
  for (const name of [...Object.getOwnPropertyNames(Object.prototype), ...OLD, 'stone', '', 'Green', 'green ', null, undefined, true, ['green'], {}]) assert.equal(isTheme(name), false, String(name))
})

test('stone is gray, matcha and every theme of an earlier version are green, any other name is no theme', () => {
  assert.deepEqual(['stone', 'gray', 'matcha', 'green'].map(themeCalled), ['gray', 'gray', 'green', 'green'])
  for (const name of THEMES) assert.equal(themeCalled(name), name)
  for (const name of OLD) assert.equal(themeCalled(name), 'green')
  for (const name of [...Object.getOwnPropertyNames(Object.prototype), '', 'Stone', 'stone bean', 'Retro', 'nope', null, undefined, true, ['bean']]) assert.equal(themeCalled(name), null, String(name))
})

test('the symbols are those of the design, one cell or none in every set', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(SYMBOLS).map(([name, [nerd, plain, ascii, role]]) => [name, [nerd.codePointAt(0).toString(16), plain, ascii, role]])), {
    brand: ['f00e2', '', '', 'good'], on: ['f0e66', '●', '*', 'good'], off: ['f0e63', '○', 'o', 'muted'], bean: ['f0e62', '●', '=', 'good'],
    secret: ['f0fc6', '!', '!', 'exposed'], attention: ['f0208', '▲', '^', 'check'], tidy: ['f024a', '✦', '*', 'good'],
    closed: ['25b8', '▸', '+', 'muted'], open: ['25be', '▾', '-', 'muted'],
  })
  for (const set of ['nerd', 'plain', 'ascii']) for (const name of Object.keys(SYMBOLS)) { const { t, role } = symbol(name, set); assert.ok([...t].length < SLOT - 1); assert.ok(role in surfaces('all', 'green', 'dark')); if (set === 'ascii') assert.match(t, /^[\x21-\x7e]?$/) }
})

test('a meter never needs more cells than its column has', () => {
  assert.deepEqual([meter('nerd', 1), meter('nerd', 2), meter('nerd', null)], Array(3).fill({ n: 7, step: 2 }))
  assert.deepEqual([meter('plain', 1), meter('plain', 2), meter('plain', null), meter('ascii', 2)], [{ n: 10, step: 1 }, { n: 5, step: 2 }, { n: 5, step: 2 }, { n: 10, step: 1 }])
})

test('icons only where the terminal brings them, or where somebody asks', () => {
  for (const env of [{ TERM_PROGRAM: 'ghostty' }, { TERM_PROGRAM: 'WezTerm' }, { TERM_PROGRAM: 'Orca' }, { TERM: 'xterm-kitty' }, { TERM: 'xterm-ghostty' }]) { assert.equal(iconSet(env), 'nerd'); for (const inside of ['TMUX', 'STY', 'ZELLIJ']) assert.equal(iconSet({ ...env, [inside]: 'x' }), 'plain') }
  for (const env of [{}, { TERM_PROGRAM: 'Apple_Terminal' }, { TERM_PROGRAM: 'iTerm.app' }, { TERM_PROGRAM: 'vscode' }, { TERM: 'xterm-256color' }]) { assert.equal(iconSet(env), 'plain'); assert.equal(iconSet({ ...env, MAMEMOP_ICONS: 'nerd' }), 'nerd'); assert.equal(iconSet({ ...env, MAMEMOP_ICONS: 'plain' }, 'nerd'), 'nerd'); assert.equal(iconSet({ ...env, MAMEMOP_ICONS: 'yes' }), 'plain') }
  assert.deepEqual([colorDepth({ TERM: 'xterm-ghostty' }, 4), colorDepth({ TERM: 'xterm-ghostty' }, 24), colorDepth({ TERM: 'xterm' }, 4), colorDepth({ TERM_PROGRAM: 'Apple_Terminal', COLORTERM: 'truecolor' }, 8), colorDepth({ COLORTERM: '24bit' }, 8), colorDepth({ COLORTERM: 'yes' }, 8)], [24, 24, 4, 24, 24, 8])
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

test('--theme wins over MAMEMOP_THEME, that over the saved theme, that over stone, and nothing is written', () => sandbox((dir, file) => {
  const XDG_CONFIG_HOME = path.join(dir, 'config')
  assert.equal(startTheme(undefined, { XDG_CONFIG_HOME }), 'gray')
  for (const [name, id] of [['stone', 'gray'], ['matcha', 'green']]) { assert.equal(startTheme(name, { XDG_CONFIG_HOME }), id); assert.equal(startTheme(undefined, { XDG_CONFIG_HOME, MAMEMOP_THEME: name }), id) }
  assert.equal(startTheme('gray', { XDG_CONFIG_HOME, MAMEMOP_THEME: 'green' }), 'gray')
  assert.deepEqual(tree(dir), [])
  assert.equal(saveTheme('green', file), true) // not the default, so that the two are told apart
  const all = tree(dir), { mtimeMs } = fs.statSync(file)
  assert.equal(startTheme(undefined, { XDG_CONFIG_HOME }), 'green')
  assert.equal(startTheme(undefined, { XDG_CONFIG_HOME, MAMEMOP_THEME: '' }), 'green')
  assert.equal(startTheme(undefined, { XDG_CONFIG_HOME, MAMEMOP_THEME: 'gray' }), 'gray')
  for (const old of OLD) { assert.equal(startTheme(old, { XDG_CONFIG_HOME, MAMEMOP_THEME: 'gray' }), 'green'); assert.equal(startTheme(undefined, { XDG_CONFIG_HOME, MAMEMOP_THEME: old }), 'green') }
  for (const MAMEMOP_THEME of ['nope', 'constructor', 'toString']) assert.equal(startTheme(undefined, { XDG_CONFIG_HOME, MAMEMOP_THEME }), 'gray')
  assert.deepEqual([tree(dir), fs.statSync(file).mtimeMs, fs.readFileSync(file, 'utf8')], [all, mtimeMs, 'green\n'])
}))

test('a saved theme of an earlier version starts green, stays as it is, and the next t replaces it', () => sandbox((dir, file) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  for (const old of OLD) {
    fs.writeFileSync(file, old + '\n')
    const name = startTheme(undefined, { XDG_CONFIG_HOME: path.join(dir, 'config') })
    assert.deepEqual([name, fs.readFileSync(file, 'utf8')], ['green', old + '\n'])
    assert.equal(saveTheme(nextTheme(name), file), true); assert.equal(fs.readFileSync(file, 'utf8'), 'gray\n')
  }
}))

test('saving keeps one name and nothing else, and what cannot be read is no theme', () => sandbox((dir, file) => {
  assert.equal(readTheme(file), null)
  for (const name of [...THEMES, 'gray']) { assert.equal(saveTheme(name, file), true); assert.equal(fs.readFileSync(file, 'utf8'), name + '\n'); assert.equal(readTheme(file), name) }
  assert.deepEqual(tree(dir), ['config', 'config/mamemop', 'config/mamemop/theme'])
  assert.deepEqual([fs.statSync(file).mode & 0o777, fs.statSync(path.dirname(file)).mode & 0o777], [0o600, 0o700])
  for (const name of ['nope', 'toString', 'retro', 'bean', 'stone', 'matcha', '', undefined]) assert.equal(saveTheme(name, file), false)
  assert.equal(readTheme(file), 'gray')
  for (const bad of ['', 'nope', 'constructor\n', 'green\ngray\n', Buffer.from([0xff, 0, 0xfe]), 'x'.repeat(1e5)]) { fs.writeFileSync(file, bad); assert.equal(readTheme(file), null) }
  assert.ok(saveTheme('green', file) && fs.readFileSync(file, 'utf8') === 'green\n') // and the next t repairs it
}))

test('where nothing can be saved, saving fails without a word and touches nothing else', () => sandbox((dir, file) => {
  const folder = path.dirname(file), other = path.join(dir, 'other')
  fs.mkdirSync(folder, { recursive: true }); fs.writeFileSync(other, 'mine\n')
  const refused = () => { assert.equal(saveTheme('gray', file), false); assert.equal(fs.readFileSync(other, 'utf8'), 'mine\n') }
  fs.symlinkSync(other, file); refused(); assert.equal(readTheme(file), null); fs.unlinkSync(file) // a link to some other file
  fs.symlinkSync(path.join(dir, 'gone'), file); refused(); assert.equal(readTheme(file), null); assert.ok(!fs.existsSync(path.join(dir, 'gone'))); fs.unlinkSync(file)
  fs.mkdirSync(file); refused(); assert.equal(readTheme(file), null); fs.rmdirSync(file)
  assert.equal(spawnSync('/usr/bin/mkfifo', [file]).status, 0); refused(); assert.equal(readTheme(file), null); fs.unlinkSync(file) // and does not wait for the pipe
  fs.writeFileSync(file, 'gray\n', { mode: 0o000 }); refused(); assert.equal(readTheme(file), null); fs.unlinkSync(file)
  fs.chmodSync(folder, 0o555); refused(); fs.chmodSync(folder, 0o755)
  assert.equal(saveTheme('gray', path.join(other, 'mamemop/theme')), false) // a file where a folder should be
  fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'broken')); assert.equal(saveTheme('gray', path.join(dir, 'broken/mamemop/theme')), false)
}))

// ── The bean ──
test('the bean has the pixels and the faces it always had', () => {
  const body = beanPixels('attention', 'dark'), face = mood => beanPixels(mood, 'dark').flatMap((r, y) => r.flatMap((c, x) => c === '#005f00' ? [[x, y]] : [])), G = '#87d75f', E = '#005f00'
  assert.deepEqual([body.length, ...new Set(body.map(r => r.length))], [16, 18])
  assert.deepEqual(new Set(body.flat()), new Set([null, G, '#d7ffaf', E, '#ffafaf', '#d7875f', '#ffaf5f', '#e4e4e4', '#c6c6c6']))
  assert.deepEqual(body[8], [...Array(5).fill(G), E, E, ...Array(7).fill(G), null, null, null, null])
  assert.deepEqual([face('secret'), face('attention'), face('tidy')], [[[3, 6], [7, 6], [3, 7], [7, 7], [5, 8]], [[4, 6], [7, 6], [5, 8], [6, 8]], [[3, 6], [4, 6], [6, 6], [7, 6], [5, 8]]])
})

test('on a light background only the strands of the mop are darker', () => {
  for (const mood of MOODS) {
    const dark = beanPixels(mood, 'dark').flat(), changed = beanPixels(mood, 'light').flat().map((c, i) => c === dark[i] ? null : `${dark[i]} ${c}`).filter(Boolean)
    assert.deepEqual(new Set(changed), new Set([`${PIXELS.M} #cdcdcd`, `${PIXELS.A} #a6a6a6`]))
  }
})

test('a picture is whole pixels, see-through where there is no bean, and fits its three rows', () => {
  for (const mood of MOODS) for (const mode of ['dark', 'light']) for (const cell of [{ w: 8, h: 17 }, { w: 17, h: 34 }, { w: 9, h: 18 }, { w: 3, h: 5 }, { w: 60, h: 130 }, null]) {
    const [, head, data] = beanImage(mood, mode, cell).match(/^\x1b_G([^;]*);([A-Za-z0-9+/=]*)\x1b\\$/), keys = Object.fromEntries(head.split(',').map(p => p.split('='))), rgba = zlib.inflateSync(Buffer.from(data, 'base64'))
    const width = +keys.s, height = +keys.v, scale = width / 18, pixels = beanPixels(mood, mode)
    assert.ok(Number.isInteger(scale) && scale >= 1 && height === 16 * scale && rgba.length === width * height * 4)
    assert.deepEqual([keys.a, keys.o, keys.f, keys.C, keys.q, keys.m, keys.c], ['T', 'z', '32', '1', '1', '0', undefined])
    assert.deepEqual([keys.r, 'Y' in keys], cell ? [undefined, true] : [String(BEAN_ROWS), false])
    if (cell && cell.h >= 6) assert.ok(+keys.Y + height <= BEAN_ROWS * cell.h && +keys.Y < cell.h)
    assert.ok(data.length <= 4096, `${data.length} in one piece`)
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4, want = pixels[Math.floor(y / scale)][Math.floor(x / scale)]
      if (rgba[at + 3] !== (want ? 255 : 0) || want && '#' + rgba.toString('hex', at, at + 3) !== want) assert.fail(`${mood} ${mode} ${x},${y}`)
    }
  }
  assert.deepEqual([renderMascot('tidy').width, renderMascot('tidy').height], [18, 16])
  assert.equal(DELETE_IMAGES, '\x1b_Ga=d,d=A\x1b\\')
})

// ── The surfaces of the three columns, typed in from the design ──
// WCAG 2: contrast of two colours
const light = c => c.map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((n, v, i) => n + v * [.2126, .7152, .0722][i], 0)
const contrast = (a, b) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + .05) / (y + .05) }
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

test('half blocks go over one background at a time, and never where words are', () => {
  const row = [...'aaabbbcc']
  assert.deepEqual(halfRuns(row, 0, 8), [{ x: 0, n: 3 }, { x: 3, n: 3 }, { x: 6, n: 2 }])
  assert.deepEqual(halfRuns(row, 1, 4), [{ x: 1, n: 2 }, { x: 3, n: 2 }])
  assert.deepEqual(halfRuns(row, 0, 8, c => c === 1 || c === 6), [{ x: 0, n: 1 }, { x: 2, n: 1 }, { x: 3, n: 3 }, { x: 7, n: 1 }])
  assert.deepEqual(halfRuns(row, 0, 8, () => true), [])
})

test('a background is light above a luminance of 0.18', () => {
  assert.deepEqual([luminance([0, 0, 0]), Math.round(luminance([255, 255, 255]) * 1e9) / 1e9], [0, 1])
  assert.deepEqual([[117, 117, 117], [118, 118, 118]].map(c => [luminance(c) > .18, modeOf(c)]), [[false, 'dark'], [true, 'light']])
  for (const theme of THEMES) for (const mode of MODES) for (const on of ['bg', 'kinds', 'items', 'detail']) assert.equal(modeOf(hex(surfaces('all', theme, mode)[on])), mode)
})

test('--background, then MAMEMOP_BACKGROUND, then auto', () => {
  assert.deepEqual(BACKGROUNDS, ['auto', 'dark', 'light'])
  for (const [flag, env, want] of [[undefined, undefined, 'auto'], [undefined, 'light', 'light'], ['dark', 'light', 'dark'], ['auto', 'light', 'auto'], [undefined, 'pink', 'auto'], [undefined, '', 'auto'], ['light', 'pink', 'light']]) assert.equal(startBackground(flag, env === undefined ? {} : { MAMEMOP_BACKGROUND: env }), want)
})
