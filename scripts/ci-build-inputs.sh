#!/usr/bin/env bash
set -euo pipefail

mode=${1:?pack, restore or restore-web}
staging=${CI_BUILD_INPUTS_DIR:?}
identity() {
  git rev-parse HEAD
  printf '%s\n' "$(pwd -P)" "$(node --version)" "$(pnpm --version)" "${RUNNER_OS:-}" "${RUNNER_ARCH:-}"
}

case "$mode" in
  pack)
    mkdir -p "$staging"
    identity > "$staging/identity"
    git ls-files -z -- 'apps/*/package.json' 'packages/*/package.json' |
      (
        printf '%s\0' node_modules
        while IFS= read -r -d '' manifest; do
          case "$manifest" in
            apps/*/*/package.json|packages/*/*/package.json) continue ;;
          esac
          workspace=${manifest%/package.json}
          for directory in node_modules dist; do
            if [[ -d "$workspace/$directory" ]]; then
              printf '%s\0' "$workspace/$directory"
            fi
          done
        done
        printf '%s\0' packages/d-entry-principal/lib packages/dsh-native-history-source/lib
      ) |
      tar --use-compress-program='zstd -T2 -1' --null -T - -cf "$staging/workspace.tar.zst"
    tar --use-compress-program='zstd -T2 -1' --exclude=apps/web/.next/cache -cf "$staging/web.tar.zst" apps/web/.next
    (cd "$staging" && sha256sum workspace.tar.zst > workspace.sha256 && sha256sum web.tar.zst > web.sha256)
    ;;
  restore|restore-web)
    identity | cmp - "$staging/identity"
    archive=workspace
    if [[ "$mode" == restore-web ]]; then
      archive=web
    fi
    (cd "$staging" && sha256sum -c "$archive.sha256")
    tar --use-compress-program=zstd -xf "$staging/$archive.tar.zst"
    ;;
  *)
    exit 2
    ;;
esac
