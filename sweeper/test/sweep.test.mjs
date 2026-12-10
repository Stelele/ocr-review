import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runSweep, summary } from '../src/sweep.mjs'
import { judge as realJudge } from '../src/verdict.mjs'
import { repoState, ocrThread, fakeGithub, baseCfg } from './fakes.mjs'

const sleep = async () => {}
const quiet = () => {}

const llmSays = (obj) => async () => ({ choices: [{ message: { content: JSON.stringify(obj) } }] })
const judgeWith = (obj) => (args) => realJudge({ complete: llmSays(obj), ...args })
const noJudge = () => { throw new Error('judge must not be called') }

test('resolves a thread whose file was deleted (complete tree), without a judge call', async () => {
  const gh = fakeGithub({
    head: repoState({}),
    base: repoState({ 'a.js': 'x' }),
    threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'bad' })],
  })
  const o = await runSweep({ cfg: baseCfg(), github: gh, judge: noJudge, sleep, log: quiet })
  assert.deepEqual(gh.resolved, ['t1'])
  assert.equal(o.structural_resolved, 1)
})

test('a deleted path in a truncated tree is unclear, not resolved', async () => {
  const gh = fakeGithub({
    head: repoState({}, { complete: false }),
    base: repoState({}),
    threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'bad' })],
  })
  const o = await runSweep({ cfg: baseCfg(), github: gh, judge: noJudge, sleep, log: quiet })
  assert.deepEqual(gh.resolved, [])
  assert.deepEqual(o.skipped, ['a.js: unclear/cannot_judge'])
})

test('skips resolved, non-OCR and human-replied threads', async () => {
  const foreign = ocrThread({ id: 't2', path: 'a.js', finding: 'x' })
  foreign.comments.nodes[0].author.login = 'someone'
  const gh = fakeGithub({
    head: repoState({}),
    base: repoState({}),
    threads: [
      ocrThread({ id: 't1', path: 'a.js', finding: 'x', resolved: true }),
      foreign,
      ocrThread({ id: 't3', path: 'a.js', finding: 'x', replies: [{ login: 'dev', body: 'Fixed in abc1234' }] }),
    ],
  })
  const o = await runSweep({ cfg: baseCfg(), github: gh, judge: noJudge, sleep, log: quiet })
  assert.equal(o.candidates, 0)
  assert.deepEqual(gh.resolved, [])
})

test('stage 2: fixed/high with evidence that is new code resolves', async () => {
  const gh = fakeGithub({
    head: repoState({ 'a.js': 'const q = escapeRegex(input)\n' }),
    base: repoState({ 'a.js': 'const q = input\n' }),
    threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'input is used unescaped in a regex' })],
  })
  const judge = judgeWith({ verdict: 'fixed', confidence: 'high', evidence: 'const q = escapeRegex(input)' })
  const o = await runSweep({ cfg: baseCfg(), github: gh, judge, sleep, log: quiet })
  assert.deepEqual(gh.resolved, ['t1'])
  assert.equal(o.resolved, 1)
  assert.equal(o.llm_calls, 1)
})

test('stage 2: evidence that already existed at the merge-base is rejected', async () => {
  const gh = fakeGithub({
    head: repoState({ 'a.js': 'const q = escapeRegex(input)\n// new\n' }),
    base: repoState({ 'a.js': 'const q = escapeRegex(input)\n' }),
    threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'regex' })],
  })
  const judge = judgeWith({ verdict: 'fixed', confidence: 'high', evidence: 'const q = escapeRegex(input)' })
  const o = await runSweep({ cfg: baseCfg(), github: gh, judge, sleep, log: quiet })
  assert.deepEqual(gh.resolved, [])
  assert.equal(o.failures, 1)
})

test('stage 2: still_present and fixed/low keep the thread open', async () => {
  for (const v of [
    { verdict: 'still_present', confidence: 'high', evidence: 'x' },
    { verdict: 'fixed', confidence: 'low', evidence: 'whatever' },
  ]) {
    const gh = fakeGithub({
      head: repoState({ 'a.js': 'code()\n' }),
      base: repoState({}),
      threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'bad' })],
    })
    await runSweep({ cfg: baseCfg(), github: gh, judge: judgeWith(v), sleep, log: quiet })
    assert.deepEqual(gh.resolved, [])
  }
})

