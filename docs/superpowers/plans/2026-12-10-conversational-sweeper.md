# Conversational Verdict Sweeper Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** OCR threads a human replied to are verified by a read-only OpenCode agent: true claims are resolved with a note, false ones get at most two pushback replies, and the human's third word settles (resolves) the thread.

**Architecture:** A pure state machine reads each human-replied thread's comments and decides whose turn it is. On the bot's turn an OpenCode agent, run in a worktree of the PR head with read-only tools, returns a JSON decision; code (not the model) verifies its quote before anything is posted or resolved. It runs after the existing sweep in the same action; unreplied threads are untouched.

**Tech Stack:** Node 24 ESM, no npm dependencies (`node:test`); OpenCode v2 CLI (`opencode run --format json`); GitHub GraphQL (`addPullRequestReviewThreadReply`, `resolveReviewThread`).

**Spec:** `docs/superpowers/specs/2026-12-10-conversational-sweeper-design.md`

## Global Constraints

- Bot turn marker, exactly: `<!-- ocr-sweeper:turn=N -->` (N = 1 or 2), on the first line of every pushback reply; resolve notes carry `<!-- ocr-sweeper:note -->` instead.
- At most 2 bot turns per thread; after a human replies to turn 2 the thread is resolved with no model call and no further post.
- Every accept/pushback is gated by code: the quote must exist (whitespace-insensitive, `squash` from `sweeper/src/verdict.mjs`) in the named file at head; an accepted fix additionally passes `checkEvidence` (new since review, not at merge-base).
- Agent tools: read, grep, glob, list only (`permissions` rules from `eval/opencode/opencode.json`); `OPENCODE_DISABLE_PROJECT_CONFIG=1` always (the PR head must not configure the agent).
- New knobs: `VERDICT_CONVERSATIONS` (default on; `false/0/no/off` disables), `VERDICT_MAX_CONVERSATIONS` (default 10). `VERDICT_DRY_RUN=true` posts and resolves nothing.
- Fork PRs stay skipped (workflow `if:` unchanged). A moved PR head skips all posting and resolving.
- No npm dependencies in `sweeper/`.

## Review Focus

1. The agent's `reply` contains `<!-- ocr-sweeper:turn=2 -->` or any HTML comment → stripped before posting, so it cannot forge conversation state.
2. The agent's `reply` contains `@someone` → posted as `` `@someone` `` (no notification).
3. A reply with no claim (`@3.txt`, "looking into it") → decision `no_claim`, nothing posted, nothing resolved.
4. A thread where a third-party bot (not OCR, not a human) commented → ignored for turn counting; only humans and our marked replies count.
5. The agent names a file outside the repo (absolute path, `..`) or a missing file → gate rejects, no action.

---

### Task 1: Conversation state machine

**Files:**
- Create: `sweeper/src/conversation.mjs`
- Modify: `sweeper/src/threads.mjs` (export a selector for human-replied OCR threads)
- Test: `sweeper/test/conversation.test.mjs`

**Interfaces:**
- Produces: `conversationState(thread) -> { state: 'bot_turn', turn: 1|2 } | { state: 'settled' } | { state: 'waiting' } | { state: 'skip', reason: string }`; `BOT_TURN_RE = /^\s*<!--\s*ocr-sweeper:turn=(\d)\s*-->/`; `BOT_NOTE_RE = /^\s*<!--\s*ocr-sweeper:note\s*-->/`; `selectConversations(threads) -> Array<{ id, path, finding, severity, diffHunk, reviewedSha, conversation: Array<{ who: 'ocr'|'bot'|'human', turn?: number, body }>, state }>` (only unresolved OCR-owned threads with at least one human comment and `state` not `skip`).

