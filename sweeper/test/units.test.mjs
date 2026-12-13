import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loadConfig, isOpencodeHost } from '../src/config.mjs'
import { classifyThread, severityOf, cleanFinding } from '../src/threads.mjs'
import { headFile, UNCLEAR } from '../src/files.mjs'
import { extractVerdictJson, checkEvidence, normalizeVerdict, messageText } from '../src/verdict.mjs'
import { bandOf, readAnswers } from '../src/jev.mjs'
import { ocrThread } from './fakes.mjs'

const ENV = {
  OCR_REPOSITORY: 'o/r', OCR_PR_NUMBER: '3', OCR_HEAD_SHA: 'h', OCR_BASE_SHA: 'b', GITHUB_TOKEN: 't',
  OCR_LLM_URL: 'https://opencode.ai/inference/go/openai/v1/', OCR_LLM_TOKEN: 'k', OCR_LLM_MODEL: 'm',
}

// --- config ---------------------------------------------------------------------
test('config: defaults, trailing slash trimmed, screen active on an opencode host', () => {
  const { cfg, errors } = loadConfig(ENV)
  assert.deepEqual(errors, [])
  assert.equal(cfg.llmUrl, 'https://opencode.ai/inference/go/openai/v1')
  assert.equal(cfg.maxThreads, 25)
  assert.equal(cfg.jevScreenActive, true)
})

test('config: bad numbers fall back with a note', () => {
  const { cfg, notes } = loadConfig({ ...ENV, VERDICT_MAX_THREADS: 'lots', VERDICT_JEV_RESOLVE_BELOW: '3' })
  assert.equal(cfg.maxThreads, 25)
  assert.equal(cfg.jevResolveBelow, 0.2)
  assert.ok(notes.some((n) => n.includes('VERDICT_MAX_THREADS')))
})

test('config: screen off for a non-opencode provider unless JEV_TOKEN is explicit', () => {
  const other = { ...ENV, OCR_LLM_URL: 'https://api.example.com/v1' }
  assert.equal(loadConfig(other).cfg.jevScreenActive, false)
  assert.equal(loadConfig({ ...other, JEV_TOKEN: 'j' }).cfg.jevScreenActive, true)
  assert.equal(loadConfig({ ...ENV, VERDICT_JEV_SCREEN: 'off' }).cfg.jevScreenActive, false)
})

test('config: missing secrets are fatal', () => {
  assert.ok(loadConfig({ ...ENV, OCR_LLM_TOKEN: '' }).errors.length > 0)
  assert.ok(loadConfig({ ...ENV, GITHUB_TOKEN: '' }).errors.length > 0)
})

test('isOpencodeHost is an exact host check', () => {
  assert.equal(isOpencodeHost('https://opencode.ai/x'), true)
  assert.equal(isOpencodeHost('https://api.opencode.ai/x'), true)
  assert.equal(isOpencodeHost('https://opencode.ai.evil.com/x'), false)
  assert.equal(isOpencodeHost('not a url'), false)
})

// --- threads --------------------------------------------------------------------
test('severity comes from the first badge line only', () => {
  assert.equal(severityOf('![bug · critical](https://img.shields.io/badge/bug-critical-red)\ntext'), 'critical')
  assert.equal(severityOf('prose\n  quoted ![x](https://img.shields.io/badge/a-low-green)'), 'unknown')
})

test('cleanFinding strips markers and badges', () => {
  assert.equal(cleanFinding('<!-- ocr-1 -->\n![b](https://img.shields.io/badge/b-low-green)\n\nThe finding.'), 'The finding.')
})

test('classifyThread: bot reply is fine, human reply or overflow is not', () => {
  assert.ok(classifyThread(ocrThread({ id: 'a', path: 'p', finding: 'f', replies: [{ login: 'x[bot]', body: 'ok' }] })).candidate)
  assert.equal(classifyThread(ocrThread({ id: 'a', path: 'p', finding: 'f', replies: [{ login: 'dev', body: 'no' }] })).skip, 'human_replied')
  const overflow = ocrThread({ id: 'a', path: 'p', finding: 'f' })
  overflow.comments.totalCount = 101
  assert.equal(classifyThread(overflow).skip, 'human_replied')
  const notAnchored = ocrThread({ id: 'a', path: 'p', finding: 'f' })
  notAnchored.comments.nodes[0].body = 'text <!-- ocr-1 -->'
  assert.equal(classifyThread(notAnchored).skip, 'not_ocr')
})

test('classifyThread carries the diff hunk for the judge', () => {
  const c = classifyThread(ocrThread({ id: 'a', path: 'p', finding: 'f' })).candidate
  assert.match(c.diffHunk, /flagged/)
})

