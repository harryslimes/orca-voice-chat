# Navigation map: fitting every menu into the option budget

Branch `nav-map-option-limit`, built on `voice-nav-plugin-spike` (see [SPIKE.md](SPIKE.md)). December 2026.

## TL;DR

- **The problem.** The decision model answers one question per menu, with at most 52 options (labels A–Z, a–z), controls included. The spike's map allowed 256 per menu. A large map (a long project list) has to nest. Frequent targets should still be one step away.
- **Chosen design: a budgeted tree plus per-utterance shortcuts.**
  1. **Budgeted collapse** (the owner's idea). Start from the fully expanded tree and collapse the group that loses the least usage per slot it frees, until the menu fits. Then apply the same rule inside each collapsed group. This is the static map: every target stays reachable, and no menu goes over budget.
  2. **Pins.** The most-used leaves whose group was collapsed are repeated at the root.
  3. **Retrieve-then-decide.** For each utterance, a lexical ranker (BM25 plus fuzzy trigram name matching; no model) scores every leaf. The best matches go into up to 16 root slots that are kept free for them, ahead of the tree's own options.
  4. **Beam fallback** is implemented but **off by default**: it did not raise accuracy reliably.
- **Results** on the GX10 JEV server (`Qwen4-35B-A3B-Decision`, protocol `jev`, port 8094):

  | Map | Spike's map (256 cap) | Budgeted tree, 52 | **Tree + retrieval, 52 (default)** |
  |---|---|---|---|
  | 35-utterance fixture (56 workspaces) | 30/35 (86%), 1.46 steps | 33/35 (94%), 1.37 steps | **32/35 (91%), 1.00 steps** |
  | Synthetic 300 projects (483 workspaces) | 23/40 (58%), 2.77 steps, menus up to 152 options | 37/40 (93%), 1.7 steps, 6.4 s | **39/40 (98%), 1.12 steps, 1.9 s** |

  Results were stable over three repeat runs. The full table is in [Evaluation](#5-evaluation).
- **Finding about the server: lowercase labels are unreliable.** The server labels options by position, A–Z then a–z. A target in a lowercase slot is usually read as its uppercase twin. With 52 options, the first 26 targets were picked correctly 26 of 26 times, and the last 26 only 3 of 26 times. Until that is fixed (a server or model issue, not this plugin), the builder puts the likeliest options first. The 26-option configuration is kept as a setting and measured below.

## 1. Constraint

- One question per menu, at most `maxOptions` options (default 52). The controls count:
  - "None of these" in every menu.
  - "Back" in every menu below the root.
- Nothing may be unreachable: every workspace, chat, terminal and built-in action must have a path from the root.
- Each extra level costs one model call (0.2–2 s now; 20–60 ms on a local small model). Each level is also another chance to go wrong. The spike measured this: a 16-option cap (3–4 levels) lost about 3 points against one level.

### Label case

The server at `http://100.73.210.77:8094/v1` ignores the option keys it is sent (`o0`, `k0`, even `A`/`a`) and labels options by position. Probe results, picking a named fruit out of N:

| Options | Target in slots 1–26 (A–Z) | Target in slots 27–52 (a–z) |
|---|---|---|
| 26 | 26/26 | n/a |
| 52 | 26/26 | 3/26: picks the uppercase twin, e.g. "e" read as "E" |
| 58 | 26/26 | 10/32 |

Consequences for the design:

- Every menu is ordered **by name** (label), not by usage. Usage decides what is shown and what is pinned, not where: the order is the same from turn to turn, so the decision server's prompt cache can reuse it.
- The root is **stable-first**: views, then Settings and the groups (this workspace, chats, workspaces), then pins; then the per-turn tail: retrieval shortcuts, a pending agent answer, Undo, Go back. Every decide request carries `cache_boundary_after`, the number of leading options that are stable. Since the server's labels no longer depend on position (see the note above), the order costs no accuracy.
- `maxOptions` stays a setting. At 26, every option gets a reliable label, at the cost of more nesting.
- This should be reported to whoever owns the decision server: use case-distinct label tokens, or 52 distinct reserved tokens.

## 2. Approaches considered

| Approach | What it gives | Verdict |
|---|---|---|
| **Budgeted collapse** (owner's idea) | A static tree that fits by construction. Usage decides what nests. Deterministic, and stable between rebuilds. | **Used**, as the base structure. |
| **Frequency-weighted (Huffman-style) tree** | Minimises expected steps, *if every step is answered correctly*. | Not used as such. Huffman optimises depth with a perfect decoder. Here, each extra level adds about a 1–3% error and a model call, while extra *breadth* is nearly free: one forward pass reads all the options. Menu-design research (Miller 1981; Kiger 1984; Landauer & Nawrocki) also favours broad, shallow menus. So: be as wide as the budget allows, and nest only when forced. The budgeted collapse keeps Huffman's objective, frequency × depth, under that constraint. |
| **Pinned / MRU shortcuts** | One step for habitual targets, even for vague requests ("go back to the voice chat one"). | **Used**: up to 8 pins at the root, from usage weights. |
| **Retrieve-then-decide** | Named targets ("the snowstorm lite project") become one step, however deep they sit in the tree. | **Used.** It brought the 300-project map from 1.7 to 1.12 steps per command, and from 6.4 s to 1.9 s. Vague requests still walk the tree. |
| **Beam fallback** | Recovers when the model is unsure between menus. | **Implemented, off by default.** On these sets it changed accuracy by 0 to +3 cases, within run-to-run noise, and added 0.03–0.12 steps. Revisit once a fine-tuned model gives calibrated probabilities. |

## 3. The algorithm

Code: `src/budget.ts` (collapse), `src/map.ts` (`buildBudgetMap`), `src/retrieve.ts` (ranker), `src/decide.ts` (`withShortcuts`, beam), `src/usage.ts` (weights).

### 3.1 The fully expanded group tree

- **Leaves:** the same action nodes as the spike (`cmd:*`, `ws:*`, `chat:*`, `term:*`), with stable ids.
- **Natural groups, nested:**
  - `menu:here` "This workspace": its terminals and chats.
  - `menu:chats` "Chats".
  - `menu:workspaces` "All workspaces" → `org:<org>` "<org> projects" (the part before `/` in `org/name`, when an org has 2 or more projects) → `proj:<id>` "<project> workspaces" → workspace leaves.
  - `menu:views` "Views and panels": Orca's built-in actions.
- **`normalize`** prepares the tree:
  - It drops empty groups.
  - It replaces a group with only one item by that item. A project with one workspace is just the workspace.
  - It splits any group with more items than a menu can hold into alphabetical parts, "<group>: <first> to <last>" (id `part:<group>:<first child id>`). It repeats this until the group fits.

### 3.2 Weights

`w(leaf) = 0.05` (base, so burying rare things still costs something), plus:

- 0.2 for a built-in action.
- 0.5 × 2^(−age / 7 days) for a workspace, from Orca's `lastActivityAt`.
- The decayed usage count (half-life 14 days).

A group's weight is the sum of its leaves' weights.

### 3.3 Collapse (per menu)

```
room = maxOptions − controls (root: − retrievalSlots − pins)
collapsed = {}
while |frontier(menu)| > room:
    for each open group g under the menu:
        freed(g) = |frontier(g)| − 1            # options it shows now, minus the one it becomes
        cost(g)  = W(g)                         # every leaf in g needs one more step
    collapse the g with the lowest cost(g) / freed(g) (ties: larger freed)
    un-collapse groups inside g (the recursion inside g decides them again)
re-expand: for collapsed groups, highest value per slot first,
    open one level if the menu still fits
emit the menu's options ordered by weight; recurse into each collapsed group with room = maxOptions − 2
```

`frontier` counts unique leaves, so a chat that appears both under "This workspace" and under "Chats" counts once.

### 3.4 Root layout

`[retrieval shortcuts (≤ retrievalSlots, per utterance)] [pins + the tree's root options, by weight] [None]`

| Setting | Default | Meaning |
|---|---|---|
| `maxOptions` | 52 | Options per question, controls included |
| `retrievalSlots` | `min(16, maxOptions / 3)` | Root slots reserved for shortcuts; 0 turns retrieval off |
| pins | `min(8, rootRoom / 2)` | Heaviest leaves the root no longer shows |
| `beamBelow` | 0 (off) | Confidence threshold for the beam fallback |

Shortcuts are the ranker's top leaves that are not already at the root. A leaf only gets a slot if its score is at least 1.25 and at least half the best score. This keeps nonsense utterances ("so yeah, that's fine, thanks") from filling the root with near-random workspaces.

### 3.4b Option blocks (perf/visible-block)

Code: `src/blocks.ts`. Every step's list is built in blocks, in this order:

1. **Root block**: the root's stable children (views, groups, pins). The same at every step and turn.
2. **Recent block**: the most recently used workspaces and projects (`map.ts`, `recentLeaves`). It takes at most 8 (`RECENT_MAX`) and at most a third of the root's spare slots; the pins take the rest of the spare. Sorted by name, not by recency, and marked "(recently used)". It changes only when the set changes.
3. **Visible-now block**: what is on screen (`Screen`, from `ui.readState` and `tabs.list`): the Settings pages while Settings is open, the focused workspace's tabs, the focused project's workspaces when the sidebar is open. A target already in blocks 1-2 is not repeated.
4. **Submenu**: at a deeper step, the menu's children, then "Back".
5. **Tail**: retrieved shortcuts, a pending answer, Undo, Go back.
6. **None**, always last.

The request's `cache_boundary_after` is the length of blocks 1-2, and of blocks 1-3 when the list up to block 3 is the same as the previous request's (the same screen, so the server's cached prefix still holds).

Over the budget, the list shrinks in this order: the tail (retrieved shortcuts first), then the visible block (from its end), then the recent block (least used first), then the root block (least used first). The submenu and None are never dropped. A deeper step's submenu is sized by the tree (at most `maxOptions - 2`), so a full submenu leaves no room for blocks 1-3 and they drop out.

When the root answers None, and the retriever ranks a plausible leaf that the root does not offer, the group that holds it is opened once (`plausibleGroup`, decide.ts), then the question is asked again.

### 3.5 The ranker

The ranker (`src/retrieve.ts`) needs no model and no dependencies, and builds its index in milliseconds per map.

- **Normalising the utterance:**
  - Lowercase it, and split letters from digits.
  - Turn number words into digits ("twelve" → 12; "point" dropped).
  - Drop fillers and navigation verbs ("um", "take me to", "the").
- **Word score:** BM25 with binary term frequency over each leaf's label and hint (project, branch, synonyms).
- **Name score:** fuzzy matching of every run of 1–5 spoken words with spaces squeezed out ("snow storm light" → `snowstormlight`, `snowstorm`, …). Each run is compared against the label and each `/`- or `()`-separated part of it, using character-trigram Dice.
- **Total:** `3 × best Dice + BM25 / 4`. Ties go to the shorter label, so a plain project beats one of its branches.
- **Recall:** the target was in the top 5 for every navigation case in both sets: 30/30 on the fixture and 35/35 on the synthetic set (`eval/recall.ts`).

### 3.6 Beam fallback (optional)

Suppose an answer's confidence is below `beamBelow` and a menu is among the top three options by probability. Then the next question is "Best guesses": the leaves inside those three options, ordered by retrieval score and cut to budget. This happens at most once per command, and it needs a server that returns probabilities (`jev` does).

## 4. Where usage statistics come from

- **Recorded by the plugin.** Every successful perform records one use of the leaf's node id: `voice-nav.go`, the hook, and the panel's `nav.perform`. Dry runs, blocked moves and "None" record nothing.
- **Stored in plugin storage**, key `navusage`: `{v:1, counts: {nodeId: {n, t}}}`. `n` decays with a half-life of 14 days, and counts that decay below 0.01 are pruned. Node ids are stable across rebuilds, so the history survives them. A deleted workspace's count simply stops matching anything.
- **Cold start.** Orca's own `lastActivityAt` per workspace gives the recency prior, and built-in actions get a fixed prior. A new install therefore starts with recently active workspaces pinned, much as the spike's "8 most recent" did.
- **Rebuild cadence.** Every 10 recorded uses, the map is marked dirty ("usage changed"), and the next request rebuilds it with the new weights. Rebuilding on every use would reshuffle menus constantly for little gain. The map is not shown to the user, but stable menus make the logs readable.
- **Not used (yet):**
  - Orca's agent-session history (`agent.listSessions`), which could weight the chats.
  - Per-time-of-day patterns.
  - Use by other people: stats are per profile.

## 5. Evaluation

**Commands:**

```sh
node --experimental-strip-types eval/check-map.ts        # invariants, plus expected steps with no errors (offline)
node --experimental-strip-types eval/recall.ts [fixture] # ranker recall@k (offline)
node --experimental-strip-types eval/test-budget.ts      # unit checks for specs B1-B3, B7 (offline)
node --experimental-strip-types eval/synthetic.ts        # regenerates eval/synthetic-300.json (deterministic)
eval/matrix-budget.sh [tags…]                            # accuracy and steps against the decision server
```

**Data:**

- **35-utterance fixture:** the spike's live Nexus capture (56 workspaces, 2 chats, 15 actions) and `eval/utterances.json`, unchanged.
- **Synthetic 300-project map** (`eval/synthetic-300.json`, from `eval/synthetic.ts` with seed 300):
  - Projects: 300 across 13 orgs, plus 26 without an org. `research` has 70, so its menu needs parts at 52.
  - Workspaces: 483. 30% of projects have feature-branch worktrees, and 8% are near-duplicates (`x` and `x-lite`, `x-v2`).
  - Usage: Zipf-shaped over 40 workspaces and the built-in actions.
  - 40 cases:
    - 16 frequent workspace targets and 14 rare ones, some by branch ("the misty comet branch of orchard viewer").
    - 5 built-in actions.
    - 3 non-navigation utterances.
    - 2 absent names.
  - The spoken forms have fillers and homophones ("sync" → "sink", "lite" → "light", "v2" → "v two").
  - The utterances are generated from the names, so the ranker has an easier job here than on real speech. The fixture is the honest check for that.
- **Metrics:**
  - Accuracy: the final node equals the expected node, or "None" for none-cases.
  - Mean steps per command: model calls, including Back and beam steps.
  - Largest menu actually sent.
  - Latency.

### Offline: expected steps if every answer were right (no shortcuts)

| Map | Spike, 256 cap | Budget 52 | Budget 26 |
|---|---|---|---|
| Fixture | 1.57 (largest menu 58*) | 1.41 | 1.86 |
| Synthetic 300 | 3.56 (largest menu 152*) | 1.90 | 2.08 |
| 600 workspaces (check-map) | 2.95 | 2.89 | 3.95 (budget 16) |

\* The spike's map exceeds 52 options, so it is not valid for this server. It is shown as the baseline.

### Against the decision server

Server: `Qwen4-35B-A3B-Decision` via `jev`. Concurrency 4, from this machine. Step latency includes server queueing; single requests take 0.2–0.3 s. Results files are in `eval/results/*Qwen4-35B-A3B-Decision*`.

Runs marked ×3 were repeated three times: once in the first matrix, then twice more with `-r2` and `-r3` tags. The other runs are single.

| Map | Configuration | Correct | Accuracy | Mean steps | Largest menu sent | Utterance p50 |
|---|---|---|---|---|---|---|
| Fixture (35) | Spike's map, 256 cap | 30/35 | 86% | 1.46 | 58 | 1.4 s |
| Fixture | Budgeted tree, 52 (×3) | 33/35 each | 94% | 1.37 | 52 | 1.6 s |
| Fixture | **Tree + retrieval, 52 (default) (×3)** | **32/35 each** | **91%** | **1.00** | 45 | 1.5 s |
| Fixture | Tree + retrieval + beam 0.5, 52 | 33/35 | 94% | 1.11 | 45 | 1.5 s |
| Fixture | Budgeted tree, 26 | 31/35 | 89% | 1.66 | 26 | 2.2 s |
| Fixture | Tree + retrieval, 26 (×3) | 33/35 each | 94% | 1.06 | 26 | 1.3 s |
| Fixture | Tree + retrieval + beam 0.5, 26 | 33/35 | 94% | 1.09 | 26 | 1.3 s |
| Synthetic 300 (40) | Spike's map, 256 cap | 23/40 | 58% | 2.77 | 152 | 8.5 s |
| Synthetic 300 | Budgeted tree, 52 (×3) | 37/40 each | 93% | 1.70–1.73 | 52 | 6.4 s |
| Synthetic 300 | **Tree + retrieval, 52 (default) (×3)** | **39/40 each** | **98%** | **1.12** | 52 | 1.9 s |
| Synthetic 300 | Tree + retrieval + beam 0.5, 52 | 39/40 | 98% | 1.18 | 52 | 1.8 s |
| Synthetic 300 | Budgeted tree, 26 | 27/40 | 68% | 1.62 | 26 | 2.1 s |
| Synthetic 300 | Tree + retrieval, 26 (×3) | 35, 38, 35 /40 | 88–95% | 1.00 | 26 | 2.1 s |
| Synthetic 300 | Tree + retrieval + beam 0.5, 26 | 38/40 | 95% | 1.12 | 26 | 2.1 s |

What the numbers say:

- **The budget matters.** The spike's map sends menus of up to 152 options to a 52-label server, and it falls to 58% on 300 projects. Three of its five fixture misses are exactly the label-case bug. Each time, the target sat in a lowercase slot of the 58-option "All workspaces" menu, and the model picked the option exactly 26 places earlier:
  - kubrick, slot 45 → slot 19.
  - addressee-identification, slot 28 → slot 2.
  - onnx_runtime, slot 35 → slot 9.

  Every budgeted configuration fits the budget.
- **The budgeted tree alone is accurate but slow on big maps.** On 300 projects it reached 93%, but needed 1.7 steps per command. Its menu previews, which list what each sub-menu contains, make each question long: 6.4 s per command at p50 on this server.
- **Retrieval makes named targets one step.** Steps fell to 1.00–1.12, and the prompts got short, cutting the p50 to 1.9 s. Accuracy held or rose (98% on 300 projects). On the fixture it lost one case, "um tell the agent to run the tests again", which should be "None". It now picks a workspace offered as an `agents/…` shortcut. SPIKE.md already flags this case as ambiguous.
- **26 vs 52.** With retrieval, 26 matched 52 on the fixture, but was noisier on 300 projects (35–38 of 40). There, more of the tree's categories have to nest, and the model said "None" more often instead of descending. 52 with retrieval is the better default, despite the label-case bug: the options that matter sit in A–Z.
- **Beam fallback:** +1 case on the fixture at 52, about +1–3 at 26 (inside the 26 configuration's own run-to-run spread), and 0 on 300 projects at 52. Each time it cost 0.03–0.12 more steps. It stays off by default.
- **Remaining misses** are the same few, in every configuration:
  - "snow storm light" → snowstorm instead of snowstorm-lite.
  - "lenny a" → "None" instead of Lenia.
  - "cedar sink" → "None" instead of cedar-sync.
  
  In each case the target was among the options shown. These are model errors on misheard and near-duplicate names; see §7.

## 6. Implementation specs (Haiku-sized)

Each spec is one small, separately testable change. All are **done on this branch**. They are written so a small model could redo or extend any one of them alone.

**B1. Usage store** (`src/usage.ts`)

- Types: `UsageStats {v:1, counts: Record<id,{n,t}>}`.
- `recordUse(stats, id, now)`:
  - Decays all counts to `now` (half-life `HALF_LIFE_MS` = 14 d).
  - Prunes counts below 0.01.
  - Adds 1 to `id`.
  - Is pure: it returns a new object.
- `leafWeights(ids, snap, usage, now)` = base 0.05 + 0.2 for `cmd:` + 0.5·2^(−age/7d) for a workspace's `lastActivityAt` + the decayed count.
- Accept: one use recorded 14 days earlier adds 0.5; an unknown id weighs 0.05; counts decayed below 0.01 are pruned (`eval/test-budget.ts`).

**B2. Group tree and normalize** (`src/budget.ts`)

- Type `Group {id,label,hint?,items: (leafId|Group)[],source}`.
- `normalize(g, room, ctx)`:
  - Drops empty groups.
  - Inlines single-item groups.
  - Splits groups with more than `room` items into alphabetical parts with id `part:<group>:<first item id>` and label "<group>: <first> to <last>". It repeats until the group fits.
- Accept: 600 leaves at room 14 give nested parts, each with ≤ 14 items. Ids don't change when the input order is reversed (`eval/test-budget.ts`).

**B3. Greedy collapse** (`chooseCollapsed` in `src/budget.ts`)

- Repeat while the frontier exceeds `room`: collapse the open group with the lowest `W(g)/(|frontier(g)|−1)`, ties to the larger freed count. Clear any collapsed groups inside it.
- Then re-expand collapsed groups, highest value per slot first, one level at a time, while the menu still fits.
- Accept:
  - The frontier is ≤ room.
  - With uniform weights, the largest group collapses first.
  - A group holding a heavy leaf collapses after a light group of the same size (`eval/test-budget.ts`).

**B4. Emit menus** (`emit` in `src/budget.ts`)

- Recursively turn a fitted group into `NavNode` menus. Order children by weight, descending; break ties by id.
- `room(depth)`: the root gets `maxOptions − 1 − retrievalSlots − pins`; every other level gets `maxOptions − 2`.
- Accept: `eval/check-map.ts` passes for every configuration listed there.

**B5. Budget map builder** (`buildBudgetMap` in `src/map.ts`)

- Build the leaves with the spike's code (`leafNodes`). Build the group tree from §3.1, then normalize and emit.
- Pins: the heaviest leaves not at the root, up to the root's spare room. Sort the root by weight.
- Set `map.budget = {maxOptions, retrievalSlots}`. `strategy: 'legacy'` keeps the spike's shape. Bump `GENERATOR_VERSION` (now 7).
- Accept:
  - Every snapshot leaf is reachable.
  - No menu lists a child twice.
  - Each menu's children fit its room (root: `maxOptions − 1 − retrievalSlots`).

**B6. Ranker** (`src/retrieve.ts`)

- `retriever(map).rank(utterance, k)`, scored as described in §3.5.
- Accept: `eval/recall.ts` gives recall@5 = 100% on both fixtures.
- Accept: on "None" cases, non-navigation chatter scores < 1.25.

**B7. Shortcuts and beam in `navigate`** (`src/decide.ts`)

- `navigate(map, utterance, ask, cfg, {retriever, minScore=1.25, minRelative=0.5, beamBelow})`.
- `withShortcuts`: prepend the ranked leaves that pass the floors and are not already at the root, up to `maxOptions − 1 − |root|`.
- Beam: if confidence < `beamBelow` and a top-3 option is a menu, push a virtual `menu:beam` built from those options' leaves. At most once per command.
- Accept: the root question never exceeds `maxOptions`. "Back" from the beam returns to the menu it came from (`eval/test-budget.ts`).

**B8. Worker wiring** (`src/worker.ts`, `orca-plugin.json`)

- New settings: `maxOptions` (default 52), `retrievalSlots` (default −1, meaning auto), `beamBelow` (default 0, off).
- `rebuild` passes the usage store. `go` passes the cached retriever and the beam setting.
- A successful perform calls `noteUse`, which runs `recordUse` and marks the map dirty every 10 uses.
- Accept: the typecheck passes, and the panel's `nav.perform` also records a use.

**B9. Synthetic map and eval** (`eval/synthetic.ts`, `eval/run.ts`, `eval/matrix-budget.sh`)

- The generator is deterministic (mulberry32, seed 300).
- `run.ts` takes `--fixture`, `--variant budget`, `--budget`, `--slots`, `--retrieve` and `--beam`. It reports `meanSteps`, `maxStepOptions` and the confidence per step.
- Accept: rerunning the generator gives a byte-identical file.

## 7. Open questions and next steps

1. **The label-case bug.**
   - Who owns the 8094 server's labelling? Fixing it makes all 52 slots usable.
   - Until then: keep 52 with retrieval (most targets land in A–Z), or drop to 26 (every slot reliable)? The measurements favour 52 with retrieval.
2. **Remaining misses are model-side, not budget-side:**
   - Near-duplicates ("snow storm light" picks snowstorm over snowstorm-lite).
   - Misheard names ("lenny a" for Lenia; "cedar sink" for cedar-sync) answered with "None" even when the target was offered first.
   - Both are training-data items for the fine-tuned student (SPIKE §5). An ASR-aware ranker (phonetic keys such as Double Metaphone) would also help.
3. **Embedding ranker.** The lexical ranker reached 100% recall@5 here. Try bge-m3, served on the Nexus, only if real transcripts show misses that are semantic ("the video one") rather than spelling.
4. **Calibrated confidence.** Once the student model gives calibrated probabilities, re-test the beam fallback, and "ask the user when unsure".