- [ ] **Step 1: Write the failing tests** — `conversationState` on: one human reply → `bot_turn 1`; human, bot turn 1 → `waiting`; human, bot 1, human → `bot_turn 2`; human, bot 1, human, bot 2, human → `settled`; human, bot 1, human, bot 2 → `waiting`; a thread whose bot comments include a `<!-- ocr-sweeper:note -->` (someone unresolved it and replied) → `settled`, never `bot_turn`; a third-party `[bot]` comment between human replies does not change the result; comments.totalCount > nodes.length → `skip` with reason `'conversation beyond the first 100 comments'`; resolved thread or non-OCR first comment → `skip`.
- [ ] **Step 2:** `npm test` → the new file fails (module missing).
- [ ] **Step 3:** Implement. A bot reply is a comment by `isBotLogin(login)` whose body matches `BOT_TURN_RE`; the first comment is `ocr`; any non-bot login is `human`; other bot comments are dropped. State is decided by the last non-dropped comment and the highest bot turn.
- [ ] **Step 4:** `npm test` → all pass.
- [ ] **Step 5:** Commit `feat(sweeper): conversation state for human-replied threads`.

### Task 2: Decision gate and reply text

**Files:**
- Create: `sweeper/src/decision.mjs`
- Test: `sweeper/test/decision.test.mjs`

**Interfaces:**
- Consumes: `squash`, `checkEvidence`, `extractVerdictJson`-style balanced parsing from `sweeper/src/verdict.mjs` (export `balancedObjects` and `escapeControlInStrings` already exist).
- Produces:
  - `parseDecision(text) -> { decision: 'accept'|'pushback'|'unclear'|'no_claim', claim: 'fixed'|'declined'|null, evidencePath: string|null, evidence: string, reply: string }` (throws when no object with a valid `decision` is found; later objects win, as in `extractVerdictJson`).
  - `async gateDecision({ d, finding, readHead(path) -> Promise<string|null>, loadBase(path), loadReviewed(path) }) -> { path, line }` — throws with the reason on any failure.
  - `lineOf(content, quote) -> number` (1-based line of the first squashed match).
  - `formatReply({ turn, text, link }) -> string` and `formatResolveNote({ kind: 'verified'|'accepted'|'settled', text, link }) -> string` (first line `<!-- ocr-sweeper:note -->`).

- [ ] **Step 1: Write the failing tests:**
  - `gateDecision` rejects: evidencePath `'/etc/passwd'` and `'../x'` (`/escapes the repo/`), missing file (`/not found at head/`), quote absent (`/not found in/`), quote shorter than 12 squashed chars; accepts a pushback/decline quote that exists; accepted `claim: 'fixed'` additionally runs `checkEvidence` (a quote already in the reviewed version → rejects with `/already in the reviewed code/`).
  - `formatReply({ turn: 2, text: 'See <!-- ocr-sweeper:turn=1 --> and @gift', link: 'a.js:3' })` starts with `<!-- ocr-sweeper:turn=2 -->\n`, contains no other `<!--`, contains `` `@gift` ``, ends with `a.js:3`, and is at most 1500 characters.
  - `parseDecision` handles raw tabs in `evidence` and prose before the JSON.
- [ ] **Step 2:** `npm test` → fails.
- [ ] **Step 3:** Implement. `link` is built by the caller as `` `path:line` ``; `formatResolveNote` texts: verified → `Verified: <text>`, accepted → `Accepted: <text>`, settled → `Leaving this with you — still unverified: <text>`; both formatters strip HTML comments and neutralise `@mentions`, then cap the text at 1500 characters.
- [ ] **Step 4:** `npm test` → pass.
- [ ] **Step 5:** Commit `feat(sweeper): gate and format conversation decisions`.

### Task 3: The agent runner (moved out of eval)

**Files:**
- Create: `sweeper/src/agent.mjs`, `sweeper/agent/verdict-judge.json` (the agent definition; content of `eval/opencode/opencode.json` with the system prompt rewritten for conversations)
- Modify: `eval/opencode-judge.mjs` (import `runAgent` from `sweeper/src/agent.mjs` instead of its own copy)
- Test: `sweeper/test/agent.test.mjs`

