#!/usr/bin/env bash
set -euo pipefail

fork=petrklatik/plannotator
upstream=backnotprop/plannotator
stable=refs/heads/downstream/stable
fail() { printf '%s\n' "$*" >&2; exit 1; }
releases() { gh api --paginate --slurp "repos/$1/releases?per_page=100" | jq -e 'add // []'; }
latest_qualified() {
  releases "$fork" | jq -r '[.[] | select(.draft == false and .prerelease == false and (.tag_name | test("^qualified/[0-9]+\\.[0-9]+\\.[0-9]+\\+pk\\.[0-9a-f]{12}$")))] | max_by(.published_at, .id) | .tag_name // empty'
}
remote_sha() { git ls-remote "$1" "$2" | cut -f1; }
sha() { [[ $1 =~ ^[0-9a-f]{40}$ ]]; }
digest() { sha256sum "$1" | cut -d' ' -f1; }
verify_handoff() {
  [[ $(digest handoff/source.json) == "${SOURCE_HANDOFF_SHA256:?Missing source job handoff digest}" ]] || fail 'Handoff differs from the original source job'
}

# Read-only until publish. A moved stable ref must be recovered, never built on.
prepare() {
  local tag previous previous_tag previous_upstream incoming source branch
  previous_tag=$(latest_qualified)
  branch=$(remote_sha "https://github.com/$fork.git" "$stable")
  if [[ -z $previous_tag ]]; then
    [[ -z $branch ]] || fail "Stable ref $branch has no published release or recoverable draft"
    echo '::notice::Publish the verified bootstrap pair before running Candidate.'
    echo 'status=bootstrap' >> "$GITHUB_OUTPUT"
    return
  fi
  mkdir -p handoff
  gh release download "$previous_tag" -R "$fork" -p manifest.json -D handoff
  previous=$(jq -er .sourceCommit handoff/manifest.json)
  previous_upstream=$(jq -er .upstreamSha handoff/manifest.json)
  sha "$previous" && sha "$previous_upstream" || fail "Invalid prior qualified manifest: $previous_tag"
  [[ $(remote_sha "https://github.com/$fork.git" "refs/tags/$previous_tag") == "$previous" ]] || fail "Qualified tag/manifest mismatch: $previous_tag"
  [[ $branch == "$previous" ]] || fail "Stable ref $branch differs from published $previous"
  tag=$(releases "$upstream" | jq -er --arg tag "${UPSTREAM_REF:-}" '
    [.[] | select(.draft == false and .prerelease == false and (.tag_name | test("^v[0-9]+\\.[0-9]+\\.[0-9]+$")))
      | select($tag == "" or .tag_name == $tag)]
    | max_by(.tag_name | ltrimstr("v") | split(".") | map(tonumber)) | .tag_name')
  git init -q --bare .candidate-source
  git -C .candidate-source remote add origin "https://github.com/$upstream.git"
  git -C .candidate-source remote add fork "https://github.com/$fork.git"
  git -C .candidate-source fetch --quiet --no-tags origin "refs/tags/$tag:refs/tags/$tag"
  incoming=$(git -C .candidate-source rev-parse "refs/tags/$tag^{commit}")
  git -C .candidate-source merge-base --is-ancestor "$previous_upstream" "$incoming" || fail "Upstream $tag ($incoming) does not descend from $previous_upstream"
  if [[ $incoming == "$previous_upstream" && -z ${INTEGRATION_REF:-} ]]; then
    echo 'status=unchanged' >> "$GITHUB_OUTPUT"
    return
  fi
  git -C .candidate-source fetch --quiet --no-tags fork "$previous"
  if [[ -n ${INTEGRATION_REF:-} ]]; then
    sha "$INTEGRATION_REF" || fail 'integration_ref must be a full commit SHA'
    git -C .candidate-source fetch --quiet --no-tags fork "$INTEGRATION_REF"
    git -C .candidate-source merge-base --is-ancestor "$previous" "$INTEGRATION_REF" &&
      git -C .candidate-source merge-base --is-ancestor "$incoming" "$INTEGRATION_REF" || fail 'Integration does not contain both pinned parents'
  fi
  # Match upstream CI's checkout: HEAD^1 is the target branch, used as the test baseline.
  git -C .candidate-source worktree add -q --detach "$PWD/candidate" "${INTEGRATION_REF:-$incoming}"
  if [[ -z ${INTEGRATION_REF:-} ]] && ! git -C candidate -c user.name='Candidate Builder' -c user.email=candidate-builder@users.noreply.github.com merge --no-ff --no-edit "$previous"; then
    printf '::error::Cannot integrate downstream %s into %s (%s)\n' "$previous" "$tag" "$incoming" >&2
    git -C candidate diff --name-only --diff-filter=U >&2
    exit 1
  fi
  source=$(git -C candidate rev-parse HEAD)
  [[ $source != "$previous" ]] || fail 'Integration must advance the downstream source'
  if [[ $incoming != "$previous_upstream" ]]; then
    [[ $(git -C candidate rev-parse --verify --quiet HEAD^1) == "$incoming" ]] || fail "Integration must have upstream $tag as its first parent"
  fi
  git -C candidate branch candidate "$source"
  git -C candidate bundle create "$PWD/handoff/source.bundle" refs/heads/candidate "^$previous" "^$incoming"
  jq -n --arg previous "$previous" --arg source "$source" --arg tag "$tag" --arg incoming "$incoming" \
    --arg version "${tag#v}+pk.${source:0:12}" \
    '{previous:$previous,sourceCommit:$source,upstreamTag:$tag,upstreamSha:$incoming,version:$version}' > handoff/source.json
  { printf '### %s: %s → %s\n\n```text\n' "$tag" "$previous" "$source"; git -C candidate diff --name-status "$previous" "$source"; printf '```\n'; } >> "$GITHUB_STEP_SUMMARY"
  printf 'handoff_sha256=%s\n' "$(digest handoff/source.json)" >> "$GITHUB_OUTPUT"
  echo 'status=build' >> "$GITHUB_OUTPUT"
}

# No checkout in the publisher: the bundle is data, never a source of approval code.
checkout_source() {
  verify_handoff
  local previous incoming source
  previous=$(jq -er .previous handoff/source.json)
  incoming=$(jq -er .upstreamSha handoff/source.json)
  source=$(jq -er .sourceCommit handoff/source.json)
  sha "$previous" && sha "$incoming" && sha "$source" || fail 'Invalid source handoff'
  git init -q --bare .candidate-source
  git -C .candidate-source remote add origin "https://github.com/$upstream.git"
  git -C .candidate-source fetch --quiet --no-tags origin "$incoming"
  git -C .candidate-source fetch --quiet --no-tags "https://github.com/$fork.git" "$previous"
  git -C .candidate-source bundle verify "$PWD/handoff/source.bundle"
  git -C .candidate-source fetch --quiet "$PWD/handoff/source.bundle" refs/heads/candidate:refs/heads/candidate
  [[ $(git -C .candidate-source rev-parse refs/heads/candidate) == "$source" ]] || fail 'Bundle/source mismatch'
  git -C .candidate-source merge-base --is-ancestor "$previous" "$source"
  git -C .candidate-source merge-base --is-ancestor "$incoming" "$source"
  if [[ ${1:-} != bare ]]; then git -C .candidate-source worktree add -q --detach "$PWD/candidate" "$source"; fi
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then "$@"; fi
