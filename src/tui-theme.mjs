// How the TUI looks: three columns without a line between them, told apart by their background alone, in two themes. Symbols and the bean are the same in both.
// No terminal access: the only thing it touches is the file with the name of the picked theme.
//
// Everything is in 24-bit colour, and every cell of the screen gets its background from here, so nothing depends on the colours the terminal has. A colour never says something alone: there is always a sign or a word as well.
//
// Terminals disagree about how wide "●" or an icon is: one cell or two. So every symbol has a slot of 3 cells, and nothing else is ever put in there. No name moves whatever the font and the terminal make of it.
//   The first blank of the slot is printed together with the symbol: kitty and WezTerm draw an icon in its full size only in front of one, and squeeze it otherwise.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

// ── The surfaces of the three columns ── Two themes in 24-bit colour, each for a dark and for a light terminal.
// All of it is #rrggbb. Words are 4.5:1 or better on every surface, and mark is 3:1 or better. Only white on the badge of opencode is less, 4.36:1, as the owner chose.
const SURFACES = {
  green: { dark: { bg: '#121812', kinds: '#1b261b', items: '#28392a', detail: '#39513b' }, light: { bg: '#d3e4cc', kinds: '#dfecd9', items: '#ebf4e7', detail: '#f8fcf6' } },
  gray: { dark: { bg: '#151515', kinds: '#202020', items: '#303030', detail: '#454545' }, light: { bg: '#d9d9d9', kinds: '#e4e4e4', items: '#efefef', detail: '#fafafa' } },
}
const WORDS = {
  dark: { body: '#ececec', muted: '#c2c2c2', exposed: '#ffa899', check: '#f2cf5b', good: '#9ae072' },
  light: { body: '#1f2321', muted: '#50565a', exposed: '#a8211a', check: '#6f4e00', good: '#2a621a' },
}
const BLACK = '#000000', WHITE = '#ffffff'
const ALL_MARK = { green: { dark: '#87d75f', light: '#2f7d1e' }, gray: { dark: '#b1b1b1', light: '#383838' } } // the tab All has the colour of the theme
const TOOL_TABS = { // tab: the open tab, the band below it and the badges
  'claude-code': { dark: '#f0883e', light: '#b84f00', tab: { bg: '#d75f00', fg: BLACK } },
  codex: { dark: '#6db0ff', light: '#005fd7', tab: { bg: '#005fd7', fg: WHITE } },
  antigravity: { dark: '#aaa6ff', light: '#5450c8', tab: { bg: '#5f5fd7', fg: WHITE } },
  pi: { dark: '#c59bf3', light: '#704797', tab: { bg: '#875faf', fg: WHITE } },
  opencode: { dark: '#00caca', light: '#007274', tab: { bg: '#008787', fg: WHITE } },
  cursor: { dark: '#b1b1b1', light: '#5d5d5d', tab: { bg: '#585858', fg: WHITE } },
}

// ── The two themes ──
// Saved and passed around as gray and green, which every version understands. People read, and may type, stone and matcha.
const TITLES = { gray: 'stone', green: 'matcha' }
export const THEMES = Object.keys(TITLES), DEFAULT_THEME = 'gray'
export const isTheme = name => typeof name === 'string' && Object.hasOwn(SURFACES, name)
export const themeTitle = name => TITLES[name]
export const THEME_NAMES = THEMES.map(themeTitle)
const OLD_THEMES = ['bean', 'berry', 'citrus', 'peach', 'matcha', 'playdate', 'honey', 'strawberry', 'arcade', 'sand', 'retro', 'pastel', 'toy'] // of earlier versions: they may be saved, or in a script. All of them became green, whatever the default is
/** The theme somebody means by this name. null: nobody ever had such a theme. */
export const themeCalled = name => isTheme(name) ? name : name === TITLES.gray ? 'gray' : OLD_THEMES.includes(name) ? 'green' : null // matcha is one of the old names
export const nextTheme = name => THEMES[(THEMES.indexOf(name) + 1) % THEMES.length]
/** The colours of one tab. tab: 'all' or a tool. mode: 'dark' or 'light'. */
export function surfaces(tab, theme, mode) {
  const mark = (tab === 'all' ? ALL_MARK[theme] : TOOL_TABS[tab])[mode]
  return { ...SURFACES[theme][mode], ...WORDS[mode], mark, tab: tab === 'all' ? { bg: mark, fg: mode === 'dark' ? BLACK : WHITE } : { ...TOOL_TABS[tab].tab } }
}

