// Build the labeled replay dataset from real OCR review threads.
//
// Labels come from the PR author's own replies on OCR threads, not from a model:
//   "Fixed in <sha>" / "Addressed in <sha>" / ...  -> `fixed` at <sha>, plus a paired
//        `still_present` case at the commit OCR originally reviewed (the finding was
//        acknowledged as real, and <sha> is what fixed it).
//   "Fixed." with no sha                            -> `fixed` at the PR's final head.
//   "Declined" / "No change" / "Doesn't apply" / "False positive" / ...
//                                                   -> `not_fixed` at the PR's final head
//        (the code was left as it is on purpose: resolving it as "fixed" would be wrong).
// Threads with no author reply have no ground truth and are left out.
//
// The output holds source code from the repos it reads, many of them private. It is
// written under eval/data/, which is git-ignored: this repo is public. Never commit it.
//
// Usage: node eval/build-dataset.mjs [--days 30] [--author @me] [--out eval/data/dataset.json]
// Auth:  the gh CLI's token (gh auth token).

import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { classifyReply } from './labels.mjs'

const { values: opts } = parseArgs({
  options: {
    days: { type: 'string', default: '30' },
    author: { type: 'string', default: '@me' },
    out: { type: 'string', default: 'eval/data/dataset.json' },
  },
})

// The output holds private code and this repo is public: only write it where git ignores it.
if (!resolve(opts.out).startsWith(resolve('eval/data') + sep)) {
  console.error(`--out must be under eval/data/ (git-ignored); got ${opts.out}`)
  process.exit(2)
}

const TOKEN = execFileSync('gh', ['auth', 'token']).toString().trim()
const OCR_MARKER_RE = /^\s*<!--\s*ocr[-_:]/
const MAX_FILE_CHARS = 60000

async function api(path, { accept, method = 'GET', body } = {}) {
  const url = path.startsWith('https://') ? path : `https://api.github.com${path}`
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Accept: accept || 'application/vnd.github+json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    if (res.status === 404 || res.status === 422) return { status: res.status, data: null }
    if (res.ok) return { status: res.status, data: accept?.includes('raw') ? await res.text() : await res.json() }
    const rateLimited = res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')
    if (attempt >= 3 || (res.status < 500 && !rateLimited)) {
      throw new Error(`${method} ${path}: HTTP ${res.status}`)
    }
    await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)))
  }
}

async function gql(query, variables) {
  const { data } = await api('/graphql', { method: 'POST', body: { query, variables } })
  if (!data || data.errors) throw new Error(`graphql: ${JSON.stringify(data?.errors)}`)
  return data.data
}

const since = new Date(Date.now() - Number(opts.days) * 86400000).toISOString().slice(0, 10)
const prs = JSON.parse(
  execFileSync('gh', [
    'search', 'prs', '--author', opts.author, '--created', `>=${since}`,
    '--limit', '1000', '--json', 'repository,number',
  ]).toString()
)
console.log(`PRs since ${since}: ${prs.length}`)

const THREADS_Q = `query($owner:String!,$name:String!,$number:Int!,$cursor:String){
  repository(owner:$owner,name:$name){ pullRequest(number:$number){
    author{login} headRefOid baseRefOid
    reviewThreads(first:50, after:$cursor){ pageInfo{hasNextPage endCursor} nodes{
      id isResolved isOutdated path originalLine
      comments(first:50){ nodes{ author{login} body diffHunk originalCommit{oid} } }
    } }
  } } }`

// --- 1. threads with an author reply, labeled ---------------------------------
const labeled = []
const tally = {}
const failedPrs = []
for (const p of prs) {
  const [owner, name] = p.repository.nameWithOwner.split('/')
  let cursor = null
  try {
  for (;;) {
    const d = await gql(THREADS_Q, { owner, name, number: p.number, cursor })
    const pr = d.repository.pullRequest
    for (const t of pr.reviewThreads.nodes) {
      const first = t.comments.nodes[0]
      if (!first || !OCR_MARKER_RE.test(first.body)) continue
      const replies = t.comments.nodes.slice(1).filter((c) => c.author?.login === pr.author?.login).map((c) => c.body)
      const label = classifyReply(replies)
      tally[label.kind] = (tally[label.kind] || 0) + 1
      if (label.kind === 'none' || label.kind === 'unknown') continue
      labeled.push({
        repo: p.repository.nameWithOwner, pr: p.number, pr_head: pr.headRefOid, pr_base: pr.baseRefOid,
        thread_id: t.id, path: t.path, original_line: t.originalLine,
        body: first.body, diff_hunk: first.diffHunk, original_commit: first.originalCommit?.oid || null,
        label, reply: replies.join('\n---\n').slice(0, 600),
      })
    }
    if (!pr.reviewThreads.pageInfo.hasNextPage) break
    cursor = pr.reviewThreads.pageInfo.endCursor
  }
  } catch (e) {
    failedPrs.push(`${p.repository.nameWithOwner}#${p.number}: ${e.message}`)
  }
}
console.log('reply classes:', tally)
if (failedPrs.length) console.log(`PRs skipped (${failedPrs.length}):`, failedPrs)

