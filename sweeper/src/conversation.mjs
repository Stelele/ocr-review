// Whose turn it is on an OCR thread a human replied to. Pure.
//
// The bot gets at most two turns. Each of its pushback replies starts with
// `<!-- ocr-sweeper:turn=N -->`; its resolve notes start with `<!-- ocr-sweeper:note -->`.
// After a human answers turn 2, or answers a resolve note (someone unresolved the
// thread), the conversation is settled: the thread is resolved and the bot never
// posts on it again. Comments by other bots are ignored.

import { OCR_MARKER_RE, cleanFinding, isBotLogin, severityOf } from './threads.mjs'

export const BOT_TURN_RE = /^\s*<!--\s*ocr-sweeper:turn=(\d)\s*-->/
export const BOT_NOTE_RE = /^\s*<!--\s*ocr-sweeper:note\s*-->/

// Comments -> [{ who: 'ocr'|'bot'|'human', turn?, note?, body }], other bots dropped.
function readComments(nodes) {
  return nodes.flatMap((c, i) => {
    const login = c.author?.login || ''
    if (i === 0) return [{ who: 'ocr', body: c.body }]
    if (!isBotLogin(login)) return [{ who: 'human', body: c.body }]
    const turn = c.body.match(BOT_TURN_RE)
    if (turn) return [{ who: 'bot', turn: Number(turn[1]), body: c.body }]
    if (BOT_NOTE_RE.test(c.body)) return [{ who: 'bot', note: true, body: c.body }]
    return [] // OCR's own follow-ups and third-party bots
  })
}

export function conversationState(t) {
  if (t.isResolved) return { state: 'skip', reason: 'resolved' }
  const first = t.comments.nodes[0]
  if (!first || !isBotLogin(first.author?.login || '') || !OCR_MARKER_RE.test(first.body)) {
    return { state: 'skip', reason: 'not an OCR thread' }
  }
  if (t.comments.totalCount > t.comments.nodes.length || t.comments.pageInfo.hasNextPage === true) {
    return { state: 'skip', reason: 'conversation beyond the first 100 comments' }
  }
  const conv = readComments(t.comments.nodes)
  if (!conv.some((m) => m.who === 'human')) return { state: 'skip', reason: 'no human reply' }
  const last = conv[conv.length - 1]
  if (last.who === 'bot') return { state: 'waiting' }
  const botTurns = conv.filter((m) => m.who === 'bot')
  if (botTurns.some((m) => m.note)) return { state: 'settled' }
  const highest = Math.max(0, ...botTurns.map((m) => m.turn))
  if (highest >= 2) return { state: 'settled' }
  return { state: 'bot_turn', turn: highest + 1 }
}

export function selectConversations(threads) {
  const out = []
  for (const t of threads) {
    const state = conversationState(t)
    if (state.state === 'skip') continue
    const first = t.comments.nodes[0]
    out.push({
      id: t.id,
      path: t.path,
      finding: cleanFinding(first.body),
      severity: severityOf(first.body),
      diffHunk: typeof first.diffHunk === 'string' ? first.diffHunk : null,
      reviewedSha: first.originalCommit?.oid ?? null,
      conversation: readComments(t.comments.nodes),
      state,
    })
  }
  return out
}
