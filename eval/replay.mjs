// Replay the labeled dataset through the real sweeper and score it.
//
// Each case becomes a one-thread PR behind a fake GitHub (head and merge-base trees
// built from the case's file contents), and runSweep from sweeper/src/sweep.mjs runs
// on it unchanged: the screen, the severity and file-changed gates, the stage-2
// judge and the evidence gate are the code that ships. Only the network is real:
// the Jev screen and the stage-2 LLM.
//
// Responses are cached under eval/data/cache/ by request hash, so re-scoring after a
// change to a gate or the parser is free; a change to a prompt misses the cache and
// calls the model again.
//
// Usage: node eval/replay.mjs [--judge baseline|context|opencode] [--model glm-5.3]
//                             [--no-screen] [--only fixed,still_present,not_fixed]
//                             [--limit N] [--concurrency 4] [--out eval/data/replay-<judge>.json]
// Auth:  ~/.opencodereview/config.json (custom_providers.go), or OCR_LLM_URL/OCR_LLM_TOKEN.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { parseArgs } from 'node:util'
import { runSweep } from '../sweeper/src/sweep.mjs'
import { createLlm } from '../sweeper/src/llm.mjs'
import { createJev } from '../sweeper/src/jev.mjs'
import { judges } from './judges.mjs'

const { values: opts } = parseArgs({
  options: {
    dataset: { type: 'string', default: 'eval/data/dataset.json' },
    judge: { type: 'string', default: 'baseline' },
    model: { type: 'string', default: 'glm-5.3' },
    'no-screen': { type: 'boolean', default: false },
    only: { type: 'string' },
    limit: { type: 'string' },
    concurrency: { type: 'string', default: '4' },
    out: { type: 'string' },
  },
})

function credentials() {
  if (process.env.OCR_LLM_URL && process.env.OCR_LLM_TOKEN) {
    return { url: process.env.OCR_LLM_URL.replace(/\/+$/, ''), token: process.env.OCR_LLM_TOKEN }
  }
  const go = JSON.parse(readFileSync(`${homedir()}/.opencodereview/config.json`, 'utf8')).custom_providers.go
  return { url: go.url.replace(/\/+$/, ''), token: go.api_key }
}

const CACHE = 'eval/data/cache'
mkdirSync(CACHE, { recursive: true })
const keyOf = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
async function cached(key, fn) {
  const file = `${CACHE}/${key}.json`
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'))
  const value = await fn()
  writeFileSync(file, JSON.stringify(value))
  return value
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const { url, token } = credentials()
const llm = createLlm({ url, token, model: opts.model, sleep, session: 'verdict-sweeper-eval', timeoutMs: 300000 })
const complete = (prompt) => cached(keyOf('llm', opts.model, prompt), () => llm(prompt))
const jev = createJev({ url: 'https://opencode.ai/inference/systemone', token, model: 'jev-1.13-free', sleep })
const screenFile = (content, questions) => cached(keyOf('jev', content, questions), () => jev(content, questions))

const judgeFactory = judges[opts.judge]
if (!judgeFactory) throw new Error(`unknown --judge ${opts.judge}; one of ${Object.keys(judges).join(', ')}`)
const judgeImpl = judgeFactory({ complete, cached, keyOf, model: opts.model })

// --- one case -> one fake PR ------------------------------------------------------
function tree(path, content) {
  const entries = new Map()
  if (content !== null) entries.set(path, { path, type: 'blob', mode: '100644', sha: keyOf(content), size: Buffer.byteLength(content) })
  return { entries, complete: true }
}

function fakeGithub(c) {
  const blobs = new Map()
  if (c.head !== null) blobs.set(keyOf(c.head), c.head)
  if (c.base !== null) blobs.set(keyOf(c.base), c.base)
  if (c.reviewed != null) blobs.set(keyOf(c.reviewed), c.reviewed)
  const thread = {
    id: c.id, isResolved: false, path: c.path, originalLine: c.original_line,
    comments: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes: [{ author: { login: 'github-actions' }, body: c.body, diffHunk: c.diff_hunk, originalCommit: c.reviewed_sha ? { oid: 'REVIEWED' } : null }] },
  }
  const resolved = []
  return {
    resolved,
    listThreads: async () => ({ threads: [thread], total: 1 }),
    treeAt: async (sha) => tree(c.path, sha === 'HEAD' ? c.head : sha === 'REVIEWED' ? c.reviewed : c.base),
    fetchBlob: async (sha) => blobs.get(sha),
    compareToHead: async () => ({ mergeBase: 'BASE', patches: new Map([[c.path, c.patch]]) }),
    prHead: async () => 'HEAD',
    resolveThread: async (id) => { resolved.push(id); return true },
  }
}

