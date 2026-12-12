// GitHub access for the sweeper: REST + GraphQL with bounded retries, git trees and
// blobs (cached), merge-base, PR head, thread listing and resolution.
// All I/O goes through `fetchImpl`, so tests can pass a fake.

import { UNCLEAR } from './files.mjs'

// Backoff between retry attempts; honors Retry-After when the server sends it.
export async function sleepAndRetry(sleep, attempt, res) {
  let ms = attempt * 1000
  if (res) {
    const ra = res.headers?.get?.('retry-after')
    if (ra && Number.isFinite(Number(ra))) ms = Math.max(ms, Number(ra) * 1000)
  }
  await sleep(ms + Math.floor(Math.random() * 250))
}

export function createGithub({ token, repo, fetchImpl = fetch, sleep, log, timeoutMs = 30000, maxFileChars = 60000 }) {
  const [owner, name] = repo.split('/')

  // Shared GitHub fetch with bounded retries: honors Retry-After on 429, retries
  // 5xx, network blips and non-JSON 200 bodies (proxies), 2 retries max. GraphQL
  // errors are semantic, not transient — they throw on first sight.
  async function githubJson(url, init) {
    let lastRes = null
    let lastErr = null
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await sleepAndRetry(sleep, attempt, lastRes)
      lastRes = null
      lastErr = null
      let res
      try {
        res = await fetchImpl(url, {
          ...init,
          signal: AbortSignal.timeout(timeoutMs),
          headers: { Authorization: `Bearer ${token}`, ...(init?.headers || {}) },
        })
      } catch (e) {
        lastErr = e // network blip / timeout — transient
        continue
      }
      if (res.ok) {
        try {
          return await res.json()
        } catch (e) {
          lastErr = e // non-JSON 200 body (proxy) — treat as transient
          lastRes = res
          continue
        }
      }
      lastRes = res
      // Retry transient failures: rate limits (429, and the 403 secondary rate limit —
      // GitHub signals it with a Retry-After header OR a JSON body mentioning it) and
      // server errors.
      const retryAfter = res.headers?.get?.('retry-after')
      const rateLimited = res.status === 429 || (res.status === 403 && retryAfter)
      if (!rateLimited && res.status === 403) {
        try {
          const bodyText = await res.text()
          if (/secondary rate limit/i.test(bodyText)) {
            log('GitHub secondary rate limit (403 body, no Retry-After); backing off')
            await sleepAndRetry(sleep, attempt + 2, res)
            continue
          }
        } catch { /* body unreadable: treat as permanent below */ }
      }
      if (!rateLimited && res.status < 500) break // permanent: do not retry
    }
    if (lastRes) {
      if (lastRes.ok) {
        throw new Error(`${init?.method || 'GET'} ${url}: non-JSON 200 body on every attempt (proxy/LB?), last error: ${lastErr ? lastErr.message : 'unknown'}`)
      }
      throw new Error(`${init?.method || 'GET'} ${url}: HTTP ${lastRes.status}${lastErr ? ` (${lastErr.message})` : ''}`)
    }
    throw new Error(`${init?.method || 'GET'} ${url}: ${lastErr ? lastErr.message : 'failed'}`)
  }

  async function gql(query, variables = {}) {
    const data = await githubJson('https://api.github.com/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    })
    if (data.errors || !data.data) throw new Error(`graphql: ${JSON.stringify(data.errors || data)}`)
    return data.data
  }

  async function rest(path, accept) {
    return githubJson(`https://api.github.com${path}`, {
      headers: { Accept: accept || 'application/vnd.github+json' },
    })
  }

  // --- trees and blobs ---------------------------------------------------------
  async function fetchTree(sha) {
    const tree = await rest(`/repos/${repo}/git/trees/${sha}?recursive=1`)
    // `truncated` is the documented git-trees signal. If the shape ever changes,
    // treating the tree as complete would be dangerous — so check only the known
    // field and log anything unexpected rather than guessing.
    if (tree.truncated === true) {
      log('warning: tree is truncated; missing paths will be judged unclear, not deleted')
      return { entries: new Map(tree.tree.map((e) => [e.path, e])), complete: false }
    }
    if (tree.truncated !== undefined && tree.truncated !== false) {
      log(`warning: unexpected git-trees truncation field: ${JSON.stringify(tree.truncated)}`)
    }
    return { entries: new Map(tree.tree.map((e) => [e.path, e])), complete: true }
  }

  const treeCache = new Map()
  async function treeAt(sha) {
    if (!treeCache.has(sha)) treeCache.set(sha, await fetchTree(sha))
    return treeCache.get(sha)
  }

  // Blob cache: a file with N unresolved threads is fetched once per run, not once
  // per thread per stage (screen + verdict + base-version check).
  const blobCache = new Map()
  async function fetchBlob(sha) {
    if (blobCache.has(sha)) return blobCache.get(sha)
    const blob = await rest(`/repos/${repo}/git/blobs/${sha}`, 'application/vnd.github+json')
    if (blob.encoding !== 'base64') throw new Error(`blob ${sha}: unexpected encoding ${blob.encoding}`)
    const text = Buffer.from(blob.content, 'base64').toString('utf8')
    let result = text
    if (text.length > maxFileChars) {
      log(`file exceeds ${maxFileChars} chars, skipping (fail-closed)`)
      result = UNCLEAR
    }
    blobCache.set(sha, result)
    return result
  }

  // --- PR facts ----------------------------------------------------------------
  // True merge-base of the PR (base tip is NOT the merge-base; a moved base branch
  // would make the evidence-is-new-code gate compare against unrelated content and
  // spuriously reject valid resolutions). Falls back to the base tip. Also keeps the
  // per-file patches of merge-base..head for the judge's context.
  let compareCache = null
  async function compareToHead(baseSha, headSha) {
    if (!baseSha) return null
    if (compareCache === null) {
      try {
        const cmp = await rest(`/repos/${repo}/compare/${baseSha}...${headSha}`)
        compareCache = {
          mergeBase: cmp.merge_base_commit?.sha || baseSha,
          patches: new Map((cmp.files || []).map((f) => [f.filename, typeof f.patch === 'string' ? f.patch : null])),
        }
      } catch (e) {
        log(`merge-base lookup failed (${e.message}); falling back to base tip`)
        compareCache = { mergeBase: baseSha, patches: new Map() }
      }
    }
    return compareCache
  }

  async function prHead(number) {
    const d = await gql(
      `query($owner: String!, $name: String!, $number: Int!) {
        repository(owner: $owner, name: $name) {
          pullRequest(number: $number) { headRefOid }
        }
      }`,
      { owner, name, number }
    )
    return d.repository.pullRequest.headRefOid
  }

  // Raw review threads, paginated: a PR can have more than 100 threads, and silently
  // missing the rest would be exactly the staleness the sweeper exists to clear.
  async function listThreads(number) {
    const threads = []
    let cursor = null
    let total = 0
    for (;;) {
      const data = await gql(
        `query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
          repository(owner: $owner, name: $name) {
            pullRequest(number: $number) {
              reviewThreads(first: 100, after: $cursor) {
                totalCount
                pageInfo { hasNextPage endCursor }
                nodes {
                  id
                  isResolved
                  path
                  originalLine
                  comments(first: 100) {
                    totalCount
                    pageInfo { hasNextPage }
                    nodes { databaseId author { login } body diffHunk originalCommit { oid } }
                  }
                }
              }
            }
          }
        }`,
        { owner, name, number, cursor }
      )
      const conn = data.repository.pullRequest.reviewThreads
      total = conn.totalCount
      threads.push(...conn.nodes)
      if (!conn.pageInfo.hasNextPage) break
      if (!conn.pageInfo.endCursor) {
        log(`warning: pagination ended without cursor after ${threads.length} of ${total} threads`)
        break
      }
      cursor = conn.pageInfo.endCursor
    }
    if (threads.length < total) {
      log(`warning: enumerated ${threads.length} of ${total} threads — the remainder will not be judged this run`)
    }
    return { threads, total }
  }

  async function resolveThread(id) {
    const data = await gql(
      `mutation($id: ID!) {
        resolveReviewThread(input: { threadId: $id }) {
          thread { isResolved }
        }
      }`,
      { id }
    )
    return data.resolveReviewThread.thread.isResolved
  }

  async function replyToThread(id, body) {
    await gql(
      `mutation($id: ID!, $body: String!) {
        addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $id, body: $body }) {
          comment { id }
        }
      }`,
      { id, body },
    )
  }

  return { gql, rest, treeAt, fetchBlob, compareToHead, prHead, listThreads, resolveThread, replyToThread }
}
