// How the TUI looks: one design, Candy Bean, in ten colour themes. Round frames, square pills, ten icons and the bean are the same in all of them. No terminal access: the only thing it touches is the file with the name of the picked theme.
//
// Three rules keep it readable on a dark and on a light terminal, which is never asked for its colours:
//   1. Words are in the terminal's own text colour. A colour only marks things, and never alone: there is always a sign or a word as well.
//   2. A colour you have to read is a middle tone: 3:1 or better on white, on cream and on near black. (No fixed colour can do more than 4.03:1 on all of them.)
//   3. The background is filled in 3 places only: the bean, the open tab and tool badges, and the selected row. There both colours are ours.
//
// Terminals disagree about how wide "─", "●" or an icon is: one cell or two. `ambiguous` says which, when the terminal has told. Until then it is 2.
//   Icons: every icon has a box of 3 cells, and nothing else is ever put in there. So there is room between it and the words whatever the font and the terminal make of it, and no list moves when the answer comes.
//     The first blank is printed together with the icon, in the same style: kitty and WezTerm draw an icon in its full size only in front of one, and squeeze it otherwise.
//   Lines: long lines are "╌" until the answer is 1, because "╌" is one cell everywhere. Corners and walls get 2 cells of room.
//   The bean: half blocks when the answer is 1, blanks in one colour until then, as before.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const REV = '\x1b[7m', BOLD = '\x1b[1m', DIM = '\x1b[2m', RESET = '\x1b[0m'

// ── The themes ── They differ in these colours and in nothing else: frames, icons, the bean and the badges of the tools are the same in all of them.
//   pill: the selected row and the tab All, [behind, name, facts]     here: the frame you move in     line: the other frame and the rules, always DIM: only that is equally faint on dark and on light
//   brand: the broom     app: "mame"     cursor     mark: icons of headings     head: words of headings     bubble     keys: what you can press, and the first words of the bean
//   good: what is on or tidy     secret: a key in plain text     attention: worth a look. Nothing else in a theme has the colour of these two, and no theme has a colour of a tool.
// Each is [256 colours, 16 colours]; 0 is the text colour of the terminal. keys, head, good and the two warnings are words: 3:1 or better on dark and on light. The others are lines and shapes: 1.9:1 or better.
const GREEN = [113, 16, 22] // the green of the bean
export const PALETTES = {
  bean: { pill: GREEN, here: [70, 32], line: [137, 0], brand: [137, 32], app: [70, 32], cursor: [178, 32], mark: [137, 0], head: [137, 0], bubble: [137, 0], keys: [137, 32], good: [64, 32], secret: [197, 31], attention: [136, 33] },
  berry: { pill: GREEN, here: [70, 32], line: [244, 0], brand: [70, 32], app: [70, 32], cursor: [205, 35], mark: [205, 35], head: [0, 0], bubble: [205, 35], keys: [199, 35], good: [64, 32], secret: [197, 31], attention: [136, 33] },
  citrus: { pill: GREEN, here: [106, 32], line: [101, 0], brand: [142, 32], app: [70, 32], cursor: [142, 32], mark: [106, 32], head: [0, 0], bubble: [142, 32], keys: [64, 32], good: [64, 32], secret: [197, 31], attention: [136, 33] },
  peach: { pill: GREEN, here: [107, 32], line: [138, 0], brand: [210, 35], app: [70, 32], cursor: [210, 35], mark: [210, 35], head: [0, 0], bubble: [180, 0], keys: [138, 0], good: [65, 32], secret: [197, 31], attention: [136, 33] },
  matcha: { pill: [114, 16, 22], here: [108, 32], line: [101, 0], brand: [108, 32], app: [71, 32], cursor: [137, 32], mark: [108, 2], head: [137, 0], bubble: [108, 2], keys: [137, 32], good: [65, 32], secret: [197, 31], attention: [136, 33] },
  playdate: { pill: GREEN, here: [0, 0], line: [244, 0], brand: [70, 32], app: [70, 32], cursor: [70, 32], mark: [244, 2], head: [0, 0], bubble: [244, 2], keys: [0, 0], good: [64, 32], secret: [197, 31], attention: [136, 33] },
  honey: { pill: GREEN, here: [178, 33], line: [136, 0], brand: [178, 33], app: [70, 32], cursor: [178, 33], mark: [178, 33], head: [136, 33], bubble: [178, 33], keys: [64, 32], good: [64, 32], secret: [196, 31], attention: [169, 35] },
  strawberry: { pill: [218, 16, 89], here: [211, 35], line: [139, 0], brand: [211, 35], app: [71, 32], cursor: [71, 32], mark: [71, 32], head: [169, 35], bubble: [71, 32], keys: [169, 35], good: [65, 32], secret: [197, 31], attention: [136, 33] },
  arcade: { pill: [119, 16, 22], here: [34, 32], line: [244, 0], brand: [200, 35], app: [34, 32], cursor: [200, 35], mark: [34, 32], head: [0, 0], bubble: [34, 32], keys: [200, 35], good: [64, 32], secret: [197, 31], attention: [136, 33] },
  sand: { pill: GREEN, here: [144, 32], line: [101, 0], brand: [70, 32], app: [70, 32], cursor: [70, 32], mark: [144, 2], head: [101, 0], bubble: [144, 2], keys: [101, 0], good: [64, 32], secret: [197, 31], attention: [136, 33] },
}
export const QUIET = [244, 2] // words of second rank, in every theme. Not DIM: that is unreadable on half of the light terminals
// The colours of the tools, for the open tab and the badges: [behind, text]. The same in every theme, and none of them is used for anything else.
export const TOOL = { 'claude-code': [166, 16], codex: [26, 231], pi: [97, 231], opencode: [30, 231], antigravity: [62, 231], cursor: [240, 231] }

