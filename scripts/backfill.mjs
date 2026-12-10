// One-off backfill: run the verdict sweeper over merged PRs whose OCR threads were
// left open (PRs that merged before the sweeper existed, or whose fixes the old
// screen missed). The sweeper only runs on a push, and merged PRs never get one.
//
// DRY RUN BY DEFAULT: nothing is resolved without --apply. With --apply, threads are
// resolved as YOU (the gh CLI's identity), not as the review bot.
//
// Usage: node scripts/backfill.mjs [--days 30] [--author @me] [--apply] [--pr owner/repo#N] [--budget-min 20]
// Auth:  gh auth token; model credentials as for eval/replay.mjs
//        (~/.opencodereview/config.json custom_providers.go, or OCR_LLM_URL/TOKEN/MODEL).
// Output: eval/data/backfill-<dry|apply>.jsonl, one line per PR, appended as it goes;
//         a rerun skips PRs already in the file (delete it to start over). Holds
//         finding text from private repos; eval/data/ is git-ignored.

import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { parseArgs } from 'node:util'
import { loadConfig } from '../sweeper/src/config.mjs'
import { createGithub } from '../sweeper/src/github.mjs'
import { createLlm } from '../sweeper/src/llm.mjs'
import { createJev } from '../sweeper/src/jev.mjs'
import { judge } from '../sweeper/src/verdict.mjs'
import { runSweep, summary } from '../sweeper/src/sweep.mjs'

const { values: opts } = parseArgs({
  options: {
    days: { type: 'string', default: '30' },
    author: { type: 'string', default: '@me' },
    apply: { type: 'boolean', default: false },
    pr: { type: 'string', multiple: true },
    model: { type: 'string', default: 'glm-5.3' },
    'budget-min': { type: 'string', default: '20' },
  },
})

const token = execFileSync('gh', ['auth', 'token']).toString().trim()
const llm = process.env.OCR_LLM_URL && process.env.OCR_LLM_TOKEN
  ? { url: process.env.OCR_LLM_URL, token: process.env.OCR_LLM_TOKEN }
  : (() => {
      const go = JSON.parse(readFileSync(`${homedir()}/.opencodereview/config.json`, 'utf8')).custom_providers.go
      return { url: go.url, token: go.api_key }
    })()

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function listPrs() {
  if (opts.pr) {
    return opts.pr.map((s) => {
      const m = s.match(/^([^#]+)#(\d+)$/)
      if (!m) throw new Error(`--pr must be owner/repo#N, got ${s}`)
      return { repo: m[1], number: Number(m[2]) }
    })
  }
  const since = new Date(Date.now() - Number(opts.days) * 86400000).toISOString().slice(0, 10)
  return JSON.parse(execFileSync('gh', [
    'search', 'prs', '--author', opts.author, '--merged', '--merged-at', `>=${since}`,
    '--limit', '1000', '--json', 'repository,number',
  ]).toString()).map((p) => ({ repo: p.repository.nameWithOwner, number: p.number }))
}

async function prShas(gh, repo, number) {
  const pr = await gh.rest(`/repos/${repo}/pulls/${number}`)
  return { head: pr.head.sha, base: pr.base.sha, fork: pr.head.repo?.full_name !== repo }
}

mkdirSync('eval/data', { recursive: true })
const out = `eval/data/backfill-${opts.apply ? 'apply' : 'dry'}.jsonl`
const done = new Set(existsSync(out) ? readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).pr) : [])
const record = (entry) => appendFileSync(out, JSON.stringify(entry) + '\n')
const prs = listPrs().filter((p) => !done.has(`${p.repo}#${p.number}`))
if (done.size) console.log(`resuming: ${done.size} PRs already in ${out}`)
console.log(`${opts.apply ? 'APPLY' : 'DRY RUN'}: ${prs.length} merged PRs`)
const totals = { prs: 0, candidates: 0, would_resolve: 0, resolved: 0, failures: 0 }

for (const { repo, number } of prs) {
  const lines = []
  const log = (m) => lines.push(m)
  const probe = createGithub({ token, repo, sleep, log })
  let shas
  try {
    shas = await prShas(probe, repo, number)
  } catch (e) {
    record({ pr: `${repo}#${number}`, error: e.message })
    continue
  }
  if (shas.fork) { record({ pr: `${repo}#${number}`, skipped: 'fork PR' }); continue }

  const { cfg, errors } = loadConfig({
    OCR_REPOSITORY: repo, OCR_PR_NUMBER: String(number), OCR_HEAD_SHA: shas.head, OCR_BASE_SHA: shas.base,
    GITHUB_TOKEN: token, OCR_LLM_URL: llm.url, OCR_LLM_TOKEN: llm.token, OCR_LLM_MODEL: opts.model,
    VERDICT_DRY_RUN: opts.apply ? 'false' : 'true', VERDICT_MAX_THREADS: '100', VERDICT_DELAY_MS: '200',
    VERDICT_WALL_BUDGET_MIN: opts['budget-min'],
  })
  if (errors.length) throw new Error(errors.join('; '))
  const github = createGithub({ token, repo, sleep, log, maxFileChars: cfg.maxFileChars })
  // Skip PRs with nothing to do before spending any model call.
  const { threads } = await github.listThreads(number)
  const open = threads.filter((t) => !t.isResolved && /^\s*<!--\s*ocr[-_:]/.test(t.comments.nodes[0]?.body || ''))
  if (open.length === 0) { record({ pr: `${repo}#${number}`, open_ocr_threads: 0 }); continue }

  const complete = createLlm({ url: cfg.llmUrl, token: cfg.llmToken, model: cfg.llmModel, sleep, session: 'verdict-sweeper-backfill' })
  const screenFile = createJev({ url: cfg.jevUrl, token: cfg.jevToken, model: cfg.jevModel, sleep })
  let outcome
  try {
    outcome = await runSweep({ cfg, github, screenFile, sleep, log, judge: (args) => judge({ complete, ...args }) })
  } catch (e) {
    record({ pr: `${repo}#${number}`, error: e.message, log: lines })
    continue
  }
  totals.prs++
  totals.candidates += outcome.candidates
  totals.would_resolve += outcome.would_resolve
  totals.resolved += outcome.resolved + outcome.jev_resolved
  totals.failures += outcome.failures
  const decisions = lines.filter((l) => /would resolve|^resolved /.test(l))
  record({ pr: `${repo}#${number}`, open_ocr_threads: open.length, summary: summary(outcome, cfg.dryRun), decisions, log: lines })
  console.log(`${repo}#${number}: open=${open.length} candidates=${outcome.candidates} ${cfg.dryRun ? `would_resolve=${outcome.would_resolve}` : `resolved=${outcome.resolved + outcome.jev_resolved}`} failures=${outcome.failures}`)
}

console.log('totals this run:', totals)
console.log(`wrote ${out}`)
