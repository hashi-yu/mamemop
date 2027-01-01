// The redaction gate against a mock HOME full of made-up secrets. Run: node --test test/redact.test.mjs
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { safeReadPreview, redactArgs, redactInline, redactRule, isBlockedCredentialFile, stripAnsiControls, REDACTED } from '../src/redact.mjs'
import { FINDINGS } from '../src/tui-copy.mjs'

const modeOf = p => fs.lstatSync(p).mode & 0o777
const MIN = 6 // a leak is any 6 characters of a secret in a row
const secrets = []
let seed = 7
const secret = (prefix = '') => { // opaque unless given a prefix, so only structure or a name can give it away
  let s = ''
  while (s.length < 28) { seed = (seed * 48271) % 2147483647; s += 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'[seed % 56] }
  secrets.push(s)
  return prefix + s
}
let checks = 0
function assertClean(text, where) {
  const flat = String(text).replace(/\s/g, '')
  for (const s of secrets) for (let i = 0; i + MIN <= s.length; i++) { checks++; assert.ok(!flat.includes(s.slice(i, i + MIN)), `secret #${secrets.indexOf(s)} leaked in ${where}`) }
  assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text), `control character in ${where}`)
}

const realHome = process.env.HOME
const CONFIG_ENV = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR']
const realConfigEnv = Object.fromEntries(CONFIG_ENV.map(k => [k, process.env[k]]))
let home
before(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-redact-'))
  process.env.HOME = home
  for (const k of CONFIG_ENV) delete process.env[k]
})
after(() => {
  process.env.HOME = realHome
  for (const k of CONFIG_ENV) { if (realConfigEnv[k] === undefined) delete process.env[k]; else process.env[k] = realConfigEnv[k] }
  fs.rmSync(home, { recursive: true, force: true })
  console.log(`${secrets.length} secrets, ${checks} leak checks`)
})
function preview(rel, content, opts) {
  const file = path.join(home, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  const r = safeReadPreview('~/' + rel, opts)
  const text = r.lines.join('\n')
  assertClean(text, rel)
  return { ...r, text }
}

test('credential files are never opened', () => {
  for (const f of ['.claude/.credentials.json', '.codex/auth.json', '.pi/agent/auth.json', '.mytool/api-key.enc', '.env', '.env.local', '.netrc', '.npmrc', '.ssh/config', '.ssh/id_ed25519', '.aws/credentials', 'k.pem', 'secrets.toml', '.git-credentials']) {
    assert.ok(isBlockedCredentialFile('/x/' + f), f)
    const r = preview(f, `{"access_token": "${secret()}"}`)
    assert.equal(r.blocked, true, f)
  }
  for (const f of ['/x/settings.json', '/x/SKILL.md', '/x/config.toml', '/x/author.json', '/x/environment.md']) assert.ok(!isBlockedCredentialFile(f), f)
})

const privateStores = ['mcp-auth.json', 'mcp_oauth_tokens.json', '.pi/agent/models.json', 'project/.pi/models.json']

test('MCP and pi credential paths are blocked without hiding project models', () => {
  for (const file of privateStores) {
    for (const name of [file, '~/' + file, 'C:\\work\\' + file.replaceAll('/', '\\')]) {
      assert.equal(isBlockedCredentialFile(name), true, name)
    }
  }
  for (const file of ['project/models.json', 'project/src/models.json', 'project/.pilot/models.json', 'project.pi/models.json', 'C:\\work\\src\\models.json']) {
    assert.equal(isBlockedCredentialFile(file), false, file)
  }
  assert.equal(preview('project/models.json', '{"name":"public"}').blocked, false)
})

test('MCP and pi credential files are withheld from previews', () => {
  for (const file of privateStores) {
    assert.equal(preview(file, JSON.stringify({ value: secret() })).blocked, true, file)
  }
})

test('PI_CODING_AGENT_DIR models.json is blocked outside .pi, including nested paths, root aliases and symlinks', () => {
  const custom = path.join(home, 'custom-agent-root') // no .pi segment
  const nested = path.join(custom, 'sub', 'models.json')
  const outside = path.join(home, 'project', 'models.json')
  const sibling = path.join(home, 'custom-agent-root-other', 'models.json')
  const payload = JSON.stringify({ defaultModel: 'hidden', apiKey: secret() })
  for (const file of [path.join(custom, 'models.json'), nested, outside, sibling]) {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, payload)
  }
  const saved = process.env.PI_CODING_AGENT_DIR
  try {
    process.env.PI_CODING_AGENT_DIR = custom + '/'
    for (const file of [path.join(custom, 'models.json'), nested, path.join(custom, 'sub', '..', 'models.json'), path.join(custom.toUpperCase(), 'MODELS.JSON')]) {
      assert.equal(isBlockedCredentialFile(file), true, file)
    }
    for (const file of [outside, sibling, path.resolve(custom, '..', path.basename(custom) + '-other', 'models.json')]) {
      assert.equal(isBlockedCredentialFile(file), false, file)
    }
    const blocked = safeReadPreview(path.join(custom, 'models.json'))
    assert.equal(blocked.blocked, true)
    assertClean(blocked.lines.join('\n'), 'custom PI models.json')
    const allowed = safeReadPreview(outside)
    assert.equal(allowed.blocked, false)
    assert.ok(allowed.lines.join('\n').includes('defaultModel'))

    // An innocently named link to the store is blocked by both its path and its realpath.
    const link = path.join(home, 'innocent-models-link.json')
    fs.symlinkSync(path.join(custom, 'models.json'), link)
    assert.equal(isBlockedCredentialFile(link), true)
    assert.equal(isBlockedCredentialFile(fs.realpathSync(link)), true)
    const linkedPreview = safeReadPreview(link)
    assert.equal(linkedPreview.blocked, true)
    assertClean(linkedPreview.lines.join('\n'), 'linked custom PI models.json')

    // When the configured root itself is a symlink, its real target is blocked too.
    const realRoot = path.join(home, 'real-agent-root'), aliasRoot = path.join(home, 'alias-agent-root')
    fs.mkdirSync(path.join(realRoot, 'deep'), { recursive: true })
    fs.writeFileSync(path.join(realRoot, 'models.json'), payload)
    fs.writeFileSync(path.join(realRoot, 'deep', 'models.json'), payload)
    fs.symlinkSync(realRoot, aliasRoot)
    process.env.PI_CODING_AGENT_DIR = aliasRoot
    for (const file of [path.join(aliasRoot, 'models.json'), path.join(realRoot, 'models.json'), path.join(realRoot, 'deep', 'models.json')]) {
      assert.equal(isBlockedCredentialFile(file), true, file)
    }
    const aliasPreview = safeReadPreview(path.join(realRoot, 'models.json'))
    assert.equal(aliasPreview.blocked, true)
    assertClean(aliasPreview.lines.join('\n'), 'aliased PI models.json')

    // Blank or unset falls back to ~/.pi/agent and does not block unrelated projects.
    for (const blank of ['', '   ', '\t\n']) {
      process.env.PI_CODING_AGENT_DIR = blank
      assert.equal(isBlockedCredentialFile(outside), false, JSON.stringify(blank))
      assert.equal(isBlockedCredentialFile(path.join(home, '.pi/agent/models.json')), true, JSON.stringify(blank))
      assert.equal(isBlockedCredentialFile(path.join(custom, 'models.json')), false, JSON.stringify(blank))
    }
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = saved
  }
})

test('multi-hop symlinks to credential files are blocked at every hop, and cycles terminate safely', () => {
  const pi = path.join(home, 'pi')
  const store = path.join(home, 'store.json')
  const sentinel = secret()
  fs.mkdirSync(pi, { recursive: true })
  fs.writeFileSync(store, JSON.stringify({ defaultModel: 'hidden', apiKey: sentinel }))
  fs.symlinkSync('../store.json', path.join(pi, 'models.json'))
  fs.symlinkSync('models.json', path.join(pi, 'AGENTS.md'))
  fs.symlinkSync(pi, path.join(home, 'alias-pi'))
  const publicFile = path.join(home, 'harmless.txt')
  fs.writeFileSync(publicFile, 'plain public text\n')
  const chain = path.join(home, 'chain')
  fs.mkdirSync(chain, { recursive: true })
  fs.symlinkSync('../harmless.txt', path.join(chain, '.credentials.json'))
  fs.symlinkSync('.credentials.json', path.join(chain, 'notes.md'))
  const projectModels = path.join(home, 'project', 'models.json')
  fs.mkdirSync(path.dirname(projectModels), { recursive: true })
  fs.writeFileSync(projectModels, '{"name":"public"}\n')
  fs.symlinkSync('models.json', path.join(path.dirname(projectModels), 'alias.md'))
  const loops = path.join(home, 'loops')
  fs.mkdirSync(loops, { recursive: true })
  fs.symlinkSync('b.md', path.join(loops, 'a.md'))
  fs.symlinkSync('a.md', path.join(loops, 'b.md'))
  fs.symlinkSync('self.md', path.join(loops, 'self.md'))
  const saved = process.env.PI_CODING_AGENT_DIR
  try {
    process.env.PI_CODING_AGENT_DIR = pi
    for (const target of ['~/pi/AGENTS.md', path.join(pi, 'AGENTS.md'), path.join(home, 'alias-pi', 'AGENTS.md')]) {
      assert.equal(isBlockedCredentialFile(target), true, target)
      const r = safeReadPreview(target)
      assert.equal(r.blocked, true, target)
      assertClean(r.lines.join('\n'), target)
    }
    assert.equal(isBlockedCredentialFile(path.join(chain, 'notes.md')), true)
    assert.equal(safeReadPreview(path.join(chain, 'notes.md')).blocked, true)
    assert.equal(isBlockedCredentialFile(path.join(path.dirname(projectModels), 'alias.md')), false)
    assert.equal(safeReadPreview(path.join(path.dirname(projectModels), 'alias.md')).blocked, false)
    assert.equal(isBlockedCredentialFile(path.join(loops, 'a.md')), false)
    assert.equal(isBlockedCredentialFile(path.join(loops, 'self.md')), false)
    assert.equal(safeReadPreview(path.join(loops, 'a.md')).ok, false)
    let prev = path.join(home, 'hop-end.txt')
    fs.writeFileSync(prev, 'end\n')
    const hopRoot = path.join(home, 'hops')
    fs.mkdirSync(hopRoot, { recursive: true })
    for (let i = 45; i >= 0; i--) {
      const link = path.join(hopRoot, `l${i}.txt`)
      fs.symlinkSync(prev, link)
      prev = link
    }
    assert.equal(isBlockedCredentialFile(prev), false)
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = saved
  }
})

test('a link to a credential file is blocked too', () => {
  preview('.codex/auth.json', `{"token":"${secret()}"}`)
  fs.symlinkSync(path.join(home, '.codex/auth.json'), path.join(home, 'notes.md'))
  assert.equal(safeReadPreview('~/notes.md').blocked, true)
})

test('JSON: secret tables, secret names, and secrets inside strings', () => {
  const doc = {
    model: 'claude-opus-5-6',
    env: { OPENCODE_API_KEY: secret(), HARMLESS_NAME: secret(), PIN: 12345678 },
    openaiApiKey: secret(), githubToken: secret(), nested: [{ clientSecret: { value: secret() } }],
    mcpServers: { demo: { url: `https://user:${secret()}@api.example.com/v1?api_key=${secret()}`, headers: { 'X-Custom': secret() }, args: ['--api-key', secret(), '--port', '80'], http_headers: { A: secret() } } },
    permissions: { allow: [`Bash(DEPLOY_TOKEN=${secret()} ./deploy.sh)`] },
    pem: `-----BEGIN PRIVATE KEY-----\n${secret()}\n-----END PRIVATE KEY-----`,
    approved: { [secret('sk-ant-api03-')]: true },
    skillOverrides: { 'anthropic-skills:skill-creator': 'enabled' },
  }
  const r = preview('.claude/settings.json', JSON.stringify(doc))
  for (const keep of ['claude-opus-5-6', 'skill-creator', '"OPENCODE_API_KEY": "<REDACTED>"', 'api.example.com', './deploy.sh', '--port']) assert.ok(r.text.includes(keep), keep)
  assert.ok(!r.text.includes('12345678'))
  assert.ok(r.redactedCount >= 14)
  const focus = preview('.claude/settings.json', JSON.stringify(doc), { jsonFocusKey: 'env' })
  assert.ok(focus.text.includes('OPENCODE_API_KEY') && !focus.text.includes('claude-opus'))
})

test('JSON that does not parse shows key names only', () => {
  const r = preview('broken.json', `{ "env": { "PLAIN": "${secret()}" }, "list": ["${secret()}"], bare ${secret()}, // ${secret()}\n "open": "${secret()}`)
  assert.ok(r.text.includes('"PLAIN"'))
})

test('TOML: tables, inline tables, dotted keys, multi-line values', () => {
  const r = preview('.codex/config.toml', `model = "gpt-6"
api_token = "${secret()}"
tokens = [
  "${secret()}",
]
[mcp_servers.demo]
command = "npx"
args = ["--token", "${secret()}", "--api-key=${secret()}"]
env = { PLAIN = "${secret()}" }
env.OTHER = "${secret()}"
more = [
  "--password",
  "${secret()}",
]
[mcp_servers.demo.env]
PLAIN = "${secret()}"
# OLD = "${secret()}"
CERT = """
${secret()}
"""
[mcp_servers.demo.http_headers]
"X-Custom" = "${secret()}"
[servers]
one = { command = "x", http_headers = { A = "${secret()}" } }
[projects."/tmp/env"]
trust_level = "trusted"
`)
  for (const keep of ['model = "gpt-6"', 'command = "npx"', '[mcp_servers.demo.env]', 'trust_level = "trusted"']) assert.ok(r.text.includes(keep), keep)
})

test('scripts: assignments, flags, headers, key blocks, escape sequences', () => {
  const r = preview('hook.sh', `#!/bin/sh
export MY_TOKEN="${secret()}"
DB_PASSWORD='${secret()}' API_KEY=ab#,)${secret()} ./run --secret ${secret()} --verbose
curl -u me:${secret()} -H "X-Custom: ${secret()}" -H 'Authorization: token ${secret()}' https://${secret()}@example.com/?sig=${secret()}
OTHER_TOKEN=$MY_TOKEN
printf "\x1b[31m\x1b]52;c;${secret()}\x07"
-----BEGIN OPENSSH PRIVATE KEY-----
${secret()}
-----END OPENSSH PRIVATE KEY-----
echo done
`)
  for (const keep of ['--verbose', 'OTHER_TOKEN=$MY_TOKEN', 'echo done']) assert.ok(r.text.includes(keep), keep)
})

test('JavaScript and TypeScript literals', () => {
  preview('ext.ts', `const apiKey: string = "${secret()}"
const token = process.env.TOKEN ?? "${secret()}"
headers["X-Api-Key"] = \`${secret()}\`
fetch(u, { headers: { "X-Custom": "${secret()}" } })
const o = { headers: {
}, }
const args = ["--password", "${secret()}"]
const init = {
  headers: {
    "X-Custom": "${secret()}",
  },
}
`)
})

test('Markdown keeps its prose and loses token shapes', () => {
  const r = preview('.agents/skills/demo/SKILL.md', `---
name: skill-creator
description: Safe Japanese テスト説明 for API-key handling. keywords: one, two. author: someone
---
password: ${secret()}
${secret('sk-proj-')} ${secret('ghp_')} ${secret('xoxb-1111111111-')} ${secret('AIza')} ${secret('github_pat_')} ${secret('glpat-')}
Bearer ${secret()}
eyJhbGciOiJIUzI1NiJ9.${secret()}.${secret()}
`)
  assert.ok(r.text.includes('Safe Japanese テスト説明 for API-key handling. keywords: one, two. author: someone'))
})

test('redactInline covers commands, URLs and descriptions', () => {
  for (const s of [`API_KEY=${secret()} node hook.js`, `server --api-key ${secret()}`, `https://u:${secret()}@h/p?token=${secret()}`, `x "Authorization: Basic ${secret()}"`, `TOKEN="a"${secret()}`]) assertClean(redactInline(s), 'inline')
  assert.equal(redactInline('PreToolUse: /bin/sh ~/.claude/hook.sh --verbose'), 'PreToolUse: /bin/sh ~/.claude/hook.sh --verbose')
  assert.equal(redactInline(null), '')
  assert.equal(stripAnsiControls('\x1b[31mred\x1b[0m\x07 \u202eok'), 'red ok')
})

test('bare and suffixed pass flags and assignments hide the whole value', () => {
  for (const name of ['pass', 'PASS', 'db-pass', 'mysql_pass', 'Db-PaSs', 'db_Pass']) {
    for (const sep of [' ', '=']) {
      assert.equal(redactInline(`run --${name}${sep}"${secret()} two" --verbose`), `run --${name}${sep}${REDACTED} --verbose`)
    }
    assert.equal(redactInline(`${name}=${secret()} run`), `${name}=${REDACTED} run`)
    assertClean(redactInline(`${name}: '${secret()}'`), name)
  }
  assert.equal(redactInline('pass=0 db_pass=true'), `pass=${REDACTED} db_pass=${REDACTED}`)
  preview('pass.json', JSON.stringify({ pass: secret(), db_pass: secret(), args: ['--db-pass', secret()], command: `run --pass '${secret()}'` }))
  preview('pass.toml', `args = ["--db_pass", "${secret()}"]\ncommand = "run --pass='${secret()}'"`)
  preview('pass.sh', `sh -c 'run --pass ${secret()}'`)
})

const passVariables = ['DBPASS', 'SMTP_PASS_1', 'REDIS_PASS_HOST']
const publicVariables = ['COMPASS', 'BYPASS', 'PASSPORT', 'PASSAGE', 'PASSED', 'PASS_THROUGH', 'PASSTHROUGH']

test('uppercase pass variables stay hidden even with a prefix or trailing fields', () => {
  for (const name of [...passVariables, 'DBPASS2', 'BYPASS_DBPASS']) {
    assert.equal(redactInline(`${name}=${secret()}`), `${name}=${REDACTED}`)
  }
})

