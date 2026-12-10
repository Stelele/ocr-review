// Response cache for the replays: eval/data/cache/<hash>.json (git-ignored).
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'

const CACHE = 'eval/data/cache'
mkdirSync(CACHE, { recursive: true })

export const keyOf = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)

export async function cached(key, fn) {
  const file = `${CACHE}/${key}.json`
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'))
  const value = await fn()
  writeFileSync(file, JSON.stringify(value))
  return value
}