test('dry run never mutates', async () => {
  const gh = fakeGithub({
    head: repoState({}),
    base: repoState({ 'a.js': 'x' }),
    threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'bad' })],
  })
  const o = await runSweep({ cfg: baseCfg({ dryRun: true }), github: gh, judge: noJudge, sleep, log: quiet })
  assert.deepEqual(gh.resolved, [])
  assert.equal(o.would_resolve, 1)
})

test('a moved PR head defers everything', async () => {
  const gh = fakeGithub({
    head: repoState({}),
    base: repoState({}),
    currentHead: 'NEWER',
    threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'bad' })],
  })
  const o = await runSweep({ cfg: baseCfg(), github: gh, judge: noJudge, sleep, log: quiet })
  assert.deepEqual(gh.resolved, [])
  assert.equal(o.deferred, 1)
})

test('maxThreads caps the run and counts the rest as deferred', async () => {
  const threads = ['t1', 't2', 't3'].map((id) => ocrThread({ id, path: `${id}.js`, finding: 'bad' }))
  const gh = fakeGithub({ head: repoState({}), base: repoState({}), threads })
  const o = await runSweep({ cfg: baseCfg({ maxThreads: 2 }), github: gh, judge: noJudge, sleep, log: quiet })
  assert.deepEqual(gh.resolved, ['t1', 't2'])
  assert.equal(o.deferred, 1)
})

test('wall budget defers the remainder', async () => {
  let t = 0
  const now = () => (t += 10 * 60000)
  const threads = ['t1', 't2', 't3'].map((id) => ocrThread({ id, path: `${id}.js`, finding: 'bad' }))
  const gh = fakeGithub({ head: repoState({}), base: repoState({}), threads })
  const o = await runSweep({ cfg: baseCfg({ wallBudgetMs: 25 * 60000 }), github: gh, judge: noJudge, sleep, log: quiet, now })
  assert.ok(gh.resolved.length < 3)
  assert.equal(o.deferred, 3 - gh.resolved.length)
})

// --- stage 1 --------------------------------------------------------------------
const screenWith = (nouls) => async (_content, questions) => ({
  answers: Object.fromEntries(Object.keys(questions).map((id) => [id, { noul: nouls[id] }])),
  usage: { input_tokens: 10 },
})

test('screen: low noul on a medium finding in a changed file resolves without stage 2', async () => {
  const gh = fakeGithub({
    head: repoState({ 'a.js': 'new()\n' }),
    base: repoState({ 'a.js': 'old()\n' }),
    threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'bad', severity: 'medium' })],
  })
  const o = await runSweep({
    cfg: baseCfg({ jevScreenActive: true }), github: gh, judge: noJudge,
    screenFile: screenWith({ t1: 0.05 }), sleep, log: quiet,
  })
  assert.deepEqual(gh.resolved, ['t1'])
  assert.equal(o.jev_resolved, 1)
  assert.match(summary(o, false), /resolved=1 \(jev=1, glm=0, structural=0\)/)
})

test('screen: high severity escalates to stage 2 even at a low noul', async () => {
  const gh = fakeGithub({
    head: repoState({ 'a.js': 'new()\n' }),
    base: repoState({ 'a.js': 'old()\n' }),
    threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'bad', severity: 'high' })],
  })
  let called = 0
  const judge = (args) => { called++; return judgeWith({ verdict: 'unclear', confidence: 'low', evidence: '' })(args) }
  const o = await runSweep({
    cfg: baseCfg({ jevScreenActive: true }), github: gh, judge,
    screenFile: screenWith({ t1: 0.01 }), sleep, log: quiet,
  })
  assert.equal(called, 1)
  assert.equal(o.jev_escalated, 1)
  assert.deepEqual(gh.resolved, [])
})

test('screen: an unchanged file escalates instead of resolving', async () => {
  const same = repoState({ 'a.js': 'same()\n' })
  const gh = fakeGithub({
    head: same, base: same, reviewed: repoState({ 'a.js': 'reviewed()\n' }),
    threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'bad' })],
  })
  const o = await runSweep({
    cfg: baseCfg({ jevScreenActive: true }), github: gh,
    judge: judgeWith({ verdict: 'still_present', confidence: 'high', evidence: 'same()' }),
    screenFile: screenWith({ t1: 0.01 }), sleep, log: quiet,
  })
  assert.equal(o.jev_escalated, 1)
  assert.deepEqual(gh.resolved, [])
})

