// The conversation pass: OCR threads a human replied to. The read-only agent checks the
// human's claim against the PR head; code checks the agent's quote (decision.mjs)
// before anything is posted. A verified claim is resolved with a note; a contradicted
// one gets at most two pushback replies; a human's answer to the second settles it.

import { UNCLEAR, headFile } from './files.mjs'
import { buildConversationPrompt } from './agent.mjs'
import { selectConversations } from './conversation.mjs'
import { formatReply, formatResolveNote, gateDecision, parseDecision } from './decision.mjs'
import { loadBase, loadReviewed } from './sweep.mjs'

export function newConversationOutcome() {
  return { threads: 0, judged: 0, verified: 0, accepted: 0, pushed_back: 0, settled: 0, unclear: 0, no_claim: 0, waiting: 0, failures: 0, deferred: 0 }
}

// The bot's last pushback, as the "still unverified" text when a thread settles.
function lastPushback(conversation) {
  const bot = conversation.filter((m) => m.who === 'bot' && m.turn).pop()
  if (!bot) return 'the claim could not be verified from the code.'
  return bot.body.replace(/<!--[\s\S]*?-->/g, '').trim().split('\n\n')[0].slice(0, 400)
}

const dropLead = (text) => text.replace(/^\s*(verified|accepted)\s*:\s*/i, '')

export async function runConversations({ cfg, github, agent, sleep, log, now = Date.now, startedAt = now() }) {
  const outcome = newConversationOutcome()
  const { threads } = await github.listThreads(cfg.prNumber)
  const scoped = cfg.onlyCommentId
    ? threads.filter((t) => t.comments.nodes.some((n) => n.databaseId === cfg.onlyCommentId))
    : threads
  const convs = selectConversations(scoped)
  outcome.threads = convs.length
  if (convs.length === 0) return outcome

  const headMoved = (await github.prHead(cfg.prNumber)) !== cfg.headSha
  if (headMoved) log('conversations: head moved during the run; posting and resolving nothing')
  const act = !cfg.dryRun && !headMoved

  const tree = await github.treeAt(cfg.headSha)
  const readHead = async (path) => {
    const hit = headFile(tree, path, { maxFileChars: cfg.maxFileChars })
    if (hit === null || hit === UNCLEAR) return null
    const content = await github.fetchBlob(hit.sha)
    return content === UNCLEAR ? null : content
  }
  let cmp
  const compare = async () => (cmp ??= cfg.baseSha ? await github.compareToHead(cfg.baseSha, cfg.headSha) : null)
  const link = ({ path, line }) => `[\`${path}:${line}\`](https://github.com/${cfg.repo}/blob/${cfg.headSha}/${path}#L${line})`

  const post = async (c, body, resolve) => {
    if (!act) { log(`conversations: would post on ${c.id}${resolve ? ' and resolve' : ''}:\n${body}`); return }
    await github.replyToThread(c.id, body)
    if (resolve) await github.resolveThread(c.id)
  }

  let judged = 0
  for (const c of convs) {
    const { state } = c
    try {
      if (state.state === 'waiting') { outcome.waiting++; continue }
      if (state.state === 'settled') {
        await post(c, formatResolveNote({ kind: 'settled', text: lastPushback(c.conversation) }), true)
        outcome.settled++
        continue
      }
      if (judged >= cfg.maxConversations || now() - startedAt > cfg.wallBudgetMs) { outcome.deferred++; continue }
      judged++
      outcome.judged++

      const patch = (await compare())?.patches?.get(c.path) ?? null
      const prompt = buildConversationPrompt({ finding: c.finding, path: c.path, diffHunk: c.diffHunk, patch, conversation: c.conversation, turn: state.turn })
      const first = await agent({ prompt })
      let d
      try {
        d = parseDecision(first.final)
      } catch {
        // The agent sometimes ends on prose. Ask once, in the same session, for the JSON.
        if (!first.session) throw new Error('agent answered without a decision')
        d = parseDecision((await agent({ prompt: 'Reply now with ONLY the JSON object described in your instructions, nothing else.', session: first.session })).final)
      }

      if (d.decision === 'unclear' || d.decision === 'no_claim') {
        outcome[d.decision]++
        log(`conversations: ${c.id} ${d.decision}`)
        continue
      }
      if (!d.reply) throw new Error(`${d.decision} without a reply`)
      const where = await gateDecision({
        d, finding: c.finding, readHead,
        loadBase: async (path) => loadBase({ cfg, github, path, cmp: await compare() }),
        loadReviewed: (path) => loadReviewed({ cfg, github, c: { path, reviewedSha: c.reviewedSha } }),
      })
      if (d.decision === 'accept') {
        const kind = d.claim === 'declined' ? 'accepted' : 'verified'
        await post(c, formatResolveNote({ kind, text: dropLead(d.reply), link: link(where) }), true)
        outcome[kind]++
      } else {
        await post(c, formatReply({ turn: state.turn, text: d.reply, link: link(where) }), false)
        outcome.pushed_back++
      }
      log(`conversations: ${c.id} ${d.decision} (${d.claim ?? 'no claim'}) at ${where.path}:${where.line}`)
      await sleep(cfg.delayMs)
    } catch (e) {
      outcome.failures++
      log(`conversations: ${c.id} left alone: ${e.message}`)
    }
  }
  return outcome
}

export function conversationSummary(o, dryRun) {
  return `conversations${dryRun ? ' (dry run)' : ''}: threads=${o.threads} judged=${o.judged} verified=${o.verified} accepted=${o.accepted} pushed_back=${o.pushed_back} settled=${o.settled} unclear=${o.unclear} no_claim=${o.no_claim} waiting=${o.waiting} deferred=${o.deferred} failures=${o.failures}`
}
