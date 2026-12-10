// A throwaway checkout of one commit for the conversation agent to read. Shallow, in a
// temp dir, removed by cleanup(). The auth header is passed per command (-c), never
// written to .git/config, so nothing the agent can read holds the token.

import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export async function checkoutHead({ url, sha, authHeader = null, parent = process.env.RUNNER_TEMP || tmpdir() }) {
  const dir = mkdtempSync(join(parent, 'ocr-head-'))
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  const git = (...args) => run('git', ['-C', dir, ...args], { maxBuffer: 16 << 20 })
  try {
    await git('init', '-q')
    const auth = authHeader ? ['-c', `http.extraheader=${authHeader}`] : []
    await git(...auth, 'fetch', '-q', '--depth=1', '--no-tags', url, sha)
    await git('-c', 'advice.detachedHead=false', 'checkout', '-q', 'FETCH_HEAD')
  } catch (e) {
    cleanup()
    throw new Error(`could not fetch ${sha.slice(0, 7)} for the agent: ${String(e.stderr || e.message).trim().slice(0, 200)}`)
  }
  return { dir, cleanup }
}

// GitHub's git endpoint takes the workflow token as basic auth.
export function githubAuthHeader(token) {
  return `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`
}