export const THEMES = Object.keys(PALETTES), DEFAULT_THEME = 'bean'
export const isTheme = name => typeof name === 'string' && Object.hasOwn(PALETTES, name)
const OLD_THEMES = ['retro', 'pastel', 'toy'] // of earlier versions, which had other frames and signs too
/** The theme somebody means by this name: it may be saved, or in a script, since before there were ten. null: nobody ever had such a theme. */
export const themeCalled = name => isTheme(name) ? name : OLD_THEMES.includes(name) ? DEFAULT_THEME : null
export const nextTheme = name => THEMES[(THEMES.indexOf(name) + 1) % THEMES.length]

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
/** --theme, then MAMEMOP_THEME, then the saved theme. A name in MAMEMOP_THEME that is no theme gives the default one. */
export function startTheme(flag, env = process.env) {
  if (themeCalled(flag)) return themeCalled(flag)
  if (env.MAMEMOP_THEME) return themeCalled(env.MAMEMOP_THEME) ?? DEFAULT_THEME
  return readTheme(themeFile(env)) ?? DEFAULT_THEME
}
// ── The icons ── [Nerd Font v3, any other font, ASCII, whose colour, bold where it is a character of the font]. One is told from the next by its shape, not by its colour.
// The broom and the icons of headings are only there to look nice, and have no stand-in: without a Nerd Font the words do.
export const ICONS = {
  brand: ['\u{f00e2}', '', '', 'brand'], // md-broom
  cursor: ['\u{f0e62}', '▸', '>', 'cursor', true], // md-seed
  settings: ['\u{f062e}', '', '', 'mark'], // md-tune
  projects: ['\u{f062c}', '', '', 'mark'], // md-source_branch
  look: ['\u{f06d0}', '', '', 'mark'], // md-eye_outline
  on: ['\u{f111}', '●', '*', 'good'], // fa-circle
  off: ['\u{f10c}', '○', 'o', 'quiet'], // fa-circle_o
  secret: ['\u{f084}', '!', '!', 'secret', true], // fa-key
  attention: ['\u{f421}', '▲', '^', 'attention', true], // oct-alert
  tidy: ['\u{f0674}', '✦', '*', 'good'], // md-creation
}
export const ICON = 3 // cells for an icon: itself and 2 blanks
export const SIGNS = { step: ['›', '>'], dot: ['·', '|'], tail: ['◂', '<'] } // [character, ASCII]
export const LINES = { corners: '╭╮╰╯', wall: '│', solid: '─', safe: '╌' }
const ASCII_LINES = { corners: '++++', wall: '|', solid: '-', safe: '-' }

