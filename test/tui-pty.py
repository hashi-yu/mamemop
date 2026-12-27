#!/usr/bin/env python3
"""Drives `node mamemop.mjs tui`, and `node mamemop.mjs` on its own, in real pseudo-terminals. Run: python3 -B test/tui-pty.py   (exit 0 = all passed, macOS)

Two kinds of session, never mixed:
- this Mac's own HOME, read under sandbox-exec with every write to HOME denied to the app and its children
- a throwaway HOME full of made-up secrets, where every reachable screen is opened and no 6 characters of any
  secret may appear anywhere in the terminal's byte stream
A fake `codex` that only logs its calls is first on PATH in every session, and every session has a private TMPDIR,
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
JP = re.compile(r'[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]')
JP_RUN = re.compile(JP.pattern + '+')
BANNED = [re.compile(p, re.I) for p in [r'\bleak', r'orphan', r'prunable', r'\bdirty\b', r'user-only', r'visibility source', r'mode: user', r'mode: auto', r'\bd[0-9]\b',
          r'adaptive:', r'j/k', r'Enter/l', r'Esc/h', r'1/2/3', r'items:', r'links \(', r'-> ', r'\[(bad|warn|info)\]', r'PgUp|PgDn', r'drawer|inline', r'symlink', r'\boverrides?\b', r'no backup']]
COLOR_SGR = re.compile(rb'\x1b\[(?:[0-9;]*;)?(?:[34][0-9]|9[0-7]|10[0-7])(?:;[0-9;]*)?m')

TMP = os.path.realpath(tempfile.mkdtemp(prefix='mamemop-pty-'))
OWNER = os.getpid()
atexit.register(lambda: os.getpid() == OWNER and shutil.rmtree(TMP, ignore_errors=True))
SHIM, CODEX_LOG, GREP_LOG = os.path.join(TMP, 'bin'), os.path.join(TMP, 'codex-calls.log'), os.path.join(TMP, 'grep-calls.log')
# CI, TF_BUILD and TEAMCITY_VERSION: with these Node takes every terminal for one with many colours, also TERM=xterm
CLEAN_ENV = {k: v for k, v in os.environ.items() if k not in ('NO_COLOR', 'FORCE_COLOR', 'COLORTERM', 'CI', 'TF_BUILD', 'TEAMCITY_VERSION', 'TERM_PROGRAM', 'TMUX', 'STY', 'ZELLIJ', 'XDG_CONFIG_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR') and not k.startswith(('MAMEMOP_', 'GIT_'))}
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
    return len(read(CODEX_LOG).splitlines())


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


class Screen:
    """Cell-accurate VT100 subset: CUP, EL, ED, SGR, DEC private modes. A cell is [text, width 2|1|0, frame, background, foreground, bold, dim, reversed]. Of the 16 colours the background is 40 to 107 and the foreground -30 to -97."""

    def __init__(self, rows, cols, amb, modern):
        self.amb, self.modern = amb, modern
        self.overflow = self.split = self.frames = self.fid = self.st = 0
        self.par, self.zwj, self.pen = '', False, [None, None, False, False, False]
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
                    n = ps[:5 if ps[:1] == [2] else 2][1:]; del ps[:len(n) + 1]
                    self.pen[p == 38] = n[-1]
                elif 40 <= p <= 47 or 100 <= p <= 107:
                    self.pen[0] = p
                elif 30 <= p <= 37 or 90 <= p <= 97:
                    self.pen[1] = -p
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
                self.st, self.par = {'[': 2, ']': 3, '_': 3}.get(ch, 0), ''
            elif self.st == 3:  # a question to the terminal: nothing of it is drawn, up to BEL or ESC and a backslash
                self.st = 0 if ch == '\x07' else 1 if ch == '\x1b' else 3
            elif '@' <= ch <= '~':
                self.st = 0
                self.csi(self.par, ch)
            else:
                self.par += ch

    def row_text(self, r):
        return ''.join(' ' if c is None else c[0] for c in self.g[r]).rstrip()

    def text(self):
        return '\n'.join(self.row_text(r) for r in range(self.rows))


# ───────────────────────── how every screen looks: one design in ten themes ─────────────────────────
TOOL_FILLS = {166, 26, 97, 30, 62, 240}                                    # Claude Code, Codex, pi, opencode, Antigravity, Cursor
ROLES = 'here line brand app cursor mark head bubble keys good secret attention'.split()
PALETTES = {n: ([int(c) for c in pill.split()], dict(zip(ROLES, map(int, many.split()))), dict(zip(ROLES, map(int, few.split())))) for n, pill, many, few in [
    # typed in from the design, not read from the app. pill: fill, name, facts     then the 12 roles with 256 colours, and with 16. 0: the text colour of the terminal
    ('bean', '113 16 22', '70 137 137 70 178 137 137 137 137 64 197 136', '32 0 32 32 32 0 0 0 32 32 31 33'),
    ('berry', '113 16 22', '70 244 70 70 205 205 0 205 199 64 197 136', '32 0 32 32 35 35 0 35 35 32 31 33'),
    ('citrus', '113 16 22', '106 101 142 70 142 106 0 142 64 64 197 136', '32 0 32 32 32 32 0 32 32 32 31 33'),
    ('peach', '113 16 22', '107 138 210 70 210 210 0 180 138 65 197 136', '32 0 35 32 35 35 0 0 0 32 31 33'),
    ('matcha', '114 16 22', '108 101 108 71 137 108 137 108 137 65 197 136', '32 0 32 32 32 0 0 0 32 32 31 33'),
    ('playdate', '113 16 22', '0 244 70 70 70 244 0 244 0 64 197 136', '0 0 32 32 32 0 0 0 0 32 31 33'),
    ('honey', '113 16 22', '178 136 178 70 178 178 136 178 64 64 196 169', '33 0 33 32 33 33 33 33 32 32 31 35'),
    ('strawberry', '218 16 89', '211 139 211 71 71 71 169 71 169 65 197 136', '35 0 35 32 32 32 35 32 35 32 31 33'),
    ('arcade', '119 16 22', '34 244 200 34 200 34 0 34 200 64 197 136', '32 0 35 32 35 32 0 32 35 32 31 33'),
    ('sand', '113 16 22', '144 101 70 70 70 144 101 144 101 64 197 136', '32 0 32 32 32 0 0 0 0 32 31 33')]}
QUIET = 244                                                                # words of second rank, in every theme
ICON_INK = {'brand': 'brand', 'cursor': 'cursor', 'settings': 'mark', 'projects': 'mark', 'look': 'mark', 'on': 'good', 'tidy': 'good', 'secret': 'secret', 'attention': 'attention'}
SPRITE = {113, 193, 22, 217, 173, 215, 254, 251, 87}                       # the bean, its mop and its spark: the colours of PIXELS in src/tui-theme.mjs
ICONS = {                                                                  # [Nerd Font v3, any other font, ASCII], typed in from the design, not read from the app
    'brand': ('\U000f00e2', '', ''), 'cursor': ('\U000f0e62', '▸', '>'), 'settings': ('\U000f062e', '', ''), 'projects': ('\U000f062c', '', ''), 'look': ('\U000f06d0', '', ''),
    'on': ('\uf111', '●', '*'), 'off': ('\uf10c', '○', 'o'), 'secret': ('\uf084', '!', '!'), 'attention': ('\uf421', '▲', '^'), 'tidy': ('\U000f0674', '✦', '*')}
GONE = set('♥✿♪') | {chr(c) for c in range(0xe0a0, 0xe0d8)}                # never drawn: hearts, flowers, notes and every Powerline shape
SIGNS = {'›', '·', '◂', '●', '○'}                                          # each has a box of 2 cells to itself. "●" and "○" are also the beans of the bar in Chat Memory
private = lambda t: any(0xe000 <= ord(c) <= 0xf8ff or ord(c) >= 0xf0000 for c in t)
FRAMES = {'two': 2, 'reader': 1, 'dialog': 1, 'notice': 0}


def check_candy_bean(st, sc, flag, colors=256):
    """The look, on one screen: flag(rule, detail) for everything that is wrong. st: what the app says about the frame. sc: the terminal that drew it. colors: 256, 16 or 0 (NO_COLOR)."""
    at = lambda r, c: sc.g[r][c]
    ch = lambda r, c: ' ' if sc.g[r][c] is None else sc.g[r][c][0]
    blank = lambda r, c: not (0 <= c < st['cols']) or not ch(r, c).strip()
    (fill, front, second), many, few = PALETTES[st['theme']]
    inks = {**{k: v or None for k, v in many.items()}, 'quiet': QUIET} if colors == 256 else {**{k: -v or None for k, v in few.items()}, 'quiet': None}  # the simulator keeps the 16 colours as -30 to -37
    corners, wall, lines = ('++++', '|', '-') if st['ascii'] else ('╭╮╰╯', '│', '─╌')
    if sc.overflow or sc.split:
        flag('every row fits', f'{sc.overflow} past the edge, {sc.split} cut in half')

    # 1. Frames: how many, unbroken, and nothing sticks out of them
    if len(st['frames']) != FRAMES[st['mode']]:
        flag('number of frames', st['frames'])
    wide = 1 if st['ascii'] else st['ambiguous']                           # cells the app keeps for a corner or a wall
    for box in [*st['frames'], *([st['bubble']] if st['bubble'] else [])]:
        a, b, top, low = box['x'], box['x'] + box['w'] - wide, box['y'], box['y'] + box['h'] - 1
        if (ch(top, a), ch(top, b), ch(low, a), ch(low, b)) != tuple(corners):
            flag('frames are whole', ('corners', box))
        for r in range(top + 1, low):
            want = ('◂', '<')[st['ascii']] if r == box.get('tail') else wall
            if ch(r, a) != want or ch(r, b) != wall:
                flag('frames are whole', ('wall', r, sc.row_text(r)))
            if not blank(r, b - 1):                                        # also where a wall is 2 cells wide
                flag('frames are whole', ('touches the wall', r, sc.row_text(r)))
        for r in (top, low):
            words = [c for c in range(a + wide, b) if ch(r, c).strip() and ch(r, c) not in lines]
            gaps = [c for c in range(a + wide, b) if not ch(r, c).strip() and not (at(r, c) and at(r, c)[1] == 0) and not (words and words[0] - 1 <= c <= words[-1] + 2)]
            if gaps:
                flag('frames are whole', ('gap', r, gaps[:4], sc.row_text(r)))
        for r in range(top, low + 1):                                      # between two frames there is always an empty cell
            if any(not blank(r, c) for c in range(b + sc.amb, min(st['cols'], box['x'] + box['w'] + (box in st['frames'])))):
                flag('frames are whole', ('right of the frame', r, sc.row_text(r)))

    # 2. The left title is where you are (or the search), the right one is the selected row
    title = lambda f: ''.join(ch(f['y'], c) for c in range(f['tx'], f['x'] + f['w'] - 3)).split(' ' + lines[0])[0].split(' ' + lines[-1])[0].strip()
    for f in st['frames']:
        if title(f).replace(' ', '') != f['title'].replace(' ', ''):
            flag('titles', (title(f), f['title']))
    if st['mode'] == 'two':
        left, right = st['frames']
        row = next((l for l in st['list'] if l['on']), None)
        crumb = ''.join(ch(0, c) for c in range(2, min((i['x'] for i in st['icons'] if i['row'] == 0 and i['name'] != 'brand'), default=st['cols'])))
        if not left['title'].startswith('Search ') and (left['title'] != st['crumb'] or st['crumb'] not in crumb):
            flag('titles', (left['title'], st['crumb'], crumb))
        if row and not (right['title'] == row['name'] or right['title'].endswith('…') and row['name'].startswith(right['title'][:-1].rstrip())):
            flag('titles', (right['title'], row['name']))

    # 3. The background is filled in 3 places only
    row = next((l for l in st['list'] if l['on']), None)
    for p in st['paint']:
        k, f = p['kind'], st['frames']
        body = f and [dict(x=b['x'] + 2, y=b['y'] + 1, w=b['w'] - 4, h=b['h'] - 2) for b in f]
        fits = lambda area: area['x'] <= p['x'] and p['x'] + p['w'] <= area['x'] + area['w'] and area['y'] <= p['y'] and p['y'] + p['h'] <= area['y'] + area['h']
        fine = {'tab': p['y'] == 1 and p['h'] == 1 and any(t['open'] and (t['x'], t['w']) == (p['x'], p['w']) for t in st['tabs']),
                'row': st['mode'] == 'two' and row is not None and p['y'] == row['row'] and p['h'] == 1 and fits(body[0]),
                'badge': st['mode'] == 'two' and p['h'] == 1 and fits(body[1]),
                'bean': (p['w'], p['h']) == (18, 8) and (st['mode'] == 'notice' or st['mode'] == 'two' and fits(body[1]))}[k]
        if not fine:
            flag('background in 3 places only', p)
    if sum(p['kind'] == 'row' for p in st['paint']) != (st['mode'] == 'two' and row is not None and colors == 256) or sum(p['kind'] in ('tab', 'bean') for p in st['paint']) > 2:
        flag('background in 3 places only', st['paint'])
    homes = {(r, c): p for p in reversed(st['paint']) for r in range(p['y'], p['y'] + p['h']) for c in range(p['x'], p['x'] + p['w'])}
    declared, own = {(i['row'], i['x']) for i in st['icons']}, {v for v in inks.values() if v}
    for r, cells in enumerate(sc.g):
        for c, x in enumerate(cells):
            if x is None:
                continue
            if x[1] == 1 and x[0] == ' ' and x[3] is None and x[4] is None and not x[7]:
                continue                                                   # a plain blank breaks no rule below
            home = homes.get((r, c))
            if x[3] and not home:
                flag('background in 3 places only', (r, c, x))
            if x[7] and not (row and r == row['row'] and row['x'] < c < row['x'] + row['w']):
                flag('reverse video on the selected row only', (r, c, x))
            # 4. Colours of the tools and of the interface never mix
            used = {n for n in (x[3], x[4]) if n is not None}
            if colors == 0 and used:
                flag('NO_COLOR has no colour', (r, c, x))
            if colors == 16 and x[4] is not None and not (home and home['kind'] == 'bean') and x[4] not in own:
                flag('no other colour', (r, c, x))
            if colors == 256 and used:
                of_tool = home and (home['kind'] == 'badge' or home['kind'] == 'tab' and x[3] != fill)
                if of_tool and not (x[3] in TOOL_FILLS and x[4] in (16, 231)) or not of_tool and used & TOOL_FILLS:
                    flag('tool colours for tools only', (r, c, x))
                allowed = SPRITE if home and home['kind'] == 'bean' else {fill, front, second} if home and not of_tool else {*TOOL_FILLS, 16, 231} if of_tool else own
                if used - allowed:
                    flag('no other colour', (r, c, x, home))
            # 5. A sign has 2 cells to itself, so a font that draws it wider hides nothing
            if x[0] in SIGNS and x[1] == 1 and not blank(r, c + 1) and not (st['ascii']):
                flag('signs have room', (r, c, sc.row_text(r)))
            if not x[0].isascii() and (not GONE.isdisjoint(x[0]) or private(x[0]) and (r, c) not in declared):
                flag('only the ten icons', (r, c, x))
    # 5. An icon has 3 cells to itself: with the font that draws it widest (1.63 cells) and in a terminal that counts it as 2 cells there is still a blank before the words
    n = ('nerd', 'plain', 'ascii').index(st['set'])
    for i in st['icons']:
        r, c = i['row'], i['x']
        if not ICONS[i['name']][n] or ch(r, c) != ICONS[i['name']][n]:
            flag('only the ten icons', (i, ch(r, c)))
        if any(not blank(r, k) or at(r, k) and (at(r, k)[3] is not None or at(r, k)[7]) for k in range(c + max(1, at(r, c)[1] if at(r, c) else 1), c + 3)) or not blank(r, c - 1):
            flag('icons have room', (i, sc.row_text(r)))
        if at(r, c) and (at(r, c + at(r, c)[1]) or [])[3:] != at(r, c)[3:]:  # kitty and WezTerm draw an icon in full size only in front of a blank printed in the same style
            flag('icons have room', ('no blank printed with it', i))
        if colors and at(r, c) and at(r, c)[4] != inks[ICON_INK.get(i['name'], 'quiet')]:
            flag('an icon keeps its colour', (i, at(r, c)))
    # A row of the list has the cursor and a mark at most: categories have no icon of their own
    for l in st['list']:
        here = [(i['x'] - l['x'], i['name']) for i in st['icons'] if i['row'] == l['row'] and l['x'] <= i['x'] < l['x'] + l['w']]
        if any((x, name) != (0, 'cursor') and (x != 3 or name not in ('off', 'secret', 'attention')) for x, name in here) or ((0, 'cursor') in here) != l['on']:
            flag('rows have the cursor and a mark only', (l, here))
    # 6. The colour of a warning comes with its key or its triangle, so nobody has to see the colour
    if colors:
        for r in range(st['rows']):
            for ink, mark in ((inks['secret'], 'secret'), (inks['attention'], 'attention')):
                cells = [c for c in range(st['cols']) if at(r, c) and at(r, c)[4] == ink and not (colors == 16 and (homes.get((r, c)) or {}).get('kind') == 'bean')]  # with 16 colours the bean itself has yellow in its mop
                if cells and not any(i['row'] == r and i['name'] == mark for i in st['icons']):
                    flag('warnings never by colour alone', sc.row_text(r))
    # 7. Names start in one column, selected or not, and are what the row says it is
    for l in st['list']:
        seen = ''.join(ch(l['row'], c) for c in range(l['nameX'], l['x'] + l['w'])).split('  ')[0].strip()
        if l['nameX'] != st['list'][0]['nameX'] or not (seen.startswith(l['name'][:4]) or l['name'].startswith(seen[:1])):
            flag('names in one column', (l, seen))
    # 8. The last row is the footer, and all of its keys are readable
    foot = sc.row_text(st['rows'] - 1)
    for k in st['foot']:
        if k['label'] not in foot:
            flag('footer', (k, foot))
    if st.get('footCut') or not st['foot'] or st['foot'][-1]['label'] != 'quit' and not st['typing']:
        flag('footer', foot)
    # 9. The frame you move in has the colour the theme has for it, and the other one is faint
    if colors:
        for f in st['frames']:
            x = at(f['y'] + 1, f['x'])
            if x and (x[4], x[6]) != ((inks['here'], False) if f['here'] else (inks['line'], True)):
                flag('the frame you move in stands out', (st['theme'], f, x))
    # 10. After t the row of the tabs says which theme this is, to the right of the last tab. Nothing else there
    last = max((t['x'] + t['w'] for t in st['tabs']), default=0)
    if st['mode'] != 'notice' and st['said'] and (st['said']['x'] <= last or st['theme'] not in ''.join(ch(1, c) for c in range(st['said']['x'], st['cols']))) or not st['said'] and any(not blank(1, c) for c in range(last, st['cols'])) and st['mode'] != 'notice':
        flag('the new theme has its name', sc.row_text(1))


RULES = ['every row fits', 'number of frames', 'frames are whole', 'titles', 'background in 3 places only', 'reverse video on the selected row only', 'NO_COLOR has no colour', 'no other colour', 'tool colours for tools only',
         'signs have room', 'only the ten icons', 'icons have room', 'an icon keeps its colour', 'rows have the cursor and a mark only', 'warnings never by colour alone', 'names in one column', 'footer', 'the frame you move in stands out', 'the new theme has its name']
MORE_RULES = ['notice', 'frames never move', 'what a row says is shown whole', 'keys that work']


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
    def __init__(self, cols, rows, args=(), env=None, home=None, tmpdir=None, secrets=None, cwd=None, command=('tui',), stdin=None, ambiguous=None):
        """ambiguous: 1 or 2 answers the app's question how wide "─" is, as a real terminal does. None never answers, like a terminal that cannot."""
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
        e = {**CLEAN_ENV, 'TERM': 'xterm-256color', 'PATH': SHIM + ':' + os.environ['PATH'], 'TMPDIR': tmpdir or REAL_TMP, 'MAMEMOP_TUI_STATE_FD': str(sw), **(env or {})}
        cmd = ['node', CLI, *command, *args]
        if home:
            e['HOME'] = home
        else:
            e.setdefault('XDG_CONFIG_HOME', os.path.join(TMP, 'no-config'))  # a theme saved on this Mac must not change what is tested
            if DARWIN:
                cmd = ['sandbox-exec', '-p', SANDBOX, *cmd]
        self.colors = 0 if 'NO_COLOR' in e or '--no-color' in args else 16 if e['TERM'] == 'xterm' else 256
        self.geo = {}  # where the frames of each kind of screen are, which never changes
        self.ascii = not re.search('utf-?8', e.get('LC_ALL') or e.get('LC_CTYPE') or e.get('LANG') or 'utf-8', re.I)
        self.t0 = time.perf_counter()
        self.p = subprocess.Popen(cmd, stdin=self.s if stdin is None else stdin, stdout=self.s, stderr=self.s, env=e, cwd=cwd or TMP, pass_fds=[sw], start_new_session=True)
        os.close(sw)
        if ambiguous:
            self.wait()
            assert b'\x1b[6n' in self.raw, 'the app did not ask'
            self.key(f'\x1b[1;{ambiguous + 1}R'.encode())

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
        self.wait(lambda: self.st['ready'], what='background loading')
        self.check_frame()
        return self

    def key(self, k):
        f, t = self.st['f'], time.perf_counter()
        os.write(self.m, k)
        self.wait(lambda: self.st['f'] > f, 5, f'the frame after {k!r}')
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
        while self.st['index'] > 0:
            self.key(PGUP)
        return self

    def home(self):
        """The first row of the first page, from anywhere."""
        while self.st['page'] != 'all:':
            page = self.st['page']
            self.key(LEFT)
            if self.st['page'] == page:
                self.key(BACKTAB)
        return self.goto_first()

    def tab(self, tool):
        """The page of one tool, or the same list of that tool."""
        while next(t['id'] for t in self.st['tabs'] if t['open']) != tool:
            self.key(TAB)
        return self

    def open(self, *ids):
        for i in ids:
            self.goto(i).key(ENTER)
        return self

    def text(self):
        return self.P.text()

    def region(self, box):
        """What is inside one frame, row by row, without its walls."""
        cells = lambda r: [' ' if c is None else c[0] for c in self.P.g[r]]
        return [''.join(cells(r)[box['x'] + 2:box['x'] + box['w'] - 2]).rstrip() for r in range(box['y'] + 1, box['y'] + box['h'] - 1)]

    def left(self):
        return '\n'.join(self.region(self.st['frames'][0]))

    def right(self):
        return '\n'.join(self.region(self.st['frames'][-1]))

    def pane(self):
        """What the screen says about the selected row, as one line."""
        return re.sub(r'\s+', ' ', self.right())

    def says(self, words):
        """Whether one of the frames says this, wherever its lines are broken."""
        glued = lambda t: re.sub(r'\s', '', t)
        return any(glued(words) in glued(''.join(self.region(f))) for f in self.st['frames'])

    def rows(self):
        """The rows of the list as they are on the screen: {id: (name, what stands beside it, mark)}."""
        return {l['id']: (l['name'], re.sub(r'\s+', ' ', ' '.join(x for x in (l['facts'], l['note']) if x)), l['mark']) for l in self.st['list']}

    def all_rows(self):
        """The same for the whole list, which can be longer than the screen."""
        self.goto_first()
        out, last = dict(self.rows()), None
        while self.st['sel'] != last:
            last = self.st['sel']
            self.key(PGDN); out.update(self.rows())
        self.goto_first()
        return out

    def heads(self):
        """The headings in the list."""
        return [m[1].strip() for l in self.region(self.st['frames'][0]) if (m := re.match(r'^ {0,3}(?:[^\w\s] {1,3})?(\S.*?) [─╌-]{2,}$', l))]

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
            check_candy_bean(st, sc, self.flag, self.colors)
        if st['small']:
            return self.check_notice()
        self.screens[self.text()] = (st['page'], st['sel'] or '')
        shape = [(f['x'], f['y'], f['w'], f['h']) for f in st['frames']]
        if self.geo.setdefault((st['mode'], st['cols'], st['rows']), shape) != shape:
            self.flag('frames never move', shape)
        if st.get('lost'):
            self.flag('what a row says is shown whole', (st['page'], st['sel'], self.right()))
        foot = [k['key'] for k in st['foot']]
        if len(set(foot)) != len(foot) or 'Space' in foot or 'v' in foot or st['mode'] == 'two' and not st['typing'] and not {'/', 'p', '?', 'q'} <= set(foot):
            self.flag('keys that work', foot)

    def check_notice(self):
        """In a window that is too small there is the notice, whole, and nothing else."""
        st, text = self.st, self.P.text()
        cols, rows = st['cols'], st['rows']
        self.screens[text] = ('notice', '')
        said = re.sub(r'[\s│|◂<╭╮╰╯+─╌▄▀█-]+', ' ', text)
        if cols < 42 or rows < 11:
            good = said.strip() == f'Needs 110 x 24, now {cols} x {rows} q quit'
        else:
            head = 'taller' if cols >= MIN_SIZE[0] else 'wider' if rows >= MIN_SIZE[1] else 'bigger'
            want = ['mamemop', f'Please make this window {head}.', 'It opens by itself as soon as it fits.', f'Now {cols} x {rows}', 'Needed 110 x 24 or more', 'No room?', 'mamemop status', 'q quit']
            good = all(w in said for w in want) and self.P.row_text(rows - 1) == '  q quit' and bool(st['bubble']) == (cols >= 64 and rows >= 14)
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
        ok('a tab for All and one for each tool that is here', tabs[0] == 'all' and len(tabs) == len(set(tabs)) and set(tabs[1:]) <= set(TOOLS), tabs)
        before = a.text()
        a.type('jkhlgGbvy123 ')
        ok('vim, number, Space and v keys do nothing', a.text() == before)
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
            a.type('/' + name).key(ENTER)
            ok('search inside a list finds it', a.st['sel'].endswith('/' + name) and a.st['page'] == 'all:skills?' and 'Esc clear' in a.keys_shown(), a.st)
            listed = a.text(); a.key(ENTER); first = a.text()
            ok('Enter reads its file over the whole width', a.st['mode'] == 'reader' and len(a.st['frames']) == 1 and a.st['frames'][0]['w'] == cols, a.st['page'])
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
            a.key(ESC); ok('and then clears it, with the same row selected', a.st['page'] == 'all:skills' and a.st['sel'].endswith('/' + name) and a.st['items'] == total, a.st)
        else:
            out[f'{cols}x{rows}: SKIP long SKILL.md (none installed)'] = None
        a.key(LEFT); ok('Left then leaves the page', (a.st['page'], a.st['sel']) == ('all:', 'cat:skills'), a.st)

        if WORKTREE_JP:
            a.open('cat:worktrees').goto('wt:' + WORKTREE_JP[0]); ok('a non-ASCII worktree is named in full', a.says(WORKTREE_JP[1]))
        seen = 0
        for tab in tabs:  # every row of every list, and one level below the first and the last of each
            a.home().tab(tab)
            for want in [r for r in a.all_rows() if r.startswith(('cat:', 'cap:'))]:
                a.goto_first().goto(want)
                if a.key(ENTER).st['mode'] == 'reader' or a.st['page'].endswith(':'):
                    a.key(LEFT) if a.st['mode'] == 'reader' else None
                    continue
                last = None
                while a.st['sel'] != last:
                    last = a.st['sel']; seen += 1; a.key(DOWN)
                a.key(ENTER).key(LEFT) if a.st['items'] else None
                a.home().tab(tab) if a.st['page'] != f'{tab}:' else None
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
        ok('starts on everything on this Mac', a.st['scope'] == 'global' and a.P.row_text(0).endswith('This Mac') and 'p project' in foot(), a.P.row_text(0))
        a.ready(); snapshot(a, '1-top-all-mac'); before = a.text()

        # scope
        a.key(b'p')
        ok('p shows this project and says so', a.st['scope'] == 'repo' and re.search(rf'This project: {re.escape(name[:12])}', a.P.row_text(0)) and 'p all Mac' in foot(), a.text()); snapshot(a, '2-top-this-project')
        ok('and lists only what belongs to it', not any(i.startswith('find:') and '~/.' in i for i in a.all_rows()), a.text())
        a.open('cat:files')
        ok('Config Files holds project files only', all(i.startswith('file:') and '~/.' not in i for i in a.all_rows()) if a.st['items'] else True, a.text())
        a.key(b'p'); ok('p in a list stays on it', a.st['scope'] == 'global' and a.st['page'] == 'all:files', a.st['page'])
        a.home(); ok('and Left leads back to the same first screen', a.text() == before, a.text())
        a.key(b'p').open('cat:worktrees')
        ok('Worktrees holds only this project', a.st['items'] >= 1 and all(i.startswith('wt:') for i in a.all_rows()), a.text())
        a.key(b'p').home()

        # search over everything
        a.type('/' + name[:12]).key(ENTER)
        ok('searching everything finds the worktree of this project', a.st['page'] == 'all:?' and 'Worktrees' in a.heads() and f'Search all: {name[:12]}' in a.P.row_text(2), a.text()); snapshot(a, '3-search')
        good = True
        for step in range(min(a.st['items'], 8)):
            sel, seen = a.st['sel'], a.text()
            if {'Enter open', 'Enter read'} & set(a.keys_shown()):
                a.key(ENTER); good &= a.text() != seen; a.key(LEFT if step % 2 else ESC)
            good &= a.text() == seen and a.st['sel'] == sel
            a.key(DOWN)
        ok('every match opens, and Left or Esc returns to the same results', good)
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
        a.home(); found = [n for i, (n, _, _) in a.all_rows().items() if i == 'find:changes']
        ok(f'one finding counts {len(risky)} projects', found == ([f'Work in {len(risky)} project{"s" * (len(risky) != 1)} exists only here'] if risky else []), found)

        # skills Claude Code does not have
        claude, shared = (set(os.listdir(p)) if os.path.isdir(p := os.path.join(HOME, d)) else set() for d in ('.claude/skills', '.agents/skills'))
        missing = sorted(n for n in shared - claude if os.path.exists(os.path.join(HOME, '.agents/skills', n, 'SKILL.md')))
        if missing and 'claude-code' in [t['id'] for t in a.st['tabs']]:
            a.home().tab('claude-code').open('cap:claude-code/skills')
            text = a.left(); below, last = [], None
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
        a.home().keys(TAB, DOWN, DOWN, ENTER, LEFT, BACKTAB, b'?', ESC, b'p', b'/', b'e', ENTER, DOWN, ESC)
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
    looks = [('one cell', {}, 1), ('two cells', {}, 2), ('width unknown', {}, None), ('NO_COLOR', {'NO_COLOR': '1'}, 1), ('outside UTF-8', {'LC_ALL': 'C'}, None), ('Nerd Font', {'MAMEMOP_ICONS': 'nerd', 'MAMEMOP_THEME': 'arcade'}, 1)]
    for name, env, told in looks:
        t_ = name + ': '
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'), env={**utf, **env}, ambiguous=told) as a:
            a.ready(); t, was = a.text(), {k: v for k, v in a.st.items() if k != 'f'}; snapshot(a, 'small-' + name.replace(' ', '-'))
            first.append(a.first_ms)
            for k in (DOWN, ENTER, SPACE, b'f', b'y', ENTER, b'u', b'y', ESC, b't', b'r', TAB, BACKTAB, b'p', b'/', b'x', b'v', b'?', LEFT, RIGHT, UP, PGDN, PGUP, BKSP):
                a.key(k)
                if a.text() != t or {x: v for x, v in a.st.items() if x != 'f'} != was:
                    ok(f'{t_}{k!r} does nothing', False, a.st); break
            else:
                ok(t_ + 'no key does anything', True)
            stop, want = (b'\x03', 130) if name == 'two cells' else (b'q', 0)
            code, raw = a.finish(stop), bytes(a.raw)
            ok(f'{t_}{stop!r} exits {want} and restores the terminal', code == want and termios.tcgetattr(a.s)[3] == a.base[3] and raw.rfind(b'\x1b[?1049l') > raw.rfind(b'\x1b[?1049h') >= 0 and raw.rfind(b'\x1b[?25h') > raw.rfind(b'\x1b[?25l'), code)
            ok(t_ + 'colour only when allowed', not COLOR_SGR.search(raw) if name == 'NO_COLOR' else COLOR_SGR.search(raw) or cols < 42 or rows < 11)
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
    session = lambda size: App(*size, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'), ambiguous=1)
    state = lambda a: {k: v for k, v in a.st.items() if k != 'f'}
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
        ok('and works', a.key(DOWN).st['index'] == 1); a.finish()
    return out, {}, {}


def restore(how, want, command=('tui',), cols=MIN_SIZE[0], rows=MIN_SIZE[1]):
    with App(cols, rows, command=command, env={'MAMEMOP_TUI_SIMULATE_CRASH': '1'} if how == 'crash' else None) as a:
        a.wait()
        raw_mode = not termios.tcgetattr(a.s)[3] & (termios.ECHO | termios.ICANON)
        code = a.finish(k={'q': b'q', 'Ctrl+C': b'\x03'}.get(how), sig=getattr(signal, how, None) if how.startswith('SIG') else None)
        raw = bytes(a.raw)
        undone = all(raw.rfind(on) > raw.rfind(off) >= 0 for on, off in ((b'\x1b[?1049l', b'\x1b[?1049h'), (b'\x1b[?25h', b'\x1b[?25l'), (b'\x1b[?7h', b'\x1b[?7l')))
        told = how != 'crash' or b'simulated crash' in raw[raw.rfind(b'\x1b[?1049l'):]
        tag = '' if (cols, rows) == MIN_SIZE else f' {cols}x{rows}'
        return {f'{" ".join(("mamemop", *command))}{tag}: terminal restored after {how} (exit {code})': raw_mode and undone and told and code == want and termios.tcgetattr(a.s)[3] == a.base[3]}, {}, {}


ASK_BACKGROUND, ASK_IMAGES = b'\x1b]11;?\x1b\\', b'\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\'
DARK_REPLY, LIGHT_REPLY = b'\x1b]11;rgb:1212/1818/1212\x1b\\', b'\x1b]11;rgb:fafa/fafa/fafa\x1b\\'
IMAGES_REPLY, NO_IMAGES_REPLY, CURSOR_REPLY = b'\x1b_Gi=31;OK\x1b\\', b'\x1b_Gi=31;ENOTSUP:query for quiet jars\x1b\\', b'\x1b[1;2R'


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
            ok(f'{name}: {want[0]}, and nothing was taken for a key', (st['page'], st['mode'], st['index'], st['typing'], st['scope'], st['theme']) == ('all:', 'two', 0, False, 'global', 'bean'), st)
            first.append(a.first_ms)
            a.key(b'/').key(b'j'); ok(f'{name}: the next keys arrive', a.st['typing'] and a.st['filter'] == 'j', a.st)
            ok(f'{name}: q exits 0', a.key(ESC).finish() == 0); out.update(a.verdicts(f'{tag}, {name}'))
            return a

    a = session('dark', [DARK_REPLY + IMAGES_REPLY + CURSOR_REPLY], ('dark', True))
    ok('it asks for the background, images and the width once, in this order', a.raw.count(ASK_BACKGROUND) == a.raw.count(ASK_IMAGES) == a.raw.count(b'\x1b[6n') == 1 and a.raw.index(ASK_BACKGROUND) < a.raw.index(ASK_IMAGES) < a.raw.index(b'\x1b[6n'))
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
    ok('tmux is not asked about images', ASK_IMAGES not in a.raw)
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


def colorless(cols, rows):
    out = {}
    for name, args, env in (('--no-color', ['--no-color'], None), ('NO_COLOR=1', [], {'NO_COLOR': '1'}), ('default', [], None)):
        with App(cols, rows, args=args, env=env) as a:
            a.ready().open('cat:skills').keys(DOWN, ENTER, LEFT, LEFT, TAB, DOWN, b'?', ESC)
            code, n = a.finish(), len(COLOR_SGR.findall(bytes(a.raw)))
            good = n > 0 if name == 'default' else n == 0 and b'\x1b[7m' in a.raw  # the selection stays visible without colour
            v = a.verdicts(name)
            out[f'{cols}x{rows} {name}: {n} colour codes{"" if all(v.values()) else "  " + str([k for k in v if not v[k]])}'] = good and code == 0 and all(v.values())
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
        'skillOverrides': {'manual-2': 'off'}, 'model': 'opus', 'apiKeyHelper': f'echo {c("settings apiKeyHelper")}',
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
[mcp_servers.local.env]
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
    for i in range(3):
        f(f'.agents/skills/manual-{i}/SKILL.md', f'---\nname: manual-{i}\ndescription: Manual skill {i}.\ndisable-model-invocation: true\n---\nBody.\n')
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
    skill('tools/loose/from-nowhere', 'from-nowhere')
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


def walk(a, pages=None):
    """Every row of the open page, every file it reads to its last line, and every page below it: {page: [ids]}."""
    pages, page = {} if pages is None else pages, a.st['page']
    if page in pages:
        return pages
    pages[page], last = [], None
    a.goto_first()
    while a.st['sel'] != last:
        last = a.st['sel']; pages[page].append(last)
        opens, reads = 'Enter open' in a.keys_shown(), 'Enter read' in a.keys_shown()
        a.key(ENTER)
        if (a.st['page'] != page) != (opens or reads) or (a.st['mode'] == 'reader') != reads:
            raise RuntimeError(f'Enter on {last} of {page} did not do what the footer says: {a.st["page"]}')
        if reads:
            if a.st['page'] not in pages:
                pages[a.st['page']] = []
                for _ in range(200):
                    was = a.st['scroll']; a.key(PGDN)
                    if a.st['scroll'] == was:
                        break
        elif opens:
            walk(a, pages)
        if opens or reads:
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
                a.home().type('/' + q).key(ENTER); walk(a, pages); pages.pop('all:?'); a.key(ESC)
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
        a.home(); ok('the finding counts projects, not folders, and leaves out empty ones', a.all_rows()['find:changes'][0] == 'Work in 6 projects exists only here')
        a.open('cat:skills')
        for n, want in (('.agents/skills/demo', 'Source skills command ('), ('.agents/skills/auto-one', 'Source added directly'), ('tools/pack/skills/from-package', 'Source package (@acme/pack@1.2.0)'), ('tools/checkout/skills/from-git', 'Source Git (https://github.com/acme/checkout.git)'), ('projects/app/.claude/skills/app-skill', 'Scope This project (app)'), ('.agents/skills/manual-0', 'Used 5 times, last 2 days ago'), ('.agents/skills/manual-1', 'Starts only when you ask (Codex loads it in every chat)')):
            a.goto_first().goto('skill:~/' + n); ok(f'{n} says "{want}"', a.says(want), a.pane())
        a.goto_first().goto('skill:~/tools/loose/from-nowhere'); ok('where nobody knows the source, nothing is said about it', 'Source' not in a.pane(), a.pane())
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
        a.goto_first().key(b'p'); ok('outside a Git project it says "This folder"', f'This folder: {os.path.basename(TMP)}' in a.text() and 'p all Mac' in a.keys_shown(), a.text())
        a.finish()
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, env={'MAMEMOP_REPO_ROOTS': f'/no/such/folder:~/elsewhere:{home}/projects'}) as a:
        a.ready().open('cat:worktrees').goto('wt:~/elsewhere/by-env'); ok('MAMEMOP_REPO_ROOTS adds folders and lists nothing twice', a.st['items'] == 13, a.text()); a.finish()
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=home) as a:
        a.ready().key(b'p').open('cat:files'); ok('started in the home folder, global files are not claimed by a project', a.st['items'] == 0 and a.says('Nothing here'), a.text()); a.finish()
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
    shared, claude = ['auto-one', 'demo', 'manual-0', 'manual-1', 'manual-2'], ['app-skill', 'auto-one', 'from-git', 'from-nowhere', 'from-package', 'manual-1']

    def groups(a, tool):
        """{group: names} of the page Skills of one tool."""
        a.home().tab(tool).open(f'cap:{tool}/skills'); rows_, name = a.all_rows(), TOOLS[tool]; got = {'on': [], 'off': [], 'not': []}
        for id_, (n, says, mark) in rows_.items():
            got['off' if says == 'off' else 'on' if says else 'not'].append(n)
        heads = [h for h in (f'On in {name}', f'Off in {name}', f'Not in {name}') if a.says(h) or h in '\n'.join(t for t, (p, _) in a.screens.items() if p == f'{tool}:skills')]
        return {k: sorted(v) for k, v in got.items()}, heads

    with session() as a:
        a.ready().open('cat:skills'); all_ = a.all_rows()
        ok('Skills on All is one flat list, with the number of tools', a.heads() == [] and {n: t for n, t, _ in all_.values()} == {'app-skill': '2 tools', 'auto-one': '5 tools', 'demo': '4 tools', 'from-git': '2 tools', 'from-nowhere': '2 tools', 'from-package': '2 tools', 'manual-0': '4 tools', 'manual-1': '5 tools', 'manual-2': '4 tools'}, all_)
        a.goto_first().goto('skill:~/.agents/skills/manual-2')
        ok('and the badges beside it, with what is off in words', a.says('[Claude Code: off]') and sum(p['kind'] == 'badge' for p in a.st['paint']) == 4, a.pane()); snapshot(a, 'linked-badges')
        for tool, want in (('claude-code', {'on': claude, 'off': ['manual-2'], 'not': ['demo', 'manual-0']}), ('codex', {'on': shared, 'off': [], 'not': sorted({*claude} - {*shared})}), ('pi', {'on': shared, 'off': [], 'not': sorted({*claude} - {*shared})}),
                           ('antigravity', {'on': shared, 'off': [], 'not': sorted({*claude} - {*shared})}), ('opencode', {'on': sorted({*shared, *claude}), 'off': [], 'not': []})):
            got, heads = groups(a, tool); snapshot(a, 'linked-' + tool)
            ok(f'{tool}: on, off and not there', got == want and heads == [h for h, k in ((f'On in {TOOLS[tool]}', 'on'), (f'Off in {TOOLS[tool]}', 'off'), (f'Not in {TOOLS[tool]}', 'not')) if want[k]], (got, heads))
            a.key(LEFT); r = a.rows()[f'cap:{tool}/skills'][1]
            ok(f'{tool}: its first page counts the same', r.startswith(f'{len(want["on"])} on' + (f', {len(want["off"])} off' if want['off'] else '')), r)
        a.tab('claude-code').open('cap:claude-code/skills'); fix = {}
        for id_, (n, _, _) in a.all_rows().items():
            a.goto_first().goto(id_); fix[n] = 'f fix' in a.keys_shown()
        ok('f is offered on what Claude Code does not have, and on nothing else', {n for n, f in fix.items() if f} == {'demo', 'manual-0'}, fix)
        a.goto_first().goto('skill:~/.agents/skills/demo'); ok('with the reason beside it', a.says('It is in ~/.agents/skills/, where Claude Code does not look.'), a.pane())
        ok('what was used says how often', a.rows()['skill:~/.agents/skills/auto-one'][1] == 'on' and a.says('Used 4 times'), a.text())
        a.home().key(b'p').open('cat:skills'); ok('in a project, only its own skills are listed', [n for n, _, _ in a.all_rows().values()] == ['app-skill'], a.text())
        a.home().tab('codex'); ok('in a project, what is set up everywhere is not called missing', a.all_rows()['cap:codex/skills'][1] == 'set for all projects', a.text())
        a.finish(); out.update(a.verdicts(tag))

    # two global skills linked into the project as well: one Claude Code only gets here, one this project turns off
    app = os.path.join(home, 'projects/app')
    for n in ('demo', 'auto-one'):
        os.symlink(f'../../../../.agents/skills/{n}', os.path.join(app, '.claude/skills', n))
    settings = os.path.join(app, '.claude/settings.json')
    write(settings, json.dumps({**json.loads(read(settings)), 'skillOverrides': {'auto-one': False}}))
    with session() as a:
        a.ready(); got, _ = groups(a, 'claude-code')
        ok('links and settings of one project leave the global lists alone', 'auto-one' in got['on'] and got['off'] == ['manual-2'] and 'demo' in got['not'], got)
        a.home().key(b'p'); got, _ = groups(a, 'claude-code')
        ok('in the project, a linked skill is on, and one it turns off is off', got == {'on': ['app-skill', 'demo'], 'off': ['auto-one'], 'not': []}, got)
        a.key(LEFT); ok('and its first page counts the same', a.rows()['cap:claude-code/skills'][1].startswith('2 on, 1 off'), a.text())
        a.finish(); out.update(a.verdicts(tag + ', linked into a project'))
    return out, {}, {}


