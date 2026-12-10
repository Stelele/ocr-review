// The conversation agent's decision: parse it, check it against the code, and format
// what gets posted. Pure apart from the injected file readers.

import { posix } from 'node:path'
import { balancedObjects, checkEvidence, escapeControlInStrings, squash } from './verdict.mjs'

export const DECISIONS = ['accept', 'pushback', 'unclear', 'no_claim']
const MAX_POST_CHARS = 1500

function parseLoose(text) {
  try {
    return JSON.parse(text)
  } catch {
    return JSON.parse(escapeControlInStrings(text))
  }
}

// The last object with a valid `decision` wins: the agent's final answer comes last.
export function parseDecision(text) {
  let found = null
  for (const candidate of [...balancedObjects(text), text.trim()]) {
    let o
    try {
      o = parseLoose(candidate)
    } catch { continue }
    if (o && typeof o === 'object' && !Array.isArray(o) && DECISIONS.includes(o.decision)) found = o
  }
  if (!found) throw new Error(`no parseable decision in: ${text.slice(0, 160)}`)
  const str = (v) => (typeof v === 'string' ? v : '')
  return {
    decision: found.decision,
    claim: ['fixed', 'declined'].includes(found.claim) ? found.claim : null,
    evidencePath: str(found.evidence_path).trim() || null,
    evidence: str(found.evidence),
    reply: str(found.reply).trim(),
  }
}

// 1-based line where the (whitespace-insensitive) quote starts, even mid-line: the
// last line whose suffix of the file still contains it. 0 when absent.
export function lineOf(content, quote) {
  const target = squash(quote)
  const lines = content.split('\n')
  if (!squash(content).includes(target)) return 0
  for (let i = 1; i < lines.length; i++) {
    if (!squash(lines.slice(i).join('\n')).includes(target)) return i
  }
  return lines.length
}

// Code, not the model, decides whether a decision may act. Every acting decision must
// quote at least 12 characters that exist in the file it names at head; an accepted
// fix must also pass the evidence gate (new since the review, not at the merge-base).
// Throws with the reason; returns where the quote is.
export async function gateDecision({ d, finding, readHead, loadBase, loadReviewed }) {
  const path = d.evidencePath ? posix.normalize(d.evidencePath.replace(/^\.\//, '')) : null
  if (!path) throw new Error('decision names no evidence file')
  // An accept must say what it accepts: a missing claim would skip the fix gate below.
  if (d.decision === 'accept' && !d.claim) throw new Error('accept without a claim (fixed or declined)')
  if (posix.isAbsolute(path) || path === '..' || path.startsWith('../')) throw new Error(`evidence path escapes the repo: ${d.evidencePath}`)
  const content = await readHead(path)
  if (typeof content !== 'string') throw new Error(`evidence file not found at head: ${path}`)
  const segments = d.evidence.split(/\.\.\.|…/).map(squash).filter(Boolean)
  if (segments.join('').length < 12) throw new Error(`evidence quote too short: "${d.evidence.slice(0, 40)}"`)
  const head = squash(content)
  for (const seg of segments) {
    if (!head.includes(seg)) throw new Error(`evidence quote not found in ${path}: "${seg.slice(0, 80)}"`)
  }
  if (d.decision === 'accept' && d.claim === 'fixed') {
    await checkEvidence({
      verdict: { verdict: 'fixed', confidence: 'high', evidence: d.evidence },
      finding,
      content,
      loadBase: () => loadBase(path),
      loadReviewed: () => loadReviewed(path),
    })
  }
  return { path, line: lineOf(content, segments[0]) }
}

// Nothing the model writes may forge conversation state or notify anyone.
function clean(text) {
  return text
    .replace(/<!--[\s\S]*?(-->|$)/g, '')
    .replace(/(^|[^`\w])@([A-Za-z0-9][\w-]*)/g, '$1`@$2`')
    .trim()
}

function compose(marker, text, link) {
  const tail = link ? `\n\n${link}` : ''
  const room = MAX_POST_CHARS - marker.length - 1 - tail.length
  const body = clean(text)
  return `${marker}\n${body.length > room ? `${body.slice(0, room - 1)}…` : body}${tail}`
}

export function formatReply({ turn, text, link }) {
  return compose(`<!-- ocr-sweeper:turn=${turn} -->`, text, link)
}

const NOTE_LEAD = { verified: 'Verified: ', accepted: 'Accepted: ', settled: 'Leaving this with you — still unverified: ' }
export function formatResolveNote({ kind, text, link }) {
  return compose('<!-- ocr-sweeper:note -->', `${NOTE_LEAD[kind]}${text}`, link)
}
