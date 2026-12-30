// projectRoot() filesystem resolution and memoization: no git subprocesses. Run: npm test
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { claudeConfigDir, codexHome, piAgentDir } from '../src/config-roots.mjs'
import { safeReadPreview } from '../src/redact.mjs'

const MODULE = new URL('../src/collect-extra.mjs', import.meta.url).href
const COLLECT = new URL('../src/collect.mjs', import.meta.url).href
const LOADER = new URL('../src/tui-loader.mjs', import.meta.url).href
const CONFIG_ENV = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR']
const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()

function probeDir(t, name) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mamemop-rootcache-${name}-`)))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bin = path.join(root, 'bin')
  const log = path.join(root, 'git.log')
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$GIT_LOG"\nexec "$REAL_GIT" "$@"\n`)
  fs.chmodSync(path.join(bin, 'git'), 0o755)
  const env = {
    ...process.env,
    HOME: root,
    GIT_LOG: log,
    REAL_GIT: realGit,
    GIT_CEILING_DIRECTORIES: root,
    PATH: bin + ':' + process.env.PATH,
  }
  for (const k of CONFIG_ENV) delete env[k]
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
  const run = (body, cwd = root) => {
    const script = `const path = await import('node:path'); const mod = await import(${JSON.stringify(MODULE)}); const { projectRoot, clearProjectRootCache, collectWorktrees } = mod; ${body}`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd, env, encoding: 'utf8', timeout: 15000 })
    assert.equal(r.error, undefined, String(r.error))
    assert.equal(r.status, 0, r.stderr)
    return r.stdout
  }
  return { root, run, calls, env }
}