def tool_tabs(cols, rows):
    """Tab and Shift+Tab change the tool, and keep the list that is open when every tool has it. Marks only where something needs a look."""
    tag = f'tool tabs {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-tabs-{cols}'))
    ids = ['all', *TOOLS]
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=os.path.join(home, 'projects/app'), ambiguous=1) as a:
        a.ready()
        ok('All, then only the tools that are here', [t['id'] for t in a.st['tabs']] == ids, a.st['tabs'])
        ok('with a mark for the key and the leftovers, and none for what is only different or off', re.sub(r'\s+', ' ', a.P.row_text(1)).strip() == 'All · ! Claude Code ▲ Codex pi opencode Antigravity', a.P.row_text(1))
        for sub, name in SHARED.items():
            a.home().open('cat:' + sub); titles = []
            for t in [*ids[1:], 'all']:
                a.key(TAB); titles.append((a.st['page'], a.st['frames'][0]['title']))
            ok(f'{sub}: Tab keeps the list open', [p for p, _ in titles] == [f'{t}:{sub}' for t in [*ids[1:], 'all']] and titles[0][1] == name, titles)
            a.key(BACKTAB); ok(f'{sub}: Shift+Tab goes back', a.st['page'] == f'antigravity:{sub}'); a.key(LEFT)
            ok(f'{sub}: Left leads to the first page of that tool', a.st['page'] == 'antigravity:', a.st['page'])
        for sub in ('apps', 'memory', 'worktrees'):  # lists that one tool does not have
            a.home().open('cat:' + sub).key(TAB); ok(f'{sub}: Tab leads to the first page of the next tool', a.st['page'] == 'claude-code:', a.st['page'])
        a.home().tab('codex').goto('cap:codex/mcp').key(TAB).key(BACKTAB); ok('each page keeps its own selection', a.st['sel'] == 'cap:codex/mcp', a.st['sel'])
        a.key(ENTER); ok('a tool lists only its own servers', all('codex' in i for i in a.all_rows()), a.text())
        a.home().open('cat:files', 'file:~/.claude/CLAUDE.md').key(TAB); ok('Tab leaves a file', a.st['mode'] == 'two' and a.st['page'] == 'claude-code:files', a.st['page'])
        a.home().type('/cod').key(TAB); ok('and a search', a.st['page'] == 'claude-code:' and not a.st['typing'], a.st)
        a.finish(); out.update(a.verdicts(tag))
    clean = os.path.join(TMP, f'one-tool-{cols}'); write(os.path.join(clean, '.codex/config.toml'), 'model = "gpt"\n')
    with App(cols, rows, home=clean, tmpdir=tmp, secrets={}, cwd=clean) as a:
        a.ready(); ok('a tool that is not here has no tab', [t['id'] for t in a.st['tabs']] == ['all', 'codex'], a.st['tabs']); a.finish(); out.update(a.verdicts(tag + ', one tool'))
    nobody = os.path.join(TMP, f'no-tool-{cols}'); os.makedirs(nobody)
    with App(cols, rows, home=nobody, tmpdir=tmp, secrets={}, cwd=nobody) as a:
        a.ready(); ok('without any tool there is only All, and Tab is not offered', [t['id'] for t in a.st['tabs']] == ['all'] and 'Tab tool' not in a.keys_shown(), a.text())
        walk(a); a.finish(); out.update(a.verdicts(tag + ', no tool'))
    return out, {}, {}


