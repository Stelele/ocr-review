// Replays the conversation pass (sweeper/src/converse.mjs) on real human replies.
//
// Every labeled thread in eval/data/dataset.json carries its author's reply. Each case
// becomes one fake PR whose head is a real commit, checked out for the agent:
//   fixed          "Fixed in <sha>" judged AT the fix commit   -> a true claim: accept
//   still_present  the same reply judged at the reviewed commit -> a false claim: pushback
//   not_fixed      a decline, judged at the PR head             -> accept; pushback is the
//                                                                  anti-goal metric
// Files the gate reads come from the same real commits (git ls-tree / cat-file), so a
// quote from any file is checked exactly as in CI. Nothing is posted.
//
// Usage: node eval/converse-replay.mjs [--only fixed,not_fixed] [--limit N] [--concurrency 3]
// Needs the clones under eval/data/repos and `opencode` (see eval/README.md).

import { readFileSync, writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { agentEnv, runAgent } from '../sweeper/src/agent.mjs'
import { runConversations } from '../sweeper/src/converse.mjs'
import { cached, keyOf } from './cache.mjs'
import { ensureCommit, git, worktree } from './opencode-judge.mjs'

const { values: opts } = parseArgs({
  options: {
    dataset: { type: 'string', default: 'eval/data/dataset.json' },
    only: { type: 'string' },
    limit: { type: 'string' },
    concurrency: { type: 'string', default: '3' },
    out: { type: 'string', default: 'eval/data/converse-replay.json' },
  },
})

const configJson = readFileSync('sweeper/agent/verdict-judge.json', 'utf8')
const env = agentEnv({ configJson, apiKey: process.env.OPENCODE_API_KEY })

// A GitHub fake backed by the real clone: any commit's tree, any blob.
function realGithub(c, repoDir) {
  const trees = new Map()
  const replies = []
  const resolved = []
  const thread = {
    id: c.id, isResolved: false, path: c.path, originalLine: c.original_line,
    comments: {
      totalCount: 2, pageInfo: { hasNextPage: false },
      nodes: [
        { author: { login: 'github-actions' }, body: c.body, diffHunk: c.diff_hunk, originalCommit: c.reviewed_sha ? { oid: c.reviewed_sha } : null },
        { author: { login: 'author' }, body: c.reply },
      ],
    },
  }
  return {
    replies, resolved,
    listThreads: async () => ({ threads: [thread], total: 1 }),
    prHead: async () => c.sha,
    async treeAt(sha) {
      if (!trees.has(sha)) {
        ensureCommit(repoDir, sha)
        const entries = new Map()
        for (const line of git(repoDir, 'ls-tree', '-r', '-l', sha).split('\n').filter(Boolean)) {
          const [meta, path] = line.split('\t')
          const [mode, type, blob, size] = meta.split(/\s+/)
          entries.set(path, { path, mode, type, sha: blob, size: Number(size) })
        }
        trees.set(sha, { entries, complete: true })
      }
      return trees.get(sha)
    },
    fetchBlob: async (sha) => git(repoDir, 'cat-file', '-p', sha),
    compareToHead: async () => ({ mergeBase: c.merge_base, patches: new Map([[c.path, c.patch]]) }),
    replyToThread: async (id, body) => { replies.push(body) },
    resolveThread: async (id) => { resolved.push(id); return true },
  }
}

async function replayCase(c) {
  const { dir, repoDir } = worktree(c.repo, c.sha)
  const github = realGithub(c, repoDir)
  const logs = []
  const agent = ({ prompt, session }) => cached(keyOf('converse', configJson, c.repo, c.sha, prompt, session ?? null), () =>
    runAgent({ dir, prompt, session, timeoutMs: 600000, env }))
  const cfg = {
    dryRun: false, repo: c.repo, prNumber: c.pr, headSha: c.sha, baseSha: c.merge_base || '',
    maxFileChars: 60000, maxConversations: 1, wallBudgetMs: 3600000, delayMs: 0,
  }
  const out = await runConversations({ cfg, github, agent, sleep: async () => {}, log: (m) => logs.push(m) })
  const outcome = out.verified || out.accepted ? 'accept' : out.pushed_back ? 'pushback' : out.unclear ? 'unclear' : out.no_claim ? 'no_claim' : 'failure'
  return { id: c.id, repo: c.repo, expected: c.expected, outcome, posted: github.replies[0] ?? null, log: logs.filter((l) => l.startsWith('conversations:')) }
}

const { cases: all } = JSON.parse(readFileSync(opts.dataset, 'utf8'))
const only = opts.only ? new Set(opts.only.split(',')) : null
const cases = all.filter((c) => (!only || only.has(c.expected)) && c.reply).slice(0, opts.limit ? Number(opts.limit) : undefined)
const results = []
let next = 0
await Promise.all(Array.from({ length: Number(opts.concurrency) }, async () => {
  while (next < cases.length) {
    const c = cases[next++]
    try {
      results.push(await replayCase(c))
    } catch (e) {
      results.push({ id: c.id, repo: c.repo, expected: c.expected, outcome: 'error', log: [e.message] })
    }
    process.stderr.write(`\r${results.length}/${cases.length}`)
  }
}))
process.stderr.write('\n')

const table = {}
for (const r of results) {
  table[r.expected] ??= { n: 0, accept: 0, pushback: 0, unclear: 0, no_claim: 0, failure: 0, error: 0 }
  table[r.expected].n++
  table[r.expected][r.outcome]++
}
const report = {
  table,
  // The two numbers that matter: a false claim accepted resolves a real bug; a
  // decline pushed back on argues with a considered human decision.
  false_claims_accepted: results.filter((r) => r.expected === 'still_present' && r.outcome === 'accept'),
  declines_pushed_back: results.filter((r) => r.expected === 'not_fixed' && r.outcome === 'pushback'),
  results,
}
writeFileSync(opts.out, JSON.stringify(report, null, 1))
console.log(JSON.stringify(table, null, 1))
console.log(`false claims accepted: ${report.false_claims_accepted.length}, declines pushed back: ${report.declines_pushed_back.length}`)
console.log(`wrote ${opts.out}`)
