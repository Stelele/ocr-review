// Which review threads the sweeper may touch, and what it reads from them. Pure.

// Ownership marker: OCR tags every inline comment it posts with a per-run HTML comment
// as the FIRST thing in the body. Observed formats on real PRs:
//   inline:   <!-- ocr-43487464466-1-fa6dc4387a4c2473 -->
//   summary:  <!-- ocr-summary-run:43455882475-1 -->
// Anchored to the start of the body: a third-party bot or a code sample whose body
// merely CONTAINS an ocr-like comment is not OCR ownership.
export const OCR_MARKER_RE = /^\s*<!--\s*ocr[-_:]/
const BOT_LOGINS = new Set(['github-actions']) // GITHUB_TOKEN identity, no [bot] suffix in GraphQL

export function isBotLogin(login) {
  return login.endsWith('[bot]') || BOT_LOGINS.has(login)
}

// Severity badge: every OCR inline comment starts with a shields.io badge like
// ![security · critical](https://img.shields.io/badge/security-critical-darkred).
// Read from the raw body BEFORE the badges are stripped, anchored to a line start
// with [ \t]* only ([\s]* would cross newlines and match a badge quoted anywhere in
// the prose): a deeper badge cannot downgrade a critical finding past the severity
// cap. Unmatched -> 'unknown' -> escalates to the reasoning LLM (fail-closed).
export function severityOf(rawBody) {
  const m = rawBody.match(/^[ \t]*!\[[^\]]*\]\(https:\/\/img\.shields\.io\/badge\/[^)\s]*[-–](critical|high|medium|low)-[a-z]+\)/im)
  return m ? m[1].toLowerCase() : 'unknown'
}

// Strip marker comments and shields.io severity badges; keep the prose finding.
export function cleanFinding(rawBody) {
  return rawBody
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/!\[[^\]]*\]\(https:\/\/img\.shields\.io[^)]*\)/g, '')
    .trim()
}

// One GraphQL review-thread node -> { skip: reason } or { candidate }.
export function classifyThread(t) {
  if (t.isResolved) return { skip: 'resolved' }
  const first = t.comments.nodes[0]
  const login = first?.author?.login || ''
  if (!first || !isBotLogin(login) || !OCR_MARKER_RE.test(first.body)) return { skip: 'not_ocr' }
  // totalCount beyond the fetched page, or an explicit hasNextPage, means replies we
  // cannot see — a human may have joined beyond comment 100, so the thread is not
  // safe to resolve without seeing the whole conversation.
  const humanReply = t.comments.totalCount > t.comments.nodes.length ||
    t.comments.pageInfo.hasNextPage === true ||
    t.comments.nodes.some((c) => !isBotLogin(c.author?.login || ''))
  if (humanReply) return { skip: 'human_replied' }
  return {
    candidate: {
      id: t.id,
      path: t.path,
      finding: cleanFinding(first.body),
      severity: severityOf(first.body),
      diffHunk: typeof first.diffHunk === 'string' ? first.diffHunk : null,
      originalLine: t.originalLine ?? null,
      // The commit OCR reviewed when it posted the finding.
      reviewedSha: first.originalCommit?.oid ?? null,
    },
  }
}

export function selectCandidates(threads) {
  const candidates = []
  const skipped = { resolved: 0, not_ocr: 0, human_replied: 0 }
  for (const t of threads) {
    const r = classifyThread(t)
    if (r.skip) skipped[r.skip]++
    else candidates.push(r.candidate)
  }
  return { candidates, skipped }
}
