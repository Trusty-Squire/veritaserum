#!/bin/sh
set -eu

export VS_HARNESS=goose
: "${VS_EXECUTOR:=ollama}"
export VS_EXECUTOR

node_bin=node
if [ -r "$PLUGIN_ROOT/runtime/node-path" ]; then
  IFS= read -r node_bin < "$PLUGIN_ROOT/runtime/node-path"
fi

for dist in "$PLUGIN_ROOT/runtime/node_modules/veritaserum/dist" "$PLUGIN_ROOT/../../dist"; do
  if [ -f "$dist/hook-cli.cjs" ]; then
    if [ "${1:-}" = "--corrective" ]; then
      exec "$node_bin" "$dist/cli.js" hook-stop-goose-block
    fi
    exec "$node_bin" "$dist/hook-cli.cjs"
  fi
done

if [ "${1:-}" = "--corrective" ]; then
  if command -v veritaserum >/dev/null 2>&1; then
    exec veritaserum hook-stop-goose-block
  fi
else
  if command -v veritaserum-hook >/dev/null 2>&1; then
    exec veritaserum-hook
  fi
  if command -v veritaserum >/dev/null 2>&1; then
    exec veritaserum hook-stop
  fi
fi
