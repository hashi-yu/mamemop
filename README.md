<div align="center">
  <br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/hashi-yu/mamemop/HEAD/assets/logo-dark.svg">
    <img src="https://raw.githubusercontent.com/hashi-yu/mamemop/HEAD/assets/logo-light.svg" alt="mamemop" width="340">
  </picture>
  <br><br>
  <p><b>A small bean with a mop for your AI coding agents.</b></p>
  <p>
    <a href="https://www.npmjs.com/package/mamemop"><img src="https://img.shields.io/npm/v/mamemop?color=4f981a&amp;labelColor=14301a" alt="npm version"></a>
    <img src="https://img.shields.io/badge/node-%E2%89%A5%2020-4f981a?labelColor=14301a" alt="Node.js 20 or newer">
    <img src="https://img.shields.io/badge/os-macOS-4f981a?labelColor=14301a" alt="macOS">
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-4f981a?labelColor=14301a" alt="MIT License"></a>
  </p>
</div>

mamemop lives in your terminal and keeps track of what you installed across Claude Code, Codex, Antigravity, pi, and OpenCode. Look inside your skills, hooks, plugins, MCP servers, config files, and Git worktrees. Turn skills on or off, delete the ones you no longer want, and undo if you change your mind.

The name is *mame* (豆, a bean, and *まめ*, taking steady care of small things) + *mop*.

**100% local.** mamemop itself makes no network calls and has no telemetry. It reads the files on your Mac, and changes one only after you confirm.

<p align="center">
  <img src="https://raw.githubusercontent.com/hashi-yu/mamemop/HEAD/assets/tui.svg" alt="mamemop tui in three columns: kinds of things, what is worth a look, and the details of an exposed key, with the bean at the bottom left" width="100%">
</p>

## Quick Start

```bash
npx mamemop          # open the TUI
npx mamemop status   # quick check, no TUI
```

Needs macOS, Node.js 20+, and a 24-bit color terminal (Ghostty, WezTerm, kitty, iTerm2).

## What it does

<p align="center">
  <img src="https://raw.githubusercontent.com/hashi-yu/mamemop/HEAD/assets/bean-happy.svg" alt="All tidy!" width="54">
  &nbsp;&nbsp;&nbsp;
  <img src="https://raw.githubusercontent.com/hashi-yu/mamemop/HEAD/assets/bean-curious.svg" alt="Psst!" width="54">
  &nbsp;&nbsp;&nbsp;
  <img src="https://raw.githubusercontent.com/hashi-yu/mamemop/HEAD/assets/bean-worried.svg" alt="Oops!" width="54">
</p>

A little pixel bean sits below the list of kinds and watches your setup with you. Active skills sprout, off skills stay asleep, exposed keys get an "Oops!", clutter gets a "Psst!", and private values stay covered ("Shh.").

- Shows the real on/off state Claude Code and Codex actually load, and what your OpenCode settings turn off, including which file turned a skill off.
- Folds skills and hooks that belong together into one row, and points out copies of the same skill that differ.
- Turns a whole group of skills on or off with `o`, after a preview, and takes it all back with one `u`.
- Turns a single skill on or off at once with `o`, in Claude Code, Codex, and OpenCode, and back with `u`. When there is something to know first, such as another copy with the same name, it shows a preview instead.
- Turns an MCP server on or off with `o`, after a preview, and back with `u`. It only changes settings that are yours alone: a file that a project shares is never touched.
- Previews every delete before writing, stops if a change would break another setup, and keeps your later edits when you undo.
- Flags exposed keys, bloated chat memory, and unpushed Git work.
- Runs on plain Node.js with zero dependencies.

<p align="center">
  <img src="https://raw.githubusercontent.com/hashi-yu/mamemop/HEAD/assets/skills.svg" alt="mamemop Skills screen: active and sleeping skills across Claude Code and Codex, with details and the bean at the bottom left" width="100%">
  <br>
  <sub>See which skills are awake, turn one on or off at once, or delete it after a preview.</sub>
</p>

## License

[MIT](LICENSE)
