import { test } from 'node:test'
import assert from 'node:assert/strict'
import { conversationState, selectConversations } from '../src/conversation.mjs'

const OCR = { author: { login: 'github-actions' }, body: '<!-- ocr-1-1-abc -->\n![bug · medium](https://img.shields.io/badge/bug-medium-orange)\n\nThe finding.', diffHunk: '@@\n+x', originalCommit: { oid: 'R' } }
const human = (body = 'Fixed in abc1234') => ({ author: { login: 'gift' }, body })
const bot = (turn) => ({ author: { login: 'github-actions' }, body: `<!-- ocr-sweeper:turn=${turn} -->\nNo: line 3 still does it.` })
const note = () => ({ author: { login: 'github-actions' }, body: '<!-- ocr-sweeper:note -->\nVerified: x' })
const other = () => ({ author: { login: 'coderabbitai[bot]' }, body: 'Thanks!' })

function thread(...replies) {
  const nodes = [OCR, ...replies]
  return { id: 't', isResolved: false, path: 'a.js', originalLine: 1, comments: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes } }
}

test('one human reply: the bot takes turn 1', () => {
  assert.deepEqual(conversationState(thread(human())), { state: 'bot_turn', turn: 1 })
})

test('bot pushed back, no answer yet: waiting', () => {
  assert.deepEqual(conversationState(thread(human(), bot(1))), { state: 'waiting' })
})

test('human answered the pushback: turn 2', () => {
  assert.deepEqual(conversationState(thread(human(), bot(1), human('No, see X'))), { state: 'bot_turn', turn: 2 })
})

test('human answered turn 2: settled', () => {
  assert.deepEqual(conversationState(thread(human(), bot(1), human(), bot(2), human())), { state: 'settled' })
})

test('bot turn 2 unanswered: waiting', () => {
  assert.deepEqual(conversationState(thread(human(), bot(1), human(), bot(2))), { state: 'waiting' })
})

test('a resolve note followed by a human reply is settled, never another turn', () => {
  assert.deepEqual(conversationState(thread(human(), note(), human('reopening'))), { state: 'settled' })
})

test('third-party bot comments are ignored', () => {
  assert.deepEqual(conversationState(thread(human(), other())), { state: 'bot_turn', turn: 1 })
  assert.deepEqual(conversationState(thread(human(), bot(1), other())), { state: 'waiting' })
})

test('no human reply, more than 100 comments, resolved, or not OCR: skip', () => {
  assert.equal(conversationState(thread()).state, 'skip')
  const long = thread(human())
  long.comments.totalCount = 101
  assert.deepEqual(conversationState(long), { state: 'skip', reason: 'conversation beyond the first 100 comments' })
  assert.equal(conversationState({ ...thread(human()), isResolved: true }).state, 'skip')
  const foreign = thread(human())
  foreign.comments.nodes = [{ ...OCR, body: 'not ocr' }, human()]
  assert.equal(conversationState(foreign).state, 'skip')
})

test('selectConversations returns human-replied OCR threads with the conversation', () => {
  const [c] = selectConversations([thread(human(), other(), bot(1), human('No, see X')), thread()])
  assert.equal(c.state.turn, 2)
  assert.equal(c.reviewedSha, 'R')
  assert.equal(c.finding, 'The finding.')
  assert.deepEqual(c.conversation.map((m) => [m.who, m.turn ?? null]), [['ocr', null], ['human', null], ['bot', 1], ['human', null]])
})

test('a further page of comments: skip', () => {
  const paged = thread(human())
  paged.comments.pageInfo.hasNextPage = true
  assert.equal(conversationState(paged).state, 'skip')
})
