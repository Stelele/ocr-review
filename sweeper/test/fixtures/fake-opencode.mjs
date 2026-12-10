#!/usr/bin/env node
// Stands in for `opencode run --format json`. FAKE_OPENCODE=silent prints no text event.
const ev = (o) => process.stdout.write(JSON.stringify({ sessionID: 'ses_1', ...o }) + '\n')
ev({ type: 'step_start', part: {} })
ev({ type: 'tool_use', part: { tool: 'read', state: { input: { path: 'a.js' } } } })
if (process.env.FAKE_OPENCODE !== 'silent') ev({ type: 'text', part: { text: `{"decision":"unclear","cwd":${JSON.stringify(process.cwd())},"args":${JSON.stringify(process.argv.slice(2))},"noproj":"${process.env.OPENCODE_DISABLE_PROJECT_CONFIG}"}` } })
ev({ type: 'step_finish', part: { tokens: { input: 10, output: 5, reasoning: 1 } } })
