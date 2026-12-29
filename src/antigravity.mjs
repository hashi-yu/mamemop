// Where Antigravity keeps hooks, and what they run. Read-only. Arguments are redacted here, one by one; callers redact the whole command.
// Formats: https://antigravity.google/docs/hooks and https://antigravity.google/docs/build-plugins
import fs from 'node:fs'
import path from 'node:path'
import { isBlockedCredentialFile, redactArgs } from './redact.mjs'
import { jsonReader } from './mcp.mjs'

const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v)
const listOf = v => Array.isArray(v) ? v.filter(isObject) : []
const isFile = p => { try { return fs.statSync(p).isFile() } catch { return false } }
const realOf = p => { try { return fs.realpathSync(p) } catch { return p } }
const foldersIn = dir => { try { return fs.readdirSync(dir).filter(n => !n.startsWith('.')).sort() } catch { return [] } }
const MANIFESTS = ['.antigravity-plugin/plugin.json', 'plugin.json', '.gemini-plugin/plugin.json'] // the first one there counts

/** The hooks.json files Antigravity loads: [{ file, scope: 'global'|'repo' }]. A file reached twice through links is listed once. */
export function antigravityHookFiles({ home, root, json = jsonReader() }) {
  const chosen = json(path.join(home, '.gemini/config/config.json'))?.doc?.plugins // the user's own choices, by folder name
  const isOn = (dir, name) => {
    const manifest = MANIFESTS.map(rel => path.join(dir, rel)).find(isFile)
    if (!manifest) return false
    const choice = isObject(chosen) && Object.hasOwn(chosen, name) ? chosen[name]?.enabled : undefined
    if (typeof choice === 'boolean') return choice
    const { doc } = json(manifest) || {}
    return isObject(doc) && doc.disabled !== true
  }
  const inPlugins = dir => foldersIn(dir).filter(name => isOn(path.join(dir, name), name)).map(name => path.join(dir, name, 'hooks.json'))
  const seen = new Set()
  return [
    ...[path.join(home, '.gemini/config/hooks.json'), ...inPlugins(path.join(home, '.gemini/config/plugins'))].map(file => ({ file, scope: 'global' })),
    ...[path.join(root, '.agents/hooks.json'), ...inPlugins(path.join(root, '.agents/plugins'))].map(file => ({ file, scope: 'repo' })),
  ].filter(({ file }) => {
    const real = realOf(file)
    if (!isFile(file) || isBlockedCredentialFile(file) || seen.has(real)) return false
    return !!seen.add(real)
  })
}

/**
 * Every hook that is on: [{ file, scope, event, command, matcher }]. matcher is as written, or undefined: whoever keeps it has to redact it.
 * Hooks are named: { name: { enabled, Event: [...] } }. Tool events hold { matcher, hooks: [handler] }, the others hold handlers directly.
 * A portable plugin has the one name "hooks", and its handlers keep their arguments in args.
 */
export function antigravityHooks({ home, root, json = jsonReader() }) {
  return antigravityHookFiles({ home, root, json }).flatMap(({ file, scope }) => {
    const doc = json(file)?.doc
    return Object.values(isObject(doc) ? doc : {}).filter(def => isObject(def) && def.enabled !== false)
      .flatMap(def => Object.entries(def)).flatMap(([event, groups]) => listOf(groups)
        .flatMap(g => (Array.isArray(g.hooks) ? listOf(g.hooks) : [g]).map(h => ({ h, matcher: g.matcher })))
        .filter(({ h }) => typeof h.command === 'string' && h.command.trim())
        .map(({ h, matcher }) => ({ file, scope, event, matcher, command: [h.command, ...redactArgs(Array.isArray(h.args) ? h.args.filter(a => typeof a === 'string') : [], h.command)].join(' ') })))
  })
}
