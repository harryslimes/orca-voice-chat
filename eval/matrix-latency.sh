#!/usr/bin/env bash
# Latency at concurrency 1 (one command at a time, no queueing on the server): the candidates from the
# menu-style and routing matrices, on the 1.11 fixture and synthetic-300. One server at a time.
cd "$(dirname "$0")/.."
R="node --experimental-strip-types --no-warnings eval/run.ts --protocol jev --concurrency 1"
QWEN="${QWEN_URL:-http://100.73.210.77:8094/v1}"
GLIDE="${GLIDE_URL:-http://100.73.210.77:8103/v1}"
FIXTURES=(eval/fixture-1.11.json eval/synthetic-300.json)
run() { local url=$1 model=$2 tag=$3; shift 3; for fx in "${FIXTURES[@]}"; do $R --url "$url" --model "$model" "$@" --fixture "$fx" --tag "$tag"; done; }
run "$QWEN" Qwen4-35B-A3B-Decision qwen-nested52-c1 --variant budget --budget 52 --retrieve
run "$QWEN" Qwen4-35B-A3B-Decision qwen-route52-c1 --style flat --budget 52 --route
run "$GLIDE" GLiDE-2B glide-nested52-c1 --variant budget --budget 52 --retrieve
run "$GLIDE" GLiDE-2B glide-flat52-c1 --style flat --budget 52
run "$GLIDE" GLiDE-2B glide-route52-c1 --style flat --budget 52 --route
run "$GLIDE" GLiDE-2B glide-route255-c1 --style flat --budget 255 --route
