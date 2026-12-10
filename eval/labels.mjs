// Turn the PR author's replies on an OCR thread into a ground-truth label.
// Pure: unit-tested in eval/labels.test.mjs.

const FIXED_WORD = String.raw`(?:fixed|addressed|adopted|resolved|implemented|applied|done)`
// "Fixed in e529d1d", "Addressed in 19ad753", "Commit 69a2b19 on this PR ...".
const FIXED_SHA_RE = new RegExp(String.raw`\b${FIXED_WORD}\b[^.\n]{0,40}?\b([0-9a-f]{7,40})\b`, 'gi')
const COMMIT_SHA_RE = /\bcommit\s+([0-9a-f]{7,40})\b/gi
const FIXED_LEAD_RE = new RegExp(String.raw`^\W*${FIXED_WORD}\b`, 'i')
const DECLINED_RE = /\b(declin\w*|no change|not changing|false positive|won'?t fix|not a bug|by design|intended|intentional|doesn'?t apply|does not apply|deferred|accepted trade-?off|org-wide convention)\b/i

export function classifyReply(replies) {
  const bodies = replies.map((r) => r.trim()).filter(Boolean)
  if (bodies.length === 0) return { kind: 'none' }
  // Attachment-only replies ("@3.txt") carry no readable verdict.
  if (bodies.every((b) => /^@\S+$/.test(b))) return { kind: 'unknown' }
  const text = bodies.join('\n')
  const shas = []
  for (const m of text.matchAll(FIXED_SHA_RE)) if (!shas.includes(m[1])) shas.push(m[1])
  // A bare "commit <sha>" counts only in a reply that does not decline ("Declined, see
  // commit abc1234 for context" is not a fix).
  for (const b of bodies) {
    if (DECLINED_RE.test(b)) continue
    for (const m of b.matchAll(COMMIT_SHA_RE)) if (!shas.includes(m[1])) shas.push(m[1])
  }
  // A later "fixed in <sha>" wins over an earlier decline ("Real concern, but ... /
  // Owner confirmed fixing it. Commit 69a2b19").
  if (shas.length > 0) return { kind: 'fixed_sha', shas }
  if (bodies.some((b) => FIXED_LEAD_RE.test(b))) return { kind: 'fixed_nosha' }
  if (DECLINED_RE.test(text)) return { kind: 'declined' }
  return { kind: 'unknown' }
}