// --- files ----------------------------------------------------------------------
test('headFile: deletion, truncation, symlink, oversize, generated', () => {
  const opts = { maxFileChars: 10 }
  const tree = (entries, complete = true) => ({ entries: new Map(entries.map((e) => [e.path, e])), complete })
  assert.equal(headFile(tree([]), 'a', opts), null)
  assert.equal(headFile(tree([], false), 'a', opts), UNCLEAR)
  assert.equal(headFile(tree([{ path: 'a', type: 'blob', mode: '120000', sha: 's' }]), 'a', opts), UNCLEAR)
  assert.equal(headFile(tree([{ path: 'a', type: 'blob', mode: '100644', sha: 's', size: 41 }]), 'a', opts), UNCLEAR)
  assert.equal(headFile(tree([{ path: 'package-lock.json', type: 'blob', mode: '100644', sha: 's', size: 1 }]), 'package-lock.json', opts), UNCLEAR)
  assert.deepEqual(headFile(tree([{ path: 'a', type: 'blob', mode: '100644', sha: 's', size: 5 }]), 'a', opts), { sha: 's', size: 5 })
})

// --- verdict parsing ------------------------------------------------------------
test('extractVerdictJson prefers the most complete, then the last, object', () => {
  const text = 'thinking {"verdict":"fixed"} ... final {"verdict":"still_present","confidence":"high","evidence":"x"}'
  assert.equal(extractVerdictJson(text).verdict, 'still_present')
  const fenced = 'Schema: {"verdict": "fixed" | ...}\n```json\n{"verdict":"unclear","confidence":"low","evidence":"e"}\n```'
  assert.equal(extractVerdictJson(fenced).verdict, 'unclear')
  assert.throws(() => extractVerdictJson('no json here'))
})

test('messageText joins array content parts', () => {
  assert.equal(messageText({ choices: [{ message: { content: [{ text: 'a' }, { text: 'b' }] } }] }), 'ab')
})

test('normalizeVerdict rejects out-of-range values', () => {
  assert.throws(() => normalizeVerdict({ verdict: 'fixed', confidence: 'medium' }))
  assert.deepEqual(normalizeVerdict({ verdict: 'fixed', confidence: ' HIGH ', evidence: ' e ' }), { verdict: 'fixed', confidence: 'high', evidence: 'e' })
})

// --- evidence gate --------------------------------------------------------------
const HEAD = 'function f(input) {\n  const q = escapeRegex(input)\n  return find(q)\n}\n'
const fixed = (evidence) => ({ verdict: 'fixed', confidence: 'high', evidence })
const gate = (evidence, { base = null, finding = 'unescaped input in regex' } = {}) =>
  checkEvidence({ verdict: fixed(evidence), finding, content: HEAD, loadBase: async () => base })

test('gate: passes a verbatim new-code quote', async () => {
  await gate('const q = escapeRegex(input)')
})

test('gate: elided quotes pass only if every segment is real', async () => {
  await gate('const q = escapeRegex(input) ... return find(q)')
  await assert.rejects(gate('const q = escapeRegex(input) ... return sanitize(q)'), /not found/)
})

test('gate: rejects short, missing, finding-copied and pre-existing quotes', async () => {
  await assert.rejects(gate('find(q)'), /too short/)
  await assert.rejects(gate(''), /without evidence/)
  await assert.rejects(gate('const q = escapeRegex(input)', { finding: 'use const q = escapeRegex(input) here' }), /copied from the finding/)
  await assert.rejects(gate('const q = escapeRegex(input)', { base: HEAD }), /merge-base/)
  await assert.rejects(gate('const q = escapeRegex(input)', { base: UNCLEAR }), /unreadable/)
})

test('gate: whitespace differences in a quote are forgiven, other characters are not', async () => {
  await gate('const q =\n    escapeRegex(input)')
  await assert.rejects(gate('const q = escapeRegex(input);'), /not found/)
})

test('normalizeVerdict keeps only verdict, confidence and evidence', () => {
  assert.deepEqual(normalizeVerdict({ verdict: 'fixed', confidence: 'high', evidence: 'e', evidence_kind: 'removed' }), { verdict: 'fixed', confidence: 'high', evidence: 'e' })
})

test('buildPrompt includes the hunk and the patch only when given', async () => {
  const { buildPrompt } = await import('../src/verdict.mjs')
  const bare = buildPrompt({ finding: 'f', path: 'p', content: 'c' }).user
  assert.ok(!bare.includes('COMMENTED ON') && !bare.includes('unified diff'))
  const full = buildPrompt({ finding: 'f', path: 'p', content: 'c', diffHunk: 'H', patch: 'x'.repeat(20000) }).user
  assert.ok(full.includes('COMMENTED ON') && full.includes('[... diff truncated ...]'))
})

