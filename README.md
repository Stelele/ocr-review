# ocr-review (shared)

Reusable self-test marker -8f3- [`workflow_call`](https://docs.github.com/en/actions/using-workflows/reusing-workflows)
workflow that runs [OpenCodeReview](https://github.com/alibaba/open-code-review)
on pull requests, with the account-wide tuned configuration:

- `incremental` — never re-posts a finding whose (path, line) already has a bot comment
- `checkpoint_range` — the next push reviews only what changed since the last reviewed head
- `resolve_outdated` — auto-resolves the bot's own stale threads (caller must grant `contents: write`)
- `verdict sweeper` (a JavaScript action in [`sweeper/`](sweeper/), called by the workflow) — after the review, each
  unresolved OCR-owned thread is judged against the **current head version of the file**
  (fetched via the git trees API, so existence is verified and paths never hit
  URL-encoding edge cases); threads whose finding no longer holds are resolved on a
  confident "fixed" whose **evidence quote is verified verbatim against the head file**.
  Catches in-place fixes, which never become `outdated` and so are invisible to
  `resolve_outdated`. Fail-closed: non-OCR threads, low-confidence and unclear verdicts
  are left alone. One cheap LLM call per lingering thread. The
  step is `continue-on-error` and **skipped for fork PRs** (fork file content is
  attacker-controlled input to the verdict LLM).
- `conversation pass` (**on by default**; `VERDICT_CONVERSATIONS=false` opts a repo out,
  `VERDICT_MAX_CONVERSATIONS` caps agent runs per sweep, default 10) — OCR threads a
  human replied to are checked by a **read-only OpenCode agent** (read/grep/glob/list
  only) in a shallow checkout of the head. A verified "fixed in …" or a well-founded
  decline is resolved with a note; a claim the code contradicts gets a pushback reply
  that quotes the code (two turns at most); the human's answer to the second settles
  it and the thread is resolved. Every quote is checked by code against the real file
  before anything is posted. A reply starts its own short run (the dispatcher's
  `pull_request_review_comment` trigger) that judges just that thread, so the answer
  comes in minutes instead of on the next push; it skips the review and the first pass.
- `two-stage gate` (**on by default**; a repo opts out by setting the `VERDICT_JEV_SCREEN`
  variable to `"false"`) —
  stage 1 screens every unresolved thread with a **calibrated Noul** (`jev-1.13-free` via
  OpenCode's System One endpoint — hardcoded, *not* a variable, so a settings-writable
  value can never repoint a request that carries code and the token — sharing the
  existing `OCR_LLM_TOKEN` secret), batched per file: `noul < VERDICT_JEV_RESOLVE_BELOW`
  (default 0.2) **and** severity ≤ medium **and** the file changed vs merge-base →
  resolve without a reasoning-LLM call; `noul > VERDICT_JEV_PRESENT_ABOVE` (default 0.7)
  → keep open without one; everything else (middle band, high/critical severity, badge
  less findings, unchanged files) escalates to stage 2. Measured on 608 real threads
  (15 labeled + a 594-thread backlog replay): **zero false resolves below 0.2**, errors
  are one-directional (threads stay open), and 70% of threads decided without the
  reasoning LLM (594 threads judged in 0.8 min at $0 on the free tier). Jev failures
  fall through to stage 2.
- `route_severity_below: low` + `route_categories: style,documentation,other` — noise goes to the sticky summary; inline comments stay actionable

## One config, everywhere

Edit the reviewer configuration **only here**. Each consumer repo's
`.github/workflows/ocr-review.yml` is a dispatcher:

```yaml
name: ocr-review
on:
  pull_request:
    types: [opened, synchronize, reopened]
  # a reply in a review thread: the bot judges that thread within minutes
  pull_request_review_comment:
    types: [created]

permissions:
  contents: write   # resolve_outdated needs it
  pull-requests: write

jobs:
  review:
    name: ai code review
    uses: Stelele/ocr-review/.github/workflows/ocr-review.yml@main
    secrets: inherit   # OCR_LLM_URL / OCR_LLM_TOKEN / OCR_LLM_MODEL of that repo
```

### Bumping the pinned action

```sh
gh api repos/alibaba/open-code-review/releases/latest --jq .target_commitish
```

then update the `uses:` SHA below, push a PR, and confirm a green self-run here.

## Working on the verdict sweeper

The sweeper is plain Node (no dependencies) in `sweeper/src/`:

| File | What it holds |
|---|---|
| `config.mjs` | environment → config, with the notes and fatal errors |
| `threads.mjs` | which threads are OCR-owned candidates (pure) |
| `files.mjs` | which files may be judged (pure) |
| `jev.mjs` | stage 1: the Noul screen request and its bands |
| `verdict.mjs` | stage 2: prompt, response parsing and the evidence gate (pure) |
| `llm.mjs`, `github.mjs` | network calls, with retries |
| `sweep.mjs` | the run itself; every dependency is injected |
| `conversation.mjs` | whose turn it is on a human-replied thread (pure) |
| `decision.mjs` | the agent's decision: parse, gate against the code, format replies (pure) |
| `agent.mjs`, `checkout.mjs` | running the OpenCode agent, and its checkout of the head |
| `converse.mjs` | the conversation pass; every dependency is injected |
| `main.mjs` | wiring for the action |

```sh
npm test                                   # unit tests, no network
VERDICT_DRY_RUN=true node sweeper/src/main.mjs   # a live dry run; needs the OCR_* env (see config.mjs)
```

The workflow references the action at `@main`, so a change to `sweeper/` takes effect
for every caller when it merges. Run the replay (below) before merging a change to a
prompt or a gate.
