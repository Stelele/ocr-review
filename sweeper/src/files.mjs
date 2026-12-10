// Which files the sweeper may judge, decided from git tree entries. Pure.

// Sentinel: file existence/content cannot be established well enough to judge (tree
// truncated, non-file entry, oversized content). Must never yield a "fixed" verdict.
export const UNCLEAR = Symbol('unclear')

// Machine-generated content is never worth an LLM verdict: it bloats tokens and can
// carry semi-sensitive data. Extension denylist plus well-known lockfiles and
// minified bundles.
export const BINARYISH_RE = /\.(png|jpe?g|gif|webp|avif|ico|svgz?|woff2?|ttf|otf|eot|zip|gz|tgz|tar|7z|rar|pdf|docx?|xlsx?|pptx?|mp4|mp3|wav|ogg|webm|mov|bin|exe|dll|so|dylib|wasm|class|jar|node|pyc|dat|db|sqlite3?)$/i
export const GENERATED_RE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|composer\.lock|Cargo\.lock|poetry\.lock|Gemfile\.lock|bun\.lockb|\.DS_Store)$|\.min\.(js|css)$/i

const isPlainFile = (entry) => entry.type === 'blob' && entry.mode !== '120000' && entry.mode !== '160000'

// Head lookup. Returns null (verified deletion from a COMPLETE tree), UNCLEAR (cannot
// judge), or { sha, size } for a plain text file.
export function headFile(tree, path, { maxFileChars, log = () => {} }) {
  const entry = tree.entries.get(path)
  if (!entry) {
    // Missing from the tree: a real deletion only if the tree is complete; otherwise
    // existence is unknown and the finding must stay open. A path renamed away is
    // treated the same as a deletion, consistent with GitHub's own isOutdated
    // semantics — a fresh review of the renamed location re-reports the finding.
    return tree.complete ? null : UNCLEAR
  }
  if (!isPlainFile(entry)) {
    // Directory, symlink (a symlink IS a blob with mode 120000 — its "content" is the
    // target path string, not file content), or submodule: cannot judge.
    log(`${path}: head entry is ${entry.type}/mode ${entry.mode}, not a regular file; skipping`)
    return UNCLEAR
  }
  // entry.size is BYTES. UTF-8 needs up to 4 bytes per char, so only size above 4x
  // the char budget GUARANTEES an oversized file; anything below is checked exactly
  // after decode (fetchBlob is authoritative). This is a cheap pre-filter.
  if (entry.size != null && entry.size > 4 * maxFileChars) {
    log(`${path}: ${entry.size} bytes exceeds the ${maxFileChars} char budget, skipping (fail-closed)`)
    return UNCLEAR
  }
  if (BINARYISH_RE.test(path) || GENERATED_RE.test(path)) {
    log(`${path}: machine-generated or binary content is not sent to the LLM; skipping`)
    return UNCLEAR
  }
  return { sha: entry.sha, size: entry.size }
}

// Base lookup for the evidence check. Same guards as headFile, so a file accepted at
// head is not rejected at base for a different threshold. Returns null (absent from a
// complete tree), UNCLEAR, or the entry.
export function baseEntry(tree, path, { maxFileChars }) {
  const entry = tree.entries.get(path)
  if (!entry) return tree.complete ? null : UNCLEAR
  if (!isPlainFile(entry)) return UNCLEAR
  if (entry.size != null && entry.size > 4 * maxFileChars) return UNCLEAR
  return entry
}
