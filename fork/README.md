# Qualified Plannotator releases

`fork-ci` runs Candidate on schedule or by manual dispatch. `downstream/stable` is the rolling integration source; the latest published `qualified/<version>` release is the install authority. Use the plugin archive and Linux x64 CLI from that same release, verifying both SHA-256 values in `manifest.json`. Do not update either component from upstream independently. Official OMP and OpenCode keep their existing launchers and update settings.

Candidate pins a stable upstream release, merges it into the last qualified source, and runs its full standard test lanes plus the packaged host checks. Only the publish job can move the fork's release refs. A conflict or test failure leaves the published pair unchanged. Run Candidate manually if the cron does not fire. Installing a staged pair or rolling back requires an offline maintenance window; do not activate while OMP, OpenCode or the standalone CLI is in use.

## Resolve an integration conflict

Use the two SHAs in the failure, merge the pinned upstream commit into the last qualified source on a temporary fork-only branch, and review the resolution. Push that branch, then dispatch Candidate with the same `upstream_ref` and the full reviewed `integration_ref`. Both ancestors must be present. Candidate does not push to upstream PR heads or post comments. After B [#4718](https://github.com/backnotprop/plannotator/pull/4718), D [#4719](https://github.com/backnotprop/plannotator/pull/4719), C [#4722](https://github.com/backnotprop/plannotator/pull/4722), H [#4720](https://github.com/backnotprop/plannotator/pull/4720), or G [#4725](https://github.com/backnotprop/plannotator/pull/4725) ships upstream, inspect the net diff and remove only redundant downstream behavior using the same reviewed path.

## Recover interrupted publication

Dispatch a fresh Candidate run. It recovers a qualified draft before selecting upstream, even if `downstream/stable` has not advanced. The publisher loads the recorded run and artifact, checks the original source handoff and uploaded bytes, and finishes only that release. A missing artifact or mismatched ref stops recovery; do not move a tag or overwrite a mismatched asset. For the bootstrap release, repeat the original `fork/publish.sh` invocation with the same locally verified artifacts and source. The draft-first protocol also works with GitHub's native immutable releases; no separate signing system is needed.
