// Stage 1: the calibrated Noul screen (jev via OpenCode's System One endpoint). One
// batched request per file, every unresolved thread on it as a parallel question.

export function buildQuestions(candidates) {
  const questions = {}
  for (const c of candidates) {
    questions[c.id] = {
      type: 'noul',
      instructions: {
        question:
          "A code review finding about a file is given below. Does the problem described in `finding` still exist in the `head_code` provided in the state? Judge the code as written, not the finding's wording.",
        finding: c.finding.slice(0, 4000),
      },
      criteria: {
        true: 'the problem described in the finding is still present in `head_code` — the problematic pattern, or a materially equivalent one, remains',
        false: '`head_code` clearly shows the problem described in the finding no longer exists (it was removed, replaced with a safe pattern, or made unreachable)',
      },
    }
  }
  return questions
}

export function bandOf(noul, { resolveBelow, presentAbove }) {
  return noul < resolveBelow ? 'resolve' : noul > presentAbove ? 'present' : 'uncertain'
}

// Read one batch's answers. Per-candidate isolation: a malformed or missing answer
// must not poison the whole batch — that candidate is reported bad and falls through
// to stage 2; the rest of the batch still screens.
export function readAnswers(body, candidates, thresholds) {
  const screened = new Map()
  const bad = []
  for (const c of candidates) {
    const a = body.answers?.[c.id]
    if (!a || typeof a.noul !== 'number') { bad.push(c); continue }
    screened.set(c.id, { noul: a.noul, band: bandOf(a.noul, thresholds) })
  }
  return { screened, bad }
}

// One System One request with up to two retries on 429/5xx/non-JSON 200/network errors.
export function createJev({ url, token, model, timeoutMs = 60000, fetchImpl = fetch, sleep }) {
  return async function screenFile(content, questions) {
    let lastRes = null
    let lastErr = null
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        const ra = lastRes?.headers?.get?.('retry-after')
        const ms = ra && Number.isFinite(Number(ra)) ? Number(ra) * 1000 : attempt * 5000
        await sleep(ms + Math.floor(Math.random() * 500))
      }
      let res
      try {
        res = await fetchImpl(`${url}/v1/systemone`, {
          method: 'POST',
          signal: AbortSignal.timeout(timeoutMs),
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            state: { head_code: content, note: 'This is the current version of the file at the pull request head.' },
            questions,
          }),
        })
      } catch (e) {
        lastErr = e // network blip / timeout: transient, retry
        continue
      }
      lastErr = null
      let nonJson = false
      if (res.ok) {
        try {
          return await res.json()
        } catch {
          nonJson = true // 200 with an unparseable body (proxy/LB): retry
        }
      }
      lastRes = res
      if (!nonJson && res.status !== 429 && res.status < 500) break // permanent
    }
    throw new Error(lastErr ? `jev request failed: ${lastErr.message}` : `jev HTTP ${lastRes?.status}`)
  }
}
