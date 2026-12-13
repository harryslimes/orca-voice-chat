#!/usr/bin/env bash
# The budget evaluation (NAVMAP-BUDGET.md) against the JEV-style decision server.
# DECISION_URL defaults to the GX10's; runs one configuration at a time so latencies are comparable.
# Pass configuration tags to run only those, e.g. `eval/matrix-budget.sh retr26 retr52`.
cd "$(dirname "$0")/.."
URL="${DECISION_URL:-http://100.73.210.77:8094/v1}"
MODEL="${DECISION_MODEL:-Qwen4-35B-A3B-Decision}"
R="node --experimental-strip-types --no-warnings eval/run.ts --protocol jev --url $URL --model $MODEL"
declare -A CONF=(
  [legacy256]="--variant nested"
  [tree52]="--variant budget --budget 52"
  [retr52]="--variant budget --budget 52 --retrieve"
  [retr52-beam]="--variant budget --budget 52 --retrieve --beam 0.5"
  [tree26]="--variant budget --budget 26"
  [retr26]="--variant budget --budget 26 --retrieve"
  [retr26-beam]="--variant budget --budget 26 --retrieve --beam 0.5"
  # VN-1: the 1.11 fixture (host API 1.11 reads: tabs, projects, Settings pages, commands, a pending answer).
  [vn1]="--variant budget --budget 52 --retrieve"
)
TAGS=("$@")
[ ${#TAGS[@]} -eq 0 ] && TAGS=(legacy256 tree52 retr52 retr52-beam tree26 retr26 retr26-beam)
FIXTURES=(eval/fixture.json eval/synthetic-300.json)
[[ " ${TAGS[*]} " == *" vn1 "* ]] && FIXTURES+=(eval/fixture-1.11.json)
for fx in "${FIXTURES[@]}"; do
  for t in "${TAGS[@]}"; do $R --fixture $fx ${CONF[$t]} --tag $t; done
done