**Interfaces:**
- Produces: `runAgent({ dir, prompt, session?, timeoutMs, env, bin = 'opencode' }) -> Promise<{ final: string, tools: string[], tokens: number, session: string|null }>`; `buildConversationPrompt({ finding, path, diffHunk, patch, conversation, turn }) -> string`; `agentEnv({ configJson, apiKey }) -> object` returning `{ OPENCODE_CONFIG_CONTENT, OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_API_KEY }`.

- [ ] **Step 1: Write the failing tests:** `runAgent` with `bin` pointing at a fixture script `sweeper/test/fixtures/fake-opencode.mjs` that prints three JSON event lines (step_start, text, step_finish) → returns the text as `final` and the sessionID; a fixture that exits without text → rejects with `/no answer/`; `agentEnv` always sets `OPENCODE_DISABLE_PROJECT_CONFIG: '1'`; `buildConversationPrompt` includes every conversation entry labeled `REVIEWER`/`HUMAN`/`YOU (turn N)` and says this is turn N of 2.
- [ ] **Step 2:** `npm test` → fails.
- [ ] **Step 3:** Implement from `eval/opencode-judge.mjs`'s `runAgent` (spawn, JSON events, timeout cleared on close and on error). The system prompt in `verdict-judge.json` asks for exactly the `parseDecision` shape and states: `accept` only when the code proves the claim; `pushback` must cite code that contradicts it; `unclear` when it cannot tell; `no_claim` when the human reply makes no checkable claim; on turn 2, accept if the human's new argument holds.
- [ ] **Step 4:** `npm test` → pass.
- [ ] **Step 5:** Commit `feat(sweeper): read-only OpenCode agent runner`.

### Task 4: Spike — OpenCode in the CI container

**Files:**
- Create: `scripts/spike-opencode-ci.sh` (throwaway; deleted in Task 6)

- [ ] **Step 1:** In `docker run --rm node:24-bookworm@sha256:9d266751ca3d7fdbe651c878ffd5ad0a42fed49a18c283509267c97f025b7496`, install OpenCode v2 pinned to the local version (`opencode --version` → 2.4.3) and record the exact install command that works (official install script with a version, or the release tarball by URL + sha256).
- [ ] **Step 2:** In that container, run `opencode run --standalone --archived --format json --agent verdict-judge "say hi as JSON"` with only `agentEnv(...)` variables set (`OPENCODE_API_KEY` = the Go key) and no `~/.config`/`~/.local` state. Expected: a `text` event and exit 0. Record which variable carried the credential.
- [ ] **Step 3:** Write both findings into the spec's "Left to the builder" section, replacing the open items. Commit `docs: how OpenCode installs and authenticates in the CI container`.

### Task 5: Conversation pass in the sweep

**Files:**
- Create: `sweeper/src/converse.mjs`
- Modify: `sweeper/src/github.mjs` (add `replyToThread(threadId, body) -> Promise<void>` via `addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId, body })`), `sweeper/src/config.mjs` (`conversations`, `maxConversations`), `sweeper/src/main.mjs` (run after `runSweep`), `sweeper/test/fakes.mjs` (record replies; human replies in `ocrThread`)
- Test: `sweeper/test/converse.test.mjs`

**Interfaces:**
- Consumes: Tasks 1–3.
- Produces: `async runConversations({ cfg, github, threads, agent: (args) => Promise<{ final }>, readHead, loadBase, loadReviewed, headMoved, sleep, log, now }) -> { judged, verified, accepted, pushed_back, settled, unclear, no_claim, failures, deferred }`.

