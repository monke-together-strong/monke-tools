#!/usr/bin/env bash
# Build what every run starts from: the fixture project as its own Git repository with this
# checkout's packages, and T3 Code's prompt and tools. Run `vp install` first.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cache=$HOME/.cache/monke-agent-eval
template=$cache/template
rm -rf "$template"
mkdir -p "$cache/bin"
cp -r "$here/fixture" "$template"
cp -r "$here/../node_modules" "$template/node_modules"
rm -rf "$template"/node_modules/{.vite,.vite-temp,.vitest,.cache}
cp "$(bun -e 'console.log(process.execPath)')" "$cache/bin/bun"
cd "$template"
git init -q -b main
git config user.name Dev
git config user.email dev@example.com
git config receive.denyCurrentBranch ignore
# Your global setting would write this folder's path into the index.
git config core.untrackedCache false
git add -A
git commit -qm "Take berth bookings and export them"
git remote add origin https://github.com/harbour-tools/berthbook.git
git update-ref refs/remotes/origin/main HEAD
git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main
node "$here/snapshot.ts"
