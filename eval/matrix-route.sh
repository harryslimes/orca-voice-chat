#!/usr/bin/env bash
# Two-stage routing (route.ts): the lexical retriever picks a category of place, then one flat decision over
# that category's list. Qwen at 52 and GLiDE (Flide, :8103) at 52 and 255, on the three fixtures, one server at a time.
cd "$(dirname "$0")/.."
R="node --experimental-strip-types --no-warnings eval/run.ts --protocol jev"
QWEN="${QWEN_URL:-http://100.73.210.77:8094/v1}"
GLIDE="${GLIDE_URL:-http://100.73.210.77:8103/v1}"
FIXTURES=(eval/fixture.json eval/fixture-1.11.json eval/synthetic-300.json)
run() { local url=$1 model=$2 tag=$3; shift 3; for fx in "${FIXTURES[@]}"; do $R --url "$url" --model "$model" "$@" --fixture "$fx" --tag "$tag"; done; }
run "$QWEN" Qwen4-35B-A3B-Decision qwen-route52 --style flat --budget 52 --route
run "$GLIDE" GLiDE-2B glide-route52 --style flat --budget 52 --route
run "$GLIDE" GLiDE-2B glide-route255 --style flat --budget 255 --route
