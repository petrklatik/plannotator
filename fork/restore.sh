#!/usr/bin/env bash
set -euo pipefail
# The offline guard must never inherit fixture shims or project-local tools.
export PATH=/usr/local/bin:/usr/bin:/bin
umask 077

expected=0.29.33+pk.172304c5457e
bin="$HOME/.local/bin"
omp="$bin/omp"
root="$HOME/.local/share/plannotator-fork"
agent="$HOME/.omp/agent"
config="$HOME/.plannotator/config.json"
units="$HOME/.config/systemd/user"
backup_root="$HOME/.omp/plugin-artifacts/rollback"
name=@plannotator/pi-extension
paths=(.local/bin/plannotator .omp/plugins/package.json .omp/plugins/bun.lock .omp/plugins/omp-plugins.lock.json
       .omp/plugins/node_modules .omp/agent/config.yml .omp/agent/RULES.md .omp/agent/extensions/native-plan-plannotator.ts .plannotator/config.json)
installed=("$root" "$bin/plannotator-fork-update" "$units/plannotator-fork-update.timer" "$units/plannotator-fork-update.service"
           "$bin/plannotator.cutover" "$agent/config.yml.cutover" "$config.cutover")

die() { printf '%s\n' "$*" >&2; exit 1; }
plain_terminal() {
  [[ $HOME == /home/run && -t 0 ]] || die 'Run from a plain terminal as run, with normal HOME.'
  [[ -z ${PI_CODING_AGENT_DIR:-}${PI_CONFIG_FILES:-}${OMP_PROFILE:-}${PLANNOTATOR_DATA_DIR:-} ]] || die 'Unset profile/config overrides first; no live changes made.'
  if pgrep -u "$(id -u)" -xl 'omp|opencode|plannotator|plannotator-lin'; then
    die 'Close these sessions and do not launch OMP, OpenCode or Plannotator during cutover.'
  fi
}

inventory() (
  cd "$1" || exit 1
  shift
  export LC_ALL=C
  find "$@" -type f -print0 | sort -z | xargs -0r sha256sum --zero || exit 1
  find "$@" -printf '%p\t%y\t%m\t%l\0' | sort -z
)
# Applied inventory uses NUL-delimited checksum records followed by metadata.
without_staging() {
  python3 -c '
import os, re, sys
root = os.fsencode(sys.argv[1])
pattern = re.compile(re.escape(root) + rb"/\.stage\.[a-zA-Z0-9]{6}")
records = sys.stdin.buffer.read().split(b"\0")
if records.pop() != b"":
    sys.exit("Unterminated inventory record")
paths, transient = [], set()
for record in records:
    if re.match(rb"^[a-f0-9]{64}  ", record):
        path = record[66:]
    else:
        fields = record.split(b"\t", 3)
        path = fields[0]
        if len(fields) == 4 and fields[1:] == [b"d", b"700", b""] and pattern.fullmatch(path):
            transient.add(path)
    paths.append(path)
for record, path in zip(records, paths):
    parts = path.removeprefix(root + b"/").split(b"/", 1)
    if root + b"/" + parts[0] not in transient:
        sys.stdout.buffer.write(record + b"\0")
' "$root"
}

applied_inventory() {
  local item tracked=()
  for item in "${paths[@]}"; do
    # OMP can remove its Bun lockfile when switching from npm install to link.
    if [[ $item == .omp/plugins/bun.lock && ! -e $HOME/$item && ! -L $HOME/$item ]]; then
      continue
    fi
    tracked+=("$item")
  done
  inventory "$HOME" "${tracked[@]}" "${installed[@]:0:4}" | without_staging
}

restore() {
  local backup=$1 item
  [[ $backup == "$backup_root"/fork-cutover.* && -f $backup/inventory ]] || return 1
  cd "$HOME" || return 1
  inventory "$backup/files" "${paths[@]}" | cmp -s - "$backup/inventory" || return 1
  systemctl --user disable --now plannotator-fork-update.timer >/dev/null 2>&1 || :
  systemctl --user stop plannotator-fork-update.service >/dev/null 2>&1 || :
  for item in "${paths[@]}"; do
    rm -rf -- "$HOME/$item" || return 1
    cp -a --reflink=auto "$backup/files/$item" "$HOME/$item" || return 1
  done
  rm -rf -- "${installed[@]}" || return 1
  systemctl --user daemon-reload || return 1
  inventory "$HOME" "${paths[@]}" | cmp -s - "$backup/inventory" || return 1
  printf 'Restored exact pre-cutover files from %s\n' "$backup"
}

verify_restore() {
  local backup=$1
  [[ $backup == "$backup_root"/fork-cutover.* && -f $backup/inventory && -f $backup/applied.inventory && -f $root/update.lock ]] || die 'No verified completed cutover to restore'
  exec 9< "$root/update.lock"
  flock -n 9 || die 'The updater is running; nothing was restored'
  [[ $(readlink "$root/current") == "releases/$expected" && ! -L $root/previous && ! -e $root/activation.json ]] || die 'The pair changed after cutover; use plannotator-fork-update rollback'
  local recorded
  recorded=$(without_staging < "$backup/applied.inventory" | sha256sum) || die 'Invalid applied inventory'
  applied_inventory | sha256sum | cmp -s - <(printf '%s\n' "$recorded") || die 'Installed files changed after cutover; nothing was restored'
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  [[ ${1:-} == restore && $# == 2 ]] || die 'Usage: bash restore.sh restore /absolute/rollback/path'
  plain_terminal
  verify_restore "$2"
  restore "$2"
fi