function gitWorktreeEntries(repo, env = process.env) {
  const r = spawnSync(realGit, ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', env })
  assert.equal(r.status, 0, r.stderr)
  const entries = []
  let cur = null
  const flush = () => {
    if (!cur || !cur.path) return
    entries.push({
      path: cur.path,
      head: cur.head || null,
      branch: cur.branch ? cur.branch.replace(/^refs\/heads\//, '') : null,
      isBare: !!cur.isBare,
      detached: !!cur.detached,
      locked: !!cur.locked,
      prunable: !!cur.prunable,
    })
  }
  for (const line of r.stdout.split('\n')) {
    if (line.trim() === '') { flush(); cur = null; continue }
    const gap = line.indexOf(' ')
    const key = gap < 0 ? line : line.slice(0, gap)
    const value = gap < 0 ? '' : line.slice(gap + 1)
    if (key === 'worktree') { flush(); cur = { path: value }; continue }
    if (!cur) continue
    if (key === 'HEAD') cur.head = value
    else if (key === 'branch') cur.branch = value
    else if (key === 'bare') cur.isBare = true
    else if (key === 'detached') cur.detached = true
    else if (key === 'locked') cur.locked = true
    else if (key === 'prunable') cur.prunable = true
  }
  flush()
  return entries
}

test('projectRoot resolves the git toplevel via filesystem reads and memoizes repeated calls', t => {
  const h = probeDir(t, 'repo')
  const repo = path.join(h.root, 'repo')
  const sub = path.join(repo, 'sub', 'dir')
  const deeper = path.join(sub, 'deep')
  fs.mkdirSync(deeper, { recursive: true })
  execFileSync(realGit, ['init', '-q', repo])
  const out = JSON.parse(h.run(`
    const repo = ${JSON.stringify(repo)};
    const sub = ${JSON.stringify(sub)};
    const deeper = ${JSON.stringify(deeper)};
    const results = {
      root: projectRoot(repo),
      sub: projectRoot(sub),
      slash: projectRoot(sub + '/'),
      dot: projectRoot(path.join(sub, '.')),
      deeper: projectRoot(deeper),
      cwd: projectRoot(),
    };
    clearProjectRootCache();
    const afterClear = projectRoot(sub);
    console.log(JSON.stringify({ results, afterClear }));
  `, sub))
  assert.deepEqual(out.results, {
    root: { abs: repo, repoRoot: repo },
    sub: { abs: sub, repoRoot: repo },
    slash: { abs: sub, repoRoot: repo },
    dot: { abs: sub, repoRoot: repo },
    deeper: { abs: deeper, repoRoot: repo },
    cwd: { abs: sub, repoRoot: repo },
  })
  assert.deepEqual(out.afterClear, { abs: sub, repoRoot: repo })
  assert.equal(h.calls().length, 0, 'filesystem resolution must not spawn git')
})

test('projectRoot returns null for non-git, missing and file paths without spawning git', t => {
  const h = probeDir(t, 'plain')
  const plain = path.join(h.root, 'plain', 'dir')
  const missing = path.join(h.root, 'missing')
  const file = path.join(h.root, 'not-a-dir')
  fs.mkdirSync(plain, { recursive: true })
  fs.writeFileSync(file, 'x')
  const out = JSON.parse(h.run(`
    const plain = ${JSON.stringify(plain)};
    const missing = ${JSON.stringify(missing)};
    const file = ${JSON.stringify(file)};
    const results = [projectRoot(plain), projectRoot(plain + '/'), projectRoot(path.join(plain, '.')), projectRoot(missing), projectRoot(file)];
    console.log(JSON.stringify(results));
  `))
  assert.deepEqual(out, [
    ...Array(3).fill({ abs: plain, repoRoot: null }),
    { abs: missing, repoRoot: null },
    { abs: file, repoRoot: null },
  ])
  assert.equal(h.calls().length, 0, 'non-git lookups must not spawn git')
})

test('projectRoot resolves linked worktrees and submodule gitfiles with relative and absolute paths', t => {
  const h = probeDir(t, 'linked')
  const main = path.join(h.root, 'Projects', 'main')
  const mainGit = path.join(main, '.git')
  fs.mkdirSync(mainGit, { recursive: true })

  // Relative gitdir and relative commondir, queried from a nested subdirectory.
  const relGitDir = path.join(mainGit, 'worktrees', 'rel')
  const relWt = path.join(h.root, 'worktrees', 'rel')
  const relDeep = path.join(relWt, 'src', 'deep')
  fs.mkdirSync(relGitDir, { recursive: true })
  fs.writeFileSync(path.join(relGitDir, 'commondir'), '../..\n')
  fs.mkdirSync(relDeep, { recursive: true })
  fs.writeFileSync(path.join(relWt, '.git'), `gitdir: ${path.relative(relWt, relGitDir)}\n`)

  // Absolute gitdir and relative commondir.
  const absGitDir = path.join(mainGit, 'worktrees', 'abs')
  const absWt = path.join(h.root, 'worktrees', 'abs')
  const absDeep = path.join(absWt, 'nested')
  fs.mkdirSync(absGitDir, { recursive: true })
  fs.writeFileSync(path.join(absGitDir, 'commondir'), '../..\n')
  fs.mkdirSync(absDeep, { recursive: true })
  fs.writeFileSync(path.join(absWt, '.git'), `gitdir: ${absGitDir}\n`)

  // Absolute gitdir and absolute commondir.
  const absCommonGitDir = path.join(mainGit, 'worktrees', 'abs-common')
  const absCommonWt = path.join(h.root, 'worktrees', 'abs-common')
  fs.mkdirSync(absCommonGitDir, { recursive: true })
  fs.writeFileSync(path.join(absCommonGitDir, 'commondir'), `${mainGit}\n`)
  fs.mkdirSync(absCommonWt, { recursive: true })
  fs.writeFileSync(path.join(absCommonWt, '.git'), `gitdir: ${absCommonGitDir}\n`)

  // Nested gitdir with relative commondir and relative gitdir path.
  const nestedGitDir = path.join(mainGit, 'worktrees', 'group', 'nested')
  const nestedWt = path.join(h.root, 'worktrees', 'nested')
  fs.mkdirSync(nestedGitDir, { recursive: true })
  fs.writeFileSync(path.join(nestedGitDir, 'commondir'), '../../..\n')
  fs.mkdirSync(nestedWt, { recursive: true })
  fs.writeFileSync(path.join(nestedWt, '.git'), `gitdir: ${path.relative(nestedWt, nestedGitDir)}\n`)

  // Submodule gitfile without commondir: the gitdir is its own common dir.
  const submoduleGitDir = path.join(mainGit, 'modules', 'sub')
  const submodule = path.join(main, 'sub')
  const submoduleDeep = path.join(submodule, 'deep')
  fs.mkdirSync(submoduleGitDir, { recursive: true })
  fs.mkdirSync(submoduleDeep, { recursive: true })
  fs.writeFileSync(path.join(submodule, '.git'), `gitdir: ${path.relative(submodule, submoduleGitDir)}\n`)

  const dirs = {
    rel: relWt,
    relDeep,
    abs: absWt,
    absDeep,
    absCommon: absCommonWt,
    nested: nestedWt,
    submodule,
    submoduleDeep,
  }
  const expected = {
    rel: relWt,
    relDeep: relWt,
    abs: absWt,
    absDeep: absWt,
    absCommon: absCommonWt,
    nested: nestedWt,
    submodule,
    submoduleDeep: submodule,
  }
  const out = JSON.parse(h.run(`
    const dirs = ${JSON.stringify(dirs)};
    const results = Object.fromEntries(Object.entries(dirs).map(([k, d]) => [k, projectRoot(d)]));
    console.log(JSON.stringify(results));
  `))
  for (const [key, dir] of Object.entries(dirs)) {
    assert.deepEqual(out[key], { abs: dir, repoRoot: expected[key] }, key)
  }
  assert.equal(h.calls().length, 0, 'linked worktree resolution must not spawn git')
})

test('projectRoot treats malformed, unreadable and non-regular .git entries as null without spawning or hanging', t => {
  const h = probeDir(t, 'malformed')
  const targetFile = path.join(h.root, 'target.txt')
  const validGitDir = path.join(h.root, 'valid-gitdir')
  fs.writeFileSync(targetFile, 'x')
  fs.mkdirSync(validGitDir, { recursive: true })

  const cases = {
    garbage: 'not a gitdir\n',
    empty: '',
    'no-path': 'gitdir:\n',
    'blank-path': 'gitdir:   \n',
    'missing-target': `gitdir: ${path.join(h.root, 'nowhere')}\n`,
    'file-target': `gitdir: ${targetFile}\n`,
  }
  const dirs = {}
  for (const [name, content] of Object.entries(cases)) {
    const dir = path.join(h.root, name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, '.git'), content)
    dirs[name] = dir
  }

  // A malformed .git stops upward discovery instead of falling through to an outer repo.
  const outer = path.join(h.root, 'outer')
  const inner = path.join(outer, 'inner', 'sub')
  fs.mkdirSync(path.join(outer, '.git'), { recursive: true })
  fs.mkdirSync(inner, { recursive: true })
  fs.writeFileSync(path.join(outer, 'inner', '.git'), 'broken\n')
  dirs.nestedMalformed = inner

  // FIFO .git must never be opened or block.
  const fifoDir = path.join(h.root, 'fifo')
  fs.mkdirSync(fifoDir, { recursive: true })
  execFileSync('mkfifo', [path.join(fifoDir, '.git')])
  dirs.fifo = fifoDir

  // Unreadable .git file with otherwise valid gitdir content.
  const unreadableDir = path.join(h.root, 'unreadable')
  const unreadableFile = path.join(unreadableDir, '.git')
  fs.mkdirSync(unreadableDir, { recursive: true })
  fs.writeFileSync(unreadableFile, `gitdir: ${validGitDir}\n`)
  fs.chmodSync(unreadableFile, 0o000)
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0
  if (!isRoot) dirs.unreadable = unreadableDir

  const out = JSON.parse(h.run(`
    const dirs = ${JSON.stringify(dirs)};
    const results = Object.fromEntries(Object.entries(dirs).map(([k, d]) => [k, projectRoot(d)]));
    console.log(JSON.stringify(results));
  `))
  fs.chmodSync(unreadableFile, 0o644)
  for (const [key, dir] of Object.entries(dirs)) {
    assert.deepEqual(out[key], { abs: dir, repoRoot: null }, key)
  }
  assert.equal(h.calls().length, 0, 'malformed .git handling must not spawn git')
})

test('collectWorktrees resolves standard repos and linked worktrees without git rev-parse spawns', t => {
  const h = probeDir(t, 'worktrees')
  const main = path.join(h.root, 'Projects', 'app')
  const linked = path.join(h.root, 'Projects', 'app-linked')
  const nested = path.join(linked, 'sub', 'dir')
  fs.mkdirSync(main, { recursive: true })
  execFileSync(realGit, ['init', '-q', '-b', 'main', main])
  fs.writeFileSync(path.join(main, 'README.md'), '# app\n')
  execFileSync(realGit, ['-C', main, 'add', '.'])
  execFileSync(realGit, ['-C', main, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init'])
  execFileSync(realGit, ['-C', main, 'worktree', 'add', '-q', '-b', 'feature/linked', linked])
  // Rewrite the linked .git file with a relative gitdir to cover relative resolution too.
  const rawGitDir = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(path.join(linked, '.git'), 'utf8'))[1].trim()
  const linkedGitDir = path.resolve(linked, rawGitDir)
  fs.writeFileSync(path.join(linked, '.git'), `gitdir: ${path.relative(linked, linkedGitDir)}\n`)
  fs.mkdirSync(nested, { recursive: true })

  const out = JSON.parse(h.run(`
    const out = {
      fromMain: collectWorktrees({ cwd: ${JSON.stringify(main)} }),
      fromLinkedNested: collectWorktrees({ cwd: ${JSON.stringify(nested)} }),
    };
    console.log(JSON.stringify(out));
  `))
  for (const result of Object.values(out)) {
    assert.equal(result.totals.repos, 1)
    assert.equal(result.totals.worktrees, 2)
    assert.equal(result.totals.linked, 1)
    assert.equal(result.totals.missing, 0)
    assert.deepEqual(result.rows.map(r => r.path).sort(), ['~/Projects/app', '~/Projects/app-linked'])
    assert.deepEqual(result.rows.map(r => r.repo), ['app', 'app'])
    assert.deepEqual(result.rows.map(r => r.isMain), [true, false])
  }
  const calls = h.calls()
  assert.equal(calls.filter(c => c.includes('rev-parse')).length, 0, 'no git rev-parse subprocesses')
  assert.ok(calls.some(c => c.includes('worktree list')), 'worktree listing still uses git')
})

test('collectWorktrees skips non-git directories and invalid .git entries without spawning git', t => {
  const h = probeDir(t, 'worktrees-invalid')
  const plain = path.join(h.root, 'plain', 'sub')
  fs.mkdirSync(plain, { recursive: true })
  const out = JSON.parse(h.run(`
    const out = {
      plain: collectWorktrees({ cwd: ${JSON.stringify(plain)} }),
    };
    console.log(JSON.stringify(out));
  `))
  assert.deepEqual(out.plain, { rows: [], totals: { repos: 0, worktrees: 0, linked: 0, dirty: 0, prunable: 0, missing: 0 } })
  assert.equal(h.calls().length, 0, 'non-git directories must not spawn git')

  const bad = path.join(h.root, 'Projects', 'bad')
  const fifo = path.join(h.root, 'Projects', 'fifo')
  fs.mkdirSync(bad, { recursive: true })
  fs.mkdirSync(fifo, { recursive: true })
  fs.writeFileSync(path.join(bad, '.git'), 'garbage\n')
  execFileSync('mkfifo', [path.join(fifo, '.git')])
  const invalid = JSON.parse(h.run(`
    console.log(JSON.stringify(collectWorktrees({ cwd: ${JSON.stringify(h.root)} })));
  `))
  assert.deepEqual(invalid.rows, [])
  assert.equal(invalid.totals.repos, 0)
  assert.equal(h.calls().length, 0, 'invalid .git entries must not spawn git')
})

test('collectWorktrees reads standard main worktrees from HEAD and refs without spawning git worktree list', t => {
  const h = probeDir(t, 'worktrees-direct')
  const projects = path.join(h.root, 'Projects')
  fs.mkdirSync(projects, { recursive: true })
  const init = (name, setup) => {
    const repo = path.join(projects, name)
    fs.mkdirSync(repo)
    execFileSync(realGit, ['init', '-q', '-b', 'main', repo])
    setup(repo)
    return repo
  }
  const commit = repo => execFileSync(realGit, ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'])
  const normal = init('normal', repo => { commit(repo); fs.writeFileSync(path.join(repo, 'dirty.txt'), 'x') })
  const detached = init('detached', repo => { commit(repo); execFileSync(realGit, ['-C', repo, 'checkout', '-q', '--detach']) })
  const packed = init('packed', repo => {
    commit(repo)
    execFileSync(realGit, ['-C', repo, 'checkout', '-q', '-b', 'feature'])
    execFileSync(realGit, ['-C', repo, 'branch', '-f', 'main', 'HEAD'])
    execFileSync(realGit, ['-C', repo, 'pack-refs', '--all', '--prune'])
  })
  const unborn = init('unborn', () => {})
  const sub = path.join(normal, 'sub', 'deep')
  fs.mkdirSync(sub, { recursive: true })
  const repos = [normal, detached, packed, unborn]

  const out = JSON.parse(h.run(`
    const out = {
      fromHome: collectWorktrees({ cwd: ${JSON.stringify(h.root)} }),
      fromSub: collectWorktrees({ cwd: ${JSON.stringify(sub)} }),
    };
    console.log(JSON.stringify(out));
  `))
  assert.deepEqual(out.fromSub, out.fromHome, 'a subdirectory finds the same worktrees')

  const byPath = new Map(out.fromHome.rows.map(row => [row.path, row]))
  const expectedPaths = new Set()
  for (const repo of repos) {
    const entries = gitWorktreeEntries(repo, h.env)
    entries.forEach((entry, i) => {
      const short = p => p.replace(h.root, '~')
      const expected = {
        repo: path.basename(entries[0].path),
        repoPath: short(entries[0].path),
        path: short(entry.path),
        exists: fs.existsSync(entry.path),
        branch: entry.branch,
        head: entry.head,
        isMain: i === 0,
        isBare: entry.isBare,
        detached: entry.detached,
        locked: entry.locked,
        prunable: entry.prunable,
      }
      const row = byPath.get(expected.path)
      assert.ok(row, `missing ${expected.path}`)
      expectedPaths.add(expected.path)
      for (const [key, value] of Object.entries(expected)) assert.equal(row[key], value, `${expected.repo} ${key}`)
      const dirty = [normal, detached, packed, unborn].includes(repo) ? (repo === normal ? 1 : 0) : null
      assert.equal(row.dirtyCount, dirty, `${expected.repo} dirtyCount`)
    })
  }
  assert.equal(byPath.size, expectedPaths.size)
  assert.equal(out.fromHome.totals.repos, repos.length)

  const calls = h.calls()
  assert.equal(calls.filter(c => c.includes('worktree list')).length, 0, 'single-worktree repos do not spawn git worktree list')
  assert.ok(calls.length > 0, 'dirty checks still use git status')
  assert.ok(calls.every(c => c.includes(' status --porcelain')), calls.join('\n'))
  assert.equal(calls.length, repos.length * 2, 'one git status per worktree and pass')
})

test('collectWorktrees falls back to git worktree list for linked, locked and prunable worktrees', t => {
  const h = probeDir(t, 'worktrees-linked-parity')
  const projects = path.join(h.root, 'Projects')
  const main = path.join(projects, 'app')
  const linked = path.join(projects, 'app-linked')
  const gone = path.join(projects, 'app-gone')
  const moved = path.join(h.root, 'app-gone-moved')
  fs.mkdirSync(main, { recursive: true })
  execFileSync(realGit, ['init', '-q', '-b', 'main', main])
  fs.writeFileSync(path.join(main, 'README.md'), '# app\n')
  execFileSync(realGit, ['-C', main, 'add', '.'])
  execFileSync(realGit, ['-C', main, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init'])
  execFileSync(realGit, ['-C', main, 'worktree', 'add', '-q', '-b', 'feature/locked', linked])
  execFileSync(realGit, ['-C', main, 'worktree', 'add', '-q', '-b', 'feature/gone', gone])
  execFileSync(realGit, ['-C', main, 'worktree', 'lock', linked])
  fs.renameSync(gone, moved)
  fs.mkdirSync(path.join(linked, 'sub'), { recursive: true })
  fs.writeFileSync(path.join(linked, 'dirty.txt'), 'x')

  const out = JSON.parse(h.run(`
    console.log(JSON.stringify(collectWorktrees({ cwd: ${JSON.stringify(path.join(linked, 'sub'))} })));
  `))
  const entries = gitWorktreeEntries(main, h.env)
  assert.deepEqual(out.rows.map(r => r.path), entries.map(e => e.path.replace(h.root, '~')))
  assert.equal(out.totals.repos, 1)
  assert.equal(out.totals.linked, 2)
  assert.equal(out.totals.prunable, 1)
  assert.equal(out.totals.missing, 1)
  assert.deepEqual(out.rows.map(r => [r.isMain, r.branch, r.head, r.locked, r.prunable, r.exists, r.dirtyCount]), entries.map(e => [
    e.path === entries[0].path, e.branch, e.head, e.locked, e.prunable, fs.existsSync(e.path), e.path === linked ? 1 : (e.path === main ? 0 : null),
  ]))
  assert.ok(h.calls().some(c => c.includes('worktree list')), 'linked worktrees still use git')
})

test('collectWorktrees falls back for bare, sha256 and unusual refs while standard repos stay direct', t => {
  const h = probeDir(t, 'worktrees-fallback')
  const projects = path.join(h.root, 'Projects')
  fs.mkdirSync(projects, { recursive: true })
  const init = (name, setup) => {
    const repo = path.join(projects, name)
    fs.mkdirSync(repo)
    setup(repo)
    return repo
  }
  const commit = repo => execFileSync(realGit, ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'])
  const normal = init('normal', repo => {
    execFileSync(realGit, ['init', '-q', '-b', 'main', repo])
    commit(repo)
  })
  const bare = init('bare', repo => execFileSync(realGit, ['init', '-q', '--bare', path.join(repo, '.git')]))
  const alias = init('alias', repo => {
    execFileSync(realGit, ['init', '-q', '-b', 'main', repo])
    commit(repo)
    execFileSync(realGit, ['-C', repo, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/main'])
    execFileSync(realGit, ['-C', repo, 'symbolic-ref', 'HEAD', 'refs/heads/alias'])
  })
  let sha256 = null
  try {
    sha256 = init('sha256', repo => {
      execFileSync(realGit, ['init', '-q', '-b', 'main', '--object-format=sha256', repo])
      commit(repo)
    })
  } catch {
    fs.rmSync(path.join(projects, 'sha256'), { recursive: true, force: true })
  }

  const out = JSON.parse(h.run(`
    console.log(JSON.stringify(collectWorktrees({ cwd: ${JSON.stringify(h.root)} })));
  `))
  const fallbackRepos = [bare, alias, ...(sha256 ? [sha256] : [])]
  const expectedPaths = new Set()
  for (const repo of [...fallbackRepos, normal]) {
    for (const entry of gitWorktreeEntries(repo, h.env)) {
      const short = p => p.replace(h.root, '~')
      const row = out.rows.find(r => r.path === short(entry.path))
      assert.ok(row, `missing ${entry.path}`)
      expectedPaths.add(row.path)
      assert.equal(row.repoPath, short(gitWorktreeEntries(repo, h.env)[0].path))
      assert.equal(row.branch, entry.branch)
      assert.equal(row.head, entry.head)
      assert.equal(row.isBare, entry.isBare)
      assert.equal(row.locked, entry.locked)
      assert.equal(row.prunable, entry.prunable)
      assert.equal(row.exists, fs.existsSync(entry.path))
    }
  }
  assert.equal(out.rows.length, expectedPaths.size)

  const calls = h.calls()
  const listed = calls.filter(c => c.includes('worktree list'))
  assert.equal(listed.length, fallbackRepos.length, 'one fallback per bare, sha256 or unusual repo')
  assert.ok(listed.some(c => c.includes(bare)), 'bare repo falls back')
  assert.ok(listed.some(c => c.includes(alias)), 'symbolic loose ref falls back')
  if (sha256) assert.ok(listed.some(c => c.includes(sha256)), 'sha256 repo falls back')
  assert.ok(!listed.some(c => c.includes(normal)), 'standard repo does not spawn git worktree list')
})

test('collectWorktrees never opens credentials through Git metadata links', t => {
  const h = probeDir(t, 'worktrees-credentials')
  const targets = []
  for (const kind of ['direct', 'intermediate']) {
    for (const name of ['HEAD', 'config', 'packed-refs', 'refs/heads/main', '.git', 'commondir']) {
      const repo = path.join(h.root, 'Projects', kind + '-' + path.basename(name))
      const dotGit = path.join(repo, '.git')
      const gitDir = name === 'commondir' ? path.join(repo, 'metadata') : dotGit
      fs.mkdirSync(repo, { recursive: true })
      if (name !== '.git') {
        fs.mkdirSync(path.join(gitDir, 'refs', 'heads'), { recursive: true })
        if (name === 'commondir') fs.writeFileSync(dotGit, 'gitdir: metadata\n')
        if (name !== 'HEAD') fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
        if (name !== 'config') fs.writeFileSync(path.join(gitDir, 'config'), '[core]\n bare = false\n')
      }
      const auth = path.join(repo, 'auth.json')
      const target = kind === 'direct' ? auth : path.join(repo, 'payload')
      fs.writeFileSync(target, 'worktree-sentinel')
      targets.push(target)
      if (kind === 'intermediate') fs.symlinkSync('payload', auth)
      fs.symlinkSync(auth, name === '.git' ? dotGit : path.join(gitDir, name))
    }
  }
  const out = JSON.parse(h.run(`
    const { default: fs } = await import('node:fs')
    const targets = new Set(${JSON.stringify(targets)})
    const reads = []
    const read = fs.readFileSync
    fs.readFileSync = (file, ...args) => {
      if (fs.existsSync(file) && targets.has(fs.realpathSync(file))) reads.push(path.relative(process.cwd(), file))
      return read(file, ...args)
    }
    console.log(JSON.stringify({ result: collectWorktrees(), reads }))
  `))
  assert.deepEqual(out.reads, [])
  assert.doesNotMatch(JSON.stringify(out.result), /worktree-sentinel/)
  assert.deepEqual(h.calls(), [], 'blocked files must not reach git')
})

test('collectWorktrees skips FIFO HEAD, refs and config without spawning git or hanging', t => {
  const h = probeDir(t, 'worktrees-fifo')
  const projects = path.join(h.root, 'Projects')
  fs.mkdirSync(projects, { recursive: true })
  for (const kind of ['HEAD', 'loose', 'packed', 'config']) {
    const repo = path.join(projects, `fifo-${kind.toLowerCase()}`)
    fs.mkdirSync(repo)
    execFileSync(realGit, ['init', '-q', '-b', 'main', repo])
    execFileSync(realGit, ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'])
    const file = {
      HEAD: path.join(repo, '.git', 'HEAD'),
      loose: path.join(repo, '.git', 'refs', 'heads', 'main'),
      packed: path.join(repo, '.git', 'packed-refs'),
      config: path.join(repo, '.git', 'config'),
    }[kind]
    if (kind === 'packed') fs.rmSync(path.join(repo, '.git', 'refs', 'heads', 'main'), { force: true })
    fs.rmSync(file, { force: true })
    execFileSync('mkfifo', [file])
  }
  const out = JSON.parse(h.run(`
    const started = Date.now();
    const result = collectWorktrees({ cwd: ${JSON.stringify(h.root)} });
    console.log(JSON.stringify({ result, ms: Date.now() - started }));
  `))
  assert.deepEqual(out.result, { rows: [], totals: { repos: 0, worktrees: 0, linked: 0, dirty: 0, prunable: 0, missing: 0 } })
  assert.ok(out.ms < 5000, `took ${out.ms}ms`)
  assert.equal(h.calls().length, 0, 'FIFO entries must not reach git')
})

test('worktrees, status and --json outputs match git worktree list without worktree list spawns for standard repos', t => {
  const h = probeDir(t, 'worktrees-cli')
  const tmp = path.join(h.root, 'tmp')
  const projects = path.join(h.root, 'Projects')
  const repo = path.join(projects, 'app')
  fs.mkdirSync(tmp, { recursive: true })
  fs.mkdirSync(repo, { recursive: true })
  execFileSync(realGit, ['init', '-q', '-b', 'main', repo])
  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'x')
  execFileSync(realGit, ['-C', repo, 'add', '.'])
  execFileSync(realGit, ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init'])
  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'changed')
  const env = { ...h.env, TMPDIR: tmp, NO_COLOR: '1' }
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../mamemop.mjs', import.meta.url)), ...args], { cwd: repo, env, encoding: 'utf8', timeout: 20000 })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout
  }
  const expected = gitWorktreeEntries(repo, h.env).map((entry, i) => ({
    repo: 'app', repoPath: '~/Projects/app', path: '~/Projects/app', exists: true, branch: entry.branch, head: entry.head,
    isMain: i === 0, isBare: false, detached: entry.detached, locked: false, prunable: false, dirtyCount: 1,
  }))
  assert.deepEqual(JSON.parse(cli('worktrees', '--json')), expected, 'worktrees --json matches git')
  assert.equal(h.calls().filter(c => c.includes('worktree list')).length, 0, 'worktrees --json avoids git worktree list')
  const status = JSON.parse(cli('status', '--json'))
  assert.equal(status.summary.worktrees, expected.length)
  assert.equal(status.summary.dirtyWorktrees, 1)
  assert.equal(status.summary.repoRoot, '~/Projects/app')
  assert.equal(h.calls().filter(c => c.includes('worktree list')).length, 0, 'status --json avoids git worktree list')
  const table = cli('worktrees')
  assert.match(table, /app +main +main dirty\(1\) +~\/Projects\/app/)
})

test('config root helpers read env at call time, trim, expand ~ and fall back on blanks', () => {
  const saved = Object.fromEntries(CONFIG_ENV.map(k => [k, process.env[k]]))
  try {
    for (const k of CONFIG_ENV) delete process.env[k]
    const home = os.homedir()
    assert.equal(claudeConfigDir(), path.resolve(home, '.claude'))
    assert.equal(codexHome(), path.resolve(home, '.codex'))
    assert.equal(piAgentDir(), path.resolve(home, '.pi/agent'))
    process.env.CLAUDE_CONFIG_DIR = '  ~/alt-claude  '
    process.env.CODEX_HOME = '~/alt-codex/../codex-root'
    process.env.PI_CODING_AGENT_DIR = '  /tmp/../custom-pi-root  '
    assert.equal(claudeConfigDir(), path.join(home, 'alt-claude'))
    assert.equal(codexHome(), path.resolve(home, 'codex-root'))
    assert.equal(piAgentDir(), '/custom-pi-root')
    for (const k of CONFIG_ENV) process.env[k] = '   '
    assert.equal(claudeConfigDir(), path.resolve(home, '.claude'))
    assert.equal(codexHome(), path.resolve(home, '.codex'))
    assert.equal(piAgentDir(), path.resolve(home, '.pi/agent'))
    assert.equal(claudeConfigDir('/home/other'), '/home/other/.claude')
  } finally {
    for (const k of CONFIG_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  }
})

function configFixture(t, name) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mamemop-roots-${name}-`)))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const home = path.join(base, 'home'), tmp = path.join(base, 'tmp'), repo = path.join(home, 'projects/app')
  fs.mkdirSync(repo, { recursive: true })
  fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
  fs.mkdirSync(tmp, { recursive: true })
  const write = (rel, body, mode = 0o644) => {
    const file = path.isAbsolute(rel) ? rel : path.join(home, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body))
    fs.chmodSync(file, mode)
    return file
  }
  const script = `
    const { collectSkills, collectHooks, collectUnused } = await import(${JSON.stringify(COLLECT)})
    const { collectHere, collectPlugins, collectMcp, collectBloat, collectAudit } = await import(${JSON.stringify(MODULE)})
    const { loadPhase1 } = await import(${JSON.stringify(LOADER)})
    const cwd = process.cwd()
    const skills = collectSkills(), hooks = collectHooks(), unused = collectUnused()
    const here = collectHere({ cwd }), plugins = collectPlugins(), mcp = collectMcp({ cwd })
    const bloat = collectBloat({ cwd, skills, mcp })
    const audit = collectAudit({ cwd, skills, hooks })
    const phase1 = loadPhase1({ cwd })
    console.log(JSON.stringify({ skills, hooks, unused, here, plugins, mcp, bloat, audit, phase1 }))
  `
  const run = (env, cwd = repo) => {
    const baseEnv = { HOME: home, TMPDIR: tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1', ...env }
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd, env: baseEnv, encoding: 'utf8', timeout: 20000 })
    assert.equal(r.error, undefined, String(r.error))
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }
  return { base, home, tmp, repo, write, run }
}

const skillFile = name => `---\nname: ${name}\ndescription: Skill ${name}.\n---\n# ${name}\n`

test('collectors and the TUI skip FIFOs and links to FIFOs', t => {
  const fx = configFixture(t, 'fifo')
  for (const dir of ['.claude', '.codex', '.agents']) fs.mkdirSync(path.join(fx.home, dir))
  const settings = path.join(fx.home, '.claude', 'settings.json')
  if (spawnSync('mkfifo', [settings]).status !== 0) return t.skip('mkfifo unavailable')
  fs.symlinkSync(settings, path.join(fx.home, '.codex', 'config.toml'))
  fs.symlinkSync(settings, path.join(fx.home, '.agents', '.skill-lock.json'))
  fs.symlinkSync(settings, path.join(fx.repo, 'AGENTS.md'))
  fx.write('.agents/skills/sample/SKILL.md', skillFile('sample'))
  const out = fx.run()
  assert.deepEqual(out.plugins.rows, [])
  assert.deepEqual(out.here.instructions, [])
  assert.equal(out.skills.rows[0].source.kind, 'local')
})

test('collectors follow config links to regular files', t => {
  const fx = configFixture(t, 'linked')
  for (const dir of ['.claude', '.codex', '.agents']) fs.mkdirSync(path.join(fx.home, dir))
  fs.symlinkSync(fx.write('settings.json', { enabledPlugins: { 'one@m': true } }), path.join(fx.home, '.claude', 'settings.json'))
  fs.symlinkSync(fx.write('config.toml', '[plugins."two@m"]\nenabled = true\n'), path.join(fx.home, '.codex', 'config.toml'))
  fs.symlinkSync(fx.write('lock.json', { skills: { sample: { source: 'example/sample' } } }), path.join(fx.home, '.agents', '.skill-lock.json'))
  fx.write('.agents/skills/sample/SKILL.md', skillFile('sample'))
  const out = fx.run()
  assert.deepEqual(out.plugins.rows.map(row => row.name).sort(), ['one', 'two'])
  assert.equal(out.skills.rows[0].source.ref, 'example/sample')
})

test('CLAUDE_CONFIG_DIR, CODEX_HOME and PI_CODING_AGENT_DIR redirect collectors and the TUI loader', t => {
  const fx = configFixture(t, 'custom')
  fx.write('alt-claude/settings.json', {
    model: 'opus-alt', permissions: { defaultMode: 'plan' },
    env: { MY_API_KEY: 'placeholder-value-for-audit' },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo claude-alt' }] }] },
    enabledPlugins: { 'alt-off@m': false, 'alt-on@m': true },
    mcpServers: { 'claude-alt-server': { command: 'npx' } },
  })
  fx.write('alt-claude/settings.local.json', { hooks: { PreToolUse: [{ hooks: [{ type: 'command', command: 'echo claude-local' }] }] } })
  fx.write('alt-claude/CLAUDE.md', '# custom claude\n')
  fx.write('alt-claude/skills/alt-cc/SKILL.md', skillFile('alt-cc'))
  fx.write('alt-claude/plugins/installed_plugins.json', { plugins: { 'alt-on@m': [{ version: '1.0.0' }] } })
  fx.write('alt-codex/config.toml', 'model = "gpt-alt"\n[projects."/no/such/alt-project"]\ntrust_level = "trusted"\n[mcp_servers.cx-alt-server]\ncommand = "npx"\n[plugins."cx-alt@m"]\nenabled = true\n')
  fx.write('alt-codex/hooks.json', { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo codex-alt' }] }] } })
  fx.write('alt-codex/AGENTS.md', '# custom codex\n')
  fx.write('alt-codex/skills/alt-cx/SKILL.md', skillFile('alt-cx'))
  fx.write('alt-codex/helper.sh', '#!/bin/sh\necho alt helper\n', 0o755)
  fx.write('alt-pi/settings.json', { defaultProvider: 'alt', defaultModel: 'alt-model', defaultThinkingLevel: 'high' })
  fx.write('alt-pi/AGENTS.md', '# custom pi\n')
  fx.write('alt-pi/mcp.json', { mcpServers: { 'pi-alt-server': { command: 'npx' } } })
  fx.write('alt-pi/extensions/alt-ext.ts', 'export default function alt() {}\n')
  fx.write('alt-pi/skills/alt-pi-skill/SKILL.md', skillFile('alt-pi-skill'))
  // Default home files must not be read while the overrides are set.
  fx.write('.claude/settings.json', { model: 'old-claude', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo old-claude' }] }] }, enabledPlugins: { 'old-off@m': false } })
  fx.write('.claude/CLAUDE.md', '# old claude\n')
  fx.write('.claude/skills/old-cc/SKILL.md', skillFile('old-cc'))
  fx.write('.codex/config.toml', '[mcp_servers.cx-old-server]\ncommand = "npx"\n')
  fx.write('.codex/hooks.json', { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo old-codex' }] }] } })
  fx.write('.codex/AGENTS.md', '# old codex\n')
  fx.write('.codex/skills/old-cx/SKILL.md', skillFile('old-cx'))
  fx.write('.pi/agent/settings.json', { defaultProvider: 'old', defaultModel: 'old-model' })
  fx.write('.pi/agent/AGENTS.md', '# old pi\n')
  fx.write('.pi/agent/mcp.json', { mcpServers: { 'pi-old-server': { command: 'npx' } } })
  fx.write('.pi/agent/extensions/old-ext.ts', 'export default function old() {}\n')
  fx.write('.pi/agent/skills/old-pi/SKILL.md', skillFile('old-pi'))

  const out = fx.run({ CLAUDE_CONFIG_DIR: '~/alt-claude', CODEX_HOME: '  ~/alt-codex  ', PI_CODING_AGENT_DIR: '~/alt-pi' })
  const hookFiles = out.hooks.rows.map(h => h.file)
  for (const file of ['~/alt-claude/settings.json', '~/alt-claude/settings.local.json', '~/alt-codex/hooks.json', '~/alt-codex/helper.sh', '~/alt-pi/extensions/alt-ext.ts']) {
    assert.ok(hookFiles.includes(file), file)
  }
  assert.ok(out.hooks.rows.some(h => h.what.includes('claude-alt')) && out.hooks.rows.some(h => h.what.includes('codex-alt')))
  assert.ok(!hookFiles.some(f => f.startsWith('~/.claude/') || f.startsWith('~/.codex/') || f.startsWith('~/.pi/agent/')))

  assert.deepEqual(out.skills.rows.map(r => [r.name, r.path]).sort(), [
    ['alt-cc', '~/alt-claude/skills/alt-cc'],
    ['alt-cx', '~/alt-codex/skills/alt-cx'],
    ['alt-pi-skill', '~/alt-pi/skills/alt-pi-skill'],
  ])
  assert.ok(out.unused.rows.some(r => r.kind === 'secret' && r.name === 'MY_API_KEY' && r.file === '~/alt-claude/settings.json'))
  assert.ok(out.unused.rows.some(r => r.kind === 'plugin' && r.name === 'alt-off@m'))
  assert.ok(out.unused.rows.some(r => r.kind === 'project' && r.name === '/no/such/alt-project'))

  for (const file of ['~/alt-claude/CLAUDE.md', '~/alt-codex/AGENTS.md', '~/alt-pi/AGENTS.md']) {
    assert.ok(out.here.instructions.some(i => i.scope === 'global' && i.path === file), file)
  }
  assert.ok(!out.here.instructions.some(i => ['~/.claude/CLAUDE.md', '~/.codex/AGENTS.md', '~/.pi/agent/AGENTS.md'].includes(i.path)))

  const pluginNames = out.plugins.rows.map(p => `${p.agent}:${p.name}`)
  for (const name of ['claude-code:alt-on', 'claude-code:alt-off', 'codex:cx-alt', 'pi:alt-ext.ts']) assert.ok(pluginNames.includes(name), name)
  assert.ok(!pluginNames.some(n => n.includes('old')))
  assert.ok(out.plugins.rows.find(p => p.agent === 'pi' && p.name === 'alt-ext.ts').path === '~/alt-pi/extensions/alt-ext.ts')

  assert.deepEqual(out.mcp.rows.map(r => [r.agent, r.name, r.file]).sort(), [
    ['claude-code', 'claude-alt-server', '~/alt-claude/settings.json'],
    ['codex', 'cx-alt-server', '~/alt-codex/config.toml'],
    ['pi', 'pi-alt-server', '~/alt-pi/mcp.json'],
  ].sort())

  const bloatPaths = out.bloat.rows.map(r => r.path)
  for (const file of ['~/alt-claude/CLAUDE.md', '~/alt-codex/AGENTS.md', '~/alt-pi/AGENTS.md']) assert.ok(bloatPaths.includes(file), file)
  assert.ok(!bloatPaths.includes('~/.claude/CLAUDE.md') && !bloatPaths.includes('~/.codex/AGENTS.md'))
  assert.ok(out.audit.rows.some(r => r.category === 'secret' && r.target === '~/alt-claude/settings.json' && r.summary.includes('MY_API_KEY')))

  const p1 = out.phase1
  assert.ok(p1.hooks.some(h => h.agent === 'claude-code' && h.file === '~/alt-claude/settings.json'))
  assert.ok(p1.hooks.some(h => h.agent === 'codex' && h.file === '~/alt-codex/hooks.json'))
  assert.ok(p1.hooks.some(h => h.agent === 'codex' && h.file === '~/alt-codex/helper.sh'))
  assert.ok(p1.plugins.some(p => p.agent === 'claude-code' && p.name === 'alt-on' && p.configFile === '~/alt-claude/settings.json'))
  assert.ok(p1.plugins.some(p => p.agent === 'codex' && p.name === 'cx-alt' && p.configFile === '~/alt-codex/config.toml'))
  assert.ok(p1.plugins.some(p => p.agent === 'pi' && p.name === 'alt-ext.ts' && p.configFile === '~/alt-pi/extensions/alt-ext.ts'))
  for (const file of ['~/alt-claude/settings.json', '~/alt-claude/settings.local.json', '~/alt-codex/config.toml', '~/alt-codex/hooks.json', '~/alt-claude/CLAUDE.md', '~/alt-codex/AGENTS.md', '~/alt-pi/AGENTS.md']) {
    assert.ok(p1.configFiles.some(f => f.scope === 'global' && f.path === file), file)
  }
  assert.ok(!p1.configFiles.some(f => ['~/.claude/settings.json', '~/.codex/config.toml', '~/.pi/agent/AGENTS.md'].includes(f.path)))
  assert.deepEqual(p1.secretKeys.map(k => [k.key, k.file, k.agent, k.scope]), [['MY_API_KEY', '~/alt-claude/settings.json', 'claude-code', 'global']])
  assert.ok(p1.skills.some(s => s.name === 'alt-cc' && s.linked['claude-code'] === true))
  assert.ok(p1.skills.some(s => s.name === 'alt-cx' && s.linked.codex === true))
  assert.ok(p1.skills.some(s => s.name === 'alt-pi-skill' && s.linked.pi === true))
  assert.ok(!p1.skills.some(s => s.name.startsWith('old-')))
  assert.equal(p1.codexConfigFile, '~/alt-codex/config.toml')
  assert.deepEqual(p1.deadProjects, ['/no/such/alt-project'])
  const setting = (tool, id) => p1.overview[tool].settings.global.rows.find(r => r.id === id)
  assert.equal(setting('claude-code', 'model').value, 'opus-alt')
  assert.equal(setting('codex', 'model').value, 'gpt-alt')
  assert.equal(setting('pi', 'provider').value, 'alt')
  assert.ok(p1.overview['claude-code'].caps.instructions.items.some(i => i.path === '~/alt-claude/CLAUDE.md'))
})

test('blank config root overrides fall back to home paths across collectors and the TUI loader', t => {
  const fx = configFixture(t, 'blank')
  fx.write('.claude/settings.json', {
    model: 'home-claude', env: { HOME_API_KEY: 'placeholder-value' },
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo home-claude' }] }] },
    enabledPlugins: { 'home-on@m': true }, mcpServers: { 'cc-home-server': { command: 'npx' } },
  })
  fx.write('.claude/CLAUDE.md', '# home claude\n')
  fx.write('.claude/rules/home-rule.md', '# home rule\n')
  fx.write('.claude/skills/home-cc/SKILL.md', skillFile('home-cc'))
  fx.write('.codex/config.toml', 'model = "home-codex"\n[mcp_servers.cx-home-server]\ncommand = "npx"\n')
  fx.write('.codex/hooks.json', { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo home-codex' }] }] } })
  fx.write('.codex/AGENTS.md', '# home codex\n')
  fx.write('.codex/skills/home-cx/SKILL.md', skillFile('home-cx'))
  fx.write('.pi/agent/settings.json', { defaultProvider: 'home', defaultModel: 'home-pi' })
  fx.write('.pi/agent/AGENTS.md', '# home pi\n')
  fx.write('.pi/agent/AGENTS.override.md', '# home pi override\n')
  fx.write('.pi/agent/CLAUDE.md', '# home pi claude\n')
  fx.write('.pi/agent/mcp.json', { mcpServers: { 'pi-home-server': { command: 'npx' } } })
  fx.write('.pi/agent/extensions/home-ext.ts', 'export default function home() {}\n')
  fx.write('.pi/agent/skills/home-pi/SKILL.md', skillFile('home-pi'))

  const out = fx.run({ CLAUDE_CONFIG_DIR: '   ', CODEX_HOME: '\t', PI_CODING_AGENT_DIR: '' })
  const hookFiles = out.hooks.rows.map(h => h.file)
  for (const file of ['~/.claude/settings.json', '~/.codex/hooks.json', '~/.pi/agent/extensions/home-ext.ts']) assert.ok(hookFiles.includes(file), file)
  assert.deepEqual(out.skills.rows.map(r => r.name).sort(), ['home-cc', 'home-cx', 'home-pi'])
  for (const file of ['~/.claude/CLAUDE.md', '~/.claude/rules/home-rule.md', '~/.codex/AGENTS.md', '~/.pi/agent/AGENTS.md', '~/.pi/agent/AGENTS.override.md', '~/.pi/agent/CLAUDE.md']) {
    assert.ok(out.here.instructions.some(i => i.scope === 'global' && i.path === file), file)
    assert.ok(out.bloat.rows.some(r => r.kind === 'instruction' && r.path === file), file)
  }
  assert.deepEqual(out.mcp.rows.map(r => [r.agent, r.name, r.file]).sort(), [
    ['claude-code', 'cc-home-server', '~/.claude/settings.json'],
    ['codex', 'cx-home-server', '~/.codex/config.toml'],
    ['pi', 'pi-home-server', '~/.pi/agent/mcp.json'],
  ].sort())
  assert.ok(out.plugins.rows.some(p => p.agent === 'pi' && p.name === 'home-ext.ts' && p.path === '~/.pi/agent/extensions/home-ext.ts'))
  assert.ok(out.audit.rows.some(r => r.category === 'secret' && r.target === '~/.claude/settings.json'))
  const p1 = out.phase1
  for (const file of ['~/.claude/settings.json', '~/.codex/config.toml', '~/.pi/agent/AGENTS.md', '~/.claude/CLAUDE.md', '~/.codex/AGENTS.md']) {
    assert.ok(p1.configFiles.some(f => f.scope === 'global' && f.path === file), file)
  }
  assert.deepEqual(p1.secretKeys.map(k => [k.key, k.file, k.agent, k.scope]), [['HOME_API_KEY', '~/.claude/settings.json', 'claude-code', 'global']])
  assert.ok(p1.skills.some(s => s.name === 'home-cc' && s.linked['claude-code'] === true))
  assert.ok(p1.skills.some(s => s.name === 'home-cx' && s.linked.codex === true))
  assert.ok(p1.skills.some(s => s.name === 'home-pi' && s.linked.pi === true))
  assert.equal(p1.overview['claude-code'].settings.global.rows.find(r => r.id === 'model').value, 'home-claude')
  assert.equal(p1.overview.codex.settings.global.rows.find(r => r.id === 'model').value, 'home-codex')
  assert.equal(p1.overview.pi.settings.global.rows.find(r => r.id === 'provider').value, 'home')
})

test('usage cache is keyed by resolved CLAUDE_CONFIG_DIR', t => {
  const fx = configFixture(t, 'usage-cache')
  const writeTranscript = (dir, skill) => {
    const line = JSON.stringify({ name: 'Skill', input: { skill } })
    fx.write(`${dir}/projects/session.jsonl`, `${line}\n${line}\n${skill === 'beta' ? line + '\n' : ''}`)
  }
  writeTranscript('profiles/a', 'alpha')
  writeTranscript('profiles/b', 'beta')
  const use = dir => {
    const script = `const { collectAll } = await import(${JSON.stringify(COLLECT)}); console.log(JSON.stringify(collectAll().usage))`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: fx.repo, env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1', CLAUDE_CONFIG_DIR: dir }, encoding: 'utf8', timeout: 20000,
    })
    assert.equal(r.error, undefined, String(r.error))
    assert.equal(r.status, 0, r.stderr)
    return JSON.parse(r.stdout)
  }
  assert.deepEqual(use('~/profiles/a'), { alpha: 2 })
  assert.deepEqual(use('~/profiles/b'), { beta: 3 })
  assert.deepEqual(use('~/profiles/a'), { alpha: 2 })
  assert.deepEqual(use('~/profiles/b'), { beta: 3 })
})

test('collectHere skips blocked credential files without reading them', t => {
  const fx = configFixture(t, 'blocked-here')
  const sentinel = 'COLLECTHERE_BLOCKED_SENTINEL'
  fx.write('alt-claude/.credentials.json', JSON.stringify({ apiKey: sentinel }), 0o000)
  fs.mkdirSync(path.join(fx.home, 'alt-claude'), { recursive: true })
  fs.symlinkSync('.credentials.json', path.join(fx.home, 'alt-claude/CLAUDE.md'))
  fx.write('store.json', JSON.stringify({ apiKey: sentinel }))
  fx.write('alt-pi/placeholder', '')
  fs.symlinkSync('../store.json', path.join(fx.home, 'alt-pi/models.json'))
  fs.symlinkSync('models.json', path.join(fx.home, 'alt-pi/AGENTS.md'))
  fx.write('projects/app/CLAUDE.md', 'Project instructions\n')
  const script = `const { collectHere } = await import(${JSON.stringify(MODULE)}); console.log(JSON.stringify(collectHere({ cwd: process.cwd() })))`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: fx.repo,
    env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1', CLAUDE_CONFIG_DIR: '~/alt-claude', PI_CODING_AGENT_DIR: '~/alt-pi' },
    encoding: 'utf8', timeout: 20000,
  })
  assert.equal(r.error, undefined, String(r.error))
  assert.equal(r.status, 0, r.stderr)
  const here = JSON.parse(r.stdout)
  assert.ok(here.instructions.some(i => i.path === '~/projects/app/CLAUDE.md'))
  assert.ok(!here.instructions.some(i => i.path === '~/alt-claude/CLAUDE.md' || i.path === '~/alt-pi/AGENTS.md'))
  assert.ok(!r.stdout.includes(sentinel))
})

test('collectHere, collectBloat and status collect rules folders and override instruction files', t => {
  const fx = configFixture(t, 'instruction-rules')
  const body = label => `# ${label}\nsecond line\n`
  const files = {
    '.claude/rules/claude-rule.md': body('claude rule'),
    '.claude/rules/notes.txt': 'not markdown\n',
    '.gemini/config/AGENTS.md': body('antigravity agents'),
    '.gemini/config/GEMINI.md': body('antigravity gemini'),
    '.gemini/config/rules/antigravity-rule.md': body('antigravity rule'),
    '.gemini/config/rules/ignore.mdc': 'wrong extension\n',
    '.pi/agent/AGENTS.md': body('pi agents'),
    '.pi/agent/AGENTS.override.md': body('pi override'),
    '.pi/agent/CLAUDE.md': body('pi claude'),
    'projects/app/.agents/rules/workspace-rule.md': body('workspace rule'),
    'projects/app/.agents/rules/ignore.txt': 'not markdown\n',
    'projects/app/.cursor/rules/cursor-rule.mdc': body('cursor rule'),
    'projects/app/.cursor/rules/ignore.md': 'wrong extension\n',
    'projects/app/.cursorrules': 'legacy cursor rules\n',
  }
  for (const [rel, text] of Object.entries(files)) fx.write(rel, text)
  const out = fx.run({})

  const wantHere = [
    ['global', '~/.claude/rules/claude-rule.md', '~/.claude/rules/claude-rule.md', 'claude rule'],
    ['global', '~/.gemini/config/AGENTS.md', '~/.gemini/config/AGENTS.md', 'antigravity agents'],
    ['global', '~/.gemini/config/GEMINI.md', '~/.gemini/config/GEMINI.md', 'antigravity gemini'],
    ['global', '~/.gemini/config/rules/antigravity-rule.md', '~/.gemini/config/rules/antigravity-rule.md', 'antigravity rule'],
    ['global', '~/.pi/agent/AGENTS.md', '~/.pi/agent/AGENTS.md', 'pi agents'],
    ['global', '~/.pi/agent/AGENTS.override.md', '~/.pi/agent/AGENTS.override.md', 'pi override'],
    ['global', '~/.pi/agent/CLAUDE.md', '~/.pi/agent/CLAUDE.md', 'pi claude'],
    ['project', '.agents/rules/workspace-rule.md', '~/projects/app/.agents/rules/workspace-rule.md', 'workspace rule'],
    ['project', '.cursor/rules/cursor-rule.mdc', '~/projects/app/.cursor/rules/cursor-rule.mdc', 'cursor rule'],
  ]
  for (const [scope, name, relPath, label] of wantHere) {
    const row = out.here.instructions.find(i => i.scope === scope && i.name === name && i.path === relPath)
    assert.ok(row, `${scope}:${name}`)
    assert.equal(row.bytes, Buffer.byteLength(body(label)), name)
    assert.equal(row.lines, 2, name)
    assert.equal(out.here.instructions.filter(i => i.path === relPath).length, 1, name)
  }
  assert.ok(out.here.instructions.some(i => i.scope === 'project' && i.name === '.cursorrules'))
  for (const file of ['~/.claude/rules/notes.txt', '~/.gemini/config/rules/ignore.mdc', '~/projects/app/.agents/rules/ignore.txt', '~/projects/app/.cursor/rules/ignore.md']) {
    assert.ok(!out.here.instructions.some(i => i.path === file), file)
  }

  const wantBloat = [
    ['claude-code', '~/.claude/rules/claude-rule.md', 'global', '~/.claude/rules/claude-rule.md', 'claude rule'],
    ['antigravity', '~/.gemini/config/AGENTS.md', 'global', '~/.gemini/config/AGENTS.md', 'antigravity agents'],
    ['antigravity', '~/.gemini/config/GEMINI.md', 'global', '~/.gemini/config/GEMINI.md', 'antigravity gemini'],
    ['antigravity', '~/.gemini/config/rules/antigravity-rule.md', 'global', '~/.gemini/config/rules/antigravity-rule.md', 'antigravity rule'],
    ['pi', '~/.pi/agent/AGENTS.md', 'global', '~/.pi/agent/AGENTS.md', 'pi agents'],
    ['pi', '~/.pi/agent/AGENTS.override.md', 'global', '~/.pi/agent/AGENTS.override.md', 'pi override'],
    ['pi', '~/.pi/agent/CLAUDE.md', 'global', '~/.pi/agent/CLAUDE.md', 'pi claude'],
    ['antigravity', '~/projects/app/.agents/rules/workspace-rule.md', 'project', '.agents/rules/workspace-rule.md', 'workspace rule'],
    ['cursor', '~/projects/app/.cursor/rules/cursor-rule.mdc', 'project', '.cursor/rules/cursor-rule.mdc', 'cursor rule'],
  ]
  for (const [agent, relPath, scope, name, label] of wantBloat) {
    const rows = out.bloat.rows.filter(r => r.kind === 'instruction' && r.agent === agent && r.path === relPath)
    assert.equal(rows.length, 1, `${agent}:${relPath}`)
    assert.equal(rows[0].scope, scope, `${agent}:${name}`)
    assert.equal(rows[0].name, name, `${agent}:${name}`)
    assert.equal(rows[0].bytes, Buffer.byteLength(body(label)), `${agent}:${name}`)
    assert.equal(rows[0].tokens, Math.ceil(Buffer.byteLength(body(label)) / 4), `${agent}:${name}`)
  }
  for (const file of ['~/.claude/rules/notes.txt', '~/.gemini/config/rules/ignore.mdc', '~/projects/app/.agents/rules/ignore.txt', '~/projects/app/.cursor/rules/ignore.md']) {
    assert.ok(!out.bloat.rows.some(r => r.path === file), file)
  }
  const agentBytes = id => out.bloat.agents.find(a => a.agent === id)?.instructionBytes || 0
  assert.equal(agentBytes('claude-code'), Buffer.byteLength(body('claude rule')))
  assert.equal(agentBytes('cursor'), Buffer.byteLength(body('cursor rule')))
  assert.equal(agentBytes('antigravity'), Buffer.byteLength(body('antigravity agents')) + Buffer.byteLength(body('antigravity gemini')) + Buffer.byteLength(body('antigravity rule')) + Buffer.byteLength(body('workspace rule')))
  assert.equal(agentBytes('pi'), Buffer.byteLength(body('pi agents')) + Buffer.byteLength(body('pi override')) + Buffer.byteLength(body('pi claude')))

  const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
  const status = spawnSync(process.execPath, [cli, 'status', '--json'], { cwd: fx.repo, env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1' }, encoding: 'utf8', timeout: 20000 })
  assert.equal(status.error, undefined, String(status.error))
  assert.equal(status.status, 0, status.stderr)
  const summary = JSON.parse(status.stdout)
  assert.equal(summary.rows.find(r => r.area === 'here').detail, `${out.here.instructions.length} instructions, ${out.here.configs.length} configs, ${out.here.localSkills.length} local skills`)
  assert.equal(summary.rows.find(r => r.area === 'bloat').count, out.bloat.rows.length)
})

test('rules folders and override instructions respect CLAUDE_CONFIG_DIR and PI_CODING_AGENT_DIR', t => {
  const fx = configFixture(t, 'instruction-overrides')
  fx.write('alt-claude/CLAUDE.md', '# alt claude\n')
  fx.write('alt-claude/rules/alt-rule.md', '# alt rule\n')
  fx.write('alt-pi/AGENTS.md', '# alt pi\n')
  fx.write('alt-pi/AGENTS.override.md', '# alt pi override\n')
  fx.write('alt-pi/CLAUDE.md', '# alt pi claude\n')
  fx.write('.claude/CLAUDE.md', '# old claude\n')
  fx.write('.claude/rules/old-rule.md', '# old rule\n')
  fx.write('.pi/agent/AGENTS.md', '# old pi\n')
  fx.write('.pi/agent/AGENTS.override.md', '# old override\n')
  fx.write('.pi/agent/CLAUDE.md', '# old pi claude\n')
  const out = fx.run({ CLAUDE_CONFIG_DIR: '  ~/alt-claude  ', PI_CODING_AGENT_DIR: '~/alt-pi' })
  const want = ['~/alt-claude/CLAUDE.md', '~/alt-claude/rules/alt-rule.md', '~/alt-pi/AGENTS.md', '~/alt-pi/AGENTS.override.md', '~/alt-pi/CLAUDE.md']
  const old = ['~/.claude/CLAUDE.md', '~/.claude/rules/old-rule.md', '~/.pi/agent/AGENTS.md', '~/.pi/agent/AGENTS.override.md', '~/.pi/agent/CLAUDE.md']
  const herePaths = out.here.instructions.map(i => i.path), bloatPaths = out.bloat.rows.filter(r => r.kind === 'instruction').map(r => r.path)
  for (const file of want) {
    assert.ok(herePaths.includes(file), `here ${file}`)
    assert.ok(bloatPaths.includes(file), `bloat ${file}`)
  }
  for (const file of old) {
    assert.ok(!herePaths.includes(file), `here ${file}`)
    assert.ok(!bloatPaths.includes(file), `bloat ${file}`)
  }
  assert.ok(out.bloat.rows.some(r => r.kind === 'instruction' && r.agent === 'claude-code' && r.path === '~/alt-claude/rules/alt-rule.md'))
  assert.ok(out.bloat.rows.some(r => r.kind === 'instruction' && r.agent === 'pi' && r.path === '~/alt-pi/AGENTS.override.md'))
  assert.ok(out.bloat.rows.some(r => r.kind === 'instruction' && r.agent === 'pi' && r.path === '~/alt-pi/CLAUDE.md'))
})

test('cwd === $HOME lists each canonical instruction file once', t => {
  const fx = configFixture(t, 'instruction-home-dedupe')
  fx.write('.claude/CLAUDE.md', '# home claude\n')
  fx.write('.claude/rules/home-rule.md', '# home rule\n')
  fx.write('.codex/AGENTS.md', '# home codex\n')
  fx.write('.gemini/config/rules/global-rule.md', '# global rule\n')
  fx.write('.agents/rules/project-rule.md', '# project rule\n')
  const out = fx.run({}, fx.home)
  const paths = out.here.instructions.map(i => i.path)
  for (const file of ['~/.claude/CLAUDE.md', '~/.claude/rules/home-rule.md', '~/.codex/AGENTS.md', '~/.gemini/config/rules/global-rule.md', '~/.agents/rules/project-rule.md']) {
    assert.equal(paths.filter(p => p === file).length, 1, file)
  }
  assert.equal(new Set(out.here.instructions.map(i => i.realPath)).size, out.here.instructions.length)
  const mine = out.here.instructions.find(i => i.path === '~/.claude/CLAUDE.md')
  assert.deepEqual([mine.scope, mine.name], ['project', '.claude/CLAUDE.md'])
  const codex = out.here.instructions.find(i => i.path === '~/.codex/AGENTS.md')
  assert.deepEqual([codex.scope, codex.name], ['project', '.codex/AGENTS.md'])
  assert.equal(out.bloat.rows.filter(r => r.kind === 'instruction' && r.agent === 'claude-code' && r.path === '~/.claude/CLAUDE.md').length, 1)
  assert.equal(out.bloat.rows.filter(r => r.kind === 'instruction' && r.agent === 'opencode' && r.path === '~/.claude/CLAUDE.md' && r.shared).length, 1)
  assert.equal(out.bloat.rows.filter(r => r.kind === 'instruction' && r.agent === 'codex' && r.path === '~/.codex/AGENTS.md').length, 1)
})

test('config roots set to $HOME deduplicate against project instructions, including overlapping rules', t => {
  const fx = configFixture(t, 'instruction-root-dedupe')
  fx.write('AGENTS.md', '# home agents\n')
  fx.write('CLAUDE.md', '# home claude\n')
  fx.write('AGENTS.override.md', '# home override\n')
  fx.write('.gemini/config/rules/shared.md', '# shared rule\n')
  fx.write('.claude/rules/home-rule.md', '# home claude rule\n')
  fx.write('rules/root-rule.md', '# root rule\n')
  fs.mkdirSync(path.join(fx.home, '.agents/rules'), { recursive: true })
  fs.symlinkSync('../../.gemini/config/rules/shared.md', path.join(fx.home, '.agents/rules/shared-link.md'))
  const out = fx.run({ CLAUDE_CONFIG_DIR: '~', PI_CODING_AGENT_DIR: '~' }, fx.home)
  const lines = out.here.instructions
  assert.equal(lines.filter(i => i.path === '~/AGENTS.md').length, 1)
  assert.equal(lines.filter(i => i.path === '~/CLAUDE.md').length, 1)
  assert.equal(lines.filter(i => i.path === '~/AGENTS.override.md').length, 1)
  assert.equal(new Set(lines.map(i => i.realPath)).size, lines.length)
  assert.deepEqual([lines.find(i => i.path === '~/AGENTS.md').scope, lines.find(i => i.path === '~/AGENTS.md').name], ['project', 'AGENTS.md'])
  assert.deepEqual([lines.find(i => i.path === '~/CLAUDE.md').scope, lines.find(i => i.path === '~/CLAUDE.md').name], ['project', 'CLAUDE.md'])
  const shared = lines.filter(i => i.path === '~/.agents/rules/shared-link.md' || i.path === '~/.gemini/config/rules/shared.md')
  assert.equal(shared.length, 1)
  assert.deepEqual([shared[0].scope, shared[0].name, shared[0].isLink], ['project', '.agents/rules/shared-link.md', true])
  assert.ok(lines.some(i => i.scope === 'global' && i.path === '~/AGENTS.override.md'))
  assert.ok(lines.some(i => i.scope === 'global' && i.path === '~/rules/root-rule.md'))
  assert.ok(!lines.some(i => i.path === '~/.claude/rules/home-rule.md'))

  const rows = out.bloat.rows.filter(r => r.kind === 'instruction')
  const pi = rows.filter(r => r.agent === 'pi').map(r => r.path)
  for (const file of ['~/AGENTS.md', '~/CLAUDE.md', '~/AGENTS.override.md']) assert.equal(pi.filter(p => p === file).length, 1, file)
  assert.equal(rows.filter(r => r.agent === 'claude-code' && r.path === '~/CLAUDE.md').length, 1)
  assert.equal(rows.filter(r => r.agent === 'claude-code' && r.path === '~/rules/root-rule.md').length, 1)
  assert.equal(rows.filter(r => r.agent === 'antigravity' && r.path === '~/.gemini/config/rules/shared.md').length, 1)
  assert.equal(rows.filter(r => r.agent === 'antigravity' && r.path === '~/.agents/rules/shared-link.md').length, 0)
})

test('rules folders skip credential links, broken links and non-regular files', t => {
  const fx = configFixture(t, 'instruction-safe')
  const sentinel = 'RULES_SAFE_SENTINEL_7711'
  fx.write('alt-claude/.credentials.json', JSON.stringify({ apiKey: sentinel }), 0o000)
  fx.write('store.json', JSON.stringify({ apiKey: sentinel }))
  fx.write('alt-pi/placeholder', '')
  fs.mkdirSync(path.join(fx.home, 'alt-claude/rules'), { recursive: true })
  fs.symlinkSync('../.credentials.json', path.join(fx.home, 'alt-claude/rules/leak.md'))
  fs.symlinkSync('../store.json', path.join(fx.home, 'alt-pi/models.json'))
  fs.symlinkSync('models.json', path.join(fx.home, 'alt-pi/AGENTS.override.md'))
  fs.symlinkSync('models.json', path.join(fx.home, 'alt-pi/CLAUDE.md'))
  fx.write('.gemini/config/rules/global.md', '# global rule\n')
  fx.write('projects/app/.cursor/rules/ok.mdc', '# ok\n')
  fs.symlinkSync('/no/such/file', path.join(fx.repo, '.cursor/rules/broken.mdc'))
  fs.mkdirSync(path.join(fx.repo, '.agents/rules/folder.md'), { recursive: true })
  fs.symlinkSync(path.join(fx.home, '.gemini/config/rules'), path.join(fx.repo, '.agents/rules/linkdir.md'))
  const fifo = path.join(fx.repo, '.cursor/rules/pipe.mdc')
  const fifoCreated = spawnSync('mkfifo', [fifo]).status === 0
  const script = `const { collectHere, collectBloat } = await import(${JSON.stringify(MODULE)}); const cwd = process.cwd(); console.log(JSON.stringify({ here: collectHere({ cwd }), bloat: collectBloat({ cwd, skills: { agents: [], rows: [] }, mcp: { totals: { byAgent: {} } } }) }))`
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: fx.repo,
    env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1', CLAUDE_CONFIG_DIR: '~/alt-claude', PI_CODING_AGENT_DIR: '~/alt-pi' },
    encoding: 'utf8', timeout: 20000,
  })
  assert.equal(r.error, undefined, String(r.error))
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  const herePaths = out.here.instructions.map(i => i.path), bloatPaths = out.bloat.rows.filter(r => r.kind === 'instruction').map(r => r.path)
  for (const file of ['~/.gemini/config/rules/global.md', '~/projects/app/.cursor/rules/ok.mdc']) {
    assert.ok(herePaths.includes(file), `here ${file}`)
    assert.ok(bloatPaths.includes(file), `bloat ${file}`)
  }
  for (const file of ['~/alt-claude/rules/leak.md', '~/alt-pi/AGENTS.override.md', '~/alt-pi/CLAUDE.md', '~/projects/app/.cursor/rules/broken.mdc', '~/projects/app/.agents/rules/folder.md', '~/projects/app/.agents/rules/linkdir.md', ...(fifoCreated ? ['~/projects/app/.cursor/rules/pipe.mdc'] : [])]) {
    assert.ok(!herePaths.includes(file), `here ${file}`)
    assert.ok(!bloatPaths.includes(file), `bloat ${file}`)
  }
  assert.ok(!r.stdout.includes(sentinel))
})

function runDiff({ home, tmp, repo }, ...args) {
  const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
  const env = { HOME: home, TMPDIR: tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
  const result = spawnSync(process.execPath, [cli, 'diff', ...args], { cwd: repo, env, encoding: 'utf8', timeout: 15000 })
  assert.ifError(result.error)
  return result
}

for (const args of [[], ['--json']]) {
  test(`${['diff', ...args].join(' ')} rejects a symlinked cache without writing through it`, t => {
    const fx = configFixture(t, 'diff-link')
    const target = path.join(fx.tmp, 'target')
    const snapshot = fx.write(path.join(target, 'snapshot.json'), 'untouched')
    fs.symlinkSync(target, path.join(fx.tmp, 'mamemop-cache'))
    const result = runDiff(fx, ...args)
    assert.equal(result.status, 1)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, 'mamemop: Invalid snapshot directory\n')
    assert.deepEqual(fs.readdirSync(target), ['snapshot.json'])
    assert.equal(fs.readFileSync(snapshot, 'utf8'), 'untouched')
  })
}

test('diff initializes a snapshot and diff --save replaces it in a regular cache', t => {
  const fx = configFixture(t, 'diff-save')
  const file = path.join(fx.tmp, 'mamemop-cache', 'snapshot.json')
  const first = runDiff(fx)
  assert.equal(first.status, 0, first.stderr)
  assert.match(first.stdout, /first snapshot saved/)
  const original = fs.readFileSync(file, 'utf8')
  fx.write('.claude/skills/new-skill/SKILL.md', skillFile('new-skill'))
  const saved = runDiff(fx, '--save')
  assert.equal(saved.status, 0, saved.stderr)
  assert.match(saved.stdout, /saved as the new baseline/)
  assert.notEqual(fs.readFileSync(file, 'utf8'), original)
})

// ---- plaintext keys: the TUI and the CLI must name the same ones ----
const CLI = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
const value = label => `placeholder-${label}-value`
/** The keys of the TUI loader, checked against audit and status, and without any value. */
function sameKeys(fx, env = {}) {
  const out = fx.run(env), rows = out.audit.rows.filter(r => r.category === 'secret'), keys = out.phase1.secretKeys
  const told = keys.map(k => `plaintext env key ${k.key} in ${k.file}${k.location ? ` (${k.location})` : ''}`)
  assert.deepEqual(told.sort(), rows.map(r => r.summary).sort())
  const status = spawnSync(process.execPath, [CLI, 'status', '--json'], { cwd: fx.repo, env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1', ...env }, encoding: 'utf8', timeout: 20000 })
  assert.equal(status.status, 0, status.stderr)
  assert.equal(JSON.parse(status.stdout).summary.secrets, keys.length)
  for (const text of [JSON.stringify(out.phase1), JSON.stringify(out.audit), status.stdout]) assert.ok(!text.includes('placeholder-'), 'a value came out')
  return keys.map(k => [k.key, k.file, k.agent, k.scope, k.server])
}
const codexConfig = `model = "gpt"\n[mcp_servers.docs]\ncommand = "npx"\n[mcp_servers.docs.env]\nDOCS_API_KEY = "${value('docs')}"\nREGION = "east"\n[mcp_servers."my.search".env]\nDOCS_API_KEY = "${value('search')}"\n`

test('a plaintext key that only Codex has reaches the TUI, also with CODEX_HOME', t => {
  const fx = configFixture(t, 'codex-key')
  fx.write('.codex/config.toml', codexConfig)
  const want = file => [['DOCS_API_KEY', file, 'codex', 'global', 'docs'], ['DOCS_API_KEY', file, 'codex', 'global', 'my.search']]
  assert.deepEqual(sameKeys(fx), want('~/.codex/config.toml'))
  fx.write('moved/config.toml', codexConfig)
  fx.write('.codex/config.toml', '[mcp_servers.old.env]\nOLD_API_KEY = "x"\n')
  assert.deepEqual(sameKeys(fx, { CODEX_HOME: '~/moved' }), want('~/moved/config.toml'))
})

test('plaintext keys in settings.local.json and .mcp.json reach the TUI', t => {
  const fx = configFixture(t, 'other-keys')
  fx.write('.claude/settings.local.json', { env: { LOCAL_TOKEN: value('local'), REGION: 'east' } })
  fx.write('projects/app/.mcp.json', { mcpServers: { web: { command: 'npx', env: { WEB_API_KEY: value('web') }, environment: { WEB_SECRET: value('environment') } } } })
  const local = ['LOCAL_TOKEN', '~/.claude/settings.local.json', 'claude-code', 'global', null], mcp = '~/projects/app/.mcp.json'
  assert.deepEqual(sameKeys(fx), [local, ['WEB_API_KEY', mcp, 'claude-code', 'repo', 'web'], ['WEB_SECRET', mcp, 'claude-code', 'repo', 'web']])
  fx.write('projects/app/.mcp.json', { bare: { command: 'npx', env: { BARE_API_KEY: value('bare') } } })
  assert.deepEqual(sameKeys(fx), [local, ['BARE_API_KEY', mcp, 'claude-code', 'repo', 'bare']])
})

test('plaintext keys in Claude Code settings are still found, on this Mac and in the project', t => {
  const fx = configFixture(t, 'claude-keys')
  fx.write('.claude/settings.json', { env: { HOME_API_KEY: value('home') } })
  fx.write('projects/app/.claude/settings.json', { env: { TEAM_API_KEY: value('team') } })
  fx.write('projects/app/.claude/settings.local.json', { env: { MY_PASSWORD: value('mine') } })
  assert.deepEqual(sameKeys(fx), [
    ['HOME_API_KEY', '~/.claude/settings.json', 'claude-code', 'global', null],
    ['TEAM_API_KEY', '~/projects/app/.claude/settings.json', 'claude-code', 'repo', null],
    ['MY_PASSWORD', '~/projects/app/.claude/settings.local.json', 'claude-code', 'repo', null],
  ])
  assert.deepEqual(sameKeys({ ...fx, repo: fx.home, run: env => fx.run(env, fx.home) }), [['HOME_API_KEY', '~/.claude/settings.json', 'claude-code', 'global', null]])
})

test('settings of an unexpected shape hold no plaintext keys and break nothing', t => {
  const fx = configFixture(t, 'odd-keys')
  fx.write('.claude/settings.json', { env: ['API_KEY'] })
  fx.write('.claude/settings.local.json', '{ "env": ')
  fx.write('.codex/config.toml', '[mcp_servers.docs.env\nAPI_KEY')
  for (const doc of ['null', '[]', '"API_KEY"', { mcpServers: null }, { mcpServers: { a: null, b: ['x'], c: { env: 'API_KEY' } } }]) {
    fx.write('projects/app/.mcp.json', doc)
    assert.deepEqual(sameKeys(fx), [])
  }
  fs.rmSync(path.join(fx.repo, '.mcp.json'))
  fs.symlinkSync('/dev/zero', path.join(fx.repo, '.mcp.json')) // a repository can hold such a link
  assert.deepEqual(sameKeys(fx), [])
})

function inventoryCommand(fx, command) {
  const args = command === 'json' ? [command] : [command, '--json']
  const env = { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: fx.repo, env, encoding: 'utf8', timeout: 20000 })
  assert.equal(r.status, 0, r.stderr)
  assert.doesNotMatch(r.stderr, /TypeError|file:\/\//)
  assert.ok(!(r.stdout + r.stderr).includes(fx.base))
  return JSON.parse(r.stdout)
}

for (const file of ['.agents/.skill-lock.json', '.claude/settings.json', '.codex/hooks.json', 'usage.json', 'ask.json']) {
  test(`inventory tolerates null in ${file}`, t => {
    const fx = configFixture(t, 'null')
    fx.write('.claude/projects/p/session.jsonl', '')
    fx.write('.agents/skills/sample/SKILL.md', skillFile('sample'))
    fx.write(file.startsWith('.') ? file : path.join(fx.tmp, 'mamemop-cache', file), null)
    assert.deepEqual(inventoryCommand(fx, 'json').hooks, [])
  })
}

test('inventory ignores non-object usage caches', t => {
  const fx = configFixture(t, 'usage')
  fx.write('.claude/projects/p/session.jsonl', '')
  for (const value of [[1], '"abc"', 42, true]) {
    fx.write(path.join(fx.tmp, 'mamemop-cache/usage.json'), value)
    assert.deepEqual(inventoryCommand(fx, 'json').usage, {})
  }
})

test('inventory skips malformed hooks and keeps valid siblings for both agents', t => {
  const fx = configFixture(t, 'hooks')
  const hooks = {
    PreToolUse: null, PostToolUse: { command: 'bad' },
    Stop: [null, 1, 'bad', [], { hooks: { command: 'bad' } }, { hooks: [
      null, false, 'bad', [], {}, { command: { toString: 1 } }, { type: { toString: 1 } },
      { command: 1, type: 'command' }, { command: 'bad', type: [] }, { command: 'echo ok' },
    ] }],
  }
  fx.write('.claude/settings.json', { hooks })
  fx.write('.claude/settings.local.json', { hooks: { Start: [{ hooks: [{ type: 'prompt' }] }] } })
  fx.write('.codex/hooks.json', { hooks })
  for (const command of ['status', 'hooks', 'skills', 'audit', 'unused', 'json']) {
    const result = inventoryCommand(fx, command)
    if (command === 'hooks' || command === 'json') {
      const rows = command === 'hooks' ? result : result.hooks
      assert.deepEqual(rows.map(r => [r.agent, r.what]), [
        ['claude-code', 'Stop: echo ok'], ['claude-code', 'Start: prompt'], ['codex', 'Stop: echo ok'],
      ])
    }
  }
  fx.write('.claude/settings.json', { hooks: [hooks.Stop] })
  fx.write('.codex/hooks.json', hooks)
  assert.deepEqual(inventoryCommand(fx, 'hooks').map(r => r.what), ['Start: prompt', 'Stop: echo ok'])
})

for (const command of ['status', 'skills']) {
  test(`${command} leaves a symlinked cache directory untouched`, t => {
    const fx = configFixture(t, 'cache-dir-link')
    fx.write('.claude/projects/p/session.jsonl', '')
    const target = path.join(fx.tmp, 'target')
    const usage = fx.write(path.join(target, 'usage.json'), 'sentinel')
    fs.symlinkSync(target, path.join(fx.tmp, 'mamemop-cache'))
    inventoryCommand(fx, command)
    assert.equal(fs.readFileSync(usage, 'utf8'), 'sentinel')
    assert.deepEqual(fs.readdirSync(target), ['usage.json'])
  })
}

test('status leaves a symlinked usage cache and its target untouched', t => {
  const fx = configFixture(t, 'cache-file-link')
  fx.write('.claude/projects/p/session.jsonl', '')
  const cache = path.join(fx.tmp, 'mamemop-cache')
  fs.mkdirSync(cache)
  const target = fx.write('external', 'sentinel')
  const link = path.join(cache, 'usage.json')
  fs.symlinkSync(target, link)
  inventoryCommand(fx, 'status')
  assert.equal(fs.readFileSync(target, 'utf8'), 'sentinel')
  assert.equal(fs.readlinkSync(link), target)
})

for (const kind of ['directory', 'file']) {
  test(`inventory ignores valid cache data behind a ${kind} symlink`, t => {
    const fx = configFixture(t, 'cache-read-link')
    fx.write('.claude/projects/p/session.jsonl', '')
    const cache = path.join(fx.tmp, 'mamemop-cache')
    const target = path.join(fx.tmp, 'target')
    for (const [name, data] of Object.entries({
      'usage.json': { 'linked-skill': 12 },
      'ask.json': { 'Claude Code': { skills: ['linked-skill'] } },
      'codex-native.json': { skills: ['linked-skill'] },
    })) fx.write(path.join(target, name), data)
    if (kind === 'directory') fs.symlinkSync(target, cache)
    else {
      fs.mkdirSync(cache)
      for (const name of fs.readdirSync(target)) fs.symlinkSync(path.join(target, name), path.join(cache, name))
    }
    const { usage, agents } = inventoryCommand(fx, 'json')
    assert.deepEqual(usage, {})
    assert.ok(agents.every(agent => !agent.skills?.includes('linked-skill')))
  })
}

test('project-scoped Codex hooks, inline TOML hooks, pi and OpenCode add-ons are collected', t => {
  const fx = configFixture(t, 'project-scope')
  const canary = 'PROJECT_SCOPE_CANARY_106'
  fx.write('.codex/hooks.json', { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo global-stop' }] }] } })
  fx.write('.codex/config.toml', `model = "gpt"\n[[hooks.SessionStart]]\nmatcher = "startup"\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = "echo global-inline --token ${canary}"\n[[hooks.Broken.hooks]]\ncommand = ["not", "a", "string"]\n`)
  fx.write('projects/app/.codex/hooks.json', { hooks: { Stop: [{ hooks: [{ type: 'command', command: `echo project-stop --token ${canary}` }] }] } })
  fx.write('projects/app/.codex/config.toml', `[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "echo project-inline --token ${canary}"\n[[hooks.Stop.hooks]]\ntype = "prompt"\n`)
  fx.write('projects/app/.pi/skills/pi-project/SKILL.md', skillFile('pi-project'))
  fx.write('projects/app/.pi/extensions/pi-ext.ts', 'export default function piExt() {}\n')
  fx.write('projects/app/.opencode/skills/oc-project/SKILL.md', skillFile('oc-project'))
  fx.write('projects/app/.opencode/plugins/oc-plugin.ts', 'export default function ocPlugin() {}\n')
  fx.write('.pi/agent/extensions/global-ext.ts', 'export default function globalExt() {}\n')
  fx.write('.config/opencode/plugins/global-plugin.js', 'export default function globalPlugin() {}\n')
  const out = fx.run({})
  assert.ok(!JSON.stringify(out).includes(canary), 'hook command canary leaked')
  const hooks = out.hooks.rows
  const find = (agent, file) => hooks.filter(h => h.agent === agent && h.file === file)
  assert.deepEqual(find('codex', '~/.codex/hooks.json').map(h => h.what), ['Stop: echo global-stop'])
  assert.deepEqual(find('codex', '~/.codex/config.toml').map(h => h.what), [`SessionStart: echo global-inline --token ${'<REDACTED>'}`])
  assert.deepEqual(find('codex', '~/projects/app/.codex/hooks.json').map(h => h.what), [`Stop: echo project-stop --token ${'<REDACTED>'}`])
  assert.deepEqual(find('codex', '~/projects/app/.codex/config.toml').map(h => h.what).sort(), ['PreToolUse: echo project-inline --token <REDACTED>', 'Stop: prompt'])
  assert.ok(!hooks.some(h => h.what.includes('Broken')))
  for (const [agent, file] of [['pi', '~/.pi/agent/extensions/global-ext.ts'], ['pi', '~/projects/app/.pi/extensions/pi-ext.ts'], ['opencode', '~/.config/opencode/plugins/global-plugin.js'], ['opencode', '~/projects/app/.opencode/plugins/oc-plugin.ts']]) {
    assert.equal(find(agent, file).length, 1, `${agent}:${file}`)
  }

  const skills = out.skills.rows
  assert.equal(skills.find(r => r.name === 'pi-project')?.path, '~/projects/app/.pi/skills/pi-project')
  assert.equal(skills.find(r => r.name === 'oc-project')?.path, '~/projects/app/.opencode/skills/oc-project')
  const hereSkills = out.here.localSkills.map(r => `${r.dir}:${r.name}`)
  for (const entry of ['.pi/skills:pi-project', '.opencode/skills:oc-project']) assert.ok(hereSkills.includes(entry), entry)

  const pi = out.plugins.rows.find(p => p.agent === 'pi' && p.name === 'pi-ext.ts')
  assert.deepEqual([pi.scope, pi.path, pi.onDisk], ['project', '~/projects/app/.pi/extensions/pi-ext.ts', true])
  const oc = out.plugins.rows.find(p => p.agent === 'opencode' && p.name === 'oc-plugin.ts')
  assert.deepEqual([oc.scope, oc.path, oc.onDisk], ['project', '~/projects/app/.opencode/plugins/oc-plugin.ts', true])

  const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
  const env = { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
  const status = spawnSync(process.execPath, [cli, 'status', '--json'], { cwd: fx.repo, env, encoding: 'utf8', timeout: 20000 })
  assert.equal(status.status, 0, status.stderr)
  const summary = JSON.parse(status.stdout)
  assert.equal(summary.rows.find(r => r.area === 'skills').count, out.skills.rows.length)
  assert.equal(summary.rows.find(r => r.area === 'hooks').count, out.hooks.rows.length)
  const hookJson = spawnSync(process.execPath, [cli, 'hooks', '--json'], { cwd: fx.repo, env, encoding: 'utf8', timeout: 20000 })
  assert.equal(hookJson.status, 0, hookJson.stderr)
  assert.ok(!hookJson.stdout.includes(canary))
  assert.ok(JSON.parse(hookJson.stdout).some(h => h.agent === 'codex' && h.file === '~/projects/app/.codex/hooks.json'))
})

test('Codex ancestor .agents/skills from cwd to the repository root are collected', t => {
  const fx = configFixture(t, 'ancestor-skills')
  const pkg = path.join(fx.repo, 'packages/pkg')
  fs.mkdirSync(pkg, { recursive: true })
  fx.write('.agents/skills/global-home/SKILL.md', skillFile('global-home'))
  fx.write('projects/.agents/skills/above-root/SKILL.md', skillFile('above-root'))
  fx.write('projects/app/.agents/skills/root-skill/SKILL.md', skillFile('root-skill'))
  fx.write('projects/app/packages/.agents/skills/mid-skill/SKILL.md', skillFile('mid-skill'))
  fx.write('projects/app/packages/pkg/.agents/skills/sub-skill/SKILL.md', skillFile('sub-skill'))
  fx.write('projects/app/.pi/skills/root-pi/SKILL.md', skillFile('root-pi'))
  fx.write('projects/app/.opencode/skills/root-oc/SKILL.md', skillFile('root-oc'))
  const out = fx.run({}, pkg)
  const names = out.skills.rows.map(r => r.name).sort()
  assert.deepEqual(names, ['global-home', 'mid-skill', 'root-oc', 'root-pi', 'root-skill', 'sub-skill'].sort())
  const pathOf = name => out.skills.rows.find(r => r.name === name).path
  assert.equal(pathOf('root-skill'), '~/projects/app/.agents/skills/root-skill')
  assert.equal(pathOf('mid-skill'), '~/projects/app/packages/.agents/skills/mid-skill')
  assert.equal(pathOf('sub-skill'), '~/projects/app/packages/pkg/.agents/skills/sub-skill')
  assert.equal(pathOf('root-pi'), '~/projects/app/.pi/skills/root-pi')
  assert.equal(pathOf('root-oc'), '~/projects/app/.opencode/skills/root-oc')
  assert.ok(!names.includes('above-root'))
  const hereSkills = out.here.localSkills.map(r => `${r.dir}:${r.name}`)
  for (const entry of ['.agents/skills:root-skill', 'packages/.agents/skills:mid-skill', 'packages/pkg/.agents/skills:sub-skill', '.pi/skills:root-pi', '.opencode/skills:root-oc']) {
    assert.ok(hereSkills.includes(entry), entry)
  }
})

test('global and project roots overlap at cwd === HOME without double counting', t => {
  const fx = configFixture(t, 'overlap-home')
  const canary = 'OVERLAP_CANARY_106'
  fx.write('.agents/skills/shared/SKILL.md', skillFile('shared'))
  fx.write('.pi/skills/home-pi/SKILL.md', skillFile('home-pi'))
  fx.write('.opencode/skills/home-oc/SKILL.md', skillFile('home-oc'))
  fx.write('.codex/hooks.json', { hooks: { Stop: [{ hooks: [{ type: 'command', command: `echo home-hook --token ${canary}` }] }] } })
  fx.write('.codex/config.toml', '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "echo home-inline"\n')
  fx.write('.pi/extensions/shared-ext.ts', 'export default 1\n')
  const out = fx.run({ PI_CODING_AGENT_DIR: '~/.pi' }, fx.home)
  assert.equal(out.skills.rows.filter(r => r.name === 'shared').length, 1)
  assert.equal(out.skills.rows.filter(r => r.name === 'home-pi').length, 1)
  assert.equal(out.skills.rows.filter(r => r.name === 'home-oc').length, 1)
  assert.equal(new Set(out.skills.rows.map(r => r.path)).size, out.skills.rows.length)
  assert.ok(!JSON.stringify(out).includes(canary))
  assert.equal(out.hooks.rows.filter(h => h.file === '~/.codex/hooks.json').length, 1)
  assert.equal(out.hooks.rows.filter(h => h.file === '~/.codex/config.toml').length, 1)
  assert.equal(out.hooks.rows.filter(h => h.file === '~/.pi/extensions/shared-ext.ts').length, 1)
  const sharedExt = out.plugins.rows.filter(p => p.agent === 'pi' && p.name === 'shared-ext.ts')
  assert.equal(sharedExt.length, 1)
  assert.equal(sharedExt[0].path, '~/.pi/extensions/shared-ext.ts')
  assert.equal(out.here.localSkills.filter(r => r.name === 'shared').length, 1)
})

test('project hooks tolerate malformed shapes and credential links without leaking', t => {
  const fx = configFixture(t, 'project-safe')
  const canary = 'PROJECT_SAFE_CANARY_106'
  fx.write('projects/app/.codex/auth.json', JSON.stringify({ apiKey: canary }))
  fx.write('projects/app/.codex/hooks.json', { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo valid-project' }] }] } })
  fx.write('projects/app/.codex/config.toml', '[[hooks.Stop.hooks]]\ntype = "command"\ncommand = ["bad"]\n[[hooks.Stop.hooks]]\ntype = "command"\n')
  let out = fx.run({})
  assert.deepEqual(out.hooks.rows.filter(h => h.file === '~/projects/app/.codex/hooks.json').map(h => h.what), ['Stop: echo valid-project'])
  assert.deepEqual(out.hooks.rows.filter(h => h.file === '~/projects/app/.codex/config.toml').map(h => h.what), ['Stop: command'])
  for (const shape of ['null', '[]', '"text"', '{"hooks": null}', '{"hooks": {"Stop": [null, {"hooks": [{"command": {"toString": 1}}, {"type": 1}]}]}}', '{ bad']) {
    fx.write('projects/app/.codex/hooks.json', shape)
    out = fx.run({})
    assert.deepEqual(out.hooks.rows.filter(h => h.file === '~/projects/app/.codex/hooks.json'), [], shape)
  }

  const hooksFile = path.join(fx.repo, '.codex/hooks.json')
  fs.rmSync(hooksFile, { force: true })
  fs.symlinkSync('auth.json', hooksFile)
  fs.mkdirSync(path.join(fx.repo, '.pi/skills/leak'), { recursive: true })
  fs.symlinkSync('../../../.codex/auth.json', path.join(fx.repo, '.pi/skills/leak/SKILL.md'))
  fs.mkdirSync(path.join(fx.repo, '.pi/extensions'), { recursive: true })
  fs.symlinkSync('../../.codex/auth.json', path.join(fx.repo, '.pi/extensions/leak.json'))
  out = fx.run({})
  assert.ok(!JSON.stringify(out).includes(canary))
  assert.deepEqual(out.hooks.rows.filter(h => h.file === '~/projects/app/.codex/hooks.json'), [])
  assert.ok(!out.hooks.rows.some(h => h.file.endsWith('/leak.json')))
  assert.ok(!out.skills.rows.some(r => r.name === 'leak'))
  assert.ok(!out.here.localSkills.some(r => r.name === 'leak'))
  assert.ok(!out.plugins.rows.some(p => p.name === 'leak.json'))

  const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
  const status = spawnSync(process.execPath, [cli, 'status', '--json'], {
    cwd: fx.repo, env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1' }, encoding: 'utf8', timeout: 20000,
  })
  assert.equal(status.error, undefined, String(status.error))
  assert.equal(status.status, 0, status.stderr)
  assert.ok(!(status.stdout + status.stderr).includes(canary))
})

test('inline [hooks] arrays and [hooks.<event>] tables are collected, redacted, and skip non-string commands', t => {
  const fx = configFixture(t, 'codex-inline-hooks')
  const canary = 'INLINE_HOOK_CANARY_106'
  fx.write('.codex/config.toml', [
    '[hooks]',
    `Stop = [{ hooks = [{ type = "command", command = "echo inline --token ${canary}" }] }]`,
    'PostToolUse = [{ hooks = [{ type = "command", command = 123 }] }]',
    'PreCompact = [{ hooks = [{ type = "command", command = true }] }]',
    'PreToolUse = [ # comment between entries',
    '  { matcher = "Bash", hooks = [',
    '    { type = "command", command = "echo multiline" },',
    '  ] },',
    ']',
    '',
    '[hooks.SessionStart]',
    'hooks = [{ type = "command", command = "echo from-table" }]',
    '',
    '[hooks.Stop]',
    'type = "command"',
    'command = 123',
    '',
    '[hooks.Notification]',
    'type = "command"',
    'command = \'echo literal\'',
    '',
    '[[hooks.UserPromptSubmit]]',
    'matcher = "*"',
    '[[hooks.UserPromptSubmit.hooks]]',
    'type = "command"',
    'command = "echo array-of-tables"',
    '',
  ].join('\n'))
  const out = fx.run({})
  assert.ok(!JSON.stringify(out).includes(canary))
  const rows = out.hooks.rows.filter(h => h.agent === 'codex' && h.file === '~/.codex/config.toml').map(h => h.what)
  assert.deepEqual(rows, [
    'Stop: echo inline --token <REDACTED>',
    'PreToolUse: echo multiline',
    'SessionStart: echo from-table',
    'Notification: echo literal',
    'UserPromptSubmit: echo array-of-tables',
  ])
  for (const body of ['[hooks]\nStop = [ { hooks = [', '[hooks]\nStop = [{ hooks = [{ type = "command", command = "unterminated }] }]']) {
    fx.write('.codex/config.toml', body)
    const malformed = fx.run({})
    assert.ok(Array.isArray(malformed.hooks.rows), body)
  }
})

function usageFixture(t, name, env = {}) {
  const fx = configFixture(t, name)
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], {
      cwd: fx.repo, env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1', ...env }, encoding: 'utf8', timeout: 20000,
    })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout
  }
  return { ...fx, cli, json: (...args) => JSON.parse(cli(...args)), cache: path.join(fx.tmp, 'mamemop-cache') }
}
const usageCaches = fx => fs.existsSync(fx.cache) ? fs.readdirSync(fx.cache).filter(f => f.startsWith('usage')) : []

for (const [name, setup] of [
  ['no ~/.claude', () => {}],
  ['a projects folder without transcripts', fx => { fx.write('.claude/projects/p/notes.txt', 'x'); fs.mkdirSync(path.join(fx.home, '.claude/projects/p/folder.jsonl')) }],
  ['only a cached count left', fx => fx.write(path.join(fx.cache, 'usage.json'), { other: 3 })],
]) {
  test(`skill usage is unknown, not zero, with ${name}`, t => {
    const fx = usageFixture(t, 'usage-unknown')
    fx.write('.codex/config.toml', 'model = "gpt"\n')
    fx.write('.agents/skills/lint-fix/SKILL.md', skillFile('lint-fix'))
    setup(fx)
    const cachesBefore = usageCaches(fx)

    assert.deepEqual(fx.json('skills', '--json').map(r => [r.name, r.uses]), [['lint-fix', null]])
    assert.equal(fx.json('skill', 'lint-fix', '--json').uses, null)
    assert.deepEqual(fx.json('skills', '--unused', '--json'), [])
    assert.deepEqual(fx.json('skills', '--used', '--json'), [])
    assert.deepEqual(fx.json('unused', '--json').filter(r => r.kind === 'skill'), [])
    const all = fx.json('json')
    assert.equal(all.skills[0].uses, null)
    assert.deepEqual(all.usage, {})
    assert.deepEqual(all.unused.rows.filter(r => r.kind === 'skill'), [])
    const status = fx.json('status', '--json')
    assert.equal(status.summary.unusedSkills, 0)
    assert.deepEqual(status.findings.filter(f => f.area === 'skills'), [])

    assert.match(fx.cli('skills', '--all'), /^lint-fix +local +auto +- +- /m)
    assert.doesNotMatch(fx.cli('skills', '--unused'), /lint-fix/)
    assert.match(fx.cli('skill', 'lint-fix'), /local · usage unknown · /)
    for (const command of ['skills', 'unused']) assert.match(fx.cli(command), /usage unknown +-  no Claude Code transcripts found/)
    assert.match(fx.cli('status'), /usage unknown/)
    for (const command of ['status', 'skills', 'unused']) assert.doesNotMatch(fx.cli(command), /never|not used|\d+ of \d+ skills|NaN|null|undefined/)
    assert.deepEqual(usageCaches(fx), cachesBefore, 'an unknown count is not cached as zero')
  })
}

for (const [name, dir, env] of [['the default folder', '.claude', {}], ['CLAUDE_CONFIG_DIR', 'alt-claude', { CLAUDE_CONFIG_DIR: '~/alt-claude' }]]) {
  test(`skill usage is counted and scoped to Claude Code with transcripts in ${name}`, t => {
    const fx = usageFixture(t, 'usage-known', env)
    for (const skill of ['invoked', 'idle']) fx.write(`.agents/skills/${skill}/SKILL.md`, skillFile(skill))
    assert.deepEqual(fx.json('skills', '--json').map(r => r.uses), [null, null])
    // The first transcript counts at once: the unknown answer above left nothing behind.
    fx.write(`${dir}/projects/p/nested/session.jsonl`, JSON.stringify({ name: 'Skill', input: { skill: 'invoked' } }) + '\n')

    const uses = rows => Object.fromEntries(rows.map(r => [r.name, r.uses]))
    assert.deepEqual(uses(fx.json('skills', '--json')), { idle: 0, invoked: 1 })
    assert.deepEqual(uses(fx.json('json').skills), { idle: 0, invoked: 1 })
    assert.deepEqual(fx.json('skills', '--unused', '--json').map(r => r.name), ['idle'])
    assert.deepEqual(fx.json('skills', '--used', '--json').map(r => r.name), ['invoked'])
    assert.deepEqual(fx.json('unused', '--kind', 'skill', '--json').map(r => r.name), ['idle'])
    const status = fx.json('status', '--json')
    assert.equal(status.summary.unusedSkills, 1)
    assert.deepEqual(status.findings.filter(f => f.area === 'skills').map(f => f.text), ['1 of 2 skills not used in Claude Code'])

    for (const command of ['status', 'skills', 'unused']) {
      const out = fx.cli(command)
      assert.match(out, /▲ 1 of 2 skills not used in Claude Code/)
      assert.doesNotMatch(out, /never/)
    }
    assert.match(fx.cli('unused', '--kind', 'skill'), /idle +not used in Claude Code · local/)
    assert.match(fx.cli('skill', 'invoked'), / · 1 use in Claude Code · /)
    assert.match(fx.cli('skill', 'idle'), / · 0 uses in Claude Code · /)
    assert.match(fx.cli('skills', '--help'), /not used in Claude Code/)

    // The TUI reads the same cache file, as a plain { name: count } object.
    const [file, ...rest] = usageCaches(fx)
    assert.deepEqual(rest, [])
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(fx.cache, file), 'utf8')), { invoked: 1 })
    assert.deepEqual(uses(fx.run(env).phase1.skills), { idle: 0, invoked: 1 })
  })
}

test('transcripts behind a linked projects folder are found and counted', t => {
  const fx = usageFixture(t, 'usage-link')
  fx.write('.agents/skills/invoked/SKILL.md', skillFile('invoked'))
  fx.write('store/p/session.jsonl', JSON.stringify({ name: 'Skill', input: { skill: 'invoked' } }))
  fs.mkdirSync(path.join(fx.home, '.claude'))
  fs.symlinkSync('../store', path.join(fx.home, '.claude/projects'))
  assert.equal(fx.json('skill', 'invoked', '--json').uses, 1)
})

test('skill descriptions are parsed from single-line, quoted and block frontmatter, shown in skill output and JSON, and matched case-insensitively by skills --grep', t => {
  const fx = usageFixture(t, 'skill-descriptions')
  const written = {
    'single-line': ['---\nname: single-line\ndescription: Write a changelog entry for a release\n---\nBody.\n', 'Write a changelog entry for a release'],
    'double-quoted': ['---\nname: double-quoted\ndescription: "Quoted Double Text"\n---\nBody.\n', 'Quoted Double Text'],
    'single-quoted': ["---\nname: single-quoted\ndescription: 'Quoted Single Text'\n---\nBody.\n", 'Quoted Single Text'],
    folded: ['---\nname: folded\ndescription: >\n  Folded line one\n  folded line two\n---\nBody.\n', 'Folded line one folded line two'],
    literal: ['---\nname: literal\ndescription: |\n  Literal line one\n  literal line two\n---\nBody.\n', 'Literal line one literal line two'],
    missing: ['---\nname: missing\n---\nBody.\n', ''],
    'UpperCase-Skill': ['---\nname: UpperCase-Skill\ndescription: Plain lower text\n---\nBody.\n', 'Plain lower text'],
  }
  for (const [name, [text]] of Object.entries(written)) fx.write(`.agents/skills/${name}/SKILL.md`, text)
  const oneLine = value => value.replace(/\s+/g, ' ').trim()
  const expected = Object.fromEntries(Object.entries(written).map(([name, [, value]]) => [name, value]))

  // collectSkills keeps the parsed frontmatter description, matching parseFrontmatter().
  assert.deepEqual(Object.fromEntries(fx.run({}).skills.rows.map(r => [r.name, r.description])), expected)

  const rows = fx.json('skills', '--json')
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.name, r.description])), Object.fromEntries(Object.entries(expected).map(([name, value]) => [name, oneLine(value)])))
  assert.equal(fx.json('json').skills.find(r => r.name === 'folded').description, 'Folded line one folded line two')

  for (const [name, value] of Object.entries(expected)) {
    const text = fx.cli('skill', name)
    if (value) assert.ok(text.includes(oneLine(value)), `${name}: ${text}`)
    else assert.match(text, /description\s+-/)
    assert.equal(fx.json('skill', name, '--json').description, oneLine(value))
  }
  assert.match(fx.cli('skill', 'uppercase-skill'), /Plain lower text/)
  assert.equal(fx.json('skill', 'UPPERCASE-SKILL', '--json').name, 'UpperCase-Skill')

  const grep = (...args) => fx.json('skills', '--grep', ...args, '--json').map(r => r.name)
  assert.deepEqual(grep('CHANGELOG'), ['single-line'])
  assert.deepEqual(grep('QUOTED DOUBLE'), ['double-quoted'])
  assert.deepEqual(grep('UPPERCASE'), ['UpperCase-Skill'])
  assert.deepEqual(grep('uppercase-skill'), ['UpperCase-Skill'])
  assert.deepEqual(grep('PLAIN LOWER'), ['UpperCase-Skill'])
  assert.deepEqual(grep('folded line'), ['folded'])
  assert.deepEqual(grep('literal line'), ['literal'])
  assert.deepEqual(grep('missing'), ['missing'])
  assert.match(fx.cli('skills', '--help'), /name or description contains text/)
})

for (const [name, key] of [
  ['double-quoted', p => `"${p}"`],
  ['single-quoted', p => `'${p}'`],
  ['escaped double-quoted', p => JSON.stringify(p)],
]) {
  test(`${name} Codex projects are the same in unused, status, worktrees, the TUI and the clean preview`, t => {
    const fx = usageFixture(t, 'codex-projects')
    // Outside the standard project folders, so only the Codex config leads to it. TOML can write a backslash or a quote only with escapes or single quotes.
    const odd = { 'double-quoted': '[id]', 'single-quoted': '[id] a\\b "c"', 'escaped double-quoted': 'a\\b "c"' }[name]
    const live = path.join(fx.home, 'elsewhere', odd, 'live'), gone = path.join(fx.home, 'elsewhere', odd, 'gone')
    fs.mkdirSync(live, { recursive: true })
    execFileSync(realGit, ['init', '-q', live])
    const config = `model = "gpt"\n[projects.${key(live)}]\ntrust_level = "trusted"\n[projects.${key(gone)}] # old\ntrust_level = "trusted"\n`
    const file = fx.write('.codex/config.toml', config)
    const short = p => p.replace(fx.home, '~')

    assert.deepEqual(fx.json('unused', '--kind', 'project', '--json').map(r => r.name), [short(gone)])
    assert.equal(fx.json('json').unused.totals.projects, 2)
    const status = fx.json('status', '--json')
    assert.equal(status.summary.deadProjects, 1)
    assert.deepEqual(status.findings.filter(f => f.area === 'projects').map(f => f.text), ['codex remembers 1 project that no longer exist'])
    assert.ok(fx.json('worktrees', '--json').some(r => r.path === short(live)))

    const script = `
      const { loadPhase1, startPhase2 } = await import(${JSON.stringify(LOADER)})
      const state = loadPhase1()
      await new Promise(done => { const stop = startPhase2(state, () => { if (!state.loading.worktrees) { stop(); done() } }) })
      console.log(JSON.stringify({ dead: state.deadProjects, count: state.codexProjectCount, worktrees: state.worktrees.map(w => w.path) }))`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: fx.repo, env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1' }, encoding: 'utf8', timeout: 20000,
    })
    assert.equal(r.status, 0, r.stderr)
    const tui = JSON.parse(r.stdout)
    assert.deepEqual([tui.dead, tui.count], [[short(gone)], 2])
    assert.ok(tui.worktrees.includes(short(live)))

    assert.deepEqual(fx.json('clean', '--kind', 'dead-project', '--json').map(a => a.target), [short(gone)])
    assert.equal(fs.readFileSync(file, 'utf8'), config)
  })
}

// ---- Antigravity hooks: named, in the global file, the project file and the plugins that are on ----
const GLOBAL_HOOKS = '.gemini/config/hooks.json', PROJECT_HOOKS = 'projects/app/.agents/hooks.json', PLUGIN_HOOKS = '.gemini/config/plugins/on/hooks.json'
const stopHook = command => ({ own: { Stop: [{ command }] } })
function mamemop(fx, ...args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: fx.repo, env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin', NO_COLOR: '1' }, encoding: 'utf8', timeout: 15000 })
  assert.ifError(r.error)
  return r.stdout
}

test('Antigravity hooks show in the CLI and the TUI loader, with secrets hidden', t => {
  const fx = configFixture(t, 'antigravity'), token = `sk-ant-${'Zq81LmX0vTt5Rb7N'.repeat(2)}`
  fx.write(GLOBAL_HOOKS, {
    lint: { PostToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: `sh ~/lint.sh --token ${token}` }] }] },
    start: { enabled: true, SessionStart: [{ command: 'sh start.sh' }] },
    gate: { enabled: false, PreToolUse: [{ matcher: '*', hooks: [{ command: 'sh off-gate.sh' }] }] },
    odd: { Stop: [null, 7, {}, { command: 7 }, { hooks: 'x' }], PreInvocation: 'x' }, list: [], text: 'x',
  })
  fx.write(PROJECT_HOOKS, stopHook('/Applications/GoneTestApp.app/project-stop.sh'))
  fx.write('.gemini/config/config.json', { plugins: { on: { enabled: true }, off: { enabled: false } } })
  const plugin = (dir, manifest, hooks = stopHook(`sh ${path.basename(dir)}-plugin.sh`), at = 'plugin.json') => { if (manifest) fx.write(`${dir}/${at}`, manifest); fx.write(`${dir}/hooks.json`, hooks) }
  const all = '.gemini/config/plugins'
  plugin(`${all}/on`, { name: 'other-name', disabled: true }) // the user's choice wins over the plugin's own
  plugin(`${all}/off`, { name: 'on' })
  plugin(`${all}/unset`, { name: 'unset' })
  plugin(`${all}/ships-off`, { name: 'ships-off', disabled: true })
  plugin(`${all}/hidden-off`, { disabled: true }, undefined, '.antigravity-plugin/plugin.json')
  fx.write(`${all}/hidden-off/plugin.json`, {}) // the one in the subfolder counts
  plugin(`${all}/not-a-plugin`, null)
  plugin('projects/app/.agents/plugins/portable', { name: 'portable' }, { $schema: 'https://agent-plugins.org/schemas/1.1.0/hooks.schema.json', hooks: { UserPromptSubmit: [{ command: 'node', args: ['check.mjs', '--token', token] }] } })

  const out = fx.run(), rows = out.hooks.rows.filter(h => h.agent === 'antigravity')
  assert.deepEqual(rows.map(h => [h.file, h.what.split(' --token')[0], h.by]), [
    [`~/${GLOBAL_HOOKS}`, 'PostToolUse: sh ~/lint.sh', null],
    [`~/${GLOBAL_HOOKS}`, 'SessionStart: sh start.sh', null],
    [`~/${PLUGIN_HOOKS}`, 'Stop: sh on-plugin.sh', null],
    [`~/${all}/unset/hooks.json`, 'Stop: sh unset-plugin.sh', null],
    [`~/${PROJECT_HOOKS}`, 'Stop: /Applications/GoneTestApp.app/project-stop.sh', 'GoneTestApp'],
    ['~/projects/app/.agents/plugins/portable/hooks.json', 'UserPromptSubmit: node check.mjs', null],
  ])
  assert.deepEqual(out.phase1.hooks.filter(h => h.agent === 'antigravity').map(h => [h.scope, h.event, h.script]), [
    ['global', 'PostToolUse', 'lint.sh'], ['global', 'SessionStart', 'start.sh'], ['global', 'Stop', 'on-plugin.sh'], ['global', 'Stop', 'unset-plugin.sh'],
    ['repo', 'Stop', 'project-stop.sh'], ['repo', 'UserPromptSubmit', 'check.mjs'],
  ])
  assert.deepEqual(out.phase1.overview.antigravity.caps.hooks.items, []) // listed once, as hooks

  // The same command in another tool's file reads the same.
  fx.write('.codex/hooks.json', { hooks: { PostToolUse: [{ hooks: [{ command: `sh ~/lint.sh --token ${token}` }] }] } })
  const json = mamemop(fx, 'hooks', '--json'), listed = JSON.parse(json), text = mamemop(fx, 'hooks', '--agent', 'ag'), status = mamemop(fx, 'status', '--json'), audit = mamemop(fx, 'audit', '--json')
  const what = agent => listed.find(h => h.agent === agent && h.what.startsWith('PostToolUse')).what
  assert.equal(what('antigravity'), what('codex'))
  assert.match(what('antigravity'), /REDACTED/)
  assert.deepEqual(listed.filter(h => h.agent === 'antigravity'), rows)
  for (const h of rows) assert.ok(text.includes(h.what.split(' --token')[0]), h.what)
  assert.match(status, /\b1 orphan hooks?\b/)
  assert.match(audit, /GoneTestApp left 1 hook in antigravity/)
  for (const said of [JSON.stringify(out), json, text, status, audit]) for (let i = 0; i + 8 <= 32; i++) assert.ok(!said.includes(token.slice(7 + i, 15 + i)))
})

for (const kind of ['malformed', 'unreadable', 'FIFO', 'link to a FIFO', 'link to a credential file', 'folder']) {
  test(`Antigravity hooks: a ${kind} hooks.json is passed over in every place`, t => {
    const fx = configFixture(t, 'antigravity-bad'), places = [GLOBAL_HOOKS, PROJECT_HOOKS, PLUGIN_HOOKS], secret = 'HOOK_SAFE_SENTINEL_4242'
    fx.write('.gemini/config/plugins/on/plugin.json', { name: 'on' })
    fx.write('.gemini/config/plugins/other/plugin.json', { name: 'other' })
    fx.write('.gemini/config/plugins/other/hooks.json', stopHook('sh still-here.sh'))
    fx.write('.gemini/config/plugins/off/plugin.json', { disabled: true })
    fx.write('.gemini/config/plugins/off/hooks.json', '{')
    if (kind === 'unreadable' && process.getuid?.() === 0) return t.skip('root can read mode 000')
    for (const rel of places) {
      const file = path.join(fx.home, rel), pipe = kind === 'FIFO' ? file : `${file}.pipe`
      fs.mkdirSync(path.dirname(file), { recursive: true })
      if (kind === 'malformed') fx.write(rel, `{"own":{"Stop":[{"command":"${secret}"`)
      else if (kind === 'unreadable') fx.write(rel, stopHook(secret), 0o000)
      else if (kind === 'folder') fs.mkdirSync(file)
      else if (kind.includes('credential')) fs.symlinkSync(fx.write(path.join(path.dirname(file), 'auth.json'), stopHook(secret)), file)
      else {
        if (spawnSync('mkfifo', [pipe]).status !== 0) return t.skip('mkfifo unavailable')
        if (pipe !== file) fs.symlinkSync(pipe, file)
      }
    }
    const out = fx.run(), audit = JSON.parse(mamemop(fx, 'audit', '--json')), hooks = JSON.parse(mamemop(fx, 'hooks', '--json'))
    assert.deepEqual(hooks.map(h => h.what), ['Stop: sh still-here.sh'])
    assert.deepEqual(out.phase1.hooks.map(h => h.script), ['still-here.sh'])
    // As for the other tools: a file that is there and does not parse is reported, and what is no file is not.
    const told = ['malformed', 'unreadable'].includes(kind) ? places.map(rel => `~/${rel}`).sort() : []
    assert.deepEqual((audit.rows || audit).filter(r => r.category === 'config').map(r => r.target).sort(), told)
    assert.ok(!JSON.stringify([out, audit, hooks]).includes(secret))
  })
}

test('Antigravity hooks: a project file that is a link to the global one is listed once', t => {
  const fx = configFixture(t, 'antigravity-link')
  fs.mkdirSync(path.join(fx.repo, '.agents'))
  fs.symlinkSync(fx.write(GLOBAL_HOOKS, stopHook('sh one.sh')), path.join(fx.home, PROJECT_HOOKS))
  const out = fx.run()
  assert.deepEqual(out.hooks.rows.map(h => h.file), [`~/${GLOBAL_HOOKS}`])
  assert.deepEqual(out.phase1.hooks.map(h => h.scope), ['global'])
})

test('Antigravity hooks: an argument is hidden whole, and none of it names an app', t => {
  const fx = configFixture(t, 'antigravity-args'), tail = 'secretTail'
  const cases = [
    [['--password', `first ${tail}`], '--password <REDACTED>'], [['--token', `first ${tail}`], '--token <REDACTED>'],
    [['--secret', `first\n${tail}`], '--secret <REDACTED>'], [['--api-key', `"first" ${tail}`], '--api-key <REDACTED>'],
    [['--key', `first ${tail}`], '--key <REDACTED>'], [['-p', `first ${tail}`], '-p <REDACTED>'],
    [[`--password=first ${tail}`], '--password=<REDACTED>'], [[`--token=$first ${tail}`], '--token=<REDACTED>'],
    [['-e', `API_KEY=first ${tail}`], '-e API_KEY=<REDACTED>'], [[`--env=API_KEY=first ${tail}`], '--env=API_KEY=<REDACTED>'],
    [['-H', `X-Own: first ${tail}`], '-H <REDACTED>'], [['-u', `me:first ${tail}`], '-u <REDACTED>'],
    [[`-p=first ${tail}`], '-p=<REDACTED>'], [[`-uuser:first ${tail}`], '-u<REDACTED>'],
    [['--db.password', `first ${tail}`], '--db.password <REDACTED>'],
    [[`--db.password=first ${tail}`], '--db.password=<REDACTED>'],
    [[`-HX-Own: first ${tail}`], '-H<REDACTED>'],
    [['--token', '--password', `first ${tail}`], '--token <REDACTED> <REDACTED>'],
    [['--token', '/Applications/sk-abcdefghijklmnop.app/x'], '--token <REDACTED>'],
    [['my check.mjs', '--verbose', 'a b'], 'my check.mjs --verbose a b'],
  ]
  const hooks = { Stop: cases.map(([args]) => ({ command: 'node', args })), SessionStart: [{ command: 'node --password', args: [`first ${tail}`] }] }
  fx.write(PROJECT_HOOKS, { hooks })
  const out = fx.run(), json = mamemop(fx, 'hooks', '--json'), listed = JSON.parse(json)
  assert.deepEqual(listed.map(h => h.what), [...cases.map(([, shown]) => `Stop: node ${shown}`), 'SessionStart: node --password <REDACTED>'].map(w => w.slice(0, 60)))
  assert.deepEqual(out.phase1.hooks.map(h => h.by), listed.map(() => null))
  assert.deepEqual(listed.map(h => h.by), listed.map(() => null))
  const file = safeReadPreview(path.join(fx.home, PROJECT_HOOKS), { maxLines: Infinity }).lines.join('\n') // what the TUI opens
  assert.match(file, /my check\.mjs/)
  const mixed = safeReadPreview(fx.write('mixed.json', { args: [`--password=first ${tail}`, 5, '--token', 1234567, null] })).lines.join('\n')
  assert.deepEqual(JSON.parse(mixed).args, ['--password=<REDACTED>', 5, '--token', '<REDACTED>', null])
  for (const said of [json, mamemop(fx, 'hooks'), mamemop(fx, 'audit', '--json'), mamemop(fx, 'status', '--json'), JSON.stringify(out), file]) assert.doesNotMatch(said, /secretTail|abcdefgh/)
})

test('the TUI loader names no app from a secret in a hook of any tool', t => {
  const fx = configFixture(t, 'owner'), Stop = [{ hooks: [{ command: 'node x.mjs --token /Applications/sk-abcdefghijklmnop.app/x' }, { command: '/Applications/GoneTestApp.app/x' }] }]
  fx.write('.claude/settings.json', { hooks: { Stop } })
  fx.write('.codex/hooks.json', { hooks: { Stop } })
  const { phase1 } = fx.run()
  assert.deepEqual(phase1.hooks.map(h => h.by), [null, 'GoneTestApp', null, 'GoneTestApp'])
  assert.doesNotMatch(JSON.stringify(phase1), /abcdefgh/)
})

test('the TUI loader keeps what a hook waits for, where its tool looks at that, and never a secret in it', t => {
  const fx = configFixture(t, 'matchers')
  const hook = (name, more = {}) => ({ type: 'command', command: `/opt/${name}.sh`, ...more }), group = (name, matcher, more) => ({ matcher, hooks: [hook(name, more)] })
  const planted = { token: 'ghp_' + 'Q7w8E9r0T1y2U3i4O5p6A7s8D9f0G1h2J3k4', api: 'sk-ant-api03-' + 'Zx9Cv8Bn7Mq6Wl5Er4Ty3Ui2', url: 'Hq8mVr2kLw5z', assign: 'Bt4nXc7pJd9s', flag: 'Fy6gRk3wNe1v', header: 'Lp2sDz8hTa5u', short: 'Uo9jMi4bVq7x', matcher: 'Ws5eKg1cPf8y' }
  const claude = {
    PreToolUse: [
      group('plain', 'Bash', { if: 'Bash(git *)' }), group('all', '*'), group('dots', '.*'), group('empty', ''), group('odd', 7, { if: ['Bash'] }), { hooks: [hook('none')] },
      group('s-token', `Bash|${planted.token}`, { if: `Bash(${planted.token} *)` }), group('s-api', planted.api, { if: `Bash(run ${planted.api})` }), group('s-url', `x.*https://me:${planted.url}@example.com`, { if: `WebFetch(https://me:${planted.url}@example.com/*)` }),
      group('s-assign', `API_KEY=${planted.matcher}`, { if: `Bash(DEPLOY_TOKEN=${planted.assign} npm *)` }), group('s-flag', 'Bash', { if: `Bash(deploy --password ${planted.flag})` }),
      group('s-header', 'Bash', { if: `Bash(curl -H "Authorization: Bearer ${planted.header}" *)` }), group('s-short', 'Bash', { if: `Bash(mysql -p${planted.short} *)` }),
    ],
    SessionStart: [group('start', 'startup|resume', { if: 'Bash(git *)' })],
    ...Object.fromEntries(['UserPromptSubmit', 'PostToolBatch', 'Stop', 'TeammateIdle', 'TaskCreated', 'TaskCompleted', 'WorktreeCreate', 'WorktreeRemove', 'MessageDisplay', 'CwdChanged'].map(e => [e, [group('ignored', 'Bash', { if: 'Bash(git *)' })]])),
  }
  fx.write('.claude/settings.json', { hooks: claude })
  fx.write('.codex/hooks.json', { hooks: { PreToolUse: [group('codex', '^Bash$', { if: 'Bash(git *)' })], ...Object.fromEntries(['UserPromptSubmit', 'Stop', 'Interrupt'].map(e => [e, [group('ignored', 'Bash')]])) } })
  fx.write('.gemini/config/hooks.json', { mine: { PreToolUse: [group('gravity', 'run_command')], PostToolUse: [group('gravity', `run|${planted.token}`)], PreInvocation: [{ ...hook('ignored'), matcher: 'run_command' }], Stop: [group('ignored', 'run_command')] } })
  const { phase1, hooks: cli } = fx.run(), of = (agent, script, event = 'PreToolUse') => { const { matcher, only } = phase1.hooks.find(h => h.agent === agent && h.script === `${script}.sh` && h.event === event); return [matcher, only] }
  assert.deepEqual(of('claude-code', 'plain'), ['Bash', 'Bash(git *)'])
  for (const name of ['all', 'dots', 'empty', 'odd', 'none']) assert.deepEqual(of('claude-code', name), [null, null], name)
  assert.deepEqual(of('claude-code', 'start', 'SessionStart'), ['startup|resume', null])
  assert.deepEqual(of('codex', 'codex'), ['^Bash$', null])
  assert.deepEqual(of('antigravity', 'gravity'), ['run_command', null])
  const ignored = phase1.hooks.filter(h => h.script === 'ignored.sh')
  assert.equal(ignored.length, 10 + 3 + 2)
  assert.ok(ignored.every(h => h.matcher === null && h.only === null), JSON.stringify(ignored))
  assert.deepEqual(of('claude-code', 's-token'), ['Bash|<REDACTED>', 'Bash(<REDACTED> *)'])
  assert.deepEqual(of('claude-code', 's-assign'), ['API_KEY=<REDACTED>', 'Bash(DEPLOY_TOKEN=<REDACTED> npm *)'])
  assert.deepEqual(of('claude-code', 's-flag')[1], 'Bash(deploy --password <REDACTED>)')
  const told = JSON.stringify([phase1, cli])
  for (const [name, value] of Object.entries(planted)) for (let i = 0; i + 6 <= value.length; i++) {
    const part = value.slice(i, i + 6)
    if (!'sk-ant-api03-'.includes(part)) assert.ok(!told.includes(part), `${name}: ${part}`)
  }
})

test('the TUI loader has the times of a skill, and null for what a file system does not know', t => {
  const fx = configFixture(t, 'times'), dir = path.dirname(fx.write('.agents/skills/sample/SKILL.md', skillFile('sample')))
  fs.utimesSync(path.join(dir, 'SKILL.md'), 1.9e9, 1.9e9)
  const skill = out => out.skills.find(s => s.name === 'sample')
  const now = skill(fx.run().phase1)
  assert.equal(now.updatedMs, 1.9e12)
  assert.ok(!('created' in now) && (now.addedMs === null || Math.abs(now.addedMs - fs.statSync(dir).birthtimeMs) < 1), JSON.stringify(now))
  for (const bad of ['0', 'NaN', '-1', 'undefined']) {
    const code = `import fs from 'node:fs'; const real = fs.statSync; fs.statSync = (...a) => { const s = real(...a); if (s) Object.defineProperty(s, 'birthtimeMs', { value: ${bad} }); return s }
      const { loadPhase1 } = await import(${JSON.stringify(LOADER)}); console.log(JSON.stringify(loadPhase1()))`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: fx.repo, env: { HOME: fx.home, TMPDIR: fx.tmp, PATH: '/usr/bin:/bin' }, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(skill(JSON.parse(r.stdout)).addedMs, null, bad)
  }
})

test('the TUI loader redacts dotted flags, quoted values with spaces, and keeps the bracket of a rule', t => {
  const fx = configFixture(t, 'rules'), hook = (name, rule) => ({ type: 'command', command: `${name}.sh`, if: rule })
  fx.write('.claude/settings.json', { hooks: { PreToolUse: [{ matcher: 'deploy --auth.token MatchCanary', hooks: [hook('probe', 'Bash(deploy -p "abc RuleCanary")'), hook('single', "Bash(deploy --token 'abc RuleCanary')"), hook('flag', 'Bash(deploy --token FlagCanary)')] }] } })
  const { phase1 } = fx.run()
  assert.deepEqual(phase1.hooks.map(h => [h.script, h.matcher, h.only]), [
    ['probe.sh', 'deploy --auth.token <REDACTED>', 'Bash(deploy -p <REDACTED>)'], ['single.sh', 'deploy --auth.token <REDACTED>', 'Bash(deploy --token <REDACTED>)'], ['flag.sh', 'deploy --auth.token <REDACTED>', 'Bash(deploy --token <REDACTED>)'],
  ])
  assert.doesNotMatch(JSON.stringify(phase1), /Canary/)
})

test('hooks --json hides a login whose password holds a comma and a dash', t => {
  const fx = configFixture(t, 'login')
  fx.write('.claude/settings.json', { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'curl -u bob:a,-TailCanary https://example.com', if: 'Bash(curl -u bob:a,-TailCanary *)' }] }] } })
  assert.deepEqual(inventoryCommand(fx, 'hooks').map(r => r.what), ['PreToolUse: curl -u <REDACTED> https://example.com'])
  const { phase1 } = fx.run()
  assert.equal(phase1.hooks[0].only, 'Bash(curl -u <REDACTED> *)')
  assert.doesNotMatch(JSON.stringify(phase1), /TailCanary/)
})