def shell(cols, rows):
    """Header, tabs, frames, footer and the bean, on terminals that draw "─" one or two cells wide, with colour, without, and outside UTF-8."""
    tag = f'shell {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-shell-{cols}-{rows}'))
    before, app = fingerprint(home), os.path.join(home, 'projects/app')
    clean = os.path.join(TMP, f'clean-home-{cols}-{rows}'); os.makedirs(clean, exist_ok=True)
    utf = {'LC_ALL': 'en_US.UTF-8'}
    for name, env, told in (('width unknown', utf, None), ('one cell', utf, 1), ('two cells', utf, 2), ('NO_COLOR', {**utf, 'NO_COLOR': '1'}, 1), ('16 colours', {**utf, 'TERM': 'xterm'}, 1), ('outside UTF-8', {'LC_ALL': 'C'}, None)):
        t_, ascii_ = name + ': ', name == 'outside UTF-8'
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env=env, ambiguous=told) as a:
            a.ready(); t = a.text(); bean = any(p['kind'] == 'bean' for p in a.st['paint']); snapshot(a, 'shell-' + name.replace(' ', '-')); head = flat(a.P.row_text(0)).strip()
            ok(t_ + 'the header has the brand, where you are, what stands out and the scope', head == ('mamemop > All ! 5 keys | ^ 4 to check This Mac' if ascii_ else 'mamemop › All ! 5 keys · ▲ 4 to check This Mac'), head)
            ok(t_ + 'the first screen starts on This Mac, and the bean says what it found', a.st['sel'] == 'mac' and a.st['bubble'] and a.says('Oops!') and a.says('5 keys are sitting'), t)
            ok(t_ + 'the bean is on the first screen only', not a.key(DOWN).st['bubble'], a.text())
            a.goto('cat:skills').key(ENTER)
            ok(t_ + 'a page has its name in the header and the left frame, the row its name in the right one', a.st['crumb'] == 'Skills' == a.st['frames'][0]['title'] and a.st['frames'][1]['title'] == 'app-skill' and f' 1 of {a.st["items"]} ' in a.P.row_text(rows - 2), a.text())
            shape = a.st['frames'][0]['y'], a.st['list'][0]['row']
            a.key(b'/'); a.type('a'); ok(t_ + 'searching is in the title, and moves nothing', a.st['frames'][0]['title'] == 'Search Skills: a_' and (a.st['frames'][0]['y'], a.st['list'][0]['row']) == shape, a.text())
            a.keys(ESC, ENTER, DOWN, LEFT); a.home().keys(TAB, BACKTAB, b'p', b'p', b'?', ESC)
            code, raw = a.finish(), bytes(a.raw)
            ok(t_ + 'q exits 0', code == 0)
            ok(t_ + 'the bean has its own colours, and none when they are not allowed', bean == (name not in ('NO_COLOR', 'outside UTF-8')), bean)
            ok(t_ + 'colour only when allowed', bool(COLOR_SGR.search(raw)) == ('NO_COLOR' not in env))
            if ascii_:
                ok(t_ + 'no line, block or icon characters', not re.search('[\u2500-\u25ff\ue000-\uf8ff]', raw.decode()))
            ok(t_ + '0 banned words', not banned(a), banned(a))
            out.update(a.verdicts(f'{tag}, {name}'))
    with App(cols, rows, home=clean, tmpdir=os.path.join(TMP, f'clean-tmp-{cols}-{rows}'), secrets={}, env=utf, cwd=clean) as a:
        a.ready(); t = a.text(); snapshot(a, 'shell-tidy')
        ok('with nothing to do the bean is happy, and there is no "Worth a look"', a.says('All tidy!') and 'Worth a look' not in t and 'all tidy' in a.P.row_text(0) and a.st['bubble'], t)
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
        ok('the first screen: This Mac, 7 kinds of settings, the projects, then what is worth a look', ids[:9] == ['mac', *('cat:' + c for c in CATEGORIES)] and all(i.startswith('find:') for i in ids[9:]) and len(ids) == 18, ids)
        a.goto_first(); heads = a.heads(); a.key(PGDN); a.key(PGDN); heads += [h for h in a.heads() if h not in heads]; a.goto_first()
        ok('under 3 headings', heads == ['Settings', 'Projects', 'Worth a look'], heads)
        want = {'mac': ('5 keys, 4 to check', None), 'cat:skills': ('9 1 broken shortcut', 'attention'), 'cat:mcp': ('9', None), 'cat:hooks': ('11 3 leftovers', 'attention'), 'cat:plugins': ('9', None), 'cat:apps': ('3', None), 'cat:files': ('15 5 keys', 'secret'), 'cat:worktrees': ('12 7 only here', 'attention')}
        for id_, w in want.items():
            ok(f'{id_} reads "{w[0]}"', got[id_][1:] == w, got[id_])
        ok('findings: keys first, each with its mark', [got[i][2] for i in ids[9:]] == ['secret'] * 5 + ['attention'] * 4, {i: got[i] for i in ids[9:]})
        for id_ in ids[1:9]:  # what is behind a category: names, and only of what is on
            t = a.goto_first().goto(id_).pane()
            ok(f'{id_}: a clean preview, without badges and without what is off', not any(p['kind'] == 'badge' for p in a.st['paint']) and not re.search(r'\[[^\]]*: off\]|○ [a-z]', re.sub('[●○] [●○ ]+', '', t)) and 'offplugin' not in t and 'codexoff' not in t, t)
        marked = {}
        for c in CATEGORIES:
            a.home().open('cat:' + c); snapshot(a, 'design-' + c)
            for id_, (n, says, mark) in a.all_rows().items():
                if mark:
                    marked[id_] = (mark, says)
        for id_, w in (('mcp:~/projects/app/.mcp.json#home-tool', 'off'), ('plugin:claude-code:offplugin', 'off'), ('file:~/.claude/settings.json', 'secret'), ('wt:~/projects/solo', 'attention'), ('app:herdr', 'attention'), ('hook:codex:script:herdr-helper.sh', 'attention')):
            m = next((v for i, v in marked.items() if i.startswith(id_)), None); ok(f'{id_} is marked {w}', m and m[0] == w, m)
        quiet = [i for i, (m, says) in marked.items() if m == 'attention' and not re.search('leftover|not sent|no online copy', says)]
        ok('nothing else is an alarm: not what is off, unlinked, different elsewhere or loaded early by Codex', not quiet and not any(i.startswith(('skill:', 'mcp:~/.')) for i in marked), quiet or marked)
        a.home().open('cat:plugins'); t = a.goto('plugin:claude-code:offplugin').pane(); ok('what is off says so on its badge', '[Claude Code: off]' in t, t)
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
        a.home().goto('cat:mcp').key(b'p'); ok('the first screen keeps its selection', at(a) == ('repo', 'all:', 'cat:mcp'), at(a)); a.key(b'p')
        a.home().open('cat:skills').goto(skill); was = a.text(); a.key(b'p')
        ok('an item in both scopes stays selected', at(a) == ('repo', 'all:skills', skill) and a.st['items'] == 1 and a.P.row_text(0).endswith('This project: app'), a.text())
        a.key(b'p'); ok('and back again the screen is the same', a.text() == was, a.text())
        a.goto('skill:~/.agents/skills/auto-one').key(b'p'); ok('an item of the other scope only gives way to the first row', at(a) == ('repo', 'all:skills', skill), at(a)); a.key(b'p')
        a.type('/app-sk').key(ENTER).key(b'p'); ok('a finished search stays', at(a) == ('repo', 'all:skills?', skill) and a.st['filter'] == 'app-sk', at(a)); a.key(b'p').key(ESC)
        a.type('/p'); ok('while typing, p is a letter', a.st['filter'] == 'p' and a.st['scope'] == 'global', a.st); a.key(ESC)
        a.key(ENTER); was = a.text(); a.key(b'p'); ok('inside a file p does nothing, and is not offered', a.text() == was and not any(k.startswith('p ') for k in a.keys_shown()), a.text())
        a.home().tab('codex').key(b'p'); ok('the page of a tool stays', at(a)[:2] == ('repo', 'codex:') and a.st['items'] > 0, at(a)); a.key(b'p')
        ok('q exits 0', a.finish() == 0); out.update(a.verdicts(tag))
    with session(TMP) as a:  # a folder with nothing of its own: every page is empty
        a.ready().key(b'p'); snapshot(a, 'scope-empty')
        for c in CATEGORIES:
            a.home().goto('cat:' + c); t = a.pane(); a.key(ENTER)
            ok(f'{c}: an empty page says so in full', at(a) == ('repo', 'all:' + c, None) and a.says('Nothing here') and a.says('Your settings for all projects still apply.') and 'None in this project.' in t, (t, a.text()))
            a.keys(DOWN, ENTER, LEFT); ok(f'{c}: Left leaves it', at(a) == ('repo', 'all:', 'cat:' + c), at(a))
        a.finish(); out.update(a.verdicts(tag + ', empty'))
    ok('0 changes under HOME, including .git', fingerprint(home) == before)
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
    for color, env in (('colour', None), ('NO_COLOR', {'NO_COLOR': '1'})):
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env=env) as a:
            a.ready(); most = a.rows()['cat:memory'][1]; a.open('cat:memory'); snapshot(a, f'memory-{color}'); tools = a.all_rows()
            weigh = lambda s: float(s.split()[0]) * (1000 if 'KB' in s else 1)
            sizes = [weigh(s) for _, s, _ in tools.values()]
            ok(f'{color}: one row for each tool, the biggest first, and the first screen gives that one', set(tools) == {'memory:' + t for t in TOOLS} and sizes == sorted(sizes, reverse=True) and most == 'up to ' + list(tools.values())[0][1], (most, tools))
            for t in TOOLS:
                a.goto_first().goto('memory:' + t).key(ENTER); got = a.all_rows(); snapshot(a, f'memory-{t}-{color}')
                items = {i.split(':', 1)[1]: s for i, (_, s, _) in got.items() if not unsized(s)}; order = [weigh(s) for s in items.values()]
                ok(f'{color}: {TOOLS[t]}: each size the command knows is the same', all(items.get(p) == size(b) for p, b in sure[t].items()), (items, sure[t]))
                ok(f'{color}: {TOOLS[t]}: ranked, biggest first, and their sum is what the tool says', order == sorted(order, reverse=True) and abs(sum(order) - weigh(tools['memory:' + t][1])) <= 50 * (len(order) + 1), (order, tools['memory:' + t]))
                servers = [i for i, (_, s, _) in got.items() if unsized(s)]
                ok(f'{color}: {TOOLS[t]}: servers come last, without a size', all(i.startswith('mcp:') for i in servers) and list(got)[len(got) - len(servers):] == servers and (a.says('Size not measured') or not servers or len(got) > rows - 5) and 'mcp:~/projects/app/.mcp.json#home-tool' not in servers, servers)
                a.goto_first(); a.key(ENTER); ok(f'{color}: {TOOLS[t]}: its first row opens', a.st['mode'] == 'reader', a.st['page']); a.keys(LEFT, LEFT)
                a.key(LEFT); a.tab(t); r = a.all_rows()[f'cap:{t}/memory']; a.goto_first().goto(f'cap:{t}/memory').key(ENTER)
                ok(f'{color}: {TOOLS[t]}: its own page says the same', r[1] == tools['memory:' + t][1] and list(a.all_rows()) == list(got), (r, a.text())); a.home().open('cat:memory')
            a.key(b'p'); here = a.all_rows()
            ok(f'{color}: this project lists only the tools it has something for', set(here) == {'memory:claude-code', 'memory:codex', 'memory:pi', 'memory:opencode'}, here)
            for t in here:
                a.goto_first().goto(t).key(ENTER); ok(f'{color}: {t}: and only what is its own', all('~/projects/app/' in i for i in a.all_rows()), a.text()); a.key(LEFT)
            code = a.finish(); n = len(COLOR_SGR.findall(bytes(a.raw)))
            ok(f'{color}: exits 0, and colour is used only when allowed', code == 0 and (n > 0) == (env is None)); ok(f'{color}: 0 banned words', not banned(a), banned(a))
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
                ('mcp:~/.cursor/mcp.json#cursor-web', 'on', ['Cursor Connects to https://<REDACTED>@cursor-web.example.com', 'Env names CURSOR_WEB_KEY'], '~/.cursor/mcp.json#mcpServers'),
                ('mcp:~/.cursor/mcp.json#cursor-tool', 'off', ['[Cursor: off]', 'Connects to npx'], '~/.cursor/mcp.json#mcpServers'),
                ('mcp:~/projects/app/.cursor/mcp.json#cursor-own', 'on · app', ['Scope This project (app)'], '~/projects/app/.cursor/mcp.json#mcpServers'),
                ('mcp:~/.config/opencode/opencode.json#open-tool', 'off', ['[opencode: off]', 'Connects to npx'], '~/.config/opencode/opencode.json#mcp'),
                ('mcp:~/projects/app/opencode.jsonc#open-own', 'on · app', ['opencode Connects to', 'Scope This project (app)'], '~/projects/app/opencode.jsonc'),
                ('mcp:~/.gemini/config/mcp_config.json#gravity-web', 'on', ['Antigravity Connects to https://<REDACTED>@gravity-web.example.com'], '~/.gemini/config/mcp_config.json#mcpServers'),
                ('mcp:~/projects/app/.pi/mcp.json#pi-web', 'off · differs · app', ['Connects to https://<REDACTED>@pi-web.example.com', 'Set up in'], '~/projects/app/.pi/mcp.json#mcpServers'),
                ('mcp:~/.claude.json#claude-own', 'on · app', ['Claude Code Connects to', 'Scope This project (app)', 'Where ~/.claude.json'], None)):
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
    f('projects/app/.cursor/mcp.json', {'mcpServers': {'docs': {'command': 'npx', 'args': ['-y', 'plain-argument'], 'disabled': True}}})
    doc = json.loads(read(os.path.join(home, '.claude.json')))
    doc['projects'][os.path.join(home, 'unrelated')] = {'mcpServers': {'elsewhere': {'command': 'other', 'args': [c('unrelated')]}}}
    f('.claude.json', doc)
    before = fingerprint(home)
    cursor, opencode, own = 'mcp:~/.cursor/mcp.json#', 'mcp:~/.config/opencode/opencode.json#', 'mcp:~/projects/app/.cursor/mcp.json#'
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app) as a:
        a.ready(); ok('the first screen says nothing about it', 'differ' not in a.text() and a.rows()['cat:mcp'][2] is None, a.text())
        a.open('cat:mcp'); snapshot(a, 'differs-list'); got = a.all_rows()
        for id_, want in ((cursor + 'docs', 'on · differs'), (cursor + 'same', 'on'), (cursor + 'web', 'on · differs'), (cursor + 'elsewhere', 'on'), (cursor + 'all', 'on · differs'), (own + 'docs', 'off · differs · app'), (opencode + 'docs', 'on · differs'), (opencode + 'same', 'on'), (opencode + 'web', 'on · differs'), (opencode + 'all', 'off · differs')):
            ok(f'{id_} reads "{want}", without an alarm', got[id_][1] == want and got[id_][2] in (None, 'off'), got[id_])
        for id_, others in ((cursor + 'docs', ['mcp.json, this project · different arguments, status', 'opencode.json, all projects · different arguments']), (cursor + 'same', ['opencode.json, all projects · same setup']), (cursor + 'web', ['opencode.json, all projects · different address']),
                            (opencode + 'all', ['mcp.json, all projects · different program, arguments, address, settings, status']), (own + 'docs', ['mcp.json, all projects · different arguments, status', 'opencode.json, all projects']), (cursor + 'elsewhere', [])):
            t = a.goto_first().goto(id_).pane(); snapshot(a, 'differs-' + re.sub(r'\W+', '-', id_))
            ok(f'{id_} names every other place, and only then', ('Set up in' in t) == bool(others) and all(a.says(o) for o in others) and 'plain-argument' not in t, t)
        a.goto_first().goto(cursor + 'web'); ok('only the hidden part of the address differs, and it stays hidden', a.says('Connects to https://example.org/mcp?token=<REDACTED>'), a.pane())
        a.home().type('/differs').key(ENTER); found = a.all_rows(); ok('search finds them by the word', len(found) >= 7 and cursor + 'docs' in found and cursor + 'same' not in found, found); a.key(ESC)
        a.home().key(b'p').open('cat:mcp').goto(own + 'docs'); ok('this project still tells what differs from the global setup', a.rows()[own + 'docs'][1] == 'off · differs' and a.says('mcp.json, all projects'), a.text())
        ok('q exits 0', a.finish() == 0); ok('0 banned words', not banned(a), banned(a)); out.update(a.verdicts(tag))
    ok('0 changes under HOME', fingerprint(home) == before)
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
                seen[last] = flat(''.join(' ' if x is None else x[0] for x in a.P.g[l['row']][l['nameX']:l['x'] + l['w']])).strip(); a.key(DOWN)
            tool = lambda i: 'codex' if 'codex' in i else 'claude'
            texts = [(tool(i), t) for i, t in seen.items() if i.startswith(('mcp:', 'file:'))]
            ok(f'{where}: every row reads differently', len(texts) == len(set(texts)), seen)
            if names:
                got = sorted(t for i, t in seen.items() if t.split(' ')[0] in ('docs', 'idle')); ok(f'{where}: "docs" names its file where only that tells it apart', got == sorted(names), got)
            return seen
        a.open('cat:mcp'); snapshot(a, 'names-mcp')
        apart('MCP Servers', ['docs on · .claude.json', 'docs on · settings.json', 'docs on · app · .claude.json', 'docs on · app · .mcp.json', 'docs on · app · settings.json', 'docs on', 'docs on · app', 'idle off · app'])
        a.home().open('cat:memory', 'memory:claude-code'); apart('Chat Memory, Claude Code')
        a.home().open('cat:files'); seen = apart('Config Files'); ok('Config Files: paths are whole', not any('…' in t for t in seen.values()), seen)
        a.home().type('/docs').key(ENTER); apart('Search'); snapshot(a, 'names-search'); a.key(ESC)
        a.home().type('/browser-dev').key(ENTER); seen = apart('a long name'); ok('a long name: both files can be read in full beside it', all(a.goto_first().goto(i) and a.says(f) for i, f in ((i, i.split(':', 1)[1].split('#')[0]) for i in seen)), seen); a.key(ESC)
        a.home().key(b'p').open('cat:mcp'); apart('this project, MCP Servers', ['docs on · .claude.json', 'docs on · .mcp.json', 'docs on · settings.json', 'docs on', 'idle off'])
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
        ok('a plugin that does not say is not called off, and one that says so is', quiet[1].startswith('on or off not stated') and quiet[2] is None and off[1].startswith('off') and off[2] == 'off', (quiet, off))
        a.goto_first().goto('plugin:pi:herdr-state.ts'); ok('an extension of a removed app is a leftover, and says whose', a.st['list'] and a.rows()[a.st['sel']][2] == 'attention' and a.says('Added by herdr') and a.says('herdr is not installed anymore'), a.text())
        a.home().goto('find:hook:herdr'); ok('it counts with what else that app left', a.rows()['find:hook:herdr'][0] == '3 leftover items from herdr' and a.says('herdr-state.ts'), a.text())
        a.home().tab('pi'); got = a.all_rows(); ok('pi has no hooks, but extensions', 'cap:pi/hooks' not in got and got['cap:pi/plugins'][0] == 'Extensions' and got['cap:pi/plugins'][1].startswith('5 on'), got)
        a.goto_first().open('cap:pi/instructions', 'file:~/.pi/agent/AGENTS.md'); ok('its own instructions open without their secret', a.st['mode'] == 'reader' and 'password: <REDACTED>' in a.text(), a.text()); a.key(LEFT)
        a.tab('opencode').open('cap:opencode/instructions').goto('file:~/.claude/CLAUDE.md'); ok('opencode reads the file of Claude Code, and says whose it is', a.says('Claude Code'), a.text() + str(a.all_rows()))
        a.tab('codex').open('cap:codex/skills'); ok('Codex is not said to have a skill it was told to turn off', a.all_rows()['skill:~/.agents/skills/auto-one'][1] == 'off', a.text()); a.goto('skill:~/.agents/skills/auto-one')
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
        ('broken shortcut', ['find:shortcut'], ['Delete 1 broken shortcut', '~/.claude/skills/ghost', 'Claude Code, opencode'], lambda: not os.path.lexists(f'{skills}/ghost'), True, False),
        ('broken shortcut, from its tool', ['tab:claude-code', 'cap:claude-code/skills'], ['Delete 1 broken shortcut', '~/.claude/skills/ghost'], lambda: not os.path.lexists(f'{skills}/ghost'), False, False),
        ('leftover script', ['cat:hooks', 'hook:codex:script:plain.sh'], ['Delete 1 leftover script', '~/.codex/plain.sh', 'No Codex setting uses this'], lambda: not os.path.exists(at('.codex/plain.sh')) and os.path.exists(at('.codex/herdr-helper.sh')), True, True),
    ] + ([] if takt else [('hook of a removed app', ['find:hook:takt'], ['Delete 1 leftover script', '~/.codex/takt-notify.sh'], lambda: not os.path.exists(at('.codex/takt-notify.sh')), True, True)])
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
            a.type('jkhlgGbvp123?furnt/').keys(SPACE, TAB, BACKTAB, RIGHT)
            ok(f'{name}: no other key does anything', a.text() == shown)
            for close in (ESC, LEFT, BKSP):
                a.key(close); back = a.text() == was; a.key(b'f')
                ok(f'{name}: {close!r} cancels, back to the same screen', back and a.text() == shown, was)
            a.key(ESC)
        page_of(*FOLDERS); a.key(b'f\r')
        ok('Enter that arrives together with f, before the preview was seen, applies nothing', a.st['page'] == 'change:preview'); a.key(ESC)
        for path in (['find:secret'], ['find:changes'], ['find:hook:Acme Helper'], ['cat:skills'], ['cat:skills', 'skill:~/.agents/skills/demo'], ['cat:plugins', 'plugin:codex:codexoff']):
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
            do(ESC); ok(f'{name}: and can be cancelled', applied() and a.st['mode'] == 'two')
            do(b'u', ENTER); ok(f'{name}: undone on disk to the last byte, no copy left', contents(home) == original and 'Everything is back as it was' in a.pane() and 'undo copy was deleted' in a.pane(), a.text())
            do(ESC).ready(); page_of(*path); do(b'f', ENTER); done = applied(); do(b'u')  # and again, with the one key
            ok(f'{name}: u on the result undoes it with one key', done and contents(home) == original and 'Undone.' in a.pane(), a.text())
            do(ENTER); a.ready(); ok(f'{name}: the same row is back and selected', a.st['sel'] == sel, (sel, a.st['sel']))
        ok('nothing is left to undo', do(b'u').st['mode'] == 'two' and 'u undo' not in a.keys_shown()); ok('codex was not started', codex_calls() == calls)
        end('apply and undo')

    with session() as a:  # two changes, undone in turn; then edits made elsewhere
        a.ready(); page_of(*LINK); do(b'f', ENTER, ENTER); page_of(*LINK[:2], 'skill:~/.agents/skills/manual-0'); do(b'f', ENTER, ENTER); both = linked('demo') and linked('manual-0')
        do(b'u', ENTER, ENTER); half = linked('demo') and not os.path.lexists(f'{skills}/manual-0')
        do(b'u', ENTER, ENTER); ok('two changes are undone one by one, latest first', both and half and contents(home) == original)
        page_of(*FOLDERS); do(b'f', ENTER); write(config, read(config) + '# added by hand\n'); do(b'u'); t = a.pane()
        ok('u warns when the file was edited since, instead of undoing', a.st['page'] == 'change:preview' and '~/.codex/config.toml was edited after this change' in t and 'added by hand' in read(config), a.text())
        do(ENTER, ESC); ok('and does it once confirmed', contents(home) == original)
        page_of(*FOLDERS); do(b'f'); write(config, read(config).replace('/no/such/folder/one', home)); mine = read(config)
        do(ENTER); ok('files that changed under an open preview are shown again, not written', a.st['page'] == 'change:preview' and 'the preview was updated' in a.pane() and 'Remove 1 deleted folder' in a.pane() and 'cannot be fixed' not in a.pane() and read(config) == mine, a.text())
        do(ESC); write(config, mine.replace(home, '/no/such/folder/one')); page_of('find:shortcut'); os.chmod(skills, 0o555)
        do(b'f', ENTER); t = a.pane(); os.chmod(skills, 0o755)
        ok('a change that fails says so and leaves nothing behind', 'Nothing was changed' in t and 'could not write' in t and not os.path.exists(backups) and contents(home) == original, a.text())
        do(ESC); end('edits made elsewhere')

    # something else writes while a preview is open, or between a change and its undo
    demo, asks = f'{skills}/demo', lambda: a.st['page'] == 'change:preview' and 'the preview was updated' in a.pane()
    kept = lambda: len(os.listdir(backups)) == 1 if os.path.isdir(backups) else False
    with session() as a:
        a.ready(); page_of(*LINK); do(b'f', ENTER, ENTER, b'u'); os.unlink(demo); write(f'{demo}/SKILL.md', 'mine'); do(ENTER); t = a.pane()
        ok('race: a folder put in place of the shortcut stops the undo and is shown', asks() and '~/.claude/skills/demo was edited after this change' in t and read(f'{demo}/SKILL.md') == 'mine' and kept(), a.text())
        do(ESC); shutil.rmtree(demo); os.symlink('../../.agents/skills/manual-2', demo)
        do(b'u'); ok('race: a shortcut that now leads elsewhere is a reason to ask', '~/.claude/skills/demo was edited after this change' in a.pane() and os.path.islink(demo), a.text())
        do(ENTER); ok('race: and is removed once confirmed', 'Undone.' in a.pane() and not os.path.lexists(demo) and contents(home) == original, a.text())

        page_of(*FOLDERS); do(b'f', ENTER, ENTER, b'u'); write(config, read(config) + '# new work\n'); do(ENTER)
        ok('later: an edit made while the undo preview is open stops it', asks() and 'config.toml was edited after this change' in a.pane() and '# new work' in read(config) and kept(), a.text())
        do(ENTER); ok('later: confirming what is now shown undoes it', 'Undone.' in a.pane() and contents(home) == original, a.text())
        page_of(*FOLDERS); do(b'f', ENTER); os.chmod(config, 0o600); do(b'u')
        ok('mode: changed permissions are a reason to ask', a.st['page'] == 'change:preview' and 'permissions' in a.pane() and os.stat(config).st_mode & 0o777 == 0o600 and kept(), a.text())
        do(ENTER); ok('mode: put back once confirmed', contents(home) == original)

        page_of(*LINK); do(b'f', ENTER); os.chmod(skills, 0o555)
        for how, ks in (('at once', [b'u']), ('later', [ESC, b'u', ENTER])):
            do(*ks); t = a.pane(); ok(f'deny: an undo {how} that cannot remove the shortcut says so and keeps the copy', 'Could not undo everything' in t and 'press u to try again' in t and 'Everything is back' not in t and os.path.islink(demo) and kept(), a.text())
        os.chmod(skills, 0o755); do(ESC, b'u', ENTER); ok('deny: trying again works', 'Undone.' in a.pane() and contents(home) == original, a.text())

        # A folder that cannot be opened hides what is in it. Look at the disk only once it is open again.
        for how, first, ks in (('at once', [], [b'u']), ('later', [ESC], [b'u']), ('from an open preview', [ESC, b'u'], [ENTER])):
            page_of(*LINK); do(b'f', ENTER, *first)
            try:
                os.chmod(skills, 0); do(*ks); t = a.pane(); full = a.text(); copy = kept(); again = do(ESC, b'u').pane()
            finally:
                os.chmod(skills, 0o755)
            ok(f'locked: an undo {how} in a folder it cannot open says so', all('Could not undo everything' in x and 'press u to try again' in x and not re.search(r'Undone\.|was deleted|missing or damaged|was edited', x) for x in (t, again)), full)
            ok(f'locked: an undo {how} keeps the shortcut and the copy', copy and kept() and os.path.islink(demo), full)
            do(ESC, b'u', ENTER); ok(f'locked: after an undo {how}, trying again works and deletes the copy', 'Undone.' in a.pane() and contents(home) == original and not os.path.exists(backups), a.text())

        for how in ('before u', 'after u'):
            page_of(*FOLDERS); do(b'f', ENTER); applied_config = read(config)
            if how == 'after u':
                do(ESC, b'u')
            shutil.rmtree(os.path.join(backups, os.listdir(backups)[0], 'data')); do(ENTER if how == 'after u' else b'u'); t = a.pane()
            ok(f'missingcopy, {how}: it says the copy is unusable and promises nothing', 'is missing or damaged' in t and 'cannot be undone here' in t and not re.search(r'safe|try again|Undone\.', t) and 'Enter apply' not in a.keys_shown() and read(config) == applied_config, a.text())
            do(ESC); ok(f'missingcopy, {how}: u is no longer offered', 'u undo' not in a.keys_shown())
            shutil.rmtree(backups); write(config, original[config][1].decode()); page_of('find:shortcut'); do(b'f', ENTER, b'u', ESC)  # reads everything again

        page_of(*PLUGIN); do(b'f'); listed = 'offplugin@market' in a.pane()
        installed = write(at('.claude/plugins/installed_plugins.json'), json.dumps({'plugins': {'offplugin@market': [{'version': '1'}]}})); held = read(settings)
        do(ENTER); t = a.pane(); ok('newinstall: a plugin installed meanwhile stays in the settings', listed and asks() and 'Nothing here can be fixed automatically' in t and 'Enter apply' not in a.keys_shown() and read(settings) == held and not os.path.exists(backups), a.text())
        do(ENTER, b'y'); ok('newinstall: and cannot be confirmed any more', read(settings) == held and not os.path.exists(backups)); do(ESC); shutil.rmtree(os.path.dirname(installed))

        write(config, '[projects."/no/such/folder/one"]\ntrust_level = "trusted"\n'); page_of('find:shortcut'); do(b'f', ENTER, b'u', ESC)
        page_of(*FOLDERS); do(b'f'); calm = 'private values' not in a.pane()
        write(config, read(config) + f'[mcp_servers.demo.env]\nDEMO_API_KEY = "{secrets["toml env"]}"\n'); held = read(config)
        do(ENTER); ok('private: a key added meanwhile is warned about before anything is copied', calm and asks() and 'config.toml holds private values' in a.pane() and read(config) == held and not os.path.exists(backups), a.text())
        do(ENTER); ok('private: confirming the warning applies it', '/no/such' not in read(config) and 'undo copy holds private values' in a.pane())
        do(b'u'); ok('private: and undo deletes the copy', read(config) == held and not os.path.exists(backups)); write(config, original[config][1].decode())
        end('writes from elsewhere')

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
    before, app = fingerprint(home), at('projects/app')
    want = {  # row: (what it says, what it must not say)
        ('skills', 'skill:~/.agents/skills/guide'): (['Helps with guides. DEMO_API_KEY=<REDACTED>', 'Starts when you ask or the AI decides', 'Where ~/.agents/skills/guide', 'In SKILL.md', '5 Guide title', 'api_key=<REDACTED>'], ['not a heading', 'Scope']),
        ('skills', 'skill:~/.agents/skills/long'): (['5 Long title', '396+ lines', 'Long file: only its first 400 lines are covered here.'], ['After the cut']),
        ('mcp', 'mcp:~/.claude.json#home-tool'): (['Connects to run', 'Env names HOME_TOOL_KEY, PLAIN', 'Set up in', '.mcp.json, this project · different program, arguments, settings, status'], ['Scope']),
        ('mcp', 'mcp:~/projects/app/opencode.jsonc#own'): (['Connects to https://<REDACTED>@example.com', 'Scope This project (app)'], ['Set up in']),
        ('files', 'file:~/.claude/settings.json'): (['2 keys in plain text', 'OPENCODE_API_KEY, SOME_TOKEN.', 'Length 75 lines, 15 private values hidden', 'In settings.json', '7 env', '3 entries', 'Move these keys to a password manager.'], ['Scope']),
        ('files', 'file:~/.codex/config.toml'): (['Deleted folders it remembers', '/no/such/folder/one', 'more', 'mcp_servers', '2 entries'], ['Scope']),
        ('hooks', 'hook:claude-code:SessionStart'): (['Event SessionStart', 'Script ~/.claude/start-hook.sh', 'In start-hook.sh', '5 say_hello', '8 later'], ['Scope', 'leftover']),
        ('hooks', 'hook:codex:script:plain.sh'): (['Runs no setting uses it', 'In plain.sh', '2 export PLAIN_TOKEN=<REDACTED>'], ['Scope']),
        ('plugins', 'plugin:pi:tidy.ts'): (['Where ~/.pi/agent/extensions/tidy.ts', 'In tidy.ts', '3 tidyNotes'], ['Scope']),
        ('memory', 'memory:codex'): (['AGENTS.md', 'MCP servers 3, not measured'], []),
    }
    for name, env, told in (('one cell', None, 1), ('two cells', None, 2), ('NO_COLOR', {'NO_COLOR': '1'}, 1)):
        t_ = name + ': '
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env=env, ambiguous=told) as a:
            a.ready()
            for (cat, id_), (says, not_) in want.items():
                a.home().open('cat:' + cat).goto(id_); t = a.pane(); snapshot(a, f'inspector-{name.replace(" ", "-")}-' + re.sub(r'\W+', '-', id_))
                ok(f'{t_}{id_} says what matters', all(a.says(x) for x in says), ([x for x in says if not a.says(x)], t))
                ok(f'{t_}{id_} leaves out what goes without saying', not any(x in t for x in not_) and not re.search(r'All projects \(global\)|\b0 (?:values|private|keys)|Nothing needed|Press |\bNone\b', t), t)
            a.home().open('cat:files').goto('file:~/.claude/CLAUDE.md').key(ENTER); ok(t_ + 'a file opens with line numbers and hidden values', a.st['mode'] == 'reader' and re.search(r'\b3 +password: <REDACTED>', a.text()) and a.says('3 private values hidden'), a.text())
            ok(t_ + 'and the frame says where it is', 'Line 1 of 86' in a.P.row_text(rows - 2), a.P.row_text(rows - 2)); a.keys(DOWN, DOWN); ok(t_ + 'the arrows scroll it', 'Line 3 of 86' in a.P.row_text(rows - 2), a.P.row_text(rows - 2))
            was = a.text(); a.type('p/fuv '); ok(t_ + 'keys of the list below do nothing there', a.text() == was, a.text())
            a.home().goto('find:secret:SOME_TOKEN').key(ENTER); ok(t_ + 'a finding opens its file at the key', a.st['page'] == 'file:~/.claude/settings.json#env:SOME_TOKEN' and '"SOME_TOKEN": "<REDACTED>"' in a.text() and a.says('Only the "env" part is shown.'), a.text())
            code, raw = a.finish(), bytes(a.raw)
            ok(t_ + 'q exits 0, and colour is used only when allowed', code == 0 and bool(COLOR_SGR.search(raw)) == (env is None)); ok(t_ + '0 banned words', not banned(a), banned(a))
            out.update(a.verdicts(f'{tag}, {name}'))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def key_help(cols, rows):
    """? opens every key and mark over the page, ? Esc and Left close it, and while searching ? is a character."""
    tag = f'key help {cols}x{rows}'; out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-help-{cols}-{rows}'))
    before = fingerprint(home)
    WORDS = ['Move, or scroll a file', 'Open a list, or read a file', 'Back to the page before', 'Close, clear the search, or go back', 'Next tool. Shift+Tab goes to the one before', 'Only this project, or all of this Mac', 'Search the list you are in', 'Preview a fix. Nothing changes until you confirm', 'Undo the last fix', 'Next theme, saved for next time', 'Refresh, and ask Codex', 'Close this', 'Quit', 'On', 'Off', 'Worth a look', 'Key in plain text']
    for name, env, told in (('one cell', None, 1), ('two cells', {'MAMEMOP_ICONS': 'nerd'}, 2), ('NO_COLOR', {'NO_COLOR': '1'}, 1), ('outside UTF-8', {'LC_ALL': 'C'}, None)):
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
            over('the first screen'); a.open('cat:skills').key(DOWN); over('a list'); a.key(ENTER); over('a file'); a.key(LEFT)
            a.type('/man'); a.key(b'?'); ok(t_ + 'while searching, ? is typed', a.st['typing'] and a.st['filter'] == 'man?' and a.st['mode'] == 'two', a.st); a.keys(BKSP, ENTER); over('a finished search'); a.key(ESC)
            a.home().tab('codex'); over('the page of a tool')
            a.key(b'?'); snapshot(a, 'help-' + name.replace(' ', '-')); t = a.pane(); nerd = a.st['set'] == 'nerd'; ok(t_ + 'it says how to get the other icons', ('--icons plain' in t) == nerd and ('--icons nerd' in t) == (a.st['set'] == 'plain'), t)
            code, raw = a.finish(), bytes(a.raw); ok(t_ + 'q quits from the help', code == 0); ok(t_ + 'colour only when allowed', bool(COLOR_SGR.search(raw)) == ('NO_COLOR' not in (env or {}))); ok(t_ + '0 banned words', not banned(a), banned(a))
            out.update(a.verdicts(f'{tag}, {name}'))
    with App(*MIN_SIZE, home=home, tmpdir=tmp, secrets=secrets) as a:
        a.ready().key(b'?'); ok('it is whole in the smallest window too', all(k in a.pane() for k in WORDS), a.text()); a.finish(); out.update(a.verdicts(f'{tag}, {MIN_SIZE[0]}x{MIN_SIZE[1]}'))
    ok('0 changes under HOME', fingerprint(home) == before)
    return out, {}, {}


