#!/usr/bin/env bash
set -euo pipefail

# Run on the Linux ARM64 release builder. The destination is a new directory.
if [[ "$#" != 1 || "$(uname -s):$(uname -m)" != Linux:aarch64 ]]; then
  echo 'usage on Linux ARM64: build-namespace-agentd.sh NEW_OUTPUT_DIRECTORY' >&2
  exit 2
fi
source_revision=0fefb8f2fed3da964819afd222227dc1c5b0e78f
script_dir=$(cd -- "$(dirname -- "$0")" && pwd)
mkdir -- "$1"
output=$(cd -- "$1" && pwd)
git clone --quiet --depth 1 --branch v0.7.16 \
  https://github.com/superradcompany/microsandbox.git "$output/source"
source="$output/source"
[[ "$(git -C "$source" rev-parse HEAD)" == "$source_revision" ]]
install -m 0644 "$script_dir/namespace-agentd.rs" "$source/crates/agentd/bin/namespace.rs"
cat >> "$source/crates/agentd/Cargo.toml" <<'TOML'

[[bin]]
name = "allrice-namespace-agentd"
path = "bin/namespace.rs"
TOML
cargo build --manifest-path "$source/Cargo.toml" --locked --release \
  -p microsandbox-agentd --bin allrice-namespace-agentd
install -m 0555 "$source/target/release/allrice-namespace-agentd" \
  "$output/allrice-namespace-agentd"