test('ordinary words containing pass remain visible', () => {
  for (const name of ['bypass', 'bypass-cache', 'compass', 'passport', 'passage', 'passed', 'pass-through', 'passthrough', 'BYPASS_CACHE', ...publicVariables]) {
    const command = `run --${name} foo ${name}=north --${name}=true`
    assert.equal(redactInline(command), command)
  }
})

function isolatedCli() {
  const root = fs.mkdtempSync(path.join(home, 'hooks-'))
  const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
  const run = (...args) => {
    const env = { HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
    const out = execFileSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: 'utf8', stdio: 'pipe' })
    assertClean(out, args.join(' '))
    return out
  }
  const cache = path.join(root, 'mamemop-cache')
  return { root, run, cache, file: path.join(cache, 'snapshot.json') }
}

test('audit, unused and status agree on plaintext env keys without printing values', () => {
  const { root, run } = isolatedCli()
  const names = ['CREDENTIAL', 'DB_PASSWORD', 'token']
  const env = Object.fromEntries(names.map(name => [name, secret()]))
  fs.mkdirSync(path.join(root, '.claude'))
  fs.writeFileSync(path.join(root, '.claude/settings.json'), JSON.stringify({ env: { ...env, REGION: 'east' } }))
  const audit = JSON.parse(run('audit', '--json')).filter(r => r.category === 'secret')
  const unused = JSON.parse(run('unused', '--json')).filter(r => r.kind === 'secret')
  const status = JSON.parse(run('status', '--json'))
  assert.deepEqual(audit.map(r => r.summary).sort(), names.map(name => `plaintext env key ${name} in ~/.claude/settings.json`))
  assert.equal(status.summary.secrets, names.length)
  assert.deepEqual(unused.map(r => r.name).sort(), names)
  const row = status.rows.find(r => r.area === 'unused')
  assert.equal(row.count, names.length)
  assert.match(row.detail, /, 3 plaintext secrets$/)
})

test('status adds plaintext secrets to the unused breakdown only when present', () => {
  const { root, run } = isolatedCli()
  const detail = 'usage unknown, 0 dead projects, 0 disabled Claude plugins'
  const unused = () => JSON.parse(run('status', '--json')).rows.find(r => r.area === 'unused')
  assert.equal(unused().detail, detail)
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true })
  fs.writeFileSync(path.join(root, '.claude/settings.json'), JSON.stringify({ env: { API_KEY: secret() } }))
  const row = unused()
  assert.equal(row.count, 1)
  assert.equal(row.detail, detail + ', 1 plaintext secret')
})

test('secret headers, assignments and flags mask the entire URL in MCP commands', () => {
  const url = 'https://h/glpat-' + 'a'.repeat(20) + '/TAILcanary'
  for (const value of [url, url + '?token=private', url + '#access_token=private']) {
    for (const command of [`curl -H "X-Token: ${value}"`, `API_KEY=${value}`, `server --token ${value}`]) {
      const config = JSON.stringify({ mcpServers: { demo: { command } } })
      const shown = JSON.parse(preview('app/.mcp.json', config).text).mcpServers.demo.command
      const expected = command.replace(value, REDACTED)
      assert.deepEqual([redactInline(command), shown], [expected, expected])
    }
  }
})

test('MCP query and fragment secrets include the tail after a token-shaped prefix', () => {
  const value = 'glpat-' + 'a'.repeat(20) + '/TAILcanary'
  for (const suffix of ['?token=', '?v=1#token=', '?token=VALUE#access_token=', '?v=1&sig=']) {
    const url = 'https://h/mcp' + suffix.replace('VALUE', value) + value
    const expected = 'https://h/mcp' + suffix.replace('VALUE', REDACTED) + REDACTED
    const config = JSON.stringify({ mcpServers: { demo: { url } } })
    const shown = JSON.parse(preview('app/.mcp.json', config).text).mcpServers.demo.url
    assert.deepEqual([redactInline(url), shown], [expected, expected])
  }
})

test('only the last @ in the authority separates URL credentials from the host', () => {
  const host = 'https://example.org'
  for (const suffix of ['?a=1@example.org', '#abc@example.org', '/path@example.org']) {
    assert.equal(redactInline(host + suffix), host + suffix)
    assert.equal(redactInline('https://user@corp:FIXTURE_PASS@example.org' + suffix), `https://${REDACTED}@example.org${suffix}`)
  }
  for (const mark of ['?', '#']) {
    const url = host + mark + 'token=abc@FIXTURE_TAIL'
    assert.equal(redactInline(url), host + mark + 'token=' + REDACTED)
    assert.equal(preview('url.md', url).text, redactInline(url))
  }
})

function checkUrlPreviews(url, expected) {
  assert.equal(redactInline(url), expected)
  for (const [file, format] of [['url.json', s => JSON.stringify({ url: s }, null, 2)], ['url.toml', s => `url = "${s}"`], ['url.md', s => `See ${s} here`]]) {
    const result = preview(file, format(url))
    assert.equal(result.text, format(expected))
    assert.equal(result.redactedCount > 0, url !== expected)
  }
}

test('URL passwords can contain raw query, fragment and backtick characters', () => {
  for (const password of ['FIXA#FIXB', 'FIXA?FIXB', 'FIXA#FIXB@FIXC', 'FIXA?FIXB@FIXC', '12#FIXB', '12?FIXB']) {
    checkUrlPreviews(`postgres://admin:${password}@db.example.org/app`, `postgres://${REDACTED}@db.example.org/app`)
  }
  checkUrlPreviews('https://user:FIXA`FIXB@example.org/mcp', `https://${REDACTED}@example.org/mcp`)
  for (const host of ['example.org:8080', 'localhost:3000', 'example.org:${PORT}', '[::1]:8443']) {
    const url = `https://${host}?a=1@tail`
    checkUrlPreviews(url, url)
  }
})

test('token-only logins can contain raw query and fragment characters', () => {
  for (const mark of ['?', '#']) {
    checkUrlPreviews(`https://FIXA${mark}FIXB@example.org/mcp`, `https://${REDACTED}@example.org/mcp`)
  }
  for (const base of ['https://example.org', 'https://localhost', 'https://${HOST}', 'http://mcp-server/mcp']) {
    const url = base + '?a=1@tail'
    checkUrlPreviews(url, url)
  }
})

test('encoded logins in parameter names are hidden with their values', () => {
  const login = encodeURIComponent('https://user:FIXA@foo.org')
  for (const name of [login, encodeURIComponent(login), 'bad%ZZname', 'bad%FF']) {
    checkUrlPreviews(`https://example.org/go?${name}=1&page=2`, `https://example.org/go?${REDACTED}&page=2`)
  }
})

test('Git pretty formats are plain text even when they resemble percent codes', () => {
  for (const format of ['%h;%ad;%ae;%s', '%h#%ad', '%h;%an;%cd']) {
    const command = `git log --pretty=format:"${format}"`
    const result = preview('commands.md', command)
    assert.equal(result.text, command)
    assert.equal(result.redactedCount, 0)
  }
  for (const tail of ['?%3Ftoken%3DFIXA', '#https%3A%2F%2Fuser%3AFIXA%40foo.org']) {
    checkUrlPreviews('https://example.org/' + tail, 'https://example.org/' + tail[0] + REDACTED)
  }
})

test('encoded addresses in path segments hide logins and secret parameters', () => {
  const base = 'https://example.org/go/'
  for (const inner of ['https://user:FIXA@foo.org?token=FIXB', 'https://foo.org?token=FIXB']) {
    checkUrlPreviews(base + encodeURIComponent(inner), base + REDACTED)
  }
  checkUrlPreviews(base + 'hello%20world', base + 'hello%20world')
})

test('encoded addresses in query and fragment values hide logins and secret parameters', () => {
  const nested = 'https://foo.org/mcp'
  for (const inner of [nested + '?token=FIXTURE_KEY', nested + '#api%5Fkey=FIXTURE_KEY',
    nested + '?mode=fast;token[]=FIXTURE_KEY', 'https://user:FIXTURE_PASS@foo.org']) {
    const encoded = encodeURIComponent(inner)
    for (const value of [encoded, encodeURIComponent(encoded)]) {
      for (const mark of ['?', '#']) {
        const head = 'https://example.org/auth' + mark + 'redirect_uri='
        const url = head + value + '&page=2', expected = head + REDACTED + '&page=2'
        assert.equal(redactInline(url), expected)
        assert.equal(JSON.parse(preview('url.json', JSON.stringify({ url })).text).url, expected)
        assert.equal(preview('url.toml', `url = "${url}"`).text, `url = "${expected}"`)
      }
    }
  }
  for (const value of [encodeURIComponent(nested + '?mode=fast'), 'hello%20world', '100%25']) {
    const url = 'https://example.org/auth?redirect_uri=' + value
    assert.equal(redactInline(url), url)
  }
})

test('a secret URL parameter is found when its name is written in percent codes', () => {
  for (const name of ['api%5Fkey', 'api%5fkey', 'api%255Fkey', 'token%5B%5D', '%6B%65%79', 'access%2Dtoken', 'x=1&%73ig', 'x=1;api%5Fkey', 'x=1#access%5Ftoken']) {
    const url = `https://example.org/mcp?${name}=FIXTURE_KEY`, expected = `https://example.org/mcp?${name}=${REDACTED}`
    assert.equal(redactInline(url), expected)
    assert.equal(JSON.parse(preview('app/.mcp.json', JSON.stringify({ mcpServers: { demo: { url } } })).text).mcpServers.demo.url, expected)
    for (const [file, text] of [['a.toml', `url = "${url}"`], ['a.md', `See ${url} here`], ['a.sh', `curl ${url}`]]) assert.doesNotMatch(preview(file, text).text, /FIXTURE/, `${file} ${name}`)
  }
  for (const name of ['bad%ZZname', 'bad%FF']) assert.doesNotMatch(redactInline(`https://example.org/mcp?${name}=FIXTURE_KEY`), /FIXTURE/, 'a name that cannot be decoded')
  assert.equal(redactInline('https://example.org/mcp?page%5Fsize=20&q=a%20b'), 'https://example.org/mcp?page%5Fsize=20&q=a%20b')
})

test('a secret URL parameter is found inside the address in another value, and with brackets after its name', () => {
  const names = ['redirect%5Furi=https://foo.org/mcp?token', 'redirect_uri=https://foo.org/mcp?token', 'a=b?c=d?api%5Fkey', 'api%5Fkey[]', 'api%5Fkey%5B%5D', 'api%5fkey%5b0%5d', 'api_key[]', 'token[0]', 'token[a][b]', 'sig[]', 'code%5B%5D', 'filter[code]']
  for (const name of names) {
    const url = `https://example.org/mcp?${name}=FIXTURE_KEY`, expected = `https://example.org/mcp?${name}=${REDACTED}`
    assert.equal(redactInline(url), expected)
    assert.equal(redactInline(url + '?FIXTURE_TAIL&page=2'), expected + '&page=2', 'a question mark does not end a secret')
    assert.equal(JSON.parse(preview('app/.mcp.json', JSON.stringify({ mcpServers: { demo: { url } } })).text).mcpServers.demo.url, expected)
    for (const [file, text] of [['a.toml', `url = "${url}"`], ['a.md', `See ${url} here`], ['a.sh', `curl ${url}`]]) assert.doesNotMatch(preview(file, text).text, /FIXTURE/, `${file} ${name}`)
  }
  for (const plain of ['redirect%5Furi=https://foo.org/mcp?page=2', 'ids[]=20', 'ids%5B0%5D=20']) assert.equal(redactInline(`https://example.org/mcp?${plain}`), `https://example.org/mcp?${plain}`)
})

test('MCP targets hide path credentials in listings, previews and both sides of a diff', () => {
  const { root, run, file } = isolatedCli()
  run('diff')
  const baseline = JSON.parse(fs.readFileSync(file, 'utf8'))
  const host = 'https://example.org'
  baseline.state.mcp.old = `${host}/%67lpat-${secret()}/sse`
  fs.writeFileSync(file, JSON.stringify(baseline))

  const paths = ['mcp', 'sse', 'v1', 'api/v2/mcp', 'openai-compatible-endpoint-name', 'openai_compatible_endpoint_name', 'hello%20world']
  const tokens = [
    ...['github_pat_', 'glpat-', 'AIza', 'npm_', 'hf_', 'ghp_'].map(prefix => prefix + 'a'.repeat(20)),
    'AKIA' + 'B'.repeat(16), 'aB3' + 'x'.repeat(21),
    `eyJ${secret()}.${secret()}.${secret()}`, `%67lpat-${secret()}`, '%61B3' + 'x'.repeat(21), 'route%2FaB3' + 'x'.repeat(21),
  ]
  const mcpServers = {
    embedded: { command: `node proxy wss://example.org/team's/%67lpat-${secret()}/mcp` },
    slack: { url: `https://hooks.slack.com/services/T00000000/B00000000/${secret()}` },
    login: { url: `https://user:${secret()}@example.org/mcp?other=${secret('aB3')}#${secret('aB3')}` },
  }
  paths.forEach((p, i) => { mcpServers['safe' + i] = { url: host + '/' + p } })
  tokens.forEach((t, i) => { mcpServers['private' + i] = { url: `${host}/api/${t}/mcp` } })
  const config = JSON.stringify({ mcpServers })
  fs.writeFileSync(path.join(root, '.mcp.json'), config)
  const rows = JSON.parse(run('mcp', '--json'))
  const targets = Object.fromEntries(rows.map(r => [r.name, r.target]))
  paths.forEach((p, i) => assert.equal(targets['safe' + i], host + '/' + p))
  tokens.forEach((_, i) => assert.equal(targets['private' + i], `${host}/api/${REDACTED}/mcp`))
  assert.equal(targets.embedded, `node proxy wss://example.org/team's/${REDACTED}/mcp`)
  assert.ok(!targets.slack.includes('T00000000'))
  assert.equal(targets.login, host + '/mcp?…')
  for (const out of [run('mcp', '--all'), run('json'), preview('app/.mcp.json', config).text]) {
    for (const token of tokens) assert.ok(!out.includes(token), token)
    assert.ok(out.includes(paths[4]))
  }
  run('status')
  const diff = JSON.parse(run('diff', '--json')).rows.filter(r => r.kind === 'mcp')
  assert.ok(diff.some(r => r.before === `${host}/${REDACTED}/sse`))
  assert.ok(diff.some(r => r.after === `${host}/api/${REDACTED}/mcp`))
  run('diff', '--save')
  assertClean(fs.readFileSync(file, 'utf8'), 'MCP snapshot')
})

test('hooks, JSON, diff and exports distinguish pass variables from ordinary words', () => {
  const { root, run, file } = isolatedCli()
  const commands = [...passVariables.map(name => `${name}=${secret()}`), ...publicVariables.map(name => `${name}=north`)]
  const hooks = commands.map(command => ({ type: 'command', command }))
  const check = text => {
    assertClean(text, 'uppercase hook commands')
    for (const name of passVariables) assert.ok(text.includes(`${name}=${REDACTED}`), name)
    for (const name of publicVariables) assert.ok(text.includes(`${name}=north`), name)
  }
  fs.mkdirSync(path.join(root, '.codex'))
  run('diff')
  fs.writeFileSync(path.join(root, '.codex', 'hooks.json'), JSON.stringify({ hooks: { Stop: [{ hooks }] } }))
  check(run('hooks', '--all'))
  check(run('hooks', '--json'))
  check(run('json'))
  check(run('diff', '--save', '--json'))
  check(fs.readFileSync(file, 'utf8'))
  run('backup', '--apply')
  const backups = path.join(root, '.mamemop-backups')
  const bundle = fs.readdirSync(backups).find(id => id.endsWith('-export'))
  check(fs.readFileSync(path.join(backups, bundle, 'files', 'codex-hooks.json'), 'utf8'))
})

test('CLI hook commands are redacted before truncation, including app rows and diff snapshots', () => {
  const { root, run, cache, file } = isolatedCli()
  const put = (file, ...commands) => {
    const hooks = commands.map(command => ({ type: 'command', command }))
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), JSON.stringify({ hooks: { Stop: [{ hooks }] } }))
  }
  put('.claude/settings.json', `curl -H "Authorization: Bearer ${secret()}"`, `/Applications/Acme Helper.app/run --token ${secret()}`)
  put('.claude/settings.local.json', `run --api-key=${secret()}`, `ENV_TOKEN=${secret()} run`)
  put('.codex/hooks.json', `curl https://long-username-here:${secret()}@example.org`,
    `run --pass ${secret()}`, `run --db-pass=${secret()}`, `mysql_pass=${secret()} run`)

  const hooks = JSON.parse(run('hooks', '--json'))
  assert.equal(hooks.length, 8)
  assert.ok(hooks.every(h => h.what.includes(REDACTED) && h.what.length <= 60))
  assert.ok(run('hooks', '--all').includes(REDACTED))
  const app = JSON.parse(run('apps', '--json')).find(a => a.app === 'Acme Helper')
  assert.equal(app.wrote[0].by, 'Acme Helper')
  assert.equal(JSON.parse(run('json')).hooks.length, 8)

  const checkSnapshot = () => {
    const text = fs.readFileSync(file, 'utf8')
    assertClean(text, 'snapshot')
    assert.equal(JSON.parse(text).state.hooks.length, 8)
    assert.equal(modeOf(cache), 0o700)
    assert.equal(modeOf(file), 0o600)
  }
  run('diff')
  checkSnapshot()
  fs.chmodSync(cache, 0o755)
  fs.chmodSync(file, 0o644)
  const { at, state } = JSON.parse(fs.readFileSync(file, 'utf8'))
  state.hooks = [`codex||~/.codex/hooks.json|Stop: curl https://long-username-here:${secret()}`]
  state.plugins.removed = {}
  fs.writeFileSync(file, JSON.stringify({ at, state }))
  assert.ok(JSON.parse(run('diff', '--json')).rows.some(r => r.kind === 'plugin' && r.name === 'removed'))
  checkSnapshot()
  fs.chmodSync(file, 0o644)
  run('diff', '--save')
  checkSnapshot()
})

