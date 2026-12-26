// The options of `mamemop` on its own, as a script gets them: run the real CLI and read what it prints.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const CLI = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: os.tmpdir(), encoding: 'utf8' })

test('--version prints the version in package.json and nothing else', () => {
  assert.equal(pkg.version, '0.2.0')
  const { status, stdout, stderr } = run('--version')
  assert.deepEqual({ status, stdout, stderr }, { status: 0, stdout: `${pkg.version}\n`, stderr: '' })
})

test('--version is an option of mamemop itself, takes no value and hides no typing mistake', () => {
  for (const [args, message] of [
    [['--version=1'], /--version takes no value/],
    [['--version', '--bogus'], /unknown option --bogus/],
    [['status', '--version'], /unknown option --version for "status"/],
  ]) {
    const { status, stdout, stderr } = run(...args)
    assert.equal(status, 1, args.join(' '))
    assert.equal(stdout, '', args.join(' '))
    assert.match(stderr, message)
  }
})

test('--help mentions --version, and where --theme and --icons are explained', () => {
  const { status, stdout } = run('--help')
  assert.equal(status, 0)
  assert.match(stdout, /^ {2}--version\s+print the version/m)
  assert.match(stdout, /--theme and --icons .*mamemop tui --help/)
  const tui = run('tui', '--help').stdout
  assert.match(tui, /--theme/)
  assert.match(tui, /--icons/)
})
