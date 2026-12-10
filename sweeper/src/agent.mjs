// Runs the read-only OpenCode agent (sweeper/agent/verdict-judge.json) in a checkout of
// the PR head. The agent may read, grep, glob and list; it cannot run commands or write.
// The child sees only PATH, HOME and TMPDIR from this process plus what agentEnv gives
// it, so the workflow's GitHub token never reaches it.

import { spawn } from 'node:child_process'

const MAX_PATCH_CHARS = 15000

export function agentEnv({ configJson, apiKey }) {
  return {
    OPENCODE_CONFIG_CONTENT: configJson,
    OPENCODE_DISABLE_PROJECT_CONFIG: '1', // the PR head must not configure its own judge
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_API_KEY: apiKey,
  }
}

export function runAgent({ dir, prompt, session = null, timeoutMs, env, bin = 'opencode', killGraceMs = 5000 }) {
  const args = ['run', '--standalone', '--archived', '--format', 'json']
  if (session) args.push('--session', session)
  args.push('--agent', 'verdict-judge', prompt)
  const base = Object.fromEntries(['PATH', 'HOME', 'TMPDIR'].filter((k) => process.env[k]).map((k) => [k, process.env[k]]))
  return new Promise((done, fail) => {
    const child = spawn(bin, args, { cwd: dir, env: { ...base, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err = (err + d).slice(-2000)))
    // SIGTERM, then SIGKILL after a grace period, then give up waiting for 'close':
    // a child that ignores signals must not hang the pass.
    let settled = false
    const timers = [
      setTimeout(() => child.kill('SIGTERM'), timeoutMs),
      setTimeout(() => child.kill('SIGKILL'), timeoutMs + killGraceMs),
      setTimeout(() => finish(() => fail(new Error(`opencode timed out after ${timeoutMs} ms`))), timeoutMs + 2 * killGraceMs),
    ]
    const finish = (fn) => { if (settled) return; settled = true; timers.forEach(clearTimeout); fn() }
    child.on('error', (e) => finish(() => fail(e)))
    child.on('close', (code) => finish(() => {
      const events = out.split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)] } catch { return [] } })
      const texts = events.filter((e) => e.type === 'text' && typeof e.part?.text === 'string').map((e) => e.part.text)
      const tools = events.filter((e) => e.type === 'tool_use').map((e) => `${e.part.tool} ${e.part.state?.input?.path || e.part.state?.input?.pattern || ''}`.trim())
      const tokens = events.filter((e) => e.type === 'step_finish').reduce((s, e) => s + (e.part.tokens?.input || 0) + (e.part.tokens?.output || 0) + (e.part.tokens?.reasoning || 0), 0)
      if (texts.length === 0) return fail(new Error(`opencode gave no answer (exit ${code}): ${err.trim().slice(-300)}`))
      done({ final: texts[texts.length - 1], tools, tokens, session: events.find((e) => e.sessionID)?.sessionID ?? null })
    }))
  })
}

const LABEL = { ocr: 'REVIEWER', human: 'HUMAN' }
const stripMarkers = (body) => body.replace(/<!--[\s\S]*?-->/g, '').trim()

export function buildConversationPrompt({ finding, path, diffHunk, patch, conversation, turn }) {
  const parts = [`Review finding (about file \`${path}\`):\n"""${finding}"""`]
  if (diffHunk) parts.push(`Code the reviewer commented on (diff hunk at review time):\n"""\n${diffHunk}\n"""`)
  if (patch) {
    const clipped = patch.length > MAX_PATCH_CHARS ? `${patch.slice(0, MAX_PATCH_CHARS)}\n[... diff truncated ...]` : patch
    parts.push(`What this pull request changes in \`${path}\` (merge-base to head):\n"""\n${clipped}\n"""`)
  }
  const thread = conversation.map((m) => `${m.who === 'bot' ? `YOU (turn ${m.turn})` : LABEL[m.who]}:\n"""${stripMarkers(m.body)}"""`)
  parts.push(`The review thread so far:\n\n${thread.join('\n\n')}`)
  parts.push(`This is your turn ${turn} of 2. Check the human's latest reply against the checked-out code and answer with the JSON object described in your instructions.`)
  return parts.join('\n\n')
}