test('legacy hook migration keeps pending directory app removals until diff --save', () => {
  const { root, run, cache, file } = isolatedCli()
  const dir = path.join(root, '.paseo')
  fs.mkdirSync(dir)
  run('diff')
  const { at, state } = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(state.apps.paseo.hooks, 0)
  const token = secret()
  state.hooks = [`codex|${token}|~/.codex/hooks.json|Stop: run --token ${token}`]
  state.apps[token] = { state: 'missing', hooks: 1, dirs: [] }
  state.apps.bb = { state: 'missing', hooks: 1, dirs: [] }
  fs.writeFileSync(file, JSON.stringify({ at, state }))
  fs.rmdirSync(dir)

  for (let i = 0; i < 2; i++) {
    const diff = JSON.parse(run('diff', '--json'))
    assert.equal(diff.saved, false)
    assert.equal(diff.baselineAt, at)
    assert.deepEqual(diff.rows, [{ kind: 'app', change: 'removed', name: 'paseo', before: state.apps.paseo, after: null }])
    assertClean(fs.readFileSync(file, 'utf8'), 'migrated snapshot')
    assert.equal(modeOf(cache), 0o700)
    assert.equal(modeOf(file), 0o600)
  }
  assert.equal(JSON.parse(run('diff', '--save', '--json')).saved, true)
  assert.deepEqual(JSON.parse(run('diff', '--json')).rows, [])
})

test('service lists: private links, headers, arguments, and one part of a big file', () => {
  const mcpServers = {
    web: { type: 'http', url: `https://mcp.example.com/s/${secret('aB3')}/mcp`, headers: { 'X-Custom': secret() } },
    login: { url: `https://me:${secret()}@mcp.example.com/${secret('aB3')}/mcp?key=${secret()}` },
    tool: { command: `run --token ${secret()}`, args: ['-y', 'server', '--api-key', secret(), `--token=${secret()}`], env: { PLAIN: secret() } },
  }
  for (const rel of ['projects/app/.mcp.json', 'projects/app/.claude/settings.local.json']) {
    const r = preview(rel, JSON.stringify({ mcpServers, env: { ANY: secret() }, permissions: { allow: [`Bash(API_KEY=${secret()} ./x)`] } }))
    for (const keep of ['"web"', 'mcp.example.com/s/', '"command"', '"PLAIN": "<REDACTED>"']) assert.ok(r.text.includes(keep), keep)
  }
  const doc = { note: secret(), oauthAccount: { emailAddress: secret() }, customApiKeyResponses: { approved: [secret()] }, padding: 'x'.repeat(400 * 1024), mcpServers }
  const part = preview('.claude.json', JSON.stringify(doc), { jsonFocusKey: 'mcpServers' })
  assert.ok(part.text.includes('"web"') && !/oauthAccount|note|padding/.test(part.text))
  assert.equal(preview('.claude.json', JSON.stringify({ note: secret() }), { jsonFocusKey: 'mcpServers' }).text, '{}')
  for (const s of Object.values(mcpServers)) assertClean(redactInline(s.url || s.command), 'service target')
  assert.equal(redactInline('https://github.com/a/b/commit/0123456789abcdef0123456789abcdef01234567'), 'https://github.com/a/b/commit/0123456789abcdef0123456789abcdef01234567')
})

test('a secret after a colon and other words is still found', () => {
  preview('skill.md', `description: Only for this app. API_KEY=${secret()}\nnote: use it with password=${secret()}\n`)
})

test('unreadable, binary, oversized and hostile files fail closed', () => {
  assert.equal(safeReadPreview('~/nope').ok, false)
  assert.equal(safeReadPreview('~').ok, false)
  assert.equal(safeReadPreview(null).ok, false)
  assert.equal(preview('bin.dat', Buffer.concat([Buffer.alloc(9000, 65), Buffer.from([0]), Buffer.from(secret())])).blocked, true)
  assert.equal(preview('long.txt', 'x'.repeat(300 * 1024) + secret()).blocked, true)
  const pad = 'a\n'.repeat(131050) // the 256 KB limit falls inside the token
  assert.equal(preview('cut.txt', pad + secret('sk-ant-')).truncated, true)
  const start = performance.now()
  for (const unit of ['a', '"', 'a.b-', 'x="', 'key: ', '--key ', 'env:{', '?a=']) preview('slow.txt', unit.repeat(Math.floor(250000 / unit.length)))
  assert.ok(performance.now() - start < 3000, 'pathological lines must not hang the screen')
  assert.equal(REDACTED, '<REDACTED>')
})

test('sync-instructions: @file includes are synced, real divergence is still flagged', async () => {
  const { planFix } = await import('../src/mutate.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mamemop-sync-'))
  try {
    const makeProject = (name, claude, agents) => {
      const homeDir = path.join(root, name + '-home')
      const cwd = path.join(root, name)
      fs.mkdirSync(homeDir, { recursive: true })
      fs.mkdirSync(cwd, { recursive: true })
      if (claude !== null) fs.writeFileSync(path.join(cwd, 'CLAUDE.md'), claude)
      if (agents !== null) fs.writeFileSync(path.join(cwd, 'AGENTS.md'), agents)
      return { homeDir, cwd }
    }
    const syncRows = opts => planFix({ ...opts, kinds: ['sync-instructions'] }).rows

    for (const [name, claude, agents] of [
      ['at-agents', '@AGENTS.md\n', '# Agents\nUse small steps.\n'],
      ['at-dot-agents', '@./AGENTS.md', '# Agents\nUse small steps.\n'],
    ]) {
      assert.deepEqual(syncRows(makeProject(name, claude, agents)), [], name)
    }

    const diverged = syncRows(makeProject('diverged', '# Claude\nBe brief.\n', '# Agents\nUse small steps.\n'))
    assert.equal(diverged.length, 1, 'diverged pair is reported')
    assert.equal(diverged[0].blocked, 'files differ — merge manually')

    const mixed = syncRows(makeProject('mixed', '@AGENTS.md\n\n# Extra rules\n', '# Agents\nUse small steps.\n'))
    assert.equal(mixed.length, 1, 'include plus extra content is still diverged')

    const wrongTarget = syncRows(makeProject('wrong-target', '@OTHER.md\n', '# Agents\nUse small steps.\n'))
    assert.equal(wrongTarget.length, 1, 'include of another file is still diverged')

    const unreadableRef = syncRows(makeProject('trailing-slash', '@AGENTS.md/\n', '# Agents\nUse small steps.\n'))
    assert.equal(unreadableRef.length, 1, 'a reference that cannot be opened is still diverged')

    const viaSymlink = makeProject('symlink-dotdot', '@alias/../AGENTS.md\n', 'shared\n')
    fs.mkdirSync(path.join(viaSymlink.cwd, 'elsewhere', 'child'), { recursive: true })
    fs.writeFileSync(path.join(viaSymlink.cwd, 'elsewhere', 'AGENTS.md'), 'different\n')
    fs.symlinkSync('elsewhere/child', path.join(viaSymlink.cwd, 'alias'))
    assert.equal(syncRows(viaSymlink).length, 1, 'a reference through a symlink to another file is still diverged')

    const throughAlias = makeProject('symlink-same', '@alias/AGENTS.md\n', 'shared\n')
    fs.symlinkSync('.', path.join(throughAlias.cwd, 'alias'))
    assert.deepEqual(syncRows(throughAlias), [], 'a reference reaching the same file through a symlink is synced')

    assert.equal(syncRows(makeProject('reverse-only', '# Claude\nBe brief.\n', '@CLAUDE.md\n')).length, 1, 'a reverse include alone is still diverged')

    const missingWithReverse = makeProject('missing-with-reverse', '@absent\n', '@CLAUDE.md\n')
    assert.equal(syncRows(missingWithReverse).length, 1, 'a reverse include does not hide a missing forward reference')

    const otherWithReverse = makeProject('other-with-reverse', '@other.md\n', '@CLAUDE.md\n')
    fs.writeFileSync(path.join(otherWithReverse.cwd, 'other.md'), 'different\n')
    assert.equal(syncRows(otherWithReverse).length, 1, 'a reverse include does not hide a wrong forward reference')

    const spacedRef = makeProject('spaced-ref', '@ AGENTS.md\n', 'shared\n')
    fs.writeFileSync(path.join(spacedRef.cwd, ' AGENTS.md'), 'different\n')
    assert.equal(syncRows(spacedRef).length, 1, 'whitespace after @ is not an include')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

// ---- changes and their rollback backups ----
const M = await import('../src/mutate.mjs')
function changeHome(name) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), `mamemop-change-${name}-`)), at = (...p) => path.join(homeDir, ...p)
  const put = (rel, text, mode = 0o644) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), text); fs.chmodSync(at(rel), mode) }
  const token = secret()
  put('.codex/config.toml', `model = "gpt"\n[mcp_servers.a.env]\nTOKEN = "${token}"\n[projects."/no/such/one"]\ntrust_level = "trusted"\n[projects."/no/such/two"]\ntrust_level = "trusted"\n`, 0o640)
  put('.claude/settings.json', JSON.stringify({ env: { API_KEY: token }, enabledPlugins: { 'off@m': false, 'on@m': true } }, null, 2))
  put('.codex/old.sh', '#!/bin/sh\necho hello\n', 0o755)
  put('.agents/skills/demo/SKILL.md', 'Body.\n')
  fs.mkdirSync(at('.claude/skills'))
  fs.symlinkSync('/no/such/skill', at('.claude/skills/ghost'))
  const read = rel => fs.readFileSync(at(rel), 'utf8')
  return { homeDir, at, put, read, token, clean: kind => M.planClean({ homeDir, kinds: [kind], appsDir: at('Applications') }).rows, fix: kind => M.planFix({ homeDir, kinds: [kind] }).rows, end: () => fs.rmSync(homeDir, { recursive: true, force: true }) }
}
const applyIn = (h, rows) => M.executePlan(rows, { apply: true, homeDir: h.homeDir, label: 'tui' })
const idOf = run => path.basename(run.backupDir)

test('custom PI_CODING_AGENT_DIR models.json stays out of exports, previews and inventories', () => {
  const h = changeHome('pi-models-export')
  const saved = process.env.PI_CODING_AGENT_DIR
  try {
    const custom = h.at('custom-agent-root')
    h.put('custom-agent-root/models.json', JSON.stringify({ apiKey: secret(), defaultModel: 'hidden-model' }))
    fs.rmSync(h.at('.claude/CLAUDE.md'), { force: true })
    fs.symlinkSync(path.join(custom, 'models.json'), h.at('.claude/CLAUDE.md'))
    process.env.PI_CODING_AGENT_DIR = custom
    assert.equal(safeReadPreview(h.at('.claude/CLAUDE.md')).blocked, true)
    const { backupDir } = M.createExportBackup({ homeDir: h.homeDir, apply: true })
    assert.ok(!fs.existsSync(path.join(backupDir, 'files', 'claude-CLAUDE.md')))
    for (const rel of fs.readdirSync(backupDir, { recursive: true })) {
      const file = path.join(backupDir, rel)
      if (fs.statSync(file).isFile()) assertClean(fs.readFileSync(file, 'utf8'), `export ${rel}`)
    }
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = saved
    h.end()
  }
})

test('secret query values include semicolons and stop before the next parameter or fragment', () => {
  for (const tail of ['&v=1', '#view', '"', ' more', '']) {
    assert.equal(redactInline('https://example.org/?token=abc;CANARY27' + tail), 'https://example.org/?token=' + REDACTED + tail)
  }
  assert.equal(redactInline('?v=1;sig=abc;CANARY27'), '?v=1;sig=' + REDACTED)
})

test('query values include embedded apostrophes and retain enclosing quotes', () => {
  const url = 'https://example.org/?token='
  for (const tail of ['&v=1', '#view', '']) {
    assert.equal(redactInline(url + "abc'CANARY28" + tail), url + REDACTED + tail)
  }
  assert.equal(redactInline(`curl '${url}abc' --verbose`), `curl '${url}${REDACTED}' --verbose`)
  assert.equal(redactInline(`curl '${url}abc'; echo ok`), `curl '${url}${REDACTED}'; echo ok`)
  assert.equal(preview('url.toml', `url = '${url}abc'`).text, `url = '${url}${REDACTED}'`)
  assert.equal(preview('url.toml', `url = "${url}abc'CANARY28"`).text, `url = "${url}${REDACTED}"`)
  assert.equal(JSON.parse(preview('url.json', JSON.stringify({ url: url + "abc'CANARY28" })).text).url, url + REDACTED)
})

test('export recognizes a TOML flag after the opening newline of a multiline string', () => {
  const h = changeHome('export-newline')
  try {
    const source = [`"""`, `'''`].flatMap((quote, i) => ['\n', '\r\n'].map((newline, j) =>
      `args${i}${j} = [${quote}${newline}--token${quote}, "CANARY29", "keep"]`)).join('\n')
    h.put('.codex/config.toml', source)
    const { backupDir } = M.createExportBackup({ homeDir: h.homeDir, apply: true })
    const config = fs.readFileSync(path.join(backupDir, 'files', 'codex-config.toml'), 'utf8')
    assert.equal(config, source.replaceAll('\r\n', '\n').replaceAll('CANARY29', REDACTED))
    const parsed = execFileSync('python3', ['-B', '-c', 'import json, sys, tomllib; print(json.dumps(tomllib.loads(sys.stdin.read())))'], { input: config })
    assert.deepEqual(Object.values(JSON.parse(parsed)), Array(4).fill(['--token', REDACTED, 'keep']))
  } finally { h.end() }
})

test('quoted secret flags and dash-prefixed values keep neighboring options', () => {
  for (const flag of ['"--token"', "'--api-key'", '--token']) {
    for (const sep of [' ', '=']) {
      for (const value of ['CANARY14', '--CANARY18', '-x']) {
        assert.equal(redactInline(`run --verbose ${flag}${sep}${value} --output file`), `run --verbose ${flag}${sep}${REDACTED} --output file`)
      }
    }
  }
  assert.equal(redactInline('run --token --password CANARY'), `run --token ${REDACTED} ${REDACTED}`)
  assert.equal(redactInline('command = "run --verbose --token CANARY17"'), `command = "run --verbose --token ${REDACTED}"`)
  assert.equal(redactInline('run "--verbose" --output file'), 'run "--verbose" --output file')
})

test('export preserves command quotes and masks complete triple-quoted arguments', () => {
  const h = changeHome('export-multiline')
  try {
    const source = `command = "run --verbose --token CANARY17"
other = 'run --token CANARY17' # keep
args = [
 "--token", # service
 """CANARY13""",
 "--api-key",
 '''CANARY13
CANARY14''',
 "keep",
]
more = ["--token", """CANARY13""", "keep"]
spaced = ["--token" , """CANARY13""", "--verbose"]
split = ["--token",
 """CANARY13""", "--verbose"]
extra = ["""--token""", '''CANARY13''', "keep"]
`
    h.put('.codex/config.toml', source)
    const { backupDir } = M.createExportBackup({ homeDir: h.homeDir, apply: true })
    const config = fs.readFileSync(path.join(backupDir, 'files', 'codex-config.toml'), 'utf8')
    assert.equal(config, source.replace(/CANARY17/g, REDACTED).replace(/"""CANARY13"""|'''CANARY13(?:\nCANARY14)?'''/g, `"${REDACTED}"`))
    assert.equal(h.read('.codex/config.toml'), source)
  } finally { h.end() }
})

test('export keeps TOML array syntax and scrubs flags and URL fragments across files', async t => {
  const h = changeHome('export-args')
  try {
    const source = `https://example.org/?v=1#access_token=${secret()}`
    h.put('.codex/config.toml', `args = [
 "--token", # service
 "${secret()}",
]
other = ["--token=${secret()}", "keep"]
more = [
 '--api-key', # "service"
 # optional comment
 '${secret()}', 'keep',
]
`)
    h.put('.codex/hooks.json', JSON.stringify({ command: `run --verbose --token ${secret()}` }))
    h.put('.agents/.skill-lock.json', JSON.stringify({ source }))
    fs.symlinkSync(source, h.at('.agents/skills/remote'))
    const { backupDir } = M.createExportBackup({ homeDir: h.homeDir, apply: true })
    const read = name => fs.readFileSync(path.join(backupDir, 'files', name), 'utf8')
    const config = read('codex-config.toml')
    await t.test('comments between a flag and its value', () => {
      assert.ok(config.includes(`"--token", # service\n "${REDACTED}",`))
      assert.ok(config.includes(`# optional comment\n "${REDACTED}", 'keep',`))
    })
    await t.test('a preceding switch does not consume a token flag', () => {
      assert.equal(JSON.parse(read('codex-hooks.json')).command, `run --verbose --token ${REDACTED}`)
      assertClean(redactInline(`run -v "--token=part"${secret()}`), 'joined shell word')
    })
    await t.test('fragment parameters after a query in both lock and inventory', () => {
      const expected = `https://example.org/?v=1#access_token=${REDACTED}`
      assert.equal(JSON.parse(read('skill-lock.json')).source, expected)
      const skills = JSON.parse(read('skill-inventory.json')).dirs['~/.agents/skills']
      assert.equal(skills.find(s => s.name === 'remote').target, expected)
    })
    await t.test('an inline flag keeps its closing quote and remaining arguments', () => {
      assert.ok(config.includes(`other = ["--token=${REDACTED}", "keep"]`))
    })
    assertClean(config, 'exported TOML')
  } finally { h.end() }
})

