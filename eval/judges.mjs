// The stage-2 judges the replay can compare. Each factory returns
// (args) => verdict, the same contract runSweep's `judge` has.

import { judge as legacyJudge } from './legacy-verdict.mjs'
import { judge } from '../sweeper/src/verdict.mjs'
import { opencodeJudge } from './opencode-judge.mjs'

export const judges = {
  // The judge before this branch: the reasoning LLM over the head file, with the evidence gate.
  baseline: ({ complete }) => (args) => legacyJudge({ complete, ...args }),
  // What this branch ships: the same LLM with the diff context and the widened gate.
  context: ({ complete }) => (args) => judge({ complete, ...args }),
  // Prototype: a read-only OpenCode agent in a checkout of the PR head.
  opencode: ({ cached, keyOf }) => opencodeJudge({ cached, keyOf }),
}