const cfg = {
  dryRun: false, repo: 'eval/eval', prNumber: 1, headSha: 'HEAD', baseSha: 'BASE',
  maxFileChars: 60000, maxThreads: 25, delayMs: 0, wallBudgetMs: 60 * 60000,
  jevScreenActive: !opts['no-screen'], jevResolveBelow: 0.2, jevPresentAbove: 0.7,
  jevMaxSeverity: 'medium', jevConcurrency: 1, jevPaceMs: 0, jevModel: 'jev-1.13-free',
}

async function replayCase(c) {
  const github = fakeGithub(c)
  const logs = []
  let verdict = null
  const judge = async (args) => {
    try {
      verdict = await judgeImpl({ ...args, repo: c.repo, sha: c.sha, mergeBase: c.merge_base, reviewedSha: c.reviewed_sha })
      return verdict
    } catch (e) {
      verdict = { error: e.message }
      throw e
    }
  }
  const outcome = await runSweep({ cfg, github, judge, screenFile, sleep: async () => {}, log: (m) => logs.push(m) })
  const resolved = github.resolved.length > 0
  const path = outcome.structural_resolved ? 'structural' : outcome.jev_resolved ? 'jev' : resolved ? 'judge' : 'open'
  const reason = verdict?.error ?? (verdict ? `${verdict.verdict}/${verdict.confidence}` : outcome.jev_present ? 'jev_present' : logs.find((l) => l.startsWith('skipped')) || 'n/a')
  return { id: c.id, repo: c.repo, expected: c.expected, resolved, path, reason, evidence: verdict?.evidence ?? null, evidence_kind: verdict?.evidence_kind ?? null, llm_calls: outcome.llm_calls }
}

// --- run ---------------------------------------------------------------------------
const { cases: all } = JSON.parse(readFileSync(opts.dataset, 'utf8'))
const only = opts.only ? new Set(opts.only.split(',')) : null
const cases = all.filter((c) => !only || only.has(c.expected)).slice(0, opts.limit ? Number(opts.limit) : undefined)
const results = []
let next = 0
await Promise.all(Array.from({ length: Number(opts.concurrency) }, async () => {
  while (next < cases.length) {
    const c = cases[next++]
    try {
      results.push(await replayCase(c))
    } catch (e) {
      results.push({ id: c.id, repo: c.repo, expected: c.expected, resolved: false, path: 'error', reason: e.message })
    }
    process.stderr.write(`\r${results.length}/${cases.length}`)
  }
}))
process.stderr.write('\n')

// --- score -------------------------------------------------------------------------
const by = (pred) => results.filter(pred).length
const fixed = by((r) => r.expected === 'fixed')
const caught = by((r) => r.expected === 'fixed' && r.resolved)
const negatives = by((r) => r.expected !== 'fixed')
const falseResolves = results.filter((r) => r.expected !== 'fixed' && r.resolved)
const tallies = (pred) => {
  const t = {}
  for (const r of results.filter(pred)) t[r.reason.replace(/: ".*/s, '').slice(0, 70)] = (t[r.reason.replace(/: ".*/s, '').slice(0, 70)] || 0) + 1
  return Object.fromEntries(Object.entries(t).sort((a, b) => b[1] - a[1]))
}
const report = {
  judge: opts.judge, model: opts.model, screen: !opts['no-screen'], cases: results.length,
  recall: `${caught}/${fixed} (${fixed ? Math.round((100 * caught) / fixed) : 0}%)`,
  false_resolves: `${falseResolves.length}/${negatives}`,
  resolved_by: { jev: by((r) => r.resolved && r.path === 'jev'), judge: by((r) => r.resolved && r.path === 'judge'), structural: by((r) => r.resolved && r.path === 'structural') },
  llm_calls: results.reduce((s, r) => s + (r.llm_calls || 0), 0),
  missed_fixed_because: tallies((r) => r.expected === 'fixed' && !r.resolved),
  false_resolve_cases: falseResolves.map((r) => ({ id: r.id, expected: r.expected, path: r.path, kind: r.evidence_kind, evidence: r.evidence })),
  judge_resolves_by_kind: { added: by((r) => r.resolved && r.path === 'judge' && r.evidence_kind === 'added'), removed: by((r) => r.resolved && r.path === 'judge' && r.evidence_kind === 'removed') },
}
console.log(JSON.stringify(report, null, 2))
const out = opts.out || `eval/data/replay-${opts.judge}${opts['no-screen'] ? '-noscreen' : ''}.json`
writeFileSync(out, JSON.stringify({ report, results }, null, 1))
console.log(`wrote ${out}`)