// ── The theme picked with t, kept as one word in a file of its own. Nothing else about the TUI is ever saved. ──
export function themeFile(env = process.env) {
  const config = path.isAbsolute(env.XDG_CONFIG_HOME || '') ? env.XDG_CONFIG_HOME : path.join(os.homedir(), '.config')
  return path.join(config, 'mamemop', 'theme')
}
// O_NONBLOCK: a pipe in place of the file must not make the TUI wait.
function withFile(file, flags, use) {
  const fd = fs.openSync(file, flags | fs.constants.O_NONBLOCK, 0o600)
  try { return fs.fstatSync(fd).isFile() ? use(fd) : null } finally { fs.closeSync(fd) }
}
/** The saved theme, or null when there is none that can be used. Never writes. */
export function readTheme(file = themeFile()) {
  try { return themeCalled(withFile(file, fs.constants.O_RDONLY, fd => { const b = Buffer.alloc(64); return b.toString('utf8', 0, fs.readSync(fd, b, 0, b.length, 0)).trim() })) } catch { return null }
}
/** Saves the theme when that is possible, and says whether it was. Never through a link, which could lead to any other file. */
export function saveTheme(name, file = themeFile()) {
  if (!isTheme(name)) return false
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const { O_WRONLY, O_CREAT, O_NOFOLLOW } = fs.constants
    return withFile(file, O_WRONLY | O_CREAT | O_NOFOLLOW, fd => { fs.ftruncateSync(fd); fs.writeSync(fd, name + '\n'); return true }) === true
  } catch { return false }
}
/** --theme, then MAMEMOP_THEME, then the saved theme. A name in MAMEMOP_THEME that is no theme gives the default. */
export function startTheme(flag, env = process.env) {
  if (themeCalled(flag)) return themeCalled(flag)
  if (env.MAMEMOP_THEME) return themeCalled(env.MAMEMOP_THEME) ?? DEFAULT_THEME
  return readTheme(themeFile(env)) ?? DEFAULT_THEME
}
// ── Half rows ── A half block draws one half of a cell in its own colour, and the other half is the background.
/** Where half blocks go between x and x + w: [{ x, n }], each over one background, so that it can be printed at once. under: the backgrounds of the row. taken(x): whether there are words. */
export function halfRuns(under, x, w, taken = () => false) {
  const runs = []
  for (let c = x; c < x + w; c++) {
    if (taken(c)) continue
    const last = runs.at(-1)
    if (last && last.x + last.n === c && under[c] === under[last.x]) last.n++
    else runs.push({ x: c, n: 1 })
  }
  return runs
}

// ── The symbols ── [Nerd Font v3, any other font, ASCII, whose colour]. One is told from the next by its shape, not by its colour.
export const SYMBOLS = {
  brand: ['\u{f00e2}', '', '', 'good'], // md-broom. Only there to look nice, so it has no stand-in
  on: ['\u{f0e66}', '●', '*', 'good'], // md-sprout
  off: ['\u{f0e63}', '○', 'o', 'muted'], // md-seed_outline. Also the rest of a meter
  closed: ['▸', '▸', '+', 'muted'], open: ['▾', '▾', '-', 'muted'], // a group. Every font has these two, and they take one cell
  bean: ['\u{f0e62}', '●', '=', 'good'], // md-seed: a share of the biggest
  secret: ['\u{f0fc6}', '!', '!', 'exposed'], // md-lock_open_variant
  attention: ['\u{f0208}', '▲', '^', 'check'], // md-eye
  tidy: ['\u{f024a}', '✦', '*', 'good'], // md-flower
}
export const SLOT = 3 // cells for a symbol: 2 for itself and a blank
const SETS = ['nerd', 'plain', 'ascii']
/** { t, role }: a symbol of one set, '' when that has none, and the name of its colour in surfaces(). */
export const symbol = (name, set) => ({ t: SYMBOLS[name][SETS.indexOf(set)], role: SYMBOLS[name][3] })
/** A meter: n beans of `step` cells each. ambiguous: the cells the terminal gives to "●". */
export const meter = (set, ambiguous) => set === 'nerd' ? { n: 7, step: 2 } : set === 'plain' && ambiguous !== 1 ? { n: 5, step: 2 } : { n: 10, step: 1 }

// ── The bean ── 18 by 16 pixels, as in assets/logo-dark.svg. '.' is see-through. Shape and faces are the ones the app always had.
const SPRITE = `
...........W......
...........W......
...........W......
............W.....
...GGGGG....W.....
..GhGGGGG...W.....
.GhGGGGGGG...W....
.GPGGGGGPG...W....
GGGGGGGGGGGGGG....
GGGGGGGGGG..FFF...
GGGGGGGGGG.FFFFF..
GGGGGGGGGG.MAMAM..
GGGGGGGGGG.MAMAM..
.GGGGGGGG.MMMMMMM.
..GG..GG..MAMMMAM.
..................`.trim().split('\n')
const FACES = { // painted over it: [colour, x, y]
  secret: [['E', 3, 6], ['E', 3, 7], ['E', 7, 6], ['E', 7, 7], ['E', 5, 8], ['C', 1, 4], ['C', 1, 5]],
  attention: [['E', 4, 6], ['E', 7, 6], ['E', 5, 8], ['E', 6, 8]],
  tidy: [['E', 3, 6], ['E', 4, 6], ['E', 6, 6], ['E', 7, 6], ['E', 5, 8], ['h', 1, 2], ['h', 0, 3], ['h', 2, 3], ['h', 1, 4]],
}
export const PIXELS = { G: '#87d75f', h: '#d7ffaf', E: '#005f00', P: '#ffafaf', W: '#d7875f', F: '#ffaf5f', M: '#e4e4e4', A: '#c6c6c6', C: '#5fffff' }
const LIGHT_PIXELS = { M: '#cdcdcd', A: '#a6a6a6' } // the strands of the mop, which would be lost on a light background