/** name: one of THEMES. color: false gives no colour codes at all. depth: bits of colour the terminal has. utf8: false draws with ASCII. icons: 'nerd' or 'plain', see iconSet(). */
export function createTheme({ name = DEFAULT_THEME, color = true, depth = 8, utf8 = true, icons = 'plain' } = {}) {
  if (!isTheme(name)) name = DEFAULT_THEME
  const { pill: [fill, front, second], line, ...roles } = PALETTES[name]
  const rich = depth >= 8, fills = color && rich // nobody knows what the 16 colours look like, so text is never put on them
  const set = !utf8 ? 2 : icons === 'nerd' ? 0 : 1, L = utf8 ? LINES : ASCII_LINES
  const code = ([c256, c16]) => !color ? 0 : rich ? c256 && `38;5;${c256}` : c16, sgr = c => c ? `\x1b[${c}m` : ''
  const ink = { ...Object.fromEntries(Object.entries(roles).map(([role, c]) => [role, sgr(code(c))])), line: DIM + sgr(code(line)), quiet: sgr(code(QUIET)) || DIM }
  const pair = (front, back) => `\x1b[38;5;${front};48;5;${back}m`
  const sign = name => SIGNS[name][utf8 ? 0 : 1]
  const corner = ambiguous => utf8 ? ambiguous : 1
  const run = (w, ambiguous) => (ambiguous === 1 ? L.solid : L.safe).repeat(Math.max(0, w))

  function edge(row, x, w, [left, right], s, ambiguous) { // the line first: a wide corner then takes the cell after it as well
    const end = x + w - corner(ambiguous)
    return [{ row, x, t: run(end - x, ambiguous), s }, { row, x, t: left, s }, { row, x: end, t: right, s }]
  }
  function box({ x, y, w, h }, s, ambiguous, tail = null) {
    const out = [...edge(y, x, w, L.corners.slice(0, 2), s, ambiguous), ...edge(y + h - 1, x, w, L.corners.slice(2), s, ambiguous)]
    for (let row = y + 1; row < y + h - 1; row++) {
      out.push(row === tail ? { row, x, t: sign('tail'), s: s + BOLD } : { row, x, t: L.wall, s })
      out.push({ row, x: x + w - corner(ambiguous), t: L.wall, s })
    }
    return out
  }
  return {
    name, color, ink, sign, fills,
    /** How many cells n signs side by side take, the blank after them included. One sign always has 2. */
    room: (n, ambiguous) => utf8 && ambiguous === 2 ? 2 * n : n + 1,
    key: k => utf8 ? k : ({ '↑↓': 'Up/Down', '←': 'Left', '→': 'Right' })[k] || k,
    rule: (row, x, w, ambiguous) => ({ row, x, t: run(w, ambiguous), s: ink.line }),
    /** A box of w by h cells, its lines included. here: the list you move in. The other one is only looked at. title and count must fit in w - 10 cells. */
    frame({ here = false, title = '', count = '', countCells = count.length, ambiguous = 2, ...area }) {
      const { x, y, w, h } = area, out = box(area, here ? ink.here : ink.line, ambiguous)
      if (title) out.push({ row: y, x: x + (here ? 5 : 3) - 1, t: ` ${title} `, s: BOLD })
      if (count) out.push({ row: y + h - 1, x: x + w - 5 - countCells, t: ` ${count} `, s: ink.quiet })
      return out
    },
    /** What the bean says, in a box of its own with a tail towards the bean on row `tail`. */
    bubble: ({ tail, ambiguous = 2, ...area }) => box(area, ink.bubble, ambiguous, tail),
    /** An icon has a box of 3 cells: { t, s, ink }. t is the icon and a blank, or '' when this set has none for it: then its words start where it would be. */
    icon(name) { const own = ICONS[name], tint = ink[own[3]]; return { t: own[set] && own[set] + ' ', s: tint + (set && own[4] ? BOLD : ''), ink: tint } },
    /** The selected row. Without fills it is in reverse video, which every terminal can show. */
    row: fills ? { bar: `\x1b[48;5;${fill}m`, name: pair(front, fill) + BOLD, facts: pair(second, fill) } : { bar: REV, name: REV + BOLD, facts: REV },
    /** The open tab, or the badge of a tool. of: a tool, or 'all'. It takes 2 cells more than its text. */
    pill: (text, of_) => fills ? { t: ` ${text} `, s: pair(...(of_ === 'all' ? [front, fill] : [TOOL[of_][1], TOOL[of_][0]])) + BOLD } : { t: `[${text}]`, s: BOLD },
    offTag: text => ({ t: `[${text}]`, s: ink.quiet }),
    brand: [{ t: 'mame', s: ink.app + BOLD }, { t: 'mop', s: BOLD }],
    /** share (0 to 1) as beans in at most `room` cells. Never empty, so a small share is still seen. row: it is on the selected row. */
    bar(share, room, { row = false } = {}) {
      const [on, off] = utf8 ? ['●', '○'] : ['=', '-'], n = Math.floor(room / (utf8 ? 2 : 1)), full = Math.min(n, Math.max(1, Math.round(share * n)))
      return { n, on: { t: on.repeat(full), s: row ? this.row.facts : ink.good }, off: { t: off.repeat(n - full), s: row ? this.row.facts : ink.quiet }, full }
    },
    /** The bean and its mop, as in the logo. w: cells to keep for it. filled: whether it colours the background, one pixel at a time. */
    bean(row, x, mood, ambiguous) {
      const { rows, width } = renderMascot(mood, { color, ascii: !utf8, depth, ambiguous })
      return { w: width, h: rows.length, filled: color && utf8, pieces: rows.map((t, i) => ({ row: row + i, x, t, s: '' })) }
    },
  }
}

