// The sweep itself: list candidates, screen them, judge the rest, resolve the fixed.
// Every dependency is injected (github, judge, screenFile, sleep, now, log), so the
// whole run is testable with fakes.

import { SEVERITY_RANK } from './config.mjs'
import { UNCLEAR, headFile, baseEntry } from './files.mjs'
import { selectCandidates } from './threads.mjs'
import { buildQuestions, readAnswers } from './jev.mjs'

export function newOutcome() {
  return {
    candidates: 0, llm_calls: 0, resolved: 0, structural_resolved: 0, would_resolve: 0,
    deferred: 0, already_resolved: 0, jev_resolved: 0, jev_present: 0, jev_uncertain: 0,
    jev_escalated: 0, jev_present_escalated: 0, unchanged_since_review: 0,
    jev_input_tokens: 0, jev_screened: 0, skipped: [], failures: 0,
  }
}

export async function runSweep({ cfg, github, judge, screenFile, sleep, now = Date.now, log }) {
  const outcome = newOutcome()
  const opts = { maxFileChars: cfg.maxFileChars, log }

  const { threads, total } = await github.listThreads(cfg.prNumber)
  const { candidates, skipped } = selectCandidates(threads)
  log(`threads=${total} enumerated=${threads.length} resolved_before=${skipped.resolved} not_ocr=${skipped.not_ocr} human_replied=${skipped.human_replied} candidates=${candidates.length}`)
  outcome.candidates = candidates.length
  const tree = await github.treeAt(cfg.headSha)

  // Head-moved guard: the review (and this sweep's evidence) is a snapshot at headSha.
  // If the PR head has moved since, a resolution would act on a stale verdict — skip
  // everything; the next run reviews and sweeps fresh.
  const currentHead = await github.prHead(cfg.prNumber)
  const headMoved = currentHead !== cfg.headSha
  if (headMoved) {
    log(`head moved during the run (${cfg.headSha.slice(0, 7)}..${currentHead.slice(0, 7)}); skipping all resolutions — the next run re-judges against the new head`)
  }

  const startedAt = now()
  outcome.deferred = headMoved ? candidates.length : Math.max(0, candidates.length - cfg.maxThreads)
  if (headMoved) {
    log(`deferring ${outcome.deferred} candidates (head moved) — they stay open for the next run`)
  } else if (outcome.deferred > 0) {
    log(`deferring ${outcome.deferred} candidates beyond VERDICT_MAX_THREADS=${cfg.maxThreads} — they stay open for a later run`)
  }
  const selected = headMoved ? [] : candidates.slice(0, cfg.maxThreads)
  if (skipped.not_ocr > total / 2 && total > 0) {
    log(`warning: ${skipped.not_ocr}/${total} threads failed ownership detection — the review bot's token identity or comment format may have changed; if this is unexpected, check isBotLogin/severityOf in sweeper/src/threads.mjs`)
  }

  const screen = await jevScreen({ cfg, github, screenFile, selected, tree, startedAt, sleep, now, log, outcome })
  outcome.jev_screened = screen.size
  if (screen.size > 0) {
    const bands = { resolve: 0, present: 0, uncertain: 0 }
    for (const { band } of screen.values()) bands[band]++
    log(`jev screen bands: resolve=${bands.resolve} present=${bands.present} uncertain=${bands.uncertain}`)
  }

  const resolve = async (c, how, short) => {
    if (cfg.dryRun) {
      log(`${c.path}: ${how}, would resolve "${short}"`)
      outcome.would_resolve++
      return false
    }
    await sleep(cfg.delayMs)
    const ok = await github.resolveThread(c.id)
    if (ok) log(`resolved ${c.path} (${how}): "${short}"`)
    else {
      log(`${c.path}: thread already resolved elsewhere or no longer resolvable (concurrent run?); not counted as a failure`)
      outcome.already_resolved++
    }
    return ok
  }

  for (let i = 0; i < selected.length; i++) {
    const c = selected[i]
    if (now() - startedAt > cfg.wallBudgetMs) {
      const notProcessed = selected.length - i
      outcome.deferred += notProcessed
      log(`wall-clock budget (${cfg.wallBudgetMs / 60000} min) reached; deferring ${notProcessed} remaining candidates to the next run`)
      break
    }
    const short = c.finding.replace(/\s+/g, ' ').slice(0, 90)
    try {
      const hit = headFile(tree, c.path, opts)
      if (hit === null) {
        // Verified deletion: the complete head tree has no such path, so the finding
        // cannot apply to the file it was written against.
        if (await resolve(c, 'path absent from head tree', short)) { outcome.resolved++; outcome.structural_resolved++ }
        continue
      }
      if (hit === UNCLEAR) {
        log(`skipped ${c.path} (cannot judge): "${short}"`)
        outcome.skipped.push(`${c.path}: unclear/cannot_judge`)
        continue
      }
      // Has the file changed since the commit OCR reviewed? true / false / null (unknown).
      const changed = await changedSinceReview({ github, c, hit })
      if (changed === false) {
        // Byte-identical to what the reviewer saw: nothing was fixed in this file, and
        // no quote could pass the evidence gate. No model call.
        log(`skipped ${c.path} (file unchanged since the reviewed commit): "${short}"`)
        outcome.unchanged_since_review++
        outcome.skipped.push(`${c.path}: unchanged_since_review`)
        continue
      }
      const s = screen.get(c.id)
      if (s?.band === 'present') {
        if (changed === true) {
          // The screen misses fixes it cannot see in one file (replay: 15 of 76 real
          // fixes scored "present"). The file did change since the review, so the
          // reasoning LLM and its evidence gate get the final say.
          log(`${c.path}: jev noul=${s.noul.toFixed(3)} but the file changed since the reviewed commit; escalating to reasoning LLM: "${short}"`)
          outcome.jev_present_escalated++
        } else {
          // Calibrated "still present": keep the thread open without a reasoning call.
          log(`skipped ${c.path} (jev noul=${s.noul.toFixed(3)} > ${cfg.jevPresentAbove}): "${short}"`)
          outcome.jev_present++
          outcome.skipped.push(`${c.path}: still_present/jev`)
          continue
        }
      }
      if (s?.band === 'resolve') {
        const why = changed === true ? await jevResolveBlocker({ cfg, github, c, hit }) : 'no record of the file changing since the reviewed commit'
        if (why) {
          log(`${c.path}: jev noul=${s.noul.toFixed(3)} but ${why}; escalating to reasoning LLM: "${short}"`)
          outcome.jev_escalated++
        } else {
          if (await resolve(c, `jev noul=${s.noul.toFixed(3)} < ${cfg.jevResolveBelow}, file changed vs merge-base`, short)) outcome.jev_resolved++
          continue
        }
      }
      if (s?.band === 'uncertain') outcome.jev_uncertain++
      const content = await github.fetchBlob(hit.sha)
      if (content === UNCLEAR) {
        log(`skipped ${c.path} (file too large): "${short}"`)
        outcome.skipped.push(`${c.path}: unclear/file_too_large`)
        continue
      }
      await sleep(cfg.delayMs)
      outcome.llm_calls++
      const cmp = await github.compareToHead(cfg.baseSha, cfg.headSha)
      const v = await judge({
        finding: c.finding,
        path: c.path,
        content,
        diffHunk: c.diffHunk,
        patch: cmp?.patches.get(c.path) ?? null,
        loadBase: () => loadBase({ cfg, github, path: c.path, cmp }),
        loadReviewed: () => loadReviewed({ cfg, github, c }),
      })
      if (v.verdict === 'fixed' && v.confidence === 'high') {
        if (await resolve(c, `verdict=fixed/high evidence verified: "${v.evidence.slice(0, 60)}"`, short)) outcome.resolved++
      } else {
        log(`skipped ${c.path} (verdict=${v.verdict}/${v.confidence}): "${short}"`)
        outcome.skipped.push(`${c.path}: ${v.verdict}/${v.confidence}`)
      }
    } catch (e) {
      outcome.failures++
      log(`FAIL ${c.path} "${short}": ${e.message}`)
    }
  }
  return outcome
}

