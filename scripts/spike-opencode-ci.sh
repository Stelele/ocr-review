#!/usr/bin/env bash
# Throwaway (plan Task 4): install OpenCode in the CI image and run the agent with only env.
set -euo pipefail
V=2.4.3
SHA=1bf509e8055b00693bf14d1623fd74712a7c6c107565e2acf38044944e7535d7
curl -fsSL -o /tmp/oc.tgz "https://github.com/anomalyco/opencode/releases/download/v$V/opencode-linux-x64.tar.gz"
echo "$SHA  /tmp/oc.tgz" | sha256sum -c -
mkdir -p /tmp/oc && tar -xzf /tmp/oc.tgz -C /tmp/oc && ls /tmp/oc
export PATH=/tmp/oc:$PATH
opencode --version
mkdir -p /tmp/w && cd /tmp/w && printf 'export const x = 1\n' > a.js
export OPENCODE_CONFIG_CONTENT="$(cat /cfg/verdict-judge.json)" OPENCODE_DISABLE_PROJECT_CONFIG=1 OPENCODE_DISABLE_AUTOUPDATE=1
timeout 240 opencode run --log-level debug --standalone --archived --format json --agent verdict-judge 'Reply with {"decision":"no_claim"} only.' > /tmp/out.json 2>/tmp/err.log || echo "exit $?"; grep -ioE "(model|provider)[a-z_]*[=:] ?\"?[a-z0-9./-]+" /tmp/err.log | sort | uniq -c | head; wc -c /tmp/err.log /tmp/out.json; grep -ihE "model|provider" /tmp/err.log /tmp/out.json | grep -v "^{.type" | cut -c1-200 | head -12; head -c 1500 /tmp/out.json; echo; grep -o "\"modelID\":\"[^\"]*\"\|\"providerID\":\"[^\"]*\"" /tmp/out.json | sort | uniq -c