for (const args of [[], ['--apply'], ['--json'], ['--apply', '--json']]) {
  test(`${['backup', ...args].join(' ')} skips invalid Claude settings without leaking secrets`, () => {
    const h = changeHome('invalid-settings')
    try {
      const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
      const apply = args.includes('--apply')
      const invalid = args.includes('--json') ? `{"env":{"OTHER":${secret('ghp_')}}}` : `{"env":{"OTHER":"${secret()}",}}`
      h.put('.claude/settings.json', invalid)
      const { status, stdout, stderr } = spawnSync(process.execPath, [cli, 'backup', ...args], {
        cwd: h.homeDir, env: { HOME: h.homeDir, TMPDIR: h.homeDir }, encoding: 'utf8',
      })
      assertClean(stdout + stderr, 'backup output')
      assert.equal(status, 0)
      assert.match(stderr, /skipped ~\/\.claude\/settings\.json.*invalid JSON.*secret/i)
      assert.doesNotMatch(stdout, /\.claude\/settings\.json/)
      assert.match(stdout, /\.codex\/config\.toml/)
      if (args.includes('--json')) JSON.parse(stdout)
      const root = h.at('.mamemop-backups')
      assert.equal(fs.existsSync(root), apply)
      if (!apply) return
      const dir = path.join(root, fs.readdirSync(root)[0])
      assert.ok(!fs.existsSync(path.join(dir, 'files', 'claude-settings.json')))
      assert.doesNotMatch(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'), /\.claude\/settings\.json/)
      assert.match(fs.readFileSync(path.join(dir, 'files', 'codex-config.toml'), 'utf8'), /model = "gpt"/)
      for (const rel of fs.readdirSync(root, { recursive: true })) {
        const file = path.join(root, rel)
        if (fs.statSync(file).isFile()) assertClean(fs.readFileSync(file, 'utf8'), rel)
      }
    } finally { h.end() }
  })
}

test('backup --apply scrubs every export while rollback restores the original bytes', () => {
  const h = changeHome('export')
  try {
    const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
    const run = (...args) => execFileSync(process.execPath, [cli, 'backup', ...args, '--apply'], {
      cwd: h.homeDir, env: { HOME: h.homeDir, TMPDIR: h.homeDir }, encoding: 'utf8',
    })
    const instructions = [
      ['.claude/CLAUDE.md', 'claude-CLAUDE.md'], ['.codex/AGENTS.md', 'codex-AGENTS.md'],
      ['.gemini/GEMINI.md', 'gemini-GEMINI.md'], ['.config/opencode/AGENTS.md', 'opencode-AGENTS.md'],
    ]
    for (const [file] of instructions) {
      h.put(file, `notes: ${secret('sk-ant-')}\n-----BEGIN PRIVATE KEY-----\n${secret()}\n-----END PRIVATE KEY-----\n${'ok\n'.repeat(410)}keep this\n`)
    }
    const original = `[mcp_servers.a]
command = "export API_TOKEN=${secret()}"
args = ["--verbose", "--token", "${secret()}", "client.js"]
api_key = "${secret()}"
${h.read('.codex/config.toml')}`
    h.put('.codex/config.toml', original)
    h.put('.claude/settings.json', JSON.stringify({
      env: { OTHER: secret() }, theme: 'dark', nested: { password: secret() }, command: `curl --token ${secret()}`,
    }))
    h.put('.codex/hooks.json', JSON.stringify({ hooks: { PreToolUse: [
      { command: `export API_TOKEN=${secret()}` }, { command: `curl -H 'Authorization: Bearer ${secret()}'` },
      { command: `run --token ${secret()}` }, { command: 'echo ok' },
      { command: `db_pass=${secret()} run --pass ${secret()} --db_pass='${secret()}'` },
    ] } }))
    const source = `https://user:${secret()}@example.org/repo?token=${secret()}&v=1#eyJ${secret()}.${secret()}.${secret()}`
    h.put('.agents/.skill-lock.json', JSON.stringify({ skills: { demo: { source } } }))
    fs.symlinkSync(source, h.at('.agents/skills/remote'))
    h.put('.codex/auth.json', JSON.stringify({ value: secret() }))

    assert.match(run(), /EXPORTED/)
    const root = h.at('.mamemop-backups', fs.readdirSync(h.at('.mamemop-backups')).find(id => id.endsWith('-export')))
    for (const rel of fs.readdirSync(root, { recursive: true })) {
      const file = path.join(root, rel)
      if (fs.statSync(file).isFile()) assertClean(fs.readFileSync(file, 'utf8'), rel)
    }
    const read = name => fs.readFileSync(path.join(root, 'files', name), 'utf8')
    for (const [, name] of instructions) assert.match(read(name), /keep this/)
    assert.ok(read('codex-config.toml').includes(`args = ["--verbose", "--token", "${REDACTED}", "client.js"]`))
    assert.equal(JSON.parse(read('claude-settings.json')).theme, 'dark')
    assert.equal(JSON.parse(read('codex-hooks.json')).hooks.PreToolUse[3].command, 'echo ok')
    assert.match(JSON.parse(read('skill-lock.json')).skills.demo.source, /example\.org\/repo/)
    assert.ok(JSON.parse(read('skill-inventory.json')).dirs)
    assert.equal(h.read('.codex/config.toml'), original)
    const rollback = applyIn(h, h.clean('dead-project'))
    assert.notEqual(h.read('.codex/config.toml'), original)
    run('--restore', idOf(rollback))
    assert.equal(h.read('.codex/config.toml'), original)
  } finally { h.end() }
})

test('every change can be undone exactly, and leaves no copy behind', () => {
  const h = changeHome('undo')
  try {
    const list = () => fs.readdirSync(h.homeDir, { recursive: true }).sort().map(rel => { const p = h.at(rel), st = fs.lstatSync(p); return [rel, st.mode, st.isSymbolicLink() ? fs.readlinkSync(p) : st.isFile() ? fs.readFileSync(p, 'utf8') : ''] })
    const before = list()
    for (const rows of [h.clean('dead-project'), h.clean('broken-symlink'), h.clean('orphan-hook'), h.clean('disabled-plugin'), h.fix('missing-link')]) {
      assert.ok(rows.length, 'has something to do')
      const run = applyIn(h, rows)
      assert.ok(run.results.every(r => r.status === 'applied'))
      assert.notDeepEqual(list().filter(([rel]) => !rel.startsWith('.mamemop-backups')), before)
      assert.equal(modeOf(h.at('.mamemop-backups')), 0o700)
      assert.equal(modeOf(run.backupDir), 0o700)
      for (const e of fs.readdirSync(run.backupDir, { recursive: true, withFileTypes: true })) assert.equal(modeOf(path.join(e.parentPath ?? e.path, e.name)), e.isDirectory() ? 0o700 : 0o600, e.name)
      assert.ok(!fs.readFileSync(path.join(run.backupDir, 'manifest.json'), 'utf8').includes(h.token), 'the manifest holds no values')
      const back = M.restoreBackup({ id: idOf(run), homeDir: h.homeDir, apply: true })
      assert.equal(back.discarded, true)
      assert.deepEqual(list(), before, rows[0].kind)
    }
  } finally { h.end() }
})

test('a restored backup is gone, so that the same change is never undone twice', () => {
  const h = changeHome('twice')
  try {
    const run = applyIn(h, h.clean('dead-project')), undo = () => M.restoreBackup({ id: idOf(run), homeDir: h.homeDir, apply: true })
    assert.equal(undo().discarded, true)
    assert.deepEqual(M.listBackups({ homeDir: h.homeDir }), [])
    assert.throws(undo, { code: 'BACKUP_UNUSABLE' })
  } finally { h.end() }
})

test('planImpact names files with private values, never the values, and changes nothing', () => {
  const h = changeHome('impact')
  try {
    const config = M.planImpact(h.clean('dead-project'), { homeDir: h.homeDir })
    assert.deepEqual(config, { paths: ['~/.codex/config.toml'], privateFiles: ['~/.codex/config.toml'], folders: [] })
    assert.deepEqual(M.planImpact(h.clean('disabled-plugin'), { homeDir: h.homeDir }).privateFiles, ['~/.claude/settings.json'])
    assert.deepEqual(M.planImpact(h.clean('orphan-hook'), { homeDir: h.homeDir }).privateFiles, [], 'a script without private values')
    assert.deepEqual(M.planImpact(h.fix('missing-link'), { homeDir: h.homeDir }), { paths: ['~/.claude/skills/demo'], privateFiles: [], folders: [] })
    h.put('.codex/old.sh', 'x'.repeat(300 * 1024))
    assert.deepEqual(M.planImpact(h.clean('orphan-hook'), { homeDir: h.homeDir }).privateFiles, ['~/.codex/old.sh'], 'too big to check counts as private')
    assert.ok(!fs.existsSync(h.at('.mamemop-backups')))
  } finally { h.end() }
})

test('a settings file that is a link into a Git folder: the link survives, and the folder is reported', async () => {
  const h = changeHome('dotfiles')
  try {
    const git = (...a) => execFileSync('git', ['-C', h.at('dotfiles'), '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { stdio: 'pipe' })
    fs.mkdirSync(h.at('dotfiles'))
    fs.renameSync(h.at('.codex/config.toml'), h.at('dotfiles/config.toml'))
    fs.symlinkSync('../dotfiles/config.toml', h.at('.codex/config.toml'))
    git('init', '-q'); git('add', '.'); git('commit', '-qm', 'x')
    fs.writeFileSync(h.at('dotfiles/new.txt'), 'x')
    const original = h.read('.codex/config.toml'), rows = h.clean('dead-project')
    assert.deepEqual(M.planImpact(rows, { homeDir: h.homeDir }).folders, [{ path: '~/dotfiles', hasRemote: false, changed: 1, commits: 1 }])
    const run = applyIn(h, rows)
    assert.equal(fs.readlinkSync(h.at('.codex/config.toml')), '../dotfiles/config.toml')
    assert.ok(!h.read('dotfiles/config.toml').includes('/no/such'))
    M.restoreBackup({ id: idOf(run), homeDir: h.homeDir, apply: true })
    assert.equal(h.read('dotfiles/config.toml'), original)
    assert.equal(fs.readlinkSync(h.at('.codex/config.toml')), '../dotfiles/config.toml')
    fs.writeFileSync(h.at('dotfiles/.git/index'), 'broken')
    assert.equal(M.planImpact(rows, { homeDir: h.homeDir }).folders[0].changed, null, 'what Git cannot answer is unknown, not zero')
  } finally { h.end() }
})

test('a change that could not be made says why and leaves no backup', () => {
  const h = changeHome('denied')
  try {
    fs.chmodSync(h.at('.claude/skills'), 0o555)
    const run = applyIn(h, h.clean('broken-symlink'))
    assert.deepEqual([run.results[0].status, run.backupDir], ['failed', null])
    assert.match(run.results[0].error, /skills cannot be opened or changed with your permissions$/)
    assert.equal(fs.readlinkSync(h.at('.claude/skills/ghost')), '/no/such/skill')
    assert.ok(!fs.existsSync(h.at('.mamemop-backups')))
  } finally { fs.chmodSync(h.at('.claude/skills'), 0o755); h.end() }
})

test('an edit made after the change stays, and one in the same place is never overwritten', () => {
  const h = changeHome('drift')
  try {
    const original = h.read('.codex/config.toml'), run = applyIn(h, h.clean('dead-project')), restore = apply => M.restoreBackup({ id: idOf(run), homeDir: h.homeDir, apply }), states = () => restore(false).rows.map(r => [r.state, r.changed])
    assert.deepEqual(states(), [['exact', false]])
    fs.appendFileSync(h.at('.codex/config.toml'), '[projects."/no/such/two"]\ntrust_level = "untrusted"\n')
    assert.deepEqual(states(), [['blocked', true]])
    const mine = h.read('.codex/config.toml'), refused = restore(true)
    assert.deepEqual([refused.applied, h.read('.codex/config.toml')], [false, mine])
    assert.match(refused.why, /edited after this change, in the same place/)
    assert.ok(fs.existsSync(run.backupDir))
    h.put('.codex/config.toml', mine.replace(/\[projects[^]*$/, '# mine\n'), 0o640)
    assert.deepEqual(states(), [['spot', true]])
    assert.equal(restore(true).applied, true)
    assert.deepEqual(h.read('.codex/config.toml').split('\n').sort(), (original + '# mine\n').split('\n').sort())
  } finally { h.end() }
})

test('an incomplete backup is refused before anything is removed, and an action that cannot be backed up fails alone', () => {
  const h = changeHome('broken')
  try {
    const run = applyIn(h, h.clean('dead-project')), now = h.read('.codex/config.toml')
    fs.rmSync(path.join(run.backupDir, 'data'), { recursive: true })
    assert.throws(() => M.restoreBackup({ id: idOf(run), homeDir: h.homeDir, apply: true }), /incomplete/)
    assert.equal(h.read('.codex/config.toml'), now)
    assert.ok(fs.existsSync(run.backupDir))
    fs.rmSync(run.backupDir, { recursive: true })
    const rows = [...h.clean('disabled-plugin'), ...h.clean('orphan-hook')]
    fs.chmodSync(h.at('.codex/old.sh'), 0)
    const { results } = applyIn(h, rows)
    assert.deepEqual(results.map(r => r.status), ['applied', 'failed'])
    assert.ok(fs.existsSync(h.at('.codex/old.sh')))
  } finally { h.end() }
})

test('undo stops when a path changed after it was looked at, whatever the change', () => {
  const h = changeHome('race')
  try {
    const link = h.at('.claude/skills/demo'), at = { homeDir: h.homeDir }
    const linkRun = applyIn(h, h.fix('missing-link')), linkSeen = M.restoreBackup({ id: idOf(linkRun), ...at })
    fs.unlinkSync(link); h.put('.claude/skills/demo/SKILL.md', 'mine\n')
    const stopped = M.restoreBackup({ id: idOf(linkRun), ...at, apply: true, expect: linkSeen.seen })
    assert.deepEqual([stopped.applied, stopped.moved, stopped.rows[0].changed], [false, true, true])
    assert.equal(h.read('.claude/skills/demo/SKILL.md'), 'mine\n')
    h.put('.claude/skills/demo/more.md', 'more\n') // an edit deeper inside counts too
    assert.equal(M.restoreBackup({ id: idOf(linkRun), ...at, apply: true, expect: stopped.seen }).moved, true)
    assert.ok(fs.existsSync(linkRun.backupDir))

    const run = applyIn(h, h.clean('dead-project')), dry = () => M.restoreBackup({ id: idOf(run), ...at }), first = dry()
    fs.appendFileSync(h.at('.codex/config.toml'), '# new work\n')
    assert.equal(M.restoreBackup({ id: idOf(run), ...at, apply: true, expect: first.seen }).moved, true)
    assert.ok(h.read('.codex/config.toml').includes('# new work'))
    assert.equal(M.restoreBackup({ id: idOf(run), ...at, apply: true, expect: dry().seen }).discarded, true)
  } finally { h.end() }
})

test('a change of permissions alone counts as a later edit, and stays', () => {
  const h = changeHome('mode')
  try {
    const original = h.read('.codex/config.toml'), run = applyIn(h, h.clean('dead-project')), dry = () => M.restoreBackup({ id: idOf(run), homeDir: h.homeDir }), before = dry()
    assert.equal(before.rows[0].changed, false)
    fs.chmodSync(h.at('.codex/config.toml'), 0o600)
    assert.deepEqual([dry().rows[0].state, dry().rows[0].changed], ['spot', true])
    assert.equal(M.restoreBackup({ id: idOf(run), homeDir: h.homeDir, apply: true, expect: before.seen }).moved, true)
    assert.equal(M.restoreBackup({ id: idOf(run), homeDir: h.homeDir, apply: true }).applied, true)
    assert.deepEqual([h.read('.codex/config.toml'), modeOf(h.at('.codex/config.toml'))], [original, 0o600])
  } finally { h.end() }
})

test('a path that cannot be changed or looked at is never taken for undone: nothing is written, the backup is kept, and trying again works', () => {
  const h = changeHome('locked')
  try {
    // [folder to lock, the change, what is there once it is undone]
    const link = h.at('.claude/skills/demo'), config = h.read('.codex/config.toml'), script = h.read('.codex/old.sh')
    for (const mode of [0, 0o555]) for (const [folder, rows, undone] of [
      ['.claude/skills', h.fix('missing-link'), () => !fs.lstatSync(link, { throwIfNoEntry: false })],
      ['.claude/skills', h.clean('broken-symlink'), () => fs.lstatSync(h.at('.claude/skills/ghost'), { throwIfNoEntry: false })?.isSymbolicLink()],
      ['.codex', h.clean('dead-project'), () => h.read('.codex/config.toml') === config && modeOf(h.at('.codex/config.toml')) === 0o640],
      ['.codex', h.clean('orphan-hook'), () => fs.existsSync(h.at('.codex/old.sh')) && h.read('.codex/old.sh') === script && modeOf(h.at('.codex/old.sh')) === 0o755],
    ]) {
      const kind = `${rows[0].kind} ${mode}`, run = applyIn(h, rows), at = { id: idOf(run), homeDir: h.homeDir }, { seen } = M.restoreBackup(at)
      fs.chmodSync(h.at(folder), mode)
      try {
        assert.deepEqual(M.restoreBackup(at).rows.map(r => r.state), ['blocked'], kind)
        const refused = M.restoreBackup({ ...at, apply: true })
        assert.equal(refused.applied, false, kind)
        assert.match(refused.why, /cannot be opened or changed with your permissions/, kind)
      } finally { fs.chmodSync(h.at(folder), 0o755) }
      assert.ok(fs.existsSync(run.backupDir) && !undone(), `${kind}: nothing undone, copy kept`)
      assert.deepEqual(M.restoreBackup(at).seen, seen, `${kind}: nothing was touched`)
      assert.equal(M.restoreBackup({ ...at, apply: true, expect: seen }).discarded, true)
      assert.ok(undone() && !fs.existsSync(run.backupDir), `${kind}: undone on the second try`)
    }
  } finally { h.end() }
})

test('a backup that cannot be opened is not called damaged', () => {
  const h = changeHome('locked-copy')
  try {
    const run = applyIn(h, h.clean('dead-project')), now = h.read('.codex/config.toml')
    for (const [rel, mode] of [['..', 0o700], ['.', 0o700], ['manifest.json', 0o600], ['data', 0o700], ['data/file-0', 0o600]]) {
      const p = path.join(run.backupDir, rel)
      let answer
      fs.chmodSync(p, 0)
      try { answer = M.restoreBackup({ id: idOf(run), homeDir: h.homeDir, apply: true }) } catch (err) { answer = { applied: false, code: err.code } } finally { fs.chmodSync(p, mode) }
      assert.ok(!answer.applied && answer.code !== 'BACKUP_UNUSABLE', rel)
      assert.equal(h.read('.codex/config.toml'), now)
    }
    assert.equal(M.restoreBackup({ id: idOf(run), homeDir: h.homeDir, apply: true }).discarded, true)
  } finally { h.end() }
})

test('no change is made to a path that cannot be looked at', () => {
  const h = changeHome('locked-before')
  try {
    const rows = h.fix('missing-link')
    fs.chmodSync(h.at('.claude/skills'), 0)
    try { assert.equal(applyIn(h, rows).results[0].status, 'failed') } finally { fs.chmodSync(h.at('.claude/skills'), 0o755) }
    assert.ok(!fs.existsSync(h.at('.mamemop-backups')))
    assert.deepEqual(fs.readdirSync(h.at('.claude/skills')), ['ghost'])
  } finally { h.end() }
})

test('a missing or damaged backup is told apart from a path that cannot be written', () => {
  const h = changeHome('damaged')
  try {
    const run = applyIn(h, h.clean('dead-project')), now = h.read('.codex/config.toml'), data = path.join(run.backupDir, 'data/file-0')
    for (const harm of [() => fs.appendFileSync(data, 'x'), () => fs.rmSync(data), () => fs.rmSync(path.join(run.backupDir, 'manifest.json'))]) {
      harm()
      for (const apply of [false, true]) assert.throws(() => M.restoreBackup({ id: idOf(run), homeDir: h.homeDir, apply }), { code: 'BACKUP_UNUSABLE' })
      assert.equal(h.read('.codex/config.toml'), now)
      assert.ok(fs.existsSync(run.backupDir))
    }
  } finally { h.end() }
})

test('planImpact sees a private value as soon as it is written', () => {
  const h = changeHome('late-secret')
  try {
    h.put('.codex/config.toml', '[projects."/no/such/one"]\ntrust_level = "trusted"\n')
    const files = () => M.planImpact(h.clean('dead-project'), { homeDir: h.homeDir }).privateFiles
    assert.deepEqual(files(), [])
    fs.appendFileSync(h.at('.codex/config.toml'), `[mcp_servers.demo.env]\nDEMO_API_KEY = "${secret()}"\n`)
    assert.deepEqual(files(), ['~/.codex/config.toml'])
  } finally { h.end() }
})

for (const variant of ['script', 'extra file', 'empty directory', 'link target', 'entry kind', 'cyclic link', 'FIFO', 'executable bits', 'broken SKILL.md']) {
  test(`duplicate-skill blocks unsafe bundles with ${variant} in preview and apply`, () => {
    const h = changeHome('bundle')
    try {
      const roots = ['.agents/skills/demo', '.codex/skills/demo']
      for (const [i, root] of roots.entries()) {
        h.put(`${root}/SKILL.md`, 'Body.\n')
        h.put(`${root}/scripts/check.sh`, i && variant === 'script' ? 'echo B' : 'echo A')
        if (i && variant === 'executable bits') fs.chmodSync(h.at(root, 'scripts/check.sh'), 0o755)
        if (variant === 'broken SKILL.md') {
          fs.unlinkSync(h.at(root, 'SKILL.md'))
          fs.symlinkSync('missing', h.at(root, 'SKILL.md'))
        }
        if (i && variant === 'extra file') h.put(`${root}/.extra`, 'extra')
        if (!i && variant === 'empty directory') fs.mkdirSync(h.at(root, 'empty'))
        if (variant === 'FIFO') assert.equal(spawnSync('mkfifo', [h.at(root, 'pipe')]).status, 0)
        if (variant === 'cyclic link') fs.symlinkSync('loop', h.at(root, 'loop'))
        if (variant === 'broken SKILL.md') continue
        if (i && variant === 'entry kind') h.put(`${root}/ref`, 'SKILL.md')
        else fs.symlinkSync(i && variant === 'link target' ? './SKILL.md' : 'SKILL.md', h.at(root, 'ref'))
      }
      const snapshot = () => roots.map(root => {
        assert.ok(fs.lstatSync(h.at(root)).isDirectory())
        return fs.readdirSync(h.at(root), { recursive: true }).sort().map(rel => {
          const p = h.at(root, rel), st = fs.lstatSync(p)
          return [rel, st.ino, st.mode, st.isSymbolicLink() ? fs.readlinkSync(p) : st.isFile() ? fs.readFileSync(p) : null]
        })
      })
      const before = snapshot()
      for (const apply of [false, true]) {
        const run = M.executePlan(h.fix('duplicate-skill'), { homeDir: h.homeDir, apply })
        assert.equal(run.results[0].status, apply ? 'skipped-blocked' : 'blocked')
        assert.match(run.results[0].blocked, /manual/i)
        assert.equal(run.backupDir, null)
        assert.deepEqual(snapshot(), before)
      }
    } finally { h.end() }
  })
}

for (const entry of ['SKILL.md', 'ref']) {
  test(`duplicate-skill blocks identical relative ${entry} links resolving outside each copy`, () => {
    const h = changeHome('outside')
    try {
      const roots = ['.agents/skills/demo', '.pi/agent/skills/demo']
      for (const [i, root] of roots.entries()) {
        h.put(`${root}/SKILL.md`, 'Body.\n')
        h.put(`${root}/../../other`, i ? 'B' : 'A')
        if (entry === 'SKILL.md') fs.unlinkSync(h.at(root, entry))
        fs.symlinkSync('../../other', h.at(root, entry))
      }
      for (const apply of [false, true]) {
        const run = M.executePlan(h.fix('duplicate-skill'), { homeDir: h.homeDir, apply })
        assert.equal(run.results[0].status, apply ? 'skipped-blocked' : 'blocked')
        assert.equal(run.backupDir, null)
        for (const [i, root] of roots.entries()) {
          assert.ok(fs.lstatSync(h.at(root)).isDirectory())
          assert.equal(fs.readlinkSync(h.at(root, entry)), '../../other')
          assert.equal(h.read(`${root}/${entry}`), i ? 'B' : 'A')
        }
      }
    } finally { h.end() }
  })
}

test('duplicate-skill rechecks bundled files after planning', () => {
  const h = changeHome('stale')
  try {
    for (const root of ['.agents', '.codex']) {
      h.put(`${root}/skills/demo/SKILL.md`, 'Body.\n')
      h.put(`${root}/skills/demo/scripts/check.sh`, 'original')
    }
    const rows = h.fix('duplicate-skill')
    assert.equal(rows[0].blocked, null)
    h.put('.codex/skills/demo/scripts/check.sh', 'changed')
    const run = applyIn(h, rows)
    assert.equal(run.results[0].status, 'skipped-blocked')
    assert.match(run.results[0].blocked, /manual/i)
    assert.equal(run.backupDir, null)
    assert.equal(h.read('.codex/skills/demo/scripts/check.sh'), 'changed')
    assert.equal(h.read('.agents/skills/demo/scripts/check.sh'), 'original')
  } finally { h.end() }
})

test('duplicate-skill restores an identical bundle with read-only parts', () => {
  const h = changeHome('tree')
  try {
    for (const root of ['.agents', '.codex']) {
      h.put(`${root}/skills/twin/SKILL.md`, 'same\n')
      h.put(`${root}/skills/twin/ref/a.md`, 'a\n', 0o440)
      h.put(`${root}/skills/twin/scripts/check.sh`, 'echo check', 0o755)
      fs.mkdirSync(h.at(root, 'skills/twin/ref/nested'))
      fs.symlinkSync('../SKILL.md', h.at(root, 'skills/twin/ref/link'))
      fs.symlinkSync('./a.md', h.at(root, 'skills/twin/ref/local'))
    }
    fs.chmodSync(h.at('.codex/skills/twin/ref'), 0o555)
    const [row] = h.fix('duplicate-skill').filter(r => r.target.includes('.codex'))
    fs.chmodSync(h.at('.codex/skills/twin/ref'), 0o755)
    const run = applyIn(h, [row])
    assert.ok(fs.lstatSync(h.at('.codex/skills/twin')).isSymbolicLink())
    const manifest = path.join(run.backupDir, 'manifest.json'), doc = JSON.parse(fs.readFileSync(manifest, 'utf8'))
    doc.changes[0].before.entries.find(e => e.rel === 'ref').mode = 0o555
    fs.writeFileSync(manifest, JSON.stringify(doc))
    assert.equal(M.restoreBackup({ id: idOf(run), homeDir: h.homeDir, apply: true }).discarded, true)
    assert.ok(fs.lstatSync(h.at('.codex/skills/twin')).isDirectory())
    assert.ok(fs.statSync(h.at('.codex/skills/twin/ref/nested')).isDirectory())
    assert.equal(h.read('.codex/skills/twin/scripts/check.sh'), 'echo check')
    assert.equal(fs.readlinkSync(h.at('.codex/skills/twin/ref/link')), '../SKILL.md')
    assert.equal(fs.readlinkSync(h.at('.codex/skills/twin/ref/local')), './a.md')
    assert.deepEqual([modeOf(h.at('.codex/skills/twin/ref')), modeOf(h.at('.codex/skills/twin/ref/a.md')), h.read('.codex/skills/twin/ref/a.md')], [0o555, 0o440, 'a\n'])
    fs.chmodSync(h.at('.codex/skills/twin/ref'), 0o755)
  } finally { h.end() }
})

test('CLI help matches options, table mode and summaries with CLI behavior', () => {
  const h = changeHome('help-match')
  try {
    for (const name of ['alpha', 'beta']) h.put(`.agents/skills/${name}/SKILL.md`, 'Body.\n')
    const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
    const env = { HOME: h.homeDir, TMPDIR: h.homeDir, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
    const run = (...args) => {
      const r = spawnSync(process.execPath, [cli, ...args], { cwd: h.homeDir, env, encoding: 'utf8' })
      return { code: r.status, out: r.stdout, err: r.stderr }
    }
    const top = run('--help')
    assert.equal(top.code, 0, top.err)

    // 1. tui --help does not offer --json, and tui --json still fails with its own message.
    const tui = run('tui', '--help')
    assert.equal(tui.code, 0, tui.err)
    assert.doesNotMatch(tui.out, /--json/)
    assert.match(tui.out, /--no-color/)
    assert.match(tui.out, /--help/)
    assert.match(tui.out, /at least 110 x 24/)
    assert.match(run('status', '--help').out, /--json/)
    assert.equal(run('tui', '--json').code, 1)
    assert.match(run('tui', '--json').err, /tui has no JSON output/)

    // --theme belongs to the TUI alone, takes 2 names, the 2 they are saved under and the 13 older ones, and is checked before anything else happens.
    assert.match(tui.out, /--theme <stone\|matcha>/)
    const names = ['stone', 'matcha', 'gray', 'green'], old = ['bean', 'berry', 'citrus', 'peach', 'matcha', 'playdate', 'honey', 'strawberry', 'arcade', 'sand', 'retro', 'pastel', 'toy']
    assert.ok(tui.out.includes('Themes: stone, matcha.'), tui.out)
    assert.match(tui.out, /--theme, then MAMEMOP_THEME, then the saved one, then stone/)
    for (const name of ['nope', '', 'toString', 'constructor', 'valueOf', '__proto__']) assert.deepEqual(run('tui', `--theme=${name}`), { code: 1, out: '', err: `mamemop: unknown theme "${name}" (use stone or matcha)\n` })
    for (const name of [...names, ...old]) assert.match(run('tui', '--theme', name).err, /needs an interactive terminal/)
    assert.match(run('tui', '--theme').err, /--theme needs a value/)
    for (const name of ['status', 'here', 'skills', 'hooks', 'mcp', 'clean', 'fix', 'backup', 'json']) assert.deepEqual(run(name, '--theme', 'bean'), { code: 1, out: '', err: `mamemop: unknown option --theme for "${name}" (see mamemop ${name} --help)\n` })
    assert.equal(run('--theme', 'bean').code, 1) // without a terminal this is status

    // --icons follows the same rules, with 2 values.
    assert.match(tui.out, /--icons <nerd\|plain>/)
    assert.match(tui.out, /--icons, then MAMEMOP_ICONS/)
    for (const name of ['nope', '', 'ascii', 'toString']) assert.deepEqual(run('tui', `--icons=${name}`), { code: 1, out: '', err: `mamemop: unknown icons "${name}" (use nerd or plain)\n` })
    for (const name of ['nerd', 'plain']) assert.match(run('tui', '--icons', name).err, /needs an interactive terminal/)
    assert.match(run('tui', '--icons').err, /--icons needs a value/)
    for (const name of ['status', 'skills', 'json']) assert.deepEqual(run(name, '--icons', 'nerd'), { code: 1, out: '', err: `mamemop: unknown option --icons for "${name}" (see mamemop ${name} --help)\n` })

    // --background too, with 3 values.
    assert.match(top.out, /--theme, --icons and --background/)
    assert.match(tui.out, /--background <auto\|dark\|light>/)
    assert.match(tui.out, /--background, then MAMEMOP_BACKGROUND/)

    // Both say what the screen needs, and tui --help what to do when the terminal is not recognized.
    for (const text of [top.out, tui.out]) assert.match(text, /24-bit color/)
    assert.match(tui.out, /COLORTERM=truecolor mamemop/)
    for (const name of ['nope', '', 'Dark', 'toString']) assert.deepEqual(run('tui', `--background=${name}`), { code: 1, out: '', err: `mamemop: unknown background "${name}" (use auto, dark, light)\n` })
    for (const name of ['auto', 'dark', 'light']) assert.match(run('tui', '--background', name).err, /needs an interactive terminal/)
    assert.match(run('tui', '--background').err, /--background needs a value/)
    for (const name of ['status', 'skills', 'json']) assert.deepEqual(run(name, '--background', 'dark'), { code: 1, out: '', err: `mamemop: unknown option --background for "${name}" (see mamemop ${name} --help)\n` })
    assert.ok(!fs.existsSync(h.at('.config')))

    // 2. top-level options do not advertise --apply; it is scoped to clean, fix and backup.
    const options = top.out.split('\nOptions\n')[1].split('\n\n')[0]
    assert.doesNotMatch(options, /--apply/)
    assert.match(top.out, /--apply is not a global flag: it is accepted by clean, fix and backup only\./)
    assert.match(top.out, /Maintain[^\n]*--apply with clean, fix or backup/)
    assert.equal(run('--apply').code, 1)
    assert.match(run('--apply').err, /unknown option --apply/)
    for (const name of ['clean', 'fix', 'backup']) {
      const own = run(name, '--help')
      assert.equal(own.code, 0, own.err)
      assert.match(own.out, /--apply/)
    }

    // 3. the table-mode note mentions --reverse, and --reverse alone produces table output.
    const note = top.out.split('\n\n').find(block => block.includes('summary dashboard'))
    assert.match(note, /--reverse/)
    const reverse = run('skills', '--reverse'), table = run('skills', '--all'), dashboard = run('skills')
    assert.equal(reverse.code, 0, reverse.err)
    assert.equal(table.code, 0, table.err)
    assert.match(dashboard.out, /VISIBILITY/)
    assert.doesNotMatch(reverse.out, /VISIBILITY/)
    const tableLines = table.out.trimEnd().split('\n'), reverseLines = reverse.out.trimEnd().split('\n')
    assert.match(tableLines[0], /NAME\s+SOURCE/)
    assert.deepEqual(reverseLines[0], tableLines[0])
    assert.deepEqual(reverseLines.slice(1), tableLines.slice(1).reverse())

    // 4. unused and clean summaries name their secret and disabled-plugin targets.
    const unused = run('unused', '--help')
    assert.equal(unused.code, 0, unused.err)
    assert.match(unused.out, /plaintext secrets/)
    assert.match(unused.out, /--kind <skill\|app\|plugin\|project\|secret>/)
    const clean = run('clean', '--help')
    assert.equal(clean.code, 0, clean.err)
    assert.match(clean.out, /disabled plugins/)
    assert.match(clean.out, /--kind <dead-project\|broken-symlink\|orphan-hook\|disabled-plugin>/)
    assert.match(top.out, /unused\s+leftovers:[^\n]*plaintext secrets/)
    assert.match(top.out, /clean\s+remove leftovers:[^\n]*disabled plugins/)
    assert.equal(run('unused', '--kind', 'secret', '--all').code, 0)
    assert.equal(run('clean', '--kind', 'disabled-plugin', '--all').code, 0)
  } finally { h.end() }
})

test('CLI help scopes automatic rollback backups to clean/fix and says that restoring keeps later edits', () => {
  const h = changeHome('help-restore-backup')
  try {
    const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
    const env = { HOME: h.homeDir, TMPDIR: h.homeDir, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
    const run = (...args) => {
      const r = spawnSync(process.execPath, [cli, ...args], { cwd: h.homeDir, env, encoding: 'utf8' })
      assert.equal(r.status, 0, r.stderr)
      return r.stdout
    }
    const top = run('--help')
    const maintain = top.split('\n').find(line => /^Maintain\b/.test(line))
    assert.ok(maintain, 'top-level help has a Maintain group')
    assert.match(maintain, /clean and fix take an automatic rollback backup first/)
    assert.match(maintain, /backup --restore --apply undoes a change and keeps later edits/)
    assert.doesNotMatch(maintain, /backup executes,? after an automatic rollback backup/)
    assert.doesNotMatch(maintain, /backup --apply[^\n]*automatic rollback backup/)
    for (const name of ['clean', 'fix']) assert.match(run(name, '--help'), /automatic rollback backup first/)

    const backup = run('backup', '--help')
    assert.match(backup, /rollback backups: list, restore \(undo a change, keep later edits\), or write a redacted export/)
    assert.match(backup, /write a redacted export \(not a rollback backup\) or apply --restore/)
    assert.match(backup, /Only rollback backups \(written by clean --apply and fix --apply\) can be restored/)
    assert.match(backup, /--restore <id>[^\n]*with --apply, undo it/)
    assert.match(backup, /only the changed place goes back/)
    for (const text of [maintain, backup]) assert.doesNotMatch(text, /overwrites/)
    assert.doesNotMatch(backup, /backup --apply[^\n]*automatic rollback backup/)
  } finally { h.end() }
})

test('CLI help states the confirmed-change TUI behavior and fix/undo keys', () => {
  const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
  const env = { HOME: home, TMPDIR: home, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
  const run = (...args) => execFileSync(process.execPath, [cli, ...args], { cwd: home, env, encoding: 'utf8', stdio: 'pipe' })
  const tuiHelp = run('tui', '--help')
  assert.match(tuiHelp, /Read-only until you confirm a change\./)
  assert.match(tuiHelp, /\bf\b[^\n]*preview/i)
  assert.match(tuiHelp, /Enter or y[^\n]*appl/i)
  assert.match(tuiHelp, /\bu\b[^\n]*undo/i)
  const topHelp = run('--help')
  assert.match(topHelp, /Inspect\s+read-only except tui/)
  assert.doesNotMatch(topHelp, /Inspect\s+read-only\s*\n/)
  assert.match(topHelp, /in a terminal: [^\n]*same as mamemop tui/)
  assert.match(topHelp, /piped[^\n]*--json: [^\n]*same as mamemop status/)
})

test('skill lock URLs hide credentials in skill listings, details, unused skills and JSON', () => {
  const h = changeHome('skill-lock')
  try {
    const repo = 'github.com/u/r.git'
    const skills = {
      userinfo: { source: `https://${secret('ghp_')}@${repo}` },
      query: { source: `https://${repo}?access_token=${secret()}` },
      fragment: { source: `https://${repo}#eyJ${secret()}.${secret()}.${secret()}` },
      demo: { source: 'u/r' },
    }
    for (const name of Object.keys(skills)) h.put(`.agents/skills/${name}/SKILL.md`, 'Body.\n')
    h.put('.agents/.skill-lock.json', JSON.stringify({ skills }))
    h.put('.claude/projects/p/session.jsonl', '') // with a transcript, unused lists skills too
    const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
    const env = { HOME: h.homeDir, TMPDIR: h.homeDir, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
    const run = (...args) => {
      const { stdout, stderr, status } = spawnSync(process.execPath, [cli, ...args], { cwd: h.homeDir, env, encoding: 'utf8' })
      assertClean(stdout + stderr, args.join(' '))
      assert.equal(status, 0, stderr)
      return stdout
    }
    const rows = JSON.parse(run('skills', '--json'))
    assert.deepEqual(Object.fromEntries(rows.map(s => [s.name, s.source.ref])), {
      userinfo: `https://${REDACTED}@${repo}`,
      query: `https://${repo}?access_token=${REDACTED}`,
      fragment: `https://${repo}#${REDACTED}`,
      demo: 'u/r',
    })
    for (const args of [['skills'], ['skills', '--all'], ['unused'], ['json']]) assert.ok(run(...args).includes(REDACTED))
    for (const name of ['userinfo', 'query', 'fragment']) assert.ok(run('skill', name).includes(REDACTED))
  } finally { h.end() }
})

test('backtick-wrapped and quoted assignments keep their delimiters while redacting', () => {
  for (const [text, expected] of [
    ['Run: `API_KEY=CanaryAlpha999`', 'Run: `API_KEY=<REDACTED>`'],
    ['Run: `API_KEY=CanaryAlpha999` done', 'Run: `API_KEY=<REDACTED>` done'],
    ['Run: "API_KEY=CanaryAlpha999" done', 'Run: "API_KEY=<REDACTED>" done'],
    ['Use `API_KEY=CanaryAlpha999` and `OTHER_TOKEN=CanaryBeta999`', 'Use `API_KEY=<REDACTED>` and `OTHER_TOKEN=<REDACTED>`'],
    ['Run: `export API_KEY=CanaryTheta999` then publish', 'Run: `export API_KEY=<REDACTED>` then publish'],
  ]) assert.equal(redactInline(text), expected)
})

test('delimiter-separated assignments without spaces redact every secret value', () => {
  for (const [text, expected] of [
    ['Run: API_KEY=CanaryZeta999,--token=CanaryEta999', 'Run: API_KEY=<REDACTED>,--token=<REDACTED>'],
    ['API_KEY=<REDACTED>,PASSWORD=CanaryDelta999', 'API_KEY=<REDACTED>,PASSWORD=<REDACTED>'],
    ['API_KEY=Secret1;PASSWORD=Secret2', 'API_KEY=<REDACTED>;PASSWORD=<REDACTED>'],
    ['API_KEY=Secret1&PASSWORD=Secret2', 'API_KEY=<REDACTED>&PASSWORD=<REDACTED>'],
    ['API_KEY=Secret1|PASSWORD=Secret2', 'API_KEY=<REDACTED>|PASSWORD=<REDACTED>'],
    ['(API_KEY=Secret1,PASSWORD=Secret2)', '(API_KEY=<REDACTED>,PASSWORD=<REDACTED>)'],
    ['[API_KEY=Secret1;PASSWORD=Secret2]', '[API_KEY=<REDACTED>;PASSWORD=<REDACTED>]'],
    ['API_KEY=Secret1"PASSWORD=Secret2"', 'API_KEY=<REDACTED>"PASSWORD=<REDACTED>"'],
    ['API_KEY=Secret1`PASSWORD=Secret2`', 'API_KEY=<REDACTED>`PASSWORD=<REDACTED>`'],
    ['API_KEY=Secret1;--token=Secret2', 'API_KEY=<REDACTED>;--token=<REDACTED>'],
    ['--token=Secret1;PASSWORD=Secret2', '--token=<REDACTED>;PASSWORD=<REDACTED>'],
    ['API_KEY=<REDACTED>PASSWORD=CanaryDelta999', 'API_KEY=<REDACTED>'],
  ]) assert.equal(redactInline(text), expected)
})

test('skill descriptions hide secrets in text, skill JSON, skills JSON and everything JSON, and skills --grep cannot match them', t => {
  const h = changeHome('skill-description-secrets')
  t.after(h.end)
  const token = secret('ghp_'), bare = secret('sk-'), alpha = secret('CanaryAlpha'), beta = secret('CanaryBeta'), gamma = secret('ghp_'), zeta = secret('CanaryZeta'), eta = secret('CanaryEta'), delta = secret('CanaryDelta'), theta = secret('CanaryTheta')
  h.put('.agents/skills/quoted-secret/SKILL.md', `---\nname: quoted-secret\ndescription: "Run with API_KEY=${token} to publish"\n---\nBody.\n`)
  h.put('.agents/skills/block-secret/SKILL.md', `---\nname: block-secret\ndescription: >\n  Uses ${bare} for requests\n  and keeps going\n---\nBody.\n`)
  // Backtick-wrapped assignment, multiline Authorization/Bearer and a multiline phrase for --grep.
  h.put('.agents/skills/assign/SKILL.md', `---\nname: assign\ndescription: "Run: \`API_KEY=${alpha}\`"\n---\nBody.\n`)
  h.put('.agents/skills/auth/SKILL.md', `---\nname: auth\ndescription: |-\n  Authorization: Bearer\n  ${beta}\n---\nBody.\n`)
  h.put('.agents/skills/multi/SKILL.md', '---\nname: multi\ndescription: |+\n  First\n  Last\n---\nBody.\n')
  // A secret-shaped directory name must not be a grep oracle.
  h.put(`.agents/skills/${gamma}/SKILL.md`, '---\nname: demo\ndescription: Plain text\n---\nBody.\n')
  h.put('.agents/skills/delimited/SKILL.md', `---\nname: delimited\ndescription: "API_KEY=${zeta},--token=${eta};PASSWORD=${delta}"\n---\nBody.\n`)
  h.put('.agents/skills/exported/SKILL.md', `---\nname: exported\ndescription: "Run: \`export API_KEY=${theta}\` then publish"\n---\nBody.\n`)
  const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
  const env = { HOME: h.homeDir, TMPDIR: h.homeDir, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
  const run = (...args) => {
    const { stdout, stderr, status } = spawnSync(process.execPath, [cli, ...args], { cwd: h.homeDir, env, encoding: 'utf8' })
    assertClean(stdout + stderr, args.join(' '))
    assert.equal(status, 0, stderr)
    return stdout
  }
  const skillsJson = run('skills', '--json'), everythingJson = run('json')
  for (const [name, secretValue] of [['quoted-secret', token], ['block-secret', bare], ['assign', alpha], ['auth', beta], [gamma, gamma], ['delimited', zeta], ['delimited', eta], ['delimited', delta], ['exported', theta]]) {
    const outputs = { text: run('skill', name), json: run('skill', name, '--json'), skills: skillsJson, everything: everythingJson }
    for (const [surface, output] of Object.entries(outputs)) assert.ok(!output.includes(secretValue), `${name}: secret leaked in ${surface}`)
    const detail = JSON.parse(outputs.json)
    if (name !== gamma) assert.ok(detail.description.includes(REDACTED), detail.description)
    for (const query of [secretValue, secretValue.toLowerCase(), secretValue.slice(0, 12)]) {
      assert.deepEqual(JSON.parse(run('skills', '--grep', query, '--json')), [], `${name}: --grep ${query}`)
      if (name !== gamma) assert.doesNotMatch(run('skills', '--grep', query), new RegExp(name))
    }
  }
  assert.equal(JSON.parse(run('skill', 'assign', '--json')).description, 'Run: `API_KEY=<REDACTED>`')
  assert.equal(JSON.parse(run('skill', 'auth', '--json')).description, 'Authorization: <REDACTED>')
  assert.match(run('skill', 'auth'), /description\s+Authorization: <REDACTED>/)
  assert.equal(JSON.parse(run('skill', 'multi', '--json')).description, 'First Last')
  assert.equal(JSON.parse(run('skill', 'delimited', '--json')).description, 'API_KEY=<REDACTED>,--token=<REDACTED>;PASSWORD=<REDACTED>')
  assert.equal(JSON.parse(run('skill', 'exported', '--json')).description, 'Run: `export API_KEY=<REDACTED>` then publish')
  assert.match(run('skill', 'exported'), /then publish/)
  assert.deepEqual(JSON.parse(run('skills', '--grep', 'First Last', '--json')).map(r => r.name), ['multi'])
  assert.deepEqual(JSON.parse(run('skills', '--grep', 'first last', '--json')).map(r => r.name), ['multi'])
  assertClean(skillsJson + everythingJson, 'skills and everything JSON')
  assert.ok((skillsJson + everythingJson).includes(REDACTED))
  assert.ok(!(skillsJson + everythingJson).includes(gamma))
})

function runCliIn(h) {
  const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
  const env = { HOME: h.homeDir, TMPDIR: h.homeDir, PATH: '/usr/bin:/bin' }
  return (...args) => {
    const r = spawnSync(process.execPath, [cli, ...args], { cwd: h.homeDir, env, encoding: 'utf8' })
    return { code: r.status, out: r.stdout, err: r.stderr }
  }
}

test('CLI rejects Object.prototype names in commands, options and sort keys', t => {
  const h = changeHome('prototype')
  t.after(() => h.end())
  const run = runCliIn(h)
  const reject = (args, message) => assert.deepEqual(run(...args), { code: 1, out: '', err: `mamemop: ${message}\n` }, args.join(' '))
  for (const name of ['toString', 'constructor', 'hasOwnProperty', 'valueOf', '__proto__']) {
    const flag = `--${name}`
    for (const args of [[name], ['help', name]]) reject(args, `unknown command "${name}" (see mamemop --help)`)
    for (const args of [[flag], ['help', flag], [`${flag}=x`]]) reject(args, `unknown option ${flag} (see mamemop --help)`)
    reject(['skills', flag], `unknown option ${flag} for "skills" (see mamemop skills --help)`)
    reject(['skills', '--sort', name], `unknown sort key "${name}" (use name, uses, source, created, links)`)
  }
})

test('without a terminal, mamemop on its own prints status', () => {
  const h = changeHome('bare')
  try {
    const run = runCliIn(h)
    run('status') // the first run ever also says that it is counting transcripts
    for (const flags of [[], ['--json'], ['--no-color'], ['--all']]) {
      const bare = run(...flags)
      assert.equal(bare.code, 0, bare.err)
      assert.ok(bare.out.trim())
      assert.doesNotMatch(bare.out + bare.err, /\x1b/)
      assert.deepEqual(bare, run('status', ...flags))
    }
    JSON.parse(run('--json').out)
    assert.deepEqual(run('--nope'), { code: 1, out: '', err: 'mamemop: unknown option --nope (see mamemop --help)\n' })
    assert.deepEqual(run('tui'), { code: 1, out: '', err: 'mamemop: tui needs an interactive terminal (TTY)\n' })
  } finally { h.end() }
})

test('chat memory in the TUI has the sizes of collectBloat, starts no program and opens no credential file', async () => {
  const { execFileSync } = await import('node:child_process')
  const h = changeHome('memory')
  try {
    const skill = (name, more = '') => h.put(`.agents/skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: What ${name} does.\n${more}---\nBody.\n`)
    skill('auto'); skill('manual', 'disable-model-invocation: true\n'); skill('asked', 'disable-model-invocation: true\n')
    fs.mkdirSync(h.at('.agents/skills/linked'))
    h.put('.codex/auth.json', `{"OPENAI_API_KEY":"${secret()}"}`)
    fs.symlinkSync('../../../.codex/auth.json', h.at('.agents/skills/linked/SKILL.md'))
    h.put('.claude/CLAUDE.md', 'x'.repeat(5000)); h.put('.codex/AGENTS.md', '')
    h.put('app/AGENTS.md', 'y'.repeat(300)); h.put('app/.claude/skills/own/SKILL.md', '---\nname: own\ndescription: Own.\n---\n'); fs.mkdirSync(h.at('app/.git'))
    h.put('tmp/mamemop-cache/codex-native.json', '{"skills":["asked"]}')
    for (const cmd of ['git', 'codex', 'grep', 'which']) h.put(`bin/${cmd}`, `#!/bin/sh\necho ${cmd} >> "${h.at('ran')}"\n`, 0o755)
    const script = `const L = await import(${JSON.stringify(new URL('../src/tui-loader.mjs', import.meta.url).href)}); console.log(JSON.stringify(L.measureMemory(L.loadPhase1())))`
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: h.at('app'), env: { HOME: h.homeDir, TMPDIR: h.at('tmp'), PATH: h.at('bin') }, encoding: 'utf8' })
    assertClean(out, 'chat memory')
    const { global, repo } = JSON.parse(out), brief = list => list.map(m => [m.name, m.bytes, m.confirmed])
    assert.deepEqual(brief(global), [['~/.claude/CLAUDE.md', 5000, true], ['AGENTS.md', 300, true], ['asked', 'asked: What asked does.'.length, true], ['auto', 'auto: What auto does.'.length, false], ['own', 9, false], ['demo', 5, false]]) // demo comes with changeHome
    assert.deepEqual(brief(repo), [['AGENTS.md', 300, true], ['own', 9, false]])
    const tools = (list, name) => list.find(m => m.name === name).tools // which tools read it, and whether each one said so
    assert.deepEqual(tools(global, '~/.claude/CLAUDE.md'), { 'claude-code': true, opencode: true })
    assert.deepEqual(tools(global, 'AGENTS.md'), { codex: true, pi: true, opencode: true })
    assert.deepEqual(tools(global, 'asked'), { codex: true }) // manual-only: only the tool that named it counts
    assert.deepEqual(tools(global, 'auto'), { pi: false, opencode: false, antigravity: false }) // Codex was asked and did not name it
    assert.deepEqual(tools(repo, 'own'), { 'claude-code': false, opencode: false })
    assert.ok(!fs.existsSync(h.at('ran')))
  } finally { h.end() }
})

test('mcp, audit and status identify malformed MCP files without exposing their contents', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(home, 'mcp-')))
  const project = path.join(root, 'app')
  const subdir = path.join(project, 'src')
  const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
  const env = { HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
  const run = (cwd, command) => {
    const { stdout, stderr, status } = spawnSync(process.execPath, [cli, command], { cwd, env, encoding: 'utf8' })
    assertClean(stdout + stderr, command)
    assert.equal(status, 0)
    return stdout
  }
  for (const dir of [subdir, path.join(root, '.cursor'), path.join(root, '.config/opencode')]) fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(root, '.config/opencode/opencode.json'), '{ /* JSONC */ }')
  const files = ['.claude.json', '.cursor/mcp.json', 'app/.mcp.json']
  for (const file of files) fs.writeFileSync(path.join(root, file), `{"token":${secret()}}`)
  for (const cwd of [project, subdir]) {
    if (cwd === subdir) execFileSync('git', ['init', '-q', project], { env })
    for (const command of ['mcp', 'audit', 'status']) {
      const out = run(cwd, command)
      for (const file of files) assert.ok(out.includes(`malformed JSON in ~/${file}`), `${command}: ${file}`)
      assert.doesNotMatch(out, /opencode\.json|nothing to flag|all clear|all checks passed/)
    }
  }
  for (const [i, file] of files.entries()) {
    fs.writeFileSync(path.join(root, file), JSON.stringify({ mcpServers: { [`demo${i}`]: { command: 'npx' } } }))
  }
  const out = run(subdir, 'mcp')
  for (const name of ['demo0', 'demo1', 'demo2']) assert.ok(out.includes(name))
  assert.doesNotMatch(out, /malformed JSON/)
})

test('backup --apply and export plans exclude links to MCP and pi credential files', () => {
  const h = changeHome('private-stores')
  try {
    const links = ['.codex/hooks.json', '.agents/.skill-lock.json', '.codex/AGENTS.md', '.gemini/GEMINI.md']
    for (const [i, file] of privateStores.entries()) {
      h.put(file, JSON.stringify({ value: secret() }))
      fs.mkdirSync(path.dirname(h.at(links[i])), { recursive: true })
      fs.symlinkSync(h.at(file), h.at(links[i]))
    }
    const { rows } = M.createExportBackup({ homeDir: h.homeDir })
    for (const link of links) assert.ok(!rows.some(row => row.source === '~/' + link), link)

    const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
    const output = execFileSync(process.execPath, [cli, 'backup', '--apply'], {
      cwd: h.homeDir, env: { HOME: h.homeDir, TMPDIR: h.homeDir }, encoding: 'utf8',
    })
    assertClean(output, 'backup output')
    const root = h.at('.mamemop-backups', fs.readdirSync(h.at('.mamemop-backups')).find(id => id.endsWith('-export')))
    assert.deepEqual(fs.readdirSync(path.join(root, 'files')).sort(), ['claude-settings.json', 'codex-config.toml', 'skill-inventory.json'])
    for (const rel of fs.readdirSync(root, { recursive: true })) {
      const file = path.join(root, rel)
      if (fs.statSync(file).isFile()) assertClean(fs.readFileSync(file, 'utf8'), rel)
    }
  } finally { h.end() }
})

test('export skips credential links and refuses to write a partial preview', () => {
  const h = changeHome('export-limit')
  try {
    h.put('.codex/auth.json', JSON.stringify({ value: secret() }))
    fs.symlinkSync('auth.json', h.at('.codex/hooks.json'))
    const rows = M.createExportBackup({ homeDir: h.homeDir }).rows
    assert.ok(!rows.some(row => row.kind === 'hooks'))
    h.put('.codex/AGENTS.md', 'x'.repeat(300 * 1024) + '\n' + secret('sk-ant-'))
    assert.throws(() => M.createExportBackup({ homeDir: h.homeDir, apply: true }), /cannot safely export/)
    assert.ok(!fs.existsSync(h.at('.mamemop-backups')))
  } finally { h.end() }
})

test('CLI and JSON mask names before clipping and keep real paths for apply and restore', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(home, 'paths-')))
  const cwd = path.join(root, 'repo-' + secret('ghp_'))
  const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
  const env = { HOME: root, TMPDIR: root, PATH: '/usr/bin:/bin', NO_COLOR: '1' }
  const run = (...args) => {
    const out = execFileSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' })
    assertClean(out, args[0])
    assert.doesNotMatch(out, /\t|\nINJECT/)
    return out
  }
  const put = (file, text = '') => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  const skills = path.join(root, '.claude', 'skills')
  const project = path.join(cwd, '.claude')
  const controls = '\x1b[31m\x07\x9b\r\t\nINJECT'
  const name = 'demo-' + secret('ghp_') + controls
  const link = path.join(skills, 'broken-' + secret('ghp_') + controls)
  const target = path.join(root, 'missing-' + secret('ghp_'))
  put(path.join(project, 'file-' + secret('ghp_') + controls))
  put(path.join(project, 'skills', 'local-' + secret('ghp_') + controls, 'SKILL.md'))
  put(path.join(root, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { ['demo@market-' + secret('ghp_')]: true } }))
  put(path.join(root, '.codex', 'config.toml'), `[projects."${root}/dead-${secret('ghp_')}"]\n`)
  put(path.join(root, '.claude', 'projects', 'p', 'session.jsonl'))
  put(path.join(root, 'mamemop-cache', 'usage.json'), JSON.stringify({ [secret('ghp_')]: 1, [secret('ghp_')]: 2 }))
  execFileSync('git', ['init', '-q', '-b', 'topic/' + secret('ghp_')], { cwd, env })
  run('diff', '--save')
  put(path.join(skills, name, 'SKILL.md'), '---\nname: demo\n---\n')
  put(path.join(skills, 'ordinary skill', 'SKILL.md'))
  fs.symlinkSync(target, link)

  for (const command of ['skills', 'unused', 'here', 'audit', 'clean', 'plugins', 'worktrees', 'diff']) {
    assert.match(run(command, '--all'), /<REDACTED>/)
    assert.match(run(command, '--json'), /<REDACTED>/)
  }
  for (const command of ['status', 'clean', 'here']) assert.match(run(command), /<REDACTED>/)
  assert.doesNotMatch(run('skills', '--grep', 'ghp_'), /demo-/)
  assert.match(run('skills', '--grep', 'demo-<REDACTED>'), /demo-<REDACTED>/)
  assert.match(run('skill', name), /demo-<REDACTED>/)
  const data = JSON.parse(run('json'))
  assert.equal(data.usage[REDACTED], 3)
  assert.ok(data.skills.some(row => row.path === '~/' + path.join('.claude', 'skills', 'ordinary skill')))
  assert.ok(data.worktrees.rows.some(row => row.branch === 'topic/' + REDACTED))
  assert.ok(data.unused.rows.some(row => row.name === '~/dead-' + REDACTED))
  const result = JSON.parse(run('clean', '--kind', 'broken-symlink', '--apply', '--json'))
  assert.throws(() => fs.lstatSync(link), { code: 'ENOENT' })
  run('backup', '--restore', result.backupId, '--apply')
  assert.equal(fs.readlinkSync(link), target)
})

