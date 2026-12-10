# Verdict sweeper replay

Measures the sweeper against real review threads whose outcome a person recorded.
Run it before merging any change to a prompt, a gate or a threshold.

## The data

`build-dataset.mjs` reads every OCR thread on your PRs from the last N days and keeps
the threads you replied to. Your reply is the label (`labels.mjs`):

| Your reply | Cases |
|---|---|
| "Fixed in `<sha>`" (also Addressed, Adopted, "Commit `<sha>`") | `fixed` at `<sha>`, and `still_present` at the commit OCR reviewed |
| "Fixed." with no sha | `fixed` at the PR's final head |
| "Declined", "No change", "Doesn't apply", "False positive", "Deferred" | `not_fixed` at the PR's final head |

Threads without a reply have no ground truth and are left out.

**The dataset holds source code from private repos. It is written to `eval/data/`,
which is git-ignored, and this repo is public: never commit it.**

```sh
node eval/build-dataset.mjs --days 30          # gh auth token; writes eval/data/dataset.json
```

## The replay

`replay.mjs` turns each case into a one-thread PR behind a fake GitHub and runs the
real `runSweep` on it, so the screen, the gates and the judge are the code that ships.
Only the models are called for real. Responses are cached in `eval/data/cache/` by
request, so a change to a gate or the parser re-scores for free.

```sh
node eval/replay.mjs --judge baseline     # the judge before the recall changes (legacy-verdict.mjs, frozen)
node eval/replay.mjs --judge context      # the shipped judge: diff context + widened gate
node eval/replay.mjs --judge opencode     # prototype: read-only OpenCode agent in a checkout
node eval/replay.mjs --no-screen ...      # stage 2 only, no Jev screen
```

Credentials come from `~/.opencodereview/config.json` (`custom_providers.go`) or
`OCR_LLM_URL` / `OCR_LLM_TOKEN`. `--model` defaults to `glm-5.3`.

The report gives **recall** (fixed cases resolved) and **false resolves** (still-present
or declined cases resolved), why each missed fix stayed open, and every false resolve.
A change that adds a false resolve does not merge.

### The OpenCode judge

Needs `opencode` logged in to OpenCode Go and the repos cloned:

```sh
for r in $(node -e 'const {cases}=require("./eval/data/dataset.json");console.log([...new Set(cases.map(c=>c.repo))].join(" "))'); do
  gh repo clone "$r" "eval/data/repos/${r/\//__}" -- --filter=blob:none --no-checkout
done
```

The agent is defined in `opencode/opencode.json`: every tool denied except read,
grep, glob and list. It runs with `XDG_CONFIG_HOME` pointed at `eval/data/oc-home`, so
your own OpenCode config, plugins and agents stay out of it.

## Results, 2026-12-10

179 cases from 11 repos (76 `fixed`, 64 `still_present`, 39 `not_fixed`), glm-5.3,
Jev screen on.

| Judge | Recall | False resolves | Stage-2 calls |
|---|---|---|---|
| Before this work (inline script) | 55/76 (72%) | 0/103 | 55 |
| `context` (shipped) | 66/76 (87%) | 1/103 | 86 |
| `opencode` (prototype) | 70/76 (92%) | 1/103 | 86 |

Where the old sweeper lost fixes: the Jev screen scored 15 real fixes "still present"
and stage 2 never saw them; 6 more were rejected because the fix used the code the
finding itself suggested. The shipped changes: a "present" thread whose file changed
since the commit OCR reviewed goes to stage 2; a file unchanged since that commit is
skipped with no model call; the gate checks the quote against the reviewed version of
the file instead of the finding text; the judge sees the reviewed hunk and the PR's
diff; the parser accepts raw tabs and braces inside the quote (13 of 335 answers had
failed to parse).

**How safe this is, honestly:** 83 of the 103 negatives are files unchanged since the
review, which the sweeper now skips mechanically. The judge's safety is tested by the
other 20 (declined findings whose file did change). The one false resolve is
frappe-pesepay#9: a finding the author declined as a false positive, resolved on a long
quote that mixed old lines with a few new ones. See the note in `checkEvidence`.

Tried and dropped: accepting "the flagged code is gone" as evidence (caught 3 more
fixes, but code moved to another file and rewritten looked the same: a false resolve on
hotspot-cafe-config#9), and requiring most quoted lines to be new (removed the
frappe-pesepay#9 false resolve, lost 9 real fixes).

## Conversation replay (human-replied threads)

`node eval/converse-replay.mjs [--only fixed,not_fixed] [--limit N] [--concurrency 3]`
runs the conversation pass (`sweeper/src/converse.mjs`) with the real agent on every
labeled thread, using its author's real reply, against real commits (the gate reads files
from the clones under `eval/data/repos`). Nothing is posted. Report:
`eval/data/converse-replay.json`.

| Case | Claim judged | n | accept | pushback | unclear | gate rejected |
|---|---|---|---|---|---|---|
| `fixed` | true "Fixed in <sha>", at the fix commit | 76 | **69 (91%)** | 0 | 0 | 7 |
| `still_present` | the same reply, at the reviewed commit (false) | 64 | 2* | **59 (92%)** | 0 | 3 |
| `not_fixed` | the author's decline | 39 | 31 (79%) | **5 (13%)** | 1 | 2 |

\* Both are declines with a reason plus "Addressed in <sha>" (erpnext-dashboard#6); the
dataset labels them fix claims because of the sha. The agent read them as declines and
accepted on code that holds at that commit: correct, not false resolves.

The 5 pushed-back declines are the cost: three dispute the same claim (that EF Core on
SQLite cannot order by a `DateTimeOffset` column) by quoting `OutboxDispatcher`, which
already does it server-side; one quotes a test fixture that contradicts the stated
reason; one says a reason covers one form but not the other. Each is one reply; the
human's answer settles the thread. Gate rejections are quotes the agent did not copy
verbatim: those threads stay open (fail-closed).

Measured 2026-12-10 with glm-5.3 (OpenCode Go), agent `sweeper/agent/verdict-judge.json`.
