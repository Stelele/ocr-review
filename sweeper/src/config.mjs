// Configuration from the environment. Pure: returns the config plus the notes to log
// and the fatal errors, so the caller decides how to report them.

export const SEVERITY_RANK = { low: 1, medium: 2, high: 3, critical: 4, unknown: 5 }
const SCREEN_OFF_VALUES = new Set(['false', '0', 'no', 'off'])

// Exact host check, not a substring: a proxy URL that merely CONTAINS
// "opencode.ai" must not pass the credential-routing guard.
export function isOpencodeHost(url) {
  try {
    const h = new URL(url).hostname
    return h === 'opencode.ai' || h.endsWith('.opencode.ai')
  } catch {
    return false
  }
}

function numberOr(raw, fallback, valid) {
  const n = Number(raw)
  return Number.isFinite(n) && valid(n) ? n : fallback
}

export function loadConfig(env, argv = []) {
  const notes = []
  const errors = []

  const cfg = {
    dryRun: argv.includes('--dry-run') || env.VERDICT_DRY_RUN === 'true',
    repo: env.OCR_REPOSITORY || '',
    prNumber: Number(env.OCR_PR_NUMBER || 0),
    headSha: env.OCR_HEAD_SHA || '',
    baseSha: env.OCR_BASE_SHA || '',
    githubToken: env.GITHUB_TOKEN || '',
    llmUrl: (env.OCR_LLM_URL || '').replace(/\/+$/, ''),
    llmToken: env.OCR_LLM_TOKEN || '',
    llmModel: env.OCR_LLM_MODEL || '',
    maxFileChars: 60000,
    ghTimeoutMs: 30000, // GitHub API calls
    llmTimeoutMs: 120000, // thinking-model verdicts legitimately run long

    // --- two-stage gate: Jev noul screen (default ON, per-repo opt-out) ---
    // Stage 1 is a calibrated yes/no screen (jev via the System One endpoint, which
    // shares the OpenCode key by default). Resolve only when noul < resolveBelow
    // (calibration on 608 real threads: zero false resolves below 0.2); keep open
    // when noul > presentAbove; escalate the middle band to the reasoning LLM.
    jevScreen: !SCREEN_OFF_VALUES.has((env.VERDICT_JEV_SCREEN || '').trim().toLowerCase()),
    // Trusted endpoint, hardcoded deliberately: routing it through a repo variable
    // would let anyone with settings access repoint a request that carries head
    // file contents AND the OCR_LLM_TOKEN bearer header at an attacker-controlled
    // host. Changing the endpoint is a PR to this repo — auditable, not silent.
    jevUrl: 'https://opencode.ai/inference/systemone',
    jevToken: env.JEV_TOKEN || env.OCR_LLM_TOKEN || '',
    jevModel: env.JEV_MODEL || 'jev-1.13-free',
    // Severity cap on destructive automation: the calibrated screen may only
    // auto-resolve low/medium findings; critical/high always escalate to the
    // reasoning LLM, whose resolve path carries the verbatim-evidence gate.
    jevMaxSeverity: 'medium',
    jevTimeoutMs: 60000,
    jevConcurrency: 2,
    jevPaceMs: 400,
  }

  // --- conversation pass: human-replied OCR threads, checked by the read-only agent ---
  cfg.conversations = !SCREEN_OFF_VALUES.has((env.VERDICT_CONVERSATIONS || '').trim().toLowerCase())
  const maxConvRaw = Number(env.VERDICT_MAX_CONVERSATIONS || 10)
  cfg.maxConversations = numberOr(maxConvRaw, 10, (n) => n > 0)
  if (maxConvRaw !== cfg.maxConversations) {
    notes.push(`VERDICT_MAX_CONVERSATIONS="${env.VERDICT_MAX_CONVERSATIONS}" is not a positive number; using default ${cfg.maxConversations}`)
  }
  // The agent authenticates to OpenCode Go with OCR_LLM_TOKEN: only when that token is
  // an OpenCode credential. Without a key OpenCode still answers on an anonymous tier,
  // so an empty key disables the pass rather than silently using another model.
  cfg.conversationsActive = cfg.conversations && !!cfg.llmToken && isOpencodeHost(cfg.llmUrl)
  cfg.agentTimeoutMs = 300000
  // A reply-triggered run (pull_request_review_comment): the REST id of a comment in
  // the thread that was replied to. Only that thread is judged, and the first pass is
  // skipped (a reply changes no code). Empty means a normal, whole-PR sweep.
  const onlyRaw = (env.VERDICT_ONLY_COMMENT || '').trim()
  cfg.onlyCommentId = /^[1-9][0-9]*$/.test(onlyRaw) ? Number(onlyRaw) : null
  if (onlyRaw && cfg.onlyCommentId === null) {
    notes.push(`VERDICT_ONLY_COMMENT="${onlyRaw}" is not a comment id; sweeping the whole PR`)
  }
  if (cfg.conversations && !cfg.conversationsActive) {
    notes.push('conversation pass disabled for this run (no OCR_LLM_TOKEN, or OCR_LLM_URL is not an opencode host)')
  }

  const maxThreadsRaw = Number(env.VERDICT_MAX_THREADS || 25)
  const delayRaw = Number(env.VERDICT_DELAY_MS || 800)
  const budgetRaw = Number(env.VERDICT_WALL_BUDGET_MIN || 25)
  const resolveBelowRaw = Number(env.VERDICT_JEV_RESOLVE_BELOW || 0.2)
  const presentAboveRaw = Number(env.VERDICT_JEV_PRESENT_ABOVE || 0.7)
  // Fail soft on non-finite numeric config instead of NaN silently disabling the cap
  // (candidates.slice(0, NaN) === []) or the pacing (sleep(NaN) = no-op).
  cfg.maxThreads = numberOr(maxThreadsRaw, 25, (n) => n > 0)
  cfg.delayMs = numberOr(delayRaw, 800, (n) => n >= 0)
  // Wall-clock budget for the whole sweep: with worst-case per-candidate cost
  // (two 120s LLM timeouts + REST retries + pacing) 25 candidates can far exceed
  // any sensible job ceiling. When the budget runs out, remaining candidates are
  // deferred to the next run instead of being silently truncated by the job timeout.
  cfg.wallBudgetMs = numberOr(budgetRaw, 25, (n) => n > 0) * 60000
  cfg.jevResolveBelow = numberOr(resolveBelowRaw, 0.2, (n) => n >= 0 && n <= 1)
  cfg.jevPresentAbove = numberOr(presentAboveRaw, 0.7, (n) => n >= 0 && n <= 1)

  if (!cfg.repo || !cfg.prNumber || !cfg.headSha) {
    errors.push('OCR_REPOSITORY / OCR_PR_NUMBER / OCR_HEAD_SHA are required')
  }
  if (!cfg.baseSha) {
    notes.push('OCR_BASE_SHA not set: the evidence-is-new-code check is disabled (less strict than intended)')
  }
  if (!cfg.llmUrl || !cfg.llmToken || !cfg.llmModel) {
    errors.push('OCR_LLM_URL / OCR_LLM_TOKEN / OCR_LLM_MODEL are required — failing fast instead of per-thread')
  }
  if (!cfg.githubToken) errors.push('GITHUB_TOKEN is required')

  if (maxThreadsRaw !== cfg.maxThreads) {
    notes.push(`VERDICT_MAX_THREADS="${env.VERDICT_MAX_THREADS}" is not a positive number; using default ${cfg.maxThreads}`)
  }
  if (delayRaw !== cfg.delayMs) {
    notes.push(`VERDICT_DELAY_MS="${env.VERDICT_DELAY_MS}" is not a non-negative number; using default ${cfg.delayMs}`)
  }
  if (budgetRaw !== cfg.wallBudgetMs / 60000) {
    notes.push(`VERDICT_WALL_BUDGET_MIN="${env.VERDICT_WALL_BUDGET_MIN}" is not a positive number; using default ${cfg.wallBudgetMs / 60000}`)
  }
  if (cfg.jevScreen && resolveBelowRaw !== cfg.jevResolveBelow) {
    notes.push(`VERDICT_JEV_RESOLVE_BELOW="${env.VERDICT_JEV_RESOLVE_BELOW}" is not a probability in [0,1]; using default ${cfg.jevResolveBelow}`)
  }
  if (cfg.jevScreen && presentAboveRaw !== cfg.jevPresentAbove) {
    notes.push(`VERDICT_JEV_PRESENT_ABOVE="${env.VERDICT_JEV_PRESENT_ABOVE}" is not a probability in [0,1]; using default ${cfg.jevPresentAbove}`)
  }
  if (cfg.jevScreen && !cfg.jevToken) {
    notes.push('VERDICT_JEV_SCREEN=true but no JEV_TOKEN/OCR_LLM_TOKEN — screen disabled for this run, all candidates go to the reasoning LLM')
  }
  // The screen shares OCR_LLM_TOKEN with the hardcoded System One endpoint. If the
  // stage-2 LLM is provisioned for a DIFFERENT provider, that key is not an OpenCode
  // credential — silently sending it to the hardcoded endpoint would be wrong.
  // Auto-disable unless the token was explicitly given for Jev.
  cfg.jevScreenActive = cfg.jevScreen && !!cfg.jevToken && (!!env.JEV_TOKEN || isOpencodeHost(cfg.llmUrl))
  if (cfg.jevScreen && !cfg.jevScreenActive) {
    notes.push('jev screen disabled for this run (no token, or OCR_LLM_URL points at a non-opencode provider without an explicit JEV_TOKEN) — all candidates go to the reasoning LLM')
  }

  // The wall budget defers overruns gracefully, but a misconfigured knob set
  // (maxThreads far above what the budget can serve) would churn the ceiling.
  const worstCaseMs = cfg.maxThreads * (2 * cfg.llmTimeoutMs + 2 * cfg.delayMs + 90000)
  if (worstCaseMs > cfg.wallBudgetMs) {
    notes.push(`warning: VERDICT_MAX_THREADS=${cfg.maxThreads} worst case (~${Math.round(worstCaseMs / 60000)} min) exceeds the ${cfg.wallBudgetMs / 60000}-min wall budget; expect deferred candidates every run — lower MAX_THREADS or raise VERDICT_WALL_BUDGET_MIN`)
  }
  // The wall budget shares the job's 55-minute ceiling with the review step that
  // runs first (up to ~30 min historically). Keep this guard in sync with the job
  // timeout.
  if (cfg.wallBudgetMs > 25 * 60000) {
    notes.push(`warning: VERDICT_WALL_BUDGET_MIN=${cfg.wallBudgetMs / 60000} exceeds the ~25 min that fits alongside a worst-case review under the 55-min job ceiling; the job may be killed mid-resolve`)
  }

  return { cfg, notes, errors }
}
