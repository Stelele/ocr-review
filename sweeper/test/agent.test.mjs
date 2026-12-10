import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { agentEnv, buildConversationPrompt, runAgent } from '../src/agent.mjs'

const bin = fileURLToPath(new URL('./fixtures/fake-opencode.mjs', import.meta.url))

test('runAgent returns the last text event, session, tools and tokens', async () => {
  const r = await runAgent({ dir: tmpdir(), prompt: 'hi', timeoutMs: 5000, env: agentEnv({ configJson: '{}', apiKey: 'k' }), bin })
  assert.equal(r.session, 'ses_1')
  assert.equal(r.tokens, 16)
  assert.deepEqual(r.tools, ['read a.js'])
  const said = JSON.parse(r.final)
  assert.equal(said.cwd, tmpdir())
  assert.equal(said.noproj, '1')
  assert.deepEqual(said.args.slice(-3), ['--agent', 'verdict-judge', 'hi'])
})

test('runAgent passes --session for a follow-up', async () => {
  const r = await runAgent({ dir: tmpdir(), prompt: 'again', session: 'ses_9', timeoutMs: 5000, env: {}, bin })
  assert.ok(JSON.parse(r.final).args.join(' ').includes('--session ses_9'))
})

test('runAgent rejects when the agent gives no answer', async () => {
  await assert.rejects(runAgent({ dir: tmpdir(), prompt: 'hi', timeoutMs: 5000, env: { FAKE_OPENCODE: 'silent' }, bin }), /no answer/)
})

test('agentEnv disables project config and carries the key and config', () => {
  const env = agentEnv({ configJson: '{"a":1}', apiKey: 'sekret' })
  assert.equal(env.OPENCODE_DISABLE_PROJECT_CONFIG, '1')
  assert.equal(env.OPENCODE_CONFIG_CONTENT, '{"a":1}')
  assert.equal(env.OPENCODE_API_KEY, 'sekret')
})

test('buildConversationPrompt labels every speaker and the turn', () => {
  const p = buildConversationPrompt({
    finding: 'unescaped', path: 'a.js', diffHunk: '@@\n+x', patch: null, turn: 2,
    conversation: [
      { who: 'ocr', body: 'finding body' },
      { who: 'human', body: 'Fixed in abc' },
      { who: 'bot', turn: 1, body: '<!-- ocr-sweeper:turn=1 -->\nNo' },
      { who: 'human', body: 'It is escaped upstream' },
    ],
  })
  assert.match(p, /REVIEWER:\n"""finding body"""/)
  assert.match(p, /HUMAN:\n"""Fixed in abc"""/)
  assert.match(p, /YOU \(turn 1\):\n"""No"""/)
  assert.match(p, /turn 2 of 2/)
  assert.ok(!p.includes('ocr-sweeper:turn'))
})

test('runAgent settles when the child ignores SIGTERM', async () => {
  const stubborn = fileURLToPath(new URL('./fixtures/stubborn-opencode.mjs', import.meta.url))
  await assert.rejects(runAgent({ dir: tmpdir(), prompt: 'hi', timeoutMs: 200, killGraceMs: 300, env: {}, bin: stubborn }), /timed out|no answer/)
})
