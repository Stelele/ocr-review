import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyReply } from './labels.mjs'

test('fixed with a sha', () => {
  assert.deepEqual(classifyReply(['Fixed in e529d1d. Each close now runs under its own savepoint.']), { kind: 'fixed_sha', shas: ['e529d1d'] })
  assert.deepEqual(classifyReply(['Adopted in aa7875e: cleanup failures now go to frappe.log_error']), { kind: 'fixed_sha', shas: ['aa7875e'] })
})

test('a later fix wins over an earlier decline', () => {
  const r = classifyReply(['Real concern, but not the right vehicle.', 'Owner confirmed fixing it. Commit 69a2b19 on this PR derives totals.'])
  assert.deepEqual(r, { kind: 'fixed_sha', shas: ['69a2b19'] })
})

test('fixed without a sha', () => {
  assert.equal(classifyReply(['**Fixed.** If the re-read finds nothing, it retries.']).kind, 'fixed_nosha')
  assert.equal(classifyReply(['Fixed — the dev compose now demands the key.']).kind, 'fixed_nosha')
})

test('declined in its several wordings', () => {
  for (const r of ['**No change.** Amendments do not use a naming series.', 'Declined. The workflow has a single job.',
    "Doesn't apply. The middleware maps it to 400.", 'False positive - verified against ERPNext v16 source.',
    'Acknowledged, deferred. secrets: inherit is the standard.', 'Intended, documented design.']) {
    assert.equal(classifyReply([r]).kind, 'declined', r)
  }
})

test('no reply, attachments and unrecognised replies', () => {
  assert.equal(classifyReply([]).kind, 'none')
  assert.equal(classifyReply(['@3.txt']).kind, 'unknown')
  assert.equal(classifyReply(['Thanks, looking into it']).kind, 'unknown')
})

test('a decline that cites a commit is still a decline', () => {
  assert.equal(classifyReply(['Declined, see commit abc1234 for context.']).kind, 'declined')
})
