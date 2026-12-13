#!/usr/bin/env bash
# The flat-menu evaluation (menu style flat, flat-map.ts): GLiDE-2B on a flat list at 52, 100, 150 and 255 options,
# against Qwen4-35B nested (the current default: budget 52 with retrieval). The two decision servers share a GPU,
# so the runs go one after another, never in parallel.
cd "$(dirname "$0")/.."
R="node --experimental-strip-types --no-warnings eval/run.ts --protocol jev"
QWEN="${QWEN_URL:-http://100.73.210.77:8094/v1}"
GLIDE="${GLIDE_URL:-http://100.73.210.77:8099/v1}"
FIXTURES=(eval/fixture.json eval/fixture-1.11.json eval/synthetic-300.json)
for fx in "${FIXTURES[@]}"; do
  $R --url "$QWEN" --model Qwen4-35B-A3B-Decision --variant budget --budget 52 --retrieve --fixture "$fx" --tag qwen-nested52
done
for max in 52 100 150 255; do
  for fx in "${FIXTURES[@]}"; do
    $R --url "$GLIDE" --model GLiDE-2B --style flat --budget "$max" --fixture "$fx" --tag "glide-flat$max"
  done
done
