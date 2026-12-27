<div align="center">
  <br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/hashi-yu/mamemop/HEAD/assets/logo-dark.svg">
    <img src="https://raw.githubusercontent.com/hashi-yu/mamemop/HEAD/assets/logo-light.svg" alt="mamemop" width="340">
  </picture>
  <br><br>
  <p><b>See and tidy every AI coding agent setup on your Mac.</b></p>
  <p>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-57606a" alt="MIT License"></a>
    <img src="https://img.shields.io/badge/node-%E2%89%A5%2020-57606a" alt="Node.js 20 or newer">
    <img src="https://img.shields.io/badge/dependencies-0-57606a" alt="Zero dependencies">
  </p>
</div>

mamemop is a fast, zero-dependency CLI and interactive TUI for macOS. It shows what is installed across Claude Code, Codex, Antigravity, pi, and OpenCode, and what needs your attention.

The name combines *mame* (豆, a tiny bean, and *まめ*, taking steady care of small details) with *mop*.

<p align="center">
  <img src="https://raw.githubusercontent.com/hashi-yu/mamemop/HEAD/assets/tui.svg" alt="mamemop tui in three columns: kinds of things, what is worth a look, and the details of an exposed key, with the bean below" width="100%">
</p>

## Features

- **Everything in one place:** Skills, hooks, plugins, MCP servers, config files, and Git worktrees.
- **Three calm columns:** Pick a kind, pick an item, read the details. `Tab` goes from agent to agent, and a tiny bean tells you how things look.
- **Catches what you miss:** Exposed keys, bloated chat memory, and Git work you never pushed.
- **Safe cleanup:** Preview with `f`, confirm to apply, undo with `u`. Nothing changes until you confirm.
- **Fast and tiny:** Plain Node.js. No install step, and secrets are hidden in everything it shows.

<p align="center">
  <img src="https://raw.githubusercontent.com/hashi-yu/mamemop/HEAD/assets/memory.svg" alt="mamemop Chat Memory screen: each AI tool with a bar for its size, and its instructions and skills beside it" width="80%">
  <br>
  <sub>What fills a chat before you type anything.</sub>
</p>

## Quick Start

You need macOS and Node.js 20 or newer.

```bash
npx mamemop          # browse interactively
npx mamemop status   # quick health check
```

In an interactive terminal, `mamemop` on its own opens the TUI, the same as `mamemop tui`. It needs a window of at least 110 x 24 and a terminal with 24-bit color, such as Ghostty, WezTerm, kitty or iTerm2; every other command works anywhere. Does yours have 24-bit color, but mamemop does not see it? Start it with `COLORTERM=truecolor mamemop`. When piped, run without a terminal, or given `--json`, it prints the `status` health check instead, so scripts keep working.

Or run it from source:

```bash
git clone https://github.com/hashi-yu/mamemop.git
node mamemop/mamemop.mjs
```

## More

**Keys:** `↑` `↓` move, `→` or `Enter` next column or read, `←` back, `Esc` close, `Tab` next agent, `p` this project or all Mac, `/` search, `f` preview fix, `u` undo, `t` next theme, `r` refresh, `?` all keys, `q` quit.

**Themes:** `green` bean (the default) and `gray` bean, each for dark and light terminals. Press `t` to switch; only that saves the name, in `$XDG_CONFIG_HOME/mamemop/theme` when `XDG_CONFIG_HOME` is an absolute path, otherwise `~/.config/mamemop/theme`. `npx mamemop --theme gray` or `MAMEMOP_THEME=gray` picks one for a single start and saves nothing. Names of earlier themes give `green`. mamemop asks your terminal whether it is dark or light; `--background dark` or `--background light` (or `MAMEMOP_BACKGROUND`) decides it yourself.

**Icons:** Ghostty, WezTerm, kitty and Orca get Nerd Font icons outside tmux, screen and zellij; other terminals, or any inside those, get plain ones. The bean itself shows up in terminals that can draw kitty images, such as Ghostty and kitty. `--icons nerd` or `--icons plain` (or `MAMEMOP_ICONS`) decides it yourself.

**Commands:** inspect with `status`, `skills`, `mcp`, or `worktrees`. Diagnose with `audit` or `bloat`. Tidy with `clean` or `fix`, which only preview unless you add `--apply`. See them all with `npx mamemop --help`.

**Repos in other folders:** set `MAMEMOP_REPO_ROOTS="$HOME/clients:/path/to/repos"`.

**Moved config folders:** `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `PI_CODING_AGENT_DIR` are respected for reading and credential protection; write commands (`clean`, `fix`, `backup`) ignore them and use the default `~/.claude`, `~/.codex` and `~/.pi/agent` folders.

**Tests:** `npm test` and `npm run test:pty`.

## License

[MIT](LICENSE)
