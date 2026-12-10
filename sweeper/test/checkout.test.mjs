import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkoutHead } from '../src/checkout.mjs'

const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim()

test('checkoutHead fetches one commit into a temp dir without storing the auth header; cleanup removes it', async () => {
  const src = mkdtempSync(join(tmpdir(), 'src-'))
  git(src, 'init', '-q')
  writeFileSync(join(src, 'a.js'), 'one\n'); git(src, 'add', '.'); git(src, 'commit', '-qm', '1')
  const first = git(src, 'rev-parse', 'HEAD')
  writeFileSync(join(src, 'a.js'), 'two\n'); git(src, 'commit', '-qam', '2')
  git(src, 'config', 'uploadpack.allowAnySHA1InWant', 'true')

  const co = await checkoutHead({ url: `file://${src}`, sha: first, authHeader: 'AUTHORIZATION: basic c2VrcmV0' })
  assert.equal(readFileSync(join(co.dir, 'a.js'), 'utf8'), 'one\n')
  assert.ok(!readFileSync(join(co.dir, '.git', 'config'), 'utf8').includes('c2VrcmV0'))
  co.cleanup()
  assert.equal(existsSync(co.dir), false)
})

test('checkoutHead rejects a sha that does not exist', async () => {
  const src = mkdtempSync(join(tmpdir(), 'src-'))
  git(src, 'init', '-q')
  writeFileSync(join(src, 'a.js'), 'x\n'); git(src, 'add', '.'); git(src, 'commit', '-qm', '1')
  await assert.rejects(checkoutHead({ url: `file://${src}`, sha: 'f'.repeat(40) }), /could not fetch/)
})
