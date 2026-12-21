# Qualified Plannotator releases

`fork-ci` runs Candidate on schedule or by manual dispatch. `downstream/stable` is the rolling integration source; the latest published `qualified/<version>` release is the install authority. Use the plugin archive and Linux x64 CLI from that same release, verifying both SHA-256 values in `manifest.json`. Do not update either component from upstream independently. Official OMP and OpenCode keep their existing launchers and update settings.

Candidate pins a stable upstream release, merges the last qualified source into it, and runs its full standard test lanes plus the packaged host checks. Only trusted publication jobs can move the fork's release refs. A conflict or test failure leaves the published pair unchanged. Run Candidate manually if the cron does not fire.

## Installed workflow

The CLI at `~/.local/bin/plannotator` and OMP's linked plugin both resolve through `~/.local/share/plannotator-fork/current`. Check the pair with `plannotator --version`, `omp plugin list --json`, and `omp plugin doctor --json`.

Use native OMP `/plan`, wait for Plannotator approval, then continue in native OMP Work with the approved context. Work changes require gated Plannotator diff review; revisions after Request changes require a new gated review. Legacy Plan submission is denied. Keep `reviewWait: true`, `planAutoApprove: false`, and Plannotator's upstream `autoUpdate` and `updateCheck` disabled.

Official OMP updates normally. Its native Plan picker remains active alongside the Plannotator browser; the first accepted answer wins. Use the browser for the intended workflow, not the terminal picker. Browser-only approval requires upstream ownership support ([OMP #22187](https://github.com/can1357/oh-my-pi/pull/22187)); the experimental OMP host and bridge are not part of this distribution.

**Native Plan qualification limit (OMP 19.7.1):** `advisor.syncBacklog: strict` waits at the Advisor boundary before a queued proposal. The native review event itself is not an Advisor/refinement barrier, and an extension can answer a review ID but cannot bind approval atomically to the displayed plan bytes. OMP can re-read the changed file when committing approval. Do not treat this bridge as a guarantee against unseen edits. The host needs to settle Advisor-driven refinement before opening review, hold automatic input while it is open, and validate the reviewed revision when committing approval.

For isolated qualifications, use a short writable `TMPDIR` with enough space for native-addon extraction and `tmux` sockets. Retain the JUnit report, artifact hashes, and the relevant PTY/provider logs rather than extra extracted pairs.

## Stage, apply, or roll back

The daily user timer `plannotator-fork-update.timer` stages the verified pair and notifies you when a newer version is ready. Check it with `systemctl --user list-timers plannotator-fork-update.timer`; check staging with `journalctl --user -u plannotator-fork-update.service`. Staging never changes `current`.

Close OMP, OpenCode, and Plannotator, then run `plannotator-fork-update apply` from a plain terminal. To restore the previous qualified pair, use `plannotator-fork-update rollback` in the same maintenance window. If an apply was interrupted, rollback restores the pre-apply pair instead of finishing the update. There is no previous qualified pair until the first successful apply. Do not start a consumer during maintenance: the updater checks for running consumers, but their startup is not locked. The timer never applies or rolls back updates.

Staging and activation qualify the installed OMP against the pair and the actual local Plan bridge, even if OMP matches the CI build. Each pair keeps the suite that accepted it so rollback does not require the old release to implement new features. A result is reused only while the host, release manifest and qualification inputs match. This does not pin or replace the official OMP updater.

The verified extension archive carries the updater and its qualification suite together. Before replacing the original 0.29.33 updater, preserve the four original TypeScript files in that release's `qualification/` directory, alongside `required-scenarios.tsv` and `check-junit.py` from this revision. Verify their hashes against the original qualified installation and that the preserved bridge matches the installed bridge. After isolated stage, apply, and rollback qualification passes, replace the updater executable atomically from the verified release's `package/qualification/plannotator-fork-update` during the offline maintenance window.

For recovery of the original pre-cutover installation only, run `bash fork/restore.sh restore /absolute/rollback/snapshot` from a plain terminal with all three consumers closed. It verifies the original backup and refuses if the active pair or durable installed state changed. Use the updater for routine paired rollback.

## Resolve an integration conflict

Use the two SHAs in the failure. Start a temporary fork-only branch at the pinned upstream commit, merge the last qualified source into it, and review the resolution. The pinned upstream commit must be the first parent so the standard CI checks compare downstream changes against it. Push that branch, then dispatch Candidate with the same `upstream_ref` and the full reviewed `integration_ref`. Candidate does not push to upstream PR heads or post comments. After B [#4718](https://github.com/backnotprop/plannotator/pull/4718), D [#4719](https://github.com/backnotprop/plannotator/pull/4719), C [#4722](https://github.com/backnotprop/plannotator/pull/4722), H [#4720](https://github.com/backnotprop/plannotator/pull/4720), or G [#4725](https://github.com/backnotprop/plannotator/pull/4725) ships upstream, inspect the net diff and remove only redundant downstream behavior using the same reviewed path.

## Recover interrupted publication

Dispatch a fresh Candidate run. It recovers a qualified draft before selecting upstream, even if `downstream/stable` has not advanced. The publisher loads the recorded run and artifact, checks the original source handoff and uploaded bytes, and finishes only that release. A missing artifact or mismatched ref stops recovery; do not move a tag or overwrite a mismatched asset.