// --- 2. resolve each label to (sha, expected) cases ----------------------------
const commitCache = new Map()
async function fullSha(repo, sha) {
  const key = `${repo}@${sha}`
  if (!commitCache.has(key)) {
    const { data } = await api(`/repos/${repo}/commits/${sha}`)
    commitCache.set(key, data?.sha || null)
  }
  return commitCache.get(key)
}
const compareCache = new Map()
async function compare(repo, a, b) {
  const key = `${repo}@${a}...${b}`
  if (!compareCache.has(key)) {
    const { data } = await api(`/repos/${repo}/compare/${a}...${b}`)
    compareCache.set(key, data)
  }
  return compareCache.get(key)
}
const fileCache = new Map()
async function fileAt(repo, sha, path) {
  const key = `${repo}@${sha}:${path}`
  if (!fileCache.has(key)) {
    const enc = path.split('/').map(encodeURIComponent).join('/')
    const { data } = await api(`/repos/${repo}/contents/${enc}?ref=${sha}`, { accept: 'application/vnd.github.raw+json' })
    fileCache.set(key, typeof data === 'string' ? data : null)
  }
  return fileCache.get(key)
}

const cases = []
const dropped = {}
const drop = (why) => { dropped[why] = (dropped[why] || 0) + 1 }
for (const t of labeled) {
  const targets = []
  if (t.label.kind === 'fixed_sha') {
    let fix = null
    for (const s of t.label.shas) { fix = await fullSha(t.repo, s); if (fix) break }
    if (!fix) { drop('fix sha not found'); continue }
    targets.push({ expected: 'fixed', sha: fix })
    // Paired negative: the commit OCR reviewed, if the fix really came after it.
    if (t.original_commit && t.original_commit !== fix) {
      const cmp = await compare(t.repo, t.original_commit, fix)
      if (cmp?.status === 'ahead') targets.push({ expected: 'still_present', sha: t.original_commit })
      else drop('fix not after reviewed commit (no pair)')
    }
  } else if (t.label.kind === 'fixed_nosha') {
    targets.push({ expected: 'fixed', sha: t.pr_head })
  } else if (t.label.kind === 'declined') {
    targets.push({ expected: 'not_fixed', sha: t.pr_head })
  }
  for (const { expected, sha } of targets) {
    const cmp = await compare(t.repo, t.pr_base, sha)
    const mergeBase = cmp?.merge_base_commit?.sha || null
    const head = await fileAt(t.repo, sha, t.path)
    const base = mergeBase ? await fileAt(t.repo, mergeBase, t.path) : null
    const reviewed = t.original_commit ? await fileAt(t.repo, t.original_commit, t.path) : null
    const patch = mergeBase
      ? (await compare(t.repo, mergeBase, sha))?.files?.find((f) => f.filename === t.path)?.patch ?? null
      : null
    if (head !== null && head.length > MAX_FILE_CHARS) { drop('head file over budget'); continue }
    cases.push({
      id: `${t.repo}#${t.pr}:${t.thread_id}:${expected}`,
      repo: t.repo, pr: t.pr, thread_id: t.thread_id, path: t.path,
      expected, label_kind: t.label.kind, reply: t.reply,
      body: t.body, diff_hunk: t.diff_hunk, original_line: t.original_line,
      sha, merge_base: mergeBase, head, base, patch,
      reviewed_sha: t.original_commit, reviewed,
    })
  }
}
console.log('dropped:', dropped)
const byExpected = {}
for (const c of cases) byExpected[c.expected] = (byExpected[c.expected] || 0) + 1
console.log(`cases: ${cases.length}`, byExpected, `repos: ${new Set(cases.map((c) => c.repo)).size}`)

mkdirSync(dirname(opts.out), { recursive: true })
writeFileSync(opts.out, JSON.stringify({ built_at: new Date().toISOString(), since, cases }, null, 1))
console.log(`wrote ${opts.out}`)