test('gate: only fixed/high is gated', async () => {
  await checkEvidence({ verdict: { verdict: 'still_present', confidence: 'high', evidence: '' }, finding: '', content: '', loadBase: async () => null })
})

// --- jev ------------------------------------------------------------------------
test('bandOf and readAnswers isolate bad answers', () => {
  const t = { resolveBelow: 0.2, presentAbove: 0.7 }
  assert.equal(bandOf(0.1, t), 'resolve')
  assert.equal(bandOf(0.5, t), 'uncertain')
  assert.equal(bandOf(0.9, t), 'present')
  const { screened, bad } = readAnswers({ answers: { a: { noul: 0.1 }, b: { noul: 'x' } } }, [{ id: 'a' }, { id: 'b' }, { id: 'c' }], t)
  assert.equal(screened.get('a').band, 'resolve')
  assert.deepEqual(bad.map((c) => c.id), ['b', 'c'])
})

test('extractVerdictJson accepts raw tabs and newlines inside the evidence string', () => {
  const raw = '{"verdict": "fixed", "confidence": "high", "evidence": "\ttry:\n\t\tx = float(a)"}'
  assert.equal(extractVerdictJson(raw).evidence, '\ttry:\n\t\tx = float(a)')
})

test('extractVerdictJson handles evidence that contains braces, after reasoning', () => {
  const text = 'I checked {the loop}.\n{"verdict": "fixed", "confidence": "high", "evidence": "return {\\"ok\\": False}"}'
  assert.equal(extractVerdictJson(text).evidence, 'return {"ok": False}')
})

test('jev client retries a network error, then succeeds', async () => {
  const { createJev } = await import('../src/jev.mjs')
  let calls = 0
  const fetchImpl = async () => {
    if (++calls === 1) throw new Error('ECONNRESET')
    return { ok: true, status: 200, json: async () => ({ answers: {} }) }
  }
  const screen = createJev({ url: 'u', token: 't', model: 'm', fetchImpl, sleep: async () => {} })
  assert.deepEqual(await screen('code', {}), { answers: {} })
  assert.equal(calls, 2)
})

test('config: conversations on by default with an opencode key, cap 10, opt-out', () => {
  const { cfg } = loadConfig(ENV)
  assert.equal(cfg.conversationsActive, true)
  assert.equal(cfg.maxConversations, 10)
  assert.equal(loadConfig({ ...ENV, VERDICT_CONVERSATIONS: 'false' }).cfg.conversationsActive, false)
  assert.equal(loadConfig({ ...ENV, VERDICT_MAX_CONVERSATIONS: '3' }).cfg.maxConversations, 3)
})

test('config: conversations never send the key to a non-opencode provider', () => {
  const r = loadConfig({ ...ENV, OCR_LLM_URL: 'https://api.example.com/v1' })
  assert.equal(r.cfg.conversationsActive, false)
  assert.ok(r.notes.some((n) => /conversation pass disabled/.test(n)))
})

test('github.replyToThread posts a thread reply through GraphQL', async () => {
  const { createGithub } = await import('../src/github.mjs')
  const seen = []
  const fetchImpl = async (url, init) => {
    seen.push(JSON.parse(init.body))
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ data: { addPullRequestReviewThreadReply: { comment: { id: 'c1' } } } }) }
  }
  const gh = createGithub({ token: 't', repo: 'o/r', fetchImpl, sleep: async () => {}, log: () => {} })
  await gh.replyToThread('T1', 'hello')
  assert.match(seen[0].query, /addPullRequestReviewThreadReply/)
  assert.deepEqual(seen[0].variables, { id: 'T1', body: 'hello' })
})

test('config: VERDICT_ONLY_COMMENT scopes the run to one thread; junk is ignored with a note', () => {
  const env = { OCR_REPOSITORY: 'o/r', OCR_PR_NUMBER: '1', OCR_HEAD_SHA: 'h', GITHUB_TOKEN: 't', OCR_LLM_URL: 'https://opencode.ai/zen/go/v1', OCR_LLM_TOKEN: 'k', OCR_LLM_MODEL: 'm' }
  assert.equal(loadConfig(env).cfg.onlyCommentId, null)
  assert.equal(loadConfig({ ...env, VERDICT_ONLY_COMMENT: '4899101453' }).cfg.onlyCommentId, 4899101453)
  const junk = loadConfig({ ...env, VERDICT_ONLY_COMMENT: 'abc' })
  assert.equal(junk.cfg.onlyCommentId, null)
  assert.ok(junk.notes.some((n) => n.includes('VERDICT_ONLY_COMMENT')))
})