test('finding titles name the key or skill, and still pass through the gate', () => {
  const key = FINDINGS.secret.title, shortcut = FINDINGS.shortcut.title
  for (const name of ['EXAMPLE_API_KEY', 'OTHER_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_PERSONAL_ACCESS_TOKEN', 'DB_PASS_KEY']) {
    const title = key({ key: name, file: 'settings.local.json' })
    assert.equal(title, `${name} is plaintext in settings.local.json`)
    assert.equal(redactInline(title), title)
  }
  for (const name of ['old-lint', 'token-counter', 'api-key-rotation', '日本語']) {
    const title = shortcut({ name })
    assert.equal(title, `Broken skill shortcut: ${name}`)
    assert.equal(redactInline(title), title)
  }
  for (const missing of [undefined, null, '']) {
    assert.equal(key({ key: missing }), 'Plaintext API key in settings.json')
    assert.equal(shortcut({ name: missing }), 'Skill shortcut points to nothing')
  }
  for (const title of [name => key({ key: name }), name => shortcut({ name })]) {
    const shown = redactInline(title('\x1b[31m' + secret('ghp_') + '\x07\u202e'))
    assertClean(shown, 'finding title')
    assert.ok(shown.includes(REDACTED) && !shown.includes('\u202e'), shown)
  }
})

