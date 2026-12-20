#!/bin/sh
# Wrapper for scheduled runs: generate, approve everything, publish. launchd
# starts with a minimal environment, so the working directory and PATH have to
# be established here.
#
# Nothing in this path waits for a human. The admin console is still there for
# pruning after the fact, not for gating.
#
# The generator drives the `claude` CLI, which authenticates with the Claude
# subscription already signed in on this machine. No API key is involved.
set -eu

cd "$(dirname "$0")/.."

if ! command -v claude >/dev/null 2>&1; then
  echo "claude CLI not found on PATH. Install it or fix PATH in the launchd plist." >&2
  exit 1
fi

# Claude Code refuses to launch inside another Claude Code session.
unset CLAUDECODE CLAUDE_CODE_ENTRYPOINT 2>/dev/null || true

# caffeinate -i holds off idle sleep for as long as the pipeline runs. Without
# it the machine sleeps a minute after the start, the claude process is
# suspended mid-call, and the run dies on wake when the call timeout fires
# against a clock that stopped counting.
#
# -i covers idle sleep only. Closing the lid still sleeps the machine, and no
# amount of caffeinate prevents that.
#
# The whole pipeline runs inside the one caffeinate, not just the generator:
# the push happens after a run that may have taken many minutes, which is
# precisely when the machine is most likely to doze off. Note that `exec
# caffeinate … generate.ts` would have replaced this shell, so anything written
# after it would never have run at all.
#
# -e stops the chain on failure, so a generator that produced nothing does not
# go on to publish an unchanged feed.
exec caffeinate -i /bin/sh -eu -c '
  npx tsx generator/generate.ts
  npx tsx generator/approveAll.ts
  sh scripts/publish-feed.sh
'