export const BEAN_ROWS = 3 // how high the picture is
/** The bean and its mop as rows of '#rrggbb', or null where it is see-through. */
export function beanPixels(mood, mode) {
  const grid = SPRITE.map(r => [...r])
  for (const [c, x, y] of FACES[mood]) grid[y][x] = c
  return grid.map(r => r.map(c => c === '.' ? null : mode === 'light' && LIGHT_PIXELS[c] || PIXELS[c]))
}
/** The same as { width, height, data } in RGBA, every pixel `scale` wide and high. */
export function renderMascot(mood, { mode = 'dark', scale = 1 } = {}) {
  const pixels = beanPixels(mood, mode), width = pixels[0].length * scale, height = pixels.length * scale, data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const c = pixels[Math.floor(y / scale)][Math.floor(x / scale)]
    if (c) data.writeUInt32BE(parseInt(c.slice(1), 16) * 256 + 255, (y * width + x) * 4)
  }
  return { width, height, data }
}
// ── Images ── The kitty graphics protocol, which Ghostty, kitty and Orca speak.
export const DELETE_IMAGES = '\x1b_Ga=d,d=A\x1b\\'
/**
 * What shows the bean at the cursor. cell: { w, h }, the size of a cell in pixels. Then it is drawn 1:1, as large as fits by whole steps and in the middle of its rows, so nothing is blurred.
 * When that is not known the terminal gets the height in rows, and makes it fit.
 */
export function beanImage(mood, mode, cell) {
  const { width, height, data } = renderMascot(mood, { mode, scale: cell ? Math.max(1, Math.min(20, Math.floor(BEAN_ROWS * cell.h / SPRITE.length))) : 8 })
  const place = cell ? `Y=${Math.min(cell.h - 1, Math.max(0, Math.floor((BEAN_ROWS * cell.h - height) / 2)))}` : `r=${BEAN_ROWS}`
  return `\x1b_Ga=T,i=77,p=1,t=d,f=32,s=${width},v=${height},o=z,${place},C=1,q=1,m=0;${zlib.deflateSync(data, { level: 9 }).toString('base64')}\x1b\\` // q=1: only errors are answered. C=1: the cursor stays
}

/** Whether these environment variables ask for something other than UTF-8. Nothing set means UTF-8, as on every Mac. */
export function isUtf8(env) {
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || ''
  return !locale || /utf-?8/i.test(locale)
}

/**
 * Which icons to draw: 'nerd' or 'plain'. No terminal can be asked whether it has a character, and a Nerd Font that is installed is not always the one in use. So this goes by the name of the terminal:
 * these four bring the icons with them, whatever font is set. Everyone else gets plain ones until they ask. asked: what --icons says.
 */
export function iconSet(env, asked = env.MAMEMOP_ICONS) {
  if (asked === 'nerd' || asked === 'plain') return asked
  if (env.TMUX || env.STY || env.ZELLIJ) return 'plain' // the terminal around it can be another one tomorrow
  return /^(ghostty|wezterm|kitty|orca)$/i.test(env.TERM_PROGRAM || '') || /^xterm-(ghostty|kitty)$/.test(env.TERM || '') ? 'nerd' : 'plain'
}

/** Bits of colour. The screen needs 24 of them. Node.js takes xterm-ghostty for a terminal with 16 colours when COLORTERM is missing, as it is over ssh. It has them all. And in some terminals it goes by their name before it looks at COLORTERM, which is how a person can say so. */
export const colorDepth = (env, depth) => env.TERM === 'xterm-ghostty' || /^(truecolor|24bit)$/i.test(env.COLORTERM || '') ? 24 : depth

// ── Dark or light ──
export const BACKGROUNDS = ['auto', 'dark', 'light']
/** --background, then MAMEMOP_BACKGROUND, then auto. A word in MAMEMOP_BACKGROUND that is none of the three gives auto. */
export const startBackground = (flag, env = process.env) => [flag, env.MAMEMOP_BACKGROUND].find(b => BACKGROUNDS.includes(b)) ?? 'auto'
/** Relative luminance as WCAG 2 has it, 0 to 1, of [red, green, blue] from 0 to 255. */
export const luminance = rgb => rgb.map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0)
export const modeOf = rgb => luminance(rgb) > .18 ? 'light' : 'dark'
