#!/usr/bin/env bash
set -euo pipefail

# Azure runs the compiled entrypoint. Never publish the checkout, .git, local
# environment files or build-only tools to the App Service web root.
test -f dist/main.js
test -f node_modules/.prisma/client/index.js
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp package.json package-lock.json prisma.config.ts "$stage/"
cp -R dist prisma "$stage/"
(
  cd "$stage"
  npm pkg set 'scripts.start=node dist/main.js'
  npm ci --omit=dev --no-audit --no-fund
)
mkdir -p "$stage/node_modules/.prisma"
cp -R node_modules/.prisma/client "$stage/node_modules/.prisma/"
archive="${RUNNER_TEMP:-$PWD}/customer-${GITHUB_SHA:-local}.zip"
(
  cd "$stage"
  node -e "require('@prisma/client'); require('./dist/app.module'); console.log('Production imports OK')"
  zip -q -r "$archive" .
)
echo "Created ${archive##*/}"
