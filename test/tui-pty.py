#!/usr/bin/env python3
"""Drives `node mamemop.mjs tui`, and `node mamemop.mjs` on its own, in real pseudo-terminals. Run: python3 -B test/tui-pty.py   (exit 0 = all passed, macOS)

Two kinds of session, never mixed:
- this Mac's own HOME, read under sandbox-exec with every write to HOME denied to the app and its children
- a throwaway HOME full of made-up secrets, where every reachable screen is opened and no 6 characters of any
  secret may appear anywhere in the terminal's byte stream
A fake `codex` that logs its calls, and lists the skills it finds, is first on PATH in every session, and every session has a private TMPDIR,
so the real Codex never starts and the real cache is never touched. Nothing is written next to this file.
"""
import sys; sys.dont_write_bytecode = True
import argparse, atexit, codecs, datetime, fcntl, functools, glob, hashlib, json, os, pty, random, re, select, shutil, signal, statistics, string, struct, subprocess, tempfile, termios, time, unicodedata

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CLI = os.path.join(REPO, 'mamemop.mjs')
HOME = os.path.expanduser('~')
SIZES = [(110, 30), (160, 45)]
MIN_SIZE = (110, 24)  # below this there is only a notice that asks for more room
UP, DOWN, RIGHT, LEFT, ENTER, ESC, SPACE, BKSP, TAB, BACKTAB, PGUP, PGDN = b'\x1b[A', b'\x1b[B', b'\x1b[C', b'\x1b[D', b'\r', b'\x1b', b' ', b'\x7f', b'\t', b'\x1b[Z', b'\x1b[5~', b'\x1b[6~'
ASK_CELL, ASK_BACKGROUND, ASK_IMAGES = b'\x1b[16t', b'\x1b]11;?\x1b\\', b'\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\'
DARK_REPLY, LIGHT_REPLY = b'\x1b]11;rgb:1212/1818/1212\x1b\\', b'\x1b]11;rgb:fafa/fafa/fafa\x1b\\'
IMAGES_REPLY, NO_IMAGES_REPLY, CURSOR_REPLY, CELL_REPLY = b'\x1b_Gi=31;OK\x1b\\', b'\x1b_Gi=31;ENOTSUP:query for quiet jars\x1b\\', b'\x1b[1;2R', b'\x1b[6;34;17t'
JP = re.compile(r'[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]')
JP_RUN = re.compile(JP.pattern + '+')
BANNED = [re.compile(p, re.I) for p in [r'\bleak', r'orphan', r'prunable', r'\bdirty\b', r'user-only', r'visibility source', r'mode: user', r'mode: auto', r'\bd[0-9]\b',
          r'adaptive:', r'Enter/l', r'Esc/h', r'1/2/3', r'items:', r'links \(', r'-> ', r'\[(bad|warn|info)\]', r'PgUp|PgDn', r'drawer|inline', r'symlink', r'\boverrides?\b', r'no backup']]

TMP = os.path.realpath(tempfile.mkdtemp(prefix='mamemop-pty-'))
OWNER = os.getpid()
atexit.register(lambda: os.getpid() == OWNER and shutil.rmtree(TMP, ignore_errors=True))
SHIM, CODEX_LOG, GREP_LOG, LIST_LOG = os.path.join(TMP, 'bin'), os.path.join(TMP, 'codex-calls.log'), os.path.join(TMP, 'grep-calls.log'), os.path.join(TMP, 'codex-lists.log')
# CI, TF_BUILD and TEAMCITY_VERSION: with these Node takes every terminal for one with many colours, also TERM=xterm
CLEAN_ENV = {k: v for k, v in os.environ.items() if k not in ('NO_COLOR', 'FORCE_COLOR', 'COLORTERM', 'CI', 'TF_BUILD', 'TEAMCITY_VERSION', 'TERM_PROGRAM', 'TMUX', 'STY', 'ZELLIJ', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_PERMISSION') and not k.startswith(('MAMEMOP_', 'GIT_'))}
COUNTERS = ('f', 'taken', 'settled')  # what the app tells only the tests: how many frames it drew, how many keys and answers it handled, and whether o works again after a change. Two states can be the same without them
DARWIN = sys.platform == 'darwin'
REAL_HOME_BEFORE = None
EXPECTED_CODEX_CALLS = 0


def write(path, text, mode=0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(text)
    os.chmod(path, mode)
    return path


def read(path):
    try:
        with open(path, encoding='utf-8', errors='replace') as f:
            return f.read()
    except OSError:
        return ''


def codex_calls():
    """How often Codex ran on its own folder (`codex debug prompt-input`), which only r may do."""
    return len(read(CODEX_LOG).splitlines())


def codex_lists():
    """The CODEX_HOME of every `codex app-server`, which mamemop asks once in the background which skills are on."""
    return read(LIST_LOG).splitlines()


# Answers skills/list and skills/config/write the way Codex does: every skill it finds, by its real path, off when a rule in config.toml says so.
FAKE_LIST = r'''
const fs = require('fs'), path = require('path'), H = process.env.HOME, X = process.env.CODEX_HOME
let config = ''
try { config = fs.readFileSync(X + '/config.toml', 'utf8') } catch {}
const real = p => { try { return fs.realpathSync(p) } catch { return p } }
const rules = () => config.split('[[skills.config]]').slice(1).map(t => ({ name: /^name = "(.*)"$/m.exec(t)?.[1], path: real(/^path = "(.*)"$/m.exec(t)?.[1]), on: !/^enabled = false$/m.test(t) }))
const list = (dir, scope) => { let names = []; try { names = fs.readdirSync(dir) } catch {} return names.flatMap(n => {
  const file = path.join(dir, n, 'SKILL.md')
  if (!fs.existsSync(file)) return []
  const at = real(file), name = /^name: (.*)$/m.exec(fs.readFileSync(at, 'utf8'))?.[1] || n
  return [{ name, path: at, scope, enabled: rules().findLast(r => r.name ? r.name === name : r.path === at)?.on ?? true }]
}) }
require('readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line), say = result => console.log(JSON.stringify({ id: m.id, result }))
  if (m.method === 'initialize') say({})
  if (m.method === 'skills/config/write') { // a rule for one path goes away, with the comments above it, and comes back at the end
    const { path: p, enabled } = m.params, kept = config.replace(/(?:^#.*\n)*^\[\[skills\.config\]\]\npath = (".*")\nenabled = \w+\n/gm, (rule, at) => real(JSON.parse(at)) === p ? '' : rule)
    config = kept + (enabled ? '' : `\n[[skills.config]]\npath = ${JSON.stringify(p)}\nenabled = false\n`); fs.writeFileSync(X + '/config.toml', config); say({})
  }
  if (m.method === 'skills/list') { const [cwd] = m.params.cwds; say({ data: [{ cwd, errors: [], skills: [...list(H + '/.agents/skills', 'user'), ...list(X + '/skills', 'user'), ...list(cwd + '/.agents/skills', 'repo'), ...list(cwd + '/.codex/skills', 'repo')] }] }) }
})
'''


def fake_codex(debug, listing=None):
    """debug: what `codex debug prompt-input` does. listing: what `codex app-server` does, or the answer above."""
    listing = listing or f'exec node "{write(os.path.join(TMP, "fake-list.cjs"), FAKE_LIST)}"'
    write(os.path.join(SHIM, 'codex'), f'#!/bin/sh\nif [ "$1" = app-server ]; then echo "$CODEX_HOME" >> "{LIST_LOG}"; {listing}; fi\necho "$@" >> "{CODEX_LOG}"\n{debug}\n', 0o755)


CODEX_LOADS = "echo '- manual-0: x (file: r0/a) '\necho '- manual-1: x (file: r0/b) '"


def alive(pid):
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


# ───────────────────────── terminal simulator (its width rules come from unicodedata, not from the app) ─────────────────────────
PROFILES = {'modern-amb1': (1, True), 'modern-amb2': (2, True), 'legacy-amb1': (1, False)}  # (ambiguous width, joins emoji sequences)


@functools.lru_cache(maxsize=None)
def cp_width(ch, amb):
    o = ord(ch)
    if o < 32 or 0x7f <= o < 0xa0 or 0x1160 <= o <= 0x11ff:
        return 0
    if o == 0xad:
        return 1
    if unicodedata.category(ch) in ('Mn', 'Me', 'Cf'):
        return 0
    return {'W': 2, 'F': 2, 'A': amb}.get(unicodedata.east_asian_width(ch), 1)


HALVES = ('▀', '▄')  # the upper and the lower half of a cell in one colour, and its background in the other. They are part of the background, so they are no words


class Screen:
    """Cell-accurate VT100 subset: CUP, EL, ED, SGR, DEC private modes. A cell is [text, width 2|1|0, frame, background, foreground, bold, dim, reversed]. A colour is '#rrggbb', or 'other' when it is not 24-bit.
    picture: the kitty image on the screen as {row, col, frame, keys}, or None."""

    def __init__(self, rows, cols, amb, modern):
        self.amb, self.modern = amb, modern
        self.overflow = self.split = self.frames = self.fid = self.st = 0
        self.par, self.zwj, self.pen = '', False, [None, None, False, False, False]
        self.picture, self.sent, self.deleted = None, 0, 0
        self.resize(rows, cols)

    def resize(self, rows, cols):
        self.rows, self.cols, self.r, self.c, self.last = rows, cols, 0, 0, None
        self.clear()

    def clear(self):
        self.g = [[None] * self.cols for _ in range(self.rows)]

    def _kill(self, r, c, lo, hi):
        cell = self.g[r][c]
        if cell is None:
            return
        other = c + 1 if cell[1] == 2 and hi <= c + 1 < self.cols else c - 1 if cell[1] == 0 and 0 <= c - 1 < lo else None
        if other is not None and self.g[r][other] is not None:
            self.split += cell[2] == self.fid  # a wide character drawn in this very frame got cut in half
            self.g[r][other] = None
        self.g[r][c] = None

    def erase(self, r, lo, hi):
        row = self.g[r]
        for c in range(lo, hi):
            cell = row[c]
            if cell is None or cell[1] == 1:  # nothing beside it to cut in half
                row[c] = None
            else:
                self._kill(r, c, lo, hi)

    def _widen(self, r, c):
        if self.c != c + 1:
            return
        if c + 2 > self.cols:
            self.overflow += 1
            return
        self._kill(r, c + 1, c + 1, c + 2)
        self.g[r][c][1] = 2
        self.g[r][c + 1] = ['', 0, self.fid, *self.pen]
        self.c += 1

    def put(self, ch):
        o, w = ord(ch), cp_width(ch, self.amb)
        cell = self.g[self.last[0]][self.last[1]] if self.last else None
        if self.modern and cell is not None:
            joins = self.zwj and w == 2 and cell[1] == 2
            flag = 0x1f1e6 <= o <= 0x1f1ff and len(cell[0]) == 1 and 0x1f1e6 <= ord(cell[0]) <= 0x1f1ff
            if joins or flag or (0x1f3fb <= o <= 0x1f3ff and cell[1] == 2):
                cell[0] += ch
                self.zwj = False
                if flag and cell[1] == 1:
                    self._widen(*self.last)
                return
        if w == 0:
            if cell is not None:
                cell[0] += ch
                if o == 0x200d:
                    self.zwj = self.modern
                if o == 0xfe0f and self.modern and cell[1] == 1:
                    self._widen(*self.last)
            return
        self.zwj = False
        if self.c + w > self.cols:
            self.overflow += 1  # autowrap is off, so the character would be clipped
            return
        self.erase(self.r, self.c, self.c + w)
        self.g[self.r][self.c] = [ch, w, self.fid, *self.pen]
        if w == 2:
            self.g[self.r][self.c + 1] = ['', 0, self.fid, *self.pen]
        self.last = (self.r, self.c)
        self.c += w

    def csi(self, par, fin):
        if par.startswith('?'):
            if fin in 'hl' and par == '?1049':
                self.clear()
            elif par == '?2026':
                self.fid += fin == 'h'
                self.frames += fin == 'l'
            return
        ps = [int(x) if x.isdigit() else 0 for x in par.split(';')] if par else [0]
        if fin == 'm':
            if ps == [0]:
                self.pen = [None, None, False, False, False]
                return
            while ps:
                p = ps.pop(0)
                if p in (38, 48):
                    n = ps[:4 if ps[:1] == [2] else 2]; del ps[:len(n)]
                    self.pen[p == 38] = '#%02x%02x%02x' % tuple(n[1:]) if len(n) == 4 else 'other'
                elif 30 <= p <= 37 or 90 <= p <= 97 or 40 <= p <= 47 or 100 <= p <= 107:
                    self.pen[p % 100 < 40 or 90 <= p <= 97] = 'other'
                elif p in (39, 49):
                    self.pen[p == 39] = None
                elif p in (1, 2, 7):
                    self.pen[{1: 2, 2: 3, 7: 4}[p]] = True
                elif p == 0:
                    self.pen = [None, None, False, False, False]
            return
        if fin == 'H':
            self.r, self.c = min(max(ps[0], 1), self.rows) - 1, min(max(ps[1] if len(ps) > 1 else 1, 1), self.cols) - 1
            self.last, self.zwj = None, False
        elif fin == 'K':
            self.erase(self.r, self.c if ps[0] == 0 else 0, self.cols if ps[0] != 1 else self.c + 1)
        elif fin == 'J' and ps[0] == 2:
            self.clear()

    apc = ''

    def kitty(self, text):
        keys = dict(k.partition('=')[::2] for k in text[1:].split(';')[0].split(','))
        if keys.get('a') == 'T':
            self.picture = {'row': self.r, 'col': self.c, 'frame': self.fid, 'keys': keys}; self.sent += 1
        elif keys.get('a') == 'd':
            self.picture = None; self.deleted += 1

    def feed(self, text):
        for ch in text:
            if self.st == 0:
                if ch == '\x1b':
                    self.st = 1
                elif ch == '\r':
                    self.c, self.last = 0, None
                elif ch == '\n':
                    self.r, self.last = min(self.r + 1, self.rows - 1), None
                elif ch >= ' ':
                    self.put(ch)
            elif self.st == 1:
                if ch == '\\' and self.apc.startswith('G'):
                    self.kitty(self.apc)
                self.st, self.par, self.apc = {'[': 2, ']': 3, '_': 3}.get(ch, 0), '', ''
            elif self.st == 3:  # a question to the terminal: nothing of it is drawn, up to BEL or ESC and a backslash
                self.st = 0 if ch == '\x07' else 1 if ch == '\x1b' else 3
                self.apc += ch if ch >= ' ' and len(self.apc) < 200 else ''
            elif '@' <= ch <= '~':
                self.st = 0
                self.csi(self.par, ch)
            else:
                self.par += ch

    def row_text(self, r):
        return ''.join(' ' if c is None or c[0] in HALVES else c[0] for c in self.g[r]).rstrip()

    def text(self):
        return '\n'.join(self.row_text(r) for r in range(self.rows))


# ───────────────────────── how every screen looks: three columns told apart by their background. All typed in from the design, not read from the app ─────────────────────────
SURFACES = {
    ('green', 'dark'): '#121812 #1b261b #28392a #39513b #87d75f', ('green', 'light'): '#d3e4cc #dfecd9 #ebf4e7 #f8fcf6 #2f7d1e',
    ('gray', 'dark'): '#151515 #202020 #303030 #454545 #b1b1b1', ('gray', 'light'): '#d9d9d9 #e4e4e4 #efefef #fafafa #383838'}      # bg, kinds, items, detail, and the mark of the tab All
WORDS = {'dark': dict(body='#ececec', muted='#c2c2c2', secret='#ffa899', attention='#f2cf5b', good='#9ae072'), 'light': dict(body='#1f2321', muted='#50565a', secret='#a8211a', attention='#6f4e00', good='#2a621a')}
AGENTS = {                                                                 # mark in a dark terminal, mark in a light one, the tab, the band and the badge, and the words on them
    'claude-code': ('#f0883e', '#b84f00', '#d75f00', '#000000'), 'codex': ('#6db0ff', '#005fd7', '#005fd7', '#ffffff'), 'antigravity': ('#aaa6ff', '#5450c8', '#5f5fd7', '#ffffff'),
    'pi': ('#c59bf3', '#704797', '#875faf', '#ffffff'), 'opencode': ('#00caca', '#007274', '#008787', '#ffffff'), 'cursor': ('#b1b1b1', '#5d5d5d', '#585858', '#ffffff')}
SYMBOLS = {                                                                # Nerd Font v3, any other font, ASCII, and whose colour
    'brand': ('\U000f00e2', '', '', 'good'), 'on': ('\U000f0e66', '●', '*', 'good'), 'off': ('\U000f0e63', '○', 'o', 'muted'), 'closed': ('▸', '▸', '+', 'muted'), 'open': ('▾', '▾', '-', 'muted'), 'bean': ('\U000f0e62', '●', '=', 'good'),
    'secret': ('\U000f0fc6', '!', '!', 'secret'), 'attention': ('\U000f0208', '▲', '^', 'attention'), 'tidy': ('\U000f024a', '✦', '*', 'good')}
SHOWN_THEMES = {'gray': 'stone', 'green': 'matcha'}                       # what is saved, and what people read
OLD_THEMES = 'bean berry citrus peach matcha playdate honey strawberry arcade sand retro pastel toy'.split()
STATEFUL = ('skills', 'mcp', 'hooks', 'plugins')                           # the kinds of things that are on or off
SPOKEN = {                                                                 # what the bean says about an item that needs a look, and about one that is off
    'secret': ('Oops!', 'This key is sitting out in the open.'), 'attention': ('Psst!', 'This one is worth a quick look.')}
private = lambda t: any(0xe000 <= ord(c) <= 0xf8ff or ord(c) >= 0xf0000 for c in t)
GONE = set('♥✿♪│─╭╮╰╯╌█') | {chr(c) for c in range(0xe0a0, 0xe0d8)}      # never drawn: lines, whole blocks, hearts, flowers, notes and every Powerline shape


@functools.lru_cache(maxsize=None)
def contrast(a, b):
    """WCAG 2."""
    def light(h):
        return sum(k * (v / 12.92 if v <= .04045 else ((v + .055) / 1.055) ** 2.4) for k, v in zip((.2126, .7152, .0722), (int(h[i:i + 2], 16) / 255 for i in (1, 3, 5))))
    x, y = sorted((light(a), light(b)), reverse=True)
    return (x + .05) / (y + .05)


def check_columns(st, sc, flag):
    """The look, on one screen: flag(rule, detail) for everything that is wrong. st: what the app says about the frame. sc: the terminal that drew it."""
    cols, rows, mode = st['cols'], st['rows'], st['mode']
    at = lambda r, c: sc.g[r][c]
    ch = lambda r, c: ' ' if not 0 <= c < cols or sc.g[r][c] is None or sc.g[r][c][0] in HALVES else sc.g[r][c][0]
    blank = lambda r, c: not ch(r, c).strip()
    said = lambda r, c, end: ''.join(ch(r, k) for k in range(c, end)).rstrip()
    BG, KINDS, ITEMS, DETAIL, ALL = SURFACES[st['theme'], st['background']].split()
    words, dark = WORDS[st['background']], st['background'] == 'dark'
    agent = lambda id_: (ALL, ALL, '#000000' if dark else '#ffffff') if id_ == 'all' else (AGENTS[id_][not dark], *AGENTS[id_][2:])
    MARK, TAB, TAB_WORDS = agent(st['tab'])
    if sc.overflow or sc.split:
        flag('every row fits', f'{sc.overflow} past the edge, {sc.split} cut in half')

    # 1 and 13. Where the columns are depends on the size of the window alone. The bean is at the bottom left: below the kinds, where its picture gives way when they need the room, or over the whole width
    a = max(25, min(28, cols * 18 // 100)); b = max(35, min(52, cols * 32 // 100))
    stacked = mode == 'columns'; whole = 7 if rows >= 30 else 6             # below the kinds: 3 rows of words, 3 for the picture, and a blank one when there is room
    pictured = not stacked or st['kindRows'] <= rows - 5 - whole
    high = (whole if pictured else 3) if stacked else 5 if rows >= 30 else 3
    area = dict(x=0, y=rows - 2 - high, w=a if stacked else cols, h=high)
    if st['widths'] != dict(kinds=a, items=b, detail=cols - a - b) or mode != 'notice' and st['area'] != area:
        flag('columns never move', (st['widths'], st['area'], st.get('kindRows')))
    room = rows - 5 - high                                                 # what is left for the kinds, which scroll only when they do not fit
    if stacked and (any(l['row'] >= area['y'] for l in [*st['kinds'], *(h for h in st['heads'] if h['x'] < a)]) or bool(st.get('kindPosition')) != (st['kindRows'] > room) or st['detail']['h'] != rows - 4):
        flag('columns never move', ('the kinds above the bean', st['kindRows'], room, st.get('kindPosition'), st['detail']))

    # 2 and 3. Every cell of the screen has the background that belongs there
    want = [[BG] * cols for _ in range(rows)]
    def fill(x, y, w, h, c):
        for r in range(y, y + h):
            want[r][x:x + w] = [c] * w
    halves, half = st['ambiguous'] == 1 and not st['ascii'], {}             # half: {cell: (which half, its colour)}. The other half is its background. Where such a character takes two cells there is none
    on = next((l for l in st['list'] if l['on']), None)
    if mode == 'notice':
        fill(0, 0, cols, rows, DETAIL)
    else:
        for t in st['tabs']:
            fill(t['x'], 0, t['w'], 1, TAB if t['id'] == st['tab'] else KINDS)
        fill(0, 2, cols, rows - 4, DETAIL)
        if mode == 'columns':
            fill(0, 2, a, rows - 4, KINDS)
            if st['split']:
                fill(a, 2, b, rows - 4, ITEMS)
            for l in st['kinds']:
                if l['on']:
                    fill(0, l['row'], a, 1, ITEMS if st['split'] else DETAIL)
            if on:
                fill(a, on['row'], b, on['h'], DETAIL)
            # 4. One mark, in the column you move in
            searching = st['filter'] is not None
            here = dict(x=a, y=on['row'], h=on['h']) if on and (st['focus'] or searching) else dict(x=0, y=next(l['row'] for l in st['kinds'] if l['on']), h=1) if not st['focus'] and not searching else None
            if st.get('cursor') != here:
                flag('one mark, where you move', (st.get('cursor'), here))
            if here:
                fill(here['x'], here['y'], 1, here['h'], MARK)
            # Half a row more above and below the selected item, where the items have 3 rows each. Its mark is as long
            if halves and on and st['density'] == 3:
                for r, glyph in ((on['row'] - 1, '▄'), (on['row'] + 2, '▀')):
                    for c in range(a, a + b):
                        if c == a or not any(not blank(r, k) for k in range(max(a, c - 2), min(a + b, c + 3))):
                            half[r, c] = (glyph, MARK if c == a and here and here['x'] == a else DETAIL)
                        elif at(r, c) and at(r, c)[0] == glyph:            # as near to words as this it may be, but not under them
                            half[r, c] = (glyph, DETAIL)
            for g in st.get('badges') or []:
                fill(g['x'], g['y'], g['w'], 1, AGENTS[g['tool']][2])
        fill(area['x'], area['y'], area['w'], area['h'], KINDS if stacked else DETAIL)
        # The band below the tabs: its upper half in the colour of the open one, its lower half as the column below it
        want[1] = [*want[2]] if halves else [TAB] * cols
        if halves:
            half.update({(1, c): ('▀', TAB) for c in range(cols)})
    for r in range(rows):
        got = [x and x[3] for x in sc.g[r][:cols]]
        if got != want[r]:
            c = next(c for c in range(cols) if got[c] != want[r][c]); flag('every cell has its background', (r, c, got[c], want[r][c], sc.row_text(r)))

    drawn = {(r, c): (x[0], x[4]) for r, cells in enumerate(sc.g) for c, x in enumerate(cells) if x and x[0] in HALVES}
    if drawn != half:
        flag('half rows', sorted(drawn.items() ^ half.items())[:4])
    if mode == 'columns':                                                   # 4 again, on the screen itself: one piece of the mark, counted in half rows
        spots = sorted((c, 2 * r + k) for r in range(2, rows - 2) for c in (0, a) for k in (0, 1) if at(r, c) and (at(r, c)[4] if at(r, c)[0] == HALVES[k] else at(r, c)[3]) == MARK)
        padded = halves and here and here['x'] == a and st['density'] == 3
        if spots != [(here['x'], y) for y in range(2 * here['y'] - bool(padded), 2 * (here['y'] + here['h']) + bool(padded))] if here else spots:
            flag('one mark, where you move', ('in half rows', spots, here))

    # 6. Every word can be read, in the colours of the design. The one exception is white on the colour of opencode
    declared = {}
    for i in st['icons']:
        for k in range(i['n'] if i['name'] == 'meter' else 1):
            declared[i['row'], i['x'] + k * i.get('step', 1)] = i
    pairs, warm = {}, {}
    for r, cells in enumerate(sc.g):
        for c, x in enumerate(cells):
            if x is None or x[0] in (' ', '', *HALVES):
                continue
            pairs.setdefault((x[4], x[3]), (r, c))
            if x[7] or x[6]:
                flag('no other colour', ('faint or reversed', r, c))
            if x[4] in (words['secret'], words['attention']):
                warm.setdefault((r, x[4]), c)
            if not x[0].isascii() and (not GONE.isdisjoint(x[0]) or (private(x[0]) or x[0] in '●○▲✦▸▾') and (r, c) not in declared) and st['mode'] != 'reader':
                flag('only the known symbols', (r, c, x))
    fills = {TAB: TAB_WORDS, **{v[2]: v[3] for v in AGENTS.values()}}
    for (ink, under), where in pairs.items():
        if not (ink in words.values() if under in (BG, KINDS, ITEMS, DETAIL) else ink == fills.get(under)):
            flag('no other colour', (ink, under, where))
        elif contrast(ink, under) < (4.3 if under == AGENTS['opencode'][2] else 4.5):
            flag('every word can be read', (ink, under, where))
    # 5. The colour of a warning never comes without its sign
    for (r, ink), c in warm.items():
        name = 'secret' if ink == words['secret'] else 'attention'
        if not any(i['row'] == r and i['name'] == name for i in st['icons']):
            flag('warnings never by colour alone', (name, sc.row_text(r)))
    # 11. A symbol has 3 cells to itself, whatever the font and the terminal make of it
    n = ('nerd', 'plain', 'ascii').index(st['set'])
    for i in st['icons']:
        r, c, name = i['row'], i['x'], i['name']
        if name == 'meter':
            size, step = i['n'], i['step']
            if (size, step) != ((7, 2) if n == 0 else (5, 2) if n == 1 and st['ambiguous'] != 1 else (10, 1)) or [ch(r, c + k * step) for k in range(size)] != [SYMBOLS['bean'][n]] * i['full'] + [SYMBOLS['off'][n] if n < 2 else '-'] * (size - i['full']):
                flag('meters', (i, sc.row_text(r)))
            end = c + size * step + 8                                      # 7 cells for the size, which ends in the same place on every row
            if blank(r, end - 1) or not blank(r, end) or not blank(r, c + size * step):
                flag('meters', ('the size', i, sc.row_text(r)))
            continue
        ink = i.get('plain') and TAB_WORDS or words[SYMBOLS[name][3]]
        if SYMBOLS[name][n] and (ch(r, c) != SYMBOLS[name][n] or at(r, c)[4] != ink) or not SYMBOLS[name][n] and not blank(r, c):
            flag('only the known symbols', (i, ch(r, c), at(r, c)))
        if any(not blank(r, k) for k in range(c + 1, c + 3)) or not blank(r, c - 1):
            flag('symbols have room', (i, sc.row_text(r)))
        if SYMBOLS[name][n] and at(r, c + at(r, c)[1])[2:] != at(r, c)[2:]:  # kitty and WezTerm draw a symbol in full size only in front of a blank printed in the same style
            flag('symbols have room', ('no blank printed with it', i))
    if mode == 'notice':
        return
    # 12. The same things stand in the same cells
    icons = {(i['row'], i['x']): i['name'] for i in st['icons']}
    def row(l, x0, end, right):
        """One row of a list: the symbol, the name and what is at the right end."""
        got, name = said(l['row'], x0 + 5, end), re.sub(r'\s+', ' ', l['name'])
        if l.get('into'):                                                  # what is in a group: two blanks more, in the same column
            if l['into'] != 2 or got[:2] != '  ' or got[2:3] in ('', ' '):
                flag('names in one column', ('in a group', l, got))
            got = got[2:]
        elif got[:1] == ' ':
            flag('names in one column', ('further in than the others', l, got))
        shown = got[:len(got) - len(right)].rstrip() if right else got
        if l['nameX'] != x0 + 5 or not (shown == name or shown.endswith('…') and name.startswith(shown[:-1].rstrip())) or right and not got.endswith(right):
            flag('names in one column', (l, got))
        sign = l['mark'] or l.get('state')
        if icons.get((l['row'], x0 + 2)) != sign or not sign and any(not blank(l['row'], c) for c in range(x0 + 1, x0 + 5)) or not blank(l['row'], x0):
            flag('names in one column', ('its symbol', l, sc.row_text(l['row'])))
        first = next(c for c in range(x0 + 5, end) if not blank(l['row'], c)) if got else x0 + 5
        if bool(at(l['row'], first)[5]) != l['on']:
            flag('the selected row is bold', (l, sc.row_text(l['row'])))
        if right and (blank(l['row'], end - 1) and st['ambiguous'] == sc.amb or not blank(l['row'], end)):
            flag('names in one column', ('right end', l, sc.row_text(l['row'])))
    if mode == 'columns':
        for l in st['kinds']:
            row(l, 0, a - 2, l['count'] or '')
        for l in st['list']:
            row(l, a, a + b - 2, l['right'] or '')
        for h in st['heads']:
            x0 = 0 if h['x'] < a else a
            if h['x'] != x0 + 2 or not said(h['row'], x0 + 2, (a if x0 == 0 else a + b) - 2).startswith(h['text'][:20]):
                flag('names in one column', ('heading', h, sc.row_text(h['row'])))
        close = [h for h in st['heads'] if h['x'] > a and h['row'] > 3 and any(not blank(h['row'] - 1, c) for c in range(a + 1, a + b))]
        last = max((r for r in range(3, rows - 2) if any(not blank(r, c) for c in range(a, a + b))), default=0) if st['split'] else 0
        if close and not st['position'] and last + len(close) < rows - 2:  # a blank line before each of them, as soon as there is room for all
            flag('headings have room', (close, last))
        text = st['detail']['x'] + 3
        for r in range(3, rows - 2):                                       # the badges say who uses it, and Enter shows what is in a file
            if re.match(r'Used by\b|In \S+\.\w+$', said(r, text, cols)):
                flag('left out beside a list', sc.row_text(r))
        for f in st['facts']:
            if f['x'] != st['facts'][0]['x'] or f['x'] < text + 13 or blank(f['row'], f['x']) or not blank(f['row'], f['x'] - 1) or not said(f['row'], text, f['x']).startswith(f['label']):
                flag('values in one column', (f, sc.row_text(f['row'])))
        if any(not blank(r, c) for r in range(2, rows - 2) for c in (st['detail']['x'], st['detail']['x'] + 1, st['detail']['x'] + 2, cols - 1, cols - 2, cols - 3)):
            flag('names in one column', 'the margins of the third column')
        if st['kind'] in STATEFUL and st['page'] == f'{st["tab"]}:{st["kind"]}' and st['kind'] != 'plugins':
            for l in st['list']:
                sayer = l['id'].startswith('find:') or l['mark'] or l['state'] or 'cap' in l['id'] or l['dim'] or 'not ' in (l['facts'] or '') + (l['note'] or '')
                if not sayer:
                    flag('names in one column', ('neither on nor off', l))
    # 13. Above the bean, or beside it on the whole width, there is what it says, and nothing else ever
    s, x, y = st['speech'], 2, area['y'] + (0 if stacked else high - 3 >> 1)
    sign = x if stacked else x + 10
    first, rest_, end = (x + 3 if s['icon'] else x, x, a - 2) if stacked else (x + 13, x + 13, cols - 3)
    lines = [said(r, rest_ if r > y else first, end) for r in range(y, y + 3)]
    if (s['x'], s['y']) != (first, y) or lines[0] != s['say'] or ' '.join(l for l in lines[1:] if l) != s['more'] or not s['say']:
        flag('only the bean and its words', (s, lines))
    if any(not blank(r, c) and not (y <= r < y + 3 and ((rest_ if r > y else first) <= c < end or (r, c) == (y, sign) and s['icon'])) for r in range(area['y'], area['y'] + high) for c in range(area['w'])):
        flag('only the bean and its words', [sc.row_text(r) for r in range(area['y'], area['y'] + high)])
    row_ = on or (next((l for l in st['kinds'] if l['on']), None) if st['filter'] is None else None)
    if mode == 'columns' and row_ and row_['mark'] and s['say'] not in ('New colors!', 'Fresh!', 'Almost fresh!', 'One moment.', 'Lost something?') and st['kind'] != 'mac' and not (s['say'], s['more']) == SPOKEN[row_['mark']]:
        flag('only the bean and its words', ('beside a row with a mark', row_, s))
    if s['mood'] not in ('secret', 'attention', 'tidy') or s['icon'] in ('secret', 'attention') and s['mood'] != s['icon']:
        flag('only the bean and its words', ('its face', s))
    # 15. The picture is where the bean belongs, and nothing is printed over it while it stays
    pic, py = sc.picture, rows - 6 if rows >= 30 else rows - 5              # in the same cells on every screen that has it
    if bool(pic) != (bool(st['images']) and pictured) or bool(pic) != bool(st['picture']):
        flag('the picture of the bean', (pic, st['images'], st['picture']))
    elif pic:
        if (pic['row'], pic['col']) != (py, x) or 'c' in pic['keys'] or ('r' in pic['keys']) == bool(st['cell']) or pic['keys'].get('C') != '1':
            flag('the picture of the bean', pic)
        under = pic.setdefault('under', at(py, x)[3])
        if under != at(py, x)[3]:                                            # another colour behind it: it is deleted and sent again
            flag('the picture of the bean', ('another background', under, at(py, x)[3]))
        if any(at(r, c)[2] > pic['frame'] for r in range(py, py + 3) for c in range(x, x + 9)):
            flag('the picture of the bean', ('printed over', pic))
    # The tabs: every agent by its whole name, the open one bold. Then what this is and where it looks
    end = 0
    for t in st['tabs']:
        name = TAB_NAMES[t['id']]
        if t['x'] <= end - 1 or said(0, t['x'] + 1 + (3 if t['mark'] else 0), t['x'] + t['w']) != name or bool(at(0, t['x'] + 1 + (3 if t['mark'] else 0))[5]) != t['open'] or icons.get((0, t['x'] + 1)) != t['mark'] or t['open'] != (t['id'] == st['tab']):
            flag('tabs', (t, sc.row_text(0)))
        end = t['x'] + t['w']
    rest = said(0, end, cols).strip()
    if not rest.endswith(st['scopeText']) or st['scopeText'].endswith('…') and 'mamemop' in rest or any(not blank(1, c) for c in range(cols)) or not blank(0, cols - 1):
        flag('tabs', rest)
    # 8. The last row is the footer, and all of its keys are readable
    foot = sc.row_text(rows - 1)
    for k in st['foot']:
        if k['label'] not in foot:
            flag('footer', (k, foot))
    if st.get('footCut') or not st['foot'] or st['foot'][-1]['label'] != 'quit' and not st['typing']:
        flag('footer', foot)
    ends = {k['key']: k['x'] + k['w'] for k in st['foot'] if k['key'] in '?q'}
    if 'q' in ends and (ends['q'] != cols - 2 or blank(rows - 1, cols - 3) or not blank(rows - 1, cols - 2)) or '?' in ends and next(k['x'] for k in st['foot'] if k['key'] == 'q') != ends['?'] + 3:
        flag('footer', ('? and q at the right end', ends))
    # The row above it has where you are in a list that does not fit, and nothing else
    if re.sub(r'\s+', ' ', sc.row_text(rows - 2)).strip() != ' '.join(p for p in ((st.get('kindPosition') or '', st['position'] or '') if mode == 'columns' else ()) if p):
        flag('footer', ('the row above it', sc.row_text(rows - 2)))


TAB_NAMES = {'all': 'All', 'claude-code': 'Claude Code', 'codex': 'Codex', 'pi': 'pi', 'opencode': 'opencode', 'antigravity': 'Antigravity', 'cursor': 'Cursor'}
RULES = ['every row fits', 'columns never move', 'every cell has its background', 'half rows', 'headings have room', 'left out beside a list', 'one mark, where you move', 'no other colour', 'every word can be read', 'only the known symbols', 'warnings never by colour alone', 'meters', 'symbols have room',
         'names in one column', 'the selected row is bold', 'values in one column', 'only the bean and its words', 'the picture of the bean', 'tabs', 'footer']
MORE_RULES = ['notice', 'what a row says is shown whole', 'keys that work', 'rows keep their height']


# ───────────────────────── secrets ─────────────────────────
WINDOW = 6
ESCAPES = re.compile(r'\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]_][^\x07\x1b]*(?:\x07|\x1b\\)?|.)')


def flatten(raw):
    """The stream without escape sequences and white space, so a secret wrapped over two rows is still one string."""
    return re.sub(r'\s', '', ESCAPES.sub('', bytes(raw).decode('utf-8', 'replace') if isinstance(raw, (bytes, bytearray)) else raw))


def leaked(secrets, *streams):
    """Labels of secrets of which any WINDOW characters in a row appear in any stream."""
    hits = {}
    texts = [t for s in streams for t in (flatten(s), bytes(s).decode('utf-8', 'replace') if isinstance(s, (bytes, bytearray)) else s)]
    grams = {t[i:i + WINDOW] for t in texts for i in range(len(t) - WINDOW + 1)}
    for label, value in secrets.items():
        n = sum(value[i:i + WINDOW] in grams for i in range(len(value) - WINDOW + 1))
        if n:
            hits[label] = n
    return hits


def real_secrets():
    """Credential values on this Mac, kept in memory for comparison only and never printed."""
    out, name = {}, re.compile(r'KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|COOKIE', re.I)

    def walk(v, key):  # only values whose own name says credential: scopes, dates and plan names sit next to them
        if isinstance(v, dict):
            for k, x in v.items():
                walk(x, k)
        elif isinstance(v, str) and name.search(key) and len(v) >= 16 and not re.search(r'[\s/]', v):
            out[f'real:{key}:{len(out)}'] = v
    for rel, whole in (('.claude/settings.json', False), ('.claude/.credentials.json', True), ('.codex/auth.json', True), ('.pi/agent/auth.json', True)):
        try:
            doc = json.loads(read(os.path.join(HOME, rel)))
        except ValueError:
            continue
        walk(doc if whole else doc.get('env', {}), '')
    return out


# ───────────────────────── session ─────────────────────────
SANDBOX = f'(version 1)(allow default)(deny file-write* (subpath "{HOME}"))'


class App:
    def __init__(self, cols, rows, args=(), env=None, home=None, tmpdir=None, secrets=None, cwd=None, command=('tui',), stdin=None, ambiguous=None, images=False):
        """ambiguous: 1 or 2 answers the app's question how wide "─" is, as a real terminal does. None never answers, like a terminal that cannot. images: says it can show images too, and how large a cell is."""
        self.m, self.s = pty.openpty()
        self.winsize(cols, rows)
        self.base = termios.tcgetattr(self.s)
        self.sr, sw = os.pipe()
        os.set_blocking(self.sr, False)
        self.raw, self.dec, self.sbuf = bytearray(), codecs.getincrementaldecoder('utf-8')('replace'), b''
        self.scr = {n: Screen(rows, cols, a, mo) for n, (a, mo) in PROFILES.items()}
        if ambiguous:
            self.scr = {n: sc for n, sc in self.scr.items() if sc.amb == ambiguous}
        self.P = next(iter(self.scr.values()))
        self.st, self.first_ms, self.lat = {}, None, []
        self.bad, self.screens, self.summaries = {}, {}, {}
        self.states = bytearray()  # all the app ever told the tests about itself
        self.secrets = secrets if secrets is not None else REAL
        e = {**CLEAN_ENV, 'TERM': 'xterm-256color', 'COLORTERM': 'truecolor', 'PATH': SHIM + ':' + os.environ['PATH'], 'TMPDIR': tmpdir or REAL_TMP, 'MAMEMOP_TUI_STATE_FD': str(sw), **(env or {})}
        cmd = ['node', CLI, *command, *args]
        if home:
            e['HOME'] = home
        else:
            e.setdefault('XDG_CONFIG_HOME', os.path.join(TMP, 'no-config'))  # a theme saved on this Mac must not change what is tested
            if DARWIN:
                cmd = ['sandbox-exec', '-p', SANDBOX, *cmd]
        self.high = {}  # how high the rows of each list are, which a search does not change
        self.ascii = not re.search('utf-?8', e.get('LC_ALL') or e.get('LC_CTYPE') or e.get('LANG') or 'utf-8', re.I)
        self.t0 = time.perf_counter()
        self.p = subprocess.Popen(cmd, stdin=self.s if stdin is None else stdin, stdout=self.s, stderr=self.s, env=e, cwd=cwd or TMP, pass_fds=[sw], start_new_session=True)
        os.close(sw)
        if ambiguous:
            self.wait()
            assert b'\x1b[6n' in self.raw, 'the app did not ask'
            os.write(self.m, (CELL_REPLY + IMAGES_REPLY if images else b'') + f'\x1b[1;{ambiguous + 1}R'.encode())
            self.wait(lambda: self.st['measured'], what='the answer to arrive').check_frame()  # not just any next frame: what is loaded behind it draws some too, and a late one would pass for the frame of the next key

    def winsize(self, cols, rows):
        fcntl.ioctl(self.m, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))

    def pump(self, timeout):
        r, _, _ = select.select([self.m], [], [], timeout)
        if r:
            data = os.read(self.m, 65536)
            self.raw += data
            if self.first_ms is None and b'\x1b[?2026l' in self.raw:
                self.first_ms = (time.perf_counter() - self.t0) * 1000
            t = self.dec.decode(data)
            for sc in self.scr.values():
                sc.feed(t)
        try:
            got = os.read(self.sr, 1 << 20)
            self.sbuf += got; self.states += got
        except OSError:
            pass
        *done, self.sbuf = self.sbuf.split(b'\n')
        for d in done:
            self.st = json.loads(d)
            if self.st['summary']:
                self.summaries[(self.st['summary']['full'], self.st['summary']['w'])] = self.st['summary']['lines']
        return bool(r)

    def wait(self, pred=lambda: True, timeout=20, what='a frame'):
        end = time.perf_counter() + timeout
        while time.perf_counter() < end:
            if self.st and self.P.fid == self.P.frames == self.st['f'] and pred():  # the simulator has drawn exactly what the app reports, and is not halfway into the next frame
                return self
            if self.p.poll() is not None and not self.pump(0.02):
                break
            self.pump(0.02)
        raise RuntimeError(f'timeout waiting for {what}; exit={self.p.poll()} page={self.st.get("page")} sel={self.st.get("sel")}')

    def ready(self):
        self.wait(lambda: self.st['ready'] and self.st['settled'], what='background loading')
        self.check_frame()
        return self

    def key(self, k):
        n, t = self.st['taken'], time.perf_counter()
        os.write(self.m, k)
        self.wait(lambda: self.st['taken'] > n, 5, f'the frame after {k!r}')  # not just any next frame: what is loaded in the background draws some too, with the row that was selected before
        self.lat.append((time.perf_counter() - t) * 1000)
        self.check_frame()
        return self

    def keys(self, *ks):
        for k in ks:
            self.key(k)
        return self

    def type(self, s):
        return self.keys(*(ch.encode() for ch in s))

    def goto(self, want, first=DOWN):
        for k in (first, UP if first == DOWN else DOWN):
            last = None
            while self.st['sel'] != last:
                if (self.st['sel'] or '').startswith(want):
                    return self
                last = self.st['sel']
                self.key(k)
        raise RuntimeError(f'{want} not found on {self.st["page"]}')

    def goto_first(self):
        last = None
        while self.st['sel'] != last:
            last = self.st['sel']; self.key(PGUP)
        return self

    def column(self):
        """The first column, from anywhere: out of a file, a dialog, a search or a list."""
        while not self.st['page'].endswith(':'):
            self.key(LEFT)
        return self

    def home(self):
        """The first row of the first column on the tab All, from anywhere."""
        self.column()
        while self.st['page'] != 'all:':
            self.key(BACKTAB)
        return self.goto_first()

    def tab(self, tool):
        """The page of one tool, or the same list of that tool."""
        while self.st['tab'] != tool:
            self.key(TAB)
        return self

    def open(self, *ids):
        for i in ids:
            self.goto(i).key(ENTER)
        return self

    def find(self, id_):
        """What is worth a look: the row with this finding, from anywhere on the tab All."""
        return self.home().open('look').goto(id_)

    def text(self):
        return self.P.text()

    def region(self, x, y, w, h):
        """What is in one part of the screen, row by row."""
        return [''.join(' ' if c is None or c[0] in HALVES else c[0] for c in self.P.g[r][x:x + w]).rstrip() for r in range(y, y + h)]

    def regions(self):
        """The columns, the row above them, and what the bean says."""
        st, w, high = self.st, self.st['widths'], self.st['rows'] - 5
        if st['mode'] == 'notice':
            return [self.region(0, 0, st['cols'], st['rows'])]
        area = st['area']
        full = [self.region(0, 2, w['kinds'], area['y'] - 2), self.region(w['kinds'], 2, w['items'], 1 + high)] if st['mode'] == 'columns' else []
        return [*full, self.region(**st['detail']), self.region(area['x'] + 2, area['y'], area['w'] - 2, area['h']), self.region(0, 2, st['cols'], 1)]

    def left(self):
        """The column you move in."""
        return '\n'.join(self.regions()[self.st['focus']])

    def right(self):
        return '\n'.join(self.region(**self.st['detail']))

    def pane(self):
        """What the screen says about the selected row, as one line."""
        return re.sub(r'\s+', ' ', self.right())

    def bean(self):
        """What the bean says."""
        return f'{self.st["speech"]["say"]} {self.st["speech"]["more"]}'

    def says(self, words):
        """Whether one part of the screen says this, wherever its lines are broken."""
        glued = lambda t: re.sub(r'\s', '', t)
        return any(glued(words) in glued(''.join(r)) for r in self.regions())

    def rows(self):
        """The rows of the column you move in: {id: (name, what is known about it, mark)}. In a long list only the name is on the screen, and the rest stands beside it."""
        if not self.st['focus'] and self.st['filter'] is None:
            return {l['id']: (l['name'], l['count'] or '', l['mark']) for l in self.st['kinds']}
        return {l['id']: (l['name'], re.sub(r'\s+', ' ', ' '.join(x for x in (l['facts'], l['note']) if x)), l['mark']) for l in self.st['list']}

    def states_(self):
        """{id: 'on', 'off' or None} of the rows of the second column."""
        return {l['id']: l['state'] for l in self.st['list']}

    def all_rows(self, of=None):
        """The same for the whole list, which can be longer than the screen."""
        of = of or self.rows
        self.goto_first()
        out, last = dict(of()), None
        while self.st['sel'] != last:
            last = self.st['sel']
            self.key(PGDN); out.update(of())
        self.goto_first()
        return out

    def heads(self):
        """The headings in the column you move in."""
        return [h['text'] for h in self.st['heads'] if (h['x'] >= self.st['widths']['kinds']) == bool(self.st['focus'])]

    def keys_shown(self):
        return [f'{k["key"]} {k["label"]}' for k in self.st['foot']]

    def flag(self, rule, detail):
        self.bad.setdefault(rule, []).append(str(detail)[:200])

    def check_frame(self):
        """Rules that hold on every settled screen, not only on chosen ones."""
        st = self.st
        if st['small'] != (st['cols'] < MIN_SIZE[0] or st['rows'] < MIN_SIZE[1]):
            self.flag('notice', f'small is {st["small"]} at {st["cols"]}x{st["rows"]}')
        for sc in self.scr.values():
            check_columns(st, sc, self.flag)
        if st['small']:
            return self.check_notice()
        self.screens[self.text()] = (st['page'], st['sel'] or '')
        if st['mode'] == 'columns' and st['split']:
            list_ = (st['tab'], st['kind'], st['page'].partition(':')[2].rstrip('?') if st['focus'] else '', st['scope'], st['cols'], st['rows'])
            if st['filter'] is None:
                self.high[list_] = st['density']
            elif st['focus'] and st['density'] and '?' in st['page'] and list_[2] and self.high.get(list_, st['density']) != st['density']:
                self.flag('rows keep their height', (list_, self.high[list_], st['density']))
        if st.get('lost'):
            self.flag('what a row says is shown whole', (st['page'], st['sel'], self.right()))
        foot = [k['key'] for k in st['foot']]
        if len(set(foot)) != len(foot) or 'Space' in foot or 'v' in foot or st['mode'] == 'columns' and st['phase'] == 'idle' and not st['typing'] and not {'/', '?', 'q'} <= set(foot) or st['phase'] == 'working' and foot not in (['↑↓', 'Esc', 'q'], ['Esc', 'q']) or 'p' in foot or 't' in foot and st['page'] != 'help':
            self.flag('keys that work', foot)

    def check_notice(self):
        """In a window that is too small there is the notice, whole, and nothing else."""
        st, text = self.st, self.P.text()
        cols, rows = st['cols'], st['rows']
        self.screens[text] = ('notice', '')
        said = re.sub(r'\s+', ' ', text)
        if cols < 42 or rows < 11:
            good = said.strip() == f'Needs 110 x 24, now {cols} x {rows} q quit'
        else:
            head = 'taller' if cols >= MIN_SIZE[0] else 'wider' if rows >= MIN_SIZE[1] else 'bigger'
            want = ['mamemop', f'Please make this window {head}.', 'It opens by itself as soon as it fits.', f'Now {cols} x {rows}', 'Needed 110 x 24 or more', 'No room?', 'mamemop status', 'q quit']
            good = all(w in said for w in want) and self.P.row_text(rows - 1) == '  q quit'
        if not good or re.search('tidy|to check|Oops|Psst|worth|spot|[0-9] (?:keys?|tools?)', text):
            self.flag('notice', text)

    def resize(self, cols, rows):
        for sc in self.scr.values():
            sc.resize(rows, cols)
        self.winsize(cols, rows)
        os.kill(self.p.pid, signal.SIGWINCH)
        self.wait(lambda: (self.st['cols'], self.st['rows']) == (cols, rows), what='resize')
        end = time.perf_counter() + 0.15
        while time.perf_counter() < end:
            self.pump(0.03)
        self.wait().check_frame()

    def finish(self, k=b'q', sig=None):
        os.kill(self.p.pid, sig) if sig else os.write(self.m, k) if k else None
        end = time.perf_counter() + 5
        while self.p.poll() is None and time.perf_counter() < end:
            self.pump(0.02)
        while self.pump(0.05):
            pass
        return self.p.returncode

    def verdicts(self, tag):
        """What must be true of the whole session, once it is over."""
        out = {f'{tag}: 0 overflows and 0 split characters in 3 width models ({self.P.frames} frames)': not any(s.overflow + s.split for s in self.scr.values())}
        broken = {r: b for r, b in self.bad.items()}
        out[f'{tag}: all {len(RULES)} rules of the look and {len(MORE_RULES)} of the layout hold on every screen{"  " + str({r: b[:2] for r, b in broken.items()})[:900] if broken else ""}'] = not broken and set(broken) <= {*RULES, *MORE_RULES}
        sent, gone, left = self.raw.rfind(b'\x1b_Ga=T'), self.raw.rfind(b'\x1b_Ga=d'), self.raw.rfind(b'\x1b[?1049l')
        out[f'{tag}: no image is left behind, and none is deleted that was never sent'] = (gone > sent and (left < 0 or gone < left) if self.p.poll() is not None else True) if sent >= 0 else gone < 0
        slow = statistics.median(self.lat or [0])
        out[f'{tag}: a key is answered in under 200 ms{"" if slow < 200 else f"  median {slow:.0f}"}'] = slow < 200
        hits = leaked(self.secrets, self.raw, self.states)
        out[f'{tag}: 0 characters of {len(self.secrets)} secrets in {len(self.raw)} bytes{"  LEAKED " + str(sorted(hits)) if hits else ""}'] = not hits
        return out

    def __enter__(self):
        return self

    def __exit__(self, *a):
        if self.p.poll() is None:
            self.p.kill()
            self.p.wait()
        for fd in (self.m, self.s, self.sr):
            os.close(fd)


# ───────────────────────── sessions on this Mac's own data ─────────────────────────
def skill_modes():
    auto, manual = set(), set()
    for d in ('.agents/skills', '.claude/skills', '.codex/skills', '.pi/agent/skills', '.config/opencode/skills', '.gemini/skills', '.gemini/config/skills'):
        root = os.path.join(HOME, d)
        for name in sorted(os.listdir(root)) if os.path.isdir(root) else []:
            text = read(os.path.join(root, name, 'SKILL.md'))
            if text:
                head = text.split('\n---', 1)[0]
                (manual if re.search(r'^disable-model-invocation:\s*true\s*$', head, re.M) else auto).add(name)
    return auto, manual - auto


def checks(tag):
    """(results, ok): ok(name, verdict, why) files one check under the name of its scenario."""
    out = {}

    def ok(name, v, why=''):
        out[f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}'] = bool(v)
    return out, ok


def banned(a):
    return sorted({b.pattern for t in a.screens for b in BANNED if b.search(t)})


def flat(t):
    return re.sub(r'\s+', ' ', t)


CATEGORIES = ('skills', 'mcp', 'hooks', 'plugins', 'apps', 'memory', 'files', 'worktrees')
SHARED = {'skills': 'Skills', 'mcp': 'MCP Servers', 'hooks': 'Hooks', 'plugins': 'Plugins', 'files': 'Settings files'}  # the lists that stay open when the tool changes
TOOLS = {'claude-code': 'Claude Code', 'codex': 'Codex', 'pi': 'pi', 'opencode': 'opencode', 'antigravity': 'Antigravity'}


def real_scenario(cols, rows):
    out, ok = checks(f'{cols}x{rows}')
    with App(cols, rows) as a:
        a.ready()
        tabs = [t['id'] for t in a.st['tabs']]
        ok('starts on All, on this Mac', (a.st['page'], a.st['sel'], a.st['scope']) == ('all:', 'mac', 'global'), a.st)
        ok('a tab for All and one for each tool that is here', tabs[0] == 'all' and len(tabs) == len(set(tabs)) and set(tabs[1:]) <= set(AGENTS), tabs)
        before = a.text()
        a.type('hlgGbvy123 ')
        ok('number, Space and other keys do nothing', a.text() == before)
        a.key(b'j'); ok('j is another Down, and k another Up', a.st['sel'] != 'mac' and a.key(b'k').text() == before)
        for _ in tabs:
            a.key(TAB)
        ok('Tab goes through every tool and back to All', a.text() == before)
        for _ in tabs:
            a.key(BACKTAB)
        ok('and Shift+Tab the other way round', a.text() == before)

        # a long list, paged
        a.open('cat:skills')
        total, start, steps = a.st['items'], a.st['sel'], 0
        while a.st['index'] < total - 1 and steps < total:
            was = a.st['index']; a.key(PGDN); steps += 1
            if not 0 < a.st['index'] - was <= rows - 5:
                ok('PageDown moves one screen at most', False, (was, a.st['index']))
        a.key(PGDN)
        ok(f'PageDown reaches and stops at the last of {total} skills', total == 0 or a.st['index'] == total - 1 and steps <= total / 5 + 1, steps)
        for _ in range(steps + 1):
            a.key(PGUP)
        ok('PageUp returns to the first one', a.st['sel'] == start)

        # a skill with a long SKILL.md, one with Japanese in it if there is any
        long_skill = None
        for d in ('.agents/skills', '.claude/skills'):
            root = os.path.join(HOME, d)
            for n in sorted(os.listdir(root)) if os.path.isdir(root) else []:
                text = read(os.path.join(root, n, 'SKILL.md'))
                if text.count('\n') >= 50 and (not long_skill or JP.search(text) and not long_skill[1]):
                    long_skill = (n, bool(JP.search(text)))
        if long_skill:
            name, has_jp = long_skill
            groups_ = lambda: {l['id']: l['group'] for l in a.st['list']}; listed_before = a.all_rows(groups_)
            a.type('/' + name).key(ENTER)
            ok('search inside a list finds it', a.st['sel'].endswith('/' + name) and a.st['page'] == 'all:skills?' and 'Esc clear' in a.keys_shown(), a.st)
            listed = a.text(); a.key(ENTER); first = a.text()
            ok('Enter reads its file over the whole width', a.st['mode'] == 'reader' and a.st['detail']['w'] == cols, a.st['page'])
            if has_jp:
                ok('non-ASCII text is shown', len(JP.findall(first)) > 20)
            if a.st['lines'] > rows:
                a.key(PGDN); ok('PageDown scrolls it', a.st['scroll'] > 0 and a.text() != first)
                for _ in range(200):
                    was = a.st['scroll']; a.key(PGDN)
                    if a.st['scroll'] == was:
                        break
                while a.st['scroll']:
                    a.key(PGUP)
                ok('and PageUp returns to its first line', a.text() == first)
            a.key(ESC); ok('Esc goes back to the search', a.text() == listed)
            a.key(ESC); ok('and then clears it, with the same row selected', a.st['page'] == 'all:skills' and a.st['sel'].endswith('/' + name), a.st)
            landed, now_ = a.st['sel'], a.all_rows(groups_)  # it may have been folded away. Then its group is open now, and nothing else has changed
            want = {} if landed in listed_before else {i: g for i, g in now_.items() if g and g == now_[landed] and i != g}
            ok('with nothing more in the list than the group that was opened for it', now_ == {**listed_before, **want} and a.st['items'] == total + len(want), (total, a.st['items'], landed, want))
        else:
            out[f'{cols}x{rows}: SKIP long SKILL.md (none installed)'] = None
        a.key(LEFT); ok('Left then leads back to the first column', (a.st['page'], a.st['sel']) == ('all:', 'cat:skills'), a.st)

        if WORKTREE_JP:
            a.open('cat:worktrees').goto('wt:' + WORKTREE_JP[0]); ok('a non-ASCII worktree is named in full', a.says(WORKTREE_JP[1]))
        seen = 0
        for tab in tabs:  # every row of every list, and the file of the first one
            a.home().tab(tab)
            for want in list(a.all_rows()):
                a.goto_first().goto(want)
                if '→ column' not in a.keys_shown():
                    continue
                a.key(ENTER); last = None
                while a.st['sel'] != last:
                    last = a.st['sel']; seen += 1; a.key(DOWN)
                a.goto_first()
                if 'Enter read' in a.keys_shown():
                    a.key(ENTER).key(LEFT)
                a.key(LEFT)
        ok(f'every list was walked ({seen} rows)', seen > 0)
        ok('q exits 0', a.finish() == 0)
        out[f'{cols}x{rows}: key to frame: median {statistics.median(a.lat):.0f} ms, slowest {max(a.lat):.0f} ms (under 500)'] = max(a.lat) < 500
        out.update(a.verdicts(f'{cols}x{rows}'))
        return out, a.screens, a.summaries


def git_truth(path):
    """Does this folder hold work that is not online? Asked of Git directly, in other words than the app uses."""
    def git(*a):
        r = subprocess.run(['git', '-c', 'core.fsmonitor=false', '-C', path, *a], capture_output=True, text=True, env=dict(CLEAN_ENV, GIT_OPTIONAL_LOCKS='0', GIT_TERMINAL_PROMPT='0'))
        return r.stdout.strip() if r.returncode == 0 else None
    trees = [b.split('\n') for b in (git('worktree', 'list', '--porcelain') or '').split('\n\n')]
    main = trees[0][0] == 'worktree ' + os.path.realpath(path)
    elsewhere = [l[len('branch refs/heads/'):] for t in trees[1:] for l in t if l.startswith('branch ')]
    known = [] if git('rev-parse', '-q', '--verify', 'HEAD') is None else ['HEAD']
    refs = known + ([f'--exclude={b}' for b in elsewhere] + ['--branches'] if main else [])
    commits = len((git('rev-list', *refs, '--not', '--remotes') or '').split()) if refs else 0
    return bool(git('status', '--porcelain')) or commits > 0, commits, bool(git('remote'))


def real_worktrees():
    """(folder, branch) of every worktree the app can find on this Mac: standard folders, projects recorded by Claude Code and Codex, and this repository."""
    try:
        found = list(json.loads(read(os.path.join(HOME, '.claude.json')) or '{}').get('projects', {}))
    except ValueError:
        found = []
    found += [REPO, *re.findall(r'^\[projects\."([^"]+)"\]', read(os.path.join(HOME, '.codex/config.toml')), re.M)]
    for d in ('Projects', 'Code', 'Developer', 'dev', 'src', 'repos', 'work', 'workspace', 'workspaces', 'git', 'GitHub'):
        found += [os.path.dirname(g) for deep in ('*', '*/*') for g in glob.glob(os.path.join(HOME, d, deep, '.git'))]
    out = set()
    for p in {os.path.realpath(p) for p in found if os.path.isdir(p)}:
        r = subprocess.run(['git', '-c', 'core.fsmonitor=false', '-C', p, 'worktree', 'list', '--porcelain', '-z'], capture_output=True, text=True, env=dict(CLEAN_ENV, GIT_OPTIONAL_LOCKS='0', GIT_TERMINAL_PROMPT='0'))
        for block in r.stdout.split('\0\0'):
            entry = dict(l.partition(' ')[::2] for l in block.split('\0') if l)
            if 'worktree' in entry:
                out.add((entry['worktree'], entry.get('branch', '').replace('refs/heads/', '', 1)))
    return sorted(out)


def snapshot(a, name):
    if SNAPSHOTS:
        write(os.path.join(SNAPSHOTS, f'{name}-{a.st["cols"]}x{a.st["rows"]}.txt'), a.text() + '\n')


def real_upgrades(cols, rows):
    """Scope, search over everything, and work that is only on this Mac. Started inside this repository."""
    out, ok = checks(f'this Mac, in a project, {cols}x{rows}')
    main = subprocess.run(['git', '-C', REPO, 'worktree', 'list', '--porcelain'], capture_output=True, text=True, env=dict(CLEAN_ENV, GIT_OPTIONAL_LOCKS='0')).stdout.split('\n')[0].removeprefix('worktree ') or REPO
    name, foot = os.path.basename(main), lambda: ' '.join(a.keys_shown())
    with App(cols, rows, cwd=REPO) as a:
        a.wait()
        ok('starts on everything on this Mac', a.st['scope'] == 'global' and a.P.row_text(0).endswith('This Mac'), a.P.row_text(0))
        a.ready(); snapshot(a, '1-top-all-mac'); before = a.text()

        # scope
        a.key(b'p')
        ok('p shows this project and says so', a.st['scope'] == 'repo' and re.search(rf'This project: {re.escape(name[:4])}', a.P.row_text(0)), a.text()); snapshot(a, '2-top-this-project')
        ok('and lists only what belongs to it', 'look' not in a.rows() or not any('~/.' in i for i in a.open('look').all_rows()), a.text()); a.home()
        a.open('cat:files')
        ok('Config Files holds project files only', all(i.startswith('file:') and '~/.' not in i for i in a.all_rows()) if a.st['items'] else True, a.text())
        a.key(b'p'); ok('p keeps the kind', a.st['scope'] == 'global' and a.st['kind'] == 'files', a.st)
        a.home(); ok('and Left leads back to the same first screen', a.text() == before, a.text())
        a.key(b'p').open('cat:worktrees')
        ok('Worktrees holds only this project', a.st['items'] >= 1 and all(i.startswith('wt:') for i in a.all_rows()), a.text())
        a.key(b'p').home()

        # search over everything
        a.type('/' + name[:12]).key(ENTER)
        ok('searching everything finds the worktree of this project', a.st['page'] == 'all:?' and any(h['text'] == 'Worktrees' for h in a.st['heads']) and f'Search all: {name[:12]}' in a.P.row_text(2), a.text()); snapshot(a, '3-search')
        good = True
        for step in range(min(a.st['items'], 8)):
            sel, seen = a.st['sel'], a.text()
            if 'Enter read' in a.keys_shown():
                a.key(ENTER); good &= a.text() != seen; a.key(LEFT if step % 2 else ESC)
            good &= a.text() == seen and a.st['sel'] == sel
            a.key(DOWN)
        ok('every file that matches opens, and Left or Esc returns to the same results', good)
        a.key(ESC); ok('Esc then clears the search', a.st['page'] == 'all:' and a.st['filter'] is None)
        a.goto_first().type('/zzqx').key(ENTER); ok('a search without matches says so', a.says('Nothing matches "zzqx"') and a.st['items'] == 0); a.key(ESC)

        # work that is only on this Mac
        a.home().open('cat:worktrees'); snapshot(a, '4-worktrees'); listed = a.all_rows()
        wrong, risky = [], set()
        for id_, (_, tag, mark) in listed.items():
            path = id_[3:].replace('~', HOME, 1); truth, commits, remote = git_truth(path); t = a.goto_first().goto(id_).pane()
            if (mark == 'attention') != truth or a.says('If this Mac breaks, this work is gone.') != truth or commits and not re.search(rf'\b{commits} (?:local )?commits?\b', t) or not truth and remote and 'Up to date' not in t:
                wrong.append((os.path.basename(path), truth, commits, tag, t[:200]))
            if truth:
                risky.add(subprocess.run(['git', '-C', path, 'worktree', 'list', '--porcelain'], capture_output=True, text=True, env=dict(CLEAN_ENV, GIT_OPTIONAL_LOCKS='0')).stdout.split('\n')[0])
        ok(f'all {len(listed)} worktrees agree with Git about work that is only here', listed and not wrong, wrong)
        tags = [t for _, t, m in listed.values() if m]
        ok('row tags are short and plain', all(re.fullmatch(r'(no online copy|\d+ not sent|\d+ unsaved)(?: · (?:\d+ commits?|\d+ unsaved|today|\d+(?:d|w|mo) ago))?', t) for t in tags), tags)
        a.home(); found = [t for i, (_, t, _) in a.open('look').all_rows().items() if i == 'find:changes'] if 'look' in a.rows() else []
        ok(f'one finding counts {len(risky)} projects', found == ([f'Git, {len(risky)} project{"s" * (len(risky) != 1)}'] if risky else []), found)

        # skills Claude Code does not have
        claude, shared = (set(os.listdir(p)) if os.path.isdir(p := os.path.join(HOME, d)) else set() for d in ('.claude/skills', '.agents/skills'))
        missing = sorted(n for n in shared - claude if os.path.exists(os.path.join(HOME, '.agents/skills', n, 'SKILL.md')))
        if missing and 'claude-code' in [t['id'] for t in a.st['tabs']]:
            a.home().tab('claude-code').open('cap:claude-code/skills')
            text = a.left(); below = []
            for id_ in a.all_rows():
                a.goto_first().goto(id_)
                if id_.startswith('skill:~/.agents/') and 'f fix' in a.keys_shown():
                    below.append(id_.split('/')[-1])
            ok(f'f is offered on exactly the {len(missing)} skills Claude Code does not have', sorted(below) == missing, (below, text)); snapshot(a, '5-missing-skills')
        else:
            out[f'this Mac, in a project, {cols}x{rows}: SKIP skills missing in Claude Code (none here)'] = None
        ok('q exits 0', a.finish() == 0)
        out[f'this Mac, in a project, {cols}x{rows}: slowest key {max(a.lat):.0f} ms (under 500)'] = max(a.lat) < 500
        out.update(a.verdicts(f'this Mac, in a project, {cols}x{rows}'))
        return out, a.screens, a.summaries


def real_sizes(cols, rows):
    with App(cols, rows) as a:
        a.ready().keys(DOWN, ENTER, PGDN, ENTER, LEFT, LEFT)
        for c in ('files', 'memory', 'worktrees'):
            a.home().open('cat:' + c).keys(DOWN, ENTER, PGDN, PGUP, LEFT, PGDN)
        a.home().keys(TAB, DOWN, DOWN, ENTER, LEFT, BACKTAB, b't', b'?', ESC, b'p', b'/', b'e', ENTER, DOWN, ESC)
        code = a.finish(); v = a.verdicts(f'{cols}x{rows}')
        return {f'{cols}x{rows}: no width errors, layout rules hold, clean exit{"" if all(v.values()) else "  " + str([k for k in v if not v[k]])}': code == 0 and all(v.values())}, a.screens, a.summaries


def real_resize():
    with App(160, 45) as a:
        a.ready().open('cat:worktrees').goto('wt:' + (WORKTREE_JP[0] if WORKTREE_JP else ''))
        big, sel = a.text(), a.st['sel']
        a.resize(80, 24)
        mid = a.st['small'] and a.st['sel'] == sel and 'Please make this window wider.' in a.text()
        a.resize(160, 45)
        same = a.text() == big and not a.st['small'] and a.st['sel'] == sel
        a.finish()
        return {'live resize 160x45 -> 80x24 -> 160x45 shows the notice, keeps the item, and returns to the same screen': mid and same, **a.verdicts('resize')}, a.screens, a.summaries


def too_small(cols, rows):
    """Below 110x24 there is only the notice: it fits, it is calm, and no key but q and Ctrl+C does anything."""
    tag = f'too small {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-small-{cols}-{rows}'))
    before, utf, first = fingerprint(home), {'LC_ALL': 'en_US.UTF-8'}, []
    looks = [('one cell', {}, 1), ('two cells', {}, 2), ('width unknown', {}, None), ('outside UTF-8', {'LC_ALL': 'C'}, None), ('Nerd Font', {'MAMEMOP_ICONS': 'nerd', 'MAMEMOP_THEME': 'green', 'MAMEMOP_BACKGROUND': 'light'}, 1)]
    for name, env, told in looks:
        t_ = name + ': '
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'), env={**utf, **env}, ambiguous=told, images=name in ('one cell', 'two cells')) as a:
            a.ready(); t, was = a.text(), {k: v for k, v in a.st.items() if k not in COUNTERS}; snapshot(a, 'small-' + name.replace(' ', '-'))
            first.append(a.first_ms)
            for k in (DOWN, ENTER, SPACE, b'f', b'y', ENTER, b'u', b'y', ESC, b't', b'r', TAB, BACKTAB, b'p', b'/', b'x', b'v', b'?', LEFT, RIGHT, UP, PGDN, PGUP, BKSP):
                a.key(k)
                if a.text() != t or {x: v for x, v in a.st.items() if x not in COUNTERS} != was:
                    ok(f'{t_}{k!r} does nothing', False, a.st); break
            else:
                ok(t_ + 'no key does anything', True)
            stop, want = (b'\x03', 130) if name == 'two cells' else (b'q', 0)
            code, raw = a.finish(stop), bytes(a.raw)
            ok(f'{t_}{stop!r} exits {want} and restores the terminal', code == want and termios.tcgetattr(a.s)[3] == a.base[3] and raw.rfind(b'\x1b[?1049l') > raw.rfind(b'\x1b[?1049h') >= 0 and raw.rfind(b'\x1b[?25h') > raw.rfind(b'\x1b[?25l'), code)
            if name == 'outside UTF-8':
                ok(t_ + 'no line or block characters', not re.search('[\u2500-\u25ff]', raw.decode()))
            ok(t_ + '0 banned words', not banned(a), banned(a))
            out.update(a.verdicts(f'{tag}, {name}'))
    ok(f'first frame: median {statistics.median(first):.0f} ms, slowest {max(first):.0f} ms (median under 500)', statistics.median(first) < 500)
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def too_small_live():
    """Shrinking and widening a window: everything is where it was, and nothing that was not on screen can be confirmed."""
    tag = 'too small, live'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, 'mock-small-live'))
    before, config, big = contents(home), os.path.join(home, '.codex/config.toml'), (160, 45)
    session = lambda size: App(*size, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'), ambiguous=1, images=True)
    state = lambda a: {k: v for k, v in a.st.items() if k not in COUNTERS}
    KEPT = ('filter', 'typing', 'theme', 'scope', 'phase')

    with session(big) as a:
        a.ready(); fresh = a.text(); a.finish()
    with session((80, 24)) as a:
        a.ready().resize(*big); ok('what was loaded behind the notice is there once it fits', a.text() == fresh, a.text())

        def there_and_back(where, *sizes):
            t, was = a.text(), state(a)
            for size in sizes or ((109, 24), (110, 23), (40, 12)):
                a.resize(*size)
                kept = a.st['small'] and all(a.st[k] == was[k] for k in KEPT)
                a.keys(DOWN, b'x', ENTER, b'y', TAB, SPACE, BKSP, ESC, LEFT, b'?', b't', b'p')
                kept = kept and all(a.st[k] == was[k] for k in KEPT)
                a.resize(*big)
                ok(f'{where}: back from {size[0]}x{size[1]} on the same screen', kept and a.text() == t and state(a) == was, (a.st, a.text()))
        a.goto('cat:hooks'); there_and_back('the first screen', *SMALL_SIZES)
        a.open('cat:skills').goto('skill:~/.agents/skills/manual-1'); there_and_back('a list')
        a.type('/man').key(ENTER).key(DOWN); there_and_back('a finished search'); a.key(ESC)
        a.type('/man'); there_and_back('while typing a search'); a.home().tab('codex').goto('cap:codex/hooks'); there_and_back('the page of a tool')
        a.home().open('cat:files', 'file:~/.claude/CLAUDE.md').keys(PGDN, DOWN)
        ok('a file is scrolled', a.st['mode'] == 'reader' and a.st['scroll'] > 1, a.st); there_and_back('a scrolled file'); a.key(b'?'); there_and_back('the keys'); a.key(ESC)

        a.home().open('cat:files').goto('file:~/.codex/config.toml').key(b'f'); shown = a.text()
        ok('a fix is about to be confirmed', a.st['page'] == 'change:preview' and a.st['seen'] and 'Enter apply' in a.keys_shown(), shown)
        there_and_back('a fix preview', *SMALL_SIZES)
        a.resize(80, 24); a.keys(b'y', ENTER)
        a.winsize(*big); a.keys(b'y', ENTER)  # wide again, but the app has not been told, so it has drawn nothing
        ok('Enter and y confirm nothing that is not on screen', a.st['small'] and not a.st['seen'] and a.st['phase'] == 'preview' and contents(home) == before, a.st)
        a.resize(*big); ok('the preview comes back unconfirmed', a.st['seen'] and a.text() == shown and contents(home) == before, a.st)
        a.key(b'y'); a.wait(lambda: a.st['ready'], what='the result')
        ok('and once it is on screen again, y applies it', a.st['page'] == 'change:result' and '/no/such' not in read(config), a.text())
        there_and_back('a result'); a.key(ESC)
        a.type('/man'); a.resize(80, 24); ok('q quits from the notice, whatever is below it', a.finish() == 0)
        out.update(a.verdicts(tag))
    with session(big) as a:  # a terminal that reports no size at all
        a.ready().winsize(0, 0); os.kill(a.p.pid, signal.SIGWINCH)
        a.wait(lambda: a.st['cols'] != big[0], what='a frame without a size')
        ok('a terminal that does not say how large it is gets 110x24, not the notice', (a.st['cols'], a.st['rows'], a.st['small']) == (*MIN_SIZE, False), a.st)
        ok('and works', a.key(DOWN).st['sel'] == 'look'); a.finish()
    return out, {}, {}


def restore(how, want, command=('tui',), cols=MIN_SIZE[0], rows=MIN_SIZE[1]):
    with App(cols, rows, command=command, env={'MAMEMOP_TUI_SIMULATE_CRASH': '1'} if how == 'crash' else None, ambiguous=None if how == 'crash' else 1, images=True) as a:
        a.wait()
        raw_mode = not termios.tcgetattr(a.s)[3] & (termios.ECHO | termios.ICANON)
        code = a.finish(k={'q': b'q', 'Ctrl+C': b'\x03'}.get(how), sig=getattr(signal, how, None) if how.startswith('SIG') else None)
        raw = bytes(a.raw)
        gone = how == 'crash' or 0 < raw.rfind(b'\x1b_Ga=T') < raw.rfind(b'\x1b_Ga=d') < raw.rfind(b'\x1b[?1049l')  # images belong to the screen that is left, so they go first
        undone = gone and all(raw.rfind(on) > raw.rfind(off) >= 0 for on, off in ((b'\x1b[?1049l', b'\x1b[?1049h'), (b'\x1b[?1004l', b'\x1b[?1004h'), (b'\x1b[?25h', b'\x1b[?25l'), (b'\x1b[?7h', b'\x1b[?7l')))
        told = how != 'crash' or b'simulated crash' in raw[raw.rfind(b'\x1b[?1049l'):]
        tag = '' if (cols, rows) == MIN_SIZE else f' {cols}x{rows}'
        return {f'{" ".join(("mamemop", *command))}{tag}: terminal restored after {how} (exit {code})': raw_mode and undone and told and code == want and termios.tcgetattr(a.s)[3] == a.base[3]}, {}, {}




def terminal_replies(cols, rows):
    """What the terminal answers about its background and images is understood in any pieces, and none of it is ever taken for a key."""
    tag = f'terminal replies {cols}x{rows}'; out, ok = checks(tag)
    first = []

    def session(name, pieces, want, env=None, args=(), gap=0.04, keys=b''):
        """Answers before the first frame. pieces: what the terminal sends, each some time after the one before. want: (background, images)."""
        with App(cols, rows, env=env, args=args) as a:
            end = time.perf_counter() + 10
            while b'\x1b[6n' not in a.raw and time.perf_counter() < end:
                a.pump(0.005)
            for i, piece in enumerate(pieces):
                end = time.perf_counter() + (gap if i else 0)
                while time.perf_counter() < end:  # reads on, so that the first frame is timed when it is there
                    a.pump(0.002)
                os.write(a.m, piece)
            wide = 1 if pieces else 2  # CURSOR_REPLY says 1, and it is in every session with an answer
            a.wait(lambda: a.st['ready'] and (a.st['background'], a.st['images'], a.st['ambiguous']) == (*want, wide), 5, name)
            a.scr = {n: sc for n, sc in a.scr.items() if sc.amb == a.st['ambiguous']}; a.P = next(iter(a.scr.values())); a.check_frame()
            st = a.st
            ok(f'{name}: {want[0]}, and nothing was taken for a key', (st['page'], st['mode'], st['focus'], st['typing'], st['scope'], st['theme']) == ('all:', 'columns', 0, False, 'global', 'gray'), st)
            first.append(a.first_ms)
            a.key(b'/').key(b'j'); ok(f'{name}: the next keys arrive', a.st['typing'] and a.st['filter'] == 'j', a.st)
            ok(f'{name}: q exits 0', a.key(ESC).finish() == 0); out.update(a.verdicts(f'{tag}, {name}'))
            return a

    a = session('dark', [DARK_REPLY + IMAGES_REPLY + CURSOR_REPLY], ('dark', True))
    ok('it asks for the background, images and the width once, in this order', a.raw.count(ASK_BACKGROUND) == a.raw.count(ASK_IMAGES) == a.raw.count(b'\x1b[6n') == 1 and a.raw.index(ASK_BACKGROUND) < a.raw.index(ASK_IMAGES) < a.raw.index(b'\x1b[6n') and a.raw.count(ASK_CELL) == 1)
    session('light', [LIGHT_REPLY + NO_IMAGES_REPLY + CURSOR_REPLY], ('light', False))
    session('light with BEL and 2 digits', [b'\x1b]11;rgb:fa/fa/fa\x07' + CURSOR_REPLY], ('light', False))
    whole = LIGHT_REPLY + IMAGES_REPLY + CURSOR_REPLY
    n = len(LIGHT_REPLY)
    for at, where in ((1, 'after its first ESC'), (12, 'inside the colour'), (n - 1, 'inside its end'), (n + 1, 'after the ESC of the images'), (n + 6, 'inside the images'), (len(whole) - 2, 'inside the width')):
        session(f'light, cut {where}', [whole[:at], whole[at:]], ('light', True), gap=0.03)
    session('light, cut for long after its first ESC', [whole[:1], whole[1:]], ('light', True), gap=0.15)
    session('light, one byte at a time', [bytes([b]) for b in whole], ('light', True), gap=0.004)
    session('only the width', [CURSOR_REPLY], ('dark', False))
    session('the width first, the background late', [CURSOR_REPLY, LIGHT_REPLY + IMAGES_REPLY], ('light', True), gap=0.3)
    session('no answer', [], ('dark', False))
    a = session('--background light', [IMAGES_REPLY + CURSOR_REPLY], ('light', True), args=['--background', 'light'], env={'MAMEMOP_BACKGROUND': 'dark'})
    ok('--background asks for no colour', ASK_BACKGROUND not in a.raw)
    a = session('MAMEMOP_BACKGROUND=light', [CURSOR_REPLY], ('light', False), env={'MAMEMOP_BACKGROUND': 'light'})
    ok('MAMEMOP_BACKGROUND asks for no colour', ASK_BACKGROUND not in a.raw)
    a = session('in tmux', [LIGHT_REPLY + CURSOR_REPLY], ('light', False), env={'TMUX': 'x'})
    ok('tmux is not asked about images, and gets none', ASK_IMAGES not in a.raw and b'\x1b_Ga=' not in a.raw)
    ok(f'first frame: median {statistics.median(first):.0f} ms, at most {max(first):.0f} ms (median under 500)', statistics.median(first) < 500)

    with App(cols, rows) as a:  # late, and between keys
        a.ready().key(b'/').type('ab')
        a.key(LIGHT_REPLY + IMAGES_REPLY); ok('an answer while you search is not in the search', a.st['filter'] == 'ab' and (a.st['background'], a.st['images']) == ('light', True), a.st)
        a.key(b'j' + DARK_REPLY + b'q'); ok('keys around an answer all arrive', a.st['filter'] == 'abjq' and a.st['background'] == 'dark', a.st)
        os.write(a.m, LIGHT_REPLY[:9]); time.sleep(0.3); a.key(LIGHT_REPLY[9:] + b'x'); ok('nor is one in two pieces', a.st['filter'] == 'abjqx' and a.st['background'] == 'light', a.st)
        a.key(ESC); ok('Esc still ends the search', a.st['filter'] is None, a.st)
        os.write(a.m, DARK_REPLY + b'q'); ok('q right behind an answer exits 0', a.finish(k=None) == 0); out.update(a.verdicts(f'{tag}, late'))
    return out, {}, {}


def lone_esc(cols, rows):
    """Esc on its own is answered in under 200 ms, also right after the app has asked the terminal something."""
    global EXPECTED_CODEX_CALLS
    tag = f'lone Esc {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-esc-{cols}'))
    n0 = codex_calls()

    def esc(a):
        """/ and then Esc, as fast as they are answered: the time until the search is closed. Frames of the background loading do not count."""
        os.write(a.m, b'/'); a.wait(lambda: a.st['typing'], 5, 'the search')
        t = time.perf_counter()
        os.write(a.m, ESC); a.wait(lambda: not a.st['typing'] and a.st['filter'] is None, 5, 'the end of the search')
        return (time.perf_counter() - t) * 1000

    for name, reply in (('no answer', b''), ('answered', LIGHT_REPLY + IMAGES_REPLY + CURSOR_REPLY)):
        startup, refresh = [], []
        for _ in range(5):
            with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets) as a:
                end = time.perf_counter() + 10
                while b'\x1b[6n' not in a.raw and time.perf_counter() < end:
                    a.pump(0.005)
                if reply:
                    os.write(a.m, reply)
                a.wait(); startup.append(esc(a))
                a.wait(lambda: a.st['ready'], what='background loading')
                os.write(a.m, b'r'); a.wait(lambda: not a.st['ready'] and a.raw.count(ASK_BACKGROUND) == 2, 5, 'refresh')
                if reply:
                    os.write(a.m, DARK_REPLY)
                refresh.append(esc(a))
                a.wait(lambda: a.st['ready'], what='refresh'); a.finish()
        for when, ms in (('startup', startup), ('r', refresh)):
            ok(f'{name}, right after {when}: median {statistics.median(ms):.0f} ms, at most {max(ms):.0f} ms (median under 200)', statistics.median(ms) < 200)
    EXPECTED_CODEX_CALLS += codex_calls() - n0
    return out, {}, {}


def background_again(cols, rows):
    """r asks for the background again."""
    global EXPECTED_CODEX_CALLS
    tag = f'background again {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-background-{cols}'))
    n0 = codex_calls()
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets) as a:
        a.ready().key(DARK_REPLY); ok('dark at first', a.st['background'] == 'dark')
        a.key(b'r'); ok('r asks again', a.raw.count(ASK_BACKGROUND) == 2)
        a.key(LIGHT_REPLY).wait(lambda: a.st['background'] == 'light', 5, 'the light background'); ok('and a terminal that is light now is light', True)  # frames of the background loading come in between
        a.wait(lambda: a.st['ready'], what='refresh'); a.check_frame(); ok('it stays light', a.st['background'] == 'light' and a.st['page'] == 'all:')
        ok('q exits 0', a.finish() == 0); out.update(a.verdicts(tag))
    EXPECTED_CODEX_CALLS += codex_calls() - n0
    return out, {}, {}


def color_guard(cols, rows):
    """Without 24-bit colour the screen does not open: two lines say why and what to do, and the terminal stays as it was."""
    tag = f'colour needed {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-guard-{cols}'))
    before = fingerprint(home)
    WHY = {'depth': 'mamemop needs a terminal with 24-bit color, such as Ghostty, WezTerm, kitty or iTerm2.', 'off': 'mamemop needs color, and it is turned off here.'}
    NONE = {'COLORTERM': ''}
    for name, env, args, why in (('256 colours', NONE, [], 'depth'), ('16 colours', {**NONE, 'TERM': 'xterm'}, [], 'depth'), ('a terminal without a name', {**NONE, 'TERM': 'dumb'}, [], 'depth'), ('NO_COLOR', {'NO_COLOR': '1'}, [], 'off'), ('--no-color', {}, ['--no-color'], 'off'), ('--no-color and 256 colours', NONE, ['--no-color'], 'off')):
        for command in (('tui',), ()) if not args else (('tui',),):
            with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, env=env, args=args, command=command) as a:
                code, raw = a.finish(k=None), bytes(a.raw)
                want = (WHY[why] + '\r\nFor a short summary here, run: mamemop status\r\n').encode()
                ok(f'{" ".join(("mamemop", *command, *args))} with {name}: exit {code}, two lines and nothing else', code == 1 and raw == want and not a.st and termios.tcgetattr(a.s) == a.base, raw[:300])
    for name, env in (('COLORTERM=truecolor', {}), ('COLORTERM=24bit', {'COLORTERM': '24bit'}), ('Ghostty over ssh', {**NONE, 'TERM': 'xterm-ghostty'})):
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, env=env) as a:
            a.ready(); ok(f'{name}: it opens', a.finish() == 0); out.update(a.verdicts(f'{tag}, {name}'))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def surfaces(cols, rows):
    """Both themes on a dark and on a light terminal, on every tab: check_columns() looks at the background of every cell and at every pair of colours."""
    tag = f'surfaces {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-surfaces-{cols}')); write(os.path.join(home, '.cursor/mcp.json'), json.dumps({'mcpServers': {'docs': {'command': 'npx'}}}))
    for theme in ('green', 'gray'):
        for background in ('dark', 'light'):
            with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'), args=['--theme', theme, '--background', background], ambiguous=1, images=True) as a:
                a.ready(); places, spots = {}, set()

                def note():
                    """Where the bean is, on each kind of screen and with or without room for its picture."""
                    st = a.st; places.setdefault((st['mode'] == 'columns', bool(st['picture'])), set()).add(json.dumps([st['widths'], st['area']]))
                    if a.P.picture:
                        spots.add((a.P.picture['row'], a.P.picture['col']))
                for t in a.st['tabs']:
                    a.home().tab(t['id']); snapshot(a, f'surface-{theme}-{background}-{t["id"]}'); note()
                    for id_ in a.all_rows():
                        a.goto_first().goto(id_)
                        if '→ column' in a.keys_shown():
                            a.key(ENTER); note(); a.key(LEFT)
                a.home().open('cat:files').key(ENTER); note(); a.key(b'?'); note(); a.keys(ESC, LEFT)
                a.home().open('look').goto('find:shortcut').key(b'f'); note(); a.key(ESC)
                ok(f'{theme}, {background}: every tab is there', [t['id'] for t in a.st['tabs']] == ['all', *TOOLS, 'cursor'], a.st['tabs'])
                ok(f'{theme}, {background}: the columns never move, the bean has one place on each kind of screen, and its picture one on all of them', {k[0] for k in places} == {True, False} and all(len(v) == 1 for v in places.values()) and spots == {(rows - 6, 2)}, (places, spots))
                ok(f'{theme}, {background}: it is what was asked for', (a.st['theme'], a.st['background']) == (theme, background))
                a.finish(); out.update(a.verdicts(f'{tag}, {theme}, {background}'))
    return out, {}, {}


def bean_images(cols, rows):
    """The picture: one at a time, sent only when its face or the colour behind it changes, gone before the screen is left, and never missed where a terminal cannot show it."""
    tag = f'bean images {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-images-{cols}-{rows}'))
    session = lambda **how: App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'), **how)
    ROUTE = [DOWN, ENTER, DOWN, DOWN, LEFT, DOWN, ENTER, LEFT, TAB, DOWN, BACKTAB, b'?', ESC, b'/', b'e', ESC]
    with session(ambiguous=1, images=True) as a:
        a.ready(); moods, was = [], a.P.sent
        ok('one picture on the first screen', a.P.sent == 1 and a.P.picture and a.st['speech']['mood'] == 'secret', a.P.picture)
        for k in ROUTE:
            look, n = (a.st['speech']['mood'], a.st['mode'] == 'columns'), a.P.sent
            a.key(k); moods.append((a.P.sent - n, (a.st['speech']['mood'], a.st['mode'] == 'columns') != look))
        ok('it is sent again when the face or the colour behind it changes, and only then', all(sent == changed for sent, changed in moods) and any(c for _, c in moods), moods)
        n = a.P.sent; a.key(LIGHT_REPLY); ok('and when the terminal turns light', a.P.sent == n + 1 and a.st['background'] == 'light', a.st)
        n, gone = a.P.sent, a.P.deleted; a.resize(cols + 10, rows); ok('a new size deletes it first, and draws it again', a.P.deleted > gone and a.P.sent > n and a.P.picture, (a.P.sent, a.P.deleted))
        a.resize(80, 24); ok('no picture on the notice', a.P.picture is None and not a.st['picture']); a.resize(cols, rows); ok('and it is back after it', a.P.picture is not None)
        n = a.P.sent; a.key(b'\x1b[6;40;20t'); ok('cells of another size give a picture of another size', a.P.sent == n + 1 and a.P.picture['keys']['s'] == str(18 * (3 * 40 // 16)), a.P.picture)
        a.finish(); out.update(a.verdicts(tag + ', shown'))
    screens = {}
    for name, how in (('shown', dict(ambiguous=1, images=True)), ('not shown', dict(ambiguous=1))):
        with session(**how) as a:
            a.ready(); seen = [a.text()]
            for k in ROUTE:
                seen.append(a.key(k).text())
            screens[name] = seen; ok(f'{name}: {"a picture" if how.get("images") else "no byte of one"}', (b'\x1b_Ga=' in a.raw) == bool(how.get('images'))); a.finish(); out.update(a.verdicts(f'{tag}, {name}'))
    ok('without images the words stay and nothing moves', screens['shown'] == screens['not shown'])
    with session(ambiguous=1) as a:  # some terminals answer only while they can be seen
        a.ready(); time.sleep(1.1); n = a.raw.count(ASK_IMAGES); a.key(b'\x1b[O'); quiet = a.raw.count(ASK_IMAGES) == n
        a.key(b'\x1b[I'); ok('it asks again once the window is looked at', quiet and a.raw.count(ASK_IMAGES) == n + 1)
        a.key(CELL_REPLY + IMAGES_REPLY + CURSOR_REPLY); ok('and shows the bean then', a.P.picture is not None and a.st['cell'] == {'w': 17, 'h': 34}, a.st['cell'])
        n = a.raw.count(ASK_IMAGES); time.sleep(1.1); a.key(b'\x1b[I'); ok('after that it does not ask any more', a.raw.count(ASK_IMAGES) == n)
        ok('and none of it was a key', a.st['page'] == 'all:' and a.st['sel'] == 'mac' and a.st['filter'] is None, a.st); a.finish(); out.update(a.verdicts(tag + ', late'))
    with session(ambiguous=1) as a:
        a.ready().key(IMAGES_REPLY); ok('without the size of a cell the terminal gets the height in rows', a.P.picture and a.P.picture['keys'].get('r') == '3', a.P.picture); a.finish(); out.update(a.verdicts(tag + ', size unknown'))
    for inside in ('TMUX', 'STY', 'ZELLIJ'):
        with session(ambiguous=1, env={inside: 'x'}) as a:
            a.ready().keys(b'\x1b[I', IMAGES_REPLY); ok(f'{inside}: no picture, whatever comes back', b'\x1b_G' not in a.raw and not a.st['images']); a.finish(); out.update(a.verdicts(f'{tag}, {inside}'))
    for how, k, sig in (('q', b'q', None), ('Ctrl+C', b'\x03', None), ('SIGTERM', None, signal.SIGTERM)):
        with session(ambiguous=1, images=True) as a:
            a.ready(); a.finish(k, sig); ok(f'{how}: the picture is deleted before the screen is left', a.P.picture is None and 0 < a.raw.rfind(b'\x1b_Ga=T') < a.raw.rfind(b'\x1b_Ga=d') < a.raw.rfind(b'\x1b[?1049l'))
    return out, {}, {}


def bean_stages(cols, rows):
    """Below the kinds of every tab, in both scopes: the words of the bean are always there, and its picture wherever the kinds leave it room."""
    tag = f'bean stages {cols}x{rows}'; out, ok = checks(tag); stages, full = {}, 7 if rows >= 30 else 6
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-stages-{cols}-{rows}'))
    for name, text in (('config/global_workflows/ship.md', 'Ship it.\n'), ('config/hooks.json', '{ "broken": '), ('antigravity-cli/settings.json', '{ "model": "Gemini Pro" }\n')):  # Antigravity has the most kinds then: 17 rows
        write(os.path.join(home, '.gemini', name), text)

    def stage(a):
        """1: words and picture. 2: words only. 3: words only, and the kinds scroll."""
        n = a.st['kindRows']; return 1 if n <= rows - 5 - full else 2 if n <= rows - 8 else 3

    def seen(a):
        """What there is on the screen: whether there is a picture, and whether the list of kinds says where you are in it."""
        return a.P.picture is not None, bool(a.st.get('kindPosition'))
    want = {1: (True, False), 2: (False, False), 3: (False, True)}
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'), ambiguous=1, images=True) as a:
        a.ready()
        for scope in ('global', 'repo'):
            a.home()
            if a.st['scope'] != scope:
                a.key(b'p')
            for t in [t['id'] for t in a.st['tabs']]:
                a.home().tab(t); n = stage(a); stages.setdefault(n, t); snapshot(a, f'stage-{n}-{scope}-{t}')
                ok(f'{scope}, {t}, {a.st["kindRows"]} rows: it is stage {n}', seen(a) == want[n], (seen(a), a.text()))
                ids = list(a.all_rows()); a.goto_first(); walked = [a.st['sel']]
                while a.key(DOWN).st['sel'] != walked[-1]:
                    walked.append(a.st['sel'])
                ok(f'{scope}, {t}: every kind can be reached', walked == ids and seen(a) == want[n], (walked, ids))
        ok('every stage this window can have was seen', set(stages) == ({1, 2, 3} if rows == MIN_SIZE[1] else {1}), stages)
        a.home().key(b'p') if a.st['scope'] == 'repo' else a.home()
        for n, t in sorted(stages.items()):
            name = f'stage {n}, {t}: '; a.home().tab(t)
            sent, gone = a.P.sent, a.P.deleted; a.key(b'?'); ok(name + 'the help has the picture', a.P.picture and a.P.sent == sent + 1 and a.P.deleted == gone + (n == 1), (a.P.sent - sent, a.P.deleted - gone))
            a.key(ESC); ok(name + 'and closing it leaves no picture that does not belong here', seen(a) == want[n] and a.P.deleted == gone + 1 + (n == 1), (seen(a), a.P.deleted - gone))
            sent, gone = a.P.sent, a.P.deleted; a.key(b't'); ok(name + 'another theme is another colour behind it', a.bean() == 'New colors! matcha, 2 of 2' and (a.P.sent - sent, a.P.deleted - gone) == ((1, 1) if n == 1 else (0, 0)), (a.bean(), a.P.sent - sent, a.P.deleted - gone)); a.key(b't')
            a.key(b'/'); ok(name + 'a search asks', a.bean() == 'Lost something? Names, tools and files all work.' and seen(a) == want[n], a.bean())
            a.type('zzzz'); ok(name + 'a search without a match says so', a.bean() == 'No luck. Hidden values are never searched.' and seen(a) == want[n], a.bean()); a.key(ESC)
            a.home(); a.open('cat:files').key(ENTER); ok(name + 'a file has the picture', a.st['mode'] == 'reader' and a.P.picture, a.st['page']); a.keys(LEFT, LEFT); a.home().tab(t); ok(name + 'and leaving it goes back', seen(a) == want[n], seen(a))
            a.resize(cols, 44); ok(name + 'a high window has the picture', a.P.picture and not a.st.get('kindPosition')); a.resize(80, 24); ok(name + 'the notice has none', a.P.picture is None); a.resize(cols, rows); ok(name + 'and back', seen(a) == want[n], seen(a))
            a.key(b'r').ready(); ok(name + 'r says that it is fresh', a.bean().startswith(('Fresh!', 'Almost fresh!')) and seen(a) == want[n], a.bean())
        code = a.finish(); ok('no picture is left at the end', code == 0 and a.P.picture is None, code); out.update(a.verdicts(tag))
    global EXPECTED_CODEX_CALLS
    EXPECTED_CODEX_CALLS += len(stages)  # one r for each stage. A number, not what was counted, so that any other call still fails the invariants
    return out, {}, {}


def footer_keys(cols, rows):
    """Every key the footer names does something, on every kind of screen. None of them is dead."""
    tag = f'footer {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-footer-{cols}-{rows}'))
    BYTES = {'→': [RIGHT], '←': [LEFT], '↑↓': [DOWN, UP], 'Enter': [ENTER], 'Esc': [ESC], 'Tab': [TAB], '/': [b'/'], 'p': [b'p'], 't': [b't'], '?': [b'?'], 'f': [b'f'], 'o': [b'o'], 'd': [b'd'], 'y': [b'y'], 'u': [b'u']}
    WAYS = {
        'the first column': [], 'an item of the first column without a list': [TAB], 'a list': [DOWN, ENTER], 'something that can be fixed': ['cat:skills', 'find:shortcut'], 'a long list': ['cat:files'], 'the memory of one tool': ['cat:memory', 'memory:codex'],
        'a file': ['cat:files', 'file:~/.claude/CLAUDE.md'], 'typing a search': [b'/', b'e'], 'a finished search': [b'/', b'e', ENTER], 'the keys': [b'?'], 'a preview': ['cat:skills', 'find:shortcut', b'f'], 'after a fix': ['cat:skills', 'find:shortcut', b'f', ENTER], 'a skill': ['cat:skills', 'skill:~/.agents/skills/auto-one'], 'turning a skill off': ['cat:skills', 'skill:~/.agents/skills/manual-1', b'o'], 'deleting a skill': ['cat:skills', 'skill:~/.agents/skills/auto-one', b'd']}
    write(os.path.join(home, '.claude/commands/manual-1.md'), 'x\n')  # so that o shows a preview for this one
    before = contents(home)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'), ambiguous=1) as a:
        def go(way):
            for step in way:
                if isinstance(step, bytes):
                    a.ready().key(step)
                else:
                    a.ready().goto(step)
                    if step.startswith('cat:') or step.startswith(('memory:', 'file:')):
                        a.key(ENTER)
        def reset():
            while a.st['phase'] != 'idle':
                a.ready().key(ESC)
            a.ready().home()
        a.ready()
        for name, way in WAYS.items():
            reset(); go(way); a.ready(); keys, dead = [k['key'] for k in a.st['foot']], []
            for k in keys:
                if k in ('q', 'Type'):
                    continue
                reset()
                if name == 'after a fix' and 'u undo' in a.keys_shown():
                    a.key(b'u').ready().key(ENTER).ready().key(ESC); reset()
                go(way); a.ready(); was, moved = a.text() + a.st['theme'], False
                for b in BYTES[k]:
                    a.key(b); moved = moved or a.text() + a.st['theme'] != was
                if not moved:
                    dead.append(k)
                a.ready()
                if k == 'o' and a.st['phase'] == 'idle':  # it has turned the skill off already
                    dead += [] if a.bean().startswith('Turned off.') else ['o, at once']; a.key(b'u').ready().goto_first()  # a skill that is off leaves the list of what fills the chat memory, and the next one was selected
                if a.st['phase'] == 'result' and k in ('Enter', 'y') and 'u' in [x['key'] for x in a.st['foot']]:
                    a.key(b'u').ready()
                while a.st['phase'] != 'idle':
                    a.key(ESC).ready()
                if a.st['theme'] != 'gray':
                    a.key(b't')
                if a.st['scope'] != 'global':
                    a.key(b'p')
            ok(f'{name}: {", ".join(keys)} all work', not dead and len(keys) > 1, dead)
        ok('q quits', a.finish() == 0); out.update(a.verdicts(tag))
    theme = os.path.join(home, '.config/mamemop')  # what t saves
    left = {p for p, v in contents(home).items() if before.get(p) != v and not p.startswith(theme)} | set(before) - set(contents(home)); ok('and everything was undone', not left, left)
    return out, {}, {}


def nothing_lost(cols, rows):
    """In the smallest window every item still says why it is worth a look, what is known, and what you can do."""
    tag = f'nothing lost {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-lost-{cols}-{rows}'))
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app')) as a:
        a.ready(); seen, short = 0, []
        for tab in [t['id'] for t in a.st['tabs']]:
            a.home().tab(tab)
            for id_ in a.all_rows():
                a.goto_first().goto(id_)
                if '→ column' not in a.keys_shown():
                    seen += 1; short += [id_] if a.st.get('lost') else []; continue
                a.key(ENTER); last = None
                while a.st['sel'] != last:
                    last = a.st['sel']; seen += 1; t = a.pane()
                    row = next((l for l in a.st['list'] if l['on']), None)
                    if a.st.get('lost') or row and row['mark'] == 'attention' and not any(i['name'] == 'attention' and i['x'] == a.st['detail']['x'] + 3 for i in a.st['icons']) or row and row['id'].startswith('find:') and row['id'] != 'find:broken' and not re.search('What you can do|f fix|Enter open', t + ' '.join(a.keys_shown())):
                        short.append((a.st['page'], last, t[:200]))
                    a.key(DOWN)
                a.key(LEFT)
        ok(f'{seen} items are all there', seen > 60 and not short, short)
        for id_, says in (('find:secret:SOME_TOKEN', ['in plain text', 'Any program that reads this file', 'Where', '~/.claude/settings.json', 'What you can do', 'environment variable']), ('find:changes', ['Only on this Mac', 'this work is gone', 'aged']), ('find:hook:herdr', ['herdr is not installed anymore', 'What it added is still here'])):
            a.find(id_); ok(f'{id_} says all of it', all(a.says(x) for x in says), a.right())
        a.home().open('cat:mcp').goto('mcp:~/projects/app/.mcp.json#home-tool'); t = a.pane(); snapshot(a, 'smallest-key')
        ok('a key in a server with more than one place: what you can do is there', 'What you can do' in t and 'environment variable' in t and not a.st.get('lost'), a.text())
        a.goto_first().goto('mcp:~/.claude.json#home-tool'); snapshot(a, 'smallest-places'); ok('the first of its places is always whole', a.says('Set up in') and a.says('.claude.json, all projects'), a.text())
        a.finish(); out.update(a.verdicts(tag))
    return out, {}, {}


# ───────────────────────── a HOME full of made-up secrets ─────────────────────────
MARKER = 'PLAINVISIBLE' + 'WXYZ' * 40  # an ordinary long word: proves that wrapped text is found in the stream


def _build_mock(root):
    rng, secrets = random.Random(20261223), {}

    def c(label, prefix=''):
        secrets[label] = ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32))
        return prefix + secrets[label]
    home, tmp = os.path.join(root, 'home'), os.path.join(root, 'tmp')
    f = lambda rel, text, mode=0o644: write(os.path.join(home, rel), text, mode)
    J = lambda v: json.dumps(v, indent=2)
    hook = lambda cmd: [{'hooks': [{'type': 'command', 'command': cmd}]}]
    f('.claude/settings.json', J({
        'skillOverrides': {'manual2': 'off'}, 'model': 'opus', 'apiKeyHelper': f'echo {c("settings apiKeyHelper")}',
        'env': {'OPENCODE_API_KEY': c('settings env key'), 'SOME_TOKEN': c('settings env token', 'sk-ant-api03-'), 'PLAIN_NAME': c('settings env plain name')},
        'permissions': {'allow': [f'Bash(X_SECRET={c("settings permission")} ./deploy.sh)']},
        'mcpServers': {'m': {'url': f'https://u:{c("settings url")}@example.com', 'headers': {'X-Custom': c('settings header')}, 'args': ['--api-key', c('settings args')]}},
        'hooks': {'SessionStart': hook(f'HOOK_API_KEY={c("claude hook env prefix")} {home}/.claude/start-hook.sh --token {c("claude hook flag")}'),
                  'PreToolUse': hook(f'AUTH_TOKEN={c("claude hook without script")}'),
                  'SessionEnd': hook(f'"/Applications/Acme Helper.app/Contents/Resources/bye.sh" --token {c("claude hook app bundle")}'),
                  'Stop': hook(f'curl -H "Authorization: Bearer {c("claude hook header")}" https://me:{c("claude hook url")}@example.com/stop.sh?token={c("claude hook query")}')},
        'enabledPlugins': {'offplugin@market': False, 'onplugin@market': True}}))
    f('.claude/settings.local.json', J({'env': {'LOCAL': c('local settings env')}, 'hooks': {'Notification': hook(f'node notify.js --password={c("local hook flag")}')}}))
    f('.claude/.credentials.json', J({'claudeAiOauth': {'accessToken': c('claude credentials'), 'refreshToken': c('claude refresh')}}))
    f('.claude/CLAUDE.md', f'# Notes\n\npassword: {c("claude md password")}\nghp token {c("claude md github", "ghp_")}\n' + 'plain line\n' * 80 + f'API_KEY={c("claude md last line")}\n')
    f('.codex/auth.json', J({'OPENAI_API_KEY': c('codex auth key'), 'tokens': {'id_token': c('codex auth token')}}))
    f('.codex/AGENTS.md', f'Use `--api-key {c("codex agents md")}`.\n')
    f('.codex/config.toml', f'''model = "gpt"
api_token = "{c('toml top level')}"
[mcp_servers.local]
command = "/usr/bin/run --api-key {c('toml mcp command')}"
args = ["--token", "{c('toml args')}"]
env = {{ PLAIN = "{c('toml inline env')}" }}
[mcp_servers.remote]
url = "https://user:{c('toml url password')}@mcp.example.com/sse?api_key={c('toml url query')}"
[mcp_servers.remote.http_headers]
X-Custom = "{c('toml header')}"
[mcp_servers.remote.env]
PLAIN_NAME = "{c('toml env')}"
CERT = """
{c('toml multi-line')}
"""
[plugins."codexoff@market"]
enabled = false
[projects."/no/such/folder/one"]
trust_level = "trusted"
[projects."/no/such/folder/two"]
trust_level = "trusted"
''')
    f('.codex/hooks.json', J({'hooks': {'SessionStart': hook(f'/bin/sh {home}/.codex/run.sh --secret {c("codex hook flag")}'), 'Stop': hook(f'GH_TOKEN={c("codex hook env")} notify')}}))
    f('.codex/herdr-helper.sh', f'#!/bin/sh\nexport HERDR_TOKEN="{c("script export")}"\ncurl -u me:{c("script basic auth")} https://example.com\n-----BEGIN RSA PRIVATE KEY-----\n{c("script private key")}\n-----END RSA PRIVATE KEY-----\n')
    f('.pi/agent/auth.json', J({'opencode-go': {'type': 'api_key', 'key': c('pi auth')}}))
    f('.pi/agent/extensions/ext.ts', f'const apiKey: string = "{c("pi extension literal")}"\nconst token = process.env.X_TOKEN ?? "{c("pi extension fallback")}"\n')
    os.symlink('../auth.json', os.path.join(home, '.pi/agent/extensions/innocent.json'))
    f('.config/opencode/plugins/plug.js', f'const init = {{\n  headers: {{\n    "X-Custom": "{c("opencode plugin header")}",\n  }},\n}}\n')
    f('.pi/agent/extensions/broken.json', f'{{ "roles": {{ "note": "{c("broken json")}" }}, oops {c("broken json bare")}')
    f('.orca/state.json', '{}')  # an app known only from its folder
    f('.mytool/api-key.enc', c('encrypted key'))
    os.symlink('../../../.mytool/api-key.enc', os.path.join(home, '.pi/agent/extensions/linked.enc'))
    f('.agents/.skill-lock.json', J({'skills': {'demo': {'source': f'https://x-access-token:{c("skill source url")}@github.com/a/b', 'installedAt': '2026-12-01T00:00:00Z'}}}))
    f('.gemini/GEMINI.md', f'eyJhbGciOiJIUzI1NiJ9.{c("jwt body")}.{c("jwt signature")}\n')
    f('.agents/skills/demo/SKILL.md', f'---\nname: demo\ndescription: 日本語の説明。 Run with DEMO_API_KEY={c("skill description")} or --token {c("skill description flag")}.\ndisable-model-invocation: true\n---\n# 見出し\n\nMarker: see {MARKER} here\n'
      + f'token: {c("skill body")}\nBearer {c("skill bearer")}\n{c("skill openai key", "sk-proj-")}\n' + '本文です。\n' * 60 + f'last_password = "{c("skill last line")}"\n')
    for i, n in enumerate(('manual-0', 'manual-1', 'manual2')):  # only two names start with a word and a sign: three would be a group, and those have a HOME of their own in skill_groups
        f(f'.agents/skills/{n}/SKILL.md', f'---\nname: {n}\ndescription: Manual skill {i}.\ndisable-model-invocation: true\n---\nBody.\n')
    f('.agents/skills/auto-one/SKILL.md', '---\nname: auto-one\ndescription: Automatic.\n---\nBody.\n')
    os.makedirs(os.path.join(home, '.claude/skills'))
    for n in ('auto-one', 'manual-1'):
        os.symlink(f'../../.agents/skills/{n}', os.path.join(home, '.claude/skills', n))
    f('.claude.json', J({
        'numStartups': 3, 'projects': {os.path.join(home, 'recorded/by-claude'): {'history': [c('claude.json project history')]}}, 'machineNote': c('claude.json plain field'), 'customApiKeyResponses': {'approved': [c('claude.json approved key')]},
        'oauthAccount': {'emailAddress': c('claude.json oauth email'), 'accountUuid': c('claude.json oauth id')}, 'primaryApiKey': c('claude.json api key'),
        'skillUsage': {'pack:manual-0': {'usageCount': 5, 'lastUsedAt': int(time.time() * 1000) - 2 * 86400_000}, 'nobody': {'usageCount': 1, 'note': c('claude.json skill usage')}},
        'mcpServers': {'home-web': {'type': 'http', 'url': f'https://me:{c("claude.json url login")}@mcp.example.com/{c("claude.json url path")}/mcp?key={c("claude.json url query")}', 'headers': {'X-Custom': c('claude.json header')}},
                       'home-tool': {'command': f'run --token {c("claude.json command")}', 'args': ['--api-key', c('claude.json args')], 'env': {'HOME_TOOL_KEY': c('claude.json env'), 'PLAIN': c('claude.json plain env')}}},
        'padding': ['x' * 100] * 3000}))  # as big as the real one: over the preview limit
    p = 'projects/app/'
    f(p + '.mcp.json', J({'mcpServers': {'repo-web': {'url': f'https://mcp.example.com/s/{c("repo mcp url path")}/sse', 'headers': {'Authorization': f'Bearer {c("repo mcp header")}'}}, 'home-tool': {'command': 'npx', 'args': ['-y', 'server', f'--token={c("repo mcp args")}'], 'env': {'REPO_TOOL_KEY': c('repo mcp env')}}}}))
    f(p + '.claude/settings.json', J({'env': {'SHARED_API_KEY': c('repo settings env')}, 'hooks': {'Stop': hook(f'TOKEN={c("repo hook env")} ./done.sh --secret {c("repo hook flag")}')}, 'enabledPlugins': {'repoplugin@market': True}, 'mcpServers': {'repo-settings': {'command': 'x', 'env': {'A': c('repo settings mcp env')}}}}))
    f(p + '.claude/settings.local.json', J({'env': {'LOCAL_TOKEN': c('repo local env'), 'PLAIN': c('repo local plain env')}, 'permissions': {'allow': [f'Bash(API_KEY={c("repo local permission")} ./x)']}, 'hooks': {'PreToolUse': hook(f'node herdr-hook.js --password {c("repo local hook")}')}, 'disabledMcpjsonServers': ['home-tool']}))
    f(p + 'CLAUDE.md', f'Use password: {c("repo claude md")}\n')
    f(p + '.codex/config.toml', f'[mcp_servers.repo-codex]\nurl = "https://x/?token={c("repo codex url")}"\n[mcp_servers.repo-codex.env]\nA = "{c("repo codex env")}"\n')
    f(p + '.claude/skills/app-skill/SKILL.md', f'---\nname: app-skill\ndescription: Only for this app. API_KEY={c("repo skill description")}\n---\npassword: {c("repo skill body")}\n')
    # skills that live elsewhere and are linked in: one per way of finding out where a skill came from
    skill = lambda d, n: (f(f'{d}/SKILL.md', f'---\nname: {n}\ndescription: Linked skill {n}.\n---\nBody.\n'), os.symlink(os.path.join(home, d), os.path.join(home, '.claude/skills', n)))
    f('tools/pack/package.json', J({'name': '@acme/pack', 'version': '1.2.0', 'repository': f'https://me:{c("package url")}@example.com/pack.git', 'config': {'api_key': c('package config')}}))
    skill('tools/pack/skills/from-package', 'from-package')
    skill('tools/checkout/skills/from-git', 'from-git')
    skill('tools/loose/nowhere', 'nowhere')
    f('.codex/plain.sh', f'#!/bin/sh\nexport PLAIN_TOKEN={c("plain script export")}\n')
    os.symlink(f'/no/such/skill?token={c("broken link target")}', os.path.join(home, '.claude/skills/ghost'))
    git = lambda d, *a: subprocess.run(['git', '-C', d, '-c', 'user.name=t', '-c', 'user.email=t@example.com', *a], check=True, capture_output=True, env=dict(CLEAN_ENV, HOME=home, GIT_CONFIG_GLOBAL='/dev/null'))
    checkout = os.path.join(home, 'tools/checkout')
    git(checkout, 'init', '-q', '-b', 'main'); git(checkout, 'remote', 'add', 'origin', f'https://me:{c("skill remote login")}@github.com/acme/checkout.git?token={c("skill remote query")}')
    for d in ('recorded/by-claude', 'elsewhere/by-env'):  # outside every standard folder
        os.makedirs(os.path.join(home, d)); git(os.path.join(home, d), 'init', '-q', '-b', 'main')
    repo = os.path.join(home, 'projects/app')
    f('projects/app/a.txt', 'one\n')
    git(repo, 'init', '-q', '-b', 'main'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'x')
    git(repo, 'remote', 'add', 'origin', f'https://t:{c("git remote")}@example.com/a.git')
    git(repo, 'worktree', 'add', '-q', '-b', 'feature/日本語', os.path.join(home, 'projects/app-feature'))
    f('projects/app/a.txt', f'API_KEY={c("changed file")}\n')

    # one repository for every way work can be online or not
    def make(name, commits=1, push=True):
        d = os.path.join(home, 'projects', name)
        os.makedirs(d); git(d, 'init', '-q', '-b', 'main')
        for i in range(commits):
            git(d, 'commit', '-q', '--allow-empty', '-m', str(i))
        if push:
            bare = os.path.join(root, name + '.git')
            subprocess.run(['git', 'init', '-q', '--bare', bare], check=True, env=dict(CLEAN_ENV, HOME=home))
            git(d, 'remote', 'add', 'origin', bare); git(d, 'push', '-q', '-u', 'origin', 'main')
        return d
    make('synced'); make('solo', 3, push=False); make('playground', 9, push=False); make('empty', 0, push=False)
    side = make('side')
    git(side, 'checkout', '-q', '-b', 'idea'); [git(side, 'commit', '-q', '--allow-empty', '-m', 'x') for _ in range(2)]; git(side, 'checkout', '-q', 'main')
    old = time.time() - 4 * 86400
    aged = make('aged', 0, push=False)
    for i in range(2):
        subprocess.run(['git', '-C', aged, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-q', '--allow-empty', '-m', 'x'], check=True, env=dict(CLEAN_ENV, HOME=home, GIT_COMMITTER_DATE=f'{int(old)} +0000'))
        if i == 0:
            subprocess.run(['git', 'init', '-q', '--bare', os.path.join(root, 'aged.git')], check=True, env=dict(CLEAN_ENV, HOME=home))
            git(aged, 'remote', 'add', 'origin', os.path.join(root, 'aged.git')); git(aged, 'push', '-q', '-u', 'origin', 'main')
    os.path.exists(os.path.join(aged, '.git/index')) and os.utime(os.path.join(aged, '.git/index'), (old, old))
    local = make('follows')  # a branch that follows a local branch, not one online
    git(local, 'worktree', 'add', '-q', '--track', '-b', 'topic', os.path.join(home, 'projects/follows-topic'), 'main')
    git(os.path.join(home, 'projects/follows-topic'), 'commit', '-q', '--allow-empty', '-m', 'x'); git(local, 'merge', '-q', '--ff-only', 'topic'); git(local, 'reset', '-q', '--soft', 'HEAD~1')
    git(os.path.join(home, 'projects/follows-topic'), 'branch', '-q', '-f', 'base', 'topic'); git(os.path.join(home, 'projects/follows-topic'), 'branch', '-q', '-u', 'base')
    broken = make('broken')
    write(os.path.join(broken, '.git/index'), 'not an index')
    cache = os.path.join(tmp, 'mamemop-cache')
    write(os.path.join(cache, 'codex-native.json'), json.dumps({'checkedAt': int(time.time() * 1000), 'skills': ['auto-one', 'demo', 'manual-0', 'manual-1']}))
    write(os.path.join(cache, 'ask.json'), json.dumps({'Claude Code': {'at': '2026-12-23', 'skills': ['auto-one']}}))
    write(os.path.join(cache, 'usage.json'), json.dumps({'demo': 4}))
    return home, tmp, secrets


MOCK_TEMPLATE = None
MOCK_SECRETS = None


def _mock_template():
    """Build the mock fixture tree once per process and reuse it as a read-only template."""
    global MOCK_TEMPLATE, MOCK_SECRETS
    if MOCK_TEMPLATE is None:
        root = tempfile.mkdtemp(prefix='mock-template-', dir=TMP)
        atexit.register(shutil.rmtree, root, True)
        _, _, secrets = _build_mock(root)
        MOCK_TEMPLATE, MOCK_SECRETS = root, secrets
    return MOCK_TEMPLATE, MOCK_SECRETS


def build_mock(root):
    """Clone the cached mock template into root, relocating the template paths embedded in it."""
    template, secrets = _mock_template()
    if os.path.exists(root):
        raise RuntimeError(f'build_mock root already exists: {root}')
    shutil.copytree(template, root, symlinks=True)
    src, dst = template.encode(), root.encode()
    for d, dirs, files in os.walk(root):
        for n in dirs:
            p = os.path.join(d, n)
            if os.path.islink(p):
                target = os.readlink(p)
                if template in target:
                    os.unlink(p)
                    os.symlink(target.replace(template, root), p)
        for n in files:
            p = os.path.join(d, n)
            if os.path.islink(p):
                target = os.readlink(p)
                if template in target:
                    os.unlink(p)
                    os.symlink(target.replace(template, root), p)
                continue
            with open(p, 'rb') as f:
                data = f.read()
            if src in data:
                st = os.stat(p)
                with open(p, 'wb') as f:
                    f.write(data.replace(src, dst))
                os.utime(p, ns=(st.st_atime_ns, st.st_mtime_ns))
    return os.path.join(root, 'home'), os.path.join(root, 'tmp'), dict(secrets)


def fingerprint(root):
    out = {}
    for d, dirs, files in os.walk(root):
        for n in dirs + files:
            p = os.path.join(d, n)
            st = os.lstat(p)
            out[p] = (st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_ino)
        st = os.lstat(d)
        out[d] = (st.st_mode, st.st_mtime_ns, st.st_ctime_ns)
    return out


def read_all(a):
    """From where a file is open to its last line."""
    for _ in range(200):
        was = a.st['scroll']; a.key(PGDN)
        if a.st['scroll'] == was:
            return


def walk_list(a, pages):
    """Every row of the list that is open, every file it reads to its last line, and every list below it: {page: [ids]}."""
    page, last = a.st['page'], None
    if page in pages:
        return pages
    pages[page] = []
    a.goto_first()
    while a.st['sel'] != last:
        last = a.st['sel']; pages[page].append(last)
        opens, reads, back = 'Enter open' in a.keys_shown(), 'Enter read' in a.keys_shown(), (a.st['tab'], a.st['kind'], a.st['filter'])
        a.key(ENTER)
        if (a.st['page'] != page) != (opens or reads) or (a.st['mode'] == 'reader') != reads:
            raise RuntimeError(f'Enter on {last} of {page} did not do what the footer says: {a.st["page"]}')
        if reads:
            if a.st['page'] not in pages:
                pages[a.st['page']] = []; read_all(a)
            a.key(LEFT)
        elif opens and a.st['page'].startswith(page + '/'):
            walk_list(a, pages); a.key(LEFT)
        elif opens:  # it led to a list that is somewhere else
            a.column()
            while a.st['tab'] != back[0]:
                a.key(BACKTAB)
            if back[2] is not None:
                a.goto_first().type('/' + back[2]).key(ENTER)
            else:
                a.goto_first().goto(next(k['id'] for k in a.st['kinds'] if k['key'] == back[1])).key(ENTER)
            a.goto_first().goto(last)
        if (a.st['page'], a.st['sel']) != (page, last):
            raise RuntimeError(f'going back from below {page} landed on {a.st["page"]} {a.st["sel"]}, not {last}')
        a.key(DOWN)
    return pages


def walk(a, pages):
    """The same for every kind of the tab that is open."""
    page, last = a.column().st['page'], None
    pages[page] = []
    a.goto_first()
    while a.st['sel'] != last:
        last = a.st['sel']; pages[page].append(last)
        opens, reads = '→ column' in a.keys_shown() or 'Right column' in a.keys_shown(), 'Enter read' in a.keys_shown()
        a.key(ENTER)
        if (a.st['page'] != page) != (opens or reads) or (a.st['mode'] == 'reader') != reads:
            raise RuntimeError(f'Enter on {last} of {page} did not do what the footer says: {a.st["page"]}')
        if reads:
            pages.setdefault(a.st['page'], []); read_all(a)
        elif opens:
            walk_list(a, pages)
        a.key(LEFT)
        if (a.st['page'], a.st['sel']) != (page, last):
            raise RuntimeError(f'going back from below {page} landed on {a.st["page"]} {a.st["sel"]}, not {last}')
        a.key(DOWN)
    return pages


def mock_walk(cols, rows):
    """Open every page and every file that can be reached, from every tab, in both scopes."""
    tag = f'mock HOME {cols}x{rows}'
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-{cols}'))
    before = fingerprint(home)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app')) as a:
        a.ready(); tabs, seen = [t['id'] for t in a.st['tabs']], []
        for _ in ('all of this Mac', 'this project'):
            pages = {}
            for t in tabs:
                a.home().tab(t); walk(a, pages)
            for q in ('e', 'mcp'):  # nearly everything
                a.home().type('/' + q).key(ENTER); walk_list(a, pages); pages.pop('all:?'); a.key(ESC)
            seen.append(pages); a.home().key(b'p')
        everything, code, (all_, repo) = '\n'.join(a.screens), a.finish(), seen
        out = a.verdicts(tag); say = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v else "  " + str(why)[:900]}', bool(v))
        files, sels = {p.split('#')[0] for p in all_ if p.startswith('file:')}, {s for l in all_.values() for s in l}
        want = {'all:', *('all:' + c for c in CATEGORIES), *(f'{t}:' for t in TOOLS), *(f'{t}:skills' for t in TOOLS)}
        say(f'opened {len(all_)} pages and files, {len(sels)} different rows, every category and every tool', code == 0 and want <= set(all_), want - set(all_))
        kinds = {s.split(':')[1] for s in sels if s.startswith('find:')}
        say('findings of 4 kinds, and only those', kinds == {'secret', 'changes', 'hook', 'shortcut'}, kinds)
        listed = ['.claude/settings.json', '.claude/settings.local.json', '.claude/CLAUDE.md', '.codex/config.toml', '.codex/hooks.json', '.codex/AGENTS.md', '.codex/herdr-helper.sh', '.codex/plain.sh', '.agents/.skill-lock.json', '.pi/agent/extensions/broken.json',
                  '.gemini/GEMINI.md', '.agents/skills/demo/SKILL.md', '.pi/agent/extensions/ext.ts', '.pi/agent/extensions/innocent.json', '.config/opencode/plugins/plug.js']
        missing = [p for p in listed if f'file:~/{p}' not in files]
        say('every file that holds a secret and can be listed was read to its last line', not missing, missing)
        say('names stay readable and values say <REDACTED>', '"OPENCODE_API_KEY": "<REDACTED>"' in everything)
        own = {f'file:~/projects/app/{p}' for p in ('.mcp.json', '.claude/settings.json', '.claude/settings.local.json', 'CLAUDE.md', '.codex/config.toml', '.claude/skills/app-skill/SKILL.md')}
        say(f'this project opened {len(repo)} pages and files, with every file of the project', own <= {p.split('#')[0] for p in repo}, own - set(repo))
        say('the part of ~/.claude.json that lists services was read, and nothing else of it', 'file:~/.claude.json#mcpServers' in all_ and 'file:~/.claude.json' not in all_ and '"home-web"' in everything and not re.search('numStartups|machineNote|oauthAccount|skillUsage', everything))
        stray = sorted({s for l in repo.values() for s in l if s.startswith('find:') and s not in ('find:changes', 'find:hook:herdr') and 'projects/app' not in s})
        say('this project has only its own findings', not stray, stray)
        say('linked credential files are refused', all(any(p == f'file:~/.pi/agent/extensions/{n}' and 'never opened here' in t for t, (p, _) in a.screens.items()) for n in ('innocent.json', 'linked.enc')))
        say('0 banned words outside files', not (bad := sorted({(p, b.pattern) for t, (p, _) in a.screens.items() if not p.startswith('file:') for b in BANNED if b.search(t)})), bad)
        say('the detector works (a wrapped ordinary word is found, a planted secret too)', MARKER in flatten(a.raw) and bool(leaked(secrets, a.raw + list(secrets.values())[0][9:15].encode())))
        say('0 changes under HOME, including .git', fingerprint(home) == before)
        grams = sum(len(v) - WINDOW + 1 for v in secrets.values())
        return out, {}, {}, {'secrets': len(secrets), 'grams': grams, 'bytes': len(a.raw), 'frames': a.P.frames}


def mock_upgrades(cols, rows):
    """Worktrees, where skills come from, apps, and what a search may not find."""
    tag = f'mock project {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-up-{cols}'))
    app, before = os.path.join(home, 'projects/app'), fingerprint(home)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        a.ready().open('cat:worktrees'); got = a.all_rows(); snapshot(a, 'worktrees'); order = [i.split('/')[-1] for i in got]
        ok('worktrees are grouped by where the work is', a.heads() == ['Only on this Mac', 'Synced online', 'Empty projects', 'Could not check'] or rows < 40, a.heads())
        for n, want in {'solo': 'no online copy · 3 commits', 'side': '2 not sent · today', 'aged': '1 not sent · 4d ago', 'app': '1 not sent · 1 unsaved', 'playground': 'no online copy · 9 commits', 'follows-topic': '1 not sent · today', 'synced': 'synced · today', 'empty': 'nothing saved yet', 'by-claude': 'nothing saved yet', 'broken': ''}.items():
            id_ = next(i for i in got if i.endswith('/' + n)); t = a.goto_first().goto(id_).pane()
            ok(f'worktree "{n}" says "{want}"', got[id_][1] == want and ('this work is gone' in t) == (got[id_][2] == 'attention') == (n not in ('synced', 'empty', 'by-claude', 'broken')), (got[id_], t))
        ok('every folder is listed once, and none from outside the folders searched', len(order) == len(set(order)) == 12 and 'by-env' not in order, order)
        ok('real projects come before throwaway ones, synced ones after', order.index('app') < order.index('playground') < order.index('synced') and order.index('solo') < order.index('playground'), order)
        ok('a folder Git cannot read is never called safe', 'could not check' in a.goto_first().goto('wt:~/projects/broken').pane(), a.pane())
        a.home(); ok('the finding counts projects, not folders, and leaves out empty ones', a.find('find:changes').rows()['find:changes'][:2] == ('Work only on this Mac', 'Git, 6 projects') and a.says('Work in 6 projects exists only here'), a.text())
        a.home().open('cat:skills')
        for n, want in (('.agents/skills/demo', 'Source skills command ('), ('tools/pack/skills/from-package', 'Source package (@acme/pack@1.2.0)'), ('tools/checkout/skills/from-git', 'Source Git (https://github.com/acme/checkout.git)'), ('projects/app/.claude/skills/app-skill', 'Scope This project (app)'), ('.agents/skills/manual-0', 'Used 5 times, last 2 days ago'), ('.agents/skills/manual-1', 'Starts only when you ask (Codex loads it in every chat)')):
            a.goto_first().goto('skill:~/' + n); ok(f'{n} says "{want}"', a.says(want), a.pane())
        a.goto_first().goto('skill:~/tools/loose/nowhere'); ok('where nobody knows the source, nothing is said about it', 'Source' not in a.pane(), a.pane())
        a.goto_first().goto('skill:~/.agents/skills/auto-one'); ok('nor of one that was added by hand', 'Source' not in a.pane() and 'added directly' not in a.pane(), a.pane())
        a.home().open('cat:apps').goto('app:Orca'); ok('an app with a folder shows it', a.says('Folder ~/.orca') and not a.st['list'][0]['mark'], a.pane())
        a.goto('app:Acme Helper'); ok('an app that is gone says so, and what it left', a.says('Acme Helper is not installed anymore') and a.says('bye.sh Claude Code hook') and a.rows()['app:Acme Helper'][1:] == ('not installed leftover', 'attention'), a.pane())
        a.key(ENTER); ok('and Enter leads to it', a.st['page'] == 'all:hooks' and ':bye.sh:' in a.st['sel'], a.st); a.home()
        a.key(b'p').open('cat:mcp'); ok('MCP Servers of this project, one of them off', a.st['items'] == 4 and a.all_rows()['mcp:~/projects/app/.mcp.json#home-tool'][1].startswith('off'), a.text())
        a.finish(); out.update(a.verdicts(tag))
    with App(cols, rows, home=home, tmpdir=tmp, secrets={}, cwd=TMP) as a:  # typed secrets are on screen here, so only matches count
        a.ready(); found = []
        for label, s in secrets.items():
            a.type('/' + s[:7])
            if a.st['items']:
                found.append(label)
            a.key(ESC)
        ok(f'searching for the start of any of {len(secrets)} hidden values finds nothing', not found, found)
        a.goto_first().key(b'p'); ok('outside a Git project it says "This folder"', f'This folder: {os.path.basename(TMP)}' in a.text(), a.text())
        a.finish()
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, env={'MAMEMOP_REPO_ROOTS': f'/no/such/folder:~/elsewhere:{home}/projects'}) as a:
        a.ready().open('cat:worktrees').goto('wt:~/elsewhere/by-env'); ok('MAMEMOP_REPO_ROOTS adds folders and lists nothing twice', a.st['items'] == 13, a.text()); a.finish()
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=home) as a:
        a.ready().key(b'p').open('cat:files'); ok('started in the home folder, global files are not claimed by a project', a.st['items'] == 0 and a.says('None in this project.'), a.text()); a.finish()
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app-feature')) as a:
        a.ready().key(b'p'); ok('a linked worktree belongs to its main project', 'This project: app' in a.text())
        a.open('cat:worktrees'); ok('and shows all folders of it', a.st['items'] == 2); a.finish()
    ok('0 changes under HOME, including .git', fingerprint(home) == before)
    return out, {}, {}


def linked_skills(cols, rows):
    """Skills of one tool: on, off, and not there. The same on disk as on the screen."""
    tag = f'linked skills {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-linked-{cols}'))
    session = lambda: App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'))
    shared, claude = ['auto-one', 'demo', 'manual-0', 'manual-1', 'manual2'], ['app-skill', 'auto-one', 'from-git', 'from-package', 'manual-1', 'nowhere']

    def groups(a, tool):
        """{group: names} of the page Skills of one tool."""
        a.home().tab(tool).open(f'cap:{tool}/skills'); rows_, name = a.all_rows(), TOOLS[tool]; got, state = {'on': [], 'off': [], 'not': []}, a.all_rows(a.states_)
        for id_, (n, says, mark) in rows_.items():
            if not id_.startswith('find:'):
                got[state[id_] or 'not'].append(n)
        heads = [h for h in (f'On in {name}', f'Off in {name}', f'Not in {name}') if a.says(h) or h in '\n'.join(t for t, (p, _) in a.screens.items() if p == f'{tool}:skills')]
        return {k: sorted(v) for k, v in got.items()}, heads

    with session() as a:
        a.ready().open('cat:skills'); all_ = a.all_rows()
        ok('Skills on All is one flat list, with the number of tools, and what is broken on top', a.heads() == [] and list(all_)[0].startswith('find:shortcut') and {n: t for i, (n, t, _) in all_.items() if i.startswith('skill:')} == {'app-skill': '2 tools', 'auto-one': '5 tools', 'demo': '4 tools', 'from-git': '2 tools', 'nowhere': '2 tools', 'from-package': '2 tools', 'manual-0': '4 tools', 'manual-1': '5 tools', 'manual2': '4 tools'}, all_)
        a.goto_first().goto('skill:~/.agents/skills/manual2')
        ok('and the badges beside it, with what is off in words', a.says('[Claude Code: off]') and len(a.st['badges']) == 4, a.pane()); snapshot(a, 'linked-badges')
        for tool, want in (('claude-code', {'on': claude, 'off': ['manual2'], 'not': ['demo', 'manual-0']}), ('codex', {'on': shared, 'off': [], 'not': sorted({*claude} - {*shared})}), ('pi', {'on': shared, 'off': [], 'not': sorted({*claude} - {*shared})}),
                           ('antigravity', {'on': shared, 'off': [], 'not': sorted({*claude} - {*shared})}), ('opencode', {'on': sorted({*shared, *claude}), 'off': [], 'not': []})):
            got, heads = groups(a, tool); snapshot(a, 'linked-' + tool)
            ok(f'{tool}: on, off and not there', got == want and heads == [h for h, k in ((f'On in {TOOLS[tool]}', 'on'), (f'Off in {TOOLS[tool]}', 'off'), (f'Not in {TOOLS[tool]}', 'not')) if want[k]], (got, heads))
            links = sum(i.startswith('find:') for i in a.all_rows()); a.key(LEFT); r = a.rows()[f'cap:{tool}/skills'][1]
            ok(f'{tool}: the first column counts what it has, on or off', r == str(len(want['on']) + len(want['off']) + links), r)
        a.tab('claude-code').open('cap:claude-code/skills'); fix = {}
        for id_, (n, _, _) in a.all_rows().items():
            a.goto_first().goto(id_); fix[n] = 'f fix' in a.keys_shown()
        ok('f is offered on what Claude Code does not have and on what is broken, and on nothing else', {n for n, f in fix.items() if f} == {'demo', 'manual-0', 'ghost'}, fix)
        a.goto_first().goto('skill:~/.agents/skills/demo'); ok('with the reason beside it', a.says('It is in ~/.agents/skills/, where Claude Code does not look.'), a.pane())
        ok('what was used says how often', a.says('Used 4 times'), a.right())
        a.home().key(b'p').open('cat:skills'); ok('in a project, only its own skills are listed', [n for n, _, _ in a.all_rows().values()] == ['app-skill'], a.text())
        a.home().tab('codex'); ok('in a project, what is set up everywhere is not called missing', a.goto('cap:codex/skills').says('It is set up for all projects, and not in this one.'), a.text())
        a.finish(); out.update(a.verdicts(tag))

    # two global skills linked into the project as well: one Claude Code only gets here, one this project turns off
    app = os.path.join(home, 'projects/app')
    for n in ('demo', 'auto-one'):
        os.symlink(f'../../../../.agents/skills/{n}', os.path.join(app, '.claude/skills', n))
    settings = os.path.join(app, '.claude/settings.json')
    write(settings, json.dumps({**json.loads(read(settings)), 'skillOverrides': {'auto-one': 'off'}}))
    with session() as a:
        a.ready(); got, _ = groups(a, 'claude-code')
        ok('links and settings of one project leave the global lists alone', 'auto-one' in got['on'] and got['off'] == ['manual2'] and 'demo' in got['not'], got)
        a.home().key(b'p'); got, _ = groups(a, 'claude-code')
        ok('in the project, a linked skill is on, and one it turns off is off', got == {'on': ['app-skill', 'demo'], 'off': ['auto-one'], 'not': []}, got)
        a.key(LEFT); ok('and its first page counts the same', a.rows()['cap:claude-code/skills'][1] == '3', a.text())
        a.open('cap:claude-code/skills').goto_first().goto('skill:~/.agents/skills/auto-one'); snapshot(a, 'linked-off-here')
        ok('with the file that decides', a.says('Turned off for Claude Code by ~/projects/app/.claude/settings.json.'), a.pane())
        a.home().key(b'p').tab('claude-code').open('cap:claude-code/skills').goto('skill:~/.agents/skills/auto-one'); ok('and for all of this Mac it says that this project differs', a.says('This project (app): off for Claude Code, set by ~/projects/app/.claude/settings.json.'), a.pane())
        a.finish(); out.update(a.verdicts(tag + ', linked into a project'))

    # one value that Claude Code does not know, and it does not use the file at all
    write(settings, json.dumps({**json.loads(read(settings)), 'skillOverrides': {'auto-one': False, 'demo': 'off'}}))
    with session() as a:
        a.ready().key(b'p'); got, _ = groups(a, 'claude-code')
        ok('a settings file with a value of false turns nothing off', got == {'on': ['app-skill', 'auto-one', 'demo'], 'off': [], 'not': []}, got)
        a.goto_first().goto('skill:~/.agents/skills/auto-one'); snapshot(a, 'linked-ignored-file')
        ok('and the page says which file is not used, and why', a.says('Claude Code is not using ~/projects/app/.claude/settings.json: skillOverrides has a value for "auto-one" that is not on, off, name-only, user-invocable-only.'), a.pane())
        a.finish(); out.update(a.verdicts(tag + ', a file that is not used'))

    # how far a skill reaches: as a link or as a copy, one that is there for all projects as well is not called "only" here
    for root in (home, app):
        write(os.path.join(root, '.claude/skills/copied/SKILL.md'), '---\nname: copied\ndescription: The same in both.\n---\n')
    ALSO, ONLY = 'this project and all others', 'this project only'
    with session() as a:
        a.ready()
        reach = lambda tool: (a.home().tab(tool).open(f'cap:{tool}/skills'), {l['id']: l['below'] for l in a.st['list']})[1]
        on_mac = reach('claude-code'); snapshot(a, 'linked-reach-mac')
        ok('on this Mac, a skill for all projects does not say so, and its copy in the project does not say "only"', a.st['density'] == 1 or (on_mac.get('skill:~/.claude/skills/copied'), on_mac.get('skill:~/projects/app/.claude/skills/copied')) in (('', ALSO), ('', None)), on_mac)
        a.home().key(b'p'); here = reach('claude-code'); snapshot(a, 'linked-reach-project')
        want = {'skill:~/.agents/skills/auto-one': ALSO, 'skill:~/projects/app/.claude/skills/copied': ALSO, 'skill:~/.agents/skills/demo': 'used 4×', 'skill:~/projects/app/.claude/skills/app-skill': ONLY}
        ok('in the project, only what is nowhere else for this tool says "this project only"', a.st['density'] > 1 and here == want, here)
        ok('and the words are whole', ALSO in a.text() and ONLY in a.text(), a.text())
        a.finish(); out.update(a.verdicts(tag + ', how far a skill reaches'))

    # what OpenCode has turned off, everywhere and in this project, and a skill that only it has
    key, rules = 'q7Xv2LmZ9rTb4KcW8sNd', os.path.join(home, '.config/opencode/opencode.jsonc')
    write(rules, f'{{\n  // for all projects\n  "provider": {{ "own": {{ "options": {{ "apiKey": "{key}" }} }} }},\n  "permission": {{ "skill": {{ "demo": "deny", }} }},\n}}\n')
    write(os.path.join(app, 'opencode.json'), '{"permissions": [{"action": "skill", "resource": "copied", "effect": "deny"}]}')
    write(os.path.join(app, '.opencode/skills/oc-own/SKILL.md'), '---\nname: oc-own\ndescription: Only for OpenCode.\n---\nBody.\n')
    secrets = {**secrets, 'opencode provider key': key}
    with session() as a:
        a.ready(); got, heads = groups(a, 'opencode')
        ok('opencode: what its settings turn off is off', got['off'] == ['copied', 'demo'] and 'copied' in got['on'] and 'oc-own' in got['on'] and heads[:2] == ['On in opencode', 'Off in opencode'], (got, heads))
        a.goto_first().goto('skill:~/.agents/skills/demo'); snapshot(a, 'linked-opencode-off')
        ok('opencode: with the file that decides, and o to turn it on, but no d', a.says('Turned off for opencode by ~/.config/opencode/opencode.jsonc.') and 'o turn on' in a.keys_shown() and not [k for k in a.keys_shown() if k[:2] == 'd '] and a.key(b'd').st['phase'] == 'idle', (a.pane(), a.keys_shown()))
        a.goto_first().goto('skill:~/.claude/skills/copied'); ok('opencode: on this Mac, it says that the project differs', a.says('This project (app): off for opencode, set by ~/projects/app/opencode.json.'), a.pane())
        a.home().open('cat:skills').goto('skill:~/.agents/skills/demo'); ok('opencode: its badge on All is off', a.says('[opencode: off]'), a.pane())
        a.home().key(b'p'); got, _ = groups(a, 'opencode'); a.goto_first().goto('skill:~/projects/app/.opencode/skills/oc-own'); snapshot(a, 'linked-opencode-project')
        ok('opencode: a project lists .opencode/skills, and what it turns off', 'oc-own' in got['on'] and got['off'] == ['copied', 'demo'] and a.says('Only for OpenCode.'), (got, a.pane()))
        a.finish(); out.update(a.verdicts(tag + ', opencode'))
    write(rules, f'{{ "permission": "{key}" }}')
    with session() as a:
        a.ready(); got, _ = groups(a, 'opencode'); a.goto_first().goto('skill:~/.agents/skills/demo'); snapshot(a, 'linked-opencode-unknown')
        ok('opencode: settings that are not clear are no answer, and are not quoted', not got['on'] and not got['off'] and a.says('Could not check in opencode') and a.says('It is not known whether this is on for opencode. ~/.config/opencode/opencode.jsonc: its permission is not a list of tools.'), (got, a.pane()))
        a.finish(); out.update(a.verdicts(tag + ', opencode not known'))

    # in a worktree, the local settings of the main checkout win
    main, tree = os.path.join(home, 'projects/shop'), os.path.join(home, 'projects/shop-tree')
    write(os.path.join(main, '.git/worktrees/shop-tree/commondir'), '../..\n'); write(os.path.join(tree, '.git'), f'gitdir: {main}/.git/worktrees/shop-tree\n')
    write(os.path.join(tree, '.claude/skills/till/SKILL.md'), '---\nname: till\ndescription: Count the till.\n---\nBody.\n')
    write(os.path.join(main, '.claude/settings.local.json'), '{"skillOverrides": {"till": "off"}}'); write(os.path.join(tree, '.claude/settings.local.json'), '{"skillOverrides": {"till": "on"}}')
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=tree) as a:
        a.ready().key(b'p'); got, _ = groups(a, 'claude-code'); a.goto_first().goto('skill:~/projects/shop-tree/.claude/skills/till'); snapshot(a, 'linked-main-checkout')
        ok('in a worktree, the main checkout decides, and the page says so', got == {'on': [], 'off': ['till'], 'not': []} and a.says('Turned off for Claude Code by .claude/settings.local.json in the main checkout.'), (got, a.pane()))
        a.finish(); out.update(a.verdicts(tag + ', worktree'))
    return out, {}, {}


def build_groups(root):
    """A HOME of its own, with one group for every rule, and copies of skills that are the same, different and impossible to compare."""
    rng, secrets, home = random.Random(192), {}, os.path.join(root, 'home')

    def c(label):
        secrets['groups ' + label] = ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32))
        return secrets['groups ' + label]
    f = lambda rel, text: write(os.path.join(home, rel), text)
    skill = lambda at, body='Body.': f(f'{at}/SKILL.md', f'---\nname: {at.split("/")[-1]}\ndescription: About {at.split("/")[-1]}.\n---\n{body}\n')
    link = lambda at, to: (os.makedirs(os.path.dirname(os.path.join(home, at)), exist_ok=True), os.symlink(os.path.join(home, to), os.path.join(home, at)))
    run = lambda *cmds: [{'hooks': [{'type': 'command', 'command': cmd} for cmd in cmds]}]
    kit = ('architect', 'arena', 'poster', 'tidy')
    for n in (*kit, 'moss', 'fern', 'reed', 'do-ask', 'do-plan', 'do-ship', 'alone', 'review', 'twin', 'sealed'):
        skill(f'.agents/skills/{n}')
    for n in ('moss', 'fern', 'reed'):
        f(f'.agents/skills/{n}/.garden.json', json.dumps({'note': c('marker ' + n)}))
    for n in ('architect', 'arena'):
        link(f'.claude/skills/{n}', f'.agents/skills/{n}')
    for n in ('ink', 'paper'):
        skill(f'work/desk/{n}'); link(f'.claude/skills/{n}', f'work/desk/{n}')
    skill('.claude/skills/review', 'Another body.'); skill('.claude/skills/twin'); f('.claude/skills/twin/.DS_Store', 'x'); skill('.claude/skills/sealed')
    for at in ('.agents', '.claude'):
        f(f'{at}/skills/sealed/.env', f'PLAIN={c("env in " + at)}\n')
    f('.agents/.skill-lock.json', json.dumps({'skills': {n: {'source': f'https://me:{c("lock " + n)}@github.com/acme/kit.git?ref={c("lock query " + n)}#{c("lock fragment " + n)}', 'sourceType': 'github'} for n in kit}}))
    f('.claude/settings.json', json.dumps({'skillOverrides': {'arena': 'off'}, 'hooks': {
        'SessionStart': run('"${HOME-}/.claude/hooks/first.sh"'), 'Stop': run('${HOME:-}/.claude/hooks/last.sh', f'$HOME/.claude/hooks/count.sh --token {c("hook flag")}'), 'PreToolUse': run('sh ~/.claude/lone.sh')}}))
    f('.codex/hooks.json', json.dumps({'hooks': {'SessionStart': run('sh ./step.sh'), 'Stop': run('sh ./step.sh')}})); f('.codex/unused.sh', '#!/bin/sh\n'); f('.codex/config.toml', 'model = "gpt"\n'); f('.config/opencode/opencode.json', '{"model": "x"}')
    for n in ('north', 'south'):
        skill(f'app/.agents/skills/{n}')
    skill('app/.claude/skills/review'); f('app/.git/HEAD', 'ref: refs/heads/main\n')
    f('app/skills-lock.json', json.dumps({'version': 1, 'skills': {n: {'source': 'acme/kit', 'sourceType': 'github'} for n in ('north', 'south')}}))
    os.makedirs(os.path.join(root, 'tmp')); return home, os.path.join(root, 'tmp'), secrets


def skill_groups(cols, rows):
    """Skills and hooks that belong together have one row that opens and closes, and copies of a skill are compared."""
    tag = f'skill groups {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_groups(os.path.join(TMP, f'groups-{cols}-{rows}'))
    before = fingerprint(home)
    KIT, DESK, GARDEN, DO, HERE = 'group:skills:global:*:source:gh:acme/kit', 'group:skills:global:*:folder:~/work/desk', 'group:skills:global:*:marker:.garden.json', 'group:skills:global:*:prefix:do', 'group:skills:repo:*:source:gh:acme/kit'
    HOOKS, STEP = 'group:hooks:global:claude-code:folder:~/.claude/hooks', 'group:hooks:global:codex:script:~/.codex/hooks.json#step.sh'
    S = lambda n, at='~/.agents/skills': f'skill:{at}/{n}'
    kit = [S(n) for n in ('architect', 'arena', 'poster', 'tidy')]
    session = lambda **how: App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'app'), **how)
    folded = lambda a, id_: next((l['state'] for l in a.st['list'] if l['id'] == id_), None)
    with session(ambiguous=1) as a:
        a.ready(); ok(f'first frame in {a.first_ms:.0f} ms (under 500)', a.first_ms < 500)
        counted = a.rows()['cat:skills'][1]; ok('the first column counts skills, not groups', counted == '22', counted)
        a.open('cat:skills'); snapshot(a, 'groups-folded'); got = a.all_rows()
        ok('one row for each group, first, and the smallest ones are open', [i for i in got if i.startswith('group:')] == [DESK, DO, GARDEN, KIT, HERE] and list(got)[0] == DESK, list(got))
        ok('what is in a closed one is not listed, and what is in an open one is', not any(k in got for k in (*kit, S('do-ask'), S('moss'))) and all(k in got for k in (S('ink', '~/work/desk'), S('paper', '~/work/desk'), S('alone'))), list(got))
        ok('each is named by what its skills share', [got[g][0] for g in (DO, GARDEN, KIT, DESK)] == ['do-*', 'garden', 'gh:acme/kit', '~/work/desk'], got)
        a.goto_first().goto(KIT); snapshot(a, 'groups-summary')
        ok('beside it: what they share, how many, on or off, their size and where they are', all(a.says(x) for x in ('Same source (gh:acme/kit)', '4 skills', 'Status 4 on', 'Chat memory', 'KB', 'In this group', 'architect')) and a.says('Where ~/.agents/skills'), a.right())
        ok('and only the keys that do something', not {'f', 'd'} & {k['key'] for k in a.st['foot']} and {'Enter unfold', 'o turn off'} <= set(a.keys_shown()), a.keys_shown())
        was = a.text(); a.keys(SPACE, b'd', b'f'); ok('Space, d and f do nothing on a group', a.text() == was and a.st['phase'] == 'idle', a.text())
        n = a.st['items']; high = a.st['density']; a.key(ENTER); snapshot(a, 'groups-open')
        ok('Enter opens it, and stays on it', a.st['sel'] == KIT and folded(a, KIT) == 'open' and a.st['items'] == n + 4 and 'Enter fold' in a.keys_shown() and a.st['density'] == high, a.st)
        inner = [l for l in a.st['list'] if l['id'] in kit]; ok('what is in it stands two blanks further in, in the same column', inner and all(l['into'] == 2 and l['nameX'] == a.st['widths']['kinds'] + 5 for l in inner), inner)
        a.key(ENTER); ok('Enter closes it again', a.st['sel'] == KIT and a.st['items'] == n and folded(a, KIT) == 'closed', a.st)
        a.key(RIGHT); ok('Right opens it too', a.st['sel'] == KIT and a.st['items'] == n + 4, a.st)
        a.key(RIGHT); ok('and then goes to its first item', a.st['sel'] == kit[0], a.st['sel'])
        ok('its source is told without the login, the query and the fragment', a.says('Source skills command (gh:acme/kit)') and not re.search(r'https?:|\?ref=|#', a.right()), a.right())
        ok('an item has its own keys', {'o', 'd'} <= {k['key'] for k in a.st['foot']}, a.keys_shown())
        for g in (DO, GARDEN, KIT, HERE, DESK):
            a.goto_first().goto(g)
            if folded(a, g) == 'open':
                a.key(ENTER)
        a.goto_first(); shut = a.all_rows(); ok('with every group closed the list still works', [i for i in shut if i.startswith('group:')] == [DESK, DO, GARDEN, KIT, HERE] and a.st['sel'] == DESK, list(shut))
        a.key(PGDN).key(PGDN); last = a.st['sel']; a.key(DOWN); ok('down to its last row', a.st['sel'] == last and a.st['index'] == a.st['items'] - 1, a.st)

        # a search
        a.goto_first().type('/acme/kit').key(ENTER); found = a.all_rows(); snapshot(a, 'groups-search')
        ok('a search finds items by their group, and shows them without it', sorted(found) == sorted([*kit, S('north', '~/app/.agents/skills'), S('south', '~/app/.agents/skills')]) and not any(l['into'] for l in a.st['list']), list(found))
        a.goto_first().goto(S('poster')).key(ESC); ok('Esc clears it, and opens the group of what was found', a.st['sel'] == S('poster') and folded(a, KIT) in ('open', None) and a.st['page'] == 'all:skills', a.st)
        a.type('/zzzz'); ok('a search without matches is just empty', a.st['items'] == 0 and a.says('Nothing matches "zzzz"'), a.text()); a.keys(ESC)
        ok('and leaves the list usable', a.st['items'] > 0 and a.key(DOWN).st['sel'], a.st)

        # other tabs, r and p
        a.home().tab('claude-code').open('cap:claude-code/skills'); snapshot(a, 'groups-claude'); got = a.all_rows()
        ok('one tool: a group that is partly off has one row, and what the tool does not have has one of its own', KIT in got and '1 of 2 on' in got[KIT][1] and KIT + ':not' in got and '2 skills' in got[KIT + ':not'][1] and a.heads()[0] == 'On in Claude Code', got)
        ok('it is as open here as it was left', all(k in got for k in kit), list(got))
        a.goto_first().goto(KIT).key(ENTER); a.goto_first().goto(KIT + ':not').key(ENTER); got = a.all_rows(); ok('the two close on their own', not any(k in got for k in kit), list(got))
        a.goto_first().goto(KIT); a.key(b'r').ready(); ok('r keeps what is closed, and the cursor', a.st['sel'] == KIT and folded(a, KIT) == 'closed', a.st)
        a.home().open('cat:skills'); ok('and so does another tab', S('poster') not in a.all_rows(), a.text())
        a.goto_first().goto(KIT).key(ENTER).home().key(b'p').open('cat:skills'); here = a.all_rows(); snapshot(a, 'groups-project')
        ok('in the project: its own group, of its own skills, open although it is closed for all of this Mac', list(here) == [HERE, S('north', '~/app/.agents/skills'), S('south', '~/app/.agents/skills'), S('review', '~/app/.claude/skills')], list(here))
        a.goto_first(); ok('with its scope beside it', a.says('This project (app)'), a.right()); a.goto(S('south', '~/app/.agents/skills')).home().key(b'p').open('cat:skills')
        ok('p back: closed here as before, and its row stands for the item that was selected', folded(a, HERE) == 'closed' and a.st['sel'] == HERE and S('poster') in a.all_rows(), a.st)

        # copies
        look = lambda n, at='~/.agents/skills': a.goto_first().goto(S(n, at))
        look('review'); snapshot(a, 'groups-copies'); t = a.pane()
        ok('copies: every folder, what is different, and who looks there', a.says('Copies of this skill') and all(x in t for x in ('~/.claude/skills/review', 'different content', 'Claude Code')) and (rows < 40 or all(x in t for x in ('~/app/.claude/skills/review', '~/.agents/skills/review', 'this one', 'opencode looks in all 3 places.'))), t)
        ok('nobody says which one wins', not re.search('wins|instead of|first', t.split('Copies of this skill')[1]), t)
        ok('the list says that they differ', any(l['id'] == S('review') and 'copies differ' in l['facts'] for l in a.st['list']) and 'copies differ' in a.text(), a.st['list'])
        t = look('twin').pane(); ok('the same content is the same, whatever Finder left there', 'same content' in t and any(l['id'] == S('twin') and '2 copies' in l['facts'] for l in a.st['list']), t)
        ok('a tool that reads both is named', 'opencode looks in both places.' in t, t)
        t = look('sealed').pane(); ok('one with a private file is not compared', 'could not compare' in t and 'different content' not in t, t)
        t = look('review', '~/app/.claude/skills').pane(); ok('one in a project shows the others, without a count of its own', 'Copies of this skill' in t and not any('cop' in l['facts'] for l in a.st['list'] if l['id'] == S('review', '~/app/.claude/skills')), t)
        ok('one without copies says nothing', 'Copies' not in look('alone').pane(), a.pane())

        # hooks
        a.home().open('cat:hooks'); snapshot(a, 'groups-hooks'); got = a.all_rows()
        ok('hooks: scripts in one folder, and one script used twice', HOOKS in got and got[HOOKS][0] == '~/.claude/hooks' and STEP in got and got[STEP][0] == 'step.sh' and sum(i.startswith('group:') for i in got) == 2, got)
        ok('a script nobody uses, and one beside the settings, stay on their own', any(i.startswith('hook:codex:script:unused.sh') for i in got) and any('lone.sh' in i for i in got), list(got))
        a.goto_first().goto(HOOKS); ok('beside it: the moments, and no size', all(a.says(x) for x in ('Scripts in the same folder', '3 hooks', 'SessionStart, Stop (2)')) and 'Chat memory' not in a.pane(), a.right())
        a.key(ENTER).key(DOWN); ok('each is there with its real path', a.says('Script ~/.claude/hooks/'), a.right())
        a.home(); ok('all groups counted as what is in them', a.rows()['cat:hooks'][1] == '7', a.rows())
        a.type('/first.sh').key(ENTER).goto('hook:'); ok('a search over everything finds what is folded', a.st['sel'].startswith('hook:claude-code:SessionStart:first.sh'), a.st); a.key(ESC)
        a.finish(); out.update(a.verdicts(tag)); ok('0 banned words', not banned(a), banned(a)); own = '\n'.join(a.screens)
        ok('and no technical ones', not re.search(r'\b(tokens?|context|repo|symlinks?|overrides?)\b', own, re.I), re.findall(r'.*\b(?:tokens?|context|repo|symlinks?|overrides?)\b.*', own, re.I)[:2])

    with App(*MIN_SIZE, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'app'), env={'LC_ALL': 'C'}) as a:
        a.ready().open('cat:skills').goto(KIT); snapshot(a, 'groups-smallest'); row_ = next(l for l in a.st['list'] if l['on'])
        ok('smallest window, ASCII: a plus, the name and how many are on', '+  gh:acme/kit' in a.text() and row_['right'] == '4 on', (row_, a.text()))
        a.key(ENTER); ok('and a minus when it is open', '-  gh:acme/kit' in a.text() and '     architect' in a.text(), a.text())
        a.goto_first().goto(S('review')); ok('copies are named there as well', a.says('Copies of this skill') and a.says('different content') and 'copies differ' in a.text(), a.text())
        a.resize(80, 24); ok('80x24 shows the notice', a.st['mode'] == 'notice', a.st); a.resize(*MIN_SIZE); ok('and then the same item again', a.st['sel'] == S('review'), a.st)
        a.finish(); out.update(a.verdicts(tag + ', smallest'))
    ok('0 changes under HOME', fingerprint(home) == before)
    global EXPECTED_CODEX_CALLS
    EXPECTED_CODEX_CALLS += 1  # the one r above. A number, not what was counted, so that any other call still fails the invariants
    return out, {}, {}


def tool_tabs(cols, rows):
    """Tab and Shift+Tab change the tool, and keep the list that is open when every tool has it. Marks only where something needs a look."""
    tag = f'tool tabs {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-tabs-{cols}'))
    ids = ['all', *TOOLS]
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'), ambiguous=1) as a:
        a.ready()
        ok('All, then only the tools that are here', [t['id'] for t in a.st['tabs']] == ids, a.st['tabs'])
        ok('with a mark for the key and the leftovers, and none for what is only different or off', flat(a.P.row_text(0)).strip()== 'All ! Claude Code ▲ Codex pi opencode Antigravity mamemop This Mac', a.P.row_text(0))
        for sub, name in SHARED.items():
            a.home().open('cat:' + sub); titles, has = [], True
            for t in ids[1:]:
                a.key(TAB); k = next(k for k in a.st['kinds'] if k['on']); has = has and k['key'] == sub and a.st['split']
                titles.append((a.st['page'], k['name'])); ok(f'{sub}, {t}: Tab keeps the list open when this tool has it, or else leads to the first column', a.st['page'] == (f'{t}:{sub}' if has else f'{t}:') and (k['key'] == sub or k['id'] == 'set:key'), titles)
            ok(f'{sub}: Claude Code and Codex have it', [p for p, _ in titles[:2]] == [f'claude-code:{sub}', f'codex:{sub}'] and titles[0][1] == name, titles)
            a.home().open('cat:' + sub).keys(TAB, TAB, BACKTAB); ok(f'{sub}: Shift+Tab goes back', a.st['page'] == f'claude-code:{sub}'); a.key(LEFT)
            ok(f'{sub}: Left leads to the first column of that tool', a.st['page'] == 'claude-code:', a.st['page'])
        for sub in ('apps', 'worktrees'):  # lists that one tool does not have
            a.home().open('cat:' + sub).key(TAB); ok(f'{sub}: Tab leads to the first column of the next tool', (a.st['page'], a.st['sel']) == ('claude-code:', 'set:key'), a.st['page'])
        a.home().open('cat:mcp').key(DOWN); mine = a.st['sel']; a.key(TAB).key(BACKTAB); ok('each list keeps its own selection', a.st['sel'] == mine, a.st['sel'])
        a.home().tab('codex').goto('cap:codex/mcp').key(ENTER); ok('a tool lists only its own servers', all('codex' in i for i in a.all_rows()), a.text())
        a.home().open('cat:files', 'file:~/.claude/CLAUDE.md').key(TAB); ok('Tab leaves a file', a.st['mode'] == 'columns' and a.st['page'] == 'claude-code:files', a.st['page'])
        a.home().type('/cod').key(TAB); ok('and a search', a.st['page'] == 'claude-code:' and a.st['filter'] is None and not a.st['typing'], a.st)
        a.finish(); out.update(a.verdicts(tag))
    clean = os.path.join(TMP, f'one-tool-{cols}'); write(os.path.join(clean, '.codex/config.toml'), 'model = "gpt"\n')
    with App(cols, rows, home=clean, tmpdir=tmp, secrets={}, cwd=clean) as a:
        a.ready(); ok('a tool that is not here has no tab', [t['id'] for t in a.st['tabs']] == ['all', 'codex'], a.st['tabs']); a.finish(); out.update(a.verdicts(tag + ', one tool'))
    nobody = os.path.join(TMP, f'no-tool-{cols}'); os.makedirs(nobody)
    with App(cols, rows, home=nobody, tmpdir=tmp, secrets={}, cwd=nobody) as a:
        a.ready(); ok('without any tool there is only All, and Tab is not offered', [t['id'] for t in a.st['tabs']] == ['all'] and 'Tab agent' not in a.keys_shown(), a.text())
        walk(a, {}); a.finish(); out.update(a.verdicts(tag + ', no tool'))
    return out, {}, {}


def shell(cols, rows):
    """Tabs, columns, footer and the bean, on terminals that draw "─" one or two cells wide, that show images or not, and outside UTF-8."""
    tag = f'shell {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-shell-{cols}-{rows}'))
    before, app = fingerprint(home), os.path.join(home, 'projects/app')
    clean = os.path.join(TMP, f'clean-home-{cols}-{rows}'); os.makedirs(clean, exist_ok=True)
    utf = {'LC_ALL': 'en_US.UTF-8'}
    for name, env, told, images in (('width unknown', utf, None, False), ('one cell', utf, 1, True), ('two cells', utf, 2, True), ('one cell, Nerd Font, light', {**utf, 'MAMEMOP_ICONS': 'nerd', 'MAMEMOP_BACKGROUND': 'light'}, 1, True), ('two cells, Nerd Font', {**utf, 'MAMEMOP_ICONS': 'nerd'}, 2, False), ('outside UTF-8', {'LC_ALL': 'C'}, None, False)):
        t_, ascii_ = name + ': ', name == 'outside UTF-8'
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env=env, ambiguous=told, images=images) as a:
            a.ready(); t = a.text(); snapshot(a, 'shell-' + re.sub('[ ,]+', '-', name)); head = re.sub(r'[!▲^\U000f0000-\U000fffff]', ' ', a.P.row_text(0))
            ok(t_ + 'the first row has every agent, the name and the scope', flat(head).strip() == 'All Claude Code Codex pi opencode Antigravity mamemop This Mac', head)
            ok(t_ + 'it starts in the first column, on This Mac, and the bean says what it found', (a.st['sel'], a.st['focus']) == ('mac', 0) and a.bean() == 'Oops! 5 keys are sitting out in the open.', t)
            ok(t_ + 'Worth a look comes right after it', [k['id'] for k in a.st['kinds']][:2] == ['mac', 'look'], a.st['kinds'])
            for sel, says in (('look', 'Oops! This key is sitting out in the open.'), ('cat:skills', 'Psst! This one is worth a quick look.')):
                ok(f'{t_}{sel}: what stands beside it is there at once, and the bean speaks of it', a.goto(sel).st['list'] and a.bean() == says, a.bean())
            a.key(ENTER); ok(t_ + 'Right or Enter leads to the second column', (a.st['page'], a.st['focus']) == ('all:skills', 1) and a.st['list'][0]['on'], a.text())
            shape = a.st['list'][0]['row'], a.st['density']
            a.key(b'/'); a.type('a'); ok(t_ + 'a search has the row above the list, and moves nothing', a.P.row_text(2).strip().startswith('Search: a_') and (a.st['list'][0]['row'], a.st['density']) == shape, a.text())
            a.keys(ESC, ENTER, DOWN, LEFT); a.home().keys(TAB, BACKTAB, b'p', b'p', b'?', ESC, LEFT); ok(t_ + 'Left does nothing in the first column, and is not offered', a.st['page'] == 'all:' and '←' not in a.keys_shown()[0], a.keys_shown())
            code, raw = a.finish(), bytes(a.raw)
            ok(t_ + 'q exits 0', code == 0)
            if ascii_:
                ok(t_ + 'no line, block or icon characters', not re.search('[\u2500-\u25ff\ue000-\uf8ff]', raw.decode()))
            ok(t_ + '0 banned words', not banned(a), banned(a))
            out.update(a.verdicts(f'{tag}, {name}'))
    with App(cols, rows, home=clean, tmpdir=os.path.join(TMP, f'clean-tmp-{cols}-{rows}'), secrets={}, env=utf, cwd=clean) as a:
        a.ready(); t = a.text(); snapshot(a, 'shell-tidy')
        ok('with nothing to do the bean is happy, and there is no "Worth a look"', a.bean() == 'All tidy! Everything looks sparkly.' and a.st['speech']['icon'] == 'tidy' and 'Worth a look' not in t, t)
        a.finish(); out.update(a.verdicts(tag + ', tidy'))
    ok('0 changes under HOME, including .git', fingerprint(home) == before)
    return out, {}, {}


def list_design(cols, rows):
    """The first screen, and one shape for the rows of every list: a mark only where something needs a look, the name, a short fact."""
    tag = f'list design {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-design-{cols}-{rows}'))
    before = fingerprint(home)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'), ambiguous=1) as a:
        a.ready(); snapshot(a, 'design-top'); got = a.all_rows(); ids = list(got)
        ok('the first column: This Mac, what is worth a look, 7 kinds of settings, then the projects', ids == ['mac', 'look', *('cat:' + c for c in CATEGORIES)], ids)
        want = {'look': ('9', 'secret'), 'cat:skills': ('10', 'attention'), 'cat:mcp': ('9', 'secret'), 'cat:hooks': ('11', 'attention'), 'cat:plugins': ('9', None), 'cat:apps': ('3', 'attention'), 'cat:files': ('15', 'secret'), 'cat:worktrees': ('12', 'attention')}
        for id_, w in want.items():
            ok(f'{id_} has the count and the sign {w}', got[id_][1:] == w, got[id_])
        found = a.home().open('look').all_rows()
        ok('worth a look: keys first, each with its sign', [m for _, _, m in found.values()] == ['secret'] * 5 + ['attention'] * 4 and all(i.startswith('find:') for i in found), found)
        a.home(); beside = {}
        for id_ in ids[1:]:  # the list of a kind is there before anybody goes into it
            a.goto_first().goto(id_); beside[id_] = len(a.st['list']) > 0 and not a.st['focus']
        ok('every kind shows its list beside it', all(beside.values()), beside)
        marked = {}
        for c in CATEGORIES:
            a.home().open('cat:' + c); snapshot(a, 'design-' + c)
            for id_, (n, says, mark) in a.all_rows().items():
                if mark:
                    marked[id_] = (mark, says)
        for id_, w in (('mcp:~/projects/app/.mcp.json#home-tool', 'secret'), ('file:~/.claude/settings.json', 'secret'), ('wt:~/projects/solo', 'attention'), ('app:herdr', 'attention'), ('hook:codex:script:herdr-helper.sh', 'attention')):
            m = next((v for i, v in marked.items() if i.startswith(id_)), None); ok(f'{id_} is marked {w}', m and m[0] == w, m)
        quiet = [i for i, (m, says) in marked.items() if m == 'attention' and not re.search('leftover|not sent|no online copy|unsaved|broken', says)]
        ok('nothing else is an alarm: not what is off, unlinked, different elsewhere or loaded early by Codex', not quiet and not any(i.startswith('skill:') for i in marked), quiet or marked)
        a.home().open('cat:plugins'); t = a.goto('plugin:claude-code:offplugin').pane(); ok('what is off says so on its badge', '[Claude Code: off]' in t, t)
        a.home().open('cat:mcp'); below = {l['id']: l['below'] for l in a.st['list']}
        want = {'mcp:~/.claude.json#home-web': '', 'mcp:~/.claude.json#home-tool': 'setups differ', 'mcp:~/projects/app/.mcp.json#repo-web': 'this project only'}
        ok('below what is on: how far it reaches where that is not everywhere, and not that it is on', a.st['density'] > 1 and {i: below.get(i) for i in want} == want and not any(t.split(' ')[0] == 'on' for i, t in below.items() if a.states_()[i] == 'on' and not a.rows()[i][2]), below)
        ok('and that is what Scope says beside it', a.goto('mcp:~/projects/app/.mcp.json#repo-web').says('Scope This project (app)') and 'Scope' not in a.goto_first().goto('mcp:~/.claude.json#home-web').pane(), a.text())
        a.goto_first().goto('mcp:~/projects/app/.mcp.json#repo-web'); facts = {f['label']: f['row'] for f in a.st['facts']}; ends = [f['row'] for f in a.st['facts'] if f['row'] < facts['Scope']]
        ok('what is known is in two groups, from Scope on in the second', len(ends) > 1 and a.region(a.st['detail']['x'], facts['Scope'] - 1, 40, 1) == [''], (facts, a.text()))
        a.finish(); out.update(a.verdicts(tag)); ok('0 banned words', not banned(a), banned(a))
    ok('0 changes under HOME, including .git', fingerprint(home) == before)
    return out, {}, {}


def scope_toggle(cols, rows):
    """p changes the scope of the page that is open: the page, the selected item and the search stay when they can."""
    tag = f'scope toggle {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-scope-{cols}'))
    before, skill = fingerprint(home), 'skill:~/projects/app/.claude/skills/app-skill'
    session = lambda cwd: App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=cwd)
    at = lambda a: (a.st['scope'], a.st['page'], a.st['sel'])
    with session(os.path.join(home, 'projects/app')) as a:
        a.ready()
        for c in CATEGORIES:
            a.home().open('cat:' + c).key(b'p'); there = at(a)[:2]; a.key(b'p')
            ok(f'{c}: p stays on the page, both ways', there == ('repo', 'all:' + c) and at(a)[:2] == ('global', 'all:' + c), (there, at(a)))
        a.home().goto('cat:mcp').key(b'p'); ok('the first column keeps its selection', at(a) == ('repo', 'all:', 'cat:mcp'), at(a)); a.key(b'p')
        a.home().open('cat:skills').goto(skill); was = a.text(); a.key(b'p')
        ok('an item in both scopes stays selected', at(a) == ('repo', 'all:skills', skill) and a.st['items'] == 1 and a.P.row_text(0).endswith('This project: app'), a.text())
        a.key(b'p'); ok('and back again the screen is the same', a.text() == was, a.text())
        a.goto('skill:~/.agents/skills/auto-one').key(b'p'); ok('an item of the other scope only gives way to the first row', at(a) == ('repo', 'all:skills', skill), at(a)); a.key(b'p')
        a.type('/app-sk').key(ENTER).key(b'p'); ok('a finished search stays', at(a) == ('repo', 'all:skills?', skill) and a.st['filter'] == 'app-sk', at(a)); a.key(b'p').key(ESC)
        a.type('/p'); ok('while typing, p is a letter', a.st['filter'] == 'p' and a.st['scope'] == 'global', a.st); a.key(ESC)
        a.key(ENTER); was = a.text(); a.key(b'p'); ok('inside a file p does nothing, and is not offered', a.text() == was and not any(k.startswith('p ') for k in a.keys_shown()), a.text())
        a.home().tab('codex').key(b'p'); ok('the page of a tool stays', at(a)[:2] == ('repo', 'codex:'), at(a)); a.key(b'p')
        ok('q exits 0', a.finish() == 0); out.update(a.verdicts(tag))
    with session(TMP) as a:  # a folder with nothing of its own: every page is empty
        a.ready().key(b'p'); snapshot(a, 'scope-empty')
        for c in CATEGORIES:
            a.home().goto('cat:' + c); t = a.pane(); a.key(ENTER)
            ok(f'{c}: an empty page says so in full', at(a) == ('repo', 'all:', 'cat:' + c) and a.says('Your settings for all projects still apply.') and 'None in this project.' in t, (t, a.text()))
            a.keys(ENTER, LEFT); ok(f'{c}: and no key leads into it', at(a) == ('repo', 'all:', 'cat:' + c), at(a))
        a.finish(); out.update(a.verdicts(tag + ', empty'))
    ok('0 changes under HOME, including .git', fingerprint(home) == before)
    return out, {}, {}


def search_elsewhere(cols, rows):
    """A search without matches says where else there are some, and never that a hidden value is anywhere."""
    tag = f'search elsewhere {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-elsewhere-{cols}'))
    write(os.path.join(home, '.cursor/mcp.json'), json.dumps({'mcpServers': {'linear-board': {'command': 'npx'}}}))
    file = os.path.join(home, '.claude.json'); settings = json.loads(read(file))
    settings['mcpServers']['browser-pilot'] = {'command': 'npx'}; write(file, json.dumps(settings))
    before, app, note = fingerprint(home), os.path.join(home, 'projects/app'), 'Hidden values are never searched.'
    glued = lambda t: re.sub(r'\s', '', t)
    notes = lambda a: sum(glued(''.join(part)).count(glued(note)) for part in a.regions())  # how often it is on the screen, wherever its lines are broken

    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        def search(where, q, says, head='Search Claude Code: '):
            a.type('/' + q); beside = a.pane().strip()
            ok(f'{where}, "{q}": "{says}"', a.st['items'] == 0 and beside == says and a.says(f'Nothing matches "{q}"') and a.bean() == 'No luck. ' + note, (beside, a.text()))
            ok(f'{where}, "{q}": the note about hidden values is there once', notes(a) == 1, (notes(a), a.text()))
            ok(f'{where}, "{q}": the row above the list says what was searched', a.P.row_text(2).strip().startswith(head), a.P.row_text(2))
            return a
        def hits(q):
            n = a.type('/' + q).st['items']; a.key(ESC); return n

        a.ready(); ok('the first column of All still searches all', a.type('/linear').st['items'] == 1 and 'Search all: linear' in a.P.row_text(2), a.text()); a.key(ESC)
        search('All on This Mac, nowhere', 'zzqx', '', 'Search all: '); snapshot(a, 'nowhere'); a.key(ESC)
        a.tab('claude-code'); search('another agent only', 'linear', '1 match in All'); snapshot(a, 'other-agent')
        a.key(ENTER); ok('the footer does not promise to search all there', '/ search' in a.keys_shown(), a.keys_shown())
        a.key(TAB); ok('Tab still leaves the search behind', (a.st['tab'], a.st['filter']) == ('codex', None), a.st)
        a.home().tab('claude-code'); search('nowhere', 'zzqx', '').key(ESC)
        a.open('cap:claude-code/mcp'); search('a list of one agent', 'linear', '1 match in All').key(ESC)
        ok('a search with matches names the agent too', a.type('/browser').st['items'] == 1 and 'Search Claude Code: ' in a.P.row_text(2) and ' match' not in a.pane(), a.text()); a.key(ESC)

        a.home().key(b'p'); search('This Mac only', 'browser', '1 match in This Mac', 'Search all: '); snapshot(a, 'this-mac')
        a.key(ENTER).key(b'p'); ok('and p leads to it', (a.st['scope'], a.st['filter'], a.st['items']) == ('global', 'browser', 1), a.st); a.key(b'p').key(ESC)
        search('this project, nowhere', 'zzqx', '', 'Search all: ').key(ESC)
        a.tab('claude-code'); search('this project, one agent, This Mac only', 'browser', '1 match in This Mac').key(ESC)
        search('this project, another agent on This Mac', 'linear', '1 match in All on This Mac').key(ESC)
        search('this project, one agent, nowhere', 'zzqx', '').key(ESC)

        # the numbers are what the other place really lists
        a.home().tab('codex'); a.type('/claude'); told, mine = a.pane().strip(), a.st['items']; a.key(ESC)
        everyone = a.home().goto_first() and hits('claude'); a.key(b'p').tab('codex'); mac = hits('claude')
        want = ' '.join(f'{n} match{"es" * (n != 1)} in {where}' for n, where in ((everyone, 'All'), (mac, 'This Mac')) if n)
        ok('the numbers are what is listed there', mine == 0 and everyone > 1 and told == want, (told, want, mine))
        ok('q exits 0', a.finish() == 0); ok('0 banned words', not banned(a), banned(a)); out.update(a.verdicts(tag))

    with App(cols, rows, home=home, tmpdir=tmp, secrets={}, cwd=app) as a:  # typed secrets are on screen here, so only the answers count
        a.ready().key(b'p').tab('claude-code'); told = []  # from here every other place is counted
        ok('the counting is on', a.type('/linear').pane().strip() == '1 match in All on This Mac', a.pane()); a.key(ESC)
        for label, value in secrets.items():
            a.type('/' + value[:7])
            if a.st['items'] or a.pane().strip() or notes(a) != 1:
                told.append(label)
            a.key(ESC)
        ok(f'the start of any of {len(secrets)} hidden values is reported nowhere', secrets and not told, told)
        a.finish()
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def chat_memory(cols, rows):
    """What fills a chat at its start, per tool: sizes looked up on disk and in `mamemop bloat`, not asked of the screen."""
    tag = f'chat memory {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-memory-{cols}'))
    at = lambda rel: os.path.join(home, rel)
    for i, n in ((1, 'big'), (2, 'small')):
        write(at(f'.agents/skills/{n}/SKILL.md'), f'---\nname: {n}\ndescription: {"word " * (900 // i)}end.\n---\nBody.\n')
    write(os.path.join(tmp, 'mamemop-cache/codex-native.json'), json.dumps({'checkedAt': int(time.time() * 1000), 'skills': ['auto-one', 'big', 'demo', 'manual-0', 'manual-1']}))
    write(at('projects/app/AGENTS.md'), 'Read the notes.\n' * 150)
    app, before, calls = at('projects/app'), fingerprint(home), codex_calls()
    size = lambda b: f'{b / 1000:.1f} KB' if b >= 1000 else f'{b} byte' + 's' * (b != 1)

    # the command, with a Codex of its own that gives the same answer
    stub = os.path.join(TMP, 'memory-bin'); write(os.path.join(stub, 'codex'), '#!/bin/sh\n' + ''.join(f"echo '- {n}: x (file: r0/a) '\n" for n in ('auto-one', 'big', 'demo', 'manual-0', 'manual-1')), 0o755)
    told = json.loads(subprocess.run(['node', CLI, 'bloat', '--json'], capture_output=True, text=True, check=True, cwd=app, env=dict(CLEAN_ENV, HOME=home, TMPDIR=tmp, PATH=stub + ':' + os.environ['PATH'])).stdout)
    sure = {t: {r['path']: r['bytes'] for r in told if r['agent'] == t and r['bytes']} for t in TOOLS}
    real = {p: b for t in TOOLS for p, b in sure[t].items() if p.endswith('.md')}
    ok('the command measured what is on disk', real and all(os.path.getsize(p.replace('~', home, 1)) == b for p, b in real.items()), real)
    unsized = lambda says: not re.search(r'\d (?:KB|bytes?)$', says)
    for color, env in (('plain', None), ('nerd', {'MAMEMOP_ICONS': 'nerd'})):
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env=env) as a:
            a.ready(); most = a.rows()['cat:memory'][1]; a.open('cat:memory'); snapshot(a, f'memory-{color}'); tools = a.all_rows()
            weigh = lambda s: float(s.split()[0]) * (1000 if 'KB' in s else 1)
            sizes = [weigh(s) for _, s, _ in tools.values()]
            ok(f'{color}: one row for each tool, the biggest first, and the first screen gives that one', set(tools) == {'memory:' + t for t in TOOLS} and sizes == sorted(sizes, reverse=True) and most == f'{max(1, round(sizes[0] / 1000))} KB', (most, tools))
            for t in TOOLS:
                a.goto_first().goto('memory:' + t).key(ENTER); got = a.all_rows(); snapshot(a, f'memory-{t}-{color}')
                items = {i.split(':', 1)[1]: s for i, (_, s, _) in got.items() if not unsized(s)}; order = [weigh(s) for s in items.values()]
                ok(f'{color}: {TOOLS[t]}: each size the command knows is the same', all(items.get(p) == size(b) for p, b in sure[t].items()), (items, sure[t]))
                ok(f'{color}: {TOOLS[t]}: ranked, biggest first, and their sum is what the tool says', order == sorted(order, reverse=True) and abs(sum(order) - weigh(tools['memory:' + t][1])) <= 50 * (len(order) + 1), (order, tools['memory:' + t]))
                servers = [i for i, (_, s, _) in got.items() if unsized(s)]
                ok(f'{color}: {TOOLS[t]}: servers come last, without a size', all(i.startswith('mcp:') for i in servers) and list(got)[len(got) - len(servers):] == servers and (a.says('Size not measured') or not servers or len(got) > rows - 5) and 'mcp:~/projects/app/.mcp.json#home-tool' not in servers, servers)
                a.goto_first(); a.key(ENTER); ok(f'{color}: {TOOLS[t]}: its first row opens', a.st['mode'] == 'reader', a.st['page']); a.keys(LEFT, LEFT)
                a.key(LEFT); a.tab(t); r = a.all_rows()[f'cap:{t}/memory']; a.goto_first().goto(f'cap:{t}/memory').key(ENTER)
                ok(f'{color}: {TOOLS[t]}: its own page says the same', r[1] == f'{max(1, round(weigh(tools["memory:" + t][1]) / 1000))} KB' and list(a.all_rows()) == list(got), (r, a.text())); a.home().open('cat:memory')
            a.key(b'p'); here = a.all_rows()
            ok(f'{color}: this project lists only the tools it has something for', set(here) == {'memory:claude-code', 'memory:codex', 'memory:pi', 'memory:opencode'}, here)
            for t in here:
                a.goto_first().goto(t).key(ENTER); ok(f'{color}: {t}: and only what is its own', all('~/projects/app/' in i for i in a.all_rows()), a.text()); a.key(LEFT)
            ok(f'{color}: exits 0', a.finish() == 0); ok(f'{color}: 0 banned words', not banned(a), banned(a))
            out.update(a.verdicts(f'{tag}, {color}'))
    ok('codex was not started', codex_calls() == calls)
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def mcp_servers(cols, rows):
    """MCP servers of all 6 tools: grouped by tool, each with where it connects to and its file, and nothing of its arguments."""
    tag = f'MCP servers {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-mcp-{cols}'))
    rng, app = random.Random(46), os.path.join(home, 'projects/app')

    def c(label):
        secrets[label] = ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32))
        return secrets[label]
    f = lambda rel, doc, note='': write(os.path.join(home, rel), note + json.dumps(doc, indent=2))
    web = lambda name, key='url': {key: f'https://me:{c(name + " login")}@{name}.example.com/mcp?token={c(name + " query")}', 'headers': {'X-Custom': c(name + ' header')}, 'env': {name.upper().replace('-', '_') + '_KEY': c(name + ' env')}}
    tool = lambda name: {'type': 'local', 'command': ['npx', 'plain-argument', '--token', c(name + ' argument')], 'environment': {'PLAIN': c(name + ' env')}}
    f('.cursor/mcp.json', {'mcpServers': {'cursor-web': web('cursor-web'), 'cursor-tool': {'command': 'npx', 'args': ['plain-argument', '--api-key', c('cursor args')], 'disabled': True}}})
    f('projects/app/.cursor/mcp.json', {'mcpServers': {'cursor-own': web('cursor-own')}})
    f('.config/opencode/opencode.json', {'theme': 'opencode-theme', 'mcp': {'servers': {'open-tool': dict(tool('open-tool'), disabled=True)}}})
    f('projects/app/opencode.jsonc', {'mcp': {'open-own': web('open-own')}}, f'// see https://example.com {c("comment")}\n')
    f('.gemini/config/mcp_config.json', {'mcpServers': {'gravity-web': web('gravity-web', 'serverUrl')}})
    f('.pi/agent/mcp.json', {'mcpServers': {'pi-web': web('pi-web')}})
    f('projects/app/.pi/mcp.json', {'mcpServers': {'pi-web': {'enabled': False}}})
    doc = json.loads(read(os.path.join(home, '.claude.json')))
    doc['projects'][os.path.realpath(app)] = {'history': [c('own history')], 'mcpServers': {'claude-own': web('claude-own')}}
    f('.claude.json', doc)
    before = fingerprint(home)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        a.ready().open('cat:mcp'); snapshot(a, 'mcp-all'); items = a.all_rows(); heads, last = a.heads(), None
        while a.st['sel'] != last:
            last = a.st['sel']; a.key(PGDN); heads += [h for h in a.heads() if h not in heads]
        ok('grouped by tool, Cursor too', heads == [*TOOLS.values(), 'Cursor'], heads)
        ok('every server is listed once', len(items) == 18, items)
        for id_, beside, says, opens in (
                ('mcp:~/.cursor/mcp.json#cursor-web', 'on', ['Cursor', 'Connects to https://<REDACTED>@cursor-web.example.com', 'Env names CURSOR_WEB_KEY'], '~/.cursor/mcp.json#mcpServers'),
                ('mcp:~/.cursor/mcp.json#cursor-tool', 'off', ['[Cursor: off]', 'Connects to npx'], '~/.cursor/mcp.json#mcpServers'),
                ('mcp:~/projects/app/.cursor/mcp.json#cursor-own', 'on · app', ['Scope This project (app)'], '~/projects/app/.cursor/mcp.json#mcpServers'),
                ('mcp:~/.config/opencode/opencode.json#open-tool', 'off', ['[opencode: off]', 'Connects to npx'], '~/.config/opencode/opencode.json#mcp'),
                ('mcp:~/projects/app/opencode.jsonc#open-own', 'on · app', ['opencode', 'Connects to', 'Scope This project (app)'], '~/projects/app/opencode.jsonc'),
                ('mcp:~/.gemini/config/mcp_config.json#gravity-web', 'on', ['Antigravity', 'Connects to https://<REDACTED>@gravity-web.example.com'], '~/.gemini/config/mcp_config.json#mcpServers'),
                ('mcp:~/projects/app/.pi/mcp.json#pi-web', 'off · differs · app', ['Connects to https://<REDACTED>@pi-web.example.com', 'Set up in'], '~/projects/app/.pi/mcp.json#mcpServers'),
                ('mcp:~/.claude.json#claude-own', 'on · app', ['Claude Code', 'Connects to', 'Scope This project (app)', 'Where ~/.claude.json'], None)):
            t = a.goto_first().goto(id_).pane(); snapshot(a, 'mcp-' + re.sub(r'\W+', '-', id_))
            ok(f'{id_} says what it is', items[id_][1] == beside and all(a.says(x) for x in says) and 'plain-argument' not in t, (items[id_], t))
            if opens is None:
                ok(f'{id_} sits beside the chat history, so it is not opened', 'Enter read' not in a.keys_shown() and a.says('beside your chat history'), t); continue
            a.key(ENTER); t = a.text()
            ok(f'{id_} opens its file at the servers', a.st['page'] == 'file:' + opens and (opens.endswith('jsonc') or 'part is shown' in t) and 'opencode-theme' not in t, t); a.key(LEFT)
        a.key(b'p'); own = a.all_rows(); ok('this project shows only its own servers', len(own) == 8 and not any('~/.cursor' in i for i in own), own); a.key(b'p')
        for t, n in (('claude-code', 7), ('codex', 3), ('pi', 2), ('opencode', 2), ('antigravity', 1)):
            a.key(TAB); got = a.all_rows(); ok(f'{t}: only its own servers', a.st['page'] == f'{t}:mcp' and len(got) == n, got)
        ok('q exits 0', a.finish() == 0); ok('0 banned words', not banned(a), banned(a)); out.update(a.verdicts(tag))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def mcp_differs(cols, rows):
    """One MCP server set up in several places: said in the list, compared beside it, never an alarm."""
    tag = f'MCP differences {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-differs-{cols}'))
    rng, app = random.Random(47), os.path.join(home, 'projects/app')

    def c(label):
        secrets[label] = ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32))
        return secrets[label]
    f = lambda rel, doc: write(os.path.join(home, rel), json.dumps(doc, indent=2))
    f('.cursor/mcp.json', {'mcpServers': {
        'docs': {'command': 'npx', 'args': ['-y', 'plain-argument', '--token', c('cursor argument')]}, 'same': {'command': 'npx', 'args': ['-y', 'x']},
        'web': {'url': f'https://example.org/mcp?token={c("cursor query")}'}, 'elsewhere': {'command': 'npx'}, 'all': {'command': 'npx', 'args': [c('cursor all')], 'env': {'A': c('cursor env')}}}})
    f('.config/opencode/opencode.json', {'mcp': {
        'docs': {'type': 'local', 'command': ['npx', '-y', 'plain-argument', '--token', c('opencode argument')]}, 'same': {'type': 'local', 'command': ['npx', '-y', 'x']},
        'web': {'type': 'remote', 'url': f'https://example.org/mcp?token={c("opencode query")}'}, 'all': {'type': 'remote', 'url': f'https://{c("opencode host login")}@example.org/', 'enabled': False}}})
    f('projects/app/.cursor/mcp.json', {'mcpServers': {'docs': {'command': 'npx', 'args': ['-y', 'plain-argument'], 'disabled': True}, 'above': {'command': 'npx', 'args': ['x']}}})
    f('projects/.mcp.json', {'mcpServers': {'above': {'command': 'npx', 'args': ['y'], 'env': {'ABOVE_API_KEY': c('parent env')}}}})
    doc = json.loads(read(os.path.join(home, '.claude.json')))
    doc['projects'][os.path.join(home, 'unrelated')] = {'mcpServers': {'elsewhere': {'command': 'other', 'args': [c('unrelated')]}}}
    f('.claude.json', doc)
    before = fingerprint(home)
    cursor, opencode, own = 'mcp:~/.cursor/mcp.json#', 'mcp:~/.config/opencode/opencode.json#', 'mcp:~/projects/app/.cursor/mcp.json#'
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        a.ready(); ok('the first screen says nothing about it', 'differ' not in a.text(), a.text())
        a.open('cat:mcp'); snapshot(a, 'differs-list'); got = a.all_rows()
        for id_, want in ((cursor + 'docs', 'on · differs'), (cursor + 'same', 'on'), (cursor + 'web', 'on · differs'), (cursor + 'elsewhere', 'on'), (cursor + 'all', 'on · differs'), (own + 'docs', 'off · differs · app'), (opencode + 'docs', 'on · differs'), (opencode + 'same', 'on'), (opencode + 'web', 'on · differs'), (opencode + 'all', 'off · differs')):
            ok(f'{id_} reads "{want}", without an alarm', got[id_][1] == want and got[id_][2] in (None, 'off'), got[id_])
        for id_, others in ((cursor + 'docs', ['mcp.json, this project · different arguments, status', 'opencode.json, all projects · different arguments']), (cursor + 'same', []), (cursor + 'web', ['opencode.json, all projects · different address']),
                            (opencode + 'all', ['mcp.json, all projects · different program, arguments, address, settings, status']), (own + 'docs', ['mcp.json, all projects · different arguments, status', 'opencode.json, all projects']), (cursor + 'elsewhere', [])):
            t = a.goto_first().goto(id_).pane(); snapshot(a, 'differs-' + re.sub(r'\W+', '-', id_))
            ok(f'{id_} names every other place when one of them differs, and only then', ('Set up in' in t) == bool(others) and all(a.says(o) for o in others) and 'plain-argument' not in t, t)
            if others:
                lines = [l.rstrip() for l in a.right().split('\n')]; lines = lines[next(i for i, l in enumerate(lines) if l.strip() == 'Set up in') + 1:]; first = re.match(r'( +)(\w+(?: \w+)*  +)\S', lines[0]); note = next(l for l in lines if ', all projects' in l or ', this project' in l)
                ok(f'{id_}: a note starts below its value', first and len(note) - len(note.lstrip()) == first.end() - 1, lines[:4])
        a.goto_first().goto(cursor + 'web'); ok('only the hidden part of the address differs, and it stays hidden', a.says('Connects to https://example.org/mcp?token=<REDACTED>'), a.pane())
        parent = 'mcp:~/projects/.mcp.json#above'; a.goto_first().goto(parent); snapshot(a, 'differs-parent')
        ok('a server from a parent folder is one of this project, and says where it comes from', got[parent][1].startswith('on · differs · app') and all(a.says(x) for x in ('Scope This project (app)', 'This server comes from a parent folder: ~/projects/.mcp.json', 'ABOVE_API_KEY in plain text')) and not a.says('people you share the project with'), (got[parent], a.pane()))
        a.goto_first().goto(own + 'above'); ok('and the other place names that folder', a.says('~/projects/.mcp.json, parent folder · different arguments, settings'), a.pane())
        a.home().type('/differs').key(ENTER); found = a.all_rows(); ok('search finds them by the word', len(found) >= 7 and cursor + 'docs' in found and cursor + 'same' not in found, found); a.key(ESC)
        a.home().key(b'p').open('cat:mcp').goto(own + 'docs'); ok('this project still tells what differs from the global setup', a.rows()[own + 'docs'][1] == 'off · differs' and a.says('mcp.json, all projects'), a.text())
        ok('q exits 0', a.finish() == 0); ok('0 banned words', not banned(a), banned(a)); out.update(a.verdicts(tag))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def mcp_toggle(cols, rows):
    """o on an MCP server always asks first, y turns it off on the same row, and one u gives every byte back. A file that a project shares is refused."""
    tag = f'MCP toggle {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-mcp-toggle-{cols}-{rows}'))
    at = lambda rel: os.path.join(home, rel)
    secrets['cursor env'] = ''.join(random.Random(48).choice(string.ascii_letters + string.digits) for _ in range(32))
    write(at('.cursor/mcp.json'), json.dumps({'mcpServers': {'docs': {'command': 'npx', 'env': {'DOCS_API_KEY': secrets['cursor env']}}}}, indent=2))
    write(at('projects/app/.cursor/mcp.json'), json.dumps({'mcpServers': {'shared': {'command': 'npx'}}}))
    config, local, backups = at('.codex/config.toml'), at('projects/app/.claude/settings.local.json'), at('.mamemop-backups')
    CURSOR, CODEX, REPO, OWN, HOME_WEB = 'mcp:~/.cursor/mcp.json#docs', 'mcp:~/.codex/config.toml#local', 'mcp:~/projects/app/.mcp.json#repo-web', 'mcp:~/projects/app/.cursor/mcp.json#shared', 'mcp:~/.claude.json#home-web'
    original = contents(home)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=at('projects/app')) as a:
        state = lambda id_: a.states_().get(id_)
        offers = lambda: next((k for k in a.keys_shown() if k.startswith('o ')), None)
        untouched = lambda: contents(home) == original and not os.path.exists(backups)
        a.ready().open('cat:mcp')
        for id_, name, tool, scope_, file, change, done in (
                (CURSOR, 'docs', 'Cursor', 'All projects', '~/.cursor/mcp.json', 'mcpServers.docs.disabled: not set → true', lambda: json.loads(read(at('.cursor/mcp.json')))['mcpServers']['docs'].get('disabled') is True),
                (CODEX, 'local', 'Codex', 'All projects', '~/.codex/config.toml', 'mcp_servers.local.enabled: not set → false', lambda: '[mcp_servers.local]\nenabled = false\n' in read(config)),
                (REPO, 'repo-web', 'Claude Code', 'This project (app)', '~/projects/app/.claude/settings.local.json', 'disabledMcpjsonServers: ["home-tool"] → ["home-tool","repo-web"]', lambda: json.loads(read(local))['disabledMcpjsonServers'] == ['home-tool', 'repo-web'])):
            a.ready().goto_first().goto(id_)
            ok(f'{name}: the footer offers to turn it off, and no key is cut', offers() == 'o turn off' and state(id_) == 'on' and not a.st.get('footCut'), a.keys_shown())
            a.key(b'o').ready(); snapshot(a, f'mcp-toggle-{name}'); t = a.text()
            ok(f'{name}: o asks first and says what would change, where, and where the undo copy goes', a.st['page'] == 'change:preview' and all(a.says(x) for x in ('Nothing has changed yet', f'Turn off MCP server "{name}"', tool, scope_, file, change, '~/.mamemop-backups', 'private values', 'may need a restart')) and untouched(), t)
            a.key(TAB).key(ENTER); ok(f'{name}: Tab and Enter do nothing here, and Tab is not offered', a.text() == t and 'Tab tools' not in a.keys_shown() and 'y apply' in a.keys_shown() and untouched(), a.text())
            a.key(ESC).ready(); ok(f'{name}: Esc changes nothing', a.st['phase'] == 'idle' and a.st['sel'] == id_ and untouched(), a.text())
            a.key(b'o').ready().key(b'y').ready(); snapshot(a, f'mcp-toggle-{name}-off')
            ok(f'{name}: y turns it off, on the same row of the list', done() and a.st['phase'] == 'idle' and a.st['sel'] == id_ and state(id_) == 'off' and offers() == 'o turn on' and a.bean() == 'Turned off. Press u to undo it.' and 'u undo' in a.keys_shown(), a.text())
            ok(f'{name}: one undo copy, for this user only', len(os.listdir(backups)) == 1 and os.stat(backups).st_mode & 0o077 == 0)
            a.key(b'u').ready(); ok(f'{name}: one u gives every byte back', a.st['phase'] == 'idle' and a.st['sel'] == id_ and state(id_) == 'on' and untouched(), a.text())
        a.goto_first().goto(CURSOR).key(b'o').ready().key(b'y').ready().key(b'o').ready(); ok('a server that is off can be turned on', a.says('Turn on MCP server "docs"') and a.says('mcpServers.docs.disabled: true → not set'), a.text())
        a.key(b'y').ready(); ok('and is on again', state(CURSOR) == 'on' and a.bean() == 'Turned on. Press u to undo it.', a.text())
        a.key(b'u').ready().key(b'u').ready()
        if a.st['phase'] == 'preview':  # an older change is shown before it is undone
            a.key(ENTER).ready().key(ESC).ready()
        ok('both are undone', untouched(), a.text())
        for id_, why, file in ((OWN, 'shared by everyone in this project', '~/projects/app/.cursor/mcp.json'), (HOME_WEB, 'It can only turn servers from a .mcp.json file on or off', '~/.claude.json')):
            a.goto_first().goto(id_).key(b'o').ready(); snapshot(a, 'mcp-toggle-refused-' + re.sub(r'\W+', '-', id_)); t = a.text()
            ok(f'{id_}: refused, with the reason and the file', a.st['page'] == 'change:preview' and all(a.says(x) for x in ('This cannot be done here', why, file, 'Press Esc to go back')) and 'y apply' not in a.keys_shown(), t)
            a.key(b'y').key(TAB); ok(f'{id_}: and y does nothing', a.text() == t and untouched(), a.text()); a.key(ESC).ready()
        a.home().open('cat:memory', 'memory:codex').goto(CODEX); ok('in the chat memory o is not offered for a server', offers() is None and a.key(b'o').st['phase'] == 'idle', a.keys_shown())
        ok('q exits 0', a.finish() == 0); ok('0 banned words', not banned(a), banned(a)); out.update(a.verdicts(tag))
    ok('0 changes under HOME at the end', untouched())
    return out, {}, {}


def same_names(cols, rows):
    """MCP servers and files with the same name: no two rows under one heading may read the same, and nothing that tells them apart is cut."""
    tag = f'same names {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-names-{cols}'))
    app, server = os.path.join(home, 'projects/app'), {'command': 'npx'}

    def add(rel, change):
        doc = json.loads(read(os.path.join(home, rel))); change(doc)
        write(os.path.join(home, rel), json.dumps(doc, indent=2))
    for rel in ('.claude.json', '.claude/settings.json', 'projects/app/.mcp.json', 'projects/app/.claude/settings.json'):
        add(rel, lambda doc: doc['mcpServers'].update(docs=server))
    for rel in ('projects/app/.claude/settings.json', 'projects/app/.claude/settings.local.json'):
        add(rel, lambda doc: doc.setdefault('mcpServers', {}).update({'browser-devtools': server}))
    add('.claude.json', lambda doc: doc['projects'].update({os.path.realpath(app): {'mcpServers': {'docs': server}}}))
    for rel, more in (('.codex/config.toml', ''), ('projects/app/.codex/config.toml', '[mcp_servers.idle]\ncommand = "npx"\nenabled = false\n')):
        write(os.path.join(home, rel), read(os.path.join(home, rel)) + '[mcp_servers.docs]\ncommand = "npx"\n' + more)
    before = fingerprint(home)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        a.ready()

        def apart(where, names=None):
            """No two rows of one tool read the same. The app is not believed: the text is taken from the screen."""
            seen, last = {}, None
            a.goto_first()
            while a.st['sel'] != last:
                last = a.st['sel']; l = next(l for l in a.st['list'] if l['on'])
                seen[last] = flat(' '.join(a.region(l['nameX'], l['row'], a.st['widths']['kinds'] + a.st['widths']['items'] - 2 - l['nameX'], l['h']))).strip(); a.key(DOWN)
            tool = lambda i: 'codex' if 'codex' in i else 'claude'
            texts = [(tool(i), t) for i, t in seen.items() if i.startswith(('mcp:', 'file:'))]
            ok(f'{where}: every row reads differently', len(texts) == len(set(texts)), seen)
            if names:
                got = sorted(re.sub(r'^(\S+) (?:on|off|all projects|this project only)(?: · )?', r'\1 ', t).strip() for i, t in seen.items() if t.split(' ')[0] in ('docs', 'idle')); ok(f'{where}: "docs" names its file where only that tells it apart', got == sorted(names), got)
            return seen
        a.open('cat:mcp'); snapshot(a, 'names-mcp')
        apart('MCP Servers', ['docs .claude.json', 'docs settings.json', 'docs app · .claude.json', 'docs .mcp.json', 'docs app · settings.json', 'docs', 'docs app', 'idle'])
        a.home().open('cat:memory', 'memory:claude-code'); apart('Chat Memory, Claude Code')
        a.home().open('cat:files'); seen = apart('Config Files'); ok('Config Files: paths are whole, or whole beside the list', all('…' not in t or a.goto_first().goto(i).says(i[5:]) for i, t in seen.items()), seen)
        a.home().type('/docs').key(ENTER); apart('Search'); snapshot(a, 'names-search'); a.key(ESC)
        a.home().type('/browser-dev').key(ENTER); seen = apart('a long name'); ok('a long name: both files can be read in full beside it', all(a.goto_first().goto(i) and a.says(f) for i, f in ((i, i.split(':', 1)[1].split('#')[0]) for i in seen)), seen); a.key(ESC)
        a.home().key(b'p').open('cat:mcp'); apart('this project, MCP Servers', ['docs .claude.json', 'docs .mcp.json', 'docs settings.json', 'docs', 'idle'])
        a.home().tab('codex').open('cap:codex/files'); apart('this project, Codex')
        ok('q exits 0', a.finish() == 0); ok('0 banned words', not banned(a), banned(a)); out.update(a.verdicts(tag))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def tool_files(cols, rows):
    """What pi, OpenCode, Antigravity and Codex say in their own files: add-ons, shared skills, instructions, what is off."""
    tag = f'tool files {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-tools-{cols}'))
    at = lambda rel: os.path.join(home, rel)
    for label in ('app extension', 'pi agents md'):
        secrets[label] = hashlib.sha256(label.encode()).hexdigest()[:32]
    write(at('.pi/agent/extensions/herdr-state.ts'), f'const token = "{secrets["app extension"]}"\n')
    write(at('.pi/agent/AGENTS.md'), f'password: {secrets["pi agents md"]}\n')
    write(at('.codex/config.toml'), read(at('.codex/config.toml')) + '[plugins."quiet@market"]\n[[skills.config]]\nname = "auto-one"\nenabled = false\n')
    session = lambda: App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=at('projects/app'))
    before = fingerprint(home)
    with session() as a:
        a.ready().open('cat:hooks'); hooks = a.all_rows(); ok('Hooks holds hooks only', {h.split(':')[1] for h in hooks} == {'claude-code', 'codex'}, hooks)
        a.home().open('cat:plugins'); plugins = a.all_rows(); snapshot(a, 'tool-files-plugins')
        ok('Plugins holds each extension and plugin once', sum(p.startswith('plugin:pi:') for p in plugins) == 5 and sum(p.startswith('plugin:opencode:') for p in plugins) == 1, plugins)
        quiet, off = (next(v for i, v in plugins.items() if i.startswith(p)) for p in ('plugin:codex:quiet', 'plugin:codex:codexoff'))
        ok('a plugin that does not say is not called off, and one that says so is', quiet[1].startswith('on or off not stated') and quiet[2] is None and off[1].startswith('off') and [v for i, v in a.all_rows(a.states_).items() if i.startswith(('plugin:codex:quiet', 'plugin:codex:codexoff'))] in ([None, 'off'], ['off', None]), (quiet, off))
        a.goto_first().goto('plugin:pi:herdr-state.ts'); ok('an extension of a removed app is a leftover, and says whose', a.st['list'] and a.rows()[a.st['sel']][2] == 'attention' and a.says('Added by herdr') and a.says('herdr is not installed anymore'), a.text())
        a.find('find:hook:herdr'); ok('it counts with what else that app left', a.rows()['find:hook:herdr'][:2] == ('herdr', '3 leftover items') and a.says('3 leftover items from herdr') and a.says('herdr-state.ts'), a.text())
        a.home().tab('pi'); got = a.all_rows(); ok('pi has no hooks, but extensions', 'cap:pi/hooks' not in got and got['cap:pi/plugins'][:2] == ('Extensions', '5'), got)
        a.goto_first().open('cap:pi/instructions', 'file:~/.pi/agent/AGENTS.md'); ok('its own instructions open without their secret', a.st['mode'] == 'reader' and 'password: <REDACTED>' in a.text(), a.text()); a.key(LEFT)
        a.home().tab('opencode').open('cap:opencode/instructions').goto('file:~/.claude/CLAUDE.md'); ok('opencode reads the file of Claude Code, and says whose it is', a.says('Claude Code'), a.text() + str(a.all_rows()))
        a.home().tab('codex').open('cap:codex/skills'); ok('Codex is not said to have a skill it was told to turn off', a.all_rows()['skill:~/.agents/skills/auto-one'][1] == 'off', a.text()); a.goto('skill:~/.agents/skills/auto-one')
        ok('and its badge agrees', a.says('[Codex: off]'), a.pane())
        ok('q exits 0', a.finish() == 0); ok('0 banned words', not banned(a), banned(a)); out.update(a.verdicts(tag))
    ok('0 changes under HOME', fingerprint(home) == before)
    write(at('.config/opencode/AGENTS.md'), 'Read the notes.\n')
    with session() as a:
        a.ready().open('cat:memory', 'memory:opencode'); ok('with a file of its own, opencode reads that one only', [i for i in a.all_rows() if i.startswith('file:')] == ['file:~/.config/opencode/AGENTS.md'], a.text())
        a.finish(); out.update(a.verdicts(tag + ', own instructions'))
    return out, {}, {}


def contents(root):
    """What is in every file and link, and its mode. Unlike fingerprint(), equal again after a change was undone."""
    return {p: (oct(os.lstat(p).st_mode), os.readlink(p) if os.path.islink(p) else None if os.path.isdir(p) else open(p, 'rb').read()) for d, dirs, files in os.walk(root) for p in (os.path.join(d, n) for n in dirs + files)}


def changes(cols, rows):
    """f previews a fix, Enter or y applies it, u undoes it. Nothing else ever writes."""
    tag = f'changes {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-changes-{cols}'))
    at = lambda rel: os.path.join(home, rel)
    write(at('.codex/takt-notify.sh'), f'#!/bin/sh\nexport TAKT_TOKEN={secrets["script export"]}\n', 0o755)  # its app was removed
    takt = glob.glob('/Applications/*[tT]akt*') or subprocess.run(['pgrep', '-f', r'/\.takt/'], capture_output=True).stdout
    backups, seen = at('.mamemop-backups'), []
    lines = lambda text: sorted(l for l in text.split('\n') if l)  # tables that stood at the end come back after what was added there since
    session = lambda: App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=at('projects/app'))

    def do(*ks):  # each change starts loading again, so let that settle: its frames must not be taken for the answer to a key
        for k in ks:
            a.ready().key(k)
        return a

    def end(name):
        code = a.finish()
        ok(f'{name}: exits 0', code == 0)
        out.update(a.verdicts(f'{tag}, {name}'))
        seen.extend(t for t, (page, _) in a.screens.items() if page.startswith('change:'))

    def page_of(*path):  # from the first screen down to one row
        while a.st['phase'] != 'idle':
            do(ESC)
        a.ready().home()
        for i, step in enumerate(path):
            if step.startswith('tab:'):
                a.tab(step[4:]); continue
            a.ready().goto_first().goto(step)
            i < len(path) - 1 and a.key(ENTER)

    settings, config, skills = at('.claude/settings.json'), at('.codex/config.toml'), at('.claude/skills')
    linked = lambda n: os.path.islink(f'{skills}/{n}') and os.path.samefile(f'{skills}/{n}', at(f'.agents/skills/{n}'))
    off = lambda: json.loads(read(settings))['enabledPlugins']
    LINK, FOLDERS, PLUGIN = ['tab:claude-code', 'cap:claude-code/skills', 'skill:~/.agents/skills/demo'], ['cat:files', 'file:~/.codex/config.toml'], ['cat:plugins', 'plugin:claude-code:offplugin']
    # name, where, what the preview says, what is true on disk once it is applied, is a row gone then, does the undo copy hold private values
    TARGETS = [
        ('missing skill shortcut', LINK, ['Add 1 shortcut for Claude Code', '~/.claude/skills/demo'], lambda: linked('demo') and not os.path.lexists(f'{skills}/manual-0'), False, False),
        ('deleted Codex folders', FOLDERS, ['Remove 2 deleted folders from Codex config', '/no/such/folder/one', '/no/such/folder/two', '~/.codex/config.toml'], lambda: '/no/such' not in read(config) and 'enabled = false' in read(config) and secrets['toml args'] in read(config), False, True),
        ('disabled plugin', PLUGIN, ['Remove 1 disabled plugin from settings', 'offplugin@market'], lambda: off() == {'onplugin@market': True} and json.loads(read(settings))['env']['OPENCODE_API_KEY'] == secrets['settings env key'], True, True),
        ('broken shortcut', ['look', 'find:shortcut'], ['Delete 1 broken shortcut', '~/.claude/skills/ghost', 'Claude Code, opencode'], lambda: not os.path.lexists(f'{skills}/ghost'), True, False),
        ('broken shortcut, from its tool', ['tab:claude-code', 'cap:claude-code/skills', 'find:shortcut'], ['Delete 1 broken shortcut', '~/.claude/skills/ghost'], lambda: not os.path.lexists(f'{skills}/ghost'), True, False),
        ('leftover script', ['cat:hooks', 'hook:codex:script:plain.sh'], ['Delete 1 leftover script', '~/.codex/plain.sh', 'No Codex setting uses this'], lambda: not os.path.exists(at('.codex/plain.sh')) and os.path.exists(at('.codex/herdr-helper.sh')), True, True),
    ] + ([] if takt else [('hook of a removed app', ['look', 'find:hook:takt'], ['Delete 1 leftover script', '~/.codex/takt-notify.sh'], lambda: not os.path.exists(at('.codex/takt-notify.sh')), True, True)])
    if takt:
        out[f'{tag}: SKIP hook of a removed app (takt is on this Mac)'] = None

    before, calls = fingerprint(home), codex_calls()
    with session() as a:
        a.ready()
        for name, path, words, *_, private in TARGETS:
            page_of(*path); was = a.text()
            ok(f'{name}: the footer offers f', 'f fix' in a.keys_shown(), was)
            a.key(b'f'); t = a.pane(); shown = a.text()
            ok(f'{name}: f says what would change, over the whole width', a.st['page'] == 'change:preview' and a.st['mode'] == 'dialog' and 'Nothing has changed yet' in t and all(a.says(w) for w in words) and 'Undo copy ~/.mamemop-backups' in t, shown)
            ok(f'{name}: the footer names both answers', a.keys_shown()[:2] == ['Enter apply', 'Esc cancel'], a.keys_shown())
            ok(f'{name}: it warns about private values only when there are some', ('holds private values' in t) == private, t)
            a.type('jkhlgGbvp123?furnot/').keys(SPACE, TAB, BACKTAB, RIGHT)
            ok(f'{name}: no other key does anything', a.text() == shown)
            for close in (ESC, LEFT, BKSP):
                a.key(close); back = a.text() == was; a.key(b'f')
                ok(f'{name}: {close!r} cancels, back to the same screen', back and a.text() == shown, was)
            a.key(ESC)
        page_of(*FOLDERS); a.key(b'f\r')
        ok('Enter that arrives together with f, before the preview was seen, applies nothing', a.st['page'] == 'change:preview'); a.key(ESC)
        for path in (['look', 'find:secret'], ['look', 'find:changes'], ['look', 'find:hook:Acme Helper'], ['cat:skills'], ['cat:skills', 'skill:~/.agents/skills/demo'], ['cat:plugins', 'plugin:codex:codexoff']):
            page_of(*path); was = a.text(); a.type('fyu'); ok(f'f, y and u do nothing on {path[-1]}', a.text() == was and 'f fix' not in a.keys_shown())
        page_of('cat:files', 'file:~/.codex/config.toml'); a.key(ENTER); was = a.text(); a.type('fyu'); ok('f, y and u do nothing inside a file', a.text() == was); a.key(ESC)
        a.type('/fuy'); ok('f, u and y are letters while searching', a.st['filter'] == 'fuy' and a.st['typing'], a.text()); a.key(ESC)
        ok('previews and cancelling: 0 changes under HOME', fingerprint(home) == before)
        end('previews')

    original = contents(home)
    with session() as a:
        a.ready()
        for i, (name, path, words, applied, gone, private) in enumerate(TARGETS):
            page_of(*path); sel = a.st['sel']
            do(b'f', b'y' if i % 2 else ENTER); t = a.pane()
            ok(f'{name}: applied on disk', a.st['page'] == 'change:result' and 'Press u to undo' in t and applied(), a.text())
            ok(f'{name}: the result warns about a private copy only when there is one', ('undo copy holds private values' in t) == private, t)
            saved = [os.path.join(d, n) for d, dirs, files in os.walk(backups) for n in dirs + files]
            ok(f'{name}: one undo copy, for this user only', len(os.listdir(backups)) == 1 and all(os.lstat(p).st_mode & 0o077 == 0 for p in [backups, *saved]), saved)
            do(ENTER); a.ready(); ok(f'{name}: the list shows it at once', (a.st['sel'] != sel) == gone and 'u undo' in a.keys_shown() and ('f fix' not in a.keys_shown() or gone), a.text())
            do(b'u'); t = a.pane(); ok(f'{name}: u later asks first', a.st['page'] == 'change:preview' and 'Undo the last change' in t and 'edited after' not in t, a.text())
            do(ESC); ok(f'{name}: and can be cancelled', applied() and a.st['mode'] == 'columns')
            do(b'u', ENTER); ok(f'{name}: undone on disk to the last byte, no copy left', contents(home) == original and 'Everything is back as it was' in a.pane() and 'undo copy was deleted' in a.pane(), a.text())
            do(ESC).ready(); page_of(*path); do(b'f', ENTER); done = applied(); do(b'u')  # and again, with the one key
            ok(f'{name}: u on the result undoes it with one key', done and contents(home) == original and 'Undone.' in a.pane(), a.text())
            do(ENTER); a.ready(); ok(f'{name}: the same row is back and selected', a.st['sel'] == sel, (sel, a.st['sel']))
        ok('nothing is left to undo', do(b'u').st['mode'] == 'columns' and 'u undo' not in a.keys_shown()); ok('codex was not started', codex_calls() == calls)
        end('apply and undo')

    with session() as a:  # two changes, undone in turn; then edits made elsewhere
        a.ready(); page_of(*LINK); do(b'f', ENTER, ENTER); page_of(*LINK[:2], 'skill:~/.agents/skills/manual-0'); do(b'f', ENTER, ENTER); both = linked('demo') and linked('manual-0')
        do(b'u', ENTER, ENTER); half = linked('demo') and not os.path.lexists(f'{skills}/manual-0')
        do(b'u', ENTER, ENTER); ok('two changes are undone one by one, latest first', both and half and contents(home) == original)
        page_of(*FOLDERS); do(b'f', ENTER); was = original[config][1].decode(); write(config, read(config) + '# added by hand\n'); do(b'u'); t = a.pane()
        ok('u warns when the file was edited since, instead of undoing', a.st['page'] == 'change:preview' and '~/.codex/config.toml was edited after this change' in t and 'added by hand' in read(config), a.text())
        ok('and says that the later edit stays', 'Only what this app changed goes back. Your later edits stay.' in t and 'takes back what this app changed, and nothing else' in t, t)
        do(ENTER); t = a.pane(); ok('and once confirmed takes back its own change only', 'Undone. Your later edits are still there.' in t and 'Everything is back' not in t and lines(read(config)) == lines(was + '# added by hand\n') and not os.path.exists(backups), a.text())
        do(ESC); write(config, was); ok('nothing else was touched', contents(home) == original); page_of('look', 'find:shortcut'); do(b'f', ENTER, b'u', ESC)  # reads everything again
        page_of(*FOLDERS); do(b'f', ENTER); write(config, read(config) + '[projects."/no/such/folder/one"]\ntrust_level = "untrusted"\n'); held = read(config); do(b'u'); t = a.pane()
        ok('an edit in the same place is never overwritten: u says so and offers nothing', a.st['page'] == 'change:preview' and 'cannot be undone right now' in t and '~/.codex/config.toml was edited after this change, in the same place.' in t and 'Enter apply' not in a.keys_shown() and len(os.listdir(backups)) == 1, a.text())
        do(b'y', ENTER); ok('and no key does it anyway', read(config) == held and len(os.listdir(backups)) == 1, a.text())
        write(config, held.replace('[projects."/no/such/folder/one"]\ntrust_level = "untrusted"\n', '')); do(ESC, b'u', ENTER); ok('once that edit is gone, u works again', 'Undone.' in a.pane() and contents(home) == original, a.text())
        os.makedirs(backups, 0o700); write(f'{backups}/lock', f'{os.getpid()}-0a0a0a0a', 0o600); page_of('look', 'find:shortcut'); do(b'f', ENTER); t = a.pane(); shutil.rmtree(backups)
        ok('while another window changes files, nothing is written and it says so', 'Nothing was changed' in t and 'Another mamemop is changing files right now' in t and contents(home) == original, a.text())
        do(ESC)
        page_of(*FOLDERS); do(b'f'); write(config, read(config).replace('/no/such/folder/one', home)); mine = read(config)
        do(ENTER); ok('files that changed under an open preview are shown again, not written', a.st['page'] == 'change:preview' and 'the preview was updated' in a.pane() and 'Remove 1 deleted folder' in a.pane() and 'cannot be fixed' not in a.pane() and read(config) == mine, a.text())
        do(ESC); write(config, mine.replace(home, '/no/such/folder/one')); page_of('look', 'find:shortcut'); os.chmod(skills, 0o555)
        do(b'f', ENTER); t = a.pane(); os.chmod(skills, 0o755)
        ok('a change that fails says so and leaves nothing behind', 'Nothing was changed' in t and '~/.claude/skills cannot be opened or changed with your permissions.' in t and not os.path.exists(backups) and contents(home) == original, a.text())
        do(ESC); end('edits made elsewhere')

    # something else writes while a preview is open, or between a change and its undo
    demo, asks = f'{skills}/demo', lambda: a.st['page'] == 'change:preview' and 'the preview was updated' in a.pane()
    stuck = lambda t: 'cannot be undone right now' in t and 'Enter apply' not in a.keys_shown()
    kept = lambda: len(os.listdir(backups)) == 1 if os.path.isdir(backups) else False
    with session() as a:
        a.ready(); page_of(*LINK); do(b'f', ENTER, ENTER, b'u'); leads = os.readlink(demo); os.unlink(demo); write(f'{demo}/SKILL.md', 'mine'); do(ENTER); t = a.pane()
        ok('race: a folder put in place of the shortcut stops the undo and is shown', asks() and stuck(t) and '~/.claude/skills/demo was edited after this change' in t and read(f'{demo}/SKILL.md') == 'mine' and kept(), a.text())
        do(ESC); shutil.rmtree(demo); os.symlink('../../.agents/skills/manual2', demo)
        do(b'u'); ok('race: a shortcut that now leads elsewhere stops it too', stuck(a.pane()) and '~/.claude/skills/demo was edited after this change' in a.pane() and os.path.islink(demo), a.text())
        do(ENTER); ok('race: and is not removed', os.path.islink(demo) and kept(), a.text())
        os.unlink(demo); os.symlink(leads, demo); do(ESC, b'u', ENTER); ok('race: with the shortcut as it was, u works again', 'Undone.' in a.pane() and not os.path.lexists(demo) and contents(home) == original, a.text())

        page_of(*FOLDERS); do(b'f', ENTER, ENTER, b'u'); write(config, read(config) + '# new work\n'); do(ENTER)
        ok('later: an edit made while the undo preview is open stops it', asks() and 'config.toml was edited after this change' in a.pane() and '# new work' in read(config) and kept(), a.text())
        do(ENTER); ok('later: confirming what is now shown undoes it, and the edit stays', 'Undone. Your later edits' in a.pane() and lines(read(config)) == lines(was + '# new work\n'), a.text())
        do(ESC); write(config, was); page_of('look', 'find:shortcut'); do(b'f', ENTER, b'u', ESC)
        page_of(*FOLDERS); do(b'f', ENTER); os.chmod(config, 0o600); do(b'u')
        ok('mode: changed permissions are a reason to ask', a.st['page'] == 'change:preview' and 'config.toml was edited after this change' in a.pane() and os.stat(config).st_mode & 0o777 == 0o600 and kept(), a.text())
        do(ENTER); ok('mode: the content goes back, and the permissions stay as they were set', read(config) == was and os.stat(config).st_mode & 0o777 == 0o600, a.text()); os.chmod(config, 0o644); ok('mode: nothing else was touched', contents(home) == original)

        page_of(*LINK); do(b'f', ENTER); os.chmod(skills, 0o555)
        for how, ks in (('at once', [b'u']), ('later', [ESC, b'u', ENTER])):
            do(*ks); t = a.pane(); ok(f'deny: an undo {how} that cannot remove the shortcut says so and keeps the copy', stuck(t) and '~/.claude/skills cannot be opened or changed with your permissions.' in t and 'Everything is back' not in t and os.path.islink(demo) and kept(), a.text())
        os.chmod(skills, 0o755); do(ESC, b'u', ENTER); ok('deny: trying again works', 'Undone.' in a.pane() and contents(home) == original, a.text())

        # A folder that cannot be opened hides what is in it. Look at the disk only once it is open again.
        for how, first, ks in (('at once', [], [b'u']), ('later', [ESC], [b'u']), ('from an open preview', [ESC, b'u'], [ENTER])):
            page_of(*LINK); do(b'f', ENTER, *first)
            try:
                os.chmod(skills, 0); do(*ks); t = a.pane(); full = a.text(); copy = kept(); again = do(ESC, b'u').pane()
            finally:
                os.chmod(skills, 0o755)
            ok(f'locked: an undo {how} in a folder it cannot open says so', all('cannot be undone right now' in x and 'cannot be opened or changed with your permissions.' in x and not re.search(r'Undone\.|was deleted|missing or damaged|was edited', x) for x in (t, again)), full)
            ok(f'locked: an undo {how} keeps the shortcut and the copy', copy and kept() and os.path.islink(demo), full)
            do(ESC, b'u', ENTER); ok(f'locked: after an undo {how}, trying again works and deletes the copy', 'Undone.' in a.pane() and contents(home) == original and not os.path.exists(backups), a.text())

        for how in ('before u', 'after u'):
            page_of(*FOLDERS); do(b'f', ENTER); applied_config = read(config)
            if how == 'after u':
                do(ESC, b'u')
            shutil.rmtree(os.path.join(backups, os.listdir(backups)[0], 'data')); do(ENTER if how == 'after u' else b'u'); t = a.pane()
            ok(f'missingcopy, {how}: it says the copy is unusable and promises nothing', 'is missing or damaged' in t and 'cannot be undone here' in t and not re.search(r'safe|try again|Undone\.', t) and 'Enter apply' not in a.keys_shown() and read(config) == applied_config, a.text())
            do(ESC); ok(f'missingcopy, {how}: u is no longer offered', 'u undo' not in a.keys_shown())
            shutil.rmtree(backups); write(config, original[config][1].decode()); page_of('look', 'find:shortcut'); do(b'f', ENTER, b'u', ESC)  # reads everything again

        page_of(*PLUGIN); do(b'f'); listed = 'offplugin@market' in a.pane()
        installed = write(at('.claude/plugins/installed_plugins.json'), json.dumps({'plugins': {'offplugin@market': [{'version': '1'}]}})); held = read(settings)
        do(ENTER); t = a.pane(); ok('newinstall: a plugin installed meanwhile stays in the settings', listed and asks() and 'Nothing here can be fixed automatically' in t and 'Enter apply' not in a.keys_shown() and read(settings) == held and not os.path.exists(backups), a.text())
        do(ENTER, b'y'); ok('newinstall: and cannot be confirmed any more', read(settings) == held and not os.path.exists(backups)); do(ESC); shutil.rmtree(os.path.dirname(installed))

        write(config, '[projects."/no/such/folder/one"]\ntrust_level = "trusted"\n'); page_of('look', 'find:shortcut'); do(b'f', ENTER, b'u', ESC)
        page_of(*FOLDERS); do(b'f'); calm = 'private values' not in a.pane()
        write(config, read(config) + f'[mcp_servers.demo.env]\nDEMO_API_KEY = "{secrets["toml env"]}"\n'); held = read(config)
        do(ENTER); ok('private: a key added meanwhile is warned about before anything is copied', calm and asks() and 'config.toml holds private values' in a.pane() and read(config) == held and not os.path.exists(backups), a.text())
        do(ENTER); ok('private: confirming the warning applies it', '/no/such' not in read(config) and 'undo copy holds private values' in a.pane())
        do(b'u'); ok('private: and undo deletes the copy', read(config) == held and not os.path.exists(backups)); write(config, original[config][1].decode())
        end('writes from elsewhere')

    # a mamemop that was stopped in the middle of a change: the next one puts it back after its first screen
    manifest = lambda: os.path.join(backups, os.listdir(backups)[0], 'manifest.json')
    def interrupted(*path):
        page_of(*path); do(b'f', ENTER, ENTER); m = json.loads(read(manifest())); m.update(state='applying', pid=99999999); write(manifest(), json.dumps(m), 0o600)
    with session() as a:
        a.ready(); interrupted(*FOLDERS); end('stopped halfway')
    with session() as a:
        a.wait(lambda: a.st['page'] == 'change:result'); a.ready(); t = a.pane()
        ok('stopped halfway: the next start puts it back and says so', 'An unfinished change was put back' in t and 'files are as they were before it' in t and contents(home) == original, a.text())
        do(ENTER); ok('stopped halfway: closing it leads to the first screen, with nothing to undo', a.st['mode'] == 'columns' and 'u undo' not in a.keys_shown(), a.text())
        interrupted(*FOLDERS); write(config, read(config) + '[projects."/no/such/folder/one"]\ntrust_level = "untrusted"\n'); held = read(config); end('put back')
    for n in (1, 2):
        with session() as a:
            a.wait(lambda: a.st['page'] == 'change:result'); a.ready(); t = a.pane()
            ok(f'stopped halfway, then edited, start {n}: nothing is overwritten, and it says where the files are', 'An unfinished change needs a look' in t and 'in the same place.' in t and '~/.mamemop-backups/' in t and read(config) == held and kept(), a.text())
            do(ENTER); end(f'cannot be put back, start {n}')
    shutil.rmtree(backups); write(config, was)

    # settings kept in a Git folder of their own, with work that is only on this Mac
    os.makedirs(at('dotfiles')); os.rename(config, at('dotfiles/config.toml')); os.symlink('../dotfiles/config.toml', config)
    for args in (['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x']):
        subprocess.run(['git', '-C', at('dotfiles'), *args], check=True, env=dict(CLEAN_ENV, HOME=home, GIT_CONFIG_GLOBAL='/dev/null'))
    write(at('dotfiles/draft.txt'), 'x'); original = contents(home)
    with session() as a:
        a.ready(); page_of(*FOLDERS); do(b'f'); ok('it warns about a Git folder with work that is only here', '~/dotfiles is a Git folder with no online copy, 1 unsaved edit.' in a.pane(), a.text())
        do(ESC); ok('and cancelling changes nothing', contents(home) == original)
        do(b'f', ENTER); ok('the shortcut to the settings file survives', os.path.islink(config) and '/no/such' not in read(config))
        do(b'u'); ok('and undo restores the file behind it', contents(home) == original, a.text()); end('settings in a Git folder')
    ban = sorted({b.pattern for t in seen for b in BANNED if b.search(t)})
    ok(f'0 banned words on {len(seen)} preview and result screens', len(seen) > 20 and not ban, ban)
    return out, {}, {}


def inodes(root):
    """The number, mode, size, time and target of every file, folder and link below here. A folder that was moved and put back has the same; a copy has not."""
    return {p: (s.st_ino, s.st_mode, s.st_size if not os.path.isdir(p) else 0, s.st_mtime_ns if p not in (root, os.path.dirname(p)) else 0, os.readlink(p) if os.path.islink(p) else None)
            for d, dirs, files in os.walk(root) for p in (os.path.join(d, n) for n in dirs + files) for s in [os.lstat(p)]}


TWIN, TWIN_HERE = 'skill:~/.claude/skills/twin', 'skill:~/projects/app/.claude/skills/twin'


def twins(home):
    """Two skills with one name: one for all projects, one of the project. Antigravity has the first one in the project too, so a page of the project lists both."""
    for rel, what in (('.claude/skills', 'For all projects.'), ('projects/app/.claude/skills', 'Of the project.')):
        write(os.path.join(home, rel, 'twin/SKILL.md'), f'---\nname: twin\ndescription: {what}\n---\n')
    os.makedirs(os.path.join(home, 'projects/app/.gemini/skills'), exist_ok=True); os.symlink(os.path.join(home, '.claude/skills/twin'), os.path.join(home, 'projects/app/.gemini/skills/twin'))


def one_of_twins(a, ok, row, do, blocked, key, untouched, changed):
    """d or o is about the selected one of two skills with one name. When that is not in the scope of the page, it is refused. Ends on This Mac, with nothing changed."""
    name, ways = key.decode(), (('All', 'cat:skills'), ('Claude Code', 'tab:claude-code', 'cap:claude-code/skills'))
    for scope, good, bad, says in ((0, TWIN, TWIN_HERE, 'belongs to this project, not to all projects'), (1, TWIN_HERE, TWIN, 'is there for all projects, and not a skill of this one')):
        where = ('This Mac', 'a project')[scope]
        for tab, *way in ways:
            row(bad, *way); do(key); snapshot(a, f'twin-{name}-{scope}-{tab}')
            ok(f'{name}, {where}, {tab}: the skill of the same name in the other scope is refused, with the key that helps', blocked(says, 'then p to switch'), a.text())
            do(b'y', ENTER); ok(f'{name}, {where}, {tab}: and no key does it anyway', untouched(), a.text())
            if tab == 'All':
                do(TAB); ok(f'{name}, {where}: nor for Claude Code alone', blocked(says, 'then p to switch'), a.text()); do(b'y'); ok(f'{name}, {where}: and nothing is different', untouched(), a.text())
            row(good, *way); do(key); ok(f'{name}, {where}, {tab}: the one of this scope still works', 'y apply' in a.keys_shown() and a.says(changed[scope]) and not a.says('This cannot be done here'), a.text())
            do(b'y'); ok(f'{name}, {where}, {tab}: y does it', a.st['page'] == 'change:result' and not untouched(), a.text())
            do(b'u'); ok(f'{name}, {where}, {tab}: and u undoes it', untouched(), a.text()); do(ENTER)
        row('cat:skills'); a.home().key(b'p'); a.ready()


def skill_delete(cols, rows):
    """d deletes a skill: what the preview says, that only a y after it does it, that u gives back the very same folder, and when it is refused."""
    tag = f'skill delete {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-delete-{cols}-{rows}'))
    at = lambda rel: os.path.join(home, rel)
    settings, config, backups, app = at('.claude/settings.json'), at('.codex/config.toml'), at('.mamemop-backups'), at('projects/app')
    AUTO, ONLY = 'skill:~/.agents/skills/auto-one', 'skill:~/projects/app/.claude/skills/app-skill'
    folder, shortcut = at('.agents/skills/auto-one'), at('.claude/skills/auto-one')
    if not os.path.islink(shortcut):
        os.makedirs(os.path.dirname(shortcut), exist_ok=True); os.symlink(folder, shortcut)
    write(at('.agents/skills/auto-one/scripts/run.sh'), '#!/bin/sh\n', 0o755); write(at('.agents/skills/auto-one/inner/SKILL.md'), '---\nname: inner\ndescription: x\n---\n')
    os.makedirs(at('.gemini/config/skills'), exist_ok=True)
    if not os.path.lexists(at('.gemini/config/skills/auto-one')):
        os.symlink(folder, at('.gemini/config/skills/auto-one'))
    write(at('.claude/commands/auto-one.md'), 'x\n'); twins(home)
    kept = lambda: glob.glob(os.path.join(backups, '*', 'data', 'tree-*', 'scripts/run.sh'))
    gone = lambda: (not os.path.lexists(shortcut), not os.path.lexists(folder))
    original, numbers, before, calls = contents(home), inodes(folder), fingerprint(home), codex_calls()
    same = lambda: contents(home) == original and inodes(folder) == numbers
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        def do(*ks):
            for k in ks:
                a.ready().key(k)
            return a.ready()

        def row(id_, *way):
            a.ready()
            while a.st['phase'] != 'idle':
                do(ESC)
            a.ready().home()
            for w in way:
                a.tab(w[4:]) if w.startswith('tab:') else a.goto(w).key(ENTER)
            return a.goto_first().goto(id_)
        both = lambda: row(AUTO, 'cat:skills')
        offered = lambda: 'd delete' in a.keys_shown()

        # where it is offered
        both(); ok('a skill has d in the footer, and no key that matters is cut', offered() and {'← column', '↑↓ move', 'Enter read', 'o turn off', 'Tab agent', '/ search', '? keys', 'q quit'} <= set(a.keys_shown()) and not a.st.get('footCut'), a.keys_shown())
        for tool in ('claude-code', 'codex'):
            row(AUTO, f'tab:{tool}', f'cap:{tool}/skills'); ok(f'{tool} has it too', offered(), a.keys_shown())
        for tool in ('pi', 'opencode', 'antigravity'):
            row(AUTO, f'tab:{tool}', f'cap:{tool}/skills'); ok(f'{tool} does not, and d does nothing there', not offered() and a.key(b'd').st['phase'] == 'idle', a.keys_shown())
        row('cat:skills'); ok('nor does the first column', not offered() and a.key(b'd').st['phase'] == 'idle', a.keys_shown())
        both(); a.type('/d'); ok('while searching, d is a letter', a.st['filter'] == 'd' and a.st['typing'], a.text()); a.key(ESC)

        # the preview
        both(); was = a.text(); do(b'd'); shown = a.text(); snapshot(a, 'delete-preview')
        ok('it says what goes, from where, and who else reads it', a.st['page'] == 'change:preview' and a.st['title'] == 'Delete' and all(a.says(w) for w in ('Delete auto-one', 'For Claude Code and Codex', 'Scope This Mac', 'Goes away', '~/.claude/skills/auto-one', '~/.agents/skills/auto-one', 'Also read by', '~/.mamemop-backups')), a.text())
        ok('the footer names y, Tab and Esc, and not Enter', a.keys_shown()[:3] == ['y apply', 'Tab tools', 'Esc cancel'] and not any(k.startswith('Enter') for k in a.keys_shown()), a.keys_shown())
        said = [a.text()]
        while a.st.get('scroll', 0) is not None and len(said) < 12:
            a.key(DOWN)
            if a.text() == said[-1]:
                break
            said.append(a.text())
        whole = re.sub(r'\s', '', ''.join(said)); ok('and what it means for everything else', all(re.sub(r'\s', '', w) in whole for w in ('Another skill is in this folder', 'inner', '/auto-one will run the command with the same name', '(Antigravity)', 'never deleted by itself', 'were not looked for')), said)
        do(ESC); both(); do(b'd', ENTER); a.type('jkhgGbvpfurnot/d'); do(PGUP, PGUP); ok('Enter deletes nothing, and no other key does', a.text() == shown and fingerprint(home) == before, a.text())
        for close in (ESC, LEFT, BKSP):
            do(close); back = a.text() == was; do(b'd'); ok(f'{close!r} cancels, back to the same screen', back and a.text() == shown, was)
        do(ESC); a.key(b'dy'); do(); ok('a y that arrives together with d, before the preview was seen, deletes nothing', a.st['page'] == 'change:preview' and fingerprint(home) == before, a.text())
        ok('previews: 0 changes under HOME', fingerprint(home) == before and not os.path.exists(backups))

        # y and u
        do(b'y'); t = a.pane(); snapshot(a, 'delete-result')
        ok('y deletes the folder and the link, and says where they are', a.st['page'] == 'change:result' and gone() == (True, True) and 'Deleted auto-one' in t and 'Press u to undo' in t and 'stays there until' in t, a.text())
        ok('one undo copy, for this user only, with the very folder in it', len(os.listdir(backups)) == 1 and os.stat(backups).st_mode & 0o077 == 0 and [os.lstat(p).st_ino for p in kept()] == [numbers[os.path.join(folder, 'scripts/run.sh')][0]], os.listdir(backups))
        do(ENTER); ok('the row is gone, another one is selected, and u is there', a.st['page'] == 'cat:skills' or a.st['sel'] != AUTO, a.text()); ok('it is in no list any more', AUTO not in a.all_rows(a.states_) and 'u undo' in a.keys_shown() and not a.st.get('footCut'), a.keys_shown())
        do(b'u'); ok('u in the list asks first', a.st['page'] == 'change:preview' and 'Undo the last change' in a.pane() and gone() == (True, True), a.text())
        do(ENTER); ok('and gives back the very same folder, link and settings', same() and 'Everything is back as it was' in a.pane() and not os.path.exists(backups), a.text()); do(ENTER)
        both(); do(b'd', b'y', b'u'); ok('u on the result does it at once', same() and 'Undone.' in a.pane(), a.text()); do(ENTER); ok('and the row is there again, selected', a.st['sel'] == AUTO, a.text())

        # one tool: what the other one needs is not taken away
        blocked = lambda *says: a.st['page'] == 'change:preview' and all(a.says(x) for x in ('This cannot be done here', *says)) and 'y apply' not in a.keys_shown()
        both(); do(b'd', TAB); ok('Tab: only Claude Code, only the link goes', a.says('For only Claude Code') and a.says('This is only a link. The skill itself stays in ~/.agents/skills/auto-one') and 'y apply' in a.keys_shown(), a.text())
        do(b'y'); ok('and only that is deleted', gone() == (True, False), a.text()); do(b'u'); ok('and comes back', same(), a.text()); do(ENTER)
        row(AUTO, 'tab:codex', 'cap:codex/skills'); do(b'd'); snapshot(a, 'delete-refused'); now = fingerprint(home)
        ok('for Codex alone it is refused, with what would stop working, and off is offered instead', blocked('For only Codex', '~/.claude/skills/auto-one (Claude Code)', 'then o to turn it off instead'), a.text()); do(b'y', ENTER); ok('and no key does it anyway', fingerprint(home) == now and not os.path.exists(backups), a.text())
        do(TAB); ok('Tab leads to where it works', 'y apply' in a.keys_shown() and a.says('For Claude Code and Codex'), a.text()); do(ESC)

        # with a rule and a setting for it
        a.home().tab('all'); held = read(settings), read(config); write(settings, json.dumps({**json.loads(held[0]), 'skillOverrides': {'auto-one': 'off', 'manual2': 'off'}}, indent=2)); write(config, held[1] + f'\n[[skills.config]]\npath = {json.dumps(os.path.join(folder, "SKILL.md"))}\nenabled = false\n')
        set_, lists = contents(home), len(codex_lists()); do(b'r'); both(); a.key(b'd'); t = a.pane(); ok('with a rule Codex is asked, and that is said', 'Checking with Codex' in t, a.text()); do()
        ok('the settings for it go too', all(a.says(w) for w in ('skillOverrides.auto-one: off → not set', '~/.codex/config.toml', 'the rule for this skill goes away')), a.text()); snapshot(a, 'delete-settings')
        do(b'y'); ok('on disk as well, and nothing else', gone() == (True, True) and json.loads(read(settings))['skillOverrides'] == {'manual2': 'off'} and 'skills.config' not in read(config) and read(config).startswith(held[1].rstrip()), a.text())
        write(config, read(config) + '\n[projects."/later"]\ntrust_level = "trusted"\n'); do(ENTER, b'u', ENTER); ok('an edit made since stays, and all the rest is back', 'Your later edits are still there' in a.pane() and '"/later"' in read(config) and 'skills.config' in read(config) and inodes(folder) == numbers and read(settings) == set_[settings][1].decode(), a.text())
        do(ENTER); write(settings, held[0]); write(config, held[1]); do(b'r')

        # what changes while it is open, and after it
        both(); do(b'd'); write(os.path.join(folder, 'late.txt'), 'x'); do(b'y'); ok('a file that turned up meanwhile stops it, and the preview is made again', a.st['page'] == 'change:preview' and 'the preview was updated' in a.pane() and gone() == (False, False), a.text())
        os.unlink(os.path.join(folder, 'late.txt')); do(b'y'); do(b'y'); ok('confirming what is there now does it', gone() == (True, True), a.text())
        write(os.path.join(folder, 'SKILL.md'), '---\nname: auto-one\ndescription: New.\n---\n'); do(ENTER, b'u'); ok('a new skill in its place is not written over', 'This change cannot be undone right now' in a.pane() and a.says('is taken by something new') and 'Enter apply' not in a.keys_shown() and len(kept()) == 1 and not os.path.lexists(shortcut), a.text())
        do(ESC); shutil.rmtree(folder); do(b'u', ENTER); ok('and once it is gone, u works', same(), a.text()); do(ENTER)
        both(); do(b'd', TAB, b'y', ENTER); os.rename(folder, folder + '.away'); do(b'u', ENTER); ok('a link that is back but leads nowhere is not called a success', a.st['page'] == 'change:result' and 'Put back, but this skill still does not work' in a.pane() and 'The undo copy was not deleted' in a.pane() and os.path.islink(shortcut) and len(os.listdir(backups)) == 1 and a.st['speech'] is not None, a.text())
        do(ENTER); os.rename(folder + '.away', folder); shutil.rmtree(backups); do(b'r')

        # this project
        row(ONLY, 'cat:skills'); do(b'd'); ok('a skill of the project is not deleted for all of this Mac, and it says which key helps', blocked('belongs to this project', 'then p to switch'), a.text()); do(ESC)
        one_of_twins(a, ok, row, do, blocked, b'd', lambda: same() and not os.path.exists(backups), ('~/.claude/skills/twin', '~/projects/app/.claude/skills/twin'))
        a.home().key(b'p'); a.open('cat:skills').goto(ONLY); do(b'd'); ok('in a project: its own folder', a.says('Scope This project: app') and a.says('~/projects/app/.claude/skills/app-skill') and 'y apply' in a.keys_shown(), a.text())
        do(b'y'); ok('in a project: it is gone', not os.path.exists(os.path.join(app, '.claude/skills/app-skill')), a.text()); do(b'u'); ok('in a project: and back', same(), a.text()); do(ENTER)
        code = a.finish(); ok('it ends well', code == 0, code); ok('0 banned words', not banned(a), banned(a)); out.update(a.verdicts(tag))
    ok('0 changes left under HOME, and codex never ran on its own folder but for r', same() and codex_calls() == calls + 3, codex_calls() - calls)
    global EXPECTED_CODEX_CALLS
    EXPECTED_CODEX_CALLS += 3  # the three r above. A number, not what was counted, so that any other call still fails the invariants
    with App(*MIN_SIZE, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        a.ready().open('cat:skills').goto(AUTO).key(b'd').ready(); seen = a.keys_shown(); snapshot(a, 'delete-smallest'); a.key(b'y').ready().key(ENTER).ready(); a.goto_first().goto('skill:~/.agents/skills/manual2'); foot = a.keys_shown(); cut = a.st.get('footCut')
        ok('the smallest window has every key that matters', seen[:3] == ['y apply', 'Tab tools', 'Esc cancel'] and 'q quit' in seen and {'← column', '↑↓ move', 'Enter read', 'd delete', 'u undo', 'Tab agent', '/ search', '? keys', 'q quit'} <= set(foot) and not cut, (seen, foot))
        a.key(b'u').ready().key(ENTER).ready(); a.finish(); out.update(a.verdicts(f'{tag}, {MIN_SIZE[0]}x{MIN_SIZE[1]}'))
    away = at('projects/app/.claude/skills/app-skill')
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=away) as a:
        a.ready().key(b'p').ready().open('cat:skills').goto(ONLY).key(b'd').ready(); ok('started in the folder itself: refused', a.says('is the folder that mamemop was started in') and 'y apply' not in a.keys_shown(), a.text()); a.finish(); out.update(a.verdicts(f'{tag}, inside'))
    ok('and still nothing is different', same())

    # several skills with one name: which is which
    md = lambda rel, body='Body.': write(at(f'{rel}/SKILL.md'), f'---\nname: {rel.split("/")[-1]}\ndescription: x\n---\n{body}\n')
    places = ('.claude/skills', '.agents/skills', '.codex/skills')
    for d in places:
        md(f'{d}/tri', 'Another body.' if d == '.agents/skills' else 'Body.'); md(f'{d}/sealed'); md(f'{d}/pipe')
        write(at(f'{d}/sealed/.env'), 'A=1\n'); os.mkfifo(at(f'{d}/pipe/wait'))
    said = lambda n, *labels: all(a.says(f'~/{d}/{n} {label}') for d, label in zip(places, labels))
    left = lambda n: [os.path.lexists(at(f'{d}/{n}')) for d in places]
    contents_of = lambda n: [read(at(f'{d}/{n}/SKILL.md')) for d in places] + [read(settings), read(config)]
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        def press(n, k):
            while a.ready().st['phase'] != 'idle':
                a.key(ESC)
            a.home().open('cat:skills').goto_first().goto(f'skill:~/.claude/skills/{n}').key(k); return a.ready()
        press('tri', b'd'); snapshot(a, 'delete-copies'); ok('three copies: each says what it is', said('tri', 'selected', 'different content', 'same content') and 'y apply' in a.keys_shown(), a.text())
        a.key(b'y').ready(); ok('y deletes all three, as it says', left('tri') == [False] * 3, a.text()); a.key(b'u').ready(); ok('and u brings them back', left('tri') == [True] * 3, a.text())
        md('.codex/skills/tri', 'Edited.'); press('tri', b'd'); ok('what was known before is looked at again', said('tri', 'selected', 'different content', 'different content'), a.text())
        def early(k):
            """Opens the preview with k, and presses y with it, as soon as it is there, and as soon as the last answer is. Gives the frames without y, those with it, and all that was drawn."""
            while a.ready().st['phase'] != 'idle':
                a.key(ESC)
            a.home().open('cat:skills').goto_first().goto('skill:~/.claude/skills/tri'); states, raw = len(a.states), len(a.raw)
            os.write(a.m, k + b'y'); a.wait(lambda: a.st['phase'] == 'preview', 5, 'the preview'); os.write(a.m, b'y')
            a.wait(lambda: 'checking…' not in a.pane(), 5, 'the answers'); os.write(a.m, b'y'); a.ready()
            frames = [f for f in map(json.loads, a.states[states:].decode().splitlines()) if f['phase'] == 'preview']; has_y = lambda f: any(x['key'] == 'y' for x in f['foot'])
            return [f for f in frames if not f['ready'] and not has_y(f)], [f for f in frames if has_y(f)], a.raw[raw:].decode()
        for k in (b'd', b'o'):
            md('.codex/skills/tri', 'Body.'); press('tri', b'd'); known = said('tri', 'selected', 'different content', 'same content'); md('.codex/skills/tri', 'Edited.'); now = contents_of('tri'); waits, takes, drawn = early(k)
            ok(f'{k.decode()}: what the list knew is not shown, only that it is being checked', known and len(re.findall('skills/tri +checking…', drawn)) >= 2 and not re.search('skills/tri +same content', drawn), (known, drawn[-1500:]))
            ok(f'{k.decode()}: y is not there before the copies were compared, and does nothing', len(waits) >= 3 and takes and all(f['ready'] for f in takes) and a.st['page'] == 'change:preview' and contents_of('tri') == now and not os.path.exists(backups), (len(waits), len(takes), a.text()))
            ok(f'{k.decode()}: then the preview says how they compare, and y is there', said('tri', 'selected', 'different content', 'different content') and 'y apply' in a.keys_shown(), a.text())
            a.key(b'y').ready(); ok(f'{k.decode()}: and works', a.st['page'] == 'change:result' and os.path.exists(backups), a.text()); a.key(b'u').ready(); ok(f'{k.decode()}: and u undoes it', contents_of('tri') == now and not os.path.exists(backups), a.text())
        press('tri', b'o'); snapshot(a, 'toggle-copies'); ok('o asks first, with the same words', a.st['page'] == 'change:preview' and said('tri', 'selected', 'different content', 'different content') and a.says('more than one skill with this name') and left('tri') == [True] * 3 and not os.path.exists(backups), a.text())
        a.key(TAB).ready(); ok('Tab: one tool with one copy has nothing to compare', a.says('For only Claude Code') and not a.says('different content'), a.text())
        for n in ('sealed', 'pipe'):
            for k in (b'd', b'o'):
                press(n, k); ok(f'{k.decode()}, {n}: what cannot be compared is never called the same', said(n, 'selected', 'could not compare', 'could not compare') and not a.says('same content') and max(a.lat) < 1000, a.text())
        a.finish(); out.update(a.verdicts(f'{tag}, copies'))
    for d in places:
        for n in ('tri', 'sealed', 'pipe'):
            shutil.rmtree(at(f'{d}/{n}'))
    return out, {}, {}


def open_code_says(home, name='opencode.json'):
    """What the settings of OpenCode for all projects say about skills by their name."""
    text = read(os.path.join(home, '.config/opencode', name))
    return json.loads(re.sub(r',(\s*})', r'\1', re.sub(r'(?m)//.*$', '', text)) if name.endswith('c') else text).get('permission', {}).get('skill', {}) if text else {}


def open_code_toggle(tag, cols, rows, home, tmp, secrets, ok, out):
    """o where OpenCode is the tool: a file with a key and comments, a project that is never written to, and a Mac without OpenCode."""
    at = lambda rel: os.path.join(home, rel)
    folder, backups, shared = at('.config/opencode'), at('.mamemop-backups'), at('projects/app/opencode.json')
    settings, AUTO, ONLY = os.path.join(folder, 'opencode.jsonc'), 'skill:~/.agents/skills/auto-one', 'skill:~/projects/app/.claude/skills/app-skill'
    secrets['opencode provider'] = ''.join(random.Random(207).choice(string.ascii_letters + string.digits) for _ in range(32))
    write(settings, '{\n  // the one I use\n  "provider": { "acme": { "options": { "apiKey": "' + secrets['opencode provider'] + '" } } },\n}\n'); write(shared, '{ "model": "x" }\n')
    says, original = lambda: open_code_says(home, 'opencode.jsonc'), contents(home)
    untouched = lambda: contents(home) == original and not os.path.exists(backups)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=at('projects/app')) as a:
        def do(*ks):
            for k in ks:
                a.ready().key(k)
            return a.ready()

        def row(id_, tool=None):
            a.ready()
            while a.st['phase'] != 'idle':
                do(ESC)
            a.home()
            a.tab(tool).goto(f'cap:{tool}/skills').key(ENTER) if tool else a.goto('cat:skills').key(ENTER)
            return a.goto_first().goto(id_)
        blocked = lambda *said: a.st['page'] == 'change:preview' and all(a.says(x) for x in ('This cannot be done here', *said)) and 'y apply' not in a.keys_shown()

        row(AUTO, 'opencode'); ok('opencode: o is there, and d is not', 'o turn off' in a.keys_shown() and not any(k.startswith('d ') for k in a.keys_shown()) and a.key(b'd').st['phase'] == 'idle', a.keys_shown())
        do(b'o'); snapshot(a, 'opencode-off'); text = read(settings)
        ok('opencode: o turns it off at once, in the one file with the key and the comment', says() == {'auto-one': 'deny'} and '// the one I use' in text and secrets['opencode provider'] in text and a.st['phase'] == 'idle' and a.st['sel'] == AUTO and a.states_()[AUTO] == 'off' and a.bean() == 'Turned off. Press u to undo it.', a.text())
        ok('opencode: nothing else is different', {p for p, v in contents(home).items() if original.get(p) != v and not p.startswith(backups)} == {settings}, a.text())
        modes = {oct(os.stat(p).st_mode & 0o777) for p in glob.glob(os.path.join(backups, '**'), recursive=True) if os.path.isfile(p)}; ok('opencode: only this user can read the undo copy', modes == {'0o600'} and os.stat(backups).st_mode & 0o077 == 0, modes)
        do(b'u'); ok('opencode: one u gives every byte back', untouched() and a.st['phase'] == 'idle' and a.st['sel'] == AUTO, a.text())
        row(AUTO); do(b'o'); ok('all tools: one o changes the file of opencode too', says() == {'auto-one': 'deny'} and a.says('[opencode: off]') and a.says('[Claude Code: off]'), a.text()); do(b'u'); ok('all tools: and one u gives it back', untouched(), a.text())

        write(settings, read(settings).replace('  "provider"', '  "permission": { "skill": { "auto-one": "ask" } },\n  "provider"')); now = contents(home)
        row(AUTO, 'opencode'); do(b'o'); ok('opencode: a value that gets lost is a reason to ask', a.st['page'] == 'change:preview' and a.says('permission.skill.auto-one: ask → deny') and a.says('For only opencode') and a.says('Only undo does') and contents(home) == now, a.text()); snapshot(a, 'opencode-preview')
        do(b'y'); ok('opencode: y does it', says() == {'auto-one': 'deny'}, a.text()); do(b'u'); ok('opencode: and u brings that value back', contents(home) == now, a.text()); write(settings, original[settings][1].decode())
        write(shared, '{ "permission": { "skill": { "auto-one": "allow" } } }'); row(AUTO, 'opencode'); do(b'o'); ok('opencode: a stronger file is named', blocked('~/projects/app/opencode.json is stronger, and has this skill on', 'one of these tools'), a.text())
        write(shared, '{ ' + secrets['opencode provider']); do(ESC, b'o'); ok('opencode: so is one that is not clear, without a word of what is in it', blocked('It is not known what opencode does here', 'File in the way ~/projects/app/opencode.json'), a.text()); do(ESC); write(shared, original[shared][1].decode()); ok('opencode: and nothing was written', untouched())

        row(ONLY, 'opencode'); do(b'o'); ok('opencode: a skill of the project is not changed for all of this Mac', blocked('everyone in the project shares'), a.text()); do(ESC)
        a.home().key(b'p'); a.ready(); row(ONLY, 'opencode'); do(b'o'); snapshot(a, 'opencode-project'); ok('opencode, in a project: it says why not', blocked('For only opencode', 'In a project, opencode reads this from opencode.json, which everyone in the project shares'), a.text()); do(b'y', ENTER); ok('opencode, in a project: and no key does it', untouched(), a.text())
        row(ONLY); do(b'o'); first = a.text(); a.keys(PGDN, PGDN); ok('all tools, in a project: for the other two, and that it stays on in opencode is said', 'For           Claude Code and Codex' in first and a.says('It stays on in opencode') and 'y apply' in a.keys_shown(), first + a.text())
        do(b'y', ENTER); ok('all tools, in a project: the shared file is as it was, and the badge still says on', read(shared) == original[shared][1].decode() and read(settings) == original[settings][1].decode() and a.says('[Claude Code: off] opencode') and 'o turn on' in a.keys_shown(), a.text()); do(b'u', ENTER); ok('all tools, in a project: undone', untouched(), a.text())
        a.finish(); ok('opencode: 0 banned words', not banned(a), banned(a)); out.update(a.verdicts(f'{tag}, opencode'))
    os.unlink(settings); os.unlink(shared); os.rename(folder, folder + '-away'); original = contents(home)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=at('projects/app')) as a:
        a.ready().open('cat:skills').goto('skill:~/.agents/skills/manual-1').key(b'o').ready(); shown, seen = a.text(), []
        for _ in range(3):
            a.key(TAB).ready(); seen.append(next((w for w in ('For only Claude Code', 'For only Codex', 'For Claude Code and Codex') if a.says(w)), a.text()))
        ok('without opencode there are three steps, and not a word about it', seen == ['For only Claude Code', 'For only Codex', 'For Claude Code and Codex'] and a.text() == shown and not a.says('opencode'), seen)
        a.key(b'y').ready(); ok('without opencode: no settings are made for it', not os.path.exists(folder)); a.key(b'u').ready(); a.finish(); out.update(a.verdicts(f'{tag}, no opencode'))
    ok('without opencode: undone', contents(home) == original); os.rename(folder + '-away', folder); secrets.pop('opencode provider')


def skill_toggle(cols, rows):
    """o turns a skill on or off: at once when there is nothing to read first, or else after a preview, where only a y writes. What keys do while Codex is asked, and u."""
    global EXPECTED_CODEX_CALLS
    tag = f'skill toggle {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-toggle-{cols}-{rows}'))
    at = lambda rel: os.path.join(home, rel)
    settings, config, backups, local, shared = at('.claude/settings.json'), at('.codex/config.toml'), at('.mamemop-backups'), at('projects/app/.claude/settings.local.json'), at('projects/app/.claude/settings.json')
    AUTO, ASKS, ONLY = 'skill:~/.agents/skills/auto-one', 'skill:~/.agents/skills/manual-1', 'skill:~/projects/app/.claude/skills/app-skill'
    write(at('.claude/commands/manual-1.md'), 'x\n')  # a command with its name is a reason to show the preview
    write(at('projects/app/.agents/skills/app-skill/SKILL.md'), '---\nname: app-skill\ndescription: For Codex.\n---\n')
    twins(home)
    claude = lambda f=settings, n='auto-one': json.loads(read(f)).get('skillOverrides', {}).get(n)
    codex = lambda md=at('.agents/skills/auto-one/SKILL.md'): f'path = {json.dumps(md)}\nenabled = false' not in read(config)
    states = lambda n: (claude(n=n), codex(at(f'.agents/skills/{n}/SKILL.md')))
    denied = lambda: open_code_says(home)
    # a Codex that answers when the test says so, however slow this Mac is
    gate = os.path.join(TMP, 'codex-gate'); hold, go_on = lambda: write(gate, ''), lambda: os.unlink(gate)
    slow = f'while [ -e "{gate}" ]; do sleep 0.05; done; exec node "{os.path.join(TMP, "fake-list.cjs")}"'
    original, before, calls = contents(home), fingerprint(home), codex_calls()
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=at('projects/app')) as a:
        def do(*ks):
            for k in ks:
                a.ready().key(k)
            return a.ready()

        def row(id_, *way):
            a.ready()
            while a.st['phase'] != 'idle':
                do(ESC)
            a.ready().home()
            for w in way:
                a.tab(w[4:]) if w.startswith('tab:') else a.goto(w).key(ENTER)
            return a.goto_first().goto(id_)
        offers = lambda: next((k for k in a.keys_shown() if k.startswith('o ')), None)
        both, asks = lambda: row(AUTO, 'cat:skills'), lambda: row(ASKS, 'cat:skills')
        untouched = lambda: contents(home) == original and not os.path.exists(backups)

        # where it is offered
        both(); ok('a skill has o in the footer, with what it would do, and no key that matters is cut', offers() == 'o turn off' and {'← column', '↑↓ move', 'Enter read', 'Tab agent', '/ search', '? keys', 'q quit'} <= set(a.keys_shown()) and not a.st.get('footCut'), a.keys_shown())
        for tool in ('claude-code', 'codex', 'opencode'):
            row(AUTO, f'tab:{tool}', f'cap:{tool}/skills'); ok(f'{tool} has it too', offers() == 'o turn off', a.keys_shown())
        row('skill:~/.agents/skills/manual2', 'tab:claude-code', 'cap:claude-code/skills'); ok('but not for a skill that this tool does not have', offers() is None and a.key(b'o').st['phase'] == 'idle', a.keys_shown())
        for tool in ('pi', 'antigravity'):
            row(AUTO, f'tab:{tool}', f'cap:{tool}/skills'); ok(f'{tool} does not, and o does nothing there', offers() is None and a.key(b'o').st['phase'] == 'idle', a.keys_shown())
        row('cat:skills'); ok('nor does the first column', offers() is None and a.key(b'o').st['phase'] == 'idle', a.keys_shown())
        a.home().open('cat:hooks'); ok('nor does another kind of thing', offers() is None and a.key(b'o').st['phase'] == 'idle', a.keys_shown())
        both(); a.type('/o'); ok('while searching, o is a letter', a.st['filter'] == 'o' and a.st['typing'], a.text()); a.key(ESC)

        # at once: the list stays, and u gives it back
        both(); page, was = a.st['page'], a.pane(); a.key(b'o')
        ok('while Codex is asked the list stays, and the bean says so', a.st['phase'] == 'working' and a.st['page'] == page and a.pane() == was and a.bean().startswith('One moment. Checking with Codex') and a.keys_shown() == ['↑↓ move', 'Esc cancel', 'q quit'], a.text()); snapshot(a, 'toggle-working')
        do(); snapshot(a, 'toggle-at-once')
        ok('o turns it off in all three files, on the same row of the list', states('auto-one') == ('off', False) and denied() == {'auto-one': 'deny'} and a.st['phase'] == 'idle' and a.st['page'] == page and a.st['sel'] == AUTO and a.says('[Claude Code: off]') and a.says('[Codex: off]') and a.says('[opencode: off]'), a.text())
        ok('and the bean says so', a.bean() == 'Turned off. Press u to undo it.', a.bean())
        ok('one undo copy, for this user only', len(os.listdir(backups)) == 1 and os.stat(backups).st_mode & 0o077 == 0)
        ok('o offers the way back, u is there, and no key is cut', offers() == 'o turn on' and {'u undo', '? keys', 'q quit', 'Tab agent'} <= set(a.keys_shown()) and not a.st.get('footCut'), a.keys_shown())
        do(b'u'); ok('u gives every byte back at once', untouched() and a.st['phase'] == 'idle' and a.st['sel'] == AUTO and not a.says('off]') and a.bean() == 'All done! It is back as it was.', a.text())
        do(b'o', b'o'); ok('o again turns it on', states('auto-one') == (None, True) and a.bean() == 'Turned on. Press u to undo it.', a.text())
        do(b'u'); ok('u takes back only that', states('auto-one') == ('off', False) and a.st['phase'] == 'idle', a.text())
        do(b'u'); ok('and asks before the change that came earlier', a.st['page'] == 'change:preview' and states('auto-one') == ('off', False), a.text()); do(ENTER, ENTER); ok('then all is as it was', untouched())
        for tool, want in (('claude-code', ('off', True)), ('codex', (None, False))):
            row(AUTO, f'tab:{tool}', f'cap:{tool}/skills'); do(b'o'); ok(f'on the page of {tool}, o is about that tool, and the row stays selected among those that are off', states('auto-one') == want and a.st['sel'] == AUTO and a.states_()[AUTO] == 'off' and any(h.startswith('Off in') for h in a.heads()), a.text())
            do(b'u'); ok(f'{tool}: u gives it back at once', untouched() and a.st['phase'] == 'idle' and a.st['sel'] == AUTO, a.text())

        # a key that is held down
        for name, go in (('both', both), ('claude-code', lambda: row(AUTO, 'tab:claude-code', 'cap:claude-code/skills'))):
            go(); a.key(b'oooo')
            end = time.perf_counter() + 2.4
            while time.perf_counter() < end:  # written as a terminal does it, without waiting for an answer
                os.write(a.m, b'o'); stop = time.perf_counter() + 0.04
                while time.perf_counter() < stop:
                    a.pump(0.01)
            a.ready()
            ok(f'{name}: o held down turns it off once', states('auto-one')[0] == 'off' and len(os.listdir(backups)) == 1 and a.st['phase'] == 'idle' and a.bean().startswith('Turned off.'), (a.text(), states('auto-one')))
            do(b'u'); ok(f'{name}: and one u undoes it', untouched(), a.text())

        # keys while Codex is asked
        fake_codex(CODEX_LOADS, slow)
        both(); hold(); a.keys(b'o', DOWN); sel = a.st['sel']; ok('the cursor moves while Codex is asked', a.st['phase'] == 'working' and sel != AUTO, a.st); go_on(); do()
        ok('what was selected when o was pressed is turned off, and nothing else', states('auto-one') == ('off', False) and list(json.loads(read(settings))['skillOverrides']) == ['manual2', 'auto-one'] and read(config).count('[[skills.config]]') == 1 and a.st['sel'] == sel and a.bean().startswith('Turned off.'), a.text())
        do(b'u'); ok('on another row u asks first', a.st['page'] == 'change:preview' and 'Undo the last change' in a.pane() and states('auto-one') == ('off', False), a.text()); do(ENTER); ok('and then undoes it', untouched(), a.text()); do(ENTER)
        asks(); hold(); a.keys(b'o', DOWN, b''.join((b'y', ENTER, b'oduf', TAB, b'pr/?t', RIGHT, LEFT, BKSP, b'y', ENTER))); ok('no other key does anything meanwhile', a.st['phase'] == 'working' and a.st['tab'] == 'all' and a.st['scope'] == 'global' and a.st['filter'] is None, a.st); go_on(); do()
        ok('none of them is taken for an answer to the preview that opens, about the right skill', a.st['page'] == 'change:preview' and 'Turn off manual-1' in a.pane() and untouched(), a.text()); do(ESC); ok('and the cursor is back on it', a.st['sel'] == ASKS, a.st['sel'])
        both(); was = a.text(); hold(); a.keys(b'o', ESC); ok('Esc stops it, back to the same screen', a.st['phase'] == 'idle' and a.text() == was, a.text()); go_on(); time.sleep(1.2); a.keys(DOWN, UP); ok('and nothing is written later', untouched() and a.text() == was, a.text())
        for name, k in (('Esc', [ESC]), ('Esc after other keys', [b'y', ENTER, b'o', ESC])):
            both(); was = a.text(); hold(); a.key(b'o'); a.resize(80, 24); a.keys(*k); ok(f'{name} stops it in a window that is too small as well', a.st['small'] and a.st['phase'] == 'idle', a.st); go_on(); time.sleep(1.2); a.resize(cols, rows); ok(f'{name}: and nothing is written there', untouched() and a.text() == was, a.text())
        fake_codex(CODEX_LOADS)

        # u, once something is different
        both(); do(b'o', DOWN); ok('after a move u asks first', do(b'u').st['page'] == 'change:preview' and states('auto-one') == ('off', False), a.text()); do(ESC, UP)
        ok('also when the cursor is back', do(b'u').st['page'] == 'change:preview', a.text()); do(ENTER); ok('and gives every byte back', untouched() and 'Everything is back as it was' in a.pane(), a.text()); do(ENTER)
        both(); do(b'o', b'p', b'p'); ok('after another screen too', do(b'u').st['page'] == 'change:preview', a.text()); do(ENTER, ENTER); ok('undone', untouched())
        both(); do(b'o'); write(settings, read(settings).replace('"model": "opus"', '"model": "sonnet"')); do(b'u'); ok('after an edit u asks first, on the same row too', a.st['page'] == 'change:preview' and a.says('was edited after this change') and claude() == 'off', a.text())
        do(ENTER); ok('and the edit stays', claude() is None and json.loads(read(settings))['model'] == 'sonnet' and 'Your later edits are still there' in a.pane(), a.text()); do(ENTER); write(settings, original[settings][1].decode()); ok('nothing else was touched', untouched())
        before = fingerprint(home)

        # the preview, when there is something to read first
        asks(); was = a.text(); do(b'o'); t = a.pane(); shown = a.text(); snapshot(a, 'toggle-preview')
        ok('what changes, in which files, for all three, and why it asks', all(a.says(w) for w in ('For Claude Code, Codex and opencode', '~/.config/opencode/opencode.json', 'permission.skill.manual-1: not set → deny', 'Scope This Mac', '~/.claude/settings.json', 'skillOverrides.manual-1: not set → off', '~/.codex/config.toml', '~/.agents/skills/manual-1/SKILL.md: on → off', '~/.mamemop-backups', 'the command with the same name')), t)
        ok('the footer names y, Tab and Esc', a.keys_shown()[:3] == ['y apply', 'Tab tools', 'Esc cancel'], a.keys_shown())
        do(ENTER); a.type('jkhgGbvpfurnot/'); do(PGUP, PGUP); ok('Enter applies nothing, and no other key does anything', a.text() == shown and fingerprint(home) == before, a.text())
        for who, there, gone in (('only Claude Code', '~/.claude/settings.json', 'SKILL.md: on'), ('only Codex', '~/.codex/config.toml', 'skillOverrides'), ('only opencode', 'permission.skill.manual-1', 'SKILL.md: on'), ('Claude Code, Codex and opencode', 'skillOverrides', 'only')):
            do(TAB); t = a.pane(); ok(f'Tab: {who}', a.says(f'For {who}') and a.says(there) and not a.says(gone), t)
        ok('after four it is where it began', a.text() == shown, a.text())
        for close in (ESC, LEFT, BKSP):
            do(close); back = a.text() == was; do(b'o'); ok(f'{close!r} cancels, back to the same screen', back and a.text() == shown, was)
        do(ESC); a.key(b'oy'); do(); ok('a y that arrives together with o, before the preview was seen, applies nothing', a.st['page'] == 'change:preview' and fingerprint(home) == before, a.text())
        do(ESC); ok('previews: 0 changes under HOME', fingerprint(home) == before and not os.path.exists(backups))

        # y and u
        for who, tabs, want in (('all', 0, ('off', False)), ('claude-code', 1, ('off', True)), ('codex', 2, (None, False)), ('opencode', 3, (None, True))):
            asks(); do(b'o', *[TAB] * tabs, b'y'); t = a.pane()
            ok(f'{who}: y turns it off on disk', a.st['page'] == 'change:result' and 'Turned off manual-1' in t and 'Press u to undo' in t and states('manual-1') == want and denied() == ({'manual-1': 'deny'} if who in ('all', 'opencode') else {}), (a.text(), states('manual-1')))
            ok(f'{who}: it says that open Codex chats stay as they are only when that matters', ('New chats use the change' in t) == (who in ('all', 'codex')), t)
            do(ENTER); ok(f'{who}: the same row is selected, and its badges say it', a.st['sel'] == ASKS and a.says('[Claude Code: off]') == (want[0] == 'off') and a.says('[Codex: off]') == (not want[1]) and a.says('[opencode: off]') == bool(denied()), a.pane())
            if who == 'all':
                do(b'o'); t = a.pane(); ok('turning it on again is previewed the same way', a.says('skillOverrides.manual-1: off → not set') and a.says('SKILL.md: off → on'), t); do(b'y'); ok('and does it', states('manual-1') == (None, True) and 'Turned on manual-1' in a.pane(), a.text())
                do(b'u'); ok('u on the result undoes that at once', states('manual-1') == want and 'Undone.' in a.pane(), a.text()); do(ENTER)
            do(b'u'); ok(f'{who}: after a preview, u in the list asks first', a.st['page'] == 'change:preview' and 'Undo the last change' in a.pane(), a.text())
            do(ENTER); ok(f'{who}: and gives every byte back', contents(home) == original and 'Everything is back as it was' in a.pane(), a.text()); do(ENTER)

        # refusals, and what changes while the preview is open
        blocked = lambda *says: a.st['page'] == 'change:preview' and all(a.says(x) for x in ('This cannot be done here', *says)) and 'y apply' not in a.keys_shown()
        held = read(shared); write(shared, json.dumps({**json.loads(held), 'skillOverrides': {'auto-one': 'on'}})); both(); do(b'o'); now = contents(home)
        ok('a stronger file is named, with the reason, and y is not offered', blocked('~/projects/app/.claude/settings.json is stronger, and has this skill on', 'File in the way', 'Press Tab to choose'), a.text()); do(b'y', ENTER); ok('and no key does it anyway', contents(home) == now and not os.path.exists(backups), a.text())
        do(TAB, TAB); ok('Tab still leads to the tool where it works', 'y apply' in a.keys_shown() and a.says('For only Codex'), a.text()); do(ESC); write(shared, held)
        special = lambda value: write(settings, json.dumps({**json.loads(read(settings)), 'skillOverrides': {'manual2': 'off', 'auto-one': value}}, indent=2))
        special('user-invocable-only'); both(); do(b'o'); ok('a value that turning it on again would not bring back is a reason to ask', a.st['page'] == 'change:preview' and a.says('user-invocable-only → off'), a.text())
        special('name-only'); now = contents(home); do(b'y'); t = a.pane()
        ok('a value that changed meanwhile is shown, not written over', a.st['page'] == 'change:preview' and 'the preview was updated' in t and a.says('skillOverrides.auto-one: name-only → off') and 'Only undo does' in t and contents(home) == now, a.text())
        do(b'y'); ok('confirming what is now shown applies it', claude() == 'off', a.text()); do(b'u'); ok('and u brings that value back', claude() == 'name-only' and contents(home) == now, a.text()); do(ENTER); write(settings, original[settings][1].decode())
        both(); do(b'r'); a.ready(); row(ONLY, 'cat:skills'); do(b'o'); ok('a skill of the project is not turned off for all of this Mac, and it says which key helps', blocked('belongs to this project', 'then p to switch'), a.text()); do(ESC)

        # this project
        one_of_twins(a, ok, row, do, blocked, b'o', lambda: contents(home) == original and not os.path.exists(backups), ('~/.claude/settings.json', '~/projects/app/.claude/settings.local.json'))
        a.home().key(b'p'); repo = at('projects/app/.agents/skills/app-skill/SKILL.md'); a.open('cat:skills').goto('skill:~/projects/app/.agents'); do(b'o')
        ok('in a project: its own file for Claude Code, your settings for Codex, and that is said', all(a.says(x) for x in ('Scope This project: app', '~/projects/app/.claude/settings.local.json', 'skillOverrides.app-skill: not set → off', '~/projects/app/.claude/skills/app-skill different content', '~/projects/app/.agents/skills/app-skill selected', 'more than one skill with this name', 'Codex keeps this in your own settings, not in the project: ~/.codex/config.toml')), a.text()); snapshot(a, 'toggle-project')
        do(b'y'); ok('in a project: both are off', claude(local, 'app-skill') == 'off' and not codex(repo) and 'Turned off app-skill' in a.pane(), a.text())
        do(b'u'); ok('in a project: undone to the last byte', contents(home) == original, a.text()); do(ENTER)

        # a Codex that does not answer
        fake_codex(CODEX_LOADS, 'trap "" TERM; while :; do sleep 1; done'); a.home().key(b'p'); both(); began = time.perf_counter(); a.key(b'o'); first = a.lat[-1]; a.keys(DOWN, UP); alive_ = a.lat[-1]; a.ready(); took = time.perf_counter() - began
        ok(f'a Codex that hangs: keys still work, and after {took:.1f} s it says so and writes nothing', took < 3.6 and max(first, alive_) < 200 and blocked('no answer within 3 seconds', '~/.codex/config.toml') and contents(home) == original, a.text())
        do(TAB); ok('and Claude Code alone still works', 'y apply' in a.keys_shown(), a.text()); do(ESC, b'o'); a.key(ESC); a.key(b'o'); fake_codex(CODEX_LOADS)
        code = a.finish(); left = lambda: [n for n in os.listdir(tmp) if n.startswith('mamemop-codex-')]; end = time.perf_counter() + 4
        while left() and time.perf_counter() < end:
            time.sleep(0.05)
        ok('q while Codex is being asked quits, and leaves no copy of its settings', code == 0 and not left(), (code, left()))
        ok('0 banned words', not banned(a), banned(a)); out.update(a.verdicts(tag))
    ok('0 changes left under HOME, and codex ran on its own folder only for r', contents(home) == original and codex_calls() == calls + 1, codex_calls() - calls)
    EXPECTED_CODEX_CALLS += 1  # the one r above. A number, not what was counted, so that any other call still fails the invariants
    with App(*MIN_SIZE, home=home, tmpdir=tmp, secrets=secrets, cwd=at('projects/app')) as a:
        a.ready().open('cat:skills').goto(ASKS).key(b'o').ready(); seen = a.keys_shown()[:3], a.pane(); a.key(b'y').ready().key(ENTER).ready(); foot = a.keys_shown()
        ok('the smallest window has the whole preview and every key that matters', seen[0] == ['y apply', 'Tab tools', 'Esc cancel'] and 'Before you apply' in seen[1] and {'← column', '↑↓ move', 'Enter read', 'o turn on', 'u undo', 'Tab agent', '/ search', '? keys', 'q quit'} <= set(foot) and not a.st.get('footCut'), (seen, foot))
        a.key(b'u').ready().key(ENTER).ready().key(ENTER); a.goto_first().goto(AUTO).key(b'o').ready(); ok('at once works there too', a.bean().startswith('Turned off.') and 'u undo' in a.keys_shown() and not a.st.get('footCut'), a.text())
        a.key(b'u').ready(); a.finish(); out.update(a.verdicts(f'{tag}, {MIN_SIZE[0]}x{MIN_SIZE[1]}'))
    ok('and is undone there too', contents(home) == original)
    open_code_toggle(tag, cols, rows, home, tmp, secrets, ok, out)
    fake_codex(CODEX_LOADS, slow)
    for how, k, want in (('q', b'q', 0), ('Ctrl+C', b'\x03', 130)):
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=at('projects/app')) as a:
            a.ready().open('cat:skills').goto(AUTO); hold(); a.key(b'o'); asked = a.st['phase'] == 'working'; code = a.finish(k); go_on(); time.sleep(1)
            ok(f'{how} while Codex is asked quits and writes nothing', asked and code == want and contents(home) == original and not os.path.exists(backups), (asked, code)); out.update(a.verdicts(f'{tag}, {how}'))
    fake_codex(CODEX_LOADS)
    return out, {}, {}


def group_toggle(cols, rows):
    """o on a group turns all of its skills on or off: what the preview says, that only a y after it writes, and that one u takes all of it back."""
    tag = f'group toggle {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_groups(os.path.join(TMP, f'group-toggle-{cols}-{rows}'))
    at = lambda rel: os.path.join(home, rel)
    for i in range(60):
        n = f'bulk-{i:02}'; write(at(f'.agents/skills/{n}/SKILL.md'), f'---\nname: {n}\ndescription: One of many.\n---\n'); os.symlink(at(f'.agents/skills/{n}'), at(f'.claude/skills/{n}'))
    # a skill of the same name in the project, and settings there that cannot be read: neither is anybody's business when it is about this Mac
    write(at('app/.agents/skills/architect/SKILL.md'), '---\nname: architect\ndescription: Of the project.\n---\n'); write(at('app/.claude/settings.local.json'), '{ broken')
    settings, config, backups, shared = at('.claude/settings.json'), at('.codex/config.toml'), at('.mamemop-backups'), at('app/.claude/settings.json')
    KIT, DESK, BULK, HERE = 'group:skills:global:*:source:gh:acme/kit', 'group:skills:global:*:folder:~/work/desk', 'group:skills:global:*:prefix:bulk', 'group:skills:repo:*:source:gh:acme/kit'
    off = lambda: json.loads(read(settings)).get('skillOverrides', {})
    rules = lambda: sorted(p.split('/')[-2] for p in re.findall(r'^path = "(.*)"$', read(config), re.M))
    original, before, calls = contents(home), fingerprint(home), codex_calls()
    untouched = lambda: fingerprint(home) == before and not os.path.exists(backups)
    kit = ['architect', 'arena', 'poster', 'tidy']
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=at('app')) as a:
        def do(*ks):
            for k in ks:
                a.ready().key(k)
            return a.ready()

        def row(id_, tool=None):
            a.ready()
            while a.st['phase'] != 'idle':
                do(ESC)
            a.home()
            a.tab(tool).goto(f'cap:{tool}/skills').key(ENTER) if tool else a.goto('cat:skills').key(ENTER)
            return a.goto_first().goto(id_)
        offers = lambda: next((k for k in a.keys_shown() if k.startswith('o ')), None)
        previews = lambda *says: a.st['page'] == 'change:preview' and all(a.says(x) for x in says)

        # where it is offered
        row(KIT); ok('a group of skills has o in the footer, and no d', offers() == 'o turn off' and not any(k.startswith('d ') for k in a.keys_shown()) and not a.st.get('footCut'), a.keys_shown())
        for tool in ('claude-code', 'codex', 'opencode'):
            row(KIT, tool); ok(f'{tool} has it too', offers() == 'o turn off', a.keys_shown())
        row(KIT + ':not', 'claude-code'); ok('but not for those that this tool does not have', offers() is None and a.key(b'o').st['phase'] == 'idle', a.keys_shown())
        for tool in ('pi', 'antigravity'):
            if tool in {t['id'] for t in a.st['tabs']}:
                row(KIT, tool); ok(f'{tool} does not, and o does nothing there', offers() is None and a.key(b'o').st['phase'] == 'idle', a.keys_shown())
        a.home().open('cat:hooks').goto('group:hooks:'); ok('nor does a group of hooks', offers() is None and a.key(b'o').st['phase'] == 'idle', a.keys_shown())

        # the preview
        row(KIT); was = a.text(); a.key(b'o'); ok('it says at once that it is looking, without y', previews('Turn off the skills in gh:acme/kit', 'Nothing has changed yet') and 'y apply' not in a.keys_shown(), a.text()); quick = a.lat[-1]
        do(); shown = a.text(); snapshot(a, 'group-preview')
        ok('then how many change and where, one undo copy, what is off already, and every name', previews('Turn off 4 skills in gh:acme/kit', 'For Claude Code, Codex and opencode', 'Scope This Mac', '~/.claude/settings.json, 1 skill', '~/.codex/config.toml, 4 skills', '~/.config/opencode/opencode.json, 4 skills', '~/.mamemop-backups, one for all of them', 'Before you apply', ', '.join(kit)), a.text())
        ok('the skill of the same name in the project is only there for opencode, which goes by the name, and the broken settings play no part', a.says('opencode goes by the name, so this counts for these too: ~/app/.agents/skills/architect') and a.pane().count('app/.agents') == 1 and 'settings.local.json' not in a.pane(), a.pane())
        ok('the footer names y, Tab and Esc', a.keys_shown()[:3] == ['y apply', 'Tab tools', 'Esc cancel'], a.keys_shown())
        do(ENTER); a.type('jkhgGbvpfurnot/'); do(); ok('Enter applies nothing, and no other key does anything', a.text() == shown and untouched(), a.text())
        do(TAB); ok('Tab: only Claude Code, with its own numbers', previews('Turn off 1 of 4 skills', 'For only Claude Code', '~/.claude/settings.json, 1 skill', '1 is off already', '2 cannot be switched here: poster, tidy.', 'Stays on in Codex, opencode') and not a.says('config.toml'), a.text()); snapshot(a, 'group-preview-one-tool')
        do(TAB); ok('Tab: only Codex', previews('Turn off 4 skills', 'For only Codex', '~/.codex/config.toml, 4 skills', 'Stays on in Claude Code') and not a.says('settings.json') and not a.says('off already'), a.text())
        do(TAB); ok('Tab: only opencode', previews('Turn off 4 skills', 'For only opencode', '~/.config/opencode/opencode.json, 4 skills', 'Stays on in Claude Code, Codex') and not a.says('config.toml'), a.text())
        do(TAB); ok('and after four it is where it began', a.text() == shown, a.text())
        do(ESC); ok('Esc cancels, back to the same screen', a.text() == was, a.text())

        # keys that come too early, or while it is still looking
        a.key(b'oy'); do(); ok('a y that arrives together with o applies nothing', previews('Turn off 4 skills') and untouched(), a.text()); do(ESC)
        a.key(b'o'); a.key(b'y'); do(); ok('nor does one while it is looking', previews('Turn off 4 skills') and untouched(), a.text())
        a.key(TAB + b'y'); do(); ok('nor one that comes together with Tab', previews('For only Claude Code') and untouched(), a.text()); do(ESC)
        a.key(b'o'); a.key(TAB); a.key(TAB); do(); ok('Tab while it is looking: the last choice counts', previews('For only Codex', '~/.codex/config.toml, 4 skills') and not a.says('settings.json'), a.text()); do(ESC)
        a.key(b'o'); a.key(ESC); a.key(DOWN); sel = a.st['sel']; time.sleep(1); a.key(UP); a.key(DOWN); ok('an answer that comes after Esc opens nothing', a.st['phase'] == 'idle' and a.st['sel'] == sel, a.text())
        row(KIT); a.key(b'o'); a.key(ESC); a.goto_first().goto(DESK).key(b'o').ready(); ok('and is not taken for that of another group', previews('Turn off 2 skills in ~/work/desk', 'ink, paper'), a.text()); do(ESC)
        row(KIT); a.key(b'o'); a.keys(b'p', b'r', DOWN, UP); do(); ok('p, r and the arrows do not touch it either', a.text() == shown and a.st['scope'] == 'global', a.text()); do(ESC)
        ok('previews: 0 changes under HOME', untouched())

        # y and u
        do(b'o', b'y'); ok('y turns off what was on, in all three files', open_code_says(home) == dict.fromkeys(kit, 'deny') and a.st['page'] == 'change:result' and a.says('Turned off 4 skills in gh:acme/kit') and off() == {'arena': 'off', 'architect': 'off'} and rules() == kit, (a.text(), off(), rules())); snapshot(a, 'group-result')
        ok('with one undo copy', len(os.listdir(backups)) == 1, os.listdir(backups))
        do(ENTER); ok('the group is still selected, and off', a.st['sel'] == KIT and a.says('Claude Code 2 off') and a.says('Codex 4 off') and offers() == 'o turn on' and 'u undo' in a.keys_shown(), a.text())
        do(b'o'); ok('the way back is previewed the same way', previews('Turn on 4 skills', '~/.claude/settings.json, 2 skills', '~/.codex/config.toml, 4 skills') and not a.says('Stays on'), a.text())
        do(b'y'); ok('and turns all of them on, also the one that was off before', a.says('Turned on 4 skills') and off() == {} and rules() == [], (a.text(), off(), rules()))
        do(b'u'); ok('one u takes that back', off() == {'arena': 'off', 'architect': 'off'} and rules() == kit and 'Undone.' in a.pane(), a.text()); do(ENTER)
        do(b'u'); ok('u in the list asks first', previews('Undo the last change', 'Turned off 4 skills in gh:acme/kit'), a.text())
        do(ENTER); ok('and one of them gives every byte back: one off and the others on, as before', contents(home) == original, a.text()); do(ENTER)
        row(KIT, 'claude-code'); do(b'o'); ok('on the page of one tool it is about that tool, and what it has', previews('Turn off 1 of 2 skills', 'For only Claude Code', '1 is off already'), a.text())
        do(b'y', ENTER); ok('and the group goes to those that are off, still selected', a.st['sel'] == KIT and off() == {'arena': 'off', 'architect': 'off'} and rules() == [] and offers() == 'o turn on', a.text())
        write(settings, read(settings)[:-1] + ', "theirs": 1}'); do(b'u', ENTER); now = json.loads(read(settings)); ok('an edit made since stays', now.pop('theirs', 0) == 1 and now == json.loads(original[settings][1]), (a.text(), now)); do(ENTER); write(settings, original[settings][1].decode()); ok('and nothing else was touched', contents(home) == original)

        row(KIT, 'opencode'); do(b'o', b'y', ENTER); ok('on the page of opencode it is about opencode alone', open_code_says(home) == dict.fromkeys(kit, 'deny') and rules() == [] and off() == {'arena': 'off'} and a.st['sel'] == KIT and offers() == 'o turn on', a.text())
        do(b'u', ENTER); ok('and one u gives all of it back', contents(home) == original, a.text()); do(ENTER)

        # what stands in the way
        write(shared, '{"skillOverrides": {"architect": "on"}}'); row(KIT); do(b'o'); ok('one that a tool cannot turn is left out for both, by its name and with the reason', previews('Turn off 3 of 4 skills', '1 stays as it is: architect. ~/app/.claude/settings.json is stronger', '~/.codex/config.toml, 3 skills', 'arena, poster, tidy'), a.text()); snapshot(a, 'group-one-left-out')
        do(b'y'); ok('and stays as it was', off() == {'arena': 'off'} and rules() == kit[1:] and a.says('Turned off 3 skills'), (off(), rules())); do(b'u', ENTER); os.remove(shared); ok('undone', contents(home) == original)
        write(config, 'model = "gpt"\n[broken'); row(KIT); do(b'o'); ok('a settings file that cannot be read stops all of it, once', previews('This cannot be done here', 'File in the way ~/.codex/config.toml', 'Press Tab to choose') and 'y apply' not in a.keys_shown(), a.text()); do(b'y', ENTER)
        do(TAB); ok('and the other tool still works', 'y apply' in a.keys_shown(), a.text()); write(config, original[config][1].decode()); do(ESC); ok('nothing was written', contents(home) == original and not os.path.exists(backups))
        row(KIT); do(b'o'); write(settings, json.dumps({**json.loads(read(settings)), 'skillOverrides': {}})); now = contents(home); do(b'y'); ok('what changed meanwhile is shown first', previews('the preview was updated', '~/.claude/settings.json, 2 skills') and contents(home) == now, a.text()); do(ESC); write(settings, original[settings][1].decode())

        # this project
        row(HERE); do(b'o'); ok('a group of the project is not turned off for all of this Mac, and it says which key helps', previews('This cannot be done here', 'belong to this project', 'then p to switch') and 'y apply' not in a.keys_shown(), a.text()); do(ESC)
        a.home().key(b'p'); a.open('cat:skills').goto(HERE); do(b'o'); ok('in the project it is: for Codex in your own settings, and that is said', previews('Turn off 2 skills', 'Scope This project: app', 'Codex keeps this in your own settings, not in the project: ~/.codex/config.toml', 'north, south'), a.text())
        do(b'y'); ok('both are off', rules() == ['north', 'south'], rules()); do(b'u', ENTER); ok('and back', contents(home) == original); a.home().key(b'p')

        # many, and a Codex that does not answer
        row(BULK); lists = len(codex_lists()); do(b'o'); ok('60 skills: one question to Codex', previews('Turn off 60 skills in bulk-*') and len(codex_lists()) == lists + 1, (a.text(), len(codex_lists()) - lists))
        began = time.perf_counter(); do(b'y'); took = time.perf_counter() - began; ok(f'60 skills: turned off in {took:.1f} s', took < 5 and len(off()) == 61 and len(rules()) == 60 and len(open_code_says(home)) == 60, (took, a.text())); do(b'u'); ok('60 skills: one u', contents(home) == original, a.text()); do(ENTER)
        fake_codex(CODEX_LOADS, 'trap "" TERM; while :; do sleep 1; done'); row(KIT); began = time.perf_counter(); a.key(b'o'); first = a.lat[-1]; a.keys(DOWN, UP); again = a.lat[-1]; a.ready(); took = time.perf_counter() - began
        ok(f'a Codex that hangs: keys still work, and after {took:.1f} s it says so and writes nothing', took < 4 and max(quick, first, again) < 200 and previews('This cannot be done here', 'no answer within 3 seconds') and 'y apply' not in a.keys_shown() and contents(home) == original, a.text())
        do(TAB); ok('and Claude Code alone still works', 'y apply' in a.keys_shown(), a.text()); do(ESC, b'o'); a.key(ESC); a.key(b'o'); fake_codex(CODEX_LOADS); code = a.finish(); end = time.perf_counter() + 4
        left = lambda: [n for n in os.listdir(tmp) if n.startswith('mamemop-codex-')]
        while left() and time.perf_counter() < end:
            time.sleep(0.05)
        ok('q while Codex is being asked quits, and leaves no copy of its settings', code == 0 and not left(), (code, left()))
        ok('0 banned words', not banned(a), banned(a)); own = '\n'.join(a.screens); ok('and no technical ones', not re.search(r'\b(tokens?|context|repo|symlinks?|overrides?)\b', own, re.I), re.findall(r'.*\b(?:tokens?|context|repo|symlinks?|overrides?)\b.*', own, re.I)[:2])
        out.update(a.verdicts(tag))
    with App(*MIN_SIZE, home=home, tmpdir=tmp, secrets=secrets, cwd=at('app')) as a:
        a.ready().open('cat:skills').goto(KIT); foot = a.keys_shown(); a.key(b'o').ready(); snapshot(a, 'group-smallest')
        ok('smallest window: the whole preview, and every key', a.keys_shown()[:3] == ['y apply', 'Tab tools', 'Esc cancel'] and all(a.says(x) for x in ('Turn off 4 skills', '4 skills', 'one for all of them', 'Before you apply', 'For Claude Code, Codex and opencode')) and {'o turn off', 'Enter unfold', '? keys', 'q quit'} <= set(foot) and not a.st.get('footCut'), (foot, a.text()))
        a.key(TAB).ready(); ok('smallest window: what is left out is there without scrolling', a.says('1 is off already') and a.says('2 cannot be switched here: poster, tidy.'), a.text())
        a.key(ESC).goto(BULK).key(b'o').ready(); ok('smallest window: a long one can be scrolled', '↑↓ scroll' in a.keys_shown() and a.says('Turn off 60 skills'), a.text()); a.keys(PGDN, PGDN); ok('to its last name', a.says('bulk-59'), a.text())
        a.resize(80, 24); a.key(b'y'); a.resize(*MIN_SIZE); ok('a y under the notice applies nothing', a.st['page'] == 'change:preview' and contents(home) == original, a.st)
        a.key(b'y').ready(); ok('smallest window: y', len(rules()) == 60 and a.says('Turned off 60 skills'), a.text()); a.key(b'u').ready(); a.key(ENTER).ready(); a.finish(); out.update(a.verdicts(f'{tag}, {MIN_SIZE[0]}x{MIN_SIZE[1]}'))
    ok('0 changes left under HOME, and codex never ran on its own folder', contents(home) == original and codex_calls() == calls, codex_calls() - calls)
    return out, {}, {}


def inspector(cols, rows):
    """What stands beside a list, for every kind of item, and in the reader: redacted, and without what goes without saying."""
    tag = f'inspector {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-inspector-{cols}-{rows}'))
    at = lambda rel: os.path.join(home, rel)

    def c(label):
        secrets['inspector ' + label] = hashlib.sha256(('inspector ' + label).encode()).hexdigest()[:32]
        return secrets['inspector ' + label]
    write(at('.claude/start-hook.sh'), f'#!/bin/sh\n# Says hello. password: {c("script remark")}\n\nexport API_KEY={c("script export")}\nsay_hello() {{\n  curl -H "Authorization: Bearer {c("script header")}" https://me:{c("script login")}@example.com\n}}\nlater() {{\n  run --token {c("script flag")}\n}}\nsay_hello\n')
    write(at('.pi/agent/extensions/tidy.ts'), f'// Keeps notes tidy.\nconst apiKey: string = "{c("extension literal")}"\nexport default function tidyNotes(pi) {{}}\n')
    write(at('.agents/skills/guide/SKILL.md'), f'---\nname: guide\ndescription: Helps with guides. DEMO_API_KEY={c("skill description")}\n---\n# Guide title\n\n## api_key={c("skill heading")}\n\npassword: {c("skill body")}\n\n```sh\n# not a heading\n```\n')
    write(at('.agents/skills/long/SKILL.md'), '---\nname: long\ndescription: A long one.\n---\n# Long title\n' + 'Some words.\n' * 500 + f'token: {c("late")}\n# After the cut\n')
    write(at('projects/app/opencode.jsonc'), f'// token: {c("jsonc comment")}\n{{ "theme": "dark", "mcp": {{ "own": {{ "type": "remote", "url": "https://x:{c("jsonc url")}@example.com" }} }} }}\n')
    write(at('.codex/config.toml'), read(at('.codex/config.toml')) + '\n'.join(f'[projects."/no/such/{i}"]\ntrust_level = "trusted"' for i in range(300)) + f'\n[late]\nlate_token = "{c("late toml")}"\n')
    noon = time.mktime((2020, 9, 2, 12, 0, 0, 0, 0, -1)); os.utime(at('.agents/skills/guide/SKILL.md'), (noon, noon))
    write(at('.codex/skills/solo/SKILL.md'), '---\nname: solo\ndescription: Only for Codex.\n---\n')
    settings = json.loads(read(at('.claude/settings.json'))); guard = lambda name, matcher, only: {'matcher': matcher, 'hooks': [{'type': 'command', 'command': f'/opt/{name}/{name}.sh', 'if': only}]}
    settings['hooks']['PreToolUse'] += [guard('guard', 'Bash', f'Bash(API_KEY={c("hook rule")} git *)')]
    settings['hooks']['PostToolUse'] = [guard('login', f'web.*https://me:{c("hook matcher")}@example.com', f'Bash(deploy --password {c("hook rule flag")})')]
    settings['hooks']['Stop'] = [guard('finish', 'Bash', 'Bash(git *)')]; write(at('.claude/settings.json'), json.dumps(settings, indent=2))
    day = lambda s: time.strftime('%b ', time.localtime(s)) + time.strftime('%d, %Y', time.localtime(s)).lstrip('0')
    before, app = fingerprint(home), at('projects/app')
    want = {  # row: (what it says, what it must not say)
        ('skills', 'skill:~/.agents/skills/guide'): (['Helps with guides. DEMO_API_KEY=<REDACTED>', 'Starts when you ask or the AI decides', f'Added {day(time.time())}', 'Updated Sep 2, 2020', 'Where ~/.agents/skills/guide'], ['Guide title', 'In SKILL.md', 'Scope', 'Source']),
        ('skills', 'skill:~/.agents/skills/long'): ([f'Added {day(time.time())}', 'Where ~/.agents/skills/long'], ['Updated', 'Long title', 'Long file', 'After the cut']),
        ('mcp', 'mcp:~/.claude.json#home-tool'): (['Connects to run', 'Env names HOME_TOOL_KEY, PLAIN', 'Set up in', '.mcp.json, this project · different program, arguments, settings, status'], ['Scope']),
        ('mcp', 'mcp:~/projects/app/opencode.jsonc#own'): (['Connects to https://<REDACTED>@example.com', 'Scope This project (app)'], ['Set up in']),
        ('files', 'file:~/.claude/settings.json'): (['2 keys in plain text', 'OPENCODE_API_KEY, SOME_TOKEN.', 'Move these keys to a password manager.'], ['Length', 'lines', 'In settings.json', 'entries', 'Scope']),
        ('files', 'file:~/.codex/config.toml'): (['Deleted folders it remembers', '/no/such/folder/one'], ['mcp_servers', 'entries', 'Scope']),
        ('hooks', 'hook:claude-code:SessionStart'): (['Runs when a chat starts', 'Event SessionStart', 'Script ~/.claude/start-hook.sh'], ['In start-hook.sh', 'say_hello', 'Scope', 'leftover']),
        ('hooks', 'hook:claude-code:PreToolUse:guard.sh'): (['Runs before the AI uses Bash, only for Bash(API_KEY=<REDACTED> git *)', 'Event PreToolUse'], ['Scope']),
        ('hooks', 'hook:claude-code:PostToolUse:login.sh'): (['Runs after the AI uses a tool matching web.*https://', '<REDACTED>@example.com, only', 'Event PostToolUse'], ['Scope']),
        ('hooks', 'hook:claude-code:Stop:finish.sh'): (['Runs when the AI finishes', 'Event Stop'], ['Bash', 'Scope']),
        ('hooks', 'hook:codex:script:plain.sh'): (['Runs no setting uses it'], ['In plain.sh', 'PLAIN_TOKEN', 'Scope']),
        ('plugins', 'plugin:pi:tidy.ts'): (['Where ~/.pi/agent/extensions/tidy.ts'], ['In tidy.ts', 'tidyNotes', 'Scope']),
        ('memory', 'memory:codex'): (['AGENTS.md', 'MCP servers 3, not measured'], []),
    }
    for name, env, told in (('one cell', None, 1), ('two cells, Nerd Font', {'MAMEMOP_ICONS': 'nerd'}, 2)):
        t_ = name + ': '
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env=env, ambiguous=told) as a:
            a.ready()
            for (cat, id_), (says, not_) in want.items():
                a.home().open('cat:' + cat).goto(id_); t = a.pane(); snapshot(a, f'inspector-{name.replace(" ", "-")}-' + re.sub(r'\W+', '-', id_))
                ok(f'{t_}{id_} says what matters', all(a.says(x) for x in says), ([x for x in says if not a.says(x)], t))
                ok(f'{t_}{id_} leaves out what goes without saying', not any(x in t for x in not_) and not re.search(r'All projects \(global\)|\b0 (?:values|private|keys)|Nothing needed|Press |\bNone\b', t), t)
            t = a.home().pane(); ok(t_ + 'This Mac does not count again what is worth a look', 'Keys in plain text' not in t and 'To check' not in t and 'find:secret' in ' '.join(a.find('find:secret:SOME_TOKEN').rows()), t)
            a.home().open('cat:skills').goto('skill:~/.codex/skills/solo'); ok(t_ + 'All says which tool has a skill', [b['tool'] for b in a.st.get('badges', [])] == ['codex'], a.pane())
            a.home().tab('codex').open('cap:codex/skills').goto('skill:~/.codex/skills/solo'); ok(t_ + 'the page of the only tool that has it does not', not a.st.get('badges') and a.says('Status on'), a.pane())
            a.goto_first().goto('skill:~/.agents/skills/guide'); ok(t_ + 'but it does when others have it too', len(a.st.get('badges', [])) > 1, a.pane())
            a.home().open('cat:hooks').type('/web.*https').key(ENTER); ok(t_ + 'a search finds a hook by what it waits for', a.st['items'] == 1 and ':login.sh:' in ' '.join(a.rows()), a.text()); a.key(ESC)
            a.home().open('cat:files').goto('file:~/.claude/CLAUDE.md').key(ENTER); ok(t_ + 'a file opens with line numbers and hidden values', a.st['mode'] == 'reader' and re.search(r'\b3 +password: <REDACTED>', a.text()) and a.says('3 private values hidden'), a.text())
            ok(t_ + 'and says where it is', a.P.row_text(2).endswith('Line 1 of 86'), a.P.row_text(2)); ok(t_ + 'the bean says that something is hidden', a.bean() == 'Shh. I covered the private part.', a.bean()); a.keys(DOWN, DOWN); ok(t_ + 'the arrows scroll it', a.P.row_text(2).endswith('Line 3 of 86'), a.P.row_text(2))
            was = a.text(); a.type('p/fuv '); ok(t_ + 'keys of the list below do nothing there', a.text() == was, a.text())
            a.find('find:secret:SOME_TOKEN').key(ENTER); ok(t_ + 'a finding opens its file at the key', a.st['page'] == 'file:~/.claude/settings.json#env:SOME_TOKEN' and '"SOME_TOKEN": "<REDACTED>"' in a.text() and a.says('Only the "env" part is shown.'), a.text())
            code, raw = a.finish(), bytes(a.raw)
            ok(t_ + 'q exits 0', code == 0); ok(t_ + '0 banned words', not banned(a), banned(a))
            out.update(a.verdicts(f'{tag}, {name}'))
    ok('0 changes under HOME', fingerprint(home) == before)

    # rules of hooks that hide a secret behind a dotted flag, in quotes with a space, or right before a bracket
    rules = os.path.join(TMP, f'rules-home-{cols}-{rows}'); hook = lambda name, rule: {'type': 'command', 'command': f'{name}.sh', 'if': rule}
    write(os.path.join(rules, '.claude/settings.json'), json.dumps({'hooks': {'PreToolUse': [{'matcher': 'deploy --auth.token MatchCanary', 'hooks': [hook('probe', 'Bash(deploy -p "abc RuleCanary")')]}, {'matcher': 'Bash', 'hooks': [hook('flag', 'Bash(deploy --token FlagCanary)')]}], 'PostToolUse': [{'matcher': 'Bash', 'hooks': [hook('quoted', 'Bash(run "-pQuotedCanary")'), hook('login', 'Bash(run "-uuser:UserCanary")')]}]}}))
    with App(cols, rows, home=rules, tmpdir=tmp, secrets={}, cwd=rules, ambiguous=1) as a:
        a.ready().open('cat:hooks')
        for name, says in (('quoted', ('only for Bash(run -p<REDACTED>)',)), ('login', ('only for Bash(run -u<REDACTED>)',)), ('probe', ('a tool matching deploy --auth.token <REDACTED>', 'only for Bash(deploy -p <REDACTED>)' if cols >= 160 else 'only for… Event')), ('flag', ('before the AI uses Bash, only for Bash(deploy --token <REDACTED>)',))):
            a.goto_first().goto(f'hook:claude-code:{"PostToolUse" if name in ("quoted", "login") else "PreToolUse"}:{name}.sh'); snapshot(a, 'inspector-rule-' + name); ok(f'{name}: the rule is there without its secret, up to its last bracket', all(a.says(x) for x in says), a.pane())
        ok('no part of the secrets in the rules was ever drawn', b'anary' not in bytes(a.raw))
        a.home()
        for q in ('matchcanary', 'rulecanary', 'flagcanary', 'quotedcanary', 'usercanary'):
            a.type('/' + q); ok(f'/{q} finds nothing', a.st['items'] == 0, a.text()); a.key(ESC)
        a.type('/auth.token'); ok('what is not secret in a matcher can still be found', a.st['items'] == 1, a.text()); a.key(ESC)
        a.finish()
    return out, {}, {}


def background_counts(cols, rows):
    """What is counted after the first frame: skills used in the last 30 days, from chats full of secrets, and what plugins bring."""
    global EXPECTED_CODEX_CALLS
    tag = f'background_counts {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-background-{cols}-{rows}'))
    at, greps = lambda rel: os.path.join(home, rel), read(GREP_LOG)

    def c(label):
        secrets['background ' + label] = hashlib.sha256(('background ' + label).encode()).hexdigest()[:32]
        return secrets['background ' + label]
    now, iso = time.time(), lambda days: datetime.datetime.fromtimestamp(now - days * 86400, datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')
    started = lambda skill, id_, days=1: {'type': 'assistant', 'uuid': 'a' + id_, 'timestamp': iso(days), 'message': {'content': [{'type': 'text', 'text': f'The key is {c("answer")}'}, {'type': 'tool_use', 'id': id_, 'name': 'Skill', 'input': {'skill': skill, 'args': f'--token {c("skill arguments")}'}}]}}
    typed = lambda skill, id_, days=1: {'type': 'user', 'uuid': id_, 'timestamp': iso(days), 'message': {'content': f'<command-message>{skill}</command-message>\n<command-name>/{skill}</command-name>\n<command-args>{c("command arguments")}</command-args>'}}
    said = lambda text: {'type': 'user', 'uuid': 'said', 'timestamp': iso(1), 'message': {'content': text}}
    chat = lambda rel, *lines: write(at('.claude/projects/' + rel), ''.join((x if isinstance(x, str) else json.dumps(x, separators=(',', ':'))) + '\n' for x in lines))
    for name in ('counted', 'heavy', 'unused', 'earlier'):
        write(at(f'.claude/skills/{name}/SKILL.md'), f'---\nname: {name}\ndescription: The {name} one.\n---\nBody.\n')
    write(at('.codex/skills/elsewhere/SKILL.md'), '---\nname: elsewhere\ndescription: Only for Codex.\n---\nBody.\n')
    doc = json.loads(read(at('.claude.json'))); used = lambda n: {'usageCount': n, 'lastUsedAt': int(now * 1000) - 2 * 86400_000}
    doc['skillUsage'].update({'counted': used(12), 'heavy': used(40), 'earlier': used(7)}); write(at('.claude.json'), json.dumps(doc))
    quote = json.dumps(started('unused', 'quoted'), separators=(',', ':')) + ' <command-name>/unused</command-name>'
    chat('app/one.jsonl', started('counted', 't1'), started('counted', 't1'), typed('counted', 'u1'), started('counted', 'old', 31), said(f'password: {c("message")} {quote}'), f'{{"name":"Skill" {c("broken line")}', started(c('name of a skill'), 't2'), typed('demo_ghp_' + c('key as a name'), 'u2'), started(f'two words {c("odd name")}', 't3'))
    chat('app/chat/subagents/two.jsonl', started('pack:counted', 't4'), typed('counted', 'u1'), *[started('heavy', f'h{i}') for i in range(40)])
    chat('app/.env.jsonl', started('unused', 'hidden'), said(c('credential file')))
    os.mkfifo(at('.claude/projects/app/pipe.jsonl')); write(at('chats/far.jsonl'), json.dumps(started('unused', 'far'))); os.symlink(at('chats/far.jsonl'), at('.claude/projects/app/link.jsonl'))
    big = write(at('.claude/projects/app/big.jsonl'), '')  # one endless line without a single real byte on the disk: reading it takes a while, and nothing may wait for it
    os.truncate(big, 6 << 30)
    P = lambda name, files: [write(at(f'{name}/{rel}'), text if isinstance(text, str) else json.dumps(text)) for rel, text in files.items()]
    run = {'type': 'command', 'command': f'run --token {c("plugin hook")}'}
    P('.claude/plugins/cache/market/full/1.0.0', {**{f'skills/{n}/SKILL.md': c('plugin skill') for n in 'abc'}, 'commands/go.md': c('plugin command'), 'hooks/hooks.json': {'hooks': {'Stop': [{'hooks': [run]}]}}, '.mcp.json': {'mcpServers': {n: {'command': 'x', 'env': {'KEY': c('plugin server')}} for n in ('one', 'two')}}, '.env': c('plugin env file')})
    os.symlink('../.env', at('.claude/plugins/cache/market/full/1.0.0/commands/env.md')); os.symlink(at('.claude/CLAUDE.md'), at('.claude/plugins/cache/market/full/1.0.0/commands/out.md'))
    P('.claude/plugins/cache/market/bare/1.0.0', {'README.md': 'Nothing.'})
    P('.codex/plugins/cache/market/tool/1.0.0', {'.codex-plugin/plugin.json': {'skills': './skills/'}, 'skills/a/SKILL.md': '', 'agents/b.md': ''}); P('.codex/plugins/cache/market/twice/1.0.0', {'skills/a/SKILL.md': ''}); P('.codex/plugins/cache/market/twice/2.0.0', {'skills/a/SKILL.md': ''})
    write(at('.codex/config.toml'), read(at('.codex/config.toml')) + '\n[plugins."tool@market"]\nenabled = true\n[plugins."twice@market"]\nenabled = true\n')
    write(at('.claude/plugins/installed_plugins.json'), json.dumps({'version': 2, 'plugins': {f'{n}@market': [{'scope': 'user', 'version': '1.0.0', 'installPath': at(f'.claude/plugins/cache/market/{n}/1.0.0')}] for n in ('full', 'bare')}}))
    before, cache, app = fingerprint(home), os.path.join(tmp, 'mamemop-cache/skill-usage.json'), at('projects/app')
    session = lambda: App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, ambiguous=1)
    skill = lambda name, root='.claude': f'skill:~/{root}/skills/{name}'

    first = []  # with chats that were never counted
    for _ in range(5):
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
            a.wait(); first.append(a.first_ms); t = time.perf_counter(); code = a.finish(); took = time.perf_counter() - t
            ok('q does not wait for the count', code == 0 and took < 2, (code, took))
    ok(f'first frame before any chat is counted: median {statistics.median(first):.0f} ms (under 500)', statistics.median(first) < 500 and not os.path.exists(cache), first)
    says, early = {'counted': '12 times, 3 in the last 30 days', 'heavy': '40 times, 40 in the last 30 days', 'earlier': '7 times, last 2 days ago', 'unused': 'never in Claude Code'}, {}
    look = lambda a: [(f['row'], f['label']) for f in a.st['facts']]
    with session() as a:
        a.wait().open('cat:skills')
        for name in says:
            a.goto_first().goto(skill(name)); a.wait(lambda: any(l == 'Chat memory' for _, l in look(a)), what='its size')  # which has a line of its own, and comes first
            early[name] = (a.st['ready'], a.says('Used ' + says[name]), look(a))
        ok('keys are answered while it counts, and nothing is claimed yet', not early['counted'][0] and not early['counted'][1] and early['unused'][1], early)
        a.ready()
        for name, words in says.items():
            a.goto_first().goto(skill(name)); snapshot(a, 'background-' + name); ok(f'{name}: {words}', a.says('Used ' + words), a.pane())
            ok(f'{name}: no line moved when the count arrived', look(a) == early[name][2], (look(a), early[name][2]))
        a.goto_first().goto(skill('elsewhere', '.codex')); ok('a skill that Claude Code does not have has no such line', not a.says('Used') and not a.says('never in'), a.pane())
        a.home().open('cat:plugins')
        for id_, words in (('plugin:claude-code:full@market', 'Brings 3 skills, 1 command, 1 hook, 2 MCP servers'), ('plugin:codex:tool@market', 'Brings 1 skill, 1 helper agent'), ('plugin:claude-code:bare@market', None), ('plugin:codex:twice@market', None), ('plugin:claude-code:onplugin@market', None)):
            a.goto_first().goto(id_); snapshot(a, 'background-' + id_.split(':')[-1]); ok(f'{id_}: {words or "nothing about what it brings"}', a.says(words) if words else 'Brings' not in a.pane(), a.pane())
        a.home(); os.truncate(big, 16 << 30); f = a.st['f']; a.key(b'r'); a.wait(lambda: a.st['f'] > f and a.bean().startswith('Fresh!'), what='the bean')
        ok('after r the bean does not wait for the count', not a.st['ready'], a.bean()); a.ready()
        a.home().open('cat:skills').goto(skill('counted')); ok('and it is right again', a.says('Used ' + says['counted']), a.pane())
        ok('q exits 0', a.finish() == 0); ok('0 banned words', not banned(a), banned(a)); out.update(a.verdicts(tag))
    EXPECTED_CODEX_CALLS += 1  # the one r above
    kept = read(cache)
    ok('what is kept between two starts holds 0 characters of the chats, and no name', '"files"' in kept and not leaked(secrets, kept) and not re.search(r'counted|heavy|unused|\.jsonl', kept), sorted(leaked(secrets, kept)))
    ok('it never searched with grep', read(GREP_LOG) == greps); ok('0 changes under HOME', {k: v for k, v in fingerprint(home).items() if k != big} == {k: v for k, v in before.items() if k != big})
    return out, {}, {}


def key_help(cols, rows):
    """? opens every key and mark over the page, ? Esc and Left close it, and while searching ? is a character."""
    tag = f'key help {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-help-{cols}-{rows}'))
    before = fingerprint(home)
    WORDS = ['Move, or scroll a file', 'Next column, open a list or a group, or read a file', 'The column or the list before', 'Close, clear the search, or go back', 'Next agent. Shift+Tab goes to the one before', 'Only this project, or all of this Mac', 'Search the list you are in', 'Preview a fix. Nothing changes until you confirm', 'Turn a skill on or off at once. A group asks first', 'Delete a skill, after a preview', 'Undo the last change', 'Next theme, saved for next time. Now: stone', 'Refresh, and ask Codex', 'Close this', 'Quit', 'On', 'Off, or not used', 'Worth a look', 'Key in plain text', 'A share of the biggest', 'All tidy']
    for name, env, told in (('one cell', None, 1), ('two cells', {'MAMEMOP_ICONS': 'nerd'}, 2), ('outside UTF-8', {'LC_ALL': 'C'}, None)):
        t_ = name + ': '
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'), env=env, ambiguous=told) as a:
            a.ready(); spot = lambda: {k: a.st[k] for k in ('page', 'sel', 'filter', 'scope', 'mode', 'scroll') if k in a.st}

            def over(where):
                was, here = a.text(), spot()
                ok(f'{t_}{where}: the footer names ? and q', {'? keys', 'q quit'} <= set(a.keys_shown()), a.keys_shown())
                for close in (b'?', ESC, LEFT):
                    a.key(b'?'); t = a.pane()
                    ok(f'{t_}{where}: every key and mark is there, whole', a.st['page'] == 'help' and a.st['mode'] == 'dialog' and all(k in t for k in WORDS) and 'Space' not in t and '? close' in a.keys_shown(), a.text())
                    a.keys(SPACE, b'v', TAB, b'f', b'r', b'p', b'/', ENTER, b'u'); ok(f'{t_}{where}: no other key acts below it', a.st['page'] == 'help' and a.pane() == t, a.text())
                    a.key(close); ok(f'{t_}{where}: {close!r} closes it, and nothing else', a.text() == was and spot() == here, a.text())
            over('the first column'); a.open('cat:skills').key(DOWN); over('a list'); a.key(ENTER); over('a file'); a.key(LEFT)
            a.type('/man'); a.key(b'?'); ok(t_ + 'while searching, ? is typed', a.st['typing'] and a.st['filter'] == 'man?' and a.st['mode'] == 'columns', a.st); a.keys(BKSP, ENTER); over('a finished search'); a.key(ESC)
            a.home().tab('codex'); over('the page of a tool')
            a.key(b'?'); snapshot(a, 'help-' + name.replace(' ', '-')); t = a.pane(); nerd = a.st['set'] == 'nerd'; ok(t_ + 'it says how to get the other icons', ('--icons plain' in t) == nerd and ('--icons nerd' in t) == (a.st['set'] == 'plain'), t)
            code, raw = a.finish(), bytes(a.raw); ok(t_ + 'q quits from the help', code == 0); ok(t_ + '0 banned words', not banned(a), banned(a))
            out.update(a.verdicts(f'{tag}, {name}'))
    with App(*MIN_SIZE, home=home, tmpdir=tmp, secrets=secrets) as a:
        a.ready().key(b'?'); ok('it is whole in the smallest window too', all(k in a.pane() for k in WORDS), a.text()); a.finish(); out.update(a.verdicts(f'{tag}, {MIN_SIZE[0]}x{MIN_SIZE[1]}'))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def themes(cols, rows):
    """t goes from one theme to the other in the same layout and saves it, --theme and MAMEMOP_THEME only pick one, every older name is matcha, and nothing else is ever written."""
    tag, names = f'themes {cols}x{rows}', ['gray', 'green']; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-themes-{cols}-{rows}'))
    app, saved, before = os.path.join(home, 'projects/app'), os.path.join(home, '.config/mamemop/theme'), fingerprint(home)
    utf = {'LC_ALL': 'en_US.UTF-8'}
    session = lambda env=None, args=(), told=1, **more: App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env={**utf, **(env or {})}, args=args, ambiguous=told, **more)

    def starts(name, want, **how):
        with session(**how) as a:
            a.ready().keys(DOWN, ENTER, LEFT, b'?', b'?'); got = a.st['theme']; code = a.finish()
            ok(f'{name} starts in {want}', got == want and code == 0, (got, code)); out.update(a.verdicts(f'{tag}, {name}'))
    for t in names:
        starts(f'--theme {t}', t, args=['--theme', t], env={'MAMEMOP_THEME': names[t == 'gray']}, told=2)
    for i, old in enumerate(OLD_THEMES):
        starts(f'the older name {old}', 'green', **({'args': ['--theme', old]} if i % 2 else {'env': {'MAMEMOP_THEME': old}}))
    for id_, shown in SHOWN_THEMES.items():
        starts(f'--theme {shown}', id_, args=['--theme', shown]); starts(f'MAMEMOP_THEME={shown}', id_, env={'MAMEMOP_THEME': shown})
    starts('MAMEMOP_THEME=constructor', 'gray', env={'MAMEMOP_THEME': 'constructor'})
    starts('mamemop --theme gray, without a command', 'gray', args=['--theme', 'gray'], command=())
    starts('nothing asked for', 'gray')
    ok('starting in any theme and moving around changes nothing under HOME', fingerprint(home) == before)

    for name, env, told in (('one cell', None, 1), ('two cells, Nerd Font', {'MAMEMOP_ICONS': 'nerd'}, 2), ('light', {'MAMEMOP_BACKGROUND': 'light'}, 1), ('outside UTF-8', {'LC_ALL': 'C'}, None)):
        t_, config = name + ': ', os.path.join(TMP, f'config-{cols}-{re.sub("[ ,]+", "-", name)}')
        with session({**(env or {}), 'XDG_CONFIG_HOME': config}, told=told, images=True) as a:
            a.ready(); shape = lambda: {k: v for k, v in a.st.items() if k not in (*COUNTERS, 'theme', 'speech', 'icons', 'picture')}

            def words_():
                """All the words but those of the bean, and the name of the theme in the help."""
                area = a.st['area']; seen = a.region(0, 0, cols, area['y']) + a.region(area['w'], area['y'], cols - area['w'], area['h']) + a.region(0, rows - 2, cols, 2)
                return [re.sub(r'Now: (stone|matcha)$', '', l) for l in seen]

            def cycle(where):
                """t, twice: both themes, in the same places, named by the bean, and back again."""
                was, spot = words_(), shape(); seen, same, held, named = [], [], [], []
                for _ in names:
                    a.key(b't'); now = a.st['theme']; seen.append(now)
                    same.append(shape() == spot and words_() == was); held.append(read(os.path.join(config, 'mamemop/theme')) == now + '\n')
                    named.append(a.bean() == f'New colors! {SHOWN_THEMES[now]}, {names.index(now) + 1} of 2'); snapshot(a, f'theme-{now}-{where.replace(" ", "-")}-{re.sub("[ ,]+", "-", name)}')
                ok(f'{t_}{where}: t goes to the other theme and back', seen == ['green', 'gray'], seen)
                ok(f'{t_}{where}: in the very same layout', all(same), a.st); ok(f'{t_}{where}: each one is saved at once', all(held), held)
                ok(f'{t_}{where}: and the bean says its name', all(named), a.bean())
            ok(t_ + 'nothing is saved before t', not os.path.exists(config))
            cycle('the first column'); a.key(DOWN); ok(t_ + 'the next key takes the name away', 'New colors!' not in a.text(), a.bean())
            a.home().open('cat:skills'); cycle('a list'); a.key(DOWN); a.key(ENTER); cycle('a file'); a.key(b'?'); cycle('the help'); a.keys(ESC, LEFT); a.home().tab('codex'); cycle('the tab of a tool'); a.home()
            ok(t_ + 't stands in the help only', 't theme' not in a.keys_shown() and 't theme' in a.key(b'?').keys_shown(), a.keys_shown()); a.key(ESC)
            a.type('/t'); ok(t_ + 'while searching, t is typed', a.st['theme'] == 'gray' and a.st['filter'] == 't' and a.st['typing'], a.st); a.key(ESC)
            a.home().open('cat:files').goto('file:~/.codex/config.toml').key(b'f').key(b't'); ok(t_ + 'over a fix preview, t does nothing', a.st['theme'] == 'gray' and a.st['page'] == 'change:preview', a.st)
            a.keys(ESC, b't'); code = a.finish()
            ok(t_ + 'q exits 0, and the theme is all that was saved', code == 0 and {os.path.relpath(os.path.join(d, f), config): read(os.path.join(d, f)) for d, _, fs in os.walk(config) for f in fs} == {'mamemop/theme': 'green\n'})
            out.update(a.verdicts(f'{tag}, {name}'))
        with session({'XDG_CONFIG_HOME': config}, told=told) as a:
            a.ready(); ok(t_ + 'the next start uses it', a.st['theme'] == 'green', a.st['theme']); a.finish()
        if name == 'one cell':
            starts('--theme over the saved one', 'gray', env={'XDG_CONFIG_HOME': config}, args=['--theme=stone']); starts('MAMEMOP_THEME over the saved one', 'gray', env={'XDG_CONFIG_HOME': config, 'MAMEMOP_THEME': 'stone'})
    old = os.path.join(TMP, f'config-old-{cols}'); write(os.path.join(old, 'mamemop/theme'), 'strawberry\n')
    with session({'XDG_CONFIG_HOME': old}) as a:
        a.ready().key(DOWN); first, held = a.st['theme'], read(os.path.join(old, 'mamemop/theme')); a.key(b't'); a.finish()
        ok('a saved name of the older themes starts in green, and the file is left alone until t', (first, held, read(os.path.join(old, 'mamemop/theme'))) == ('green', 'strawberry\n', 'gray\n'), (first, held))
    ok('0 changes under HOME while XDG_CONFIG_HOME is elsewhere', fingerprint(home) == before)
    locked = os.path.join(TMP, f'locked-{cols}'); os.makedirs(locked, 0o555)
    with session({'XDG_CONFIG_HOME': locked}) as a:
        a.ready().key(b't'); got = a.st['theme']; code = a.finish(); ok('where nothing can be saved, t still works and says nothing', got == 'green' and code == 0 and not os.listdir(locked) and b'EACCES' not in a.raw, got)
    for want in ('green', 'gray'):  # XDG_CONFIG_HOME must be absolute, or it does not count
        with session({'XDG_CONFIG_HOME': 'not/absolute'}) as a:
            a.ready().key(b't'); a.finish()
        ok(f'without XDG_CONFIG_HOME, {want} is saved in ~/.config', read(saved) == want + '\n')
    after = fingerprint(home); new, changed = set(after) - set(before), {p for p in before if after.get(p) != before[p]}
    ok('the only new file under HOME is the theme', new == {os.path.dirname(saved), saved} and changed <= {os.path.dirname(os.path.dirname(saved))}, (new, changed))
    return out, {}, {}


def icons(cols, rows):
    """--icons, then MAMEMOP_ICONS, then the terminal decide which icons there are. The layout is the same with all of them."""
    tag = f'icons {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-icons-{cols}'))
    before, app = fingerprint(home), os.path.join(home, 'projects/app')
    TERMS = [('nothing known', {}, 'plain'), *((t, {'TERM_PROGRAM': t}, 'nerd') for t in ('ghostty', 'WezTerm', 'kitty', 'Orca')), *((t, {'TERM_PROGRAM': t}, 'plain') for t in ('Apple_Terminal', 'iTerm.app', 'vscode', 'tmux')), ('xterm-kitty', {'TERM': 'xterm-kitty'}, 'nerd'), ('xterm-ghostty', {'TERM': 'xterm-ghostty'}, 'nerd'),
             *((f'Ghostty inside {k}', {'TERM_PROGRAM': 'ghostty', k: '1'}, 'plain') for k in ('TMUX', 'STY', 'ZELLIJ')), ('MAMEMOP_ICONS=nerd', {'MAMEMOP_ICONS': 'nerd'}, 'nerd'), ('MAMEMOP_ICONS=plain in Ghostty', {'MAMEMOP_ICONS': 'plain', 'TERM_PROGRAM': 'ghostty'}, 'plain'),
             ('an unknown MAMEMOP_ICONS', {'MAMEMOP_ICONS': 'constructor'}, 'plain'), ('nerd outside UTF-8', {'MAMEMOP_ICONS': 'nerd', 'LC_ALL': 'C'}, 'ascii')]
    for name, env, want in TERMS:
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env=env) as a:
            a.wait().check_frame(); got = a.st['set']; a.finish(); ok(f'{name}: {want}', got == want and (want == 'nerd') == bool(re.search('[\ue000-\uf8ff\U000f0000-\U000fffff]', a.raw.decode())), got); out.update({k: v for k, v in a.verdicts(f'{tag}, {name}').items() if not v})
    places = {}
    for args, env, command in ((['--icons', 'nerd'], {'MAMEMOP_ICONS': 'plain'}, ('tui',)), (['--icons=plain'], {'TERM_PROGRAM': 'ghostty'}, ('tui',)), (['--icons', 'nerd'], {}, ())):
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, args=args, env=env, command=command, ambiguous=1) as a:
            a.ready(); first = a.st['set'], [(l['id'], l['row'], l['nameX']) for l in a.st['kinds']], a.st['widths']; a.open('cat:hooks').keys(ENTER, LEFT, LEFT, TAB, TAB); a.finish()
            ok(f'{" ".join(("mamemop", *command, *args))} wins over the rest', first[0] == args[-1].split('=')[-1], first[0]); places[first[0]] = first[1:]; out.update(a.verdicts(f'{tag}, {" ".join((*command, *args))}'))
    ok('both sets put every name in the same place', places['nerd'] == places['plain'], places)
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def build_tools(home, secrets, bare):
    """Settings of all 5 tools, with a made-up secret in every key that must never be shown, beside the few that may.
    bare: nothing about these secrets gives them away, so only the list of allowed keys keeps them off the pages of the tools."""
    rng = random.Random(56)

    def c(label, prefix=''):
        prefix = prefix or ('' if bare else 'sk-proj-')
        secrets['tools ' + label] = ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32))
        return prefix + secrets['tools ' + label]
    f = lambda rel, text: write(os.path.join(home, rel), text)
    J = lambda v: json.dumps(v, indent=2)
    f('.claude/settings.json', J({'model': 'opus[1m]', 'permissions': {'defaultMode': 'acceptEdits', 'allow': [f'Bash(run {c("claude permission")})']}, 'env': {'PLAIN': c('claude env')}, 'apiKeyHelper': c('claude helper'),
                                  'httpProxy': c('claude proxy'), 'sandboxProxy': c('claude sandbox proxy'), 'statusLine': {'type': 'command', 'command': c('claude status line')}, 'somethingNew': c('claude unknown key'), 'enabledPlugins': {'helper@market': True, 'idle@market': False},
                                  'hooks': {'Stop': [{'hooks': [{'type': 'command', 'command': f'./done.sh --token {c("claude hook")}'}]}]}}))
    f('.claude/CLAUDE.md', 'Be brief.\n'); f('.claude/rules/style.md', 'Two spaces.\n'); f('.claude/rules/web/css.md', 'No floats.\n')
    f('.claude/agents/reviewer.md', f'---\nname: reviewer\n---\npassword: {c("claude agent file")}\n'); f('.claude/commands/old.md', 'Old.\n')
    f('.claude/skills/tidy/SKILL.md', '---\nname: tidy\ndescription: Tidies.\n---\nBody.\n')
    f('.claude.json', J({'mcpServers': {'docs': {'command': 'npx', 'env': {'A': c('claude server env')}}}, 'primaryApiKey': c('claude account key')}))
    f('.codex/config.toml', f"""model = "gpt-6"
model_reasoning_effort = "high"
sandbox_mode = "{c('codex wrong word')}"
experimental_bearer = "{c('codex top level')}"
notify = ["run", "{c('codex notify')}"]
[model_providers.own]
base_url = "https://x/{c('codex provider')}"
[mcp_servers.docs]
command = "npx"
[mcp_servers.docs.env]
A = "{c('codex server env')}"
[projects."/no/such/folder/one"]
trust_level = "trusted"
""")
    f('.codex/AGENTS.md', 'Be brief.\n'); f('.codex/agents/reviewer.toml', f'api_key = "{c("codex agent file")}"\n'); f('.codex/auth.json', J({'OPENAI_API_KEY': c('codex login')}))
    f('.gemini/antigravity-cli/settings.json', '{\n  // a note\n  "model": "Gemini Pro (High)", "agentMode": "plan", "enableTerminalSandbox": true, "colorScheme": "%s",\n  "trustedWorkspaces": ["%s"], "gcp": {"project": "%s"},\n}\n' % (c('antigravity theme'), c('antigravity workspace'), c('antigravity project')))
    f('.gemini/config/hooks.json', '{ "broken": "%s", ' % c('antigravity broken hooks')); f('.gemini/antigravity/mcp_oauth_tokens.json', J({'t': c('antigravity login')})); f('.gemini/GEMINI.md', 'Be brief.\n')
    f('.pi/agent/settings.json', J({'defaultProvider': 'example', 'defaultModel': f'arn:aws:bedrock:us-east-1:123456789012:{c("pi model address")}', 'defaultThinkingLevel': 'high', 'shellCommandPrefix': c('pi prefix'), 'npmCommand': [c('pi npm')], 'httpProxy': c('pi proxy'),
                                    'packages': ['npm:@acme/pi-notes@1.2.0', f'git:https://me:{c("pi package login")}@example.com/pack', {'source': 'npm:pi-web', 'note': c('pi package note')}]}))
    f('.pi/agent/AGENTS.md', 'Be brief.\n'); f('.pi/agent/extensions/hello.ts', 'export default function hello(pi) {}\n')
    for name in ('auth.json', 'mcp-auth.json', 'models.json'):
        f('.pi/agent/' + name, J({'x': c('pi ' + name)}))
    f('.config/opencode/opencode.json', J({'model': '{env:OPENCODE_MODEL}', 'default_agent': 'build', 'provider': {'own': {'options': {'apiKey': c('opencode key'), 'baseURL': c('opencode address')}}}, 'agents': {'writer': {'system': c('opencode agent text')}}, 'commands': {'audit': {'template': c('opencode command text')}}}))
    f('.config/opencode/cli.json', J({'theme': {'name': 'tokyonight', 'mode': 'dark'}, 'other': c('opencode cli')}))
    p = 'projects/app/'
    f(p + '.claude/settings.json', J({'model': 'sonnet', 'env': {'B': c('project env')}})); f(p + '.claude/settings.local.json', J({'permissions': {'defaultMode': 'plan'}, 'apiKeyHelper': c('project helper')}))
    f(p + 'AGENTS.md', 'Notes.\n'); f(p + '.pi/prompts/review.md', f'token: {c("project prompt file")}\n')


ODD_KEYS = ('top', 'sections', 'toString', 'model', 'permissions', 'sandbox', 'outputStyle', 'hooks', 'env', 'enabledPlugins', 'skillOverrides', 'skillUsage', 'mcpServers', 'mcp', 'projects', 'plugins', 'skills', 'packages', 'extensions', 'prompts', 'themes', 'theme', 'agents', 'commands', 'command', 'default_agent')


def tool_overview(cols, rows):
    """The page of each tool: its key settings, what is set up, what is not, and none of the values that are not on the list."""
    tag = f'tool overview {cols}x{rows}'; out, ok = checks(tag)
    root = os.path.join(TMP, f'mock-overview-{cols}-{rows}'); home, tmp, secrets = os.path.join(root, 'home'), os.path.join(root, 'tmp'), {}
    build_tools(home, secrets, False); os.makedirs(tmp)
    before, app, N = fingerprint(home), os.path.join(home, 'projects/app'), 'Not set up yet'
    want = {  # tool: (its settings, what is set up, what is not, what could not be checked), in the order of capabilities.mjs
        'claude-code': (['Model opus[1m]', 'Starting mode acceptEdits', 'Sandbox not set here', 'Written in ~/.claude/settings.json'], ['Instructions', 'Rule files 2', 'Skills 1', 'Helper agents', 'Hooks 1', 'MCP Servers 1', 'Plugins 2', 'Commands', 'Chat Memory 1 KB', 'Settings files 3'], ['Output styles', 'Themes'], []),
        'codex': (['Model gpt-6', 'Reasoning high', 'Approvals not set here', 'Sandbox custom value set', 'Written in ~/.codex/config.toml'], ['Instructions 2', 'Helper agents', 'MCP Servers 1', 'Chat Memory 1 KB', 'Settings files 1'], ['Skills', 'Hooks', 'Plugins'], []),
        'antigravity': (['Model Gemini Pro (High)', 'Starting mode plan', 'Sandbox true', 'Theme custom value set', 'Written in ~/.gemini/antigravity-cli/settings.json'], ['Instructions 2', 'Chat Memory 1 KB', 'Settings files 2'], ['Rule files', 'Skills', 'Helper agents', 'MCP Servers', 'Plugins', 'Themes'], ['Hooks']),
        'pi': (['Provider example', 'Model custom value set', 'Thinking high', 'Theme not set here', 'Written in ~/.pi/agent/settings.json'], ['Instructions 2', 'Extensions 4', 'Prompt templates', 'Chat Memory 1 KB', 'Settings files 1'], ['Skills', 'MCP Servers', 'Themes'], []),
        'opencode': (['Model from an environment variable', 'Starting agent build', 'Theme tokyonight', 'Written in ~/.config/opencode/opencode.json', '~/.config/opencode/cli.json'], ['Instructions 2', 'Skills 1', 'Helper agents', 'Commands', 'Chat Memory 1 KB', 'Settings files 2'], ['MCP Servers', 'Plugins', 'Themes'], []),
    }
    looks = [('one cell', {}, 1), ('two cells', {'MAMEMOP_THEME': 'green', 'MAMEMOP_ICONS': 'nerd'}, 2), ('outside UTF-8', {'LC_ALL': 'C'}, None)]
    for name, env, told in looks:
        t_, ascii_ = name + ': ', name == 'outside UTF-8'
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env=env, ambiguous=told) as a:
            a.ready()
            for tool, (settings, done, todo, unsure) in want.items():
                a.home().tab(tool); snapshot(a, f'overview-{tool}-{name.replace(" ", "-")}')
                ok(f'{t_}{tool}: its settings, as the files have them', a.st['sel'] == 'set:key' and all(a.says(s) for s in settings), a.pane())
                got = a.all_rows(); got.pop('look', None); texts = [f'{n} {s}'.strip() for i, (n, s, _) in got.items() if i != 'set:key']; heads = [h['text'] for h in a.st['heads'] if h['x'] == 2]
                ok(f'{t_}{tool}: what is set up with its count, then what is not, in one order', texts == [*done, *unsure, *todo], texts)
                ok(f'{t_}{tool}: what is not set up is under its heading, and faint', heads == ['Could not check'] * bool(unsure) + [N] and all(k['dim'] == (k['name'] in todo + unsure) for k in a.st['kinds'] if k['id'].startswith('cap:')), (heads, a.st['kinds']))
                for i, id_ in enumerate(list(got)[1:]):
                    a.goto_first().goto(id_); what = list(got)[1 + i]
                    if i < len(done):
                        ok(f'{t_}{what}: Enter leads to its list, or reads its only file', len({'→ column', 'Right column', 'Enter read'} & set(a.keys_shown())) == 1, a.keys_shown()); a.key(ENTER)
                        ok(f'{t_}{what}: and it is there', a.st['page'] != f'{tool}:' and (a.st['mode'] == 'reader' or a.st['items'] > 0) and 'cannot be read' not in a.text(), a.text()); a.key(LEFT)
                    elif i >= len(done) + len(unsure):
                        t = a.pane(); was = a.text(); a.keys(ENTER, b'f')
                        ok(f'{t_}{what}: says what it is, where it goes and how, and Enter and f do nothing', a.says('How to set it up') and (a.says('For all projects') or a.says('For one project')) and 'To stop using it' in t and a.text() == was and got[id_][2] is None, t)
                    ok(f'{t_}{what}: Left comes back to it', (a.st['page'], a.st['sel']) == (f'{tool}:', id_), a.st['sel'])
            for tool, cap, item, says in (('claude-code', 'rules', 'file:~/.claude/rules/web/css.md', 'No floats.'), ('pi', 'plugins', 'entry:pi/plugins/global/npm:@acme/pi-notes@1.2.0', 'packages')):
                a.home().tab(tool).open(f'cap:{tool}/{cap}').goto(item).key(ENTER); ok(f'{t_}{item}: opens its file', a.st['mode'] == 'reader' and says in a.text(), a.text())
            for tool, cap, says in (('claude-code', 'agents', 'password: <REDACTED>'), ('codex', 'agents', 'api_key = "<REDACTED>"'), ('pi', 'prompts', 'token: <REDACTED>')):
                a.home().tab(tool).open(f'cap:{tool}/{cap}'); ok(f'{t_}{tool}, {cap}: a single file is read at once, with hidden values', a.st['mode'] == 'reader' and says in a.text(), a.text())
            a.home().tab('claude-code').key(b'p'); got = a.all_rows(); seen = '\n'.join(t for t, (p, _) in a.screens.items() if p == 'claude-code:')
            ok(f'{t_}in a project: the settings of its own files', a.says('Model sonnet') and a.says('Starting mode plan'), a.pane())
            ok(f'{t_}in a project: what is set up everywhere is not called missing', 'Not in this project' in seen and 'cap:claude-code/themes' not in got and a.goto('cap:claude-code/rules').says('It is set up for all projects, and not in this one.'), got)
            a.key(b'p').key(b'/').type('style').key(ENTER); ok(f'{t_}/ finds a row of the page', a.st['sel'] == 'kind:styles' and a.st['items'] == 2, (a.st['sel'], a.st['page'], a.st['filter'])); a.key(ESC)
            code, raw = a.finish(), bytes(a.raw); ok(t_ + 'q exits 0', code == 0); ok(t_ + '0 banned words', not banned(a), banned(a))
            out.update(a.verdicts(f'{tag}, {name}'))
    ok('0 changes under HOME', fingerprint(home) == before)

    # Secrets that look like any other word: every page of every tool in both scopes, without opening the files themselves.
    plain, hidden = os.path.join(root, 'plain'), {}
    build_tools(plain, hidden, True)
    with App(cols, rows, home=plain, tmpdir=tmp, secrets=hidden, cwd=os.path.join(plain, 'projects/app')) as a:
        a.ready()
        for _ in ('all of this Mac', 'this project'):
            for tool in want:
                a.home().tab(tool)
                for id_ in a.all_rows():
                    a.goto_first().goto(id_)
                    if '→ column' in a.keys_shown():
                        a.key(ENTER); a.all_rows(); last = None
                        while a.st['sel'] != last:
                            last = a.st['sel']; a.key(DOWN)
                        a.key(LEFT)
            a.key(b'p')
        for where in ('all', *want):
            a.home().tab(where)
            for label, value in hidden.items():  # what is hidden cannot be found by its start either
                if where == 'all' or label.split()[1] == where.split('-')[0]:
                    a.key(b'/').type(value[:4]); ok(f'{where}: searching for {label} finds nothing', a.st['items'] == 0, a.text()) if a.st['items'] else None; a.key(ESC)
        a.finish(); lines = [json.dumps(json.loads(l)) for l in a.states.decode().split('\n') if l]
        shown = [k for k, v in hidden.items() if any(v[i:i + 6] in l for l in lines for i in range(27))]
        ok('none of them is in what the app tells the tests, or found by its first letters', not shown, shown); out.update(a.verdicts(tag + ', secrets that look like words'))
    clean = os.path.join(root, 'clean'); os.makedirs(os.path.join(clean, '.codex'))
    with App(cols, rows, home=clean, tmpdir=tmp, secrets={}, cwd=clean) as a:
        a.ready(); ok('a tool that is not here has no tab', [t['id'] for t in a.st['tabs']] == ['all', 'codex'], a.st['tabs']); a.tab('codex'); got = a.all_rows()
        ok('one with an empty folder has everything still to set up', a.says('Model not set here') and a.says('(not created yet)') and a.says(N) and len(got) >= 6, a.text()); a.finish(); out.update(a.verdicts(tag + ', nothing there'))
    return out, {}, {}


def tool_overview_edges(cols, rows):
    """Every tool when its files hold what nobody expects, and files that cannot be read."""
    tag = f'tool overview edges {cols}x{rows}'; out, ok = checks(tag)
    root = os.path.join(TMP, f'mock-overview-edges-{cols}-{rows}')
    FILES = ('.claude/settings.json', '.claude/settings.local.json', '.claude.json', '.claude/plugins/installed_plugins.json', '.codex/hooks.json', '.pi/agent/settings.json', '.pi/agent/mcp.json', '.gemini/settings.json', '.gemini/antigravity-cli/settings.json', '.gemini/config/hooks.json', '.gemini/config/mcp_config.json', '.config/opencode/opencode.json', '.config/opencode/cli.json',
             'proj/opencode.json', 'proj/.mcp.json', 'proj/.claude/settings.json', 'proj/.codex/hooks.json', 'proj/.pi/settings.json')
    ODD = ('{"top": true}', '[7]', '{%s}' % ', '.join(f'"{k}": true' for k in ODD_KEYS), '{%s}' % ', '.join(f'"{k}": {{"a": [null, true, {{"hooks": [null, {{"command": {{"toString": 1}}}}]}}], "constructor": {{"command": true, "version": {{}}}}, "__proto__": {{"command": "x", "args": 7}}}}' for k in ODD_KEYS), '{ "broken": ')
    for n, doc in enumerate(ODD):
        odd = os.path.join(root, f'odd{n}'); proj = os.path.join(odd, 'proj'); os.makedirs(os.path.join(proj, '.git'))
        for rel in FILES:
            write(os.path.join(odd, rel), doc)
        with App(cols, rows, home=odd, tmpdir=os.path.join(odd, 'tmp'), secrets={}, cwd=proj) as a:
            a.ready(); seen = 0
            for _ in ('all projects', 'this one'):
                pages = {}
                for t in [t['id'] for t in a.st['tabs']]:
                    a.home().tab(t); walk(a, pages)
                seen += len(pages); a.home().key(b'p')
            ok(f'files with keys and values nobody expects ({n + 1} of {len(ODD)}): every page still opens', seen > 20, seen)
            if doc.endswith(': '):
                got = [f for i, (_, f, _) in a.home().open('look').all_rows().items() if i.startswith('find:broken:')]; ok('files that cannot be read are worth a look', len(got) >= 5 and all("can't be read" in g for g in got), got)
            a.finish(); out.update(a.verdicts(tag + f', unexpected values {n + 1}'))
    return out, {}, {}


def finding_titles(cols, rows):
    """Several plaintext keys and broken shortcuts: every row names its own, on the list and in search."""
    tag = f'finding titles {cols}x{rows}'; out, ok = checks(tag)
    root = os.path.join(TMP, f'titles-{cols}'); home, tmp = os.path.join(root, 'home'), os.path.join(root, 'tmp')
    app, skills = os.path.join(home, 'projects/app'), os.path.join(home, '.claude/skills')
    rng = random.Random(45)
    keys, names, project_keys = ['EXAMPLE_API_KEY', 'OTHER_TOKEN'], ['old-lint', 'old-review', 'old-deploy'], ['GITHUB_PERSONAL_ACCESS_TOKEN', 'LOCAL_API_KEY']
    secrets = {k: ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32)) for k in keys + project_keys}
    write(os.path.join(home, '.claude/settings.json'), json.dumps({'env': {k: secrets[k] for k in keys}}))
    write(os.path.join(app, '.claude/settings.local.json'), json.dumps({'env': {k: secrets[k] for k in project_keys}}))
    os.makedirs(skills); os.makedirs(tmp)
    for n in names:
        os.symlink(f'../../.agents/skills/{n}', os.path.join(skills, n))
    subprocess.run(['git', 'init', '-q', '-b', 'main', app], check=True, capture_output=True, env=dict(CLEAN_ENV, HOME=home, GIT_CONFIG_GLOBAL='/dev/null'))
    before = fingerprint(home)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        a.ready()

        def shown(kind):  # what the rows say on the screen itself
            got, last = [], None
            a.home().open('look').goto(kind)
            while a.st['sel'].startswith(kind) and a.st['sel'] != last:
                last = a.st['sel']; l = next(l for l in a.st['list'] if l['on']); got.append(''.join(' ' if x is None else x[0] for x in a.P.g[l['row']][l['nameX']:a.st['widths']['kinds'] + a.st['widths']['items'] - 2]).strip()); titles.append(a.st['title']); a.key(DOWN)
            return got
        titles = []
        got = shown('find:secret:'); ok('each plaintext key has a row that names it, whole', got == keys + project_keys, got)
        got = shown('find:shortcut:'); ok('each broken shortcut has a row that names it', sorted(got) == sorted(names), got)
        ok('and beside it stands what is wrong', set(titles) == {*(f'{k} is plaintext in settings.json' for k in keys), *(f'{k} is plaintext in settings.local.json' for k in project_keys), *(f'Broken skill shortcut: {n}' for n in names)}, titles)
        for name, title in ((keys[1], f'{keys[1]} is plaintext in settings.json'), (names[1], f'Broken skill shortcut: {names[1]}')):
            a.home().type('/' + name.lower()).key(ENTER); ok(f'search finds the finding for {name}', a.st['sel'].startswith('find:') and a.st['title'] == title, a.text()); a.key(ESC)
        a.home().key(b'p'); got = shown('find:secret:'); ok('in the project only its own', got == project_keys, got)
        ok('q exits 0', a.finish() == 0); out.update(a.verdicts(tag))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def codex_key(cols, rows):
    """The only plaintext key is in the MCP settings of Codex: never "All tidy!", and never its value."""
    tag = f'codex key {cols}x{rows}'; out, ok = checks(tag)
    root = os.path.join(TMP, f'codex-key-{cols}'); home, tmp = os.path.join(root, 'home'), os.path.join(root, 'tmp')
    app, rng = os.path.join(home, 'projects/app'), random.Random(98)
    secrets = {k: ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32)) for k in ('docs', 'search', 'project')}
    server = lambda name, value: f'[mcp_servers.{name}]\ncommand = "npx"\n[mcp_servers.{name}.env]\nDOCS_API_KEY = "{value}"\n'
    config = write(os.path.join(home, '.codex/config.toml'), 'model = "gpt"\n' + server('docs', secrets['docs']))
    os.makedirs(tmp); os.makedirs(app)
    subprocess.run(['git', 'init', '-q', '-b', 'main', app], check=True, capture_output=True, env=dict(CLEAN_ENV, HOME=home, GIT_CONFIG_GLOBAL='/dev/null'))
    before, found = fingerprint(home), 'find:secret:DOCS_API_KEY'
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, ambiguous=1) as a:
        a.ready(); t = a.text(); snapshot(a, 'codex-key')
        ok(f'first frame in {a.first_ms:.0f} ms (under 500)', a.first_ms < 500)
        ok('the first screen does not say all is tidy', a.bean() == 'Oops! A key is sitting out in the open.' and 'All tidy!' not in t and 'sparkly' not in t, t)
        ok('and there is something worth a look', a.rows().get('look') == ('Worth a look', '1', 'secret'), a.rows())
        got = a.open('look').all_rows()
        ok('it is the key, and only that', len(got) == 1 and next(iter(got)).startswith(found) and next(iter(got.values())) == ('DOCS_API_KEY', 'Codex, config.toml', 'secret'), got)
        if not got:
            a.finish(); return out, {}, {}
        t = a.goto(found).pane(); snapshot(a, 'codex-key-finding')
        ok('beside it: the tool, the file, the server and what to do', a.st['title'] == 'DOCS_API_KEY is plaintext in config.toml' and all(a.says(x) for x in ('Codex', 'DOCS_API_KEY in plain text', '~/.codex/config.toml', 'mcp_servers.docs.env', 'environment variable')), t)
        a.key(ENTER); ok('Enter opens the file, with the value hidden', a.st['mode'] == 'reader' and 'DOCS_API_KEY = "<REDACTED>"' in a.text(), a.text())
        a.home().tab('codex'); row = a.all_rows()['cap:codex/files']; ok('the Codex tab is marked, and so are its files', '! Codex' in flat(a.P.row_text(0)) and row[1:] == ('1', 'secret'), (a.P.row_text(0), row))
        a.goto('cap:codex/files').key(ENTER).goto('file:~/.codex/config.toml'); snapshot(a, 'codex-key-tab'); ok('and so is the file in its list, which names the key', a.says('DOCS_API_KEY in plain text'), a.text())
        a.home().key(b'p'); ok('it is not a key of the project', 'look' not in a.all_rows(), a.text())
        ok('q exits 0', a.finish() == 0); out.update(a.verdicts(tag))
    ok('0 changes under HOME', fingerprint(home) == before)
    write(config, read(config) + server('search', secrets['search']))
    write(os.path.join(app, '.mcp.json'), json.dumps({'mcpServers': {'web': {'command': 'npx', 'env': {'PROJECT_TOKEN': secrets['project']}}}}))
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, ambiguous=1) as a:
        a.ready(); got = [r[0] for i, r in a.open('look').all_rows().items() if i.startswith('find:secret:')]
        ok('the same key of two servers is told apart', got == ['DOCS_API_KEY (docs)', 'DOCS_API_KEY (search)', 'PROJECT_TOKEN'], got)
        a.home().key(b'p').open('look'); got = [i for i in a.all_rows() if i.startswith('find:secret:')]; ok('in the project only its own', len(got) == 1 and got[0].startswith('find:secret:PROJECT_TOKEN'), got)
        a.goto('find:secret:PROJECT_TOKEN'); ok('which can be shared', a.says('people you share the project with') and a.says('~/projects/app/.mcp.json'), a.pane())
        a.key(ENTER); ok('Enter opens the servers of the project at the key', a.st['page'].endswith('.mcp.json#mcpServers:PROJECT_TOKEN') and '"PROJECT_TOKEN": "<REDACTED>"' in a.text(), a.text())
        a.finish(); out.update(a.verdicts(tag + ', more servers'))
    return out, {}, {}


def redaction_smoke(cols, rows):
    """Fast smoke check: secrets in an isolated HOME stay off the terminal while moving around."""
    tag = f'redaction smoke {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-smoke-{cols}'))
    before = fingerprint(home)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app')) as a:
        a.ready().open('cat:files', 'file:~/.codex/config.toml'); ok('a file holding secrets opens with values redacted', 'api_token = "<REDACTED>"' in a.text() and a.says('private values hidden'), a.text())
        a.home().tab('codex').open('cap:codex/hooks').keys(DOWN, DOWN, TAB, TAB); a.home().keys(b'?', ESC, b't', b'p', b'p')
        a.type('/codex').key(ENTER); ok('search works without leaking a secret', a.st['items'] > 0 and not leaked(secrets, a.raw)); a.key(ESC)
        ok('q exits 0', a.finish() == 0); out.update(a.verdicts(tag))
    after = fingerprint(home); own = os.path.join(home, '.config')
    ok('0 changes under HOME but the theme, including .git', {p: v for p, v in after.items() if p != own and not p.startswith(own + '/mamemop')} == {p: v for p, v in before.items() if p != own})
    return out, a.screens, a.summaries


def config_roots(cols, rows):
    """Custom CLAUDE_CONFIG_DIR, CODEX_HOME and PI_CODING_AGENT_DIR paths are read, and credential stores stay closed."""
    tag, out = f'config roots {cols}x{rows}', {}
    ok = lambda name, v, why='': out.__setitem__(f'{tag}: {name}{"" if v or not why else "  " + str(why)[:900]}', bool(v))
    root = os.path.join(TMP, f'config-roots-{cols}-{rows}')
    home, tmp = os.path.join(root, 'home'), os.path.join(root, 'tmp')
    secrets, rng = {}, random.Random(7919)

    def c(label):
        secrets[label] = ''.join(rng.choice(string.ascii_letters + string.digits) for _ in range(32))
        return secrets[label]
    J = lambda v: json.dumps(v, indent=2)
    hook = lambda cmd: [{'hooks': [{'type': 'command', 'command': cmd}]}]
    f = lambda rel, text: write(os.path.join(home, rel), text)
    custom_claude, custom_codex, custom_pi = 'custom-claude', 'custom-codex', 'custom-pi'  # custom-pi has no .pi segment
    app = os.path.join(home, 'projects/app')
    os.makedirs(tmp, exist_ok=True)
    os.makedirs(app, exist_ok=True)
    f(f'{custom_claude}/settings.json', J({
        'model': 'opus-custom',
        'env': {'CUSTOM_API_KEY': c('claude env')},
        'hooks': {'Stop': hook(f'{home}/{custom_claude}/alt-claude-hook.sh --token {c("claude hook")}')},
        'mcpServers': {'custom-claude-mcp': {'url': f'https://me:{c("claude mcp login")}@claude.example.com/mcp?token={c("claude mcp query")}', 'env': {'CLAUDE_MCP_KEY': c('claude mcp env')}}},
        'enabledPlugins': {'custom-off@m': False, 'custom-on@m': True},
    }))
    f(f'{custom_claude}/CLAUDE.md', f'# Custom Claude\npassword: {c("claude md")}\n')
    f(f'{custom_claude}/skills/custom-skill/SKILL.md', '---\nname: custom-skill\ndescription: Custom skill for env check.\n---\nBody.\n')
    f(f'{custom_claude}/plugins/installed_plugins.json', J({'plugins': {'custom-on@m': [{'version': '1.0.0'}]}}))
    f(f'{custom_codex}/config.toml', f'model = "gpt-custom"\napi_token = "{c("codex toml")}"\n[mcp_servers.custom-codex-mcp]\ncommand = "npx"\nargs = ["--token", "{c("codex mcp arg")}"]\n[projects."/no/such/custom-dead-folder"]\ntrust_level = "trusted"\n')
    f(f'{custom_codex}/hooks.json', J({'hooks': {'Stop': hook(f'{home}/{custom_codex}/alt-codex-hook.sh --secret {c("codex hook")}')}}))
    f(f'{custom_codex}/AGENTS.md', f'# Custom Codex\ntoken {c("codex agents")}\n')
    f(f'{custom_pi}/settings.json', J({'defaultProvider': 'custom', 'defaultModel': 'custom-model', 'defaultThinkingLevel': 'high'}))
    f(f'{custom_pi}/mcp.json', J({'mcpServers': {'custom-pi-mcp': {'url': f'https://u:{c("pi mcp login")}@pi.example.com/mcp', 'env': {'PI_MCP_KEY': c('pi mcp env')}}}}))
    f(f'{custom_pi}/extensions/ext.ts', f'const apiKey: string = "{c("pi extension")}"\n')
    f('store.json', J({'defaultModel': 'hidden-model', 'apiKey': c('pi models store')}))
    os.symlink('../store.json', os.path.join(home, custom_pi, 'models.json'))
    os.symlink('models.json', os.path.join(home, custom_pi, 'AGENTS.md'))  # two hops through models.json to the credential store
    f('.claude/settings.json', J({'model': 'old-claude', 'hooks': {'Stop': hook('sh old-claude-hook.sh')}, 'mcpServers': {'old-claude-mcp': {'command': 'old'}}}))
    f('.claude/CLAUDE.md', '# Old Claude\n')
    f('.codex/config.toml', 'model = "old-codex"\n[mcp_servers.old-codex-mcp]\ncommand = "old"\n')
    f('.codex/hooks.json', J({'hooks': {'Stop': hook('sh old-codex-hook.sh')}}))
    f('.codex/AGENTS.md', '# Old Codex\n')
    f('.pi/agent/settings.json', J({'defaultProvider': 'old', 'defaultModel': 'old-model'}))
    f('.pi/agent/AGENTS.md', '# Old pi\n')
    f('.pi/agent/mcp.json', J({'mcpServers': {'old-pi-mcp': {'command': 'old'}}}))
    f('.pi/agent/extensions/old.ts', 'export default 1\n')
    env = {'CLAUDE_CONFIG_DIR': f'~/{custom_claude}', 'CODEX_HOME': f'~/{custom_codex}', 'PI_CODING_AGENT_DIR': f'~/{custom_pi}'}
    before = fingerprint(home)
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env=env) as a:
        a.ready()
        ok(f'first frame in {a.first_ms:.0f} ms (under 500)', a.first_ms < 500)
        ids = lambda c: ' '.join([*a.home().open('cat:' + c).all_rows()]); got = ids('files')
        ok('config files list custom roots only', all(x in got for x in (f'~/{custom_claude}/settings.json', f'~/{custom_claude}/CLAUDE.md', f'~/{custom_codex}/config.toml', f'~/{custom_codex}/AGENTS.md', f'~/{custom_pi}/AGENTS.md')) and not any(x in got for x in ('~/.claude/settings.json', '~/.codex/config.toml', '~/.pi/agent/AGENTS.md')), got)
        a.goto(f'file:~/{custom_claude}/settings.json').key(ENTER); ok('custom Claude settings open with secrets redacted', a.st['mode'] == 'reader' and a.says('private values hidden') and 'CUSTOM_API_KEY' in a.text(), a.text())
        a.key(LEFT).goto_first().goto(f'file:~/{custom_pi}/AGENTS.md').key(ENTER); ok('a link to custom PI models.json is never opened', 'never opened here' in a.text() and 'hidden-model' not in a.text(), a.text())
        a.home().open('cat:files').goto(f'file:~/{custom_codex}/config.toml'); ok('deleted folders are read from the custom CODEX_HOME', a.says('/no/such/custom-dead-folder'), a.pane())
        got = ids('hooks'); ok('hooks come from custom roots', 'alt-claude-hook.sh' in got and 'alt-codex-hook.sh' in got and 'old-c' not in got, got)
        got = ids('plugins'); ok('plugins and extensions come from custom roots', 'custom-on' in got and 'ext.ts' in got and 'old.ts' not in got, got)
        got = ids('mcp'); ok('MCP servers come from custom roots', all(x in got for x in ('custom-claude-mcp', 'custom-codex-mcp', 'custom-pi-mcp')) and '#old-' not in got, got)
        got = ids('skills'); ok('and so do skills', 'custom-skill' in got, got)
        a.home().tab('pi'); ok('pi key settings are read from PI_CODING_AGENT_DIR', all(a.says(x) for x in ('Provider custom', 'Model custom-model', f'Written in ~/{custom_pi}/settings.json')), a.pane())
        ok('q exits 0', a.finish() == 0); out.update(a.verdicts(tag))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, a.screens, a.summaries


# ───────────────────────── words ─────────────────────────
DUMP = '''
const T = await import(process.argv[1])
const strings = new Set(), titles = new Set()
const walk = v => {
  if (typeof v === 'string') strings.add(v)
  else if (typeof v === 'function') for (const a of [[3, 9, 2, 1], [1, 1, 1, 1], [0, 0], ['x', 'y'], [{ name: 'app', inRepo: true }], [{ name: 'app' }], [['x', 'y']], [[[2, 'skill']]]]) { try { walk(v(...a)) } catch {} }
  else if (v && typeof v === 'object') Object.values(v).forEach(walk)
}
const { FINDINGS, explain, ...rest } = T
walk({ ...rest })
const S = { key: 'KEY_NAME', keys: ['KEY_NAME'], file: 'settings.json', n: 1, app: 'app', name: 'name', plugins: 0, commits: 4 }
for (const f of Object.values(FINDINGS)) for (const d of [S, { ...S, keys: ['A_KEY', 'B_KEY'], n: 3, project: true, here: true, unused: true, noRemote: true }, { ...S, n: 3, plugins: 3, commits: 0 }, { ...S, n: 3, plugins: 1 }]) { titles.add(f.title(d)); for (const part of ['say', 'why', 'todo']) walk(f[part](d)) }
for (const cap of Object.keys(T.CAPABILITY)) if (T.CAPABILITY[cap].means) for (const d of [{ tool: 'Tool', at: '~/x/' }, { tool: 'Tool', at: '~/x/', folder: true, plugins: 'A plugin', inProject: true }]) walk(explain('cap:' + cap, d))
for (const t of titles) strings.add(t)
walk(T.hookMoment('script', true)); walk(T.hookMoment('script', false))
console.log(JSON.stringify({ strings: [...strings], short: [...titles, ...Object.values(T.CAPABILITY).map(c => c.name)], commands: [...strings].flatMap(s => s.match(/mamemop (?!crashed|needs|looks)[a-z]+/g) || []) }))
'''


def copy_checks(check):
    cat = json.loads(subprocess.run(['node', '--input-type=module', '-e', DUMP, os.path.join(REPO, 'src/tui-copy.mjs')], capture_output=True, text=True, check=True).stdout)
    strings, bad = cat['strings'], lambda rx: [s for s in cat['strings'] if rx.search(s)]
    check(f'copy: 0 Japanese in {len(strings)} strings', len(strings) > 200 and not bad(JP), bad(JP)[:3])
    ban = [s for s in strings if any(b.search(s) for b in BANNED)]
    check('copy: 0 banned words', not ban, ban[:3])
    jargon = bad(re.compile(r'\b(tokens?|context|redacted|jq|grep|git -C|upstream|remotes?|repo|unpushed)\b', re.I))
    check('copy: 0 technical terms or raw shell commands', not jargon, jargon[:3])
    fixed = re.compile(r'^Work in \d+ projects? exists only here$')  # 7 words, chosen by the owner
    check('copy: names and finding titles are 6 words or fewer', all(len(s.split()) <= 6 or fixed.match(s) for s in cat['short']), [s for s in cat['short'] if len(s.split()) > 6])
    real = {c: subprocess.run(['node', CLI, c.split()[1], '--help'], capture_output=True).returncode == 0 for c in set(cat['commands'])}
    check('copy: every command it names is a real one', real and all(real.values()), real)
    for fn in ('tui.mjs', 'tui-loader.mjs', 'tui-copy.mjs', 'redact.mjs', 'mcp.mjs', 'tui-input.mjs', 'tui-preview.mjs', 'tui-theme.mjs', 'tui-groups.mjs', 'skill-copies.mjs', 'capabilities.mjs', 'skill-usage.mjs', 'plugin-contents.mjs'):
        src = read(os.path.join(REPO, 'src', fn))
        code = src.replace(next((l for l in src.split('\n') if l.startswith('const NO_START')), '\0'), '').replace(r'[\s,、]', '')
        check(f'{fn}: 0 Japanese and 0 personal paths in the source', src and not JP.search(code) and not re.search(r'/Users/|/home/', src))
    personal = re.compile('|'.join(('~/' + 'Devs', 'Devs' + '/app', 'orca/' + 'workspaces', 'p' + 'stack', 'herdr-' + 'agent-state', 'deepseek-' + 'api-key')))  # split, so that this file does not match itself
    sources = [CLI, *sorted(glob.glob(os.path.join(REPO, 'src/*.mjs')))]
    traces = [(os.path.basename(p), m) for p in sources for m in personal.findall(read(p))]
    check(f'0 traces of one person\'s setup in {len(sources)} source files', len(sources) > 5 and not traces, traces[:5])


def screen_checks(check, screens, summaries, single_size=False):
    """Japanese on screen must come from the user's own files and folders, looked up on disk rather than asked of the app."""
    min_screens, min_ours = (120, 60) if single_size else (300, 200)
    corpus = '\n'.join(x for w in WORKTREES for x in w)
    for d in ('.agents/skills', '.claude/skills', '.codex/skills', '.gemini/config/skills'):
        root = os.path.join(HOME, d)
        corpus += ''.join(read(os.path.join(root, n, 'SKILL.md')) for n in (os.listdir(root) if os.path.isdir(root) else []))
    corpus += ''.join(read(os.path.join(HOME, p)) for p in ('.claude/CLAUDE.md', '.codex/AGENTS.md', '.gemini/GEMINI.md', '.codex/config.toml', '.claude/settings.json'))
    foreign = [(p, run) for t, (p, _) in screens.items() for run in JP_RUN.findall(t) if run not in corpus]
    check(f'screens: 0 Japanese outside the user\'s own data ({len(screens)} different screens)', len(screens) > min_screens and not foreign, foreign[:3])
    ours = {t: p for t, (p, s) in screens.items() if not re.match(r'file:|skill:|cat:skills|cat:memory|memory:|list:', p) and not s.startswith('skill:')}  # screens without other people's prose
    hits = [(p, b.pattern) for t, p in ours.items() for b in BANNED if b.search(t)]
    check(f'screens: 0 banned words ({len(ours)} screens without file or skill text)', len(ours) > min_ours and not hits, hits[:3])
    cuts = []
    for (full, w), lines in summaries.items():
        joined, whole = re.sub(r'\s', '', ''.join(lines)), re.sub(r'\s', '', full)
        if joined.endswith('…') and joined != whole:
            good = len(lines) == 4 and whole.startswith(joined[:-1])  # the first sentence alone is longer than the space
        else:
            good = joined == whole or whole.startswith(joined) and re.search(r'[.!?。！？]["\'」）)]*$', joined)
        if not good:
            cuts.append(''.join(lines)[-60:])
    texts = len({k[0] for k in summaries})
    check(f'descriptions: 0 cut mid-sentence ({texts} descriptions in {len(summaries)} layouts, {sum(l[-1].endswith("…") for l in summaries.values())} end in an ellipsis)', texts >= min(100, 0.9 * SKILLS) and not cuts, cuts[:3])


# ───────────────────────── run ─────────────────────────
def startup_latency(command, cols, rows, runs=5):
    ms = []
    for _ in range(runs):
        with App(cols, rows, command=command) as a:
            a.wait(); ms.append(a.first_ms); a.finish()
    name = f'{" ".join(("mamemop", *command))}: first frame {cols}x{rows}: median {statistics.median(ms):.0f} ms, range {min(ms):.0f}-{max(ms):.0f} ms (under 500)'
    return {name: statistics.median(ms) < 500}, {}, {}


def invariants_check():
    out = {}
    out[f'{len(REAL)} real credential values were loaded for comparison'] = len(REAL) > 0
    out['nothing ever searched files with grep'] = not read(GREP_LOG)
    calls = codex_calls()
    expected = EXPECTED_CODEX_CALLS
    out[f'codex never ran on its own folder by any launch or walk ({calls} calls' + (f', {expected} from the explicit r-refresh test' if expected else '') + ')'] = calls == expected
    lists = codex_lists()
    out[f'codex app-server only ever ran on a copy of the settings, a new one each time ({len(lists)} calls)'] = all(os.path.basename(p).startswith('mamemop-codex-') and p.startswith(TMP) for p in lists) and len(set(lists)) == len(lists)
    end = time.perf_counter() + 5
    while any(map(os.path.exists, lists)) and time.perf_counter() < end:
        time.sleep(0.05)
    out['and none of these copies is left'] = not any(map(os.path.exists, lists))
    if DARWIN:
        probe = subprocess.run(['sandbox-exec', '-p', SANDBOX, 'touch', os.path.join(HOME, '.mamemop-write-probe')], capture_output=True)
        out['the sandbox around every session on this Mac really denies writes to HOME'] = probe.returncode != 0 and not os.path.exists(os.path.join(HOME, '.mamemop-write-probe'))
    else:
        out['the real HOME is unchanged according to its fingerprint (sandbox-exec is bypassed off macOS)'] = REAL_HOME_BEFORE is not None and fingerprint(HOME) == REAL_HOME_BEFORE
    return out, {}, {}


def isolated(fn, *args):
    try:
        return fn(*args)
    except Exception as e:  # noqa: a session that dies is a failed check, not a crash of the suite
        return {f'{fn.__name__}{args} completed: {e!r}'[:400]: False}, {}, {}


def non_tty(check):
    env = dict(CLEAN_ENV, PATH=SHIM + ':' + os.environ['PATH'], TMPDIR=REAL_TMP)
    m, s = pty.openpty()
    for name, kw in (('nothing is a terminal', dict(stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)), ('only stdin is', dict(stdin=s, stdout=subprocess.PIPE)), ('only stdout is', dict(stdin=subprocess.DEVNULL, stdout=s))):
        r = subprocess.run(['node', CLI, 'tui'], stderr=subprocess.PIPE, env=env, timeout=10, **kw)
        check(f'no TTY, {name}: exit {r.returncode}, one clear line', r.returncode == 1 and r.stderr == b'mamemop: tui needs an interactive terminal (TTY)\n' and not r.stdout, r.stderr[:200])
    r = subprocess.run(['node', CLI, 'tui', '--help'], stdin=s, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env, timeout=10)
    check('tui --help prints help and exits 0', r.returncode == 0 and b'mamemop tui' in r.stdout and not re.search(rb'MAMEMOP_(?!THEME|ICONS|BACKGROUND)|--explain|--width|crash|\x1b', r.stdout))
    for f in ('--explain', '--codex-fixture-count', '--render', '--width', '--ambiguous', '--simulate-crash', '--state-fd'):
        r = subprocess.run(['node', CLI, 'tui', f], stdin=subprocess.DEVNULL, capture_output=True, env=env, timeout=10)
        r.returncode == 1 and b'unknown option' in r.stderr or check(f'{f} is not a flag', False)
    os.close(m); os.close(s)


def bare_status(check):
    """`mamemop` on its own with a terminal on at least one side, where it must print what `mamemop status` prints and leave the terminal alone."""
    home, tmp, secrets = build_mock(os.path.join(TMP, 'mock-bare'))
    secrets.pop('broken link target')  # `mamemop status` itself prints where a broken link points, unredacted
    def run(command, args, stdin):
        with App(*MIN_SIZE, command=command, args=args, stdin=stdin, home=home, tmpdir=tmp, secrets=secrets) as a:
            code = a.finish(k=None)
            same_tty = termios.tcgetattr(a.s) == a.base
            return code, bytes(a.raw), same_tty and not a.st and not re.search(rb'\x1b\[\?', a.raw) and not leaked(secrets, a.raw)
    run(('status',), [], None)  # the first run ever also says that it is counting transcripts
    for name, args, stdin in (('--json', ['--json'], None), ('--all', ['--all'], None), ('stdin is not a terminal', [], subprocess.DEVNULL)):
        code, raw, clean = run((), args, stdin)
        check(f'mamemop on its own, {name}: status, exit {code}, no terminal modes touched', code == 0 and raw and clean and raw == run(('status',), args, stdin)[1], raw[:300])
    m, s = pty.openpty()
    r = subprocess.run(['node', CLI], stdin=s, capture_output=True, env=dict(CLEAN_ENV, HOME=home, TMPDIR=tmp, PATH=SHIM + ':' + os.environ['PATH']), cwd=TMP, timeout=20)
    os.close(m); os.close(s)
    check(f'mamemop on its own, piped from a terminal: status, exit {r.returncode}, no escapes', r.returncode == 0 and r.stdout and b'\x1b' not in r.stdout + r.stderr, r.stderr[:300])


def codex_only_on_r(check):
    global EXPECTED_CODEX_CALLS
    home, tmp, secrets = build_mock(os.path.join(TMP, 'mock-codex'))
    cache, loaded = os.path.join(tmp, 'mamemop-cache/codex-native.json'), 'Codex loads it in every chat'
    session = lambda: App(*MIN_SIZE, home=home, tmpdir=tmp, secrets=secrets)
    n0, manual = codex_calls(), ['cat:skills', 'skill:~/.agents/skills/manual-0']
    lists = len(codex_lists())
    see = lambda a: a.home().open('cat:skills').goto('skill:~/.agents/skills/manual-0').pane()
    with session() as a:
        a.ready(); t = see(a); check('a cached Codex answer is shown without running codex on its own folder', loaded in t and codex_calls() == n0, t)
        check('codex app-server is asked once, on a copy', len(codex_lists()) == lists + 1, codex_lists()[lists:]); a.finish()
    old = time.time() - 25 * 3600
    os.utime(cache, (old, old))
    with session() as a:
        a.ready(); t = see(a); check('an answer older than 24 hours is not used, and codex still does not run on its own folder', loaded not in t and 'only when you ask' in t and codex_calls() == n0, t)
        a.key(b'r'); a.wait(lambda: a.st['ready'], what='refresh'); a.check_frame()
        check('r runs codex on its own folder exactly once, asks again which skills are on, keeps the page and the row, and its answer is there', codex_calls() == n0 + 1 and len(codex_lists()) == lists + 3 and a.st['page'] == 'all:skills' and a.st['sel'] == manual[1] and loaded in a.pane(), a.text())
        a.home().open('cat:memory', 'memory:codex'); check('Chat Memory counts the skills Codex named', 'skill:~/.agents/skills/manual-0' in a.all_rows(), a.text())
        a.home().open('cat:files', 'file:~/.codex/config.toml').key(b'r'); a.wait(lambda: a.st['ready'], what='refresh'); check('r inside a file reads it again, and it stays open', a.st['mode'] == 'reader' and codex_calls() == n0 + 2, a.st['page'])
        a.finish(); check('r with secrets around: 0 characters leaked, and the look holds', not leaked(secrets, a.raw) and not a.bad, a.bad)
    saved = json.loads(read(cache))
    check('r saves the parsed answer in TMPDIR', saved['skills'] == ['manual-0', 'manual-1'] and time.time() * 1000 - saved['checkedAt'] < 60000)
    fake_codex('exit 1', 'exit 1')
    with session() as a:
        a.ready().key(b'r').wait(lambda: a.st['ready'], what='refresh')
        check('a failing codex is reported and the last answer is kept', a.bean() == 'Almost fresh! Codex could not be checked.' and read(cache) == json.dumps(saved, separators=(',', ':')), a.text())
        a.home().tab('codex').open('cap:codex/skills').goto_first().goto('skill:~/.agents/skills/auto-one'); check('and what is on or off is not said to come from Codex', a.says('Read from the Codex settings, not confirmed by Codex: Codex stopped early.'), a.pane())
        a.finish()

    # a Codex that never answers: the first frame, the keys and q do not wait for it
    config, was = os.path.join(home, '.codex/config.toml'), read(os.path.join(home, '.codex/config.toml')); pid = os.path.join(TMP, 'hang.pid')
    fake_codex('exit 1', f'trap "" TERM INT HUP; echo $$ > "{pid}"; while :; do sleep 0.2; done')
    with session() as a:
        a.wait(); first = a.first_ms; a.wait(lambda: read(pid), what='codex to hang')
        f = None
        while f != a.st['f']:  # the frames of the other background work come first
            f, end = a.st['f'], time.perf_counter() + 0.4
            while time.perf_counter() < end:
                a.pump(0.02)
        a.home().open('cat:skills'); slow = max(a.lat[-2:])
        check(f'while Codex hangs, the first frame ({first:.0f} ms) and the keys ({slow:.0f} ms) do not wait', first < 500 and slow < 200 and not a.st['ready'], (first, slow))
        t = time.perf_counter(); code = a.finish(); took = time.perf_counter() - t
        end = time.perf_counter() + 3
        while time.perf_counter() < end and (os.path.exists(codex_lists()[-1]) or alive(int(read(pid)))):
            time.sleep(0.02)
        check(f'q still quits at once ({took * 1000:.0f} ms), and neither Codex nor the copy is left', code == 0 and took < 1 and not os.path.exists(codex_lists()[-1]) and not alive(int(read(pid))), (code, took))
    fake_codex(CODEX_LOADS)

    write(config, was + f'[[skills.config]]\npath = "{home}/.agents/skills/auto-one/SKILL.md"\nenabled = false\n')
    with session() as a:
        a.ready().tab('codex').open('cap:codex/skills'); check('a skill that Codex has off is off', a.all_rows(a.states_)['skill:~/.agents/skills/auto-one'] == 'off' and a.goto_first().goto('skill:~/.agents/skills/auto-one').says('Turned off for Codex by ~/.codex/config.toml.'), a.text())
        check('and the skills that come with Codex are said to be missing here', a.says('Built-in and plugin skills') and a.says('are not listed here'), a.text()); a.finish()
    n1 = len(codex_lists()); write(config, was + '[[skills.config]]\npath = "../.agents/skills/auto-one/SKILL.md"\nenabled = false\n')
    with session() as a:
        a.ready().tab('codex').open('cap:codex/skills').goto('skill:~/.agents/skills/auto-one'); check('with a relative rule nothing is called on or off, and Codex is not asked', a.says('Could not check in Codex') and a.says('has a relative path, so it is not known whether this is on.') and set(a.all_rows(a.states_).values()) == {None} and len(codex_lists()) == n1, a.text())
        a.finish(); check('the look holds', not a.bad and not banned(a), a.bad or banned(a))
    write(config, was)
    EXPECTED_CODEX_CALLS += codex_calls() - n0


OTHER_SIZES = [MIN_SIZE, (200, 60)]
SMALL_SIZES = [(109, 24), (110, 23), (109, 60), (200, 23), (80, 24), (60, 16), (40, 12), (20, 6)]
SIZE_OPTIONS = {f'{c}x{r}': (c, r) for c, r in SIZES}
SMOKE_KEYS = ('startup', 'real_scenario', 'codex_key', 'redaction_smoke', 'config_roots', 'restore', 'terminal_replies', 'color_guard', 'bean_images', 'skill_toggle', 'skill_delete', 'background_counts')
SCENARIO_DOCS = {
    'tool_overview_edges': '110x30 and 160x45 (--size picks one): settings files with keys and values nobody expects, and files that cannot be read',
    'tool_overview': '110x30 and 160x45 (--size picks one): key settings, Set up and Not set up yet of all 5 tools, with 0 leaks',
    'list_design': '110x30 and 160x45 (--size picks one): the first screen, its previews, and the marks in every list',
    'startup': '110x30 and 160x45 (--size picks one): first-frame latency for tui and bare mamemop, and at 80x24 for the notice',
    'real_scenario': '110x30 and 160x45 (--size picks one): tabs, lists, search, reader and 0 leaks on this Mac',
    'mock_walk': '110x30 and 160x45 (--size picks one): open every page and every file from every tab in mock HOME, in both scopes',
    'real_upgrades': '110x30 and 160x45 (--size picks one): scope, search and work only on this Mac',
    'mock_upgrades': '110x30 and 160x45 (--size picks one): worktrees, sources of skills, apps, and a search that never finds a hidden value',
    'linked_skills': '110x30 and 160x45 (--size picks one): skills of each tool: on, off and not there',
    'skill_groups': '110x30 and 160x45 (--size picks one): groups of skills and hooks fold and unfold, their summary, search, tabs and p, and copies of a skill compared, with 0 leaks',
    'shell': '110x30 and 160x45 (--size picks one): tabs, columns, footer and the bean, both widths, Nerd Font, light and ASCII',
    'scope_toggle': '110x30 and 160x45 (--size picks one): p keeps the page, the selected item and the search; empty pages say so',
    'search_elsewhere': '110x30 and 160x45 (--size picks one): a search without matches counts them in All and This Mac, and never finds a hidden value there',
    'chat_memory': '110x30 and 160x45 (--size picks one): chat memory per tool, against the disk and mamemop bloat',
    'mcp_servers': '110x30 and 160x45 (--size picks one): MCP servers of all 6 tools, grouped, opened and redacted',
    'mcp_differs': '110x30 and 160x45 (--size picks one): the same MCP server set up differently, compared and redacted',
    'mcp_toggle': '110x30 and 160x45 (--size picks one): o previews an MCP server on or off, only y applies it, one u gives every byte back, and shared files are refused',
    'same_names': '110x30 and 160x45 (--size picks one): MCP servers and files with the same name never read the same',
    'tool_files': '110x30 and 160x45 (--size picks one): add-ons, shared skills, instructions and what is off, per tool',
    'changes': '110x30 and 160x45 (--size picks one): fix preview, apply, undo and backup safety',
    'group_toggle': '110x30 and 160x45 (--size picks one): o previews all skills of a group on or off, only y applies it, one u gives every byte back, with early keys, refusals, 60 skills, a Codex that hangs and 110x24',
    'skill_toggle': '110x30 and 160x45 (--size picks one): o turns a skill on or off for all tools or one, only y applies it, u undoes it, refusals and a Codex that hangs (used by --smoke)',
    'skill_delete': '110x30 and 160x45 (--size picks one): d previews the delete of a skill, only y does it, u gives back the very same folder, and refusals (used by --smoke)',
    'tool_tabs': '110x30 and 160x45 (--size picks one): Tab and Shift+Tab keep the list that is open, marks only where something needs a look',
    'icons': '110x30 (--size picks one): --icons, MAMEMOP_ICONS and the terminal decide the icons, and the layout stays',
    'background_counts': '110x30 and 160x45 (--size picks one): skills used in the last 30 days and what plugins bring, counted after the first frame from chats full of made-up secrets (used by --smoke)',
    'inspector': '110x30 and 160x45 (--size picks one): what stands beside a list for every kind of item, and the reader, redacted',
    'key_help': '110x30 and 160x45 (--size picks one): ? opens every key, ? Esc and Left close it, and searching can type it',
    'themes': '110x30 and 160x45 (--size picks one): t, --theme and MAMEMOP_THEME, one layout for both themes, every older name, and nothing saved but on t',
    'finding_titles': '110x30 and 160x45 (--size picks one): plaintext keys and broken shortcuts are told apart by name',
    'codex_key': '110x30 and 160x45 (--size picks one): a plaintext key that only Codex has is never "All tidy!" (used by --smoke)',
    'real_sizes': '110x24 and 200x60 (--size runs only that size): layout checks',
    'real_resize': 'fixed 160x45 -> 80x24 -> 160x45 (ignores --size): live resize shows the notice, and keeps the item',
    'too_small': 'fixed 8 sizes below 110x24 (ignores --size): only the notice, no key but q and Ctrl+C, ASCII, themes and 0 leaks',
    'too_small_live': 'fixed 160x45 and smaller (ignores --size): page, selection, search and open dialogs come back, and nothing unseen is confirmed',
    'restore': '--size (default 110x24): terminal restored after q, Ctrl+C, crash, SIGTERM, SIGHUP and bare q',
    'terminal_replies': '110x30 (--size picks one): dark, light, cut, late and missing answers about the background and images, with 0 of them taken for a key (used by --smoke)',
    'lone_esc': '110x30 (--size picks one): Esc on its own right after startup and right after r is answered in under 200 ms (used by --smoke)',
    'background_again': '110x30 (--size picks one): r asks for the background again (used by --smoke)',
    'surfaces': '110x30 and 160x45 (--size picks one): the background of every cell and the contrast of every word, both themes, dark and light, every tab',
    'color_guard': '110x30 (--size picks one): 256 and 16 colours, NO_COLOR and --no-color get two lines and exit 1 (used by --smoke)',
    'bean_images': '110x30 (--size picks one): the kitty image: when it is sent, replaced and deleted, and terminals without it (used by --smoke)',
    'bean_stages': '110x24, 110x30 and 160x45 (--size picks one): the bean below the kinds of every tab in both scopes, with and without room for its picture (used by --smoke)',
    'footer_keys': '110x30 (--size picks one): every key the footer names does something, on every kind of screen',
    'nothing_lost': 'fixed 110x24 (ignores --size): warnings, facts and what you can do are whole for every item',
    'redaction_smoke': '110x30 and 160x45 (--size picks one): fast mock-HOME redaction and navigation (used by --smoke)',
    'config_roots': '110x30 and 160x45 (--size picks one): custom CLAUDE_CONFIG_DIR, CODEX_HOME and PI_CODING_AGENT_DIR paths, credential exclusion and navigation (used by --smoke)',
    'invariants': 'no PTY: credentials loaded, no grep, Codex only on a copy of its settings, sandbox denies HOME writes',
    'copy_checks': 'no PTY: copy, source and personal-path hygiene checks',
    'non_tty': 'no PTY: non-TTY guard and tui --help checks',
    'bare_status': 'size-independent 110x24 PTY: bare mamemop prints status without terminal modes',
    'codex_only_on_r': 'size-independent 110x24 PTY: Codex refresh via r, cache handling, and which skills are on in Codex',
    'repo_unchanged': 'no PTY: no new files created in the repository',
}


def parse_args(argv=None):
    parser = argparse.ArgumentParser(
        description='Drive mamemop CLI and TUI in real pseudo-terminals.',
        epilog='With no flags, runs the full PTY suite. Use --list to see scenario names and size notes. The aggregate screen_checks step runs with the full suite (or --size) and is not individually selectable.',
    )
    parser.add_argument('--smoke', action='store_true', help='run the fast smoke subset (startup, navigation and redaction, terminal restore)')
    parser.add_argument('--only', action='append', metavar='NAME[,NAME...]', help='run only matching scenario group or scenario key (case-insensitive substring; comma-separated or repeatable)')
    parser.add_argument('--size', metavar='COLSxROWS', help='restrict scenarios to one terminal size (110x30 or 160x45)')
    parser.add_argument('--shard', metavar='K/N', help='run only shard K of N (1 <= K <= N), balanced by runtime weight')
    parser.add_argument('--list', action='store_true', help='print available scenario names and exit')
    args = parser.parse_args(argv)
    raw_shard = args.shard
    args.shard = None
    if raw_shard is not None:
        match = re.fullmatch(r'([1-9][0-9]*)/([1-9][0-9]*)', raw_shard)
        if not match:
            parser.error(f'--shard must be K/N with positive integers, got {raw_shard!r}')
        k, n = int(match.group(1)), int(match.group(2))
        if k > n:
            parser.error(f'--shard must have 1 <= K <= N, got {raw_shard!r}')
        args.shard = (k, n)
    if args.size is not None:
        key = args.size.strip().lower()
        if key not in SIZE_OPTIONS:
            parser.error(f'--size must be one of {", ".join(SIZE_OPTIONS)}, got {args.size!r}')
        args.size = SIZE_OPTIONS[key]
    filters = []
    for chunk in args.only or []:
        filters.extend(q.strip() for q in chunk.split(',') if q.strip())
    if args.only is not None and not filters:
        parser.error('--only requires at least one non-empty scenario name')
    args.only = filters
    return args


def normalize(text):
    return re.sub(r'[\s_-]+', ' ', text.lower()).strip()


def matches(query, *names):
    q = normalize(query)
    return bool(q) and any(q in normalize(name) for name in names if name)


def build_catalog(sizes=SIZES, other_sizes=OTHER_SIZES, single_size=None):
    """Every scenario group and task, in the order the suite runs them."""
    sizes, other_sizes = tuple(sizes), tuple(other_sizes)
    restore_size = single_size or MIN_SIZE

    def task(key, fn, *args, size=None, baseline=True, selectable=True):
        return {'key': key, 'fn': fn, 'args': args, 'size': size, 'baseline': baseline, 'selectable': selectable}

    def group(key, title, tasks, baseline=True, header=True):
        return {'key': key, 'title': title, 'tasks': tasks, 'baseline': baseline, 'header': header}

    return [
        group('startup', 'startup on this Mac, 5 runs per size', [
            task('startup', startup_latency, command, c, r, size=(c, r))
            for command in (('tui',), ()) for c, r in sizes
        ] + ([] if single_size else [task('startup', startup_latency, ('tui',), 80, 24, size=(80, 24))])),
        group('real_scenario', 'this Mac, every category', [
            task('real_scenario', real_scenario, c, r, size=(c, r)) for c, r in reversed(sizes)
        ]),
        group('mock_walk', 'mock HOME, every screen', [
            task('mock_walk', mock_walk, c, r, size=(c, r)) for c, r in reversed(sizes)
        ]),
        group('scope_search', 'scope, search, work only on this Mac, skills per tool', [
            task(fn.__name__, fn, c, r, size=(c, r))
            for fn in (real_upgrades, mock_upgrades, linked_skills) for c, r in sizes
        ]),
        group('skill_groups', 'skills and hooks that belong together, and copies', [
            task('skill_groups', skill_groups, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('shell', 'tabs, columns, footer and the bean', [
            task('shell', shell, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('list_design', 'the first screen and the rows of every list', [
            task('list_design', list_design, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('scope_toggle', 'p keeps the page', [
            task('scope_toggle', scope_toggle, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('search_elsewhere', 'a search without matches', [
            task('search_elsewhere', search_elsewhere, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('chat_memory', 'chat memory', [
            task('chat_memory', chat_memory, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('mcp_servers', 'MCP servers of every tool', [
            task('mcp_servers', mcp_servers, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('mcp_differs', 'the same MCP server in several places', [
            task('mcp_differs', mcp_differs, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('mcp_toggle', 'o: an MCP server on or off', [
            task('mcp_toggle', mcp_toggle, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('same_names', 'servers and files with the same name', [
            task('same_names', same_names, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('tool_files', 'what the files of each tool say', [
            task('tool_files', tool_files, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('changes', 'fix, preview and undo', [
            task('changes', changes, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('group_toggle', 'o: a group of skills on or off', [
            task('group_toggle', group_toggle, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('skill_toggle', 'o: a skill on or off', [
            task('skill_toggle', skill_toggle, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('skill_delete', 'd: a skill is deleted', [
            task('skill_delete', skill_delete, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('tool_tabs', 'Tab: the same list of the next tool', [
            task('tool_tabs', tool_tabs, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('icons', 'the three sets of icons', [
            task('icons', icons, c, r, size=(c, r)) for c, r in sizes[:1]
        ]),
        group('inspector', 'what stands beside a list, for every kind of item', [
            task('inspector', inspector, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('background_counts', 'what is counted after the first frame', [
            task('background_counts', background_counts, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('key_help', '?: every key', [
            task('key_help', key_help, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('themes', 't: the two themes', [
            task('themes', themes, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('tool_overview', 'the page of each tool', [
            task(key, fn, c, r, size=(c, r)) for key, fn in (('tool_overview', tool_overview), ('tool_overview_edges', tool_overview_edges)) for c, r in sizes
        ]),
        group('finding_titles', 'repeated findings name their key or skill', [
            task('finding_titles', finding_titles, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('codex_key', 'a plaintext key that only Codex has', [
            task('codex_key', codex_key, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('other_sizes', 'other sizes and live resize', [
            task('real_sizes', real_sizes, c, r, size=(c, r)) for c, r in other_sizes
        ] + [task('real_resize', real_resize)]),
        group('too_small', 'a window that is too small', [
            task('too_small', too_small, c, r, size=(c, r)) for c, r in SMALL_SIZES
        ] + [task('too_small_live', too_small_live)]),
        group('restore', 'terminal restoration', [
            task('restore', restore, how, want, ('tui',), *restore_size, size=restore_size)
            for how, want in (('q', 0), ('Ctrl+C', 130), ('crash', 1), ('SIGTERM', 143), ('SIGHUP', 129))
        ] + [task('restore', restore, 'q', 0, (), *restore_size, size=restore_size)]),
        group('terminal_replies', 'what the terminal answers is never a key', [
            task(fn.__name__, fn, c, r, size=(c, r)) for fn in (terminal_replies, lone_esc, background_again) for c, r in sizes[:1]
        ]),
        group('colour', 'colour: every cell, and terminals without 24 bits of it', [
            task(fn.__name__, fn, c, r, size=(c, r)) for fn in (surfaces, color_guard) for c, r in (sizes if fn is surfaces else sizes[:1])
        ]),
        group('bean_images', 'the picture of the bean', [
            task('bean_images', bean_images, c, r, size=(c, r)) for c, r in sizes[:1]
        ] + [
            task('bean_stages', bean_stages, c, r, size=(c, r)) for c, r in (sizes if single_size else (MIN_SIZE, *sizes))
        ]),
        group('footer_keys', 'no key of the footer is dead', [
            task('footer_keys', footer_keys, c, r, size=(c, r)) for c, r in sizes[:1]
        ]),
        group('nothing_lost', 'the smallest window leaves out nothing that matters', [
            task('nothing_lost', nothing_lost, *MIN_SIZE)
        ]),
        group('redaction_smoke', 'redaction smoke', [
            task('redaction_smoke', redaction_smoke, c, r, size=(c, r)) for c, r in sizes
        ], baseline=False),
        group('config_roots', 'config root overrides', [
            task('config_roots', config_roots, c, r, size=(c, r)) for c, r in sizes
        ], baseline=False),
        group('invariants', 'invariants', [
            task('invariants', invariants_check)
        ], header=False),
        group('words', 'words', [
            task('copy_checks', None), task('screen_checks', None, selectable=False)
        ]),
        group('cli', 'no terminal, Codex, repository', [
            task('non_tty', None), task('bare_status', None), task('codex_only_on_r', None), task('repo_unchanged', None)
        ]),
    ]


def scenario_entries():
    """(key, description) for every selectable scenario, in catalog order."""
    entries, seen = [], set()
    for group in build_catalog():
        for task in group['tasks']:
            if not task.get('selectable', True) or task['key'] in seen:
                continue
            seen.add(task['key'])
            entries.append((task['key'], SCENARIO_DOCS.get(task['key'], group['title'])))
    return entries


def listing_lines():
    entries = scenario_entries()
    width = max(len(key) for key, _ in entries)
    return [f'{key:<{width}}  {doc}' for key, doc in entries]


def selected(task, group, args):
    if args.only and not task.get('selectable', True):
        return False
    names = (group['key'], group['title'], task['key'])
    matched = any(matches(q, *names) for q in args.only) if args.only else True
    if args.smoke:
        matched = matched and (task['key'] in SMOKE_KEYS or group['key'] in SMOKE_KEYS)
    if not args.only and not args.smoke:
        matched = matched and task.get('baseline', True) and group.get('baseline', True)
    return matched


def unknown_only(args, groups):
    names, hidden = [], set()
    for g in groups:
        names.extend((g['key'], g['title']))
        for t in g['tasks']:
            if t.get('selectable', True):
                names.append(t['key'])
            else:
                hidden.add(t['key'])
    out = []
    for q in args.only:
        if any(matches(q, name) for name in names):
            continue
        out.append((q, any(matches(q, key) for key in hidden)))
    return out


SCREEN_KEYS = {'real_scenario', 'real_upgrades', 'real_sizes', 'real_resize', 'redaction_smoke'}
PER_SHARD_KEYS = {'invariants', 'repo_unchanged'}
# Relative runtime weights (measured seconds; size-specific where it matters) used to balance --shard runs.
TASK_WEIGHTS = {
    'startup': 1.4,
    'real_scenario': {(110, 30): 3.0, (160, 45): 4.0},
    'mock_walk': {(110, 30): 20.0, (160, 45): 28.0},
    'real_upgrades': {(110, 30): 2.1, (160, 45): 2.6},
    'mock_upgrades': {(110, 30): 12.0, (160, 45): 20.0},
    'linked_skills': {(110, 30): 4.0, (160, 45): 5.0},
    'shell': {(110, 30): 6.0, (160, 45): 6.0},
    'list_design': {(110, 30): 3.0, (160, 45): 3.0},
    'scope_toggle': {(110, 30): 4.0, (160, 45): 5.0},
    'search_elsewhere': {(110, 30): 12.0, (160, 45): 15.0},
    'chat_memory': {(110, 30): 7.0, (160, 45): 9.0},
    'mcp_servers': {(110, 30): 3.0, (160, 45): 4.0},
    'mcp_differs': {(110, 30): 3.0, (160, 45): 4.0},
    'mcp_toggle': {(110, 30): 6.0, (160, 45): 7.0},
    'same_names': {(110, 30): 3.0, (160, 45): 5.0},
    'tool_files': {(110, 30): 3.0, (160, 45): 4.0},
    'changes': {(110, 30): 41.0, (160, 45): 43.0},
    'group_toggle': {(110, 30): 26.0, (160, 45): 28.0},
    'skill_toggle': {(110, 30): 22.0, (160, 45): 23.0},
    'skill_delete': {(110, 30): 20.0, (160, 45): 20.0},
    'tool_tabs': {(110, 30): 3.0, (160, 45): 3.0},
    'icons': 10.0,
    'skill_groups': {(110, 30): 12.0, (160, 45): 14.0},
    'inspector': {(110, 30): 7.0, (160, 45): 9.0},
    'background_counts': {(110, 30): 10.0, (160, 45): 11.0},
    'key_help': {(110, 30): 9.0, (160, 45): 12.0},
    'themes': {(110, 30): 28.0, (160, 45): 30.0},
    'tool_overview': {(110, 30): 22.0, (160, 45): 28.0},
    'tool_overview_edges': {(110, 30): 26.0, (160, 45): 38.0},
    'finding_titles': {(110, 30): 1.5, (160, 45): 1.5},
    'codex_key': {(110, 30): 2.0, (160, 45): 2.0},
    'real_sizes': {(110, 24): 1.0, (200, 60): 1.2},
    'real_resize': 1.2,
    'too_small': 5.0,
    'too_small_live': 12.0,
    'restore': 0.45,
    'terminal_replies': 14.0,
    'lone_esc': 8.0,
    'background_again': 1.5,
    'surfaces': {(110, 30): 10.0, (160, 45): 12.0},
    'color_guard': 3.0,
    'bean_images': 8.0,
    'bean_stages': {(110, 24): 25.0, (110, 30): 20.0, (160, 45): 20.0},
    'footer_keys': 15.0,
    'nothing_lost': 6.0,
    'redaction_smoke': 1.5,
    'config_roots': 1.5,
    'invariants': 0.05,
    'copy_checks': 0.7,
    'screen_checks': 0.6,
    'non_tty': 0.6,
    'bare_status': 7.6,
    'codex_only_on_r': 5.2,
    'repo_unchanged': 0.05,
}


def task_weight(task):
    weight = TASK_WEIGHTS.get(task['key'], 1.0)
    return weight.get(task.get('size'), 1.0) if isinstance(weight, dict) else weight


def assign_shards(tasks, n):
    """Partition selected scenario tasks across shards; per-shard checks run on every shard at the end."""
    tasks = [t for t in tasks if t['key'] not in PER_SHARD_KEYS]
    if any(t['key'] == 'screen_checks' for t in tasks):
        bundle = [t for t in tasks if t['key'] in SCREEN_KEYS or t['key'] == 'screen_checks']
        bundled = {id(t) for t in bundle}
        rest = [t for t in tasks if id(t) not in bundled]
    else:
        bundle, rest = [], list(tasks)
    items = ([(sum(task_weight(t) for t in bundle), bundle)] if bundle else []) + [(task_weight(t), [t]) for t in rest]
    order = sorted(enumerate(items), key=lambda pair: (-pair[1][0], pair[0]))
    loads = [0.0] * n
    for _, (weight, group) in order:
        shard = min(range(n), key=lambda i: (loads[i], i))
        loads[shard] += weight
        for t in group:
            t['_shard'] = shard + 1


def main(args, groups):
    global REAL_HOME_BEFORE
    fails, n = [], 0

    if not DARWIN and REAL_HOME_BEFORE is None:
        REAL_HOME_BEFORE = fingerprint(HOME)
    if args.shard:
        active = [t for g in groups for t in g['tasks'] if selected(t, g, args)]
        assign_shards(active, args.shard[1])

    def check(name, ok, detail=''):
        nonlocal n
        if ok is None:
            print(name, flush=True)
            return
        n += 1
        print(f'{"PASS" if ok else "FAIL"} {name}{"  " + str(detail) if detail and not ok else ""}', flush=True)
        if not ok:
            fails.append(name)

    files0 = sorted(os.path.join(d, x) for d, _, fs in os.walk(REPO) if '/.git' not in d for x in fs)

    def check_repo_unchanged():
        check('the repository has no new files', files0 == sorted(os.path.join(d, x) for d, _, fs in os.walk(REPO) if '/.git' not in d for x in fs))

    screens, summaries, mocks = {}, {}, []
    for group in groups:
        tasks = [t for t in group['tasks'] if selected(t, group, args) and (args.shard is None or t.get('_shard') == args.shard[0])]
        if not tasks:
            continue
        if group['header']:
            print(f'== {group["title"]} ==', flush=True)
        if group['key'] == 'words':
            for t in tasks:
                if t['key'] == 'copy_checks':
                    copy_checks(check)
                elif t['key'] == 'screen_checks':
                    screen_checks(check, screens, summaries, single_size=bool(args.size))
            continue
        if group['key'] == 'cli':
            for t in tasks:
                if t['key'] == 'non_tty':
                    non_tty(check)
                elif t['key'] == 'bare_status':
                    bare_status(check)
                elif t['key'] == 'codex_only_on_r':
                    codex_only_on_r(check)
                elif t['key'] == 'repo_unchanged':
                    check_repo_unchanged()
            continue
        for t in tasks:
            res = isolated(t['fn'], *t['args'])
            if t['key'] == 'mock_walk':
                mocks.append(res)
            results, scr, sums, *_ = res
            for k, ok in results.items():
                check(k, ok)
            screens.update(scr); summaries.update(sums)

    if args.shard:
        results, *_ = isolated(invariants_check)
        for k, ok in results.items():
            check(k, ok)
        check_repo_unchanged()

    totals = [r[3] for r in mocks if len(r) > 3]
    if totals:
        print(f'\nmock HOME: {totals[0]["secrets"]} secrets, {sum(t["grams"] for t in totals)} six-character fragments searched for in {sum(t["bytes"] for t in totals):,} bytes over {sum(t["frames"] for t in totals)} frames')
    print(f'{n - len(fails)} of {n} checks passed' + ''.join('\n  FAILED ' + x for x in fails), flush=True)
    return 1 if fails else 0


if __name__ == '__main__':
    ARGS = parse_args()
    if ARGS.list:
        print('\n'.join(listing_lines()))
        sys.exit(0)
    GROUPS = build_catalog(sizes=[ARGS.size] if ARGS.size else SIZES, other_sizes=[ARGS.size] if ARGS.size else OTHER_SIZES, single_size=ARGS.size)
    UNKNOWN = unknown_only(ARGS, GROUPS)
    if UNKNOWN:
        for query, aggregate in UNKNOWN:
            extra = ' (aggregate check; runs with the full suite)' if aggregate else ''
            print(f'error: --only matched no scenarios: {query}{extra}', file=sys.stderr)
        print('Run with --list to see available scenario names.', file=sys.stderr)
        sys.exit(2)
    if not any(selected(t, g, ARGS) for g in GROUPS for t in g['tasks']):
        print('error: no scenarios selected by the given filters', file=sys.stderr)
        sys.exit(2)
    fake_codex(CODEX_LOADS)
    write(os.path.join(SHIM, 'grep'), f'#!/bin/sh\necho "$@" >> "{GREP_LOG}"\nexec /usr/bin/grep "$@"\n', 0o755)
    REAL = real_secrets()
    REAL_TMP = os.path.join(TMP, 'real')
    auto, manual = skill_modes()
    MANUAL, SKILLS = len(manual), len(auto | manual)
    SNAPSHOTS = os.environ.get('MAMEMOP_TEST_SNAPSHOTS')  # a folder outside the repository, for people to look at
    write(os.path.join(REAL_TMP, 'mamemop-cache/codex-native.json'), json.dumps({'checkedAt': int(time.time() * 1000), 'skills': sorted(auto | manual)}))
    WORKTREES = real_worktrees()
    WORKTREE_JP = next(((p.replace(HOME, '~', 1), os.path.basename(p)) for p, _ in WORKTREES if JP.search(os.path.basename(p)) and os.path.isdir(p)), None)
    sys.exit(main(ARGS, GROUPS))
