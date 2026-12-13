import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runConversations } from '../src/converse.mjs'
import { baseCfg, fakeGithub, ocrThread, repoState } from './fakes.mjs'

const HEAD = { 'a.js': 'function f(input) {\n  const q = escapeRegex(input)\n  return find(q)\n}\n' }
const OLD = { 'a.js': 'function f(input) {\n  return find(input)\n}\n' }
const human = (body) => ({ login: 'gift', body })
const bot = (turn, text = 'Line 2 still passes it raw.') => ({ login: 'github-actions', body: `<!-- ocr-sweeper:turn=${turn} -->\n${text}` })
const thread = (id, replies) => ocrThread({ id, path: 'a.js', finding: 'input reaches find() unescaped', replies })

function setup({ threads, decisions = [], cfg = {}, currentHead } = {}) {
  const github = fakeGithub({ head: repoState(HEAD), base: repoState(OLD), threads, currentHead })
  const calls = []
  const agent = async ({ prompt, session }) => {
    calls.push({ prompt, session })
    const d = decisions[Math.min(calls.length - 1, decisions.length - 1)]
    return { final: typeof d === 'string' ? d : JSON.stringify(d), session: 'ses_1' }
  }
  const run = () => runConversations({
    cfg: baseCfg({ maxConversations: 10, ...cfg }), github, agent,
    sleep: async () => {}, log: () => {}, now: () => 0, startedAt: 0,
  })
  return { github, calls, run }
}

const accept = { decision: 'accept', claim: 'fixed', evidence_path: 'a.js', evidence: 'const q = escapeRegex(input)', reply: 'Verified: input is escaped before find().' }
const pushback = { decision: 'pushback', claim: 'fixed', evidence_path: 'a.js', evidence: 'return find(q)', reply: 'find() still gets the query; is q escaped everywhere?' }

test('a verified fix claim gets a note and is resolved', async () => {
  const { github, run } = setup({ threads: [thread('t1', [human('Fixed in abc1234')])], decisions: [accept] })
  const out = await run()
  assert.deepEqual(github.resolved, ['t1'])
  assert.equal(github.replies.length, 1)
  assert.match(github.replies[0].body, /^<!-- ocr-sweeper:note -->\nVerified: input is escaped before find\(\)\./)
  assert.match(github.replies[0].body, /a\.js:2/)
  assert.equal(out.verified, 1)
})

test('a pushback is posted with the turn marker and a line link; not resolved', async () => {
  const { github, run, calls } = setup({ threads: [thread('t1', [human('Fixed in abc1234')])], decisions: [pushback] })
  const out = await run()
  assert.deepEqual(github.resolved, [])
  assert.match(github.replies[0].body, /^<!-- ocr-sweeper:turn=1 -->\n/)
  assert.match(github.replies[0].body, /a\.js:3/)
  assert.match(calls[0].prompt, /turn 1 of 2/)
  assert.equal(out.pushed_back, 1)
})

test('an accepted decline is resolved with an Accepted note', async () => {
  const decline = { decision: 'accept', claim: 'declined', evidence_path: 'a.js', evidence: 'return find(q)', reply: 'find() only sees escaped input here.' }
  const { github, run } = setup({ threads: [thread('t1', [human('Not an issue, q is escaped')])], decisions: [decline] })
  const out = await run()
  assert.deepEqual(github.resolved, ['t1'])
  assert.match(github.replies[0].body, /\nAccepted: find\(\) only sees/)
  assert.equal(out.accepted, 1)
})

test('settled threads are resolved with no model call', async () => {
  const t = thread('t1', [human('Fixed'), bot(1), human('It is'), bot(2, 'Line 3 still passes q.'), human('Agree to disagree')])
  const { github, run, calls } = setup({ threads: [t], decisions: [accept] })
  const out = await run()
  assert.equal(calls.length, 0)
  assert.deepEqual(github.resolved, ['t1'])
  assert.match(github.replies[0].body, /Leaving this with you — still unverified: Line 3 still passes q\./)
  assert.equal(out.settled, 1)
})

