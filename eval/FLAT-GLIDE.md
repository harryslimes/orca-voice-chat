# Flat menus and GLiDE-2B (exp/flat-glide)

Decision servers: Qwen4-35B nested and flat on :8094 (`Qwen4-35B-A3B-Decision`); GLiDE-2B on Flide :8103 (`GLiDE-2B`, the same jev `/v1/decide` API). The earlier :8099 pass was replaced by the :8103 runs, so every GLiDE number here is from :8103. Each run is one configuration on one fixture; the runs were sequential, so the two servers never shared traffic.

Fixtures: `fixture.json` (35 utterances), `fixture-1.11.json` (145 commands, 54 of which reach the decision model; the rest are answered by name or history words before any model call), `synthetic-300.json` (40 commands, 483 workspaces).

## Overall, 220 commands (3 fixtures pooled), concurrency 4

Concurrency 4 is the eval default, so latencies include queueing on the server. The concurrency-1 table below is the one to read for latency.

| Config | Server | Accuracy | Steps per command | Options per step, mean / max | Step p50 ms | Step p95 ms | Misses: none / wrong |
|---|---|---|---|---|---|---|---|
| Qwen nested 52 (current default) | :8094 | 213/220 = 96.8% | 0.58 | 41.5 / 52 | 583 | 1121 | 2 / 5 |
| Qwen flat 52 | :8094 | 209/220 = 95.0% | 0.56 | 44.8 / 52 | 1021 | 1564 | 5 / 6 |
| Qwen route 52 | :8094 | 203/220 = 92.3% | 0.56 | 46.5 / 52 | 1065 | 1512 | 10 / 7 |
| GLiDE nested 52 (shipped map) | :8103 | 208/220 = 94.5% | 0.57 | 41.3 / 52 | 462 | 553 | 2 / 10 |
| GLiDE nested 52, "None" wording (d) | :8103 | 208/220 = 94.5% | 0.57 | 41.3 / 52 | 470 | 546 | 1 / 11 |
| GLiDE pure-group root (a), no shortcuts or pins | :8103 | 131/220 = 59.5% | 0.78 | 13.4 / 52 | 228 | 412 | 76 / 13 |
| GLiDE pure-group root (a) + "None" wording (d) | :8103 | 131/220 = 59.5% | 0.76 | 13.6 / 52 | 231 | 433 | 76 / 13 |
| GLiDE pins only, no retrieval | :8103 | 176/220 = 80.0% | 0.68 | 51.6 / 52 | 481 | 720 | 25 / 19 |
| GLiDE mixed root with explicit wording (b) | :8103 | 208/220 = 94.5% | 0.58 | 41.3 / 52 | 463 | 547 | 1 / 11 |
| GLiDE mixed root, explicit wording + "None" (b+d) | :8103 | 208/220 = 94.5% | 0.58 | 41.3 / 52 | 463 | 539 | 1 / 11 |
| GLiDE flat 52 (c) | :8103 | 211/220 = 95.9% | 0.56 | 44.8 / 52 | 329 | 416 | 3 / 6 |
| GLiDE flat 100 (c) | :8103 | 210/220 = 95.5% | 0.56 | 68.2 / 100 | 466 | 803 | 2 / 8 |
| GLiDE flat 150 (c) | :8103 | 210/220 = 95.5% | 0.56 | 81.7 / 150 | 528 | 1176 | 3 / 7 |
| GLiDE flat 255 (c) | :8103 | 210/220 = 95.5% | 0.56 | 97.8 / 255 | 540 | 2013 | 3 / 7 |
| GLiDE flat 255, filled with weak matches (e) | :8103 | 209/220 = 95.0% | 0.56 | 185.3 / 255 | 1329 | 2057 | 4 / 7 |
| GLiDE route 52 (f) | :8103 | 202/220 = 91.8% | 0.56 | 46.5 / 52 | 333 | 452 | 7 / 11 |
| GLiDE route 255 (f) | :8103 | 205/220 = 93.2% | 0.56 | 123.2 / 255 | 764 | 2054 | 3 / 12 |

Per fixture (correct/cases): Qwen nested 52: 34/35, 142/145, 37/40. GLiDE flat 52: 34/35, 139/145, 38/40. GLiDE nested 52: 31/35, 139/145, 38/40. GLiDE route 52: 31/35, 134/145, 37/40.

## Sequential latency (concurrency 1), the fixture-1.11 and synthetic-300 runs

Step = one decision-model call, client-observed (network included). Command = end to end, including the first stage for routed runs, over the commands that reached the model (54 on 1.11, 38 on synthetic).

| Config | Server | 1.11: accuracy | 1.11: step p50 / p95 ms | 1.11: command p50 / p95 ms | synthetic: accuracy | synthetic: command p50 / p95 ms |
|---|---|---|---|---|---|---|
| Qwen nested 52 | :8094 | 142/145 = 97.9% | 138 / 219 | 142 / 284 | 37/40 = 92.5% | 251 / 320 |
| Qwen route 52 | :8094 | 137/145 = 94.5% | 268 / 388 (route stage 1: 1.7 / 3.8) | 271 / 389 | 33/40 = 82.5% | 379 / 429 (route 4.0 / 10.8) |
| GLiDE nested 52 | :8103 | 139/145 = 95.9% | 136 / 158 | 139 / 267 | 38/40 = 95.0% | 133 / 147 |
| GLiDE flat 52 | :8103 | 139/145 = 95.9% | 93 / 123 | 95 / 127 | 38/40 = 95.0% | 118 / 126 |
| GLiDE route 52 | :8103 | 134/145 = 92.4% | 96 / 135 (route 1.7 / 3.8) | 99 / 137 | 37/40 = 92.5% | 116 / 130 (route 3.4 / 9.9) |
| GLiDE route 255 | :8103 | 136/145 = 93.8% | 157 / 446 (route 1.6 / 3.5) | 159 / 447 | 37/40 = 92.5% | 529 / 600 (route 3.6 / 9.3) |

