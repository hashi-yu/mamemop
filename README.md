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
  <img src="https://raw.githubusercontent.com/hashi-yu/mamemop/HEAD/assets/tui.svg" alt="mamemop tui home screen: a list on the left, and what is behind the selected row on the right" width="100%">
</p>

## Features

- **Everything in one place:** Skills, hooks, plugins, MCP servers, config files, and Git worktrees.
- **All tools or one at a time:** A list on the left, what is behind it on the right. `Tab` goes from tool to tool.
- **Catches what you miss:** Exposed keys, bloated chat memory, and Git work you never pushed.
- **Safe cleanup:** Preview with `f`, confirm to apply, undo with `u`. Nothing changes until you confirm.
- **Fast and tiny:** Plain Node.js. No install step, and secrets are hidden in everything it shows.

<p align="center">
  <img src="https://raw.githubusercontent.com/hashi-yu/mamemop/HEAD/assets/memory.svg" alt="mamemop Chat Memory screen: instructions and skills ranked by size, with bars" width="80%">
  <br>
  <sub>What fills a chat before you type anything.</sub>
</p>

## Quick Start

You need macOS and Node.js 20 or newer.

```bash
npx mamemop          # browse interactively
npx mamemop status   # quick health check
```

In an interactive terminal, `mamemop` on its own opens the TUI, the same as `mamemop tui`. It needs a window of at least 110 x 24; every other command works at any size. When piped, run without a terminal, or given `--json`, it prints the `status` health check instead, so scripts keep working.

Or run it from source:

```bash
git clone https://github.com/hashi-yu/mamemop.git
node mamemop/mamemop.mjs
```

## More

**Keys:** `↑` `↓` move, `Enter` open or read, `←` back, `Esc` close, `Tab` next tool, `p` this project or all Mac, `/` search, `f` preview fix, `u` undo, `t` next theme, `r` refresh, `?` all keys, `q` quit.

**Themes:** `bean` (the default), `berry`, `citrus`, `peach`, `matcha`, `playdate`, `honey`, `strawberry`, `arcade` and `sand`. Press `t` to switch; only that saves the name, in `$XDG_CONFIG_HOME/mamemop/theme` when `XDG_CONFIG_HOME` is an absolute path, otherwise `~/.config/mamemop/theme`. `npx mamemop --theme berry` or `MAMEMOP_THEME=berry` picks one for a single start and saves nothing.

**Icons:** Ghostty, WezTerm, kitty and Orca get Nerd Font icons outside tmux, screen and zellij; other terminals, or any inside those, get plain ones. `--icons nerd` or `--icons plain` (or `MAMEMOP_ICONS`) decides it yourself.

**Commands:** inspect with `status`, `skills`, `mcp`, or `worktrees`. Diagnose with `audit` or `bloat`. Tidy with `clean` or `fix`, which only preview unless you add `--apply`. See them all with `npx mamemop --help`.

**Repos in other folders:** set `MAMEMOP_REPO_ROOTS="$HOME/clients:/path/to/repos"`.

**Moved config folders:** `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `PI_CODING_AGENT_DIR` are respected for reading and credential protection; write commands (`clean`, `fix`, `backup`) ignore them and use the default `~/.claude`, `~/.codex` and `~/.pi/agent` folders.

**Tests:** `npm test` and `npm run test:pty`.

## License

[MIT](LICENSE)
