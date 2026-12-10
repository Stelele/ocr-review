import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseDecision, gateDecision, lineOf, formatReply, formatResolveNote } from '../src/decision.mjs'

const FILES = {
  'a.js': 'function f(input) {\n  const q = escapeRegex(input)\n  return find(q)\n}\n',
  'mw.cs': 'app.UseMiddleware<GlobalExceptionMiddleware>(); // maps ArgumentException to 400\n',
}
const readHead = async (p) => FILES[p] ?? null
const none = async () => null
const d = (over) => ({ decision: 'pushback', claim: 'fixed', evidencePath: 'a.js', evidence: 'return find(q)  ', reply: 'r', ...over })
const gate = (over, extra = {}) => gateDecision({ d: d(over), finding: 'unescaped input', readHead, loadBase: none, loadReviewed: none, ...extra })

test('gate: paths outside the repo and missing files are rejected', async () => {
  await assert.rejects(gate({ evidencePath: '/etc/passwd' }), /escapes the repo/)
  await assert.rejects(gate({ evidencePath: '../x/a.js' }), /escapes the repo/)
  await assert.rejects(gate({ evidencePath: 'nope.js' }), /not found at head/)
})

test('gate: the quote must be in the named file and long enough', async () => {
  await assert.rejects(gate({ evidence: 'return sanitize(q)' }), /not found in a\.js/)
  await assert.rejects(gate({ evidence: 'find(q)' }), /too short/)
})

test('gate: pushback and accepted declines need only a real quote; returns path and line', async () => {
  assert.deepEqual(await gate({}), { path: 'a.js', line: 3 })
  assert.deepEqual(await gate({ decision: 'accept', claim: 'declined', evidencePath: 'mw.cs', evidence: 'app.UseMiddleware<GlobalExceptionMiddleware>();' }), { path: 'mw.cs', line: 1 })
})

test('gate: an accepted fix also passes the evidence gate', async () => {
  const reviewed = async () => 'function f(input) {\n  const q = escapeRegex(input)\n}\n'
  await assert.rejects(
    gate({ decision: 'accept', claim: 'fixed', evidence: 'const q = escapeRegex(input)' }, { loadReviewed: reviewed }),
    /already in the reviewed code/,
  )
  assert.deepEqual(await gate({ decision: 'accept', claim: 'fixed', evidence: 'const q = escapeRegex(input)' }), { path: 'a.js', line: 2 })
})

test('lineOf finds the first line of a whitespace-insensitive match', () => {
  assert.equal(lineOf(FILES['a.js'], 'const q =\n escapeRegex(input) return find(q)'), 2)
})

test('formatReply: marker first, no other HTML comments, mentions neutralised, capped', () => {
  const out = formatReply({ turn: 2, text: 'See <!-- ocr-sweeper:turn=1 --> and @gift ' + 'x'.repeat(3000), link: 'a.js:3' })
  assert.ok(out.startsWith('<!-- ocr-sweeper:turn=2 -->\n'))
  assert.equal(out.match(/<!--/g).length, 1)
  assert.ok(out.includes('`@gift`'))
  assert.ok(out.endsWith('a.js:3'))
  assert.ok(out.length <= 1500)
})

test('formatResolveNote: note marker and wording per kind', () => {
  assert.ok(formatResolveNote({ kind: 'verified', text: 'escaped', link: 'a.js:2' }).startsWith('<!-- ocr-sweeper:note -->\nVerified: escaped'))
  assert.match(formatResolveNote({ kind: 'accepted', text: 'mapped to 400', link: 'mw.cs:1' }), /\nAccepted: mapped to 400/)
  assert.match(formatResolveNote({ kind: 'settled', text: 'line 3 still unescaped' }), /\nLeaving this with you — still unverified: line 3 still unescaped/)
})

test('parseDecision: prose first, raw tabs in the quote, later object wins', () => {
  const text = 'Looked at it {"decision":"unclear"}.\n{"decision": "pushback", "claim": "fixed", "evidence_path": "a.js", "evidence": "\treturn find(q)", "reply": "Not yet."}'
  assert.deepEqual(parseDecision(text), { decision: 'pushback', claim: 'fixed', evidencePath: 'a.js', evidence: '\treturn find(q)', reply: 'Not yet.' })
  assert.throws(() => parseDecision('no json'), /no parseable decision/)
})

test('parseDecision: a regex quote with an invalid JSON escape keeps its backslash', () => {
  const text = '{"decision": "accept", "claim": "fixed", "evidence_path": "a.js", "evidence": "x.replace(/[.*+?^${}()|[\\]\\\\]/g, \\"\\\\$&\\")", "reply": "ok"}'
  assert.equal(parseDecision(text).evidence, 'x.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")')
})

test('parseDecision: a stray backslash before a raw newline', () => {
  assert.equal(parseDecision('{"decision": "pushback", "evidence": "a \\\n b"}').evidence, 'a \\\n b')
})

test('lineOf: a quote that starts mid-line gives that line, not 0', () => {
  assert.equal(lineOf(FILES['a.js'], 'escapeRegex(input)\n  return find(q)'), 2)
})