// Merge-base content of a file for the evidence gate (see checkEvidence).
export async function loadBase({ cfg, github, path, cmp }) {
  if (!cfg.baseSha || !cmp) return undefined
  const tree = await github.treeAt(cmp.mergeBase)
  const entry = baseEntry(tree, path, { maxFileChars: cfg.maxFileChars })
  if (entry === null || entry === UNCLEAR) return entry
  return github.fetchBlob(entry.sha)
}

// The file as OCR reviewed it, for the evidence gate: a string, null (absent), UNCLEAR,
// or undefined (the thread carries no reviewed commit).
export async function loadReviewed({ cfg, github, c }) {
  if (!c.reviewedSha) return undefined
  let tree
  try {
    tree = await github.treeAt(c.reviewedSha)
  } catch {
    return UNCLEAR // force-pushed away and collected: cannot tell
  }
  const entry = baseEntry(tree, c.path, { maxFileChars: cfg.maxFileChars })
  if (entry === null || entry === UNCLEAR) return entry
  return github.fetchBlob(entry.sha)
}

// Blob comparison only, no content fetch. null when the reviewed commit is unknown or
// unreadable, or the path is missing from it (renamed since): not a reason to skip.
async function changedSinceReview({ github, c, hit }) {
  if (!c.reviewedSha) return null
  try {
    const entry = (await github.treeAt(c.reviewedSha)).entries.get(c.path)
    return entry ? entry.sha !== hit.sha : null
  } catch {
    return null
  }
}

