#!/usr/bin/env bash
set -euo pipefail

mode=${1:?pack, restore, restore-web or restore-store}
staging=${CI_BUILD_INPUTS_DIR:?}
identity() {
  git rev-parse HEAD
  printf '%s\n' "$(pwd -P)" "$(node --version)" "$(pnpm --version)" "${RUNNER_OS:-}" "${RUNNER_ARCH:-}"
}
store_path() {
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { isAbsolute } from "node:path";
    import { parse } from "yaml";
    const { storeDir } = parse(readFileSync("node_modules/.modules.yaml", "utf8"));
    if (typeof storeDir !== "string" || !isAbsolute(storeDir)) process.exit(1);
    process.stdout.write(storeDir);
  '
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
      tar --null -T - -cf - |
      zstd -q -T2 -1 -o "$staging/workspace.tar.zst"
    tar --exclude=apps/web/.next/cache -cf - apps/web/.next |
      zstd -q -T2 -1 -o "$staging/web.tar.zst"
    tar -C "$(store_path)" -cf - files index |
      zstd -q -T2 -1 -o "$staging/store.tar.zst"
    (
      cd "$staging"
      for archive in workspace web store; do
        sha256sum "$archive.tar.zst" > "$archive.sha256"
      done
    )
    ;;
  restore|restore-web|restore-store)
    identity | cmp - "$staging/identity"
    archive=workspace
    directory=.
    if [[ "$mode" == restore-web ]]; then
      archive=web
    elif [[ "$mode" == restore-store ]]; then
      archive=store
      directory=$(store_path)
      mkdir -p "$directory"
    fi
    (cd "$staging" && sha256sum -c "$archive.sha256")
    zstd -dc -- "$staging/$archive.tar.zst" | tar -C "$directory" -xf -
    ;;
  *)
    exit 2
    ;;
esac
