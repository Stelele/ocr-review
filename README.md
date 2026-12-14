# ocr-review

An AI code reviewer for GitHub pull requests that you set up once and reuse in every
repo.

This repo holds a [reusable workflow](https://docs.github.com/en/actions/using-workflows/reusing-workflows)
(`.github/workflows/ocr-review.yml`). It runs
[OpenCodeReview](https://github.com/alibaba/open-code-review) (OCR) on each pull request,
and then runs a **verdict sweeper** (`sweeper/`) that tidies up the review threads
afterwards. Each repo that wants reviews adds a small dispatcher workflow that calls this
one. To change how every repo is reviewed, you edit this repo and nowhere else.

- [What happens on a pull request](#what-happens-on-a-pull-request)
- [Set up a repo](#set-up-a-repo)
- [Configuration reference](#configuration-reference)
- [Replying to the bot](#replying-to-the-bot)
- [Limitations](#limitations)
- [Troubleshooting](#troubleshooting)
- [Maintaining this repo](#maintaining-this-repo)

## What happens on a pull request

```
PR opened / pushed ──► 1. OCR reviews the diff, posts inline comments + a sticky summary
                      2. Sweeper, first pass: resolves OCR threads whose finding is fixed in the head
                      3. Sweeper, conversation pass: answers OCR threads a human replied to

Reply in an OCR thread ──► only step 3, for that one thread (answer within minutes)
```

**1. The review.** OCR reviews the PR diff with your LLM. The workflow sets it up to keep
noise down:

| Setting | Effect |
|---|---|
| `incremental` | never posts a second comment on a (path, line) that already has a bot comment |
| `checkpoint_range` | on the next push, reviews only what changed since the last reviewed head |
| `resolve_outdated` | resolves the bot's own threads whose lines left the diff |
| `route_severity_below: low`, `route_categories: style,documentation,other` | sends low-value findings to the sticky summary, so inline comments stay actionable |

**2. The first pass: resolve fixed findings.** `resolve_outdated` misses the most common
kind of fix, an edit of the commented lines themselves: GitHub never marks those threads
outdated. The sweeper checks each unresolved OCR thread that has no human reply against the
**current head version of the file**:

- A file byte-identical to the version OCR reviewed is skipped: nothing was fixed in it.
- **Stage 1, the screen** (on by default): a calibrated yes/no model (`jev-1.13-free` on
  OpenCode's System One endpoint) scores every thread in one batched request per file.
  If the chance that the finding still holds is below 0.2, the finding is low or medium
  severity, and the file changed against the merge base, the thread is resolved. Above 0.7
  it stays open. Everything else goes to stage 2.
- **Stage 2, the reasoning LLM** (your `OCR_LLM_MODEL`) sees the finding, the reviewed hunk
  and the PR's diff for the file. It may resolve a thread only on a confident "fixed",
  backed by a quote of new code that the sweeper checks **word for word against the head
  file**. Critical and high findings always come here.

On 608 real threads the screen made no false resolves below 0.2 and decided 70% of
threads without the reasoning LLM. The replay on 179 labeled threads (see
[`eval/README.md`](eval/README.md)) resolves 87% of real fixes, with 1 false resolve in
103 negatives.

**3. The conversation pass** (on by default). When someone replies in an OCR thread, a
**read-only OpenCode agent** (read, grep, glob and list only) checks the reply against a
shallow checkout of the head:

- a verified "fixed", or a well-founded decline, resolves the thread with a short note;
- a claim the code contradicts gets a reply that quotes the code (two such replies at most);
- the human's answer to the second reply settles it, and the thread is resolved.

Code checks every quote against the real file before anything is posted.

**Fail-closed.** When in doubt, the sweeper leaves a thread open. It skips threads
that OCR didn't post, low-confidence or unclear verdicts, quotes that don't match, a head
that moved during the run, and any model or API error. Its step is
`continue-on-error`, so a sweeper failure never marks a finished review red. **Fork PRs
skip the sweeper entirely**, because a fork's file content is attacker-controlled input to
the models.

## Set up a repo

You need:

- an OpenAI-compatible LLM endpoint, an API key and a model id. The setup is tuned for
  **OpenCode Go** (`glm-5.3`). Stage 1 and the conversation pass need the endpoint to be on
  `opencode.ai` (see [JEV_TOKEN](#configuration-reference) for other providers);
- admin access to the repo, to add secrets and a workflow file.

### 1. Add the secrets

In the repo, go to **Settings → Secrets and variables → Actions → New repository secret**,
or use the `gh` CLI:

```sh
gh secret set OCR_LLM_URL   --repo OWNER/REPO   # base URL of the OpenAI-compatible API
gh secret set OCR_LLM_TOKEN --repo OWNER/REPO   # API key
gh secret set OCR_LLM_MODEL --repo OWNER/REPO   # model id, e.g. glm-5.3
```

All three are required: the job fails at its first step if any is empty.

### 2. Add the dispatcher workflow

Create `.github/workflows/ocr-review.yml` in the repo:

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
    secrets: inherit   # passes OCR_LLM_URL / OCR_LLM_TOKEN / OCR_LLM_MODEL through
    # with:
    #   runner: self-hosted   # optional, see below
```

- `permissions` must grant `contents: write`. GitHub lets a workflow resolve review
  threads only with write access to the repo, not with the pull-requests scope alone.
- `@main` means every change merged here reaches every repo on its next run. To control
  when changes reach your repo, pin a commit SHA, or point `uses:` at a fork of this repo.
- **`runner`** (optional, default `ubuntu-latest`): a runner label. Private repos with a
  self-hosted runner can pass `self-hosted` to avoid paying for GitHub-hosted minutes. The
  job runs in a pinned `node:24` container, so a self-hosted runner needs Docker, and the
  runner's user must be in the `docker` group.

### 3. Check it works

Open a pull request. The **ai code review** check runs, inline comments appear from
`github-actions`, and a sticky summary comment appears on the PR. A typical run takes
under 10 minutes; the job is capped at 55.

To watch the sweeper without letting it change anything, first set the repo variable
`VERDICT_DRY_RUN` to `true`. It then logs what it would resolve or reply in the
**Resolve findings fixed in the head code** step, and does nothing.

## Configuration reference

The reviewer's settings (model options, noise filters, pinned versions) live in
`.github/workflows/ocr-review.yml` and apply to every repo. Each repo can tune the sweeper
with **repository variables** (Settings → Secrets and variables → Actions → *Variables*).
All of them are optional.

**Secrets**

| Secret | Required | Purpose |
|---|---|---|
| `OCR_LLM_URL` | yes | base URL of the OpenAI-compatible API used by OCR and stage 2 |
| `OCR_LLM_TOKEN` | yes | API key for it; also used by stage 1 and the conversation agent when the URL is on `opencode.ai` |
| `OCR_LLM_MODEL` | yes | model id for OCR and stage 2 |
| `JEV_TOKEN` | no | an OpenCode key just for the stage-1 screen. Set it when `OCR_LLM_URL` is **not** on `opencode.ai`: without it the screen turns itself off, so that another provider's key is never sent to OpenCode |

**Variables** (defaults are in `sweeper/src/config.mjs`)

| Variable | Default | Purpose |
|---|---|---|
| `VERDICT_DRY_RUN` | `false` | `true` logs decisions without resolving or replying |
| `VERDICT_JEV_SCREEN` | on | `false` turns off stage 1; every thread then goes to the reasoning LLM |
| `VERDICT_JEV_RESOLVE_BELOW` | `0.2` | screen score below which a low or medium finding is resolved |
| `VERDICT_JEV_PRESENT_ABOVE` | `0.7` | screen score above which a thread stays open with no stage-2 call |
| `JEV_MODEL` | `jev-1.13-free` | screen model (the endpoint itself is hardcoded on purpose) |
| `VERDICT_MAX_THREADS` | `25` | most threads judged per run |
| `VERDICT_DELAY_MS` | `800` | pause between stage-2 calls |
| `VERDICT_WALL_BUDGET_MIN` | `25` | time budget for the sweep; threads left over wait for the next run. Keep it at 25 or below to fit the 55-minute job limit |
| `VERDICT_CONVERSATIONS` | on | `false` turns off the conversation pass and the reply trigger |
| `VERDICT_MAX_CONVERSATIONS` | `10` | most agent runs per sweep |

`false`, `0`, `no` and `off` all turn a switch off. An invalid number falls back to its
default and logs a note.

## Replying to the bot

Reply in an OCR thread as you would to a colleague. The agent reads the reply and checks
it against the code. Clear replies settle fastest:

- **You fixed it:** `Fixed in <sha>`, ideally with a word on how. If the code agrees, the
  thread is resolved with a note.
- **You won't fix it:** `Declined: <reason>`, for example "this path is only reached from
  tests". If the reason holds up in the code, the thread is resolved.
- **The bot disagrees:** it replies once or twice, quoting the code it thinks contradicts
  you. Your answer to its second reply is final, and the thread is resolved.

Replying starts a short run for that thread only. An answer usually comes within minutes.
The bot never answers its own comments, so it can't get into a loop. If you reopen a
thread the bot resolved and reply again, the thread is treated as settled and resolved
again.

## Limitations

**The review doesn't read your documentation.** OCR reviews the diff, not the repo's
specs, ADRs, READMEs, `CLAUDE.md`/`AGENTS.md` or handover notes. It flags code that
those documents describe as an accepted trade-off or a deliberate choice. In practice
this is the most common reason findings are declined, with replies like "the spec (§7)
requires…", "this is the documented, accepted trade-off", "as documented in the handover"
or "(house ADRs)". Expect to decline these, and give the reason in your reply. The
conversation agent can read any file in the checkout, so pointing it at the document
helps it accept the decline.

**It has no memory across PRs or repos.** A finding you declined on one PR can come back
on the next PR, or in another repo with the same pattern. It also can't see contracts that
live in another repo (for example, a backend's API that a frontend PR relies on).

**Fork PRs get no review.** GitHub withholds secrets from fork PRs, so the job fails at
**Verify required secrets**. The sweeper skips fork PRs on purpose.

**The sweeper has per-run caps.** It judges at most `VERDICT_MAX_THREADS` (25) threads
within `VERDICT_WALL_BUDGET_MIN` (25 minutes). Threads left over wait for the next push.
Threads with more than 100 comments are skipped.

**Merged PRs are never swept.** Threads still open when a PR merges stay open, unless
someone runs [`scripts/backfill.mjs`](#backfilling-merged-prs).

**Some features work only with OpenCode.** With an `OCR_LLM_URL` that isn't on
`opencode.ai`, the conversation pass doesn't run, and the stage-1 screen runs only if you
provide a `JEV_TOKEN`.

**The human gets the last word.** The bot pushes back at most twice. After that, your
answer settles the thread, even if it is wrong.

**It isn't perfect.** On the latest replay the sweeper resolved 87% of real fixes, and it
made 1 false resolve in 103 cases that should have stayed open. Everything it does is
logged in the run, and a resolved thread can be reopened.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Job fails at **Verify required secrets** | one of `OCR_LLM_URL`, `OCR_LLM_TOKEN` or `OCR_LLM_MODEL` is missing, or the dispatcher lacks `secrets: inherit`. Fork PRs always fail here: GitHub withholds secrets from them |
| Review runs but no threads are ever resolved | the dispatcher lacks `contents: write`, or `VERDICT_DRY_RUN` is `true` |
| Sweeper log: `conversation pass disabled for this run` | `OCR_LLM_URL` is not on `opencode.ai`, or the token is empty |
| Sweeper log: `opencode is not installed` | the OpenCode download or its checksum failed; only the conversation pass is skipped |
| Sweeper log: `jev screen disabled for this run` | non-OpenCode `OCR_LLM_URL` and no `JEV_TOKEN`; stage 2 handles every thread |
| No reply after commenting | the comment was a new top-level review comment rather than a reply in a thread, the PR comes from a fork, or `VERDICT_CONVERSATIONS` is `false` |
| `400 "disabling thinking is not supported"` | the model needs reasoning on; the workflow already sends `reasoning_effort: medium` for this |
| Self-hosted job fails before any step | Docker is missing on the host, or the runner user is not in the `docker` group |

The sweeper's step always passes (`continue-on-error`). If it exits early it leaves a
`verdict sweeper exited fatally` warning on the run, and its log lines start with
`[verdict-sweeper]`.

## Maintaining this repo

### Bumping OpenCodeReview

The action is pinned to a full commit SHA in `.github/workflows/ocr-review.yml` (the
`uses: alibaba/open-code-review@…` line). To upgrade:

```sh
gh api repos/alibaba/open-code-review/releases/latest --jq .target_commitish
```

Put that SHA on the `uses:` line and update the version in its comment. Then open a PR here
and check that a review runs on a test PR in a repo that calls this workflow. This repo
has no triggers of its own.

OpenCode, used by the conversation agent, is pinned the same way: update
`OPENCODE_VERSION` and `OPENCODE_SHA256` in the **Install OpenCode** step together.

### Working on the sweeper

The sweeper is a Node 24 JavaScript action with no dependencies, in `sweeper/src/`:

| File | What it holds |
|---|---|
| `main.mjs` | wiring for the action; the entry point |
| `config.mjs` | environment → config, with the notes and fatal errors |
| `threads.mjs` | which threads are OCR-owned candidates (pure) |
| `files.mjs` | which files may be judged (pure) |
| `jev.mjs` | stage 1: the screen request and its bands |
| `verdict.mjs` | stage 2: prompt, response parsing and the evidence gate (pure) |
| `llm.mjs`, `github.mjs` | network calls, with retries |
| `sweep.mjs` | the first pass; every dependency is injected |
| `conversation.mjs` | whose turn it is on a human-replied thread (pure) |
| `decision.mjs` | the agent's decision: parse, gate against the code, format replies (pure) |
| `agent.mjs`, `checkout.mjs` | running the OpenCode agent, and its checkout of the head |
| `converse.mjs` | the conversation pass; every dependency is injected |

The agent's permissions are defined in `sweeper/agent/verdict-judge.json`.

```sh
npm test    # unit tests, no network

# a live dry run against a real PR: nothing is resolved or posted
GITHUB_TOKEN=$(gh auth token) OCR_REPOSITORY=owner/repo OCR_PR_NUMBER=123 \
OCR_HEAD_SHA=<head sha> OCR_BASE_SHA=<base sha> \
OCR_LLM_URL=... OCR_LLM_TOKEN=... OCR_LLM_MODEL=... \
node sweeper/src/main.mjs --dry-run
```

Callers use the action at `@main`, so a change to `sweeper/` reaches every repo as soon as
it merges. **Before merging a change to a prompt, a gate or a threshold, run the replay**
(`npm run dataset`, then `npm run replay`). It measures recall and false resolves on
real labeled threads; a change that adds a false resolve doesn't merge. See
[`eval/README.md`](eval/README.md) for the dataset, the judges and the latest results. The
dataset holds code from private repos and is written to the git-ignored `eval/data/`.
This repo is public, so never commit it.

### Backfilling merged PRs

The sweeper runs only on PR events, so merged PRs keep any threads that were still open.
`scripts/backfill.mjs` runs the first pass over them:

```sh
node scripts/backfill.mjs --days 30            # dry run (the default): reports only
node scripts/backfill.mjs --days 30 --apply    # resolves, as YOUR gh identity
```

See the comment at the top of the script for every option.