- [ ] **Step 1: Write the failing tests** (fake GitHub, fake `agent` returning canned JSON):
  - true "Fixed in abc1234" + agent `accept` with a quote new since review → one reply posted (the note: first line `<!-- ocr-sweeper:note -->`, then `Verified:` …) and the thread resolved.
  - agent `pushback` with a real quote → reply posted with turn=1 marker and `` `path:line` ``; thread not resolved.
  - state `settled` → resolved with a `Leaving this with you` note, agent never called.
  - state `waiting` → nothing.
  - `no_claim` and `unclear` → nothing posted or resolved.
  - gate failure (quote absent) → nothing posted, `failures` 1.
  - `cfg.dryRun` → nothing posted or resolved; counts still reported.
  - `headMoved: true` → nothing posted or resolved.
  - more than `maxConversations` bot-turn threads → the rest counted in `deferred`, agent called `maxConversations` times.
- [ ] **Step 2:** `npm test` → fails.
- [ ] **Step 3:** Implement. Order per thread: state → (settled: note + resolve) → agent → `parseDecision` → `gateDecision` → post (`formatReply` or `formatResolveNote`) → resolve when accepted. Wall budget shared with the sweep (`cfg.wallBudgetMs` from the same `startedAt`). `main.mjs`: build the worktree (`git worktree add --detach "$RUNNER_TEMP/ocr-head" $OCR_HEAD_SHA` from `$GITHUB_WORKSPACE`, removed in a `finally`), `readHead(path)` reads from it after rejecting absolute/`..` paths.
- [ ] **Step 4:** `npm test` → pass.
- [ ] **Step 5:** Commit `feat(sweeper): verify human replies, push back, settle`.

### Task 6: Workflow wiring

**Files:**
- Modify: `.github/workflows/ocr-review.yml` (an install step before the sweeper using the command from Task 4, pinned; env `VERDICT_CONVERSATIONS`, `VERDICT_MAX_CONVERSATIONS`; comment block), `sweeper/action.yml` (description)
- Delete: `scripts/spike-opencode-ci.sh`

- [ ] **Step 1:** Add the install step (`continue-on-error: true`; the sweeper logs `conversations disabled: opencode not installed` and skips the pass when `opencode --version` fails).
- [ ] **Step 2:** Run the action locally against njeremoto-operations#94 with `VERDICT_DRY_RUN=true` (`source` the env as in PR #10's dry run, plus `GITHUB_WORKSPACE` pointing at a local clone). Expected: `conversations judged=N` with N ≥ 1 and the would-post texts in the log.
- [ ] **Step 3:** Commit `ci: install OpenCode and enable the conversation pass`.

### Task 7: Conversation replay

**Files:**
- Create: `eval/converse-replay.mjs`
- Modify: `eval/README.md` (how to run it; results table)

**Interfaces:**
- Consumes: `runConversations` (Task 5) with a per-case fake GitHub, `runAgent` (Task 3) with real worktrees as in `eval/opencode-judge.mjs`, the cache helpers from `eval/replay.mjs` (move `cached`/`keyOf` into `eval/cache.mjs`).

- [ ] **Step 1:** Build three case sets from `eval/data/dataset.json` with the real reply text: true fix claims (`fixed` cases), false fix claims (same thread judged at `reviewed_sha`), declines (`not_fixed`).
- [ ] **Step 2:** Run with `--limit 5` → report prints.
- [ ] **Step 3:** Run in full. Report: accept rate on true claims, pushback rate on false claims, pushback rate on declines, and every pushback on a decline with its reply text.
- [ ] **Step 4:** Write the numbers into `eval/README.md`. Commit `test(eval): replay human-replied threads through the conversation pass`.

### Task 8: Record the decision

- [ ] **Step 1:** On a `post/*` branch of the hivemind board, `hm post --kind decision --topics review,ocr --projects ocr-review` superseding ADR 0056's "human engagement always wins", with the four required sections; `## The cost` names the decline pushback rate from Task 7.
- [ ] **Step 2:** Update `README.md` (this repo): the verdict sweeper bullet describes the conversation pass and its two knobs.
- [ ] **Step 3:** Commit `docs: the conversation pass`.
