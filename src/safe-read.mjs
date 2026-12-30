// Opens a file that somebody else may have made a link of, and only when nothing on the way there may hold a key.
import fs from 'node:fs'
import path from 'node:path'
import { isBlockedCredentialFile, isCredentialName } from './redact.mjs'

const MAX_LINKS = 40

/**
 * The real path of a file, or null when its name or any link on the way there speaks of keys, also a link to a folder and one that another link leads through. Only names
 * are looked at. Throws when nothing is there. A plain folder may be called after secrets, like a project about them, unless it is hidden.
 * skill: so may a folder that is a link, because a skill about secrets is often linked. What the file itself is a link to may not.
 */
function safePath(file, { skill = false } = {}) {
  const { root } = path.parse(path.resolve(file)), rest = path.resolve(file).slice(root.length).split(path.sep).map(name => ({ name, strict: false }))
  const passed = []
  let at = root, links = 0
  while (rest.length) {
    const { name, strict } = rest.shift(), last = !rest.length
    if (!name || name === '.') continue
    if (name === '..') { at = path.dirname(at); continue }
    const next = path.join(at, name), isLink = fs.lstatSync(next).isSymbolicLink()
    passed.push(next)
    if (isCredentialName(name) && (strict || last || name.startsWith('.') || isLink && !skill)) return null
    if (!isLink) { at = next; continue }
    if (++links > MAX_LINKS) return null
    const target = fs.readlinkSync(next)
    if (path.isAbsolute(target)) at = path.parse(target).root
    rest.unshift(...target.split(path.sep).map(name => ({ name, strict: strict || last || !skill })))
  }
  return isBlockedCredentialFile(file) || links && passed.some(isBlockedCredentialFile) ? null : at
}

/** The bytes of a file, or null when it is not one to open: see safePath(), and no pipe, folder or file above maxBytes. Throws like fs. */
export function readSafely(file, { maxBytes = Infinity, skill } = {}) {
  const real = safePath(file, { skill })
  if (real === null || !fs.statSync(real).isFile()) return null // a pipe would never end
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants, fd = fs.openSync(real, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    return stat.isFile() && stat.size <= maxBytes ? fs.readFileSync(fd) : null
  } finally { fs.closeSync(fd) }
}