// ---- what each tool's own files say, as the TUI reads them ----
const stateOf = (h, cwd = h.homeDir) => {
  const script = `const L = await import(${JSON.stringify(new URL('../src/tui-loader.mjs', import.meta.url).href)}); const state = L.loadPhase1(); console.log(JSON.stringify({ ...state, memory: L.measureMemory(state) }))`
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd, env: { HOME: h.homeDir, TMPDIR: h.at('tmp'), PATH: h.at('bin') }, encoding: 'utf8' })
  assertClean(out, 'TUI state')
  return JSON.parse(out)
}
const homeWith = (t, name, files = {}) => {
  const h = changeHome(name)
  t.after(h.end)
  for (const [rel, text] of Object.entries(files)) h.put(rel, text)
  return h
}
const SKILL = name => `---\nname: ${name}\ndescription: What ${name} does.\n---\nBody.\n`

test('pi extensions and OpenCode plugins are plugins, not hooks, and still belong to the app that added them', t => {
  const h = homeWith(t, 'addons', {
    '.pi/agent/extensions/herdr-state.ts': `const token = "${secret()}"\n`, '.pi/agent/extensions/mine.ts': '', '.config/opencode/plugins/orca-status.js': '',
    '.codex/hooks.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'herdr notify' }] }] } }),
  })
  const { hooks, plugins, apps } = stateOf(h)
  assert.deepEqual(hooks.map(x => [x.agent, x.event]), [['codex', 'Stop'], ['codex', 'script']])
  assert.deepEqual(plugins.filter(p => p.agent !== 'claude-code').map(p => [p.agent, p.name, p.by]), [['pi', 'herdr-state.ts', 'herdr'], ['pi', 'mine.ts', null], ['opencode', 'orca-status.js', 'Orca']])
  const app = name => { const { hooks, plugins, wrote } = apps.find(a => a.app === name); return [hooks, plugins, wrote.map(w => w.file)] }
  assert.deepEqual(app('herdr'), [1, 1, ['~/.codex/hooks.json', '~/.pi/agent/extensions/herdr-state.ts']])
  assert.deepEqual(app('Orca'), [0, 1, ['~/.config/opencode/plugins/orca-status.js']])
  const ids = new Set(plugins.map(p => p.id))
  assert.ok(apps.flatMap(a => a.wrote).filter(w => w.plugin).every(w => ids.has(w.plugin.id)))
})