test('screen: high noul keeps the thread open without stage 2', async () => {
  const gh = fakeGithub({
    head: repoState({ 'a.js': 'x()\n' }),
    base: repoState({}),
    threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'bad' })],
  })
  const o = await runSweep({
    cfg: baseCfg({ jevScreenActive: true }), github: gh, judge: noJudge,
    screenFile: screenWith({ t1: 0.95 }), sleep, log: quiet,
  })
  assert.equal(o.jev_present, 1)
  assert.equal(o.llm_calls, 0)
})

test('screen: a failed batch falls through to stage 2', async () => {
  const gh = fakeGithub({
    head: repoState({ 'a.js': 'x()\n' }),
    base: repoState({}),
    threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'bad' })],
  })
  const o = await runSweep({
    cfg: baseCfg({ jevScreenActive: true }), github: gh,
    judge: judgeWith({ verdict: 'unclear', confidence: 'low', evidence: '' }),
    screenFile: async () => { throw new Error('jev HTTP 503') }, sleep, log: quiet,
  })
  assert.equal(o.failures, 1)
  assert.equal(o.llm_calls, 1)
})

// --- the reviewed commit ----------------------------------------------------------
test('a file unchanged since the reviewed commit is skipped without any model call', async () => {
  const same = repoState({ 'a.js': 'flagged()\n' })
  const gh = fakeGithub({ head: same, base: repoState({}), reviewed: same, threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'bad' })] })
  const o = await runSweep({
    cfg: baseCfg({ jevScreenActive: true }), github: gh, judge: noJudge,
    screenFile: screenWith({ t1: 0.01 }), sleep, log: quiet,
  })
  assert.equal(o.unchanged_since_review, 1)
  assert.equal(o.llm_calls, 0)
  assert.deepEqual(gh.resolved, [])
})

test('screen: "present" on a file changed since the review escalates to stage 2', async () => {
  const gh = fakeGithub({
    head: repoState({ 'a.js': 'const q = escapeRegex(input)\n' }),
    base: repoState({}),
    reviewed: repoState({ 'a.js': 'const q = input\n' }),
    threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'input is used unescaped' })],
  })
  const o = await runSweep({
    cfg: baseCfg({ jevScreenActive: true }), github: gh,
    judge: judgeWith({ verdict: 'fixed', confidence: 'high', evidence: 'const q = escapeRegex(input)' }),
    screenFile: screenWith({ t1: 0.9 }), sleep, log: quiet,
  })
  assert.equal(o.jev_present_escalated, 1)
  assert.deepEqual(gh.resolved, ['t1'])
})

test('stage 2: a fix that implements the finding\'s own suggestion resolves', async () => {
  const gh = fakeGithub({
    head: repoState({ 'a.js': 'const q = escapeRegex(input)\n' }),
    base: repoState({}),
    reviewed: repoState({ 'a.js': 'const q = input\n' }),
    threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'Use `const q = escapeRegex(input)` instead.' })],
  })
  await runSweep({
    cfg: baseCfg(), github: gh,
    judge: judgeWith({ verdict: 'fixed', confidence: 'high', evidence: 'const q = escapeRegex(input)' }),
    sleep, log: quiet,
  })
  assert.deepEqual(gh.resolved, ['t1'])
})

test('stage 2: quoting code that was already there at review time is rejected', async () => {
  const gh = fakeGithub({
    head: repoState({ 'a.js': 'const q = input // still\nother()\n' }),
    base: repoState({}),
    reviewed: repoState({ 'a.js': 'const q = input // still\n' }),
    threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'input is used unescaped' })],
  })
  const o = await runSweep({
    cfg: baseCfg(), github: gh,
    judge: judgeWith({ verdict: 'fixed', confidence: 'high', evidence: 'const q = input // still' }),
    sleep, log: quiet,
  })
  assert.deepEqual(gh.resolved, [])
  assert.equal(o.failures, 1)
})
