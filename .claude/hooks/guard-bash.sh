#!/usr/bin/env bash
# PreToolUse guard for PratVoltix repos (sketch). Exit 2 = block and show the reason to Claude.
# Prefix rules in settings.json are easy to sidestep (e.g. `cd x && git push origin main`), so this
# hook inspects the full command string. Bitbucket branch restrictions remain the real guard.
set -euo pipefail
cmd="$(jq -r '.tool_input.command // ""')"
block() { echo "BLOCKED by PratVoltix policy: $1. Ask Prateek for an own-words go and let him run it." >&2; exit 2; }

# 1. Pushes to protected branches, force pushes without lease, branch deletion.
if grep -Eq 'git([[:space:]]+-c[[:space:]]+[^[:space:]]+)*[[:space:]]+push' <<<"$cmd"; then
  grep -Eq '(^|[[:space:]:+])(refs/heads/)?(main|master|release[^[:space:]]*)([[:space:]]|$)' <<<"$cmd" && block "push to main/release"
  grep -Eq '[[:space:]](--force|-f)([[:space:]]|$)' <<<"$cmd" && block "force push without --force-with-lease"
  grep -Eq '[[:space:]](--delete|-d)[[:space:]]|[[:space:]]:[^[:space:]]' <<<"$cmd" && block "remote branch deletion"
  grep -Eq -- '--no-verify' <<<"$cmd" && block "--no-verify"
fi

# 2. Pipeline triggers / re-runs / stops and merges via the Bitbucket API.
if grep -Eq 'api\.bitbucket\.org' <<<"$cmd"; then
  grep -Eq '/pipelines/?([[:space:]"'"'"']|$|\?)' <<<"$cmd" && grep -Eq -- '-X[[:space:]]*(POST|PUT|DELETE)|--request[[:space:]]*(POST|PUT|DELETE)|(^|[[:space:]])(-d|--data)' <<<"$cmd" && block "pipeline trigger/stop"
  grep -Eq '/pipelines/[^[:space:]]*/(steps|stopPipeline)' <<<"$cmd" && grep -Eq 'POST|PUT|DELETE|-d[[:space:]]' <<<"$cmd" && block "pipeline step action"
  grep -Eq '/pullrequests/[0-9]+/merge' <<<"$cmd" && block "PR merge (Prateek merges or gives an own-words go first)"
  grep -Eq '/(pipelines_config|branch-restrictions|permissions-config|deploy-keys|hooks)' <<<"$cmd" && grep -Eq 'POST|PUT|DELETE' <<<"$cmd" && block "repo admin change"
fi

# 3. Deploy scripts and the manual deploy steps.
grep -Eq '(deploy-demo\.sh|deploy-qa\.sh|qa-deploy\.sh|qa-deploy-latest\.sh)' <<<"$cmd" && block "deploy script"

# 4. Secret material and credential tooling.
grep -Eq '(^|[[:space:];&|])(bao|vault|sudo|tailscale|launchctl)([[:space:]]|$)' <<<"$cmd" && block "credential/infra tool"
grep -Eq '(\.env([.[:space:]]|$)|/secrets/|approle|upload_token|\.pem|\.jks|\.keystore|key\.properties|\.ssh/|\.netrc|bb\.sh)' <<<"$cmd" \
  && grep -Eq '(^|[[:space:];&|])(cat|less|more|head|tail|sed|awk|grep|rg|cp|scp|base64|xxd|strings|open)([[:space:]]|$)' <<<"$cmd" && block "reading secret material"
# Never echo token env vars.
grep -Eq '(echo|printf|env|printenv|set)[^|;&]*(TOKEN|PASSWORD|SECRET|DEPLOY_SSH_KEY)' <<<"$cmd" && block "printing a secret env var"

# 5. Social media / chat posting.
grep -Eq '(api\.twitter\.com|api\.x\.com|graph\.facebook\.com|api\.linkedin\.com|slack\.com/api/chat)' <<<"$cmd" && block "posting to social/chat"

exit 0
