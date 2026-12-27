// What the terminal sends to the TUI: keys, and the answers to what the TUI asked it. No terminal access and no clock: it only takes text apart.
// An answer can arrive in several pieces, and keys can arrive right before or after it. A piece of an answer must never be taken for a key.

const STRING = /^\x1b(?:\]\d|_G)[^\x00-\x1f]*/ // the start of an OSC or kitty graphics answer, as far as it is there
const SEQUENCE = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|O[A-Z])/
const ESCAPE = /^\x1b[[O]?$/ // the Esc key, or the start of anything else
const PIECE = /^\x1b(?:\[[0-?]+[ -/]*|[\]_])$/ // no key starts like this
const REST = /^(?:\]11;|_Gi=|\[\d+;\d+R)/ // an answer without its first character

const channel = hex => parseInt(hex, 16) / (16 ** hex.length - 1) * 255 // 1 to 4 digits, where all of them f is the brightest
function answer(text) {
  const colour = /^\x1b\]11;rgba?:([\da-f]{1,4})\/([\da-f]{1,4})\/([\da-f]{1,4})(?:\/[\da-f]{1,4})?$/i.exec(text)
  if (colour) return { type: 'background', rgb: colour.slice(1).map(channel) }
  const graphics = /^\x1b_Gi=31\b[^;]*;(.*)$/.exec(text)
  return graphics ? { type: 'graphics', ok: graphics[1] === 'OK' } : { type: 'other' }
}
function sequence(text) {
  const cursor = /^\x1b\[(\d+);(\d+)R$/.exec(text)
  if (cursor) return { type: 'cursor', row: Number(cursor[1]), col: Number(cursor[2]) }
  return text.startsWith('\x1b[?') ? { type: 'other' } : { type: 'key', key: text }
}

/**
 * Takes what the terminal sends, in any pieces, and gives what it means, in order:
 * { type: 'key', key }, { type: 'background', rgb: [0-255 three times] }, { type: 'graphics', ok }, { type: 'cursor', row, col }, or { type: 'other' } for any other answer.
 */
export function createDecoder() {
  let held = '' // the start of something that is not all there yet
  let early = false // Esc was just given as a key, and may have been the start of a slow answer
  function feed(text) {
    const out = []
    held += early && REST.test(text) ? '\x1b' + text : text
    if (text) early = false
    while (held) {
      const string = STRING.exec(held)?.[0]
      let taken
      if (string) {
        const rest = held.slice(string.length), end = /^(?:\x07|\x1b\\)/.exec(rest)?.[0]
        if (!end && (!rest || rest === '\x1b')) break
        if (end) out.push(answer(string)) // else a key cut it short: what is there of the answer says nothing
        taken = string.length + (end?.length ?? 0)
      } else if (ESCAPE.test(held) || PIECE.test(held)) break
      else {
        const whole = SEQUENCE.exec(held)?.[0], key = whole ?? String.fromCodePoint(held.codePointAt(0))
        out.push(whole ? sequence(whole) : { type: 'key', key })
        taken = key.length
      }
      held = held.slice(taken)
    }
    return out
  }
  return {
    feed,
    /** What is still open: 'escape' when it may be the Esc key, 'answer' when it can only be a piece of an answer, or null. */
    get open() { return !held ? null : ESCAPE.test(held) ? 'escape' : 'answer' },
    /** Nothing more came. Esc was a key then, and a piece of an answer is dropped. */
    flush() {
      const keys = ESCAPE.test(held) ? [...held].map(key => ({ type: 'key', key })) : []
      early = held === '\x1b'
      held = ''
      return keys
    },
  }
}
