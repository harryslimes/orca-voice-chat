# Spike: voice navigation for Orca

Spike branch `tetra`, December 2026. Desktop app 1.4.308 (AppImage) shows a paired orca-server 1.4.301; plugin host API 1.10.

## TL;DR

- **The pipeline works end to end.** A trusted-worker plugin (`local.voice-nav`) builds a navigation map from the live app and stores it in plugin storage. It sends one question per menu level to a decision model and runs the chosen action in Orca. Built-in actions, such as the ports sidebar, worked live from a messy utterance in about 0.6 s.
- **The map is generated, not hand-written.** Built-in actions are parsed from the host-API typings that ship inside the running Orca (`resources/plugins/types/orca-host.d.ts`). Live names come from host calls. A version change or a typings-hash change marks the map dirty, and the next request regenerates it. This happened live: the map rebuilt with the reason "Orca changed from 2.62.2 to 1.4.308" (2.62.2 was a bug: GNOME's screen reader is also called `orca`).
- **Accuracy on 35 transcript-style utterances:** 91–97% (32–34 of 35) across nine runs, three map shapes × three model settings. The best setting was `deepseek-v4-flash` with thinking off, standing in for JEV: 97% nested or flat. Its p50 per step was 0.7–0.8 s, and an utterance took 0.8 s flat or 1.2 s nested (median 1.5 steps). `claude-haiku-5-5` matched its accuracy at about 1.75 s per step. Details are in [Evaluation](#evaluation).
- **Nesting only works if a menu option says what it contains.** Without a preview of a sub-menu's contents, the model would not descend: nested accuracy was 59% (19/32). With previews it rose to 94% (30/32), and to 97% on a later run of the full set.
- **Biggest blocker (Orca, not this plugin):** in the desktop app, which shows a paired Orca server, the plugin API cannot see or open that server's workspaces. `workspace.list` returns only the desktop's own host. `workspace.open` refuses the server's workspace ids. `readContext` sometimes goes null. The plugin works around the reads via the CLI and the profile, but it **cannot switch the desktop to a server workspace**. Built-in commands and local workspaces do work.
- **Recommendation:** make navigation a **mode of voice chat**, with a narrow trigger. Prototype it now through the `agent.prompt.before` hook, which needs no change to voice-chat. Then ask voice-chat to call voice-nav directly, because the hook has a 2 s budget and is unverified for chat sends. Serve a **dedicated decision model of 0.5–1.7B parameters with a JEV-style option-token head** on the GX10, fine-tuned on transcripts that Qwen4-35B-A3B writes and labels.

## 1. What the Orca plugin API gives us (host API 1.10)

Sources: the `orca-host`, `orca-worker` and `orca-services` typings, the `orca-plugin-authoring` skill references, voice-chat's source, and live calls from the loaded plugin.

### Readable

| What | How | Notes |
|---|---|---|
| Workspaces (name, project, branch, path, kind, agent status, last activity) | `workspace.list {includeStatus}` (`workspace:read`) | **Only the desktop's own host** when the desktop shows a paired server; see below |
| Projects | `project.list` | Same limitation |
| Focused workspace and its terminals (id, title) | `workspace.readContext`, `workspace.changed` event | Returned the server workspace at first, then **null** after a switch, while that workspace stayed on screen |
| A workspace's terminals | `terminal.list {workspaceId}` | At most 50 |
| Agents in a workspace (title, state, session, task) | `agents.list` (`agent:read`) | |
| Past agent sessions | `agent.listSessions` (`history:read`) | |
| Automations | `automation.list` (`automation:read`) | |
| Editor typography | `editor.readTypography` | Not useful here |
| Workspace created/removed, focus/terminal changes, agent status | `contributes.events` | Used to mark the map dirty |
| Orca's built-in action set | Parsed from `resources/plugins/types/orca-host.d.ts` (the `commands.run` union) | Not an API, but ships with every build and matches it. This is the generator's source |
| Tabs of every kind (terminal, chat, editor, browser), with labels | Desktop profile DB (`profile_state_document_parts`: `unifiedTabs`, `activeTabIdByWorktree`, `activeWorktreeId`) | **Private storage**, read-only, as voice-chat already does. The spike uses it for chat labels and the focused workspace |
| App version | `ORCA_APP_VERSION` (absent in the worker), else `<ORCA_USER_DATA_PATH>/linux-orca-cli-shim/orca --version` | Plain `orca` on PATH is GNOME's screen reader |

### Actionable (navigation)

| Action | How | Live result |
|---|---|---|
| 15 built-in actions: history back/forward, left/right/explorer/search/source-control/checks/ports/sleeping sidebars, tasks view, workspace board, maximize the floating workspace, rename tab/workspace | `commands.run` (`workspace:write`, desktop only) | **Works.** Ports was toggled on and off by voice; history back worked |
| Show a workspace | `workspace.open` | **Works for the desktop's own host** ("~"). **Refused for the paired server's workspaces** ("no workspace has this id") |
| Show a workspace on a paired server | CLI `worktree activate --environment <env>` | Returns `activated: true, hostWindow: none`; **the desktop does not move** |
| Focus a terminal | `terminal.focus` | Not exercised: the focused workspaces had no terminals the API listed |
| Open a file | `editor.open {workspaceId, path}` | Available but not in the map: no list of files to choose from |

### Not available to plugins

- **Settings pages:** there's no way to open Settings or a settings page, and no list of them.
- **The command palette's command list,** including other plugins' commands. A plugin can't run another plugin's command.
- **Focusing a chat, editor or browser tab:** chats can only be approached by opening their workspace. The CLI's `terminal switch` rejects a chat's session id and pane key (`terminal_handle_stale`), and `agent show` only reports where a chat is. The map lists every chat from `orca agent list --environment <server>`, labelled "<title> (chat in <workspace>)". Choosing one opens its workspace, and the panel says the chat tab itself has to be picked by hand.
- **The UI tree:** panels open or closed, sidebar state, which pane has focus within a workspace, and dialogs.
- **Plugin panels:** `orca plugin open` exists on the CLI, but there's no host method for it.
- **An app-version API in the worker.**
- **Paired-server workspaces in the desktop's plugin host** (above). This is the one that matters most. It looks like an Orca bug or gap, since the docs say `workspace.list` covers "every host Orca reaches".

Workarounds used in the spike:

- `snapshot.ts` merges in `orca worktree list` and `repo list` from whichever paired environment holds the focused workspace. It finds that environment by trying each one.
- The focused workspace falls back to the profile's `activeWorktreeId`.
- `workspace.open` falls back to the CLI's `activate`, which reports honestly that it can't move the window.

The map now holds **every paired server's workspaces**: 127.0.0.1 (22), gx10 (23) and nexus-6 (55) gave 124 actions. Each is tagged with its server. Workspaces on a server other than the one on screen come back as "found, but can't go there: it's on the gx10 server". Before this change, a request for one of them made the model pick a wrong neighbour or nothing (reported by the owner: "take me to the TensorFold workspace"). The server on screen comes from the profile's `activeWorkspaceExecutionHostId`, falling back to whichever environment lists the focused workspace. Other servers' lists are cached for 60 s, so an offline server costs one 5 s timeout a minute, not one per request. The CLI's `worktree list` leaves out folder workspaces, so a paired server's folder workspaces (e.g. "Governor desk") are still missing from the map. The CLI must run with a clean `ORCA_*` environment: the shim and the server CLI read different environment stores depending on inherited variables.

## 2. The navigation map

The schema is in `src/map.ts`. The stored copy is in plugin storage under the key `navmap`. Typical size: 129 nodes or about 30 KB for 56 workspaces.

```ts
NavMap = { schema, generator, orcaVersion, hostApi, catalogHash, builtAt, dirty, dirtyReason?, rootId, nodes: Record<id, NavNode> }
NavNode = { id, kind: 'menu' | 'action', label, hint?, children?: id[], action?: NavAction, source: 'static' | 'live' }
NavAction = commands.run{action} | workspace.open{workspaceId} | terminal.focus{terminalId} | chat.open{workspaceId, sessionId}
```

- **Shape:** the root has:
  - "This workspace": its terminals and chats.
  - "Chats".
  - "All workspaces": flat if it fits, otherwise one sub-menu per project.
  - The 8 most recently active workspaces, repeated as shortcuts, so the common case is one step.
  - All built-in actions.
- **Stable ids:** each id comes from Orca's own id, never from a position (`cmd:<action>`, `ws:<workspaceId>`, `proj:<projectId>`, `term:<terminalId>`, `chat:<sessionId>`, `menu:*`). Split parts are `part:<parent>:<first child id>`. Ids survive reordering; this is checked in `eval/check-map.ts`.
- **At most 256 options per question,** including the controls: "None of these" at every level, and "Back" below the root. `enforceCap` splits any larger menu into parts named by their first and last entries ("All workspaces: alpha to delta"), recursively. 600 workspaces give depth 3 at the 256 cap, or depth 6 at a cap of 16.
- **Labels are written for speech:** a workspace called `main`, `master` or its own branch name is labelled `<project> (main)`. Hints carry the project, branch, status and synonyms ("git, changes, diff" for source control). The synonyms in `catalog.ts` are the only hand-written part, and they only add words: an action Orca adds later still appears, with a derived label.
- **Menu option text includes a preview of what the menu contains** (leaf labels, up to 2,400 characters). This is required: see the evaluation.

### Dirty and regenerate

`staleness()` compares the stored map with:

- The schema and generator version: when the plugin changes.
- `orcaVersion`: when Orca updates.
- `catalogHash`: a sha256 of the shipped host typings. It catches plugin-API changes even when the version string doesn't move.
- The `dirty` flag, which these set:
  - `workspace.created`, `workspace.removed` and `workspace.changed` events.
  - Settings changes.
  - `voice-nav.rebuild` and `nav.rebuild`.

Any of these makes the next request regenerate the map before deciding. Next step, not built: the evaluation says to flatten into one question whenever every action fits in 255 options, and to nest only beyond that. The prototype always nests workspaces under "All workspaces" unless they are recent. A rebuild takes about 5–200 ms; the CLI environment probe is the slow part. A long-lived product would split the map in two: a static half, regenerated only on a version or hash change, and a live half of names, refreshed on events. The spike rebuilds both at once because it is cheap.

## 3. Decision-model interface

The design follows Oumi's write-up, [How to Build a Decision Model Like Jev](https://oumi.ai/blog/how-to-build-a-decision-model-like-jev). The owner's "Umi" is **Oumi**, and "JEV" is TypeSafe's **Jev**. The relevant points:

- One `state` and several typed questions.
- `choice` questions with `criteria` mapping an option key to a description.
- Up to 255 options per question.
- The answer is read from one position's logits over reserved option tokens (`<opt_0>`..`<opt_254>`), with no decoding.
- Temperature-calibrated probabilities.
- Served with the state's KV cache reused across questions and rounds.

The owner's `open-jev-diffusion` project used the same idea: a one-position legal-option readout, a batched multi-question call, and audits of argmax-always-legal.

**Request.** This is what `src/decide.ts` sends for `protocol: "jev"` (POST `{url}/decide`). It is also what the OpenAI stand-in converts from.

```json
{
  "model": "orca-nav-0.6b",
  "state": "<said>um take me to the uh snow storm light</said>\nCurrent list: Orca > All workspaces",
  "questions": {
    "next": {
      "type": "choice",
      "instructions": "The person said what is in <said>, by voice … Pick \"None of these\" only when …",
      "criteria": {
        "o0": "Workspace: snomed/snowstorm (master) (project snomed/snowstorm, branch master)",
        "o1": "Workspace: snomed/snowstorm-lite (master) (…)",
        "o2": "Menu: Chats (chat tabs in every workspace). Contains: Orca governor branch; …",
        "o3": "None of these: nothing here fits what was said"
      }
    }
  }
}
```

**Response:**

```json
{ "answers": { "next": { "choice": "o1", "probabilities": { "o0": 0.08, "o1": 0.9, "o3": 0.02 }, "confidence": 0.9 } } }
```

Design notes:

- **Keys are positional, `o0`..`o255`.** A dedicated model maps them one-to-one onto reserved tokens. The stable node id stays on the plugin's side, so the model never has to emit a UUID.
- **Controls are ordinary options.** "None of these" is how the model abstains. "Back" lets it recover from a wrong descent; it never needed to in the eval.
- **Probabilities are optional.** With them, the plugin should ask the user to confirm when `max p` falls below a threshold, which needs calibration. The JSON stand-in can't give real probabilities.
- **Multi-step:** each level is one request. A JEV-style server should cache the `state` prefix, so step 2 pays only for the new options.
- **Stand-in (`openai-json`):**
  - Sends a chat completion with `response_format: json_schema` and `choice` as an enum of the keys, at temperature 0.
  - `decisionExtraBody` passes model-specific switches, e.g. `{"thinking":{"type":"disabled"}}` for deepseek.
  - A model that ignores the schema, such as `claude-haiku-5-5` via the claude-bridge, is parsed leniently.

**Endpoint configuration** (plugin settings):

| Setting | Value |
|---|---|
| `decisionProtocol` | `openai-json` or `jev` |
| `decisionUrl` | Base URL, e.g. `http://localhost:4000/v1` now; later `http://gx10-224c:<port>/v1` or `http://100.73.210.77:<port>/v1` |
| `decisionModel` | Model name |
| `decisionExtraBody` | Extra request fields, as JSON |
| `decisionTimeoutMs` | Per step |
| `apiKeyName` | The variable holding the key |
| `apiKeyFile` | Optional `.env`-style file |
| Plugin secret `apiKey` | Wins over both |

For the GX10, point `decisionUrl` straight at the decision server on its Tailscale address, or route through LiteLLM if the owner wants one front door.

**Network latency.** The GX10 is on the LAN behind Tailscale:

- Tailscale ping: 1 ms, direct via 192.168.1.95.
- ICMP RTT: 0.5–1.9 ms.
- HTTP round trip to its port 8000: 1–1.6 ms.
- The LiteLLM hop on this machine adds about 30 ms per request.

So the network budget for a GX10-served model is 1–2 ms direct, or about 35 ms via LiteLLM. Model time dominates. The `deepseek-v4-flash` numbers below include a cloud round trip of roughly 300–400 ms, judging from a 6-token reply taking 0.45 s. A local 1B-class model on the GX10 should do a step in 20–60 ms of compute, plus 1–2 ms of network.

## 4. How voice hooks in: options and recommendation

| Option | How | Pros | Cons |
|---|---|---|---|
| A. A mode of voice chat (recommended) | Voice-chat gets the transcript first. If it starts with a trigger ("go to", "open", "switch to", "show me"…) or the user said "navigate", it calls voice-nav instead of (or as well as) the chat, then speaks "Now in X". | One microphone, one push-to-talk, and the user's habits stay. Confirmations are spoken by voice-chat's TTS. | Needs a small change in voice-chat (a call into voice-nav), or the hook below in the meantime. |
| A′. Today, without changing voice-chat | voice-nav registers `agent.prompt.before`, behind the `interceptVoice` setting, off by default. It strips voice-chat's `[Voice mode: …]` note. On a trigger phrase it starts navigating and lets the prompt through with a note telling the agent not to navigate and to reply in a few words. | Zero changes to voice-chat; built and tested with `orca plugin dev hook`. | Hooks must answer within 2 s, while the decision takes 0.6–3 s, so navigation runs alongside and failures only show as a notification. **Unverified:** whether Orca runs this hook for `orca agent send` into a structured chat, and in which host. Voice-chat sends to chats on the paired server, but this plugin runs in the desktop's plugin host. I didn't send into a real chat to test it. |
| B. A button or keybinding in voice-nav | A command with its own push-to-talk, recording, and posting audio to the voice server's `/v1/audio/transcriptions` (voice-chat already uses it). | Independent of chat. | Duplicates audio capture (voice-chat has a Rust sidecar plus echo cancellation for this), and two plugins would fight over the mic. |
| C. Agent delegation | The chat agent hears "take me to X" and calls voice-nav. | Handles vague requests ("the one I was in this morning"). | No supported way for an agent to call a plugin. `orca plugin dev request` is dev-only; a localhost HTTP server in the worker would work but is a new attack surface. It's also slower, since the agent's turn comes first. |

**Recommendation:** A, staged.

1. Now, use A′ (the hook) to try it out.
2. Next, ask the voice-chat owner for a tiny integration point. The cleanest is voice-chat calling `orca plugin request`-style into voice-nav, or a shared storage key, before it forwards a turn whose transcript matches the trigger. Voice-nav answers "went to X" or "no match", and voice-chat speaks it.
3. Keep C as a fallback: a no-match goes to the agent as usual.

The prototype's panel and the `voice-nav.go` command (`{utterance}`) are the typed equivalent.

## 5. Model size and fine-tuning

**What the task needs.** Choose one of at most 256 short descriptions given a noisy one-line transcript. This is closer to retrieval or NLI than to reasoning. The eval's misses are mostly:

- Close names: "snow storm light" vs snowstorm and snowstorm-lite.
- Abstention on an absent target: the model picks a near neighbour instead of "None".
- Ambiguous instructions: "tell the agent to run the tests" chose the chat.

**Recommended path:**

1. **Teacher:** Qwen4-35B-A3B on the GX10 (port 8092, down today). It is roughly Jev's own base, per Oumi's guess.
2. **Student:** Qwen3.5-0.8B or a ~0.5–1.7B Qwen-family model (the smallest of the family the owner already serves). It gets:
   - 256 new reserved tokens `<opt_0>`..`<opt_255>`, plus `<none>`/`<back>` handled as ordinary options. Initialise them from the letter rows, as Oumi suggests.
   - A readout at one position, trained with cross-entropy over the option tokens only (no generation). Full fine-tuning at this size, or LoRA plus a trained head row.
   - Option order shuffled during training, to remove position bias.
   - Temperature calibration on held-out data. Use the probability for "confirm when unsure" and for abstention.
3. **Serving:** a tiny FastAPI or vLLM server on the GX10 that implements `/v1/decide`. Prefix caching handles step 2+. Expected 20–60 ms per step.
4. **Try smaller still,** because the owner wants the smallest model that works. Three candidates:
   - A ~100–300M encoder: a cross-encoder scoring (utterance, option) pairs, or a bi-encoder with bge-m3 embeddings, already served on the Nexus. It needs no generation and is trivially batched.
   - A 0.5B decoder with the option head.
   - A 1.7B decoder.

   Evaluate them on the same held-out set. The embedding baseline is cheap enough to test first, but it has no context, so "None" and "Back" need a threshold.

**Training-data plan:**

1. **Maps:** generate realistic and synthetic maps. Use captured snapshots (`nav.inputs`) from the owner's environments: this Fedora server, the Nexus and the GX10. Add synthetic ones that vary workspace names (repo-style `org/name`, branch names, `main`/`master` collisions), counts (5–600) and nesting caps (16–256). Each sample is one menu level, with the true target or "None".
2. **Instructions:** for each target, the teacher writes 5–20 ways to say it, with a persona and register. Some are direct ("open the ports panel"), some indirect ("what's listening on 3000"), some refer to a project ("the snomed hybrid one"), and some are false starts ("go to the, no, open the tasks").
3. **Make it sound spoken:**
   - Run each instruction through rule-based disfluency injection: ums and uhs, repeats, "like", trailing "for", self-corrections.
   - Add ASR-style errors: phonetic substitution (onnx→onyx, Lenia→lenny a, Qwen→quen), number words, split or merged words ("snow storm"), and dropped punctuation.
   - Better: **speak them with the owner's TTS and transcribe with the owner's STT.** The voice server and `gx10/Qwen/Qwen3-ASR-1.7B` are both available, so the errors match the real pipeline.
4. **Negatives:**
   - Non-navigation chat ("tell the agent…", "thanks").
   - Targets not in this map: draw them from another environment's map, which teaches "None".
   - Wrong-level cases where the answer is a sub-menu, which teaches descent using previews.
5. **Labels:** the teacher labels each (state, options) pair with a probability over options, not just the argmax, using a thinking model with several samples. Program-checked labels come for free when the instruction was generated from a known target. Oumi notes that probability labels are what make Jev calibrated.
6. **Size:** about 50k menu-level samples to start, kept small. Hold out whole maps, not just samples, so the eval measures generalisation to new names.

## Evaluation

`eval/utterances.json` holds 35 transcript-style utterances: messy, with ums, false starts and ASR-style errors. They break down as:

- 10 built-in actions.
- 19 workspaces.
- 1 chat.
- 3 non-navigation utterances.
- 2 targets absent from the map.

They run against a map built from a live capture of the Nexus environment (`eval/fixture.json`: 56 workspaces, 2 chats, 15 actions, 73 actions in all). Run with `KEY_FILE=…/litellm/.env eval/matrix.sh`; per-utterance paths are in `eval/results/*.json`.

Map shapes:

- **nested:** the default map. 27 root options; workspaces are one level down unless recent.
- **flat:** all 73 actions plus "None" in one question.
- **nested16:** a cap of 16 options, which forces 3–4 levels.

Latency is measured from the client, through LiteLLM, to a cloud model.

| Model | Map | Root options | Correct | Accuracy | Errors | Mean steps | Step p50 / p90 (ms) | Utterance p50 / p90 (ms) |
|---|---|---|---|---|---|---|---|---|
| claude-haiku-5-5 | nested | 27 | 33/35 | 94% | 0 | 1.51 | 1778 / 2518 | 3178 / 4395 |
| claude-haiku-5-5 | flat | 74 | 34/35 | 97% | 0 | 1.00 | 1739 / 2144 | 1739 / 2144 |
| claude-haiku-5-5 | nested16 | 3 | 34/35 | 97% | 0 | 3.29 | 1799 / 3490 | 6438 / 11021 |
| deepseek-v4-flash (thinking off) | nested | 27 | 34/35 | 97% | 0 | 1.49 | 707 / 1108 | 1180 / 1723 |
| deepseek-v4-flash (thinking off) | flat | 74 | 34/35 | 97% | 0 | 1.00 | 793 / 1243 | 794 / 1244 |
| deepseek-v4-flash (thinking off) | nested16 | 3 | 33/35 | 94% | 0 | 3.17 | 679 / 974 | 1658 / 3781 |
| deepseek-v4-flash (thinking on) | nested | 27 | 32/35 | 91% | 3 | 1.37 | 847 / 1315 | 1345 / 2294 |
| deepseek-v4-flash (thinking on) | flat | 74 | 32/35 | 91% | 2 | 0.94 | 950 / 1301 | 951 / 1858 |
| deepseek-v4-flash (thinking on) | nested16 | 3 | 33/35 | 94% | 2 | 3.03 | 882 / 1238 | 2542 / 4759 |

What the misses were:

- **"um tell the agent to run the tests again"** (expected "None of these"): missed in 8 of 9 runs. Models chose "View tasks" or the voice chat. The label is debatable, since "go to the chat" is a fair reading. Treat it as an ambiguous case for the trigger policy, not as a model failure.
- **Absent targets** ("haiku site", "voice nav plugin spike"): deepseek with thinking off said "None" every time. Haiku once picked a neighbour (generation-interface). Deepseek with thinking on ran out of its 400-token budget reasoning about exactly these cases and returned nothing. Those count as errors, and they are why thinking is off by default.
- **Near-duplicate names under deep nesting** (nested16): "snow storm light" became snowstorm instead of snowstorm-lite, and "lenny a" became "None". Previews get truncated in parts menus, and every extra level is another chance to go wrong. Wider menus are better: keep the 256 cap and nest only when forced.
- Before menu option text carried a preview of its contents, nested accuracy was **59% (19/32)**: the model would not descend into "All workspaces".

Latency takeaways:

- **Each step costs one model call.** Flat (one step) beats nested on latency when everything fits in 255; nested16 roughly triples the utterance time.
- **The design should minimise depth:** flatten when the total fits in 255, keep recent places at the root, and nest only beyond 255.
- **With a local 1B-class model on the GX10** (about 20–60 ms per step plus 1–2 ms of network), even three levels stay under about 200 ms. That makes a synchronous decide-then-rewrite inside the 2 s hook practical.


Notes:

- The local open models were down during the spike:
  - GX10 ports 8091 and 8092 refused connections.
  - Nexus llama-swap failed to start `qwen4-35b-a3b-basalt` and `swift-1.5-qwen3.8-27b-basalt` ("fork/exec … no such file").
  - So the stand-in was the cloud `deepseek-v4-flash`. Rerun the matrix against `Qwen4-35B-A3B` when the GX10 is up: `eval/run.ts --model Qwen4-35B-A3B --extra '{"chat_template_kwargs":{"enable_thinking":false}}'`.
- Repeated runs at temperature 0 differ by one or two cases, so with 35 cases ±1 case is noise.

## 6. Prototype: what's in the repo

| File | Contents |
|---|---|
| `orca-plugin.json` | Trusted worker with `workspace:read`/`write`, storage, settings, secrets and notifications. Contributes a panel, two commands, three events, an `agent.prompt.before` hook, and settings |
| `src/catalog.ts` | Map generator input: parses `commands.run` actions from Orca's shipped typings |
| `src/snapshot.ts` | Live reads: host API, the CLI supplement for the paired server, and profile chat labels and focus |
| `src/map.ts` | Schema, build, 256-cap nesting, staleness |
| `src/decide.ts` | JEV-style request and response, the `jev` and `openai-json` transports, and the descent loop |
| `src/worker.ts` | Commands `voice-nav.go` and `voice-nav.rebuild`; panel requests `nav.go`, `nav.map`, `nav.inputs`, `nav.rebuild`, `nav.configure`, `nav.perform`; the hook; dirty-marking on events |
| `src/panel.tsx` | Type or paste a transcript, Go or dry run, see the steps |
| `eval/` | Fixture, utterances, runner, matrix script, map invariant check, results |

**Load it:**

```sh
ORCA_USER_DATA_PATH=/home/john230/.local/share/orca-viewer/config/orca ~/.local/opt/orca-server-1.4.301-linux-x64/bin/orca-ide plugin dev load .
```

Approve it with the fingerprint that command prints. Then point the API key file at LiteLLM's `.env`:

```sh
… plugin dev request . nav.configure --data '{"apiKeyFile":"/home/john230/Projects/litellm/.env","decisionExtraBody":"{\"thinking\":{\"type\":\"disabled\"}}"}'
```

Then try it:

```sh
… plugin dev request . nav.go --data '{"utterance":"um show me the ports","dryRun":true}'
```

## 7. Open questions for the owner

1. **Paired-server workspaces:** voice can't switch the desktop to a workspace on the paired orca-server (`workspace.open` refuses those ids, and CLI `activate` doesn't move the window). Is that a bug to raise with Orca? It blocks the main use case on this setup. Or should voice-nav drive the desktop some other way?
2. **Integration point:** may voice-chat get a small integration point (call voice-nav before forwarding a turn that matches a navigation trigger)? Or should we stay with the hook, which first needs checking that it fires for `orca agent send` to a chat?
3. **Trigger policy:** only explicit phrases ("go to…", "open…", "switch to…"), a wake word ("Orca, …"), or let the model classify every utterance (costs a call per turn)?
4. **Unsure answers:** should navigation ask for confirmation ("Snowstorm or snowstorm lite?") when the model is unsure, once a calibrated model gives real probabilities?
5. **Undocumented reads:** is it acceptable to read Orca's private profile DB for tab names, as voice-chat does? It breaks silently if Orca changes it.
6. **What belongs in the map:** should it include agent sessions from history (resume = `agent:launch`), automations, or files (`editor.open`)? These are reachable but are actions rather than places. Settings pages and other plugins' panels are not reachable at all today.
7. **GX10 serving:** which port and serving stack for the decision server (the hand-rolled `/v1/decide`, or vLLM plus a thin adapter), and should it sit behind LiteLLM (about 30 ms more) or be called directly?
8. **Model family:** is Qwen 3.5/3.8-small the right family for the student, given the teacher is Qwen4-35B-A3B, or should the bge-m3 embedding baseline be tried first?

## 8. Reported to Orca (13 December 2026)

| Gap | Issue | Fix in review | What we did |
|---|---|---|---|
| Focus a chat tab | [#42069](https://github.com/stablyai/orca/issues/42069) | [#63525](https://github.com/stablyai/orca/pull/63525) `agent.open` | Commented, +1 on both |
| See and open paired-server workspaces | [#51917](https://github.com/stablyai/orca/issues/51917) (and [#40723](https://github.com/stablyai/orca/issues/40723)) | [#51918](https://github.com/stablyai/orca/pull/51918) host API 1.11 | Commented, +1 on both |
| Answer approvals and questions | [#33462](https://github.com/stablyai/orca/issues/33462) (CLI); asked for a host method too | — | Commented, +1 |
| Active tab and tab order | [#55425](https://github.com/stablyai/orca/issues/55425), [#64860](https://github.com/stablyai/orca/issues/64860) | — | Commented on #55425, +1 on both |
| Maximize the active pane | [#15505](https://github.com/stablyai/orca/issues/15505) | — | +1 |
| Tab, pane and Settings actions in `commands.run` | [#66353](https://github.com/stablyai/orca/issues/66353) (new) | — | Filed |
| List and run palette commands (including other plugins'), open a plugin panel | [#66354](https://github.com/stablyai/orca/issues/66354) (new) | — | Filed |

### 8.1 Host API 1.11 in voice-nav (VN-1)

Read through the 1.11 host methods when the desktop has them (`orca.host.has('tabs.list')`); the CLI and profile reads remain for stock Orca 1.4.30x.

| Gap | Now |
|---|---|
| Focus a chat tab | `agent.open` by agent session; a chat in the focused workspace is its tab (`tabs.activate`) |
| Paired-server workspaces | `workspace.list` rows carry their host; `workspace.open` takes their ids (no CLI supplement) |
| Tabs of the focused workspace | `tabs.list` and `tabs.activate`; `tab.changed` marks the map dirty |
| Open a project | `project.open`, for projects with two or more workspaces |
| Settings pages | `settings.pages` and `settings.open` |
| Palette commands and other plugins' callable commands | `commands.list` and `commands.execute` (`callableByPlugins` on `voice-nav.go`) |
| Open or close a sidebar idempotently | `ui.readState` before the toggle |
| Answer an agent's approval or question | `agent.pendingPrompt` for the focused chat, offered as an "Approve or deny" menu; `agent.respond` |

Not closed: plugin panels. Orca's `commands.list` does not list them, and no method enumerates a plugin's panels, so "open the voice panel" has no leaf. Also not verified live: a paired server (none is paired in the dev profile), an agent waiting on a real approval, and stock Orca 1.4.30x.
