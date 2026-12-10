# Conversational verdict sweeper — design

Date: 2026-12-10. Builds on PR #10 (`feat/sweeper-action`): the sweeper as a tested JS
action, the replay harness in `eval/`, and the OpenCode judge prototype.

## Intent

Today the sweeper never touches a thread a human has replied to (ADR 0056: "human
engagement always wins"). In practice that is most threads: in the last 30 days the PR
author replied to 155 OCR threads (70 "Fixed in `<sha>`", 39 declines, 37 other), and on
njeremoto-operations#94 all 9 open threads are skipped for that reason. They stay open
until someone resolves them by hand.

The owner wants CodeRabbit-style behaviour: the bot reads the replies, checks what they
claim against the code, resolves the thread when the claim holds, and pushes back when
it does not. Replies are often written by the owner's agents, so a pushback is as likely
to be read by an agent as by a person.

## Goals

- A "Fixed in `<sha>`" (or plain "Fixed") reply is verified against the head code; a
  true claim resolves the thread with a one-line note of what was verified.
- A decline ("Declined", "Doesn't apply", "False positive", "Deferred", ...) is weighed
  against the code; reasoning that holds resolves the thread with a note.
- A claim that does not hold gets a pushback reply that says exactly what the bot found,
  with a quote and `path:line`.
- The conversation is bounded (below), and the human always has the last word.

## Non-goals

- Changing how unreplied threads are judged (that is PR #10's judge and screen).
- Replying to threads that are not OCR's own, or to the sticky summary comment.
- Fork PRs (already skipped entirely: their code is attacker-controlled model input).
- Answering questions or chatting. A reply that makes no claim ("looking into it",
  "@3.txt") gets no response.

## Anti-goals (a failure even if it works)

- Pushing back on a correct reply. Noise an agent then has to argue with is worse than
  silence. Measured on the 39 real declines before going live.
- Resolving on an unverified claim: the same evidence discipline as the unreplied path.
- Any loop: the bot never posts twice in a row, and never after the conversation settles.

## The conversation (decided by the owner)

| Thread state | Bot action |
|---|---|
| Human replied; bot has not posted | Turn 1: verify. Holds: resolve + note. Doesn't: post pushback. |
| Bot pushed back; human replied again | Turn 2 (last): accept and resolve, or post one final rebuttal. |
| Bot posted its turn 2; human replied again | Settled: **resolve** with a short note recording the open point ("Leaving this with you — still unverified: …"). No model call, no further posts. |
| Last comment is the bot's | Nothing: waiting on the human. |
| Agent cannot tell ("unclear") or reply makes no claim | Nothing this run; re-judged on the next push. |

Bot turns are counted from the bot's own replies in the thread, each carrying a hidden
marker `<!-- ocr-sweeper:turn=N -->`. The thread state is derived from the comments
every run; nothing is stored elsewhere.

## Approaches considered

- **A. Extend the one-file judge to read the conversation.** Cheapest, reuses PR #10.
  Rejected: declines usually point at other files ("the middleware in Program.cs maps it
  to 400"); a one-file judge returns "unclear" and the feature does nothing.
- **B. The OpenCode agent, read-only, in a checkout of the PR head.** Chosen by the
  owner. It follows the claim through the repo; on the replay it was the strongest judge
  (70/76 fixes, 92%).
- **C. One-file judge first, agent when needed.** Least cost per run, most code (two
  judges plus routing). Rejected for the extra surface.

## The how, as decided

- Human-replied OCR threads go to the agent; unreplied threads keep PR #10's path
  unchanged.
- The agent is the prototype's (`eval/opencode/opencode.json`): every tool denied except
  read, grep, glob and list; no shell, no network, no writes. It moves from `eval/` into
  `sweeper/`.
- It gets the finding, the reviewed hunk, the PR's diff for the file, and the whole
  conversation, and answers with JSON:
  `{"decision": "accept" | "pushback" | "unclear" | "no_claim", "claim": "fixed" | "declined",
  "evidence_path": "...", "evidence": "<verbatim quote>", "reply": "<text to post>"}`.
- **Every action is gated by code, not by the model's word:**
  - accept a fix: the existing evidence gate (quote in head, new since the reviewed
    commit, not at the merge-base), against the file the agent names;
  - accept a decline: the quote must exist verbatim (whitespace-insensitive) in the
    named file at head;
  - pushback: the quote must exist verbatim in the named file at head, so the bot cannot
    argue from code that is not there.
  A failed gate means no action this run.
- Posted replies are the agent's `reply` text, trimmed and length-capped, with the
  turn marker and a `path:line` link appended by the code (line computed from the quote,
  not taken from the model).
- Same bot identity as today (`GITHUB_TOKEN`); posting uses the review-comment reply API
  under the existing `pull-requests: write`.
- Budget: a per-run cap on agent threads (new `VERDICT_MAX_CONVERSATIONS`, default 10)
  inside the existing wall budget; the rest wait for the next push.
- `VERDICT_DRY_RUN=true` logs what would be posted or resolved instead.
- A repo opts out with `VERDICT_CONVERSATIONS=false`.

## Measuring it before it goes live

The replay grows a conversation mode, built from the existing dataset and the owner's
real reply text:

| Case | Built from | Correct outcome |
|---|---|---|
| true fix claim | each `fixed` case at its fix commit, with the real reply | accept (resolve) |
| false fix claim | the same finding and reply, judged at the reviewed commit (before the fix) | pushback |
| decline | each `not_fixed` case at the PR head, with the real reply | accept (resolve) |

Reported: accept rate on true claims, pushback rate on false claims, and **pushback rate
on declines (the anti-goal)**. Turn 2 is exercised by replaying a pushback plus the
owner's real follow-up where one exists.

## Left to the builder

- How the job gets a checkout of the head commit for the agent (the OCR action's
  workspace, or a fetch into a temporary worktree), and cleanup on self-hosted runners.
- Installing OpenCode v2 in the pinned `node:24` container — **settled by the spike
  (plan Task 4):** download `opencode-linux-x64.tar.gz` from the anomalyco/opencode
  v2.4.3 release, check sha256 `1bf509e8055b00693bf14d1623fd74712a7c6c107565e2acf38044944e7535d7`,
  untar to a temp dir on PATH. The npm `opencode-ai` package is v1 and is not used.
- Authenticating it — **settled:** the agent config goes in `OPENCODE_CONFIG_CONTENT` and
  the OpenCode Go key in `OPENCODE_API_KEY` (from `OCR_LLM_TOKEN`), both process env only;
  nothing is written to disk. In a clean container a wrong key fails the run (exit 1), but
  **no key still gets answers** at zero cost (an anonymous tier), so the sweeper refuses to
  run the conversation pass when the key is empty instead of falling back silently.
- Prompt wording; reply tone (short, specific, no apology).
- The ADR: a board post superseding the "human engagement always wins" rule of ADR 0056.
