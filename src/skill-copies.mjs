// Whether two folders of a skill hold the same files. Read-only.
// sameSkillTree() guards a delete, so whatever it cannot make sure of counts as different. compareCopies() only informs, so there that is an answer of its own.
import fs from 'node:fs'
import path from 'node:path'
import { isBlockedCredentialFile, isCredentialName } from './redact.mjs'

const directoryId = st => `${st.dev}:${st.ino}`

function sameTree(left, right, ignored = []) {
  const seen = new Set()
  function sameLink(a, b) {
    const target = fs.readlinkSync(a)
    if (target.includes('\uFFFD') || target !== fs.readlinkSync(b)) return false
    // Resolve through intermediate links too. Broken links and loops fail closed.
    const x = fs.realpathSync.native(a), y = fs.realpathSync.native(b)
    if (seen.has(directoryId(fs.statSync(x))) || seen.has(directoryId(fs.statSync(y)))) return false
    if (path.isAbsolute(target)) return x === y
    const rel = path.relative(fs.realpathSync.native(left), x)
    return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel) &&
      rel === path.relative(fs.realpathSync.native(right), y)
  }
  const namesIn = dir => fs.readdirSync(dir).filter(name => !ignored.includes(name)).sort()
  function compare(a, b, root = false) {
    const x = fs.lstatSync(a), y = fs.lstatSync(b)
    if (x.isDirectory() && y.isDirectory()) {
      // Also reject two skill roots that alias the same directory through a parent link.
      for (const st of [x, y]) {
        const id = directoryId(st)
        if (seen.has(id)) return false
        seen.add(id)
      }
      const names = namesIn(a), other = namesIn(b)
      const same = names.length === other.length && names.every((name, i) =>
        name === other[i] && !name.includes('\uFFFD') && compare(path.join(a, name), path.join(b, name)))
      seen.delete(directoryId(x))
      seen.delete(directoryId(y))
      return same
    }
    if (root) return false
    if (x.isSymbolicLink() && y.isSymbolicLink()) return sameLink(a, b)
    return x.isFile() && y.isFile() && (x.mode & 0o111) === (y.mode & 0o111) &&
      x.size === y.size && fs.readFileSync(a).equals(fs.readFileSync(b))
  }
  return compare(left, right, true)
}

/** For clean and fix: true only when both folders are the same, down to every file in them. */
export function sameSkillTree(left, right) {
  try { return sameTree(left, right) } catch { return false }
}

// ---- for the screen ----
const IGNORED = ['.DS_Store'] // Finder leaves it behind, so it says nothing about a skill
export const MAX_FILES = 500, MAX_BYTES = 10 * 1024 * 1024 // per copy

/** Whether a folder can be compared at all. Looks at names and sizes only, and stops at the first thing that rules it out. */
export function isComparable(root) {
  const leads = new Map() // folder -> the folders it leads to, itself or through a link
  let files = 0, folders = 0, bytes = 0
  const inside = p => { const rel = path.relative(root, p); return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel) }
  function visit(dir) {
    const id = directoryId(fs.lstatSync(dir)), to = []
    leads.set(id, to)
    if (++folders > MAX_FILES) return false
    const open = fs.opendirSync(dir)
    try {
      for (let entry; (entry = open.readSync());) {
        if (IGNORED.includes(entry.name)) continue
        if (isCredentialName(entry.name)) return false
        const p = path.join(dir, entry.name), st = fs.lstatSync(p)
        if (st.isDirectory()) { to.push(directoryId(st)); if (!visit(p)) return false; continue }
        if (++files > MAX_FILES || isBlockedCredentialFile(p)) return false
        if (st.isSymbolicLink()) {
          if (isCredentialName(path.basename(fs.realpathSync(p)))) return false
          const target = fs.statSync(p) // throws for a link that leads nowhere, or in a circle
          if (!path.isAbsolute(fs.readlinkSync(p)) && !inside(fs.realpathSync(p))) return false // the same words lead to another place from each copy
          if (target.isDirectory()) to.push(directoryId(target))
          else if (!target.isFile()) return false
        } else {
          if (!st.isFile() || (bytes += st.size) > MAX_BYTES) return false
          fs.accessSync(p, fs.constants.R_OK)
        }
      }
    } finally { open.closeSync() }
    return true
  }
  const done = new Set(), trail = new Set()
  function circles(id) {
    if (trail.has(id)) return true
    if (done.has(id)) return false
    trail.add(id)
    const found = (leads.get(id) || []).some(circles)
    trail.delete(id); done.add(id)
    return found
  }
  try {
    root = fs.realpathSync(root)
    return visit(root) && !circles(directoryId(fs.lstatSync(root)))
  } catch { return false }
}

/** 'same', 'differs' or 'uncomparable', for two folders. comparable: isComparable(), or one that remembers its answers. */
export function compareCopies(left, right, comparable = isComparable) {
  if (!comparable(left) || !comparable(right)) return 'uncomparable'
  try { return sameTree(left, right, IGNORED) ? 'same' : 'differs' } catch { return 'uncomparable' }
}

export const pairKey = (a, b) => [a, b].sort().join('\n')
/** Every pair of folders that shares a name, one name at a time: [[a, b], ...] per step, so that the screen can answer keys in between. skills: [{ real, names }]. */
export function copyPairs(skills) {
  const byName = new Map(), seen = new Set()
  for (const { real, names } of skills) for (const name of new Set(names)) byName.set(name, (byName.get(name) || new Set()).add(real))
  return [...byName.values()].filter(reals => reals.size > 1).map(set => {
    const reals = [...set]
    return reals.flatMap((a, i) => reals.slice(i + 1).map(b => [a, b])).filter(([a, b]) => !seen.has(pairKey(a, b)) && seen.add(pairKey(a, b)))
  }).filter(pairs => pairs.length)
}
