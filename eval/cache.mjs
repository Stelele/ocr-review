// Response cache for the replays: eval/data/cache/<hash>.json (git-ignored).
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

const CACHE = 'eval/data/cache'
mkdirSync(CACHE, { recursive: true })

export const keyOf = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)

export async function cached(key, fn) {
  const file = `${CACHE}/${key}.json`
  if (existsSync(file)) {
    try {
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch { /* a torn write from an older run: recompute */ }
  }
  const value = await fn()
  // Concurrent workers may share a key: write aside, then rename (atomic on POSIX).
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`
  writeFileSync(tmp, JSON.stringify(value))
  renameSync(tmp, file)
  return value
}
