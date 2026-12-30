// How often Claude Code used each skill in the last 30 days, counted from its own chat files. Read-only, in the background.
// Chat files hold everything that was ever said. Of all that, only three things are ever kept: a hash of the name of a skill, when it was used, and a hash of the id of that use.
// A name comes from a chat too, so it can be anything, also a key that somebody pasted. No name is ever written to the disk.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { cachePath, readCache, safeCodexSkill, usageCacheName, writeCache } from './collect.mjs'
import { followPath } from './plugin-contents.mjs'
import { claudeConfigDir } from './config-roots.mjs'
import { isBlockedCredentialFile, isCredentialName } from './redact.mjs'

export const WINDOW_MS = 30 * 864e5, CHUNK_BYTES = 1024 * 1024, MAX_LINE_BYTES = 16 * 1024 * 1024
const MAX_DEPTH = 6 // project/chat/subagents/... has three
const CACHE_VERSION = 2 // 1 held the names themselves
const NEWLINE = 10
const NEEDLES = ['"name":"Skill"', '<command-name>/'].map(s => Buffer.from(s))
const NAME = /^[A-Za-z0-9:_.-]{1,64}$/
// Keys by their shape, wherever in a name they are. safeCodexSkill() only sees one that stands on its own.
// "sk-" needs more than itself around it: task-list, ask-user and disk-space are good names.
const KEY = new RegExp([
  /gh[pousr]_[A-Za-z0-9]{10}|github_pat_|glpat-|xox[a-z]-|AIza[\w-]{10}|(?:AKIA|ASIA)[0-9A-Z]{8}|(?:npm|hf|gsk)_[A-Za-z0-9]{16}|(?:xai|pypi)-[A-Za-z0-9]{16}|eyJ[\w-]{10}/,
  /sk-(?:ant|proj|svcacct|admin|or)-[\w-]{10}|sk-[A-Za-z0-9]{16}|(?<![A-Za-z])sk-[\w-]{16}|sk_(?:live|test)_/,
  /(?=[A-Za-z]*\d)(?=\d*[A-Za-z])[A-Za-z0-9]{24}/, // long, with letters and digits: no word
].map(r => r.source).join('|'))
const HASH = /^[0-9a-f]{24}$/
const COMMAND = /^\s*(?:<command-message>[^<]*<\/command-message>\s*)?<command-name>\/([A-Za-z0-9:_.-]{1,64})<\/command-name>/ // a message that starts with it was typed as a command. Anywhere else it is a quote
const hash = text => crypto.createHash('sha256').update(text).digest('hex').slice(0, 24)

const isSafeName = name => typeof name === 'string' && NAME.test(name) && !KEY.test(name) && safeCodexSkill(name)

/** The skills that one line of a chat file says were used: [[name, time, hash of the id]]. */
export function usesInLine(text) {
  let doc
  try { doc = JSON.parse(text) } catch { return [] }
  const at = typeof doc?.timestamp === 'string' ? Date.parse(doc.timestamp) : NaN, content = doc?.message?.content
  if (!Number.isFinite(at)) return []
  const found = []
  const add = (name, id) => {
    if (!isSafeName(name)) return
    const copy = Buffer.from(name).toString() // a part of a string can keep all of it in memory
    found.push([copy, at, hash(typeof id === 'string' && id ? id : `${copy}\n${at}`)])
  }
  if (doc.type === 'assistant' && Array.isArray(content)) {
    for (const part of content) if (part?.type === 'tool_use' && part.name === 'Skill') add(part.input?.skill, part.id)
  } else if (doc.type === 'user') {
    const first = Array.isArray(content) ? content[0]?.type === 'text' ? content[0].text : null : content
    const typed = typeof first === 'string' && COMMAND.exec(first)
    if (typed) add(typed[1], doc.uuid)
  }
  return found
}

/** Every use in one chat file, read piece by piece so that a key is answered in between. null when stopped, or when it is not a file to read. */
async function usesInFile(file, signal, { chunkBytes, maxLineBytes }) {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants
  const handle = await fs.promises.open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile()) return null
    const buffer = Buffer.allocUnsafe(chunkBytes), uses = []
    let held = [], heldBytes = 0, tooLong = false // the start of a line whose end is in a later piece
    const hold = part => {
      if (tooLong) return
      if (heldBytes + part.length > maxLineBytes) { held = []; heldBytes = 0; tooLong = true; return }
      held.push(Buffer.from(part)); heldBytes += part.length
    }
    const endLine = part => {
      if (heldBytes || tooLong) hold(part)
      const line = heldBytes ? Buffer.concat(held) : part, skip = tooLong || line.length > maxLineBytes
      held = []; heldBytes = 0; tooLong = false
      if (!skip && NEEDLES.some(n => line.includes(n))) uses.push(...usesInLine(line.toString('utf8')))
    }
    for (let at = 0; at < stat.size;) { // what is added meanwhile waits for the next time
      if (signal?.aborted) return null
      const { bytesRead } = await handle.read(buffer, 0, Math.min(chunkBytes, stat.size - at), at)
      if (!bytesRead) break
      at += bytesRead
      const piece = buffer.subarray(0, bytesRead)
      let from = 0
      for (let end; (end = piece.indexOf(NEWLINE, from)) >= 0; from = end + 1) endLine(piece.subarray(from, end))
      if (from < piece.length) hold(piece.subarray(from))
    }
    endLine(Buffer.alloc(0))
    return signal?.aborted ? null : { size: stat.size, mtimeMs: stat.mtimeMs, uses }
  } finally { await handle.close() }
}

