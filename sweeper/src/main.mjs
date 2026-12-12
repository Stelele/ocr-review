// verdict-sweeper — resolve OCR review threads whose finding no longer exists in the
// head code.
//
// Why: the action's resolve_outdated only resolves threads GitHub flags isOutdated (the
// commented lines left the diff). A fix that REWRITES the commented lines in place —
// the most common kind — never becomes outdated, so the thread stays open forever.
//
// Then the conversation pass (converse.mjs): OCR threads a human replied to are checked
// by a read-only OpenCode agent; a verified claim is resolved with a note, a false one
// gets a pushback reply (two at most), and the human's answer to the second settles it.
//
// Fail-closed at every step: the first pass touches only OCR threads without human
// replies, and resolves one only on (a) a verified deletion of its file, (b) a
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
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { agentEnv, runAgent } from './agent.mjs'
import { checkoutHead, githubAuthHeader } from './checkout.mjs'
import { conversationSummary, runConversations } from './converse.mjs'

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

const startedAt = Date.now()
// A reply changes no code, so a reply-triggered run skips the first pass.
if (cfg.onlyCommentId) {
  log(`reply-triggered run: judging only the thread holding comment ${cfg.onlyCommentId}; first pass skipped`)
} else {
  try {
    const outcome = await runSweep({
      cfg, github, screenFile, sleep, log, now: Date.now,
      judge: (args) => judge({ complete, ...args }),
    })
    // Note: dry-run cannot validate resolveReviewThread permissions. On first enabling
    // the sweeper on a repo, watch the first real run's `resolved=` /
    // `already_resolved=` counters to confirm contents:write allows the mutation.
    log(summary(outcome, cfg.dryRun))
  } catch (e) {
    fatal(e.message)
  }
}

if (cfg.conversationsActive) {
  const installed = spawnSync('opencode', ['--version'], { encoding: 'utf8' })
  if (installed.status !== 0) {
    log('conversation pass skipped: opencode is not installed')
  } else {
    let co
    try {
      co = await checkoutHead({ url: `https://github.com/${cfg.repo}.git`, sha: cfg.headSha, authHeader: githubAuthHeader(cfg.githubToken) })
      const env = agentEnv({
        configJson: readFileSync(new URL('../agent/verdict-judge.json', import.meta.url), 'utf8'),
        apiKey: cfg.llmToken,
      })
      const outcome = await runConversations({
        cfg, github, sleep, log, now: Date.now, startedAt,
        agent: ({ prompt, session }) => runAgent({ dir: co.dir, prompt, session, timeoutMs: cfg.agentTimeoutMs, env }),
      })
      log(conversationSummary(outcome, cfg.dryRun))
    } catch (e) {
      co?.cleanup() // fatal() exits the process: a finally would not run
      co = null
      fatal(`conversation pass: ${e.message}`)
    }
    co?.cleanup()
  }
}
