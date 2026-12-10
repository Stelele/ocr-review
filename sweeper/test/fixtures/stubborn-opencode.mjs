#!/usr/bin/env node
// Ignores SIGTERM and never answers: runAgent must still settle.
process.on('SIGTERM', () => {})
setInterval(() => {}, 1000)
