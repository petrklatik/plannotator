# Fork candidates

`fork-ci` is the default branch for Actions. `main` mirrors upstream and is not a candidate branch. The Candidate workflow cherry-picks independent topics onto a released upstream tag. It uploads an archive containing `package/` and `package/fork-manifest.json`; it never publishes to npm or pushes source.

- `official` (default, including scheduled runs): B+D+C+H+G; use with official OMP. The Bun terminal fix (A) ships in v0.29.28 and is no longer applied as a topic.
- `external-plan` (manual): the same topics plus F. Use with the OMP fork at the manifest's `ompCommit`. This workflow builds the Plannotator package, not an OMP binary.

Each topic line is `branch base-sha upstream-pr-url-or--`. Update the base when rebasing a topic. An existing upstream PR head must not be changed without separate authorization; use a distinct fork branch. A merged topic stays in the candidate until the release tag contains its merge commit. Remove released rows before retiring their branches.

Dispatch with a released `upstream_ref` (or leave it empty for latest). An unexpired artifact is reused only for the same workflow file SHA-256, variant, release commit, OMP commit (if any), and ordered source commits actually applied. `conflict_probe` uses a temporary fork branch named `candidate/ci-conflict-test`: use one commit above upstream main that modifies a file absent from the selected release. The job must fail with `needs upstream changes not in <tag>`; remove that temporary branch after validation.

Download the artifact from Actions, unpack the inner archive and inspect the manifest. Link `package/` into an isolated OMP profile first. To return that profile to the official package, uninstall the link and install the pinned official version. Nothing here authorizes live migration.

## Run the pinned OMP for `external-plan`

Upstream OMP API (topic E): [can1357/oh-my-pi#22187](https://github.com/can1357/oh-my-pi/pull/22187). The external-plan manifest pins an approved head from the OMP fork. Topic F is not submitted upstream.

With Bun 1.4.4 and the native toolchain for your platform, build in a separate checkout; do not replace the installed `omp`:

```bash
omp_commit=$(jq -er .ompCommit /absolute/path/to/package/fork-manifest.json)
git clone https://github.com/petrklatik/oh-my-pi.git omp-external-plan
cd omp-external-plan
git switch --detach "$omp_commit"
bun install --ignore-scripts --frozen-lockfile
bun run gen:prompts
bun run gen:export-viewer
bun run gen:relay-extension
bun run build:native
bun packages/coding-agent/src/cli.ts --version
```

Launch that CLI with `--offline --no-extensions --extension /absolute/path/to/package/index.ts` from a scratch project and set `PLANNOTATOR_OMP_PLAN_REVIEW=1` to enable F. Use an isolated `PI_CODING_AGENT_DIR` and `PLANNOTATOR_DATA_DIR`.