test('Antigravity reads the shared skills folder, at home and in a project', t => {
  const h = homeWith(t, 'antigravity', { 'app/.agents/skills/own/SKILL.md': SKILL('own'), 'app/.git/HEAD': '' })
  const { skills } = stateOf(h, h.at('app'))
  assert.equal(skills.find(s => s.name === 'demo').linked.antigravity, true)
  assert.equal(skills.find(s => s.name === 'own').inProject.linked.antigravity, true)
})

test('chat memory holds the instructions of pi and OpenCode, and says when OpenCode falls back to the file of Claude Code', t => {
  const h = homeWith(t, 'instructions', { '.pi/agent/AGENTS.md': 'pi\n', '.claude/CLAUDE.md': 'claude\n', 'app/AGENTS.md': 'app\n', 'app/.git/HEAD': '' })
  const read = () => {
    const { memory, configFiles } = stateOf(h, h.at('app')), notes = memory.global.filter(m => m.kind === 'instruction')
    return { configFiles, repo: memory.repo.filter(m => m.kind === 'instruction').map(m => m.name), of: tool => notes.filter(m => tool in m.tools).map(m => [m.name, m.tools[tool], !!m.shared?.includes(tool)]).sort() }
  }
  const before = read()
  assert.deepEqual(before.of('pi'), [['AGENTS.md', true, false], ['~/.pi/agent/AGENTS.md', true, false]])
  assert.deepEqual(before.of('opencode'), [['AGENTS.md', true, false], ['~/.claude/CLAUDE.md', true, true]])
  assert.deepEqual(before.of('claude-code'), [['~/.claude/CLAUDE.md', true, false]])
  assert.deepEqual(before.repo, ['AGENTS.md'])
  h.put('.config/opencode/AGENTS.md', '') // even an empty one is used instead of the other
  assert.deepEqual(read().of('opencode'), [['AGENTS.md', true, false]])
  h.put('.config/opencode/AGENTS.md', 'opencode\n')
  const after = read()
  assert.deepEqual(after.of('opencode'), [['AGENTS.md', true, false], ['~/.config/opencode/AGENTS.md', true, false]])
  assert.deepEqual(after.configFiles.filter(f => ['pi', 'opencode'].includes(f.agent)).map(f => f.path), ['~/.pi/agent/AGENTS.md', '~/.config/opencode/AGENTS.md'])
})

for (const [format, bom, eol] of [['CRLF', '', '\r\n'], ['BOM', '\uFEFF', '\n'], ['BOM+CRLF', '\uFEFF', '\r\n']]) {
  test(`SKILL.md with ${format} preserves user-only mode and catalog metadata`, t => {
    const h = codexProbeHome(t)
    h.put('.agents/skills/manual/SKILL.md', bom + [
      '---', 'name: declared', 'description: Run by hand.', 'disable-model-invocation: true', '---', 'Body.', '',
    ].join(eol))
    h.put(h.cache, JSON.stringify({ skills: ['manual'] }))
    const cli = (...args) => JSON.parse(h.run(...args, '--json'))
    const skill = cli('skills', '--all').find(s => s.name === 'manual')
    const local = cli('here').find(s => s.name === 'manual')
    const bloat = cli('bloat').find(s => s.name === 'manual')
    const leak = cli('audit').find(r => r.category === 'leak' && r.target === 'codex')
    const tui = stateOf(h).skills.find(s => s.name === 'manual')
    assert.deepEqual({ skills: skill.mode, here: local.detail.split(' | ')[1], bloat: bloat.status, audit: leak?.summary.includes('manual'), tui: tui.mode },
      { skills: 'user', here: 'user', bloat: 'leak', audit: true, tui: 'user' })
    assert.equal(bloat.bytes, Buffer.byteLength('declared: Run by hand.'))
    assert.equal(tui.description, 'Run by hand.')
  })
}

test('skills that [[skills.config]] turns off are off in Codex, by path or by name, and the last entry wins', t => {
  const names = ['by-file', 'by-tilde', 'by-folder', 'by-name', 'back-on', 'untouched', 'both', 'no-answer']
  const h = homeWith(t, 'skills-config', Object.fromEntries(names.map(n => [`.agents/skills/${n}/SKILL.md`, SKILL(n)])))
  h.put('.agents/skills/folder-name/SKILL.md', SKILL('real-name'))
  h.put('.claude/skills/claude-only/SKILL.md', SKILL('claude-only'))
  h.put('app/.agents/skills/own/SKILL.md', SKILL('own')); h.put('app/.git/HEAD', '')
  const entry = (key, value, enabled = false) => `[[skills.config]]\n${key} = ${JSON.stringify(value)}\n${enabled == null ? '' : `enabled = ${enabled}\n`}`
  h.put('.codex/config.toml', [entry('path', h.at('.agents/skills/by-file/SKILL.md')), entry('path', '~/.agents/skills/by-tilde/SKILL.md'), entry('path', h.at('.agents/skills/by-folder')), entry('name', 'by-name'), entry('name', 'back-on'), entry('path', h.at('.agents/skills/back-on/SKILL.md'), true),
    entry('name', 'real-name'), entry('name', 'claude-only'), entry('name', 'own'), entry('name', 'no-answer', null), '[[skills.config]] # both is not allowed\nname = "both"\npath = "/x"\nenabled = false\n'].join('\n'))
  h.put('tmp/mamemop-cache/codex-native.json', JSON.stringify({ skills: ['by-name', 'untouched'] })) // answered before by-name was turned off
  const { skills, agents, memory } = stateOf(h, h.at('app'))
  assert.deepEqual(skills.filter(s => s.disabledIn.codex).map(s => s.name).sort(), ['by-file', 'by-name', 'by-tilde', 'folder-name', 'own'])
  assert.equal(skills.find(s => s.name === 'own').inProject.disabledIn.codex, true)
  assert.deepEqual(skills.filter(s => s.loaded.codex).map(s => s.name), ['untouched'])
  assert.equal(agents.find(a => a.id === 'codex').total, 1)
  assert.ok(!memory.global.some(m => m.name === 'by-name' && 'codex' in m.tools))
})

test('a Codex plugin is off only when its settings say so, whatever section comes next', t => {
  const h = homeWith(t, 'codex-plugins', { '.codex/config.toml': '[plugins."unsaid@m"]\n\n[[skills.config]]\nname = "x"\nenabled = false\n[plugins."off@m"]\nenabled = false\n[plugins."on@m"]\nenabled = true\n[mcp_servers.s]\ncommand = "npx"\n[[skills.config]]\nname = "y"\nenabled = false\n' })
  const want = [['unsaid', null], ['off', false], ['on', true]], codex = rows => rows.filter(p => p.agent === 'codex').map(p => [p.name, p.enabled])
  const state = stateOf(h)
  assert.deepEqual(codex(state.plugins), want)
  assert.equal(state.mcp.find(m => m.name === 's').enabled, true)
  const cli = (...args) => execFileSync(process.execPath, [fileURLToPath(new URL('../mamemop.mjs', import.meta.url)), 'plugins', '--agent', 'cx', ...args], { cwd: h.homeDir, env: { HOME: h.homeDir, TMPDIR: h.at('tmp'), PATH: process.env.PATH }, encoding: 'utf8' })
  assert.deepEqual(codex(JSON.parse(cli('--json'))), want)
  assert.deepEqual(codex(JSON.parse(cli('--disabled', '--json'))), [['off', false]])
  assert.match(cli('--all'), /unsaid .*not stated/)
})

// ---- shipped plugin index: Node walk with find parity and symlink/error safety ----
const sha1Text = text => crypto.createHash('sha1').update(text).digest('hex')
function shippedHome(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `mamemop-shipped-${name}-`))
  const at = (...p) => path.join(root, ...p)
  const put = (rel, text) => { fs.mkdirSync(path.dirname(at(rel)), { recursive: true }); fs.writeFileSync(at(rel), text) }
  const marker = at('find-ran')
  fs.mkdirSync(at('bin'), { recursive: true })
  fs.writeFileSync(at('bin/find'), `#!/bin/sh\necho "$@" >> ${JSON.stringify(marker)}\necho /bogus/SKILL.md\n`)
  fs.chmodSync(at('bin/find'), 0o755)
  const index = () => {
    const tmp = fs.mkdtempSync(at('tmp-'))
    const script = `const C = await import(${JSON.stringify(new URL('../src/collect.mjs', import.meta.url).href)}); console.log(JSON.stringify(C.shippedIndex()))`
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root, env: { HOME: root, TMPDIR: tmp, PATH: at('bin') }, encoding: 'utf8', timeout: 15000,
    })
    assert.equal(r.error, undefined, String(r.error))
    assert.equal(r.status, 0, r.stderr)
    assert.equal(fs.existsSync(marker), false, 'shippedIndex must not spawn find')
    const all = JSON.parse(r.stdout)
    return Object.fromEntries(Object.entries(all).filter(([, v]) => v.path.startsWith(root + path.sep)))
  }
  return { root, at, put, index, end: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('shippedIndex finds the same SKILL.md files as find, without node_modules or followed symlinks', () => {
  const h = shippedHome('parity')
  try {
    const bodies = { alpha: 'alpha body\n', beta: 'beta body\n', gamma: 'gamma body\n', delta: 'delta body\n', upper: 'upper body\n', linked: 'linked body\n' }
    h.put('.claude/plugins/one/SKILL.md', bodies.alpha)
    h.put('.claude/plugins/nested/deep/SKILL.md', bodies.beta)
    h.put('.claude/plugins/nested/deeper/web/SKILL.md', bodies.gamma)
    h.put('.claude/plugins/upper/NODE_MODULES/SKILL.md', bodies.upper)
    h.put('.claude/plugins/node_modules/pkg/SKILL.md', 'ignored\n')
    h.put('.claude/plugins/nested/node_modules/x/SKILL.md', 'ignored\n')
    h.put('.claude/plugins/one/other.md', 'not a skill\n')
    h.put('.claude/plugins/dirnamed/SKILL.md/child.txt', 'directory named SKILL.md\n')
    h.put('.codex/plugins/two/SKILL.md', bodies.delta)
    h.put('.codex/plugins/copy/SKILL.md', bodies.alpha)
    h.put('external-target.md', bodies.linked)
    h.put('outside/SKILL.md', 'outside body\n')
    fs.mkdirSync(h.at('.claude/plugins/links'), { recursive: true })
    fs.symlinkSync(h.at('external-target.md'), h.at('.claude/plugins/links/SKILL.md'))
    fs.symlinkSync(h.at('external-target.md'), h.at('.claude/plugins/links/alias.md'))
    fs.symlinkSync(h.at('outside'), h.at('.claude/plugins/links/outside'))
    fs.symlinkSync('.', h.at('.claude/plugins/links/loop'))
    fs.mkdirSync(h.at('.claude/plugins/broken'), { recursive: true })
    fs.symlinkSync('/no/such/target/SKILL.md', h.at('.claude/plugins/broken/SKILL.md'))
    fs.mkdirSync(h.at('.claude/plugins/self'), { recursive: true })
    fs.symlinkSync('SKILL.md', h.at('.claude/plugins/self/SKILL.md'))
    assert.deepEqual(h.index(), {
      [sha1Text(bodies.alpha)]: { path: h.at('.claude/plugins/one/SKILL.md') },
      [sha1Text(bodies.beta)]: { path: h.at('.claude/plugins/nested/deep/SKILL.md') },
      [sha1Text(bodies.gamma)]: { path: h.at('.claude/plugins/nested/deeper/web/SKILL.md') },
      [sha1Text(bodies.upper)]: { path: h.at('.claude/plugins/upper/NODE_MODULES/SKILL.md') },
      [sha1Text(bodies.linked)]: { path: h.at('.claude/plugins/links/SKILL.md') },
      [sha1Text(bodies.delta)]: { path: h.at('.codex/plugins/two/SKILL.md') },
    })
  } finally { h.end() }
})

test('shippedIndex survives missing roots, unreadable folders, FIFOs and symlinked plugin roots', () => {
  const h = shippedHome('errors')
  const denied = h.at('.claude/plugins/denied')
  try {
    assert.deepEqual(h.index(), {}, 'missing plugin roots are ignored')
    h.put('.claude/plugins/ok/SKILL.md', 'ok body\n')
    h.put('.claude/plugins/denied/SKILL.md', 'denied body\n')
    fs.chmodSync(denied, 0o000)
    const fifo = h.at('.claude/plugins/fifo/SKILL.md')
    fs.mkdirSync(path.dirname(fifo), { recursive: true })
    const mkfifo = spawnSync('/usr/bin/mkfifo', [fifo], { encoding: 'utf8' })
    if (mkfifo.status === 0) {
      fs.mkdirSync(h.at('.claude/plugins/fifolink'), { recursive: true })
      fs.symlinkSync(fifo, h.at('.claude/plugins/fifolink/SKILL.md'))
    }
    const got = h.index()
    const expected = { [sha1Text('ok body\n')]: { path: h.at('.claude/plugins/ok/SKILL.md') } }
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      expected[sha1Text('denied body\n')] = { path: h.at('.claude/plugins/denied/SKILL.md') }
    }
    assert.deepEqual(got, expected)
    const h2 = shippedHome('root-symlink')
    try {
      h2.put('real/SKILL.md', 'real body\n')
      fs.mkdirSync(h2.at('.claude'), { recursive: true })
      fs.symlinkSync(h2.at('real'), h2.at('.claude/plugins'))
      assert.deepEqual(h2.index(), {}, 'a symlinked plugin root is not followed, like find -P')
    } finally { h2.end() }
  } finally {
    try { fs.chmodSync(denied, 0o755) } catch {}
    h.end()
  }
})