def themes(cols, rows):
    """t goes through the 10 themes in the same layout and saves each, --theme and MAMEMOP_THEME only pick one, and nothing else is ever written."""
    tag, names = f'themes {cols}x{rows}', list(PALETTES); out, ok = checks(tag)
    home, tmp, secrets = build_mock(os.path.join(TMP, f'mock-themes-{cols}-{rows}'))
    app, saved, before = os.path.join(home, 'projects/app'), os.path.join(home, '.config/mamemop/theme'), fingerprint(home)
    utf = {'LC_ALL': 'en_US.UTF-8'}
    session = lambda env=None, args=(), told=1, **more: App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env={**utf, **(env or {})}, args=args, ambiguous=told, **more)

    def starts(name, want, **how):
        with session(**how) as a:
            a.ready().keys(DOWN, ENTER, LEFT, b'?', b'?'); got = a.st['theme']; code = a.finish()
            ok(f'{name} starts in {want}', got == want and code == 0, (got, code)); out.update(a.verdicts(f'{tag}, {name}'))
    for t in names:
        starts(f'--theme {t}', t, args=['--theme', t], env={'MAMEMOP_THEME': 'berry' if t != 'berry' else 'sand', **({'TERM': 'xterm'} if names.index(t) % 2 else {})}, told=2)
    for old in ('retro', 'pastel', 'toy'):
        starts(f'the older name {old}', 'bean', args=['--theme', old])
    starts('MAMEMOP_THEME=honey', 'honey', env={'MAMEMOP_THEME': 'honey'})
    starts('MAMEMOP_THEME=constructor', 'bean', env={'MAMEMOP_THEME': 'constructor'})
    starts('mamemop --theme peach, without a command', 'peach', args=['--theme', 'peach'], command=())
    starts('nothing asked for', 'bean')
    ok('starting in any theme and moving around changes nothing under HOME', fingerprint(home) == before)

    for name, env, told in (('one cell', None, 1), ('two cells, Nerd Font', {'MAMEMOP_ICONS': 'nerd'}, 2), ('16 colours', {'TERM': 'xterm'}, 1), ('NO_COLOR', {'NO_COLOR': '1'}, 1), ('outside UTF-8', {'LC_ALL': 'C'}, None)):
        t_, config = name + ': ', os.path.join(TMP, f'config-{cols}-{re.sub("[ ,]+", "-", name)}')
        with session({**(env or {}), 'XDG_CONFIG_HOME': config}, told=told) as a:
            a.ready(); colour = 'NO_COLOR' not in (env or {}); shape = lambda: {k: v for k, v in a.st.items() if k not in ('f', 'theme', 'said', 'paint')}

            def cycle(where):
                """t, 10 times: every theme once, in the same places, named in the row of the tabs, and back to the same screen."""
                was, start, spot = a.text(), a.st['theme'], shape(); lines = was.split('\n'); seen, same, held, named = [], [], [], []
                for _ in names:
                    a.key(b't'); now = a.st['theme']; seen.append(now); n = names.index(now) + 1; row = a.P.row_text(1)
                    same.append(shape() == spot and (where == 'the help' or [l for i, l in enumerate(a.text().split('\n')) if i != 1] == [l for i, l in enumerate(lines) if i != 1]))
                    held.append(read(os.path.join(config, 'mamemop/theme')) == now + '\n'); named.append(row.endswith(f'Theme: {now} ({n} of 10)' if colour else f'Theme: {now} (colors are off)'))
                    snapshot(a, f'theme-{now}-{where.replace(" ", "-")}-{re.sub("[ ,]+", "-", name)}')
                ok(f'{t_}{where}: t goes through all 10 themes', seen == [names[(names.index(start) + i) % 10] for i in range(1, 11)], seen)
                ok(f'{t_}{where}: in the very same layout', all(same), a.st); ok(f'{t_}{where}: each one is saved at once', all(held), held)
                ok(f'{t_}{where}: and says its name at the end of the row of the tabs', all(named), a.P.row_text(1))
            ok(t_ + 'nothing is saved before t', not os.path.exists(config))
            cycle('the first screen'); a.key(DOWN); ok(t_ + 'the next key takes the name away', a.st['said'] is None and 'Theme:' not in a.text(), a.P.row_text(1))
            a.open('cat:skills'); cycle('a list'); a.key(ENTER); cycle('a file'); a.key(b'?'); cycle('the help'); a.keys(ESC, LEFT); ok(t_ + 't is offered in the footer only where it changes something', ('t theme' in a.keys_shown()) == colour, a.keys_shown())
            a.type('/t'); ok(t_ + 'while searching, t is typed', a.st['theme'] == 'bean' and a.st['filter'] == 't' and a.st['typing'], a.st); a.key(ESC)
            a.home().open('cat:files').goto('file:~/.codex/config.toml').key(b'f').key(b't'); ok(t_ + 'over a fix preview, t does nothing', a.st['theme'] == 'bean' and a.st['page'] == 'change:preview', a.st)
            a.keys(ESC, b't'); code, raw = a.finish(), bytes(a.raw)
            ok(t_ + 'q exits 0, and the theme is all that was saved', code == 0 and {os.path.relpath(os.path.join(d, f), config): read(os.path.join(d, f)) for d, _, fs in os.walk(config) for f in fs} == {'mamemop/theme': 'berry\n'}); ok(t_ + 'colour only when allowed', bool(COLOR_SGR.search(raw)) == colour)
            out.update(a.verdicts(f'{tag}, {name}'))
        with session({'XDG_CONFIG_HOME': config}, told=told) as a:
            a.ready(); ok(t_ + 'the next start uses it', a.st['theme'] == 'berry', a.st['theme']); a.finish()
        if name == 'one cell':
            starts('--theme over the saved one', 'sand', env={'XDG_CONFIG_HOME': config}, args=['--theme=sand']); starts('MAMEMOP_THEME over the saved one', 'citrus', env={'XDG_CONFIG_HOME': config, 'MAMEMOP_THEME': 'citrus'})
    old = os.path.join(TMP, f'config-old-{cols}'); write(os.path.join(old, 'mamemop/theme'), 'retro\n')
    with session({'XDG_CONFIG_HOME': old}) as a:
        a.ready().key(DOWN); first, held = a.st['theme'], read(os.path.join(old, 'mamemop/theme')); a.key(b't'); a.finish()
        ok('a saved name of the older themes starts in bean, and the file is left alone until t', (first, held, read(os.path.join(old, 'mamemop/theme'))) == ('bean', 'retro\n', 'berry\n'), (first, held))
    ok('0 changes under HOME while XDG_CONFIG_HOME is elsewhere', fingerprint(home) == before)
    locked = os.path.join(TMP, f'locked-{cols}'); os.makedirs(locked, 0o555)
    with session({'XDG_CONFIG_HOME': locked}) as a:
        a.ready().keys(b't', b't'); got = a.st['theme']; code = a.finish(); ok('where nothing can be saved, t still works and says nothing', got == 'citrus' and code == 0 and not os.listdir(locked) and b'EACCES' not in a.raw, got)
    for want in ('berry', 'citrus'):  # XDG_CONFIG_HOME must be absolute, or it does not count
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
            a.ready(); first = a.st['set'], [(l['id'], l['row'], l['nameX']) for l in a.st['list']], a.st['frames']; a.open('cat:hooks').keys(ENTER, LEFT, LEFT, TAB, TAB); a.finish()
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
        'claude-code': (['Model opus[1m]', 'Starting mode acceptEdits', 'Sandbox not set here', 'Written in ~/.claude/settings.json'], ['Instructions CLAUDE.md · 10 bytes', 'Rule files 2', 'Skills 1 on', 'Helper agents reviewer.md', 'Hooks 1', 'MCP servers 1 on', 'Plugins 1 on, 1 off', 'Commands old.md', 'Chat memory', 'Settings files 3'], ['Output styles', 'Themes'], []),
        'codex': (['Model gpt-6', 'Reasoning high', 'Approvals not set here', 'Sandbox custom value set', 'Written in ~/.codex/config.toml'], ['Instructions', 'Helper agents reviewer.toml', 'MCP servers 1 on', 'Chat memory', 'Settings files 1'], ['Skills', 'Hooks', 'Plugins'], []),
        'antigravity': (['Model Gemini Pro (High)', 'Starting mode plan', 'Sandbox true', 'Theme custom value set', 'Written in ~/.gemini/antigravity-cli/settings.json'], ['Instructions', 'Chat memory', 'Settings files 2'], ['Rule files', 'Skills', 'Helper agents', 'MCP servers', 'Plugins', 'Themes'], ['Hooks']),
        'pi': (['Provider example', 'Model custom value set', 'Thinking high', 'Theme not set here', 'Written in ~/.pi/agent/settings.json'], ['Instructions', 'Extensions 4 on', 'Prompt templates review.md', 'Chat memory', 'Settings files 1'], ['Skills', 'MCP servers', 'Themes'], []),
        'opencode': (['Model from an environment variable', 'Starting agent build', 'Theme tokyonight', 'Written in ~/.config/opencode/opencode.json', '~/.config/opencode/cli.json'], ['Instructions', 'Skills 1 on', 'Helper agents', 'Commands', 'Chat memory', 'Settings files 2'], ['MCP servers', 'Plugins', 'Themes'], []),
    }
    looks = [('one cell', {}, 1), ('two cells', {'MAMEMOP_THEME': 'strawberry', 'MAMEMOP_ICONS': 'nerd'}, 2), ('NO_COLOR', {'NO_COLOR': '1'}, 1), ('16 colours', {'TERM': 'xterm', 'MAMEMOP_THEME': 'arcade'}, 1), ('outside UTF-8', {'LC_ALL': 'C'}, None)]
    for name, env, told in looks:
        t_, ascii_ = name + ': ', name == 'outside UTF-8'
        with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, env=env, ambiguous=told) as a:
            a.ready()
            for tool, (settings, done, todo, unsure) in want.items():
                a.home().tab(tool); snapshot(a, f'overview-{tool}-{name.replace(" ", "-")}')
                ok(f'{t_}{tool}: its settings, as the files have them', a.st['sel'] == 'set:key' and all(a.says(s) for s in settings), a.pane())
                got = a.all_rows(); texts = [f'{n} {s}'.strip() for i, (n, s, _) in got.items() if i != 'set:key']; seen = '\n'.join(t for t, (p, _) in a.screens.items() if p == f'{tool}:')
                ok(f'{t_}{tool}: what is set up, then what is not, in one order', len(texts) == len(done) + len(todo) + len(unsure) and all(t.replace(',', ' ·', 1).startswith(w) or t.startswith(w.replace(' ·', ',')) or t.startswith(w) for t, w in zip(texts, [*done, *unsure, *todo])), texts)
                ok(f'{t_}{tool}: under their headings', 'Set up ' in seen and N in seen and ('Could not check' in seen) == bool(unsure), seen[-900:])
                for i, id_ in enumerate(list(got)[1:]):
                    a.goto(id_); what = list(got)[1 + i]
                    if i < len(done):
                        ok(f'{t_}{what}: Enter opens or reads what is there', {'Enter open', 'Enter read'} & set(a.keys_shown()), a.keys_shown()); a.key(ENTER)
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
            ok(f'{t_}in a project: the settings of its own files', got['set:key'][1] == 'sonnet, plan' and a.says('Model sonnet') and a.says('Starting mode plan'), a.pane())
            ok(f'{t_}in a project: what is set up everywhere is not called missing', 'Not set up in this project' in seen and got['cap:claude-code/rules'][1] == 'set for all projects' and 'cap:claude-code/themes' not in got, got)
            a.key(b'p').key(b'/').type('style').key(ENTER); ok(f'{t_}/ finds a row of the page', a.st['sel'] == 'cap:claude-code/styles' and a.st['items'] == 1, a.text()); a.key(ESC)
            code, raw = a.finish(), bytes(a.raw); ok(t_ + 'q exits 0, and colour is used only when allowed', code == 0 and bool(COLOR_SGR.search(raw)) == (name != 'NO_COLOR')); ok(t_ + '0 banned words', not banned(a), banned(a))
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
                    if 'Enter open' in a.keys_shown():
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
                got = [n_ for i, (n_, _, _) in a.all_rows().items() if i.startswith('find:broken:')]; ok('files that cannot be read are worth a look', len(got) >= 5 and all("can't be read" in g for g in got), got)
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
            a.goto_first().goto(kind)
            while a.st['sel'].startswith(kind) and a.st['sel'] != last:
                last = a.st['sel']; l = next(l for l in a.st['list'] if l['on']); got.append(''.join(' ' if x is None else x[0] for x in a.P.g[l['row']][l['nameX']:l['x'] + l['w']]).split('  ')[0].strip()); a.key(DOWN)
            return got
        named = lambda got, keys_: len(got) == len(keys_) and all(g.startswith(k) for g, k in zip(got, keys_))
        got = shown('find:secret:'); ok('each plaintext key has a row that names it, whole', named(got, keys + project_keys), got)
        got = shown('find:shortcut:'); ok('each broken shortcut has a row that names it', sorted(got) == sorted(f'Broken skill shortcut: {n}' for n in names), got)
        for name, title in ((keys[1], f'{keys[1]} is plaintext in settings.json'), (names[1], f'Broken skill shortcut: {names[1]}')):
            a.type('/' + name.lower()).key(ENTER); ok(f'search finds the finding for {name}', a.st['sel'].startswith('find:') and a.rows()[a.st['sel']][0] == title, a.text()); a.key(ESC)
        a.key(b'p'); got = shown('find:secret:'); ok('in the project only its own', named(got, project_keys), got)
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
        ok('the first screen does not say all is tidy', not a.says('All tidy!') and not a.says('Everything looks sparkly.') and 'all tidy' not in t and '1 key' in a.P.row_text(0), t)
        got = {i: r for i, r in a.all_rows().items() if i.startswith('find:')}
        ok('All lists the key, and only that', len(got) == 1 and next(iter(got)).startswith(found) and next(iter(got.values())) == ('DOCS_API_KEY is plaintext in config.toml', 'Codex', 'secret'), got)
        if not got:
            a.finish(); return out, {}, {}
        t = a.goto(found).pane(); snapshot(a, 'codex-key-finding')
        ok('beside it: the tool, the file, the server and what to do', t.lstrip().startswith('Codex') and all(a.says(x) for x in ('DOCS_API_KEY in plain text', '~/.codex/config.toml', 'mcp_servers.docs.env', 'environment variable')), t)
        a.key(ENTER); ok('Enter opens the file, with the value hidden', a.st['mode'] == 'reader' and 'DOCS_API_KEY = "<REDACTED>"' in a.text(), a.text())
        a.home().tab('codex'); row = a.all_rows()['cap:codex/files']; ok('the Codex tab is marked, and so are its files', '! Codex' in re.sub(r'\s+', ' ', a.P.row_text(1)) and row[1:] == ('1 1 key', 'secret'), (a.P.row_text(1), row))
        t = a.goto('cap:codex/files').pane(); snapshot(a, 'codex-key-tab'); ok('the Codex tab names the key', 'DOCS_API_KEY in plain text' in t, t)
        a.key(ENTER).goto('file:~/.codex/config.toml'); ok('and so does the file in its list', a.says('DOCS_API_KEY in plain text'), a.text())
        a.home().key(b'p'); ok('it is not a key of the project', not any(i.startswith('find:') for i in a.all_rows()), a.text())
        ok('q exits 0', a.finish() == 0); out.update(a.verdicts(tag))
    ok('0 changes under HOME', fingerprint(home) == before)
    write(config, read(config) + server('search', secrets['search']))
    write(os.path.join(app, '.mcp.json'), json.dumps({'mcpServers': {'web': {'command': 'npx', 'env': {'PROJECT_TOKEN': secrets['project']}}}}))
    with App(cols, rows, home=home, tmpdir=tmp, secrets=secrets, cwd=app, ambiguous=1) as a:
        a.ready(); got = [r[0] for i, r in a.all_rows().items() if i.startswith('find:secret:')]
        ok('the same key of two servers is told apart', got == ['DOCS_API_KEY (docs) is plaintext in config.toml', 'DOCS_API_KEY (search) is plaintext in config.toml', 'PROJECT_TOKEN is plaintext in .mcp.json'], got)
        a.key(b'p'); got = [i for i in a.all_rows() if i.startswith('find:secret:')]; ok('in the project only its own', len(got) == 1 and got[0].startswith('find:secret:PROJECT_TOKEN'), got)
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
console.log(JSON.stringify({ strings: [...strings], short: [...titles, ...Object.values(T.CAPABILITY).map(c => c.name)], commands: [...strings].flatMap(s => s.match(/mamemop (?!crashed)[a-z]+/g) || []) }))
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
    for fn in ('tui.mjs', 'tui-loader.mjs', 'tui-copy.mjs', 'redact.mjs', 'mcp.mjs', 'tui-input.mjs', 'tui-preview.mjs', 'tui-theme.mjs', 'capabilities.mjs'):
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
    out[f'codex was never started by any launch or walk ({calls} calls' + (f', {expected} from the explicit r-refresh test' if expected else '') + ')'] = calls == expected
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
    check('tui --help prints help and exits 0', r.returncode == 0 and b'mamemop tui' in r.stdout and not re.search(rb'MAMEMOP_(?!THEME|ICONS)|--explain|--width|crash|\x1b', r.stdout))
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
    see = lambda a: a.home().open('cat:skills').goto('skill:~/.agents/skills/manual-0').pane()
    with session() as a:
        a.ready(); t = see(a); check('a cached Codex answer is shown without starting codex', loaded in t and codex_calls() == n0, t); a.finish()
    old = time.time() - 25 * 3600
    os.utime(cache, (old, old))
    with session() as a:
        a.ready(); t = see(a); check('an answer older than 24 hours is not used, and codex is still not started', loaded not in t and 'only when you ask' in t and codex_calls() == n0, t)
        a.key(b'r'); a.wait(lambda: a.st['ready'], what='refresh'); a.check_frame()
        check('r starts codex exactly once, keeps the page and the row, and its answer is there', codex_calls() == n0 + 1 and a.st['page'] == 'all:skills' and a.st['sel'] == manual[1] and loaded in a.pane(), a.text())
        a.home().open('cat:memory', 'memory:codex'); check('Chat Memory counts the skills Codex named', 'skill:~/.agents/skills/manual-0' in a.all_rows(), a.text())
        a.home().open('cat:files', 'file:~/.codex/config.toml').key(b'r'); a.wait(lambda: a.st['ready'], what='refresh'); check('r inside a file reads it again, and it stays open', a.st['mode'] == 'reader' and codex_calls() == n0 + 2, a.st['page'])
        a.finish(); check('r with secrets around: 0 characters leaked, and the look holds', not leaked(secrets, a.raw) and not a.bad, a.bad)
    saved = json.loads(read(cache))
    check('r saves the parsed answer in TMPDIR', saved['skills'] == ['manual-0', 'manual-1'] and time.time() * 1000 - saved['checkedAt'] < 60000)
    write(os.path.join(SHIM, 'codex'), f'#!/bin/sh\necho "$@" >> "{CODEX_LOG}"\nexit 1\n', 0o755)
    with session() as a:
        a.ready().key(b'r').wait(lambda: a.st['ready'], what='refresh')
        check('a failing codex is reported and the last answer is kept', 'Could not check Codex' in a.text() and read(cache) == json.dumps(saved, separators=(',', ':')), a.text())
        a.finish()
    EXPECTED_CODEX_CALLS += codex_calls() - n0


