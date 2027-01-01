// Every word the TUI shows, in one place. Plain English only; user data arrives as arguments.
// Words are for three things only: what a skill says about itself is its own, so what is left is why something is worth a look, and what a thing is for that is not set up yet.

export const APP_NAME = 'mamemop'

export const TOOL = { shared: 'Shared', cursor: 'Cursor' } // everything else uses the tool's own name
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`
const daysSince = ms => { const day = d => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 864e5; return Math.max(0, day(new Date()) - day(new Date(ms))) } // calendar days
const age = (ms, unit) => { const d = daysSince(ms); return d < 1 ? 'today' : `${d < 14 ? unit(d, 'day') : d < 60 ? unit(Math.floor(d / 7), 'week') : unit(Math.floor(d / 30), 'month')} ago` }
const shortAge = ms => age(ms, (n, unit) => n + { day: 'd', week: 'w', month: 'mo' }[unit])
const longAge = ms => age(ms, plural)

// ── Scope: what the screen covers. A project is { name, inRepo }. ──
export const SCOPE = {
  mac: 'This Mac',
  here: p => `This ${p.inRepo ? 'project' : 'folder'}: ${p.name}`,
  short: p => `This ${p.inRepo ? 'project' : 'folder'}`,
  fact: p => `This ${p.inRepo ? 'project' : 'folder'} (${p.name})`,
  none: 'None in this project.',
  setHere: 'Set up here',
  emptyHere: 'Your settings for all projects still apply.',
  emptyMac: 'Nothing is set up here.',
}

// ── What the bean says, on every screen: [its first words, the rest]. ── Below the kinds there are 18 cells for the first words beside a symbol and 21 without one, and two lines of 21 for the rest.
export const SPEECH = {
  // This Mac, or this project
  secrets: n => ['Oops!', n === 1 ? 'A key is sitting out in the open.' : `${n} keys are sitting out in the open.`],
  checks: n => ['Psst!', n === 1 ? '1 little spot is worth a quick look.' : `${n} little spots are worth a quick look.`],
  tidy: here => ['All tidy!', here ? 'Nothing here needs a look.' : 'Everything looks sparkly.'],
  // the selected item
  secret: ['Oops!', 'This key is sitting out in the open.'],
  attention: ['Psst!', 'This one is worth a quick look.'],
  fine: ['Looking good.', 'Nothing to do here.'],
  off: ['Fast asleep.', 'It is off, and does nothing.'],
  unset: ['Not planted yet.', 'You can leave it like that.'],
  group: n => ['One little bunch.', `${n} that belong together.`],
  // what just happened, or what is open
  search: ['Lost something?', 'Names, tools and files all work.'],
  noMatch: ['No luck.', 'Hidden values are never searched.'],
  waiting: text => ['One moment.', text],
  fresh: ['Fresh!', 'This is how it is right now.'],
  almostFresh: ['Almost fresh!', 'Codex could not be checked.'],
  theme: (name, n, all) => ['New colors!', `${name}, ${n} of ${all}`],
  file: ['Take your time.', 'Nothing here can change by reading.'],
  hiddenFile: ['Shh.', 'I covered the private part.'],
  help: ['Need a hand?', 'These are all the keys.'],
  preview: ['Just a preview.', 'Nothing has changed yet.'],
  undoPreview: ['Just a preview.', 'Nothing has been undone yet.'],
  cannot: ['Not this way.', 'The reason is on this page.'],
  fixed: ['All done!', 'You can still undo it.'],
  undone: ['All done!', 'It is back as it was.'],
  failed: ['That did not work.', 'The reason is on this page.'],
  turnedOn: ['Turned on.', 'Press u to undo it.'],
  turnedOff: ['Turned off.', 'Press u to undo it.'],
}

// ── What a terminal without 24-bit colour gets in place of the screen ──
export const GUIDE = {
  depth: 'mamemop needs a terminal with 24-bit color, such as Ghostty, WezTerm, kitty or iTerm2.',
  off: 'mamemop needs color, and it is turned off here.',
  instead: 'For a short summary here, run: mamemop status',
}

// ── The notice in a window that is too small. Nothing here may read like a result of looking around. ──
export const SMALL = {
  wider: 'Please make this window wider.',
  taller: 'Please make this window taller.',
  bigger: 'Please make this window bigger.',
  now: 'Now',
  needed: 'Needed',
  size: (cols, rows) => `${cols} x ${rows}`,
  least: (cols, rows) => `${cols} x ${rows} or more`,
  opens: 'It opens by itself as soon as it fits.',
  noRoom: 'No room? This prints a short summary:',
  noRoomShort: 'No room?',
  command: 'mamemop status',
  prints: 'prints a short summary.',
  short: (cols, rows, nowCols, nowRows) => `Needs ${cols} x ${rows}, now ${nowCols} x ${nowRows}`,
}

export const LABEL = {
  all: 'All',
  look: 'Worth a look', aiTools: 'AI tools', keySettings: 'Key settings',
  on: 'On', off: 'Off', notUsed: 'Not used', none: 'None',
  onIn: name => `On in ${name}`, offIn: name => `Off in ${name}`, unsureIn: name => `Could not check in ${name}`, notIn: name => `Not in ${name}`,
  toDo: 'What you can do', howTo: 'How to set it up',
  similar: 'Similar in your other tools', added: 'Added to your AI tools', folders: 'Folders', remembered: 'Deleted folders it remembers',
  builtIn: ['Built-in and plugin skills', 'are not listed here'],
  noName: '(no name)',
  empty: 'Nothing here',
  crashed: 'mamemop crashed (terminal restored):',
  checkingFolders: 'Checking folders…',
  checkingCodex: 'Checking Codex…', askingCodex: 'Checking with Codex…', checkingSkills: 'Checking skills…',
  search: 'Search', searchAll: 'Search all', searchIn: name => `Search ${name}`,
  noMatch: q => `Nothing matches "${q}"`,
  typeToSearch: 'Type a word, a tool or a file name.',
  matchesIn: (n, where) => `${plural(n, 'match', 'matches')} in ${where}`, allOnMac: 'All on This Mac',
  position: (i, n) => `${i} of ${n}`,
  more: n => `and ${n} more`,
}

// ── Changes: the preview before one, and what happened after it. One entry per kind of change. ──
export const CHANGE = {
  'missing-link': {
    title: n => `Add ${plural(n, 'shortcut')} for Claude Code`,
    done: n => `Added ${plural(n, 'shortcut')} for Claude Code`,
    effect: 'Claude Code will see these skills in new chats. The skills themselves stay as they are.',
    items: 'Adds',
  },
  'dead-project': {
    title: n => `Remove ${plural(n, 'deleted folder')} from Codex config`,
    done: n => `Removed ${plural(n, 'deleted folder')} from Codex config`,
    effect: 'Codex will forget these folders. The rest of the file stays as it is.',
    items: 'Forgets',
  },
  'orphan-hook': {
    title: n => `Delete ${plural(n, 'leftover script')}`,
    done: n => `Deleted ${plural(n, 'leftover script')}`,
    effect: 'No Codex setting uses this, so Codex will work as before.',
    items: 'Deletes',
  },
  'disabled-plugin': {
    title: n => `Remove ${plural(n, 'disabled plugin')} from settings`,
    done: n => `Removed ${plural(n, 'disabled plugin')} from settings`,
    effect: 'Claude Code will no longer list these. They are already off and not installed, so nothing stops working.',
    items: 'Removes',
  },
  'broken-symlink': {
    title: n => `Delete ${plural(n, 'broken shortcut')}`,
    done: n => `Deleted ${plural(n, 'broken shortcut')}`,
    effect: 'The skill it points to is already gone, so nothing stops working.',
    items: 'Deletes',
  },
}
export const PREVIEW_CHANGE = {
  heading: 'Preview. Nothing has changed yet.',
  undoHeading: 'Preview. Nothing has been undone yet.',
  undoTitle: 'Undo the last change',
  undoEffect: 'This puts everything below back as it was before the change.',
  undoOnly: 'This takes back what this app changed, and nothing else.',
  undoBlocked: 'This change cannot be undone right now. Your files were left as they are.',
  undoGone: path => `The undo copy in ${path} is missing or damaged, so this change cannot be undone here. Your files were left as they are.`,
  nothing: 'Nothing here can be fixed automatically',
  nothingWhy: 'This app found nothing it can change safely here. Your files are as they were.',
  moved: 'Your files changed while this was open, so the preview was updated. Please read it again.',
  checkFirst: 'Before you apply',
  file: 'In file', tools: 'Affects', savedTo: 'Undo copy', restores: 'Puts back', undoes: 'Undoes',
  left: n => `${plural(n, 'other item')} here cannot be fixed by this app and will stay as ${n === 1 ? 'it is' : 'they are'}.`,
  privateFile: (file, maybe) => maybe ? `${file} can hold private values, and so can the undo copy. Only your user account can open it.` : `${file} holds private values, and the undo copy will hold them too. Only your user account can open the copy. Undoing deletes it.`,
  folder: (path, facts) => `${path} is a Git folder with ${facts}. This change lands in that folder.`,
  unsaved: n => plural(n, 'unsaved edit'),
  notSent: n => `${plural(n, 'commit')} not sent`,
  noCopy: 'no online copy',
  unknown: 'work this app could not check',
  editedSince: file => `${file} was edited after this change. Only what this app changed goes back. Your later edits stay.`,
  copyIn: path => `The files as they were are still in ${path}.`,
}
// ── Turning a skill on or off, or deleting it. A note is what skill-plan.mjs found out about a change, by its kind. ──
const AGENT = { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'opencode' }
const OTHER = { pi: 'pi', cursor: 'Cursor', opencode: 'opencode', antigravity: 'Antigravity' }
export const TOGGLE = {
  title: (action, name) => action === 'delete' ? `Delete ${name}` : `Turn ${action} ${name}`,
  done: (action, name) => action === 'delete' ? `Deleted ${name}` : `Turned ${action} ${name}`,
  checking: 'Checking with Codex. Nothing has changed yet.',
  applying: 'Codex is preparing the change…',
  cannot: 'This cannot be done here. Nothing has changed.',
  pickTab: 'Press Tab to choose only one of these tools.',
  turnOff: 'Press Esc, and then o to turn it off instead.',
  pickScope: 'Press Esc, and then p to switch between this project and all of this Mac.',
  target: 'For', who: tools => tools.length > 1 ? `${tools.slice(0, -1).join(', ')} and ${tools.at(-1)}` : `only ${tools[0]}`,
  inFile: 'File in the way',
  value: (name, from, to) => { const say = v => v === undefined ? 'not set' : typeof v === 'object' ? JSON.stringify(v) : v; return `${name}: ${say(from)} → ${say(to)}` },
  openCodeRule: ({ resource, effect }, added) => `permissions: ${added ? 'a new rule' : 'the last rule goes away'}, ${effect} ${resource}`,
  moves: 'Goes away', copies: 'Copies', also: 'Also read by',
  noRule: 'the rule for this skill goes away',
  deletedChats: 'A chat that is open now may still know this skill. New chats do not.',
  copyKept: path => `Everything is in ${path}, and stays there until you undo this or delete that folder.`,
  rule: (file, on) => `${file}: ${on ? 'off → on' : 'on → off'}`,
  newChats: 'A Codex chat that is open now keeps its skills. New chats use the change.',
  note: {
    copies: () => 'There is more than one skill with this name. This counts for all of these copies.',
    'not-there': d => `${AGENT[d.agent]} does not have this skill, so nothing changes there.`,
    already: d => `It is ${d.action} in ${AGENT[d.agent]} already, so nothing changes there.`,
    'value-lost': d => `It is set to "${d.value}" now. Turning it on again later does not bring that back. Only undo does.`,
    'same-name': d => `Claude Code goes by the name, so this counts for this one too: ${d.paths.join(', ')}.`,
    command: d => `It counts for the command with the same name too: ${d.paths.join(', ')}.`,
    'other-name': d => `Claude Code has the same skill under another name too, and that stays as it is: ${d.names.join(', ')}.`,
    'all-worktrees': () => 'In Claude Code this counts in every worktree of this project.',
    'this-worktree': () => 'In Claude Code this counts only when it starts in the main folder of this worktree, not in a subfolder.',
    'one-folder': () => 'In Codex this counts only in this folder, not in other worktrees.',
    untracked: d => `${d.file} is a new file. Git will show it as untracked.`,
    linked: d => `This skill is a link. Codex goes by where it leads, so this counts wherever it is used: ${d.paths.join(', ')}.`,
    'comment-lost': d => `Codex will remove ${d.n === 1 ? 'a comment' : `${d.n} comments`} at this rule from ${d.file}. Undo brings ${d.n === 1 ? 'it' : 'them'} back.`,
    'link-only': d => `This is only a link. The skill itself stays in ${d.paths.join(', ')}.`,
    inside: d => `${d.names.length === 1 ? 'Another skill is' : 'Other skills are'} in this folder and will go with it: ${d.names.slice(0, 8).join(', ')}${d.names.length > 8 ? ` and ${d.names.length - 8} more` : ''}.`,
    stays: d => `The same skill, or one with the same name, stays here: ${d.paths.join(', ')}.`,
    'setting-kept': d => `The skill with the same name stays off, because "off" in ${d.file} counts for it too.`,
    'setting-stays': d => `${d.file} has this skill off, and stays as it is. If you install it again, it will be off there.`,
    'setting-unread': d => `Claude Code is not using ${d.file}: ${d.why}. It stays as it is.`,
    'rule-kept': d => `The Codex rule in ${d.file} stays, because it is also about ${d.paths.join(', ')}.`,
    'rule-stays': d => `Another rule in ${d.file} turns this skill off, and stays. If you install it again, it will still be off in Codex.`,
    'command-runs': d => `/${d.name} will run the command with the same name instead: ${d.paths.join(', ')}.`,
    breaks: d => `These links will lead nowhere: ${d.places.map(p => `${p.path} (${OTHER[p.agent]})`).join(', ')}.`,
    'one-worktree': () => 'Other worktrees of this project keep theirs.',
    'copy-stays': () => 'It moves to the undo copy, which is never deleted by itself.',
    'copy-untracked': () => 'Your home folder is a Git folder, so Git will show ~/.mamemop-backups as untracked.',
    'not-searched': () => 'Links from other projects and worktrees were not looked for.',
    'opencode-same-name': d => `opencode goes by the name, so this counts for this one too: ${d.paths.join(', ')}.`,
    'opencode-other-name': d => `opencode has the same skill under another name too, and that stays as it is: ${d.names.join(', ')}.`,
    'opencode-agent': d => `These agents of opencode have rules of their own, so it can be different there: ${d.names.join(', ')}.`,
    'opencode-v1-name': d => `Version 1 of opencode goes by the name inside the skill (${d.names.join(', ')}) and not by its folder, so nothing changes there.`,
    'opencode-value-lost': d => `opencode asks before it uses this skill now (${d.value}). Turning it on again later does not bring that back. Only undo does.`,
    'opencode-project': d => `${d.state === 'unknown' ? 'opencode is left as it is' : `It stays ${d.state} in opencode`}. In a project, that is set in opencode.json, which everyone in the project shares.`,
    'opencode-stays': d => `${d.file} has this skill off for opencode, and stays as it is. If you install it again, it will be off there.`,
    profile: d => `Codex started with --profile can have settings of its own for skills: ${d.files.join(', ')}.`,
  },
  userFile: file => `Codex keeps this in your own settings, not in the project: ${file}`,
}
// The same for all skills of a group at once.
const some = (list, most = 8) => list.length > most ? `${list.slice(0, most).join(', ')} and ${list.length - most} more` : list.join(', ')
export const BULK = {
  asks: (action, group) => `Turn ${action} the skills in ${group}`,
  title: (action, n, all, group) => `Turn ${action} ${n < all ? `${n} of ` : ''}${plural(all, 'skill')} in ${group}`,
  done: (action, n, group) => `Turned ${action} ${plural(n, 'skill')} in ${group}`,
  checking: 'Checking every skill. Nothing has changed yet.',
  file: (path, n) => `${path}, ${plural(n, 'skill')}`,
  copy: path => `${path}, one for all of them`,
  skills: 'Skills',
  already: (action, n) => n === 1 ? `1 is ${action} already, so nothing changes there.` : `${n} are ${action} already, so nothing changes there.`,
  notHere: names => `${names.length} cannot be switched here: ${names.join(', ')}.`,
  stays: (names, why) => `${names.length === 1 ? '1 stays as it is' : `${names.length} stay as they are`}: ${names.join(', ')}. ${why}`,
  staysOn: tools => `Stays on in ${tools.join(', ')}.`,
  note: {
    ...TOGGLE.note,
    'value-lost': d => `These are neither just on nor off now: ${some(d.values)}. Turning them on again later does not bring that back. Only undo does.`,
    'same-name': d => `Claude Code goes by the name, so this counts for these too: ${some(d.paths)}.`,
    command: d => `It counts for commands with the same name too: ${some(d.paths)}.`,
    'opencode-same-name': d => `opencode goes by the name, so this counts for these too: ${some(d.paths)}.`,
    'opencode-v1-name': d => `Version 1 of opencode goes by the name inside a skill and not by its folder, so nothing changes there for these: ${some(d.names)}.`,
    'opencode-value-lost': d => `opencode asks before it uses these now: ${some(d.values)}. Turning them on again later does not bring that back. Only undo does.`,
    'opencode-project': d => `${d.state === 'unknown' ? 'opencode is left as it is' : `Some stay ${d.state} in opencode`}. In a project, that is set in opencode.json, which everyone in the project shares.`,
    linked: d => `Some of these skills are links. Codex goes by where they lead, so this counts wherever they are used: ${some(d.paths)}.`,
    'comment-lost': d => `Codex will remove ${plural(d.n, 'comment')} at these rules from ${d.file}. Undo brings ${d.n === 1 ? 'it' : 'them'} back.`,
  },
}
export const RESULT = {
  undoHint: 'Press u to undo this, now or any time until you quit. After that, the command "mamemop backup" can still do it.',
  undone: 'Undone. Everything is back as it was.',
  undoneBroken: 'Put back, but this skill still does not work',
  undoneBrokenWhy: paths => `${paths.join(', ')} ${paths.length === 1 ? 'is a link' : 'are links'} to a skill that is not there any more.`,
  copyStays: path => `The undo copy was not deleted. It is in ${path}.`,
  undoneOnly: 'Undone. Your later edits are still there.',
  copyDeleted: 'The undo copy was deleted.',
  copyKept: path => `The undo copy could not be deleted. It is still in ${path}.`,
  privateKept: 'The undo copy holds private values. If you do not undo, delete its folder when you no longer need it.',
  partly: n => `${plural(n, 'item')} could not be changed`,
  failed: 'Nothing was changed',
  undoFailed: 'Nothing was undone',
  undoFailedWhy: path => `Your files were left as they are. When this is solved, close this and press u to try again. The undo copy is kept in ${path}.`,
  recovered: 'An unfinished change was put back',
  recoveredWhy: label => `This app was stopped in the middle of a change (${label}). Your files are as they were before it.`,
  notRecovered: 'An unfinished change needs a look',
  notRecoveredWhy: path => `This app was stopped in the middle of a change, and cannot put it back safely. Nothing was overwritten. The files as they were are in ${path}. Delete that folder when you no longer need it.`,
  undoImpossible: 'This change can no longer be undone here',
}

// ── Footer: what each key does right now ──
export const FOOTER = {
  move: 'move', scroll: 'scroll', open: 'open', fold: 'fold', unfold: 'unfold', read: 'read', back: 'back', column: 'column', clear: 'clear', fix: 'fix', undo: 'undo', turnOn: 'turn on', turnOff: 'turn off', delete: 'delete', tools: 'tools', agent: 'agent', search: 'search', searchAll: 'search all',
  theme: 'theme', keys: 'keys', quit: 'quit', apply: 'apply', cancel: 'cancel', close: 'close', toSearch: 'to search', done: 'done',
}

// ── The page that ? opens: every key, and what the marks mean. ──
export const DIALOG = { help: 'Keys', fix: 'Fix', undo: 'Undo', toggle: 'On or off', delete: 'Delete' }
export const KEYS = [
  ['↑ ↓', 'Move, or scroll a file. PageUp and PageDown go further'],
  ['→ Enter', 'Next column, open a list or a group, or read a file'],
  ['←', 'The column or the list before'],
  ['Esc', 'Close, clear the search, or go back'],
  ['Tab', 'Next agent. Shift+Tab goes to the one before'],
  ['p', 'Only this project, or all of this Mac'],
  ['/', 'Search the list you are in, or everything from the first column'],
  ['f', 'Preview a fix. Nothing changes until you confirm'],
  ['o', 'Turn a skill on or off at once. A group asks first, MCP too'],
  ['d', 'Delete a skill, after a preview'],
  ['u', 'Undo the last change'],
  ['t', 'Next theme, saved for next time'],
  ['r', 'Refresh, and ask Codex what it loads'],
  ['?', 'Close this'],
  ['q', 'Quit'],
]
export const KEYS_THEME = name => `. Now: ${name}`
export const MARKS = { heading: 'Marks', rows: [['secret', 'Key in plain text'], ['attention', 'Worth a look'], ['on', 'On'], ['off', 'Off, or not used'], ['bean', 'A share of the biggest'], ['tidy', 'All tidy']] }
export const ICON_HELP = { nerd: 'Seeing boxes instead of icons? Start it with --icons plain.', plain: 'Does your terminal use a Nerd Font? Start it with --icons nerd for nicer icons.' }

// ── Lists ──
export const CATEGORY = { skills: 'Skills', mcp: 'MCP Servers', hooks: 'Hooks', plugins: 'Plugins', apps: 'Apps', memory: 'Chat Memory', files: 'Config Files', worktrees: 'Worktrees' }
export const OF_TOOL = { files: 'Settings files' } // its name on the page of one tool, where it differs

// ── Chat memory: what is already in a chat when it starts ──
export const diskSize = bytes => bytes < 1000 ? plural(bytes, 'byte') : bytes < 99950 ? `${(bytes / 1000).toFixed(1)} KB` : `${Math.round(bytes / 1000)} KB`
export const MEMORY = {
  short: bytes => `${Math.max(1, Math.round(bytes / 1000))} KB`,
  servers: 'MCP servers',
  notMeasured: 'not measured',
  serversCount: n => `${n}, not measured`,
  unknownSize: 'Size not measured',
  maybe: 'Some of these may not load, so the real size can be smaller.',
  failed: 'Could not measure this. Press r to try again.',
}

// ── Skills and hooks that belong together. `by`: what they have in common, by what tui-groups.mjs found. ──
const KIND = { skill: 'skill', hook: 'hook' }
export const GROUPED = {
  heading: 'In this group',
  by: {
    plugin: name => `From the same plugin (${name})`,
    source: from => `Same source (${from})`,
    folder: at => `Linked from the same folder (${at})`,
    marker: () => 'Same hidden file in each of them',
    prefix: name => `Names that start alike (${name})`,
    scripts: at => `Scripts in the same folder (${at})`,
    app: name => `Run by the same app (${name})`,
    script: name => `Same script (${name})`,
    event: name => `Same moment (${name})`,
  },
  count: (n, kind) => plural(n, KIND[kind]),
  allOn: n => `${n} on`, allOff: n => `${n} off`, someOn: (on, all) => `${on} of ${all} on`,
  on: n => `${n} on`, off: n => `${n} off`, neither: n => `${n} neither`,
  times: (what, n) => n > 1 ? `${what} (${n})` : what,
  noMemory: 'nothing at the start',
}
// ── The same skill in several folders ──
export const COPIES = {
  heading: 'Copies of this skill',
  count: n => `${n} copies`, differ: 'copies differ',
  thisOne: 'this one', selected: 'selected', same: 'same content', differs: 'different content', uncomparable: 'could not compare',
  nobody: 'no tool looks there',
  linkedFrom: (paths, more) => `linked from ${paths}${more > 0 ? ` and ${more} more` : ''}`,
  looksIn: (tool, n, all) => `${tool} looks in ${n < all ? `${n} of these places` : n === 2 ? 'both places' : `all ${n} places`}.`,
}

// ── Groups of worktrees ──
export const GROUP = { onlyHere: 'Only on this Mac', synced: 'Synced online', emptyProjects: 'Empty projects', unknown: 'Could not check', stillChecking: 'Still checking' }

// ── The page of one tool: its key settings, what is set up, and what is not. A setting is shown as its file has it, without a verdict. ──
export const SETTING = {
  name: { model: 'Model', provider: 'Provider', effort: 'Reasoning', thinking: 'Thinking', mode: 'Starting mode', approval: 'Approvals', sandbox: 'Sandbox', agent: 'Starting agent', theme: 'Theme' },
  absent: 'not set here', custom: 'custom value set', env: 'from an environment variable', unchecked: 'could not check',
  writtenIn: 'Written in',
  cursor: 'mamemop looks at the MCP servers of Cursor, and at no other setting of it.',
  file: { absent: path => `${path} (not created yet)`, broken: path => `${path} (could not be read)` },
}
export const CAP = {
  setUp: 'Set up',
  notYet: 'Not set up yet',
  notHere: 'Not in this project',
  unsure: 'Could not check',
  forAll: 'set for all projects',
  forAllLong: 'It is set up for all projects, and not in this one.',
  forAllProjects: 'For all projects', forOneProject: 'For one project',
  inFolder: place => `${place} in the project folder`,
  notRead: 'not fully read', broken: 'Could not read', unknown: 'Not recognized',
  partly: paths => `Some of it could not be checked: ${paths}`,
  listedIn: file => `in ${file}`,
  onePlugin: tool => tool === 'pi' ? 'An extension' : 'A plugin',
  ofTool: { pi: { plugins: 'Extensions', prompts: 'Prompt templates' }, codex: { prompts: 'Custom prompts' }, antigravity: { prompts: 'Workflows' } }, // the tool's own word
}
// What its row says while it is not set up. how: what to do with a new file, or with the file or folder it belongs in.
export const CAPABILITY = {
  instructions: { name: 'Instructions', short: 'notes it reads in every chat', means: t => `These are notes that ${t} reads when a chat starts.`, matters: 'They save you from repeating yourself. They are optional, and long ones leave less room for your work.', how: at => `Create ${at} and write what it should always know. To stop using it, remove the file.` },
  rules: { name: 'Rule files', short: 'one file for each topic', means: t => `A rule file holds short instructions about one topic. ${t} adds them to your other instructions.`, matters: 'Handy when one instruction file gets long. They are optional.', how: at => `Create ${at} and write about one topic in it. To stop using it, remove the file.` },
  skills: { name: 'Skills', short: 'explain a task once', means: t => `A skill is a set of written instructions for one task. ${t} can follow it when you ask, or when it fits.`, matters: 'Handy for tasks you explain again and again. They are optional, and each one uses a little chat memory.', how: at => `Create ${at} and describe the task in it. To stop using it, remove its folder.` },
  agents: { name: 'Helper agents', short: 'hand over part of a job', means: t => `A helper agent works on one part of a job in a chat of its own. ${t} gives it the instructions you wrote for it.`, matters: 'Handy for reviews or research that would fill up your main chat. They are optional.', how: at => `Create ${at} and describe its job in it. To stop using it, remove the file.` },
  hooks: { name: 'Hooks', short: 'run a script at set moments', means: t => `A hook is a small program that ${t} runs by itself at a set moment, such as when a chat starts.`, matters: 'Handy for a check you never want to forget. They are optional, and they run with your permissions.', how: at => `Add it to ${at}. To stop using it, remove it from that file.` },
  mcp: { name: 'MCP servers', short: 'connect outside services', means: t => `An MCP server connects ${t} to an outside program or website.`, matters: 'Handy when a chat needs something that is not in your files. They are optional, and a service can receive data from your chats.', how: at => `Add one you trust to ${at}. To stop using it, remove it from that file.` },
  plugins: { name: 'Plugins', short: 'add ready-made features', means: t => `An add-on gives ${t} new features. One can bring skills, hooks and more.`, matters: 'Handy when someone already built what you need. They are optional, and they run with your permissions.', how: (at, folder) => folder ? `Put its folder in ${at}. To stop using it, remove that folder.` : `Add one you trust to ${at}. To stop using it, remove it there.` },
  prompts: { name: 'Commands', short: 'save messages you often type', means: t => `This is a saved message. You type a short name such as /review, and ${t} gets the whole text.`, matters: 'Handy if you often type the same request. They are optional.', how: at => `Create ${at} and write your request in it. To stop using it, remove the file.` },
  styles: { name: 'Output styles', short: 'change how it writes to you', means: t => `An output style changes how ${t} writes to you, for example shorter or with more explanation.`, matters: 'Handy if you often ask for the same tone. They are optional.', how: at => `Create ${at} and describe the style in it. To stop using it, remove the file.` },
  themes: { name: 'Themes', short: 'use your own colors', means: t => `A theme file holds your own colors for ${t}.`, matters: 'It only changes how things look. Themes are optional.', how: at => `Create ${at} with your colors in it. To stop using it, remove the file.` },
  memory: { name: 'Chat memory' },
  files: { name: 'Settings files', means: t => `These files hold the settings of ${t}.`, matters: 'They can hold private keys. This app hides private values when it shows a file.', how: () => 'Press Enter to pick a file and read it safely.' },
}
const FROM_PLUGINS = new Set(['skills', 'agents', 'hooks', 'mcp', 'prompts', 'styles']) // what an add-on can bring along
function explainCap(cap, { tool = 'this tool', state = 'unset', at = '', folder = false, plugins = '', inProject = false }) {
  const { means, matters, how } = CAPABILITY[cap]
  return {
    means: means(tool) + (state === 'global' ? ' It is set up for all projects, and not in this one.' : state === 'unsure' ? ' Not everything could be read, so it is not known whether you have any.' : ''),
    matters: matters + (state !== 'set' && plugins && FROM_PLUGINS.has(cap) ? ` ${plugins} may already provide some.` : ''),
    todo: state === 'set' ? 'Press Enter to see what is there.' : state === 'unsure' ? 'Look at the file or folder named on its page. This app does not change it.' : how(at + (inProject ? ' in the project folder' : ''), folder),
  }
}
/** What a capability is, when it helps, and how to set it up: { means, matters, todo }. kind: 'cap:' and its id. */
export const explain = (kind, d = {}) => explainCap(kind.slice('cap:'.length), d)

// ── What stands beside a name ──
export const TAG = {
  used: (n, ms) => (ms ? `${n}×, ${shortAge(ms)}` : `used ${n}×`),
  noCopy: 'no online copy',
  commits: n => plural(n, 'commit'),
  empty: 'nothing saved yet',
  notSent: n => `${n} not sent`,
  unsaved: n => `${n} unsaved`,
  age: shortAge,
  missingFolder: 'folder missing',
  synced: 'synced',
  on: 'on',
  off: 'off',
  onlyProject: 'this project only', alsoProject: 'this project and all others',
  offTag: name => `${name}: off`,
  notStated: 'on or off not stated',
  leftover: 'leftover',
  plainKeys: n => `${plural(n, 'key')} in plain text`,
  notUsed: 'not used',
  tools: n => plural(n, 'tool'),
  servers: n => plural(n, 'MCP server'),
  notInAny: 'not in any tool',
  unreadable: "can't be read",
}

// ── The same MCP server in several places. `parts`: what can differ, by the names mcp.mjs gives them. ──
export const MCP = {
  heading: 'Set up in',
  differs: 'differs', setupsDiffer: 'setups differ',
  different: parts => `different ${parts}`,
  same: 'same setup',
  parts: { program: 'program', arguments: 'arguments', address: 'address', environment: 'settings', status: 'status' },
  inherited: file => `This server comes from a parent folder: ${file}`,
  whereAbove: file => `${file}, parent folder`,
  where: (file, own, inRepo) => `${file}, ${own ? `this ${inRepo ? 'project' : 'folder'}` : 'all projects'}`,
  neverOpened: 'This part of the file sits beside your chat history, so it is not opened here.',
}
// Turning one on or off. What both previews say is in TOGGLE.
export const MCP_TOGGLE = {
  title: (action, name) => `Turn ${action} MCP server "${name}"`,
  done: (action, name) => `Turned ${action} MCP server "${name}"`,
  allProjects: 'All projects',
  newChats: 'New chats use this. A tool that is open now may need a restart.',
  goBack: 'Press Esc to go back.',
  note: {
    'stays-elsewhere': d => `Another file has this server ${d.action === 'off' ? 'on' : 'off'} too, and stays as it is: ${d.paths.join(', ')}.`,
  },
}

export const APP_STATE = { installed: 'installed', checking: 'checking…', missing: 'not installed', 'running-no-app': 'running, app not found' }

// Plain words for each hook moment.
export const HOOK_MOMENT = {
  SessionStart: 'when a chat starts',
  SessionEnd: 'when a chat ends',
  UserPromptSubmit: 'when you send a message',
  PreToolUse: 'before the AI takes an action',
  PostToolUse: 'after the AI takes an action',
  PostToolUseFailure: 'after an action fails',
  PostToolBatch: 'after a group of actions',
  PermissionRequest: 'when the AI asks permission',
  PreInvocation: 'before the AI starts to think',
  PostInvocation: 'after the AI has answered',
  Stop: 'when the AI finishes',
  StopFailure: 'when the AI stops on an error',
  SubagentStart: 'when a helper AI starts',
  SubagentStop: 'when a helper AI finishes',
  TeammateIdle: 'when a teammate AI is waiting',
  PreCompact: 'before a long chat is shortened',
  PostCompact: 'after a long chat is shortened',
  Elicitation: 'when a service asks you something',
  ElicitationResult: 'after you answer a service',
  Notification: 'when the AI notifies you',
  Interrupt: 'when you stop the AI',
}
export const HOOK_KIND = { script: 'script file', extension: 'extension', plugin: 'plugin' } // what is not run by a setting
export const hookMoment = (event, unused) => event === 'script' ? (unused ? 'no setting uses it' : 'when a setting calls it') : Object.hasOwn(HOOK_MOMENT, event) ? HOOK_MOMENT[event] : ''

// The moments at which the AI uses a tool, for a hook that waits for some of them.
const TOOL_MOMENT = {
  PreToolUse: what => `before the AI uses ${what}`,
  PostToolUse: what => `after the AI uses ${what}`,
  PostToolUseFailure: what => `after ${what} fails`,
  PermissionRequest: what => `when the AI asks permission to use ${what}`,
}
/** The names in a matcher that is nothing but names: Bash, ^Bash$, Edit|Write, ^(Edit|Write)$. Of any other pattern null. */
function namesIn(matcher) {
  const list = /^\^\(([\w|-]+)\)\$$/.exec(matcher)?.[1] ?? /^\^([\w-]+)\$$/.exec(matcher)?.[1] ?? (/^[\w\s,|-]+$/.test(matcher) ? matcher : '')
  const names = [...new Set(list.split(/[|,]/).map(n => n.trim()).filter(Boolean))]
  return names.length ? names : null
}
/** When a hook runs, with what it waits for. matcher, only: from the loader, already redacted. '' for a moment that has no words here. */
export function hookRuns({ event, matcher, only }) {
  const moment = hookMoment(event)
  if (!moment) return ''
  const names = matcher && namesIn(matcher), tool = TOOL_MOMENT[event]
  const runs = !matcher ? moment
    : tool ? tool(names ? [names.slice(0, -1).join(', '), names.at(-1)].filter(Boolean).join(' or ') : `a tool matching ${matcher}`)
    : `${moment} (${names ? names.join(', ') : `matching ${matcher}`})`
  return only ? `${runs}, only for ${only}` : runs
}

export const FACT = {
  groupedBy: 'Grouped by', items: 'Items', status: 'Status', brings: 'Brings', starts: 'Starts', used: 'Used', memory: 'Chat memory', added: 'Added', updated: 'Updated', source: 'Source', scope: 'Scope', where: 'Where', event: 'Event', runs: 'Runs', script: 'Script', addedBy: 'Added by', writtenIn: 'Written in', version: 'Version', project: 'Project',
  connects: 'Connects to', envNames: 'Env names', folder: 'Folder', branch: 'Branch', edits: 'Unsaved edits', online: 'Online copy', lastEdit: 'Last edit', copyOf: 'Copy of', pointsTo: 'Points to', listedIn: 'Listed in',
}
export const VALUE = {
  manual: 'only when you ask',
  manualInCodex: 'only when you ask (Codex loads it in every chat)',
  auto: 'when you ask or the AI decides',
  // where a skill came from, by source.kind. One that was added by hand has nothing to tell
  origin: {
    'skills-cli': ref => `skills command${ref ? ` (${ref})` : ''}`,
    package: ref => `package (${ref})`,
    git: ref => `Git (${ref})`,
    'app-bundle': ref => `app (${ref})`,
    'plugin-copy': () => 'copied from plugin',
  },
  // commits: unsent ones, or all of them when there is no online copy
  online: (hasRemote, commits, other) => commits == null || hasRemote == null ? 'could not check' : !hasRemote ? `None (${commits ? plural(commits, 'local commit') : 'no commits yet'})`
    : !commits ? 'Up to date' : `${plural(commits, 'commit')} not sent${other === commits ? ', on other branches' : other ? `, ${other} on other branches` : ''}`,
  age: longAge,
  checking: 'checking…',
  filesChanged: n => (n == null ? 'could not check' : n ? plural(n, 'file') : 'None'),
  counts: parts => parts.map(([n, one, many]) => plural(n, one, many)).join(', '),
}
/** A day where this Mac is, such as "Sep 2, 2026". '' when the time is not known. */
export const dateOf = ms => ms > 0 && ms <= 8.64e15 ? (days ||= new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' })).format(ms) : ''
let days // made once: toLocaleDateString() makes a new one for every date, and a list asks for the dates of all its skills
/** The days of a skill, as facts. The second one only when it is another day. */
export function skillDates({ addedMs, updatedMs }) {
  const added = dateOf(addedMs), updated = dateOf(updatedMs)
  return [...(added ? [[FACT.added, added]] : []), ...(updated && updated !== added ? [[FACT.updated, updated]] : [])]
}
/**
 * How often a skill was used, as facts. uses: all that Claude Code wrote down, null when it is not known. last30: counted from its chats, null until that is done.
 * inClaude: whether Claude Code has the skill. room: cells for the words.
 * With a day of last use, the number of lines is the same before and after last30 arrives, so nothing below moves.
 */
export function skillUse({ uses, lastUsedAt, last30, inClaude }, room = Infinity) {
  if (uses == null || !uses && !inClaude) return []
  const total = Math.max(uses, last30 || 0), recent = n => `${n} in the last 30 days`
  if (!total) return [[FACT.used, 'never in Claude Code']]
  const times = plural(total, 'time'), more = last30 ? recent(last30) : lastUsedAt ? `last ${longAge(lastUsedAt)}` : ''
  if (!more) return [[FACT.used, times]]
  const longest = `${times}, ${recent(total)}` // when this has no room on one line, neither way of saying it gets one
  return longest.length > room ? [[FACT.used, `${times},`], ['', more]] : [[FACT.used, `${times}, ${more}`]]
}
/** What a plugin brings, such as "3 skills, 1 hook". '' when that is nothing, or not known. */
export const brings = c => !c ? '' : [[c.skills, 'skill'], [c.commands, 'command'], [c.agents, 'helper agent'], [c.hooks, 'hook'], [c.mcp, 'MCP server']].filter(([n]) => n > 0).map(([n, one]) => plural(n, one)).join(', ')
export const SKILL = {
  notLinked: 'It is in ~/.agents/skills/, where Claude Code does not look.',
  offBy: (tool, file, main) => `Turned off for ${tool} by ${main ? '.claude/settings.local.json in the main checkout' : file}.`,
  here: (project, on, file, main, tool = 'Claude Code') => `${project}: ${on ? 'on' : 'off'} for ${tool}${file ? `, set by ${main ? '.claude/settings.local.json in the main checkout' : file}` : ''}.`,
  'name-only': 'Claude Code tells the AI only its name.',
  'user-invocable-only': 'In Claude Code it starts only when you ask.',
  ignored: (file, why) => `Claude Code is not using ${file}: ${why}.`,
  unconfirmed: why => `Read from the Codex settings, not confirmed by Codex: ${why}.`,
  relative: file => `A skill rule in ${file} has a relative path, so it is not known whether this is on.`,
  refused: 'It is in a skills folder of Codex, but Codex does not list it.',
  openCode: (file, why) => `It is not known whether this is on for opencode${file ? `. ${file}` : ''}: ${why}.`,
  openCodeAgents: names => `These agents of opencode have rules of their own for it: ${names.join(', ')}.`,
}

export const PREVIEW = {
  position: (i, n) => `Line ${i} of ${n}`,
  part: key => `Only the "${key}" part is shown.`,
  hidden: n => `${plural(n, 'private value')} hidden`,
  short: n => `Only the first ${n} lines are shown.`,
  missing: 'This file cannot be read.',
}

/** One or two words for what a file holds, beside its path. */
export const fileKind = p => /\.md$/.test(p) ? 'instructions' : /mcp[\w-]*\.json$|^~\/\.claude\.json$/.test(p) ? 'MCP servers' : /\.sh$/.test(p) ? 'script' : /skill-lock\.json$/.test(p) ? 'skill record' : /\/hooks\.json$/.test(p) ? 'hooks' : 'settings'

// ── What is worth a look: its name and what stands below it in the list, its title beside the list, what it is, why, and what can be done by hand when no key does it. ──
export const FINDINGS = {
  secret: {
    name: d => d.key || 'API key', sub: (d, tool) => `${tool}, ${d.file}`,
    // The name goes first, so a narrow row cuts the file name. "API key: NAME" would be hidden as if NAME were the value.
    title: d => d.key ? `${d.key} is plaintext in ${d.file || 'settings.json'}` : `Plaintext API key in ${d.file || 'settings.json'}`,
    say: d => d.keys.length === 1 ? `${d.keys[0]} in plain text` : `${d.keys.length} keys in plain text`,
    why: d => `${d.keys.length > 1 ? `${d.keys.join(', ')}. ` : ''}Any program that reads this file can use ${d.keys.length === 1 ? 'it' : 'them'}.${d.project ? ' So can people you share the project with.' : ''}`,
    todo: d => [d.keys.length === 1 ? `Move ${d.keys[0]} to a password manager.` : 'Move these keys to a password manager.', `Then replace ${d.keys.length === 1 ? 'it' : 'them'} here with an environment variable.`],
  },
  changes: {
    name: () => 'Work only on this Mac', sub: d => `Git, ${plural(d.n, 'project')}`,
    title: d => d.here ? 'Work exists only on this Mac' : `Work in ${plural(d.n, 'project')} exists only here`,
    say: () => 'Only on this Mac',
    why: () => 'If this Mac breaks, this work is gone.',
    todo: d => [d.noRemote ? 'Create a repository online, then push.' : d.commits ? 'Push it from its folder: git push' : 'Commit the edits you want to keep, then push.'],
  },
  hook: {
    name: d => d.app, sub: d => `${d.n} leftover ${!d.plugins ? d.n === 1 ? 'hook' : 'hooks' : d.plugins === d.n ? d.n === 1 ? 'plugin' : 'plugins' : 'items'}`,
    title: d => (d.n === 1 ? `Leftover ${d.plugins ? 'plugin' : 'hook'} from removed app (${d.app})` : `${d.n} leftover ${!d.plugins ? 'hooks' : d.plugins === d.n ? 'plugins' : 'items'} from ${d.app}`),
    say: d => `${d.app} is not installed anymore`,
    why: d => d.unused ? 'What it added is still here, but no setting uses it.' : 'What it added is still here, and your AI tools may still try to run it.',
    todo: () => ['If you no longer use the app, delete what it added.'],
  },
  shortcut: {
    name: d => d.name || 'Skill shortcut', sub: () => 'broken skill shortcut',
    title: d => d.name ? `Broken skill shortcut: ${d.name}` : 'Skill shortcut points to nothing',
    say: () => 'It points to a skill that is gone',
    why: () => 'Your AI tools skip it.',
    todo: () => ['You can delete the shortcut if you do not need the skill.'],
  },
  broken: {
    name: d => d.file, sub: (d, tool) => ['can\'t be read', tool].filter(Boolean).join(', '),
    title: d => `${d.file} can't be read`,
    say: () => 'This file could not be read',
    why: () => 'It may hold a typo, so what is set in it may not work.',
    todo: () => ['Open it in an editor and look for a missing quote or bracket.'],
  },
}
