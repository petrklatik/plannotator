#!/usr/bin/env bash
set -euo pipefail

root=$PWD
out=$root/qualified
version=$(jq -er .version handoff/source.json)
mkdir -p "$out/handoff" "$RUNNER_TEMP/qualification"
cp handoff/source.{bundle,json} "$out/handoff/"
bash fork/qualification/restore.test.sh

cd candidate
bun install --frozen-lockfile
bun run typecheck
bun run build:viewer-pin
bun run build:pi
cli="$out/plannotator-linux-x64"
bun build apps/hook/server/index.ts --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --no-compile-autoload-tsconfig --no-compile-autoload-package-json \
  --target=bun-linux-x64-baseline --define "__CLI_VERSION__=\"$version\"" --define __PLANNOTATOR_RELEASE__=true --outfile "$cli"

cd apps/pi-extension
jq --arg version "$version" '.version=$version' package.json > package.tmp && mv package.tmp package.json
jq -n --arg version "$version" '{version:$version}' > release.json
bun pm pack --filename "$RUNNER_TEMP/extension.tgz"
builddir="$RUNNER_TEMP/qualification"
tar -xzf "$RUNNER_TEMP/extension.tgz" -C "$builddir"
cd "$builddir/package"
for file in package.json release.json; do [[ $(jq -er .version "$file") == "$version" ]]; done
bun install --production --ignore-scripts
cd ..
tar -czf "$out/pi-extension.tar.gz" package
checksums="$RUNNER_TEMP/qualification.sha256"
sha256sum "$out/pi-extension.tar.gz" "$cli" > "$checksums"

# Qualification reads the actual published archive, not the pre-pack directory.
mkdir "$builddir/unpacked"
tar -xzf "$out/pi-extension.tar.gz" -C "$builddir/unpacked"
omp_version=19.7.1
omp_sha=1089af270361ddbd299e1a0720dc5c428cf237529cc991af968eb3c83f930f1d
omp="$builddir/omp"
curl --fail --location --silent --show-error --retry 3 "https://github.com/can1357/oh-my-pi/releases/download/v$omp_version/omp-linux-x64" -o "$omp"
printf '%s  %s\n' "$omp_sha" "$omp" | sha256sum -c -
chmod u+x "$omp"
[[ "$($omp --version)" == "omp/$omp_version" ]]
[[ "$(PLANNOTATOR_UPDATE_CHECK=0 "$cli" --version)" == "plannotator $version" ]]

cd "$root"
export PLANNOTATOR_PACKAGE="$builddir/unpacked/package" PLANNOTATOR_CLI="$cli" PLANNOTATOR_OMP_BIN="$omp"
export PLANNOTATOR_BRIDGE="$root/fork/qualification/native-plan-plannotator.ts"
export PLANNOTATOR_PLAYWRIGHT="$root/candidate/node_modules/@playwright/test/index.mjs"
export PLANNOTATOR_CHROME=$(command -v google-chrome)
command -v hg tmux >/dev/null
junit="$RUNNER_TEMP/qualification.xml"
bun test ./fork/qualification/qualification.test.ts --reporter=junit --reporter-outfile="$junit"
python3 - "$junit" <<'PY'
import sys
from xml.etree import ElementTree
cases = ElementTree.parse(sys.argv[1]).findall('.//testcase')
required = {
    'legacy Plan cannot approve without an interactive UI',
    'legacy Plan submit is blocked by user policy',
    'legacy Plan submit is unavailable outside planning mode',
    'linked native Plan refines, approves once, then reaches gated Work',
}
if (len(cases) < 25 or not required <= {c.get('name') for c in cases}
        or any(c.find('skipped') is not None for c in cases)):
    sys.exit('Packaged qualification is incomplete or skipped')
PY
sha256sum -c "$checksums"
read -r plugin_sha _ < "$checksums"
cli_sha=$(awk 'NR == 2 { print $1 }' "$checksums")
jq --arg run "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID" \
   --arg omp "$omp_version" --arg ompSha "$omp_sha" \
   --arg plugin "$plugin_sha" --arg cli "$cli_sha" \
   'del(.previous) + {runUrl:$run,omp:{version:$omp,sha256:$ompSha},assets:{"pi-extension.tar.gz":{sha256:$plugin},"plannotator-linux-x64":{sha256:$cli}}}' \
   handoff/source.json > "$out/manifest.json"