## Why GLiDE misses on the nested menu

The owner's hypothesis was that GLiDE says "None" at the root when some projects are listed directly next to groups. This is not what the data shows.

- On the shipped nested map (a mixed root: retrieval shortcuts, pins, and groups) GLiDE gets 94.5%, and only 2 of its 12 misses are "None".
- Explicit group wording changes nothing. Plain and explicit labels give identical picks (208/220 both), and "None of these, and not inside any group either" changes nothing either (131/220 both on the pure root).
- The "None" misses come from a root that offers no leaves. On the pure-group root, 76 of 89 misses are "None" (the model stops at the root instead of opening a group). With pins only and no retrieval, 25 of 44 misses are "None". With retrieval shortcuts on the root, it is 1 or 2.

So what decides GLiDE's nesting is whether the target is offered at the root, not whether projects are mixed in. The pure-group variant also removes retrieval, so (a) is confounded with that; the pins-only run shows the same pattern without changing the groups.

I could not reproduce the 25/35 nested result from the task brief. The `eval/tetra` fixture the owner mentioned is not in this repo, and the 25/35 may come from a different map (the legacy nested shape) or a different fixture.

## Category sizes (first-stage routing, route.ts)

Targets are the flat map's actions, by category.

| Fixture | Targets | projects | workspaces | chats | tabs | settings | views and panels | actions | general (everything outside projects and workspaces) |
|---|---|---|---|---|---|---|---|---|---|
| fixture-1.11 | 251 | 3 | 60 | 3 | 4 | 40 | 87 | 54 | 188 |
| synthetic-300 | 506 | 0 | 483 | 6 | 2 | 0 | 15 | 0 | 23 |

Routed commands on 1.11: workspaces 18, views and panels 14, general 13, settings 4, tabs 3, chats 2, and 91 not routed because they were answered before the model. On synthetic-300 almost everything routes to workspaces (31 of 40). A category list of 483 workspaces cannot fit in 52 options, so the workspaces category needs its own second stage (projects, then workspaces) before routing scales to it. That is why route accuracy falls on synthetic.

## Recommendation

1. Keep nested as the default. The shipped nested map is 94.5% on GLiDE and 96.8% on Qwen, and the flat numbers are within a few commands of it.
2. For GLiDE on Flide, use flat at 52: the GLiDE-2B server entry is `menu=flat | options=52` (the default in the Decision servers list). It is the lowest-latency setting at equal accuracy: 95.9% pooled, step p50 about 93 to 113 ms at concurrency 1, against 125 to 136 ms for GLiDE nested and 138 to 243 ms for Qwen nested. Qwen nested is 0.9 points more accurate (213 vs 211 of 220, about two commands); that is inside the noise.
3. Do not go to 255. It does not beat 52 on accuracy (95.5% vs 95.9%) and its p95 is 2.0 s at concurrency 4 (416 ms at 52).
4. Two-stage routing (f) is not worth it here: accuracy drops to 91.8% at 52, the routed list is no smaller than the flat list, and the lexical first stage (1.6 to 3.6 ms p50, up to 10 ms p95 on synthetic-300) does not reduce the model time.

## What was not done or did not help

- Stage 1 is the lexical retriever (route.ts), in-process. Its p50 is under 5 ms on every fixture; its p95 is about 10 ms on synthetic-300, where 483 workspaces are all scored. No ONNX embedding model was built.
- Speculation (start the most likely category's call while stage 1 runs) is not implemented. Stage 1 takes 1 to 4 ms and the model call about 100 ms, so speculation can save at most those few milliseconds, and it wastes a call every time stage 1 disagrees.
- Flide's `/v1/systemone` accepts a body with two questions (`category` and `next`) and answers both in one response. In a 12-utterance probe, a single `/v1/decide` took 157 ms p50, two questions on `/v1/decide` took 160 ms, and `/v1/systemone` took 159 ms. There is no latency gain, because stage 1 does not need the model.
- Connections: Node's fetch reuses keep-alive connections to one origin, so the runs already do that. Not measured separately.
- Per-turn timing breakdown: stage 1 (`routeMs`), the model step (`stepMs`, client-observed, network included), and the command total (`modelCommands`) are logged per run. The server-side split between network and model is not available from the client.

## Reproduce

    eval/matrix-flat.sh     # the menu-style and wording comparison (39 runs)
    eval/matrix-route.sh    # two-stage routing (9 runs)
    eval/matrix-latency.sh  # sequential latency, 1.11 and synthetic-300 (12 runs)
    eval/test-flat.ts       # flat and route unit checks (also in npm run nav:specs)

Result JSON: `eval/results/*-{qwen,glide}-*.json`. The `-budget-`, `-flat-` and `-nested-` infixes are the variant, and the last tag names the configuration.
