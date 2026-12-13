// In-memory GitHub fake for sweep tests: trees, blobs, threads, resolutions.

import { UNCLEAR } from '../src/files.mjs'

let blobSeq = 0
export function blob(content) {
  return { sha: `blob${++blobSeq}`, content }
}

// files: { path: content } -> tree + blob map
export function repoState(files, { complete = true } = {}) {
  const entries = new Map()
  const blobs = new Map()
  for (const [path, content] of Object.entries(files)) {
    const b = blob(content)
    entries.set(path, { path, type: 'blob', mode: '100644', sha: b.sha, size: Buffer.byteLength(content) })
    blobs.set(b.sha, content)
  }
  return { tree: { entries, complete }, blobs }
}

export const BADGE = (sev) => `![bug · ${sev}](https://img.shields.io/badge/bug-${sev}-orange)`

// `rootId` numbers the comments (REST ids): the root gets rootId, replies rootId+1, +2…
export function ocrThread({ id, path, finding, severity = 'medium', replies = [], resolved = false, rootId = null }) {
  const dbId = (i) => (rootId === null ? null : rootId + i)
  const nodes = [
    { databaseId: dbId(0), author: { login: 'github-actions' }, body: `<!-- ocr-1-1-abc -->\n${BADGE(severity)}\n\n${finding}`, diffHunk: '@@ -1,1 +1,1 @@\n+flagged()', originalCommit: { oid: 'REVIEWED' } },
    ...replies.map((r, i) => ({ databaseId: dbId(i + 1), author: { login: r.login }, body: r.body })),
  ]
  return {
    id, isResolved: resolved, path, originalLine: 1,
    comments: { totalCount: nodes.length, pageInfo: { hasNextPage: false }, nodes },
  }
}

// `reviewed` is the state OCR reviewed (default: the merge-base state).
export function fakeGithub({ head, base, reviewed = base, threads, headSha = 'HEAD', mergeBase = 'BASE', currentHead = headSha }) {
  const trees = new Map([[headSha, head.tree], [mergeBase, base.tree], ['REVIEWED', reviewed.tree]])
  const blobs = new Map([...head.blobs, ...base.blobs, ...reviewed.blobs])
  const resolved = []
  const replies = []
  return {
    resolved,
    replies,
    async listThreads() { return { threads, total: threads.length } },
    async treeAt(sha) {
      if (!trees.has(sha)) throw new Error(`no tree ${sha}`)
      return trees.get(sha)
    },
    async fetchBlob(sha) {
      const c = blobs.get(sha)
      if (c === undefined) throw new Error(`no blob ${sha}`)
      return c.length > 60000 ? UNCLEAR : c
    },
    async compareToHead(baseSha) {
      return baseSha ? { mergeBase, patches: new Map() } : null
    },
    async prHead() { return currentHead },
    async resolveThread(id) { resolved.push(id); return true },
    async replyToThread(id, body) { replies.push({ id, body }) },
  }
}

export function baseCfg(overrides = {}) {
  return {
    dryRun: false, repo: 'o/r', prNumber: 1, headSha: 'HEAD', baseSha: 'BASETIP',
    maxFileChars: 60000, maxThreads: 25, delayMs: 0, wallBudgetMs: 25 * 60000,
    jevScreenActive: false, jevResolveBelow: 0.2, jevPresentAbove: 0.7,
    jevMaxSeverity: 'medium', jevConcurrency: 2, jevPaceMs: 0, jevModel: 'jev-test',
    ...overrides,
  }
}
