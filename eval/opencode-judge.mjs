// Prototype stage-2 judge: an OpenCode agent (eval/opencode/opencode.json, read-only
// tools) runs in a checkout of the PR head and may follow the code into other files.
// Its answer goes through the same evidence gate as the shipped judge; an "added"
// quote is checked against the file the agent names (evidence_path) at the head and at
// the merge-base.
//
// Eval-only. Needs the dataset repos cloned under eval/data/repos (see eval/README.md)
// and `opencode` logged in to the OpenCode Go provider.

import { execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join, normalize, resolve } from 'node:path'
import { checkEvidence, extractVerdictJson, normalizeVerdict } from '../sweeper/src/verdict.mjs'

const ROOT = resolve('eval/data')
const CONFIG_HOME = join(ROOT, 'oc-home')
const MAX_PATCH_CHARS = 15000

function git(repoDir, ...args) {
  return execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 })
}

function ensureCommit(repoDir, sha) {
  try {
    git(repoDir, 'cat-file', '-e', `${sha}^{commit}`)
  } catch {
    git(repoDir, 'fetch', '-q', 'origin', sha)
  }
}

const worktrees = new Map()
function worktree(repo, sha) {
  const key = `${repo}@${sha}`
  if (!worktrees.has(key)) {
    const repoDir = join(ROOT, 'repos', repo.replace('/', '__'))
    const dir = join(ROOT, 'wt', `${repo.replace('/', '__')}@${sha.slice(0, 12)}`)
    if (!existsSync(dir)) {
      ensureCommit(repoDir, sha)
      git(repoDir, 'worktree', 'add', '-q', '--detach', dir, sha)
    }
    worktrees.set(key, { dir, repoDir })
  }
  return worktrees.get(key)
}

function fileAtCommit(repoDir, sha, path) {
  try {
    ensureCommit(repoDir, sha)
    return git(repoDir, 'show', `${sha}:${path}`)
  } catch {
    return null
  }
}

function message({ finding, path, diffHunk, patch }) {
  const parts = [`Review finding (about file \`${path}\`):\n"""${finding}"""`]
  if (diffHunk) parts.push(`Code the reviewer commented on (diff hunk at review time; the finding is about its last lines):\n"""\n${diffHunk}\n"""`)
  if (patch) {
    const clipped = patch.length > MAX_PATCH_CHARS ? `${patch.slice(0, MAX_PATCH_CHARS)}\n[... diff truncated ...]` : patch
    parts.push(`What this pull request changes in \`${path}\` (merge-base to head):\n"""\n${clipped}\n"""`)
  }
  parts.push(`Does the problem described in the finding still exist in the checked-out code? Start with \`${path}\`.`)
  return parts.join('\n\n')
}

function runAgent(dir, text, timeoutMs, session = null) {
  const args = ['run', '--standalone', '--archived', '--format', 'json', '--agent', 'verdict-judge']
  if (session) args.push('--session', session)
  return new Promise((done, fail) => {
    const child = spawn('opencode', [...args, text], {
      cwd: dir,
      env: { ...process.env, XDG_CONFIG_HOME: CONFIG_HOME },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs)
    child.on('error', (e) => { clearTimeout(timer); fail(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      const events = out.trim().split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
      const texts = events.filter((e) => e.type === 'text').map((e) => e.part.text)
      const tools = events.filter((e) => e.type === 'tool_use').map((e) => `${e.part.tool} ${e.part.state?.input?.path || e.part.state?.input?.pattern || ''}`)
      const tokens = events.filter((e) => e.type === 'step_finish').reduce((s, e) => s + (e.part.tokens?.input || 0) + (e.part.tokens?.output || 0) + (e.part.tokens?.reasoning || 0), 0)
      if (texts.length === 0) return fail(new Error(`opencode produced no answer (exit ${code})`))
      done({ final: texts[texts.length - 1], tools, tokens, session: events[0]?.sessionID ?? null })
    })
  })
}

export function opencodeJudge({ cached, keyOf, timeoutMs = 600000 }) {
  mkdirSync(join(CONFIG_HOME, 'opencode'), { recursive: true })
  cpSync('eval/opencode/opencode.json', join(CONFIG_HOME, 'opencode', 'opencode.json'))
  const agentConfig = readFileSync('eval/opencode/opencode.json', 'utf8')

  return async ({ finding, path, content, diffHunk, patch, loadBase, loadReviewed, repo, sha, mergeBase, reviewedSha }) => {
    const { dir, repoDir } = worktree(repo, sha)
    const text = message({ finding, path, diffHunk, patch })
    const run = await cached(keyOf('opencode', agentConfig, repo, sha, text), async () => {
      const first = await runAgent(dir, text, timeoutMs)
      try {
        extractVerdictJson(first.final)
        return first
      } catch {
        // The agent sometimes ends on prose. Ask once, in the same session, for the JSON.
        if (!first.session) throw new Error('opencode answered without a parseable verdict and no session to follow up')
        const again = await runAgent(dir, 'Reply now with ONLY the JSON object described in your instructions, nothing else.', timeoutMs, first.session)
        return { ...again, tools: [...first.tools, ...again.tools], tokens: first.tokens + again.tokens, followup: true }
      }
    })
    const parsed = extractVerdictJson(run.final)
    const verdict = normalizeVerdict(parsed)
    const evidencePath = typeof parsed.evidence_path === 'string' ? normalize(parsed.evidence_path.replace(/^\.?\//, '')) : path
    verdict.evidence_path = evidencePath
    verdict.tools = run.tools.length
    if (evidencePath !== path) {
      if (isAbsolute(evidencePath) || evidencePath.startsWith('..')) throw new Error(`evidence path escapes the repo: ${evidencePath}`)
      const quoted = fileAtCommit(repoDir, sha, evidencePath)
      if (quoted === null) throw new Error(`evidence file not found at head: ${evidencePath}`)
      await checkEvidence({
        verdict, finding, content: quoted,
        loadBase: async () => (mergeBase ? fileAtCommit(repoDir, mergeBase, evidencePath) : undefined),
        loadReviewed: async () => (reviewedSha ? fileAtCommit(repoDir, reviewedSha, evidencePath) : undefined),
      })
    } else {
      await checkEvidence({ verdict, finding, content, loadBase, loadReviewed })
    }
    return verdict
  }
}
