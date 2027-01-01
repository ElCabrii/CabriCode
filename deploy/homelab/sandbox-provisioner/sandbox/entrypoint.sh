#!/bin/bash
# Links the sandbox to the cloud that launched it, clones what was asked for, and serves.
set -euo pipefail

data="$HOME/.cabricode"
work="$HOME/projects"
mkdir -p "$data" "$work"
# Everything one person launches may share a home. Two servers cannot share their data, so the
# second one keeps its own, which goes away with it.
exec 9> "$data/sandbox.lock"
if ! flock --nonblock 9; then
  echo "Another sandbox uses this home, so this one's threads and clones go away with it."
  data=/var/lib/cabricode/data
  work=/var/lib/cabricode/projects
  mkdir -p "$data" "$work"
fi

export T3CODE_HOME="$data"

if [[ -n "${CABRICODE_SANDBOX_LABEL:-}" ]]; then
  cabricode environment name -- "${CABRICODE_SANDBOX_LABEL:0:60}" > /dev/null || true
fi
if [[ -n "${CABRICODE_SANDBOX_CLOUD_URL:-}" ]]; then
  export T3CODE_RELAY_URL="$CABRICODE_SANDBOX_CLOUD_URL"
fi
if [[ -n "${CABRICODE_SANDBOX_ENROLLMENT_TOKEN:-}" ]]; then
  # It serves all the same, so that whoever runs the host can look into it.
  cabricode connect redeem ||
    echo "This sandbox could not link itself, so nobody reaches it. See why above." >&2
fi
# Spent, and nothing that an agent needs to see.
unset CABRICODE_SANDBOX_ENROLLMENT_TOKEN

directory="$work"
if [[ -n "${CABRICODE_SANDBOX_REPO_URL:-}" ]]; then
  # One folder for each repository, whoever owns it: github.com/acme/web.
  path="${CABRICODE_SANDBOX_REPO_URL#https://}"
  path="${path%/}"
  directory="$work/${path%.git}"
  if [[ ! -e "$directory/.git" ]]; then
    # A private repository that the sandbox has no access to must not keep it from starting.
    GIT_TERMINAL_PROMPT=0 git clone --quiet ${CABRICODE_SANDBOX_BRANCH:+--branch "$CABRICODE_SANDBOX_BRANCH"} \
      -- "$CABRICODE_SANDBOX_REPO_URL" "$directory" ||
      echo "$CABRICODE_SANDBOX_REPO_URL could not be cloned. Clone it in the sandbox." >&2
  elif [[ -n "${CABRICODE_SANDBOX_BRANCH:-}" ]]; then
    echo "$directory is there from an earlier sandbox, on the branch it was left on."
  fi
  mkdir -p "$directory"
  # It may be a project already, from an earlier sandbox.
  cabricode project add "$directory" > /dev/null 2>&1 || true
fi
cd "$directory"

exec cabricode serve --host 127.0.0.1