test('waiting, no_claim and unclear do nothing', async () => {
  const { github, run } = setup({
    threads: [thread('w', [human('Fixed'), bot(1)]), thread('n', [human('looking into it')]), thread('u', [human('Fixed')])],
    decisions: [{ decision: 'no_claim' }, { decision: 'unclear' }],
  })
  const out = await run()
  assert.deepEqual(github.resolved, [])
  assert.deepEqual(github.replies, [])
  assert.equal(out.no_claim + out.unclear, 2)
})

test('a quote that is not in the file acts on nothing', async () => {
  const { github, run } = setup({ threads: [thread('t1', [human('Fixed')])], decisions: [{ ...pushback, evidence: 'return sanitize(q)' }] })
  const out = await run()
  assert.deepEqual(github.replies, [])
  assert.equal(out.failures, 1)
})

test('prose first: one follow-up in the same session', async () => {
  const { github, run, calls } = setup({ threads: [thread('t1', [human('Fixed')])], decisions: ['I checked it.', pushback] })
  await run()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].session, 'ses_1')
  assert.equal(github.replies.length, 1)
})

test('dry run and a moved head post and resolve nothing', async () => {
  for (const opts of [{ cfg: { dryRun: true } }, { currentHead: 'NEWER' }]) {
    const { github, run } = setup({ threads: [thread('t1', [human('Fixed')]), thread('t2', [human('x'), bot(1), human('y'), bot(2), human('z')])], decisions: [accept], ...opts })
    await run()
    assert.deepEqual(github.replies, [])
    assert.deepEqual(github.resolved, [])
  }
})

test('more bot turns than the cap: the rest are deferred', async () => {
  const threads = ['a', 'b', 'c'].map((id) => thread(id, [human('Fixed')]))
  const { run, calls } = setup({ threads, decisions: [{ decision: 'unclear' }], cfg: { maxConversations: 2 } })
  const out = await run()
  assert.equal(calls.length, 2)
  assert.equal(out.deferred, 1)
})

test('an accept without a claim acts on nothing', async () => {
  const { github, run } = setup({ threads: [thread('t1', [human('Fixed')])], decisions: [{ ...accept, claim: undefined }] })
  const out = await run()
  assert.deepEqual(github.resolved, [])
  assert.equal(out.failures, 1)
})

test('wall budget spent: the rest are deferred without a model call', async () => {
  const github = fakeGithub({ head: repoState(HEAD), base: repoState(OLD), threads: [thread('a', [human('Fixed')])] })
  let calls = 0
  const out = await runConversations({ cfg: baseCfg({ maxConversations: 10 }), github, agent: async () => { calls++ }, sleep: async () => {}, log: () => {}, now: () => 26 * 60000, startedAt: 0 })
  assert.equal(calls, 0)
  assert.equal(out.deferred, 1)
})

test('a reply-triggered run judges only the thread that holds the reply', async () => {
  const { github, calls, run } = setup({
    threads: [
      ocrThread({ id: 't1', path: 'a.js', finding: 'input reaches find() unescaped', rootId: 100, replies: [human('Fixed in abc1234')] }),
      ocrThread({ id: 't2', path: 'a.js', finding: 'input reaches find() unescaped', rootId: 200, replies: [human('Fixed too')] }),
    ],
    decisions: [accept],
    cfg: { onlyCommentId: 201 },
  })
  const out = await run()
  assert.equal(calls.length, 1)
  assert.deepEqual(github.resolved, ['t2'])
  assert.equal(out.threads, 1)
})

test('a reply-triggered run on a thread it does not own does nothing', async () => {
  const { github, calls, run } = setup({
    threads: [ocrThread({ id: 't1', path: 'a.js', finding: 'x', rootId: 100, replies: [human('Fixed')] })],
    decisions: [accept],
    cfg: { onlyCommentId: 999 },
  })
  const out = await run()
  assert.equal(calls.length, 0)
  assert.deepEqual(github.resolved, [])
  assert.equal(out.threads, 0)
})
