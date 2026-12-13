#!/usr/bin/env bash
# The menu-style comparison (flat-map.ts, NAVMAP-BUDGET.md): Qwen4-35B and GLiDE-2B, nested and flat, on the
# base fixture, the 1.11 fixture and synthetic-300. Runs go one after another: the two decision servers
# share a GPU, so no two configurations run at once.
#   Qwen nested 52 (the current default), Qwen flat 52.
#   GLiDE nested 52 as shipped; (a) pure-group root with explicit group wording; (b) the mixed root with
#   explicit wording; (a)/(b) with the "None" wording of (d); "None" wording alone on the nested 52 root;
#   GLiDE flat 52, 100, 150, 255 and flat 255 filled to the max (e).
cd "$(dirname "$0")/.."
R="node --experimental-strip-types --no-warnings eval/run.ts --protocol jev"
QWEN="${QWEN_URL:-http://100.73.210.77:8094/v1}"
GLIDE="${GLIDE_URL:-http://100.73.210.77:8103/v1}"
FIXTURES=(eval/fixture.json eval/fixture-1.11.json eval/synthetic-300.json)
PURE="--variant budget --budget 52 --slots 0 --pins 0 --recent-max 0 --explicit-labels --pure-root"
MIXED="--variant budget --budget 52 --retrieve --explicit-labels"
run() { local url=$1 model=$2 tag=$3; shift 3; for fx in "${FIXTURES[@]}"; do $R --url "$url" --model "$model" "$@" --fixture "$fx" --tag "$tag"; done; }
run "$QWEN" Qwen4-35B-A3B-Decision qwen-nested52 --variant budget --budget 52 --retrieve
run "$QWEN" Qwen4-35B-A3B-Decision qwen-flat52 --style flat --budget 52
run "$GLIDE" GLiDE-2B glide-nested52 --variant budget --budget 52 --retrieve
run "$GLIDE" GLiDE-2B glide-nested52-none --variant budget --budget 52 --retrieve --explicit-none
run "$GLIDE" GLiDE-2B glide-pure-explicit $PURE
run "$GLIDE" GLiDE-2B glide-pure-explicit-none $PURE --explicit-none
run "$GLIDE" GLiDE-2B glide-mixed-explicit $MIXED
run "$GLIDE" GLiDE-2B glide-mixed-explicit-none $MIXED --explicit-none
for max in 52 100 150 255; do run "$GLIDE" GLiDE-2B "glide-flat$max" --style flat --budget "$max"; done
run "$GLIDE" GLiDE-2B glide-flat255-fill --style flat --budget 255 --fill