// ── The bean ── 18 by 16 pixels, as in assets/logo-dark.svg. '.' is see-through: there the terminal's own background shows. Shape and faces are the ones the app always had.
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
// M, the strands of the mop, is 254 and not 255: as far from white as in assets/logo-light.svg (1.28:1 there, 1.27:1 here), so the mop can be seen on a white terminal.
export const PIXELS = { G: [113, 32], h: [193, 92], E: [22, 30], P: [217, 95], W: [173, 33], F: [215, 93], M: [254, 97], A: [251, 37], C: [87, 96] } // [256 colours, 16 colours]
const ASCII_FACES = { secret: ['O  O', ' oo '], attention: [' o o', '  ~ '], tidy: ['^  ^', ' \\/ '] } // [eyes, mouth]

/**
 * The bean and its mop: { rows, width }. rows are ready to print.
 * The background is coloured one pixel at a time: a half block shows two pixels, the upper one as text and the lower one behind it.
 * Where half blocks take two cells (ambiguous: 2, also when that is not known yet), a cell is a blank in one colour instead, as wide as that is in every terminal.
 */
export function renderMascot(mood, { color = true, ascii = false, depth = 8, ambiguous = 1 } = {}) {
  if (ascii || !color) { const [eyes, mouth] = ASCII_FACES[mood]; return { width: 15, rows: [' .------.  \\', `(  ${eyes}  )  \\`, ` '-${mouth}-'  /|\\`] } }
  const grid = SPRITE.map(r => [...r]), of = depth >= 8 ? 0 : 1
  for (const [c, x, y] of FACES[mood]) grid[y][x] = c
  const ink = c => c === '.' ? '39' : of ? `${PIXELS[c][1]}` : `38;5;${PIXELS[c][0]}`, fill = c => c === '.' ? '49' : of ? `${PIXELS[c][1] + 10}` : `48;5;${PIXELS[c][0]}`
  const strongest = (a, b) => [...'EPCh'].find(c => a === c || b === c) ?? (b === '.' ? a : b) // a face must not vanish when 2 pixels share a colour
  const cell = (a, b) => {
    if (ambiguous !== 1) return [`\x1b[${fill(strongest(a, b))}m`, ' ']
    if (a === '.' && b !== '.') return [`\x1b[${ink(b)};49m`, '▄']
    return [`\x1b[${ink(a)};${fill(a === b ? '.' : b)}m`, a === '.' ? ' ' : a === b ? '█' : '▀']
  }
  const rows = []
  for (let y = 0; y < grid.length; y += 2) {
    let out = '', last = ''
    for (let x = 0; x < grid[y].length; x++) { const [style, t] = cell(grid[y][x], grid[y + 1][x]); out += (style === last ? '' : style) + t; last = style }
    rows.push(`${out}\x1b[39;49m`)
  }
  return { width: SPRITE[0].length, rows }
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

/** Bits of colour. Node.js takes xterm-ghostty for a terminal with 16 colours when COLORTERM is missing, as it is over ssh. It has them all. */
export const colorDepth = (env, depth) => env.TERM === 'xterm-ghostty' ? 24 : depth

// ── The surfaces of the three columns ── Two themes in 24-bit colour, each for a dark and for a light terminal. No screen is drawn with them yet.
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
export const SURFACE_THEMES = Object.keys(SURFACES)
/** The theme of the three columns somebody means by this name. Every name that is not one of the two gives green, also the ten names of before. */
export const resolveSurfaceTheme = name => SURFACE_THEMES.includes(name) ? name : 'green'
/** The colours of one tab. tab: 'all' or a tool. mode: 'dark' or 'light'. */
export function surfaces(tab, theme, mode) {
  theme = resolveSurfaceTheme(theme)
  const mark = (tab === 'all' ? ALL_MARK[theme] : TOOL_TABS[tab])[mode]
  return { ...SURFACES[theme][mode], ...WORDS[mode], mark, tab: tab === 'all' ? { bg: mark, fg: mode === 'dark' ? BLACK : WHITE } : { ...TOOL_TABS[tab].tab } }
}

// ── Dark or light ──
export const BACKGROUNDS = ['auto', 'dark', 'light']
/** --background, then MAMEMOP_BACKGROUND, then auto. A word in MAMEMOP_BACKGROUND that is none of the three gives auto. */
export const startBackground = (flag, env = process.env) => [flag, env.MAMEMOP_BACKGROUND].find(b => BACKGROUNDS.includes(b)) ?? 'auto'
/** Relative luminance as WCAG 2 has it, 0 to 1, of [red, green, blue] from 0 to 255. */
export const luminance = rgb => rgb.map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0)
export const modeOf = rgb => luminance(rgb) > .18 ? 'light' : 'dark'