OTHER_SIZES = [MIN_SIZE, (200, 60)]
SMALL_SIZES = [(109, 24), (110, 23), (109, 60), (200, 23), (80, 24), (60, 16), (40, 12), (20, 6)]
SIZE_OPTIONS = {f'{c}x{r}': (c, r) for c, r in SIZES}
SMOKE_KEYS = ('startup', 'real_scenario', 'codex_key', 'redaction_smoke', 'config_roots', 'restore', 'terminal_replies')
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
    'shell': '110x30 and 160x45 (--size picks one): header, tabs, frames, footer and the bean, 16 colours, NO_COLOR and ASCII',
    'scope_toggle': '110x30 and 160x45 (--size picks one): p keeps the page, the selected item and the search; empty pages say so',
    'chat_memory': '110x30 and 160x45 (--size picks one): chat memory per tool, against the disk and mamemop bloat',
    'mcp_servers': '110x30 and 160x45 (--size picks one): MCP servers of all 6 tools, grouped, opened and redacted',
    'mcp_differs': '110x30 and 160x45 (--size picks one): the same MCP server set up differently, compared and redacted',
    'same_names': '110x30 and 160x45 (--size picks one): MCP servers and files with the same name never read the same',
    'tool_files': '110x30 and 160x45 (--size picks one): add-ons, shared skills, instructions and what is off, per tool',
    'changes': '110x30 and 160x45 (--size picks one): fix preview, apply, undo and backup safety',
    'tool_tabs': '110x30 and 160x45 (--size picks one): Tab and Shift+Tab keep the list that is open, marks only where something needs a look',
    'icons': '110x30 (--size picks one): --icons, MAMEMOP_ICONS and the terminal decide the icons, and the layout stays',
    'inspector': '110x30 and 160x45 (--size picks one): what stands beside a list for every kind of item, and the reader, redacted',
    'key_help': '110x30 and 160x45 (--size picks one): ? opens every key, ? Esc and Left close it, and searching can type it',
    'themes': '110x30 and 160x45 (--size picks one): t, --theme and MAMEMOP_THEME, one layout for all 10 themes, and nothing saved but on t',
    'finding_titles': '110x30 and 160x45 (--size picks one): plaintext keys and broken shortcuts are told apart by name',
    'codex_key': '110x30 and 160x45 (--size picks one): a plaintext key that only Codex has is never "All tidy!" (used by --smoke)',
    'real_sizes': '110x24 and 200x60 (--size runs only that size): layout checks',
    'real_resize': 'fixed 160x45 -> 80x24 -> 160x45 (ignores --size): live resize shows the notice, and keeps the item',
    'too_small': 'fixed 8 sizes below 110x24 (ignores --size): only the notice, no key but q and Ctrl+C, NO_COLOR, ASCII, themes and 0 leaks',
    'too_small_live': 'fixed 160x45 and smaller (ignores --size): page, selection, search and open dialogs come back, and nothing unseen is confirmed',
    'restore': '--size (default 110x24): terminal restored after q, Ctrl+C, crash, SIGTERM, SIGHUP and bare q',
    'terminal_replies': '110x30 (--size picks one): dark, light, cut, late and missing answers about the background and images, with 0 of them taken for a key (used by --smoke)',
    'lone_esc': '110x30 (--size picks one): Esc on its own right after startup and right after r is answered in under 200 ms (used by --smoke)',
    'background_again': '110x30 (--size picks one): r asks for the background again (used by --smoke)',
    'colorless': '110x30 and 160x45 (--size picks one): colour, --no-color and NO_COLOR output',
    'redaction_smoke': '110x30 and 160x45 (--size picks one): fast mock-HOME redaction and navigation (used by --smoke)',
    'config_roots': '110x30 and 160x45 (--size picks one): custom CLAUDE_CONFIG_DIR, CODEX_HOME and PI_CODING_AGENT_DIR paths, credential exclusion and navigation (used by --smoke)',
    'invariants': 'no PTY: credentials loaded, no grep, Codex never started, sandbox denies HOME writes',
    'copy_checks': 'no PTY: copy, source and personal-path hygiene checks',
    'non_tty': 'no PTY: non-TTY guard and tui --help checks',
    'bare_status': 'size-independent 110x24 PTY: bare mamemop prints status without terminal modes',
    'codex_only_on_r': 'size-independent 110x24 PTY: Codex refresh via r and cache handling',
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
        group('shell', 'header, frames, footer and the bean', [
            task('shell', shell, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('list_design', 'the first screen and the rows of every list', [
            task('list_design', list_design, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('scope_toggle', 'p keeps the page', [
            task('scope_toggle', scope_toggle, c, r, size=(c, r)) for c, r in sizes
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
        group('same_names', 'servers and files with the same name', [
            task('same_names', same_names, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('tool_files', 'what the files of each tool say', [
            task('tool_files', tool_files, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('changes', 'fix, preview and undo', [
            task('changes', changes, c, r, size=(c, r)) for c, r in sizes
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
        group('key_help', '?: every key', [
            task('key_help', key_help, c, r, size=(c, r)) for c, r in sizes
        ]),
        group('themes', 't: the 10 themes', [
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
        group('colour', 'colour', [
            task('colorless', colorless, c, r, size=(c, r)) for c, r in sizes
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
    'chat_memory': {(110, 30): 7.0, (160, 45): 9.0},
    'mcp_servers': {(110, 30): 3.0, (160, 45): 4.0},
    'mcp_differs': {(110, 30): 3.0, (160, 45): 4.0},
    'same_names': {(110, 30): 3.0, (160, 45): 5.0},
    'tool_files': {(110, 30): 3.0, (160, 45): 4.0},
    'changes': {(110, 30): 41.0, (160, 45): 43.0},
    'tool_tabs': {(110, 30): 3.0, (160, 45): 3.0},
    'icons': 10.0,
    'inspector': {(110, 30): 7.0, (160, 45): 9.0},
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
    'colorless': {(110, 30): 2.0, (160, 45): 2.2},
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
    write(os.path.join(SHIM, 'codex'), f'#!/bin/sh\necho "$@" >> "{CODEX_LOG}"\n' + "echo '- manual-0: x (file: r0/a) '\necho '- manual-1: x (file: r0/b) '\n", 0o755)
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
