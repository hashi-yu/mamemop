// What the TUI looks up in a file. Pure functions over the answer of safeReadPreview(): nothing here opens a file,
// so nothing here can see a value that the redaction gate has hidden.
import { REDACTED } from './redact.mjs'

export const isMarkdown = file => /\.(?:md|markdown)$/i.test(file)

/**
 * Where the script of a hook is, or null. Looked up in what the gate returned for the settings file, so in a command whose secrets are hidden.
 * null too when two commands for this event name different files that are called the same.
 */
export function findScript({ lines }, event, script) {
  let doc
  try { doc = JSON.parse(lines.join('\n')) } catch { return null }
  // Antigravity puts the events of each hook below its name, and some events hold the commands directly.
  const groups = [doc.hooks || doc, ...Object.values(doc)].flatMap(events => Array.isArray(events?.[event]) ? events[event] : []), found = new Set()
  for (const g of groups) for (const h of Array.isArray(g?.hooks) ? g.hooks : [g]) {
    for (const [, a, b, c] of (typeof h?.command === 'string' ? h.command : '').matchAll(/"([^"]+)"|'([^']+)'|([^\s"']+)/g)) {
      const word = a ?? b ?? c
      if (/^(?:[/~]|\$)/.test(word) && word.endsWith('/' + script) && !word.includes(REDACTED)) found.add(word)
    }
  }
  return found.size === 1 ? [...found][0] : null
}

/** Where one size stands among others: { rank, of, share }. Equal sizes share a rank. share is 0 to 1. */
export function rankOf(bytes, all) {
  const total = all.reduce((sum, b) => sum + b, 0)
  return { rank: 1 + all.filter(b => b > bytes).length, of: all.length, share: total ? bytes / total : 0 }
}
