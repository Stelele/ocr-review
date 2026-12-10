// verdict-sweeper — resolve OCR review threads whose finding no longer exists in the
// head code.
//
// Why: the action's resolve_outdated only resolves threads GitHub flags isOutdated (the
// commented lines left the diff). A fix that REWRITES the commented lines in place —
// the most common kind — never becomes outdated, so the thread stays open forever.
//
// Fail-closed at every step: only OCR-owned threads without human replies are touched,
// and a thread is resolved only on (a) a verified deletion of its file, (b) a
// confident stage-1 screen on a low/medium finding in a changed file, or (c) a
// stage-2 "fixed/high" verdict whose evidence passes the gate in verdict.mjs.
//
// Entry point for the GitHub Action (sweeper/action.yml) and for local runs:
//   node sweeper/src/main.mjs [--dry-run]   (configuration from the environment; see config.mjs)

import { loadConfig } from './config.mjs'
import { createGithub } from './github.mjs'
import { createLlm } from './llm.mjs'
import { createJev } from './jev.mjs'
import { judge } from './verdict.mjs'
import { runSweep, summary } from './sweep.mjs'

const log = (msg) => console.log(`[verdict-sweeper] ${msg}`)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// A fatal exit must not fail the completed review (the step is continue-on-error), but
// it must not be invisible either: surface it as a run annotation.
function fatal(msg) {
  console.error(`[verdict-sweeper] fatal: ${msg}`)
  console.log(`::warning::verdict sweeper exited fatally: ${msg.replace(/[\r\n]+/g, ' ')}`)
  process.exit(1)
}

const { cfg, notes, errors } = loadConfig(process.env, process.argv.slice(2))
for (const n of notes) log(n)
if (errors.length > 0) fatal(errors.join('; '))

const github = createGithub({
  token: cfg.githubToken, repo: cfg.repo, sleep, log,
  timeoutMs: cfg.ghTimeoutMs, maxFileChars: cfg.maxFileChars,
})
const complete = createLlm({ url: cfg.llmUrl, token: cfg.llmToken, model: cfg.llmModel, timeoutMs: cfg.llmTimeoutMs, sleep })
const screenFile = createJev({ url: cfg.jevUrl, token: cfg.jevToken, model: cfg.jevModel, timeoutMs: cfg.jevTimeoutMs, sleep })

try {
  const outcome = await runSweep({
    cfg, github, screenFile, sleep, log,
    judge: (args) => judge({ complete, ...args }),
  })
  // Note: dry-run cannot validate resolveReviewThread permissions. On first enabling
  // the sweeper on a repo, watch the first real run's `resolved=` /
  // `already_resolved=` counters to confirm contents:write allows the mutation.
  log(summary(outcome, cfg.dryRun))
} catch (e) {
  fatal(e.message)
}