function codexProbeHome(t) {
  const h = homeWith(t, 'probe', { 'tmp/mamemop-cache/origin.json': '{}', 'calls': '' })
  const cli = fileURLToPath(new URL('../mamemop.mjs', import.meta.url))
  const env = { HOME: h.homeDir, TMPDIR: h.at('tmp'), PATH: h.at('bin') + ':/usr/bin:/bin' }
  const stub = body => h.put('bin/codex', '#!/bin/sh\necho "$@" >> "$HOME/calls"\n' + body, 0o755)
  const run = (...args) => {
    const r = spawnSync(process.execPath, args[0] === '-e' ? args : [cli, ...args], { cwd: h.homeDir, env, encoding: 'utf8', timeout: 8000 })
    assert.equal(r.status, 0, r.error?.message)
    assert.ok(!(r.stdout + r.stderr).includes(h.token))
    return r.stdout
  }
  return { ...h, stub, run, cache: 'tmp/mamemop-cache/codex-native.json' }
}

test('json never waits for Codex, and skills asks it once on a copy of its settings, even with MCP configured', t => {
  const h = codexProbeHome(t)
  h.put('.codex/config.toml', `[mcp_servers.demo]\ncommand = "/usr/bin/touch"\nargs = ["${h.at('mcp-started')}"]\n`)
  h.stub('echo "$CODEX_HOME" >> "$HOME/codex-homes"\nexec /bin/sleep 1')
  const start = performance.now()
  h.run('json')
  assert.equal(h.read('calls'), '')
  assert.ok(performance.now() - start < 500, 'json')
  h.run('skills')
  const calls = h.read('calls').trim().split('\n'), copy = h.read('codex-homes').trim()
  assert.equal(calls.length, 1)
  assert.match(calls[0], /^app-server --disable plugins /)
  assert.match(path.basename(copy), /^mamemop-codex-/)
  assert.equal(path.dirname(copy), fs.realpathSync(h.at('tmp')))
  assert.equal(fs.existsSync(copy), false)
  assert.equal(fs.existsSync(h.at('mcp-started')), false)
  h.stub('exit 1')
  h.put(h.cache, JSON.stringify({ skills: ['demo'] }))
  const loaded = () => JSON.parse(h.run('skills', '--json')).find(s => s.name === 'demo').loaded.codex
  assert.equal(loaded(), true)
  h.put('.codex/config.toml', '[[skills.config]]\nname = "demo"\nenabled = false\n')
  assert.equal(loaded(), false)
  fs.utimesSync(h.at(h.cache), 0, 0)
  assert.equal(loaded(), null)
  assert.doesNotMatch(h.read('calls'), /debug/)
})

test('Codex refresh runs once per process and only caches skill names from a successful answer', t => {
  const h = codexProbeHome(t)
  h.stub(`echo "${h.token}" >&2\necho "- demo: ${h.token} (file: r0/demo/SKILL.md)"`)
  const module = new URL('../src/collect.mjs', import.meta.url).href
  h.run('-e', `import('${module}').then(({collectSkills}) => { for (const ask of [false, true, true]) collectSkills({ask}) })`)
  assert.equal(h.read('calls'), 'debug prompt-input x\n')
  const cached = h.read(h.cache), { checkedAt, skills } = JSON.parse(cached)
  assert.ok(checkedAt > 0 && !cached.includes(h.token))
  assert.deepEqual(skills, ['demo'])
  for (const end of ['exit 1', 'trap "" TERM; exec /bin/sleep 12']) {
    h.stub(`echo "${h.token}" >&2\necho "- partial: ${h.token} (file: r0/partial/SKILL.md)"\n${end}`)
    assert.match(h.run('skills', '--ask'), /codex.*failed/)
    assert.equal(h.read(h.cache), cached)
  }
})

test('Codex excludes secret-shaped skill names from refreshes and legacy cache reads', t => {
  const h = codexProbeHome(t), token = 'ghp_' + 'a'.repeat(36)
  assert.notEqual(redactInline(token), token)
  h.stub(`echo "- ${token}: demo (file: r0/demo/SKILL.md)"
echo "- demo: safe (file: r0/demo/SKILL.md)"`)
  assert.ok(!h.run('skills', '--ask').includes(token))
  assert.ok(!h.read(h.cache).includes(token))
  assert.deepEqual(JSON.parse(h.read(h.cache)).skills, ['demo'])
  h.stub(`echo "- ${token}: demo (file: r0/demo/SKILL.md)"`)
  assert.match(h.run('skills', '--ask'), /codex.*failed/)
  assert.deepEqual(JSON.parse(h.read(h.cache)).skills, ['demo'])
  h.put(h.cache, JSON.stringify({ skills: [token, 'demo'] }))
  assert.ok(!h.run('json').includes(token))
  assert.deepEqual(stateOf(h).agents.find(a => a.id === 'codex').skills, ['demo'])
})

test('redactArgs hides attached passwords, credentials and headers as whole arguments', () => {
  assert.deepEqual(redactArgs(['-psecret']), ['-p<REDACTED>'])
  assert.deepEqual(redactArgs(['-Pabc', '-Ume:first secret', '--User=:first secret']),
    ['-P<REDACTED>', '-U<REDACTED>', '--User=<REDACTED>'])
  assert.deepEqual(redactArgs(['-pabc', '-p"first secret"', '-p=first secret', '-uuser:pass', '-H=X: first secret']),
    ['-p<REDACTED>', '-p<REDACTED>', '-p=<REDACTED>', '-u<REDACTED>', '-H=<REDACTED>'])
  assert.deepEqual(redactArgs(['-p', 'first secret', '-u', 'me:first secret', '-p', 'last']),
    ['-p', REDACTED, '-u', REDACTED, '-p', REDACTED])
  const safe = ['node', 'script.mjs', '-v', '-n', '-h', '--flag=first public', '--db.host', 'localhost']
  assert.deepEqual(redactArgs(safe), safe)
})

test('redactArgs recognizes dotted secret flags with separate and attached values', () => {
  for (const flag of ['--db.password', '--Auth.ToKeN', '--api.secret', '--service.api_key']) {
    assert.deepEqual(redactArgs([flag, 'first secret', flag + '=second secret', '-v']), [flag, REDACTED, flag + '=' + REDACTED, '-v'])
    assert.deepEqual(redactArgs(['first secret'], 'node ' + flag), [REDACTED])
  }
})

test('flags with dots in their names, values with spaces in quotes, and the bracket around a command', () => {
  for (const [text, says] of [
    ['deploy --auth.token MatchCanary', 'deploy --auth.token <REDACTED>'],
    ['deploy --auth.token=MatchCanary next', 'deploy --auth.token=<REDACTED> next'],
    ['deploy --auth.token "Match Canary" next', 'deploy --auth.token <REDACTED> next'],
    ['["--auth.token", "MatchCanary"]', '["--auth.token", "<REDACTED>"]'],
    ['deploy --token a\\ Canary next', 'deploy --token <REDACTED> next'],
    ['API_KEY=a\\ Canary next', 'API_KEY=<REDACTED> next'],
    ['curl -u "bob:a Canary" x', 'curl -u <REDACTED> x'],
    ['curl -u bob:a\\ TailCanary', 'curl -u <REDACTED>'],
    ['curl -u bob:"a TailCanary" x', 'curl -u <REDACTED> x'],
    ['sh -c "curl --user=bob:a\\ TailCanary" x', 'sh -c "curl --user=<REDACTED>" x'],
    ['curl -u bob https://example.com', 'curl -u bob https://example.com'],
    ['Bash(deploy --token FlagCanary)', 'Bash(deploy --token <REDACTED>)'],
    ['Bash(deploy --token "Flag Canary")', 'Bash(deploy --token <REDACTED>)'],
    ['((deploy --token FlagCanary))', '((deploy --token <REDACTED>))'],
    ['deploy --token Flag)Canary)', 'deploy --token <REDACTED>'], // nothing was opened, so the brackets are part of the value
    ['Use --token. Then stop.', 'Use --token. Then stop.'],
    ['deploy --log.level debug', 'deploy --log.level debug'],
  ]) { assert.equal(redactInline(text), says); assert.equal(redactInline(says), says) }
})

test('redactRule: what a hook reacts to holds no part of a secret, however it is quoted', () => {
  for (const [rule, says] of [
    ['Bash(deploy -p "abc RuleCanary")', 'Bash(deploy -p <REDACTED>)'],
    ["Bash(deploy -p 'abc RuleCanary' *)", 'Bash(deploy -p <REDACTED> *)'],
    ['Bash(deploy --token "a RuleCanary")', 'Bash(deploy --token <REDACTED>)'],
    ['Bash(deploy --token FlagCanary)', 'Bash(deploy --token <REDACTED>)'],
    ['deploy --auth.token MatchCanary', 'deploy --auth.token <REDACTED>'],
    ['deploy -p "abc RuleCanary"', 'deploy -p <REDACTED>'],
    ['Bash(sh -c "deploy -p \\"abc RuleCanary\\" x" *)', 'Bash(sh -c "deploy -p <REDACTED> x" *)'],
    ['Bash(deploy -p "never closed RuleCanary)', 'Bash(<REDACTED>)'],
    ...['Bash', 'Edit|Write', '^(Edit|Write)$', 'mcp__memory__.*', 'startup|resume', 'Bash(git *)', 'Edit(src/**)', 'Bash(npm run build:*)', 'Bash(git commit -m "it\'s fine" *)', 'Bash(echo "a \\$b" *)'].map(same => [same, same]),
  ]) assert.equal(redactRule(rule), says)
  for (const [arg, says] of [
    ['"-pQuotedCanary"', '-p<REDACTED>'], ["'-pQuotedCanary'", '-p<REDACTED>'], ['-p"QuotedCanary"', '-p<REDACTED>'], ['"-uuser:UserCanary"', '-u<REDACTED>'], ['"-p" "QuotedCanary"', '"-p" <REDACTED>'],
    ['"--token=QuotedCanary"', '--token=<REDACTED>'], ['"--token" "QuotedCanary"', '"--token" <REDACTED>'], ['"--auth.token" "QuotedCanary"', '"--auth.token" <REDACTED>'], ['"API_KEY=QuotedCanary"', 'API_KEY=<REDACTED>'],
    ['-p \\\n QuotedCanary', '-p \\\n <REDACTED>'], ['ARGS="-p QuotedCanary"', 'ARGS=-p<REDACTED>'],
  ]) for (const [before, after] of [['', ''], ['deploy ', ''], ['deploy ', ' *']]) assert.equal(redactRule(`Bash(${before}${arg}${after})`), `Bash(${before}${says}${after})`)

  // Every way to quote a flag, its value, or both, in every place where a command can stand.
  const whole = [x => `"${x}"`, x => `'${x}'`, x => `$'${x}'`, x => [...x].map(c => '\\' + c).join('')]
  const quotes = [x => x, ...whole, x => `${x[0]}"${x.slice(1)}"`, x => `${x.slice(0, 2)}'${x.slice(2)}'`, x => `"${x.slice(0, 3)}"${x.slice(3)}`, x => `${x.slice(0, -3)}""${x.slice(-3)}`]
  const args = ['-pCanary', '-P=Canary', '-ubob:Canary', '--user=bob:Canary', '--token=Canary', '--auth.token=Canary', 'API_KEY=Canary'].flatMap(x => [...quotes.map(q => q(x)), ...whole.map(q => q(x.replace('Can', 'a Can')))])
  for (const [flag, value] of [['-p', ''], ['-H', 'X: '], ['--token', ''], ['--auth.token', ''], ['-u', 'bob:'], ['--user', 'bob:']]) for (const q of quotes) args.push(...quotes.map(v => `${q(flag)} ${v(value.trim() + 'Canary')}`), ...whole.map(v => `${q(flag)}  ${v(value + 'a Canary')}`))
  const escaped = x => x.replace(/["\\$`]/g, '\\$&')
  const around = [x => x, x => `Bash(${x})`, x => `Bash(deploy ${x} *)`, x => `Bash((cd a; deploy ${x}))`, x => `Bash(x=$(deploy ${x}))`, x => `Bash(sh -c "deploy ${escaped(x)}" *)`, x => `Bash(sh -c 'deploy ${x.replaceAll("'", `'\\''`)}')`, x => `Bash(sh -c "sh -c \\"deploy ${escaped(escaped(x))}\\"")`, x => `Bash(ARGS="${escaped(x)}" run)`, x => `Bash(x ${x})|Edit`, x => `Bash(deploy ${x} "never closed)`, x => `Bash(say 'a\\' ${x})`]
  for (const wrap of around) for (const arg of args) {
    const rule = wrap(arg), shown = redactInline(`before the AI uses Bash, only for ${redactRule(rule)}`)
    assert.doesNotMatch(shown.replace(/["'\\$]/g, ''), /anary/, rule)
  }
  const long = part => part.repeat(20000 / part.length), started = performance.now()
  for (const part of ['"', "'", '\\', '"\\', '(', '--token )', '-u "a:', "-p 'a ", '--a.']) redactRule(`Bash(${long(part)})`)
  assert.ok(performance.now() - started < 5000, 'long rules must not hang the screen')
})

test('a comma and a dash inside a value are a part of it, and between the entries of a list they are not', () => {
  for (const [text, says] of [
    ['curl -u bob:a,-TailCanary https://example.com', 'curl -u <REDACTED> https://example.com'],
    ['curl --user=bob:a,--TailCanary x', 'curl --user=<REDACTED> x'],
    ['curl -u bob:a,-Tail=Canary x', 'curl -u <REDACTED> x'],
    ['curl -u bob:a;-TailCanary x', 'curl -u <REDACTED> x'],
    ['curl -u bob:"a",-TailCanary x', 'curl -u <REDACTED> x'],
    ['(cd x; curl -u bob:a,-TailCanary)', '(cd x; curl -u <REDACTED>)'],
    ['sh -c "curl -u bob:a,-TailCanary" x', 'sh -c "curl -u <REDACTED>" x'],
    ['curl -u bob:Canary; ls', 'curl -u <REDACTED>; ls'],
    ["'-u bob:,token=',Canary x'", "'-u <REDACTED>"],
    ['curl -u bob:a,secretCanary= x', 'curl -u <REDACTED> x'],
    ['run --token a,-TailCanary y', 'run --token <REDACTED> y'],
    ['run --token=a,--TailCanary y', 'run --token=<REDACTED> y'],
    ['run --token a,--Tail=Canary y', 'run --token <REDACTED> y'],
    ['run --password a|-TailCanary y', 'run --password <REDACTED> y'],
    ['API_KEY=a,-TailCanary run', 'API_KEY=<REDACTED> run'],
    ['(--a=1,--token ,-a.Canary x', '(--a=1,--token <REDACTED> x'],
    ['(--token=Canary,--b=2)', '(--token=<REDACTED>,--b=2)'],
    ['(--a=1,--token=Canary,--b=2)', '(--a=1,--token=<REDACTED>,--b=2)'],
    ['[--token=Canary,--b=2]', '[--token=<REDACTED>,--b=2]'],
    ['["--token=Canary","--b=2"]', '["--token=<REDACTED>","--b=2"]'],
    ['run --token=Canary,--password=Canary', 'run --token=<REDACTED>,--password=<REDACTED>'],
  ]) assert.equal(redactInline(text), says)
  for (const rule of ['-u bob:a,-TailCanary', '"-ubob:a,-TailCanary"', '-p a,-TailCanary', '--token a,-TailCanary']) assert.doesNotMatch(redactInline(redactRule(`Bash(curl ${rule} x)`)), /Canary/, rule)
})