// Why a screen "resolve" may not resolve on its own; null when it may.
// Critical/high (and unknown) severity always escalate to the reasoning LLM with its
// evidence gate. And the file must differ between merge-base and head: a finding on
// an unchanged file cannot have been fixed by this PR. A path MISSING from a
// TRUNCATED base tree is unknown, not unchanged.
async function jevResolveBlocker({ cfg, github, c, hit }) {
  if (SEVERITY_RANK[c.severity] > SEVERITY_RANK[cfg.jevMaxSeverity]) {
    return `severity=${c.severity} > ${cfg.jevMaxSeverity}`
  }
  const cmp = await github.compareToHead(cfg.baseSha, cfg.headSha)
  if (!cmp) return 'no base SHA available for the file-changed gate'
  const baseTree = await github.treeAt(cmp.mergeBase)
  const entry = baseTree.entries.get(c.path)
  if (entry && entry.sha === hit.sha) return 'file unchanged since merge-base'
  if (!baseTree.complete && !entry) return 'base tree truncated, path presence unknown'
  return null
}

// Stage 1 over every candidate whose head file is readable. Returns Map id ->
// { noul, band }. Candidates whose screen failed are absent and fall through to
// stage 2. Budget-aware: stops screening when the wall budget is spent.
async function jevScreen({ cfg, github, screenFile, selected, tree, startedAt, sleep, now, log, outcome }) {
  const screen = new Map()
  if (!cfg.jevScreenActive) return screen
  const thresholds = { resolveBelow: cfg.jevResolveBelow, presentAbove: cfg.jevPresentAbove }

  const groups = new Map()
  const contents = new Map()
  for (const c of selected) {
    const hit = headFile(tree, c.path, { maxFileChars: cfg.maxFileChars })
    if (hit === null || hit === UNCLEAR) continue // structural/unclear: handled in the main loop
    let content
    try {
      content = await github.fetchBlob(hit.sha)
    } catch (e) {
      log(`jev screen: ${c.path} unreadable (${e.message}); it goes to the main loop unscreened`)
      continue
    }
    if (content === UNCLEAR) continue
    if (!groups.has(c.path)) groups.set(c.path, [])
    groups.get(c.path).push(c)
    contents.set(c.path, content)
  }

  const batches = [...groups.entries()]
  log(`jev screen: ${batches.reduce((s, [, cs]) => s + cs.length, 0)} candidates in ${batches.length} file batches (${cfg.jevModel})`)
  let next = 0
  let failures = 0
  let budgetStopped = false
  const done = new Set()
  await Promise.all(
    Array.from({ length: cfg.jevConcurrency }, async () => {
      for (;;) {
        if (budgetStopped) return
        const i = next++
        if (i >= batches.length) return
        if (now() - startedAt > cfg.wallBudgetMs) { budgetStopped = true; return }
        const [path, cs] = batches[i]
        try {
          const body = await screenFile(contents.get(path), buildQuestions(cs))
          outcome.jev_input_tokens += body.usage?.input_tokens || 0
          const { screened, bad } = readAnswers(body, cs, thresholds)
          for (const [id, v] of screened) screen.set(id, v)
          for (const c of bad) log(`jev screen: candidate falls through to reasoning LLM (missing/invalid answer): ${c.id.slice(0, 60)}`)
          if (bad.length > 0) log(`jev screen ${path}: ${bad.length}/${cs.length} candidates fell through`)
        } catch (e) {
          failures++
          log(`jev screen FAIL ${path} (${cs.length} candidates): ${e.message} — they fall through to the reasoning LLM`)
        }
        done.add(i)
        await sleep(cfg.jevPaceMs)
      }
    })
  )
  if (budgetStopped) {
    let remaining = 0
    for (let i = 0; i < batches.length; i++) if (!done.has(i)) remaining += batches[i][1].length
    log(`wall-clock budget reached during the jev screen; ${remaining} candidates skip the screen and go to the reasoning LLM`)
  }
  // Severity format drift: if most candidates have no parseable badge, an upstream
  // comment-format change is silently converting every thread into a paid stage-2 call.
  const unknown = selected.filter((c) => c.severity === 'unknown').length
  if (selected.length > 0 && unknown > selected.length / 2) {
    log(`warning: ${unknown}/${selected.length} candidates have no parseable severity badge — the OCR comment format may have drifted; all of these escalate to the reasoning LLM`)
  }
  outcome.failures += failures
  return screen
}

export function summary(outcome, dryRun) {
  // outcome.resolved counts the structural and stage-2 resolves; the screen's are in
  // jev_resolved only. (The inline script subtracted jev_resolved twice.)
  const glm = outcome.resolved - outcome.structural_resolved
  return `done candidates=${outcome.candidates} ${dryRun ? `would_resolve=${outcome.would_resolve}` : `resolved=${outcome.resolved + outcome.jev_resolved} (jev=${outcome.jev_resolved}, glm=${glm}, structural=${outcome.structural_resolved})`} llm_calls=${outcome.llm_calls} jev_screened=${outcome.jev_screened} jev_present=${outcome.jev_present} jev_uncertain=${outcome.jev_uncertain} jev_escalated=${outcome.jev_escalated} jev_present_escalated=${outcome.jev_present_escalated} unchanged_since_review=${outcome.unchanged_since_review} jev_tokens=${outcome.jev_input_tokens} already_resolved=${outcome.already_resolved} deferred=${outcome.deferred} unclear_or_present=${outcome.skipped.length} failures=${outcome.failures}${dryRun ? ' (dry-run, nothing mutated)' : ''}`
}