/** The real folder of the chats, or null. The user can keep it on another disk, but no way there may lead through something private. */
function chatFolder(folder) {
  try {
    const found = isBlockedCredentialFile(folder) ? null : followPath(path.parse(folder).root, folder)
    return found?.dir ? found.at : null
  } catch { return null }
}

/** The chat files below a folder that changed since `cutoff`. Links are not followed. */
async function chatFiles(root, cutoff, signal) {
  const files = [], folders = [{ dir: root, depth: 1 }]
  while (folders.length) {
    const { dir, depth } = folders.pop()
    let entries
    if (signal?.aborted) return files
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) { if (depth < MAX_DEPTH) folders.push({ dir: file, depth: depth + 1 }) }
      else if (entry.isFile() && entry.name.endsWith('.jsonl') && !isCredentialName(entry.name)) {
        if (signal?.aborted) return files
        try {
          const stat = await fs.promises.lstat(file)
          if (stat.isFile() && stat.mtimeMs >= cutoff && !isBlockedCredentialFile(file)) files.push({ file, size: stat.size, mtimeMs: stat.mtimeMs })
        } catch {}
      }
    }
  }
  return files
}

/** What was kept about one file, or null when the file has changed since or the record is not one of ours. */
function kept(entry, { size, mtimeMs }) {
  if (!Array.isArray(entry) || entry[0] !== size || entry[1] !== mtimeMs || !Array.isArray(entry[2])) return null
  return entry[2].every(u => Array.isArray(u) && u.length === 3 && typeof u[0] === 'string' && HASH.test(u[0]) && Number.isFinite(u[1]) && typeof u[2] === 'string' && HASH.test(u[2])) ? entry[2] : null
}

/** Where what was counted is kept between two starts, for the settings folder in use. */
export const usageFile = (homeDir = os.homedir()) => cachePath(`skill-${usageCacheName(homeDir)}`)

/**
 * Counts the uses of the last 30 days: a Map from the name of a skill, without the plugin in front of it, to how often. null when stopped.
 * names: the skills to look for, and nothing else is given back. What was found in a file is kept, so only files that have changed are read again.
 * Without names every file is read, since what is kept does not tell them. onRead(file) is for the tests.
 */
export async function countSkillUses({ homeDir = os.homedir(), names, signal, now, cache = usageFile(homeDir), onRead, chunkBytes = CHUNK_BYTES, maxLineBytes = MAX_LINE_BYTES } = {}) {
  const cutoff = (now ?? Date.now()) - WINDOW_MS, root = chatFolder(path.join(claudeConfigDir(homeDir), 'projects'))
  const files = root ? await chatFiles(root, cutoff, signal) : []
  if (signal?.aborted) return null

  const stored = readCache(cache), before = stored?.version === CACHE_VERSION && stored.files && typeof stored.files === 'object' && !Array.isArray(stored.files) ? stored.files : {}
  const after = {}, all = [], nameOf = new Map([...names || []].map(name => [hash(name), name]))
  let changed = Object.keys(before).length !== files.length || !!stored && before !== stored.files
  for (const { file, ...stat } of files) {
    if (signal?.aborted) return null
    const key = hash(file), had = names && Object.hasOwn(before, key) ? kept(before[key], stat) : null
    let uses = had
    if (!had) {
      changed = true
      let read = null
      try { onRead?.(file); read = await usesInFile(file, signal, { chunkBytes, maxLineBytes }) } catch {} // one that cannot be read says nothing
      if (signal?.aborted) return null
      if (!read) continue
      Object.assign(stat, { size: read.size, mtimeMs: read.mtimeMs })
      uses = read.uses.filter(([, at]) => at >= cutoff).map(([full, at, id]) => {
        const name = full.split(':').pop(), hashed = hash(name)
        if (!names) nameOf.set(hashed, name)
        return [hashed, at, id]
      })
    }
    after[key] = [stat.size, stat.mtimeMs, uses]
    all.push(...uses)
  }
  if (changed && (root || stored)) writeCache(cache, { version: CACHE_VERSION, files: after })

  const until = now ?? Date.now(), seen = new Set(), counts = new Map()
  for (const [hashed, at, id] of all) { // a chat that was resumed holds the earlier one again
    if (at < cutoff || at > until || seen.has(id)) continue
    seen.add(id)
    const name = nameOf.get(hashed)
    if (name) counts.set(name, (counts.get(name) || 0) + 1)
  }
  return counts
}
