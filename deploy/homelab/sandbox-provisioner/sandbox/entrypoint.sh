#!/bin/bash
# Clones what was asked for, links the sandbox to the cloud that launched it, and serves.
set -euo pipefail

# Kept from everything but the command that needs it.
token="${CABRICODE_SANDBOX_ENROLLMENT_TOKEN:-}"
unset CABRICODE_SANDBOX_ENROLLMENT_TOKEN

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

# One folder for each repository, whoever owns it: github.com/acme/web.
path="${CABRICODE_SANDBOX_REPO_URL:-}"
path="${path#https://}"
path="${path%/}"
clone="$work/${path%.git}"

# No hooks: nothing from the repository runs before someone works in it.
in_clone() {
  GIT_TERMINAL_PROMPT=0 git -C "$clone" -c core.hooksPath=/dev/null "$@"
}

# Under another name until it is complete, in case the sandbox is stopped meanwhile.
clone_anew() {
  rm -rf "$clone.partial"
  GIT_TERMINAL_PROMPT=0 git clone --quiet "$@" -- "$CABRICODE_SANDBOX_REPO_URL" "$clone.partial" >&2 &&
    mv -T "$clone.partial" "$clone"
}

# Clones the repository, or brings the clone of an earlier sandbox to the branch that was asked for,
# and never touches work in it. Prints how the result differs from that: see
# `CabriCodeSandboxRepoProblem` in packages/contracts.
prepare_clone() {
  local branch="${CABRICODE_SANDBOX_BRANCH:-}"
  if [[ ! -e "$clone/.git" ]]; then
    if [[ -n "$branch" ]] && clone_anew --branch "$branch"; then return; fi
    if ! clone_anew; then
      echo not_cloned
    elif [[ -n "$branch" ]]; then
      echo branch_missing
    fi
    return
  fi
  [[ -n "$branch" ]] || return 0
  if ! in_clone fetch --quiet --prune origin >&2; then
    echo kept
    return
  fi

  local there=""
  in_clone show-ref --verify --quiet "refs/remotes/origin/$branch" && there=1
  if [[ "$(in_clone branch --show-current)" != "$branch" ]]; then
    local switch=(switch --quiet "$branch")
    if ! in_clone show-ref --verify --quiet "refs/heads/$branch"; then
      if [[ -z "$there" ]]; then
        echo branch_missing
        return
      fi
      switch=(switch --quiet --track --create "$branch" "origin/$branch")
    fi
    if [[ -n "$(in_clone status --porcelain)" ]] || ! in_clone "${switch[@]}" >&2; then
      echo kept
      return
    fi
  fi
  if [[ -n "$there" ]] && ! in_clone merge --quiet --ff-only "origin/$branch" >&2; then
    echo kept
  fi
}

directory="$work"
if [[ -n "$path" ]]; then
  problem="$(prepare_clone || true)"
  [[ "$problem" == not_cloned ]] || directory="$clone"
  if [[ -n "$problem" ]]; then
    echo "$CABRICODE_SANDBOX_REPO_URL is not as asked for: $problem" >&2
    # For the member, who cannot read this log.
    export CABRICODE_SANDBOX_REPO_PROBLEM="$problem"
  fi
fi

if [[ -n "${CABRICODE_SANDBOX_LABEL:-}" ]]; then
  cabricode environment name -- "${CABRICODE_SANDBOX_LABEL:0:60}" > /dev/null || true
fi
if [[ -n "${CABRICODE_SANDBOX_CLOUD_URL:-}" ]]; then
  export T3CODE_RELAY_URL="$CABRICODE_SANDBOX_CLOUD_URL"
fi
if [[ -n "$token" ]]; then
  # It serves all the same, so that whoever runs the host can look into it.
  CABRICODE_SANDBOX_ENROLLMENT_TOKEN="$token" cabricode connect redeem ||
    echo "This sandbox could not link itself, so nobody reaches it. See why above." >&2
fi

if [[ "$directory" != "$work" ]]; then
  # It may be a project already, from an earlier sandbox.
  cabricode project add "$directory" > /dev/null 2>&1 || true
fi
cd "$directory"

exec cabricode serve --host 127.0.0.1
