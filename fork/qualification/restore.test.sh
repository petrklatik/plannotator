#!/usr/bin/env bash
set -euo pipefail

script=$(cd -- "$(dirname -- "$0")/.." && pwd)/restore.sh
box=$(mktemp -d)
trap 'rm -rf -- "$box"' EXIT
export HOME="$box/home"
source "$script"
# Do not contact the user's service manager.
systemctl() { [[ $1 == --user ]]; }
mkdir -p "$root/releases/$expected" "$units" "$bin" "$agent/extensions" "$HOME/.plannotator" "$HOME/.omp/plugins/node_modules/@plannotator/pi-extension" "$backup_root/fork-cutover.test/files"
backup="$backup_root/fork-cutover.test"
for path in "${paths[@]}"; do [[ -d $HOME/$path ]] || printf 'original\n' > "$HOME/$path"; done
(cd "$HOME"; cp --parents -a "${paths[@]}" "$backup/files/")
inventory "$HOME" "${paths[@]}" > "$backup/inventory"
for path in "${installed[@]:1:3}" "$root/update.lock"; do touch "$path"; done
ln -s "releases/$expected" "$root/current"
printf 'qualified\n' > "$root/releases/$expected/plugin"
ln -s plugin "$root/releases/$expected/entry"
printf 'applied\n' > "$agent/config.yml"
rm "$HOME/.omp/plugins/bun.lock"
stage="$root/.stage.Ab12Cd"
mkdir -m 700 "$stage"
printf 'manifest\n' > "$stage/manifest.json"
# Capture as the original release did, with the transient tree included.
tracked=()
for path in "${paths[@]}"; do [[ $path == .omp/plugins/bun.lock ]] || tracked+=("$path"); done
inventory "$HOME" "${tracked[@]}" "${installed[@]:0:4}" > "$backup/applied.inventory"
legacy=$(sha256sum "$backup/applied.inventory")
(verify_restore "$backup")
rm -r "$stage"
(verify_restore "$backup")
[[ $(sha256sum "$backup/applied.inventory") == "$legacy" ]]
applied_inventory > "$backup/applied.inventory"
mkdir -m 700 "$stage"
printf 'different manifest\n' > "$stage/manifest.json"
(verify_restore "$backup")
rm -r "$stage"
refuses() {
  if (verify_restore "$backup") > "$box/refusal" 2>&1; then
    printf 'Restore guard accepted %s\n' "$1" >&2
    exit 1
  fi
  grep -Fq "$2" "$box/refusal"
}
drift() { refuses "$1" 'Installed files changed'; }
printf 'new setting\n' >> "$agent/config.yml"; drift config
printf 'applied\n' > "$agent/config.yml"
printf 'new package\n' >> "$root/releases/$expected/plugin"; drift package
printf 'qualified\n' > "$root/releases/$expected/plugin"
chmod 755 "$root/releases/$expected/plugin"; drift mode
chmod 600 "$root/releases/$expected/plugin"
ln -sfn missing "$root/releases/$expected/entry"; drift symlink
ln -sfn plugin "$root/releases/$expected/entry"
ln -s missing "$HOME/.omp/plugins/bun.lock"; drift 'dangling Bun lock'; rm "$HOME/.omp/plugins/bun.lock"
ln -s "releases/$expected" "$stage"; drift 'staging symlink'; rm "$stage"
touch "$stage"; drift 'staging regular file'; rm "$stage"
mkdir -m 700 "$root/releases/.stage.Ab12Cd"; drift 'nested staging lookalike'; rmdir "$root/releases/.stage.Ab12Cd"
ln -sfn releases/other "$root/current"; refuses 'changed active pair' 'The pair changed'; ln -sfn "releases/$expected" "$root/current"
ln -s releases/other "$root/previous"; refuses 'previous pointer' 'The pair changed'; rm "$root/previous"
touch "$root/activation.json"; refuses 'activation transaction' 'The pair changed'; rm "$root/activation.json"
(flock -x 8; refuses 'busy updater' 'The updater is running') 8< "$root/update.lock"
printf 'tampered\n' >> "$backup/files/.omp/agent/config.yml"
if (verify_restore "$backup"; restore "$backup"); then echo 'Restore accepted a corrupt backup' >&2; exit 1; fi
[[ $(< "$agent/config.yml") == applied && -L $root/current ]]
printf 'original\n' > "$backup/files/.omp/agent/config.yml"
(verify_restore "$backup"; restore "$backup")
inventory "$HOME" "${paths[@]}" | cmp -s - "$backup/inventory"
[[ ! -e $root ]]
printf 'Restore inventory: legacy staging, durable drift, busy lock, backup integrity and exact restoration passed\n'
