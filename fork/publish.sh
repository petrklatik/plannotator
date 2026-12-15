#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/source.sh"

files=(manifest.json pi-extension.tar.gz plannotator-linux-x64)
verify_pair() {
  local dir=$1 file expected
  for file in "${files[@]:1}"; do
    expected=$(jq -er --arg file "$file" '.assets[$file].sha256 | select(test("^[0-9a-f]{64}$"))' "$dir/manifest.json")
    [[ $(digest "$dir/$file") == "$expected" ]] || fail "Checksum mismatch: $dir/$file"
  done
}

publish() {
  local run=${1:-} artifact=${2:-} dir=${3:-} bootstrap_source=${4:-}
  local draft listing id tag data candidate previous branch tag_sha prior file state candidate_dir
  local url="https://github.com/$fork.git"
  listing=$(releases "$fork")
  draft=$(jq -ce '[.[] | select(.draft and (.tag_name | startswith("qualified/")))] | if length > 1 then error("Multiple qualified drafts") else first // {} end' <<< "$listing")
  id=$(jq -r '.id // empty' <<< "$draft")
  if [[ -n $id ]]; then
    [[ -z $dir || -n $bootstrap_source ]] || fail 'A new qualified draft appeared; dispatch Candidate to recover it first'
    data=$(jq -er '.body | fromjson' <<< "$draft") || fail "Invalid recovery record in qualified draft $id"
    tag=$(jq -er .tag_name <<< "$draft")
    if [[ -z $bootstrap_source ]]; then
      run=$(jq -er '.run | select(test("^[0-9]+$"))' <<< "$data")
      artifact=$(jq -er '.artifact | select(test("^qualified-[0-9]+$"))' <<< "$data") || fail "Draft $tag requires the original bootstrap publication command"
      SOURCE_HANDOFF_SHA256=$(jq -er '.handoffSha256 | select(test("^[0-9a-f]{64}$"))' <<< "$data")
      dir=$(mktemp -d)
      gh run download "$run" -R "$fork" -n "$artifact" -D "$dir" || fail "Cannot recover original tested bytes for $tag from run $run ($artifact)"
    fi
    [[ $(digest "$dir/manifest.json") == "$(jq -er .manifestSha256 <<< "$data")" ]] || fail "Original manifest mismatch for $tag"
  elif [[ -z $dir ]]; then
    prior=$(latest_qualified)
    branch=$(remote_sha "$url" "$stable")
    if [[ -n $prior ]]; then
      [[ -n $branch && $branch == "$(remote_sha "$url" "refs/tags/$prior")" ]] || fail "Stable ref $branch differs from $prior and no recovery draft exists"
    else
      [[ -z $branch ]] || fail "Stable ref $branch has neither a qualified release nor a recovery draft"
    fi
    echo 'recovered=false' >> "$GITHUB_OUTPUT"
    return
  fi
  [[ -s $dir/manifest.json ]] || fail 'Missing tested release manifest'
  dir=$(realpath "$dir")
  verify_pair "$dir"
  local version upstream_sha
  version=$(jq -er '.version | select(test("^[0-9]+\\.[0-9]+\\.[0-9]+\\+pk\\.[0-9a-f]{12}$"))' "$dir/manifest.json")
  candidate=$(jq -er .sourceCommit "$dir/manifest.json")
  upstream_sha=$(jq -er .upstreamSha "$dir/manifest.json")
  sha "$candidate" && sha "$upstream_sha" || fail 'Invalid qualified commit identities'
  [[ ${tag:-qualified/$version} == "qualified/$version" ]] || fail 'Draft tag does not match the original manifest'
  tag="qualified/$version"
  tag_sha=$(remote_sha "$url" "refs/tags/$tag")
  branch=$(remote_sha "$url" "$stable")
  [[ -z $tag_sha || $tag_sha == "$candidate" ]] || fail "Existing tag $tag points to $tag_sha, not $candidate"
  [[ -z $tag_sha || $branch == "$candidate" ]] || fail "Tag $tag exists but stable does not point to $candidate"
  prior=$(latest_qualified)
  if [[ $prior == "$tag" ]]; then
    [[ $branch == "$candidate" && $tag_sha == "$candidate" ]] || fail "Published release $tag has inconsistent refs"
    local already
    already=$(mktemp -d)
    gh release download "$tag" -R "$fork" -D "$already"
    for file in "${files[@]}"; do cmp "$dir/$file" "$already/$file"; done
    return
  fi
  previous=
  if [[ -n $prior ]]; then
    previous=$(remote_sha "$url" "refs/tags/$prior")
    sha "$previous" || fail "Missing qualified tag $prior"
  fi
  [[ $branch == "$previous" || ( $branch == "$candidate" && $tag_sha == "$candidate" && -n $id ) ]] || fail "Stable ref $branch differs from expected $previous"
  if [[ -z $bootstrap_source ]]; then
    (cd "$dir" && verify_handoff)
    [[ $(jq -er .previous "$dir/handoff/source.json") == "$previous" &&
       $(jq -er .sourceCommit "$dir/handoff/source.json") == "$candidate" &&
       $(jq -er .upstreamSha "$dir/handoff/source.json") == "$upstream_sha" ]] || fail 'Tested source handoff differs from promotion inputs'
    local scratch
    scratch=$(mktemp -d)
    (cd "$scratch" && ln -s "$dir/handoff" handoff && checkout_source bare)
    candidate_dir="$scratch/.candidate-source"
  else
    [[ -z $previous && $(git -C "$bootstrap_source" rev-parse HEAD) == "$candidate" ]] || fail 'Bootstrap requires the exact initial source and no earlier release'
    git -C "$bootstrap_source" merge-base --is-ancestor "$upstream_sha" "$candidate"
    candidate_dir=$bootstrap_source
  fi
  if [[ -z $id ]]; then
    data=$(jq -cn --arg run "$run" --arg artifact "$artifact" --arg sum "$(digest "$dir/manifest.json")" \
      --arg handoff "${SOURCE_HANDOFF_SHA256:-}" '{run:$run,artifact:$artifact,manifestSha256:$sum,handoffSha256:$handoff}')
    id=$(gh api --method POST "repos/$fork/releases" -f tag_name="$tag" -f name="$version" -f body="$data" -F draft=true --jq .id)
    draft=$(gh api "repos/$fork/releases/$id")
  fi
  for file in "${files[@]}"; do
    state=$(jq -r --arg file "$file" '.assets[] | select(.name == $file) | .state' <<< "$draft")
    case $state in
      '') gh release upload "$tag" "$dir/$file" -R "$fork" ;;
      uploaded) ;;
      *) fail "Asset $file on draft $tag is in state $state; inspect the interrupted upload" ;;
    esac
  done
  local check
  check=$(mktemp -d)
  gh release download "$tag" -R "$fork" -D "$check"
  for file in "${files[@]}"; do cmp "$dir/$file" "$check/$file"; done
  [[ $(find "$check" -maxdepth 1 -type f | wc -l) == "${#files[@]}" ]] || fail "Unexpected release assets: $tag"
  # The two refs move together. No checkout or execution of the integrated tree here.
  if [[ $branch != "$candidate" ]]; then
    git -C "$candidate_dir" push --atomic "$url" "$candidate:$stable" "$candidate:refs/tags/$tag"
  fi
  [[ $(remote_sha "$url" "$stable") == "$candidate" && $(remote_sha "$url" "refs/tags/$tag") == "$candidate" ]] || fail "Ref verification failed: $tag"
  gh api --method PATCH "repos/$fork/releases/$id" -F draft=false --jq .html_url
  if [[ $# == 0 ]]; then echo 'recovered=true' >> "$GITHUB_OUTPUT"; fi
}

publish "$@"
