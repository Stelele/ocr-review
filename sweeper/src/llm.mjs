// The OpenAI-compatible chat call for the stage-2 verdict, with one bounded retry.

import { sleepAndRetry } from './github.mjs'

export function createLlm({ url, token, model, timeoutMs = 120000, fetchImpl = fetch, sleep, session = 'verdict-sweeper', extraBody = {} }) {
  const post = ({ system, user }) => fetchImpl(`${url}/chat/completions`, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'x-opencode-session': session,
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      ...extraBody,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
  })

  // Transient = HTTP 429/5xx, a 200 with an unparseable body (proxies do this), or a
  // fetch-level failure (network blip, timeout). One bounded retry; beyond that, fail
  // closed. Returns the parsed response body.
  return async function complete(prompt) {
    let res = null
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        await sleepAndRetry(sleep, attempt + 1, res)
        if (res) { try { await res.arrayBuffer() } catch { /* body already consumed */ } }
      }
      let fetchErr = null
      res = null
      try {
        res = await post(prompt)
      } catch (e) {
        fetchErr = e
      }
      if (fetchErr) {
        if (attempt === 1) throw new Error(`llm call failed (after 1 retry): ${fetchErr.message}`)
        continue
      }
      let body = null
      let parseErr = null
      if (res.ok) {
        try {
          body = await res.json()
        } catch (e) {
          parseErr = e
        }
      }
      const transient = res.ok ? parseErr !== null : (res.status === 429 || res.status >= 500)
      if (!transient) {
        if (!res.ok) throw new Error(`llm HTTP ${res.status}`)
        return body
      }
      if (attempt === 1) {
        throw new Error(parseErr ? 'llm returned a non-JSON body (after 1 retry)' : `llm HTTP ${res.status} (after 1 retry)`)
      }
    }
    throw new Error('llm call failed (unreachable)')
  }
}
