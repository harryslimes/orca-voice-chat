# Voice navigation on a Mac: setup

Voice chat lets you talk to an Orca chat and hear the replies. Navigation (experimental) lets you say where to go
in Orca ("Orca, go to the ports", "Orca, open the voice chat tab"). This guide sets up all of it on a Mac.

## The pieces

| Piece | What it is | Where |
|---|---|---|
| Orca fork | Orca with the host changes navigation needs. Run it as a second app beside your normal Orca. Branch `voice-nav`. | [harryslimes/orca](https://github.com/harryslimes/orca), branch `voice-nav` |
| This plugin | Voice chat, with navigation inside it as the experimental "Navigation" setting. | [harryslimes/orca-voice-chat](https://github.com/harryslimes/orca-voice-chat), branch `feat/one-plugin` |
| Voice server | Hears you and speaks the replies. Any server that implements the protocol in the README's [Voice server protocol](https://github.com/harryslimes/orca-voice-chat#voice-server-protocol) section. | Yours to run (e.g. the voice-harness project) |
| Decision server | Picks one option from a menu for each navigation step. Runs the model behind navigation. | [harryslimes/qwen4-decision-serving](https://github.com/harryslimes/qwen4-decision-serving) runs on an NVIDIA box; see [A decision server on a Mac](#a-decision-server-on-a-mac) |

You need Orca with plugins on, a voice server, and, for navigation, a decision server. Voice chat works on any Orca
that runs the plugin (1.4.248 or later); navigation needs host API 1.11 (Orca 1.4.310 or later on the Orca Dev line)
and the decision server, and stays off with "needs a newer Orca (host API 1.11)" below that.

## 1. Build and run the Orca fork as a second app

```sh
git clone -b voice-nav https://github.com/harryslimes/orca.git orca-voice-nav
cd orca-voice-nav
pnpm install
pnpm run build:cli
ORCA_DEV_USER_DATA_PATH="$HOME/Library/Application Support/orca-voice-nav" \
ORCA_DEV_INSTANCE_LABEL="Orca Dev (voice nav)" ORCA_DEV_BADGE=DEV \
pnpm run dev
```

The first start gives the fork an empty profile of its own, so your normal Orca is untouched. Its CLI appears in
that profile once the app has started: `~/Library/Application Support/orca-voice-nav/cli/bin/orca`. Use that
CLI for the steps below; the `orca` on your PATH is your normal Orca's.

## 2. Load the plugin

```sh
git clone -b feat/one-plugin https://github.com/harryslimes/orca-voice-chat.git
cd orca-voice-chat
npm install
CLI="$HOME/Library/Application Support/orca-voice-nav/cli/bin/orca"
"$CLI" plugin dev load "$PWD"                       # prints what the plugin may do and a fingerprint
"$CLI" plugin dev load "$PWD" --approve <fingerprint>
```

Approval covers this version, its files and its access: new access needs a new fingerprint, while later code edits
run without asking again. You can also approve in Settings → Plugins.

## 3. Settings

In the fork: Settings → Plugins → Voice chat.

- **Orca CLI**: the fork's CLI path from step 1. Without it, voice drives your normal Orca's chats.
- **Voice servers**: one per line, `name = URL` (e.g. `Mac = wss://<voice-host>:8770/v1/realtime`). Pick it in the Voice panel.
- **Audio device** and **Output device**: part of the mic's and speaker's name. The device lists are Linux-only, so type part of the name.
- **Navigation (experimental)**: on.
- **Navigation: decision servers**: one per line, `name = URL | protocol=jev | menu=nested | options=52 | confirm=0.6`
  (`key=VARIABLE` for a server with its own API key). Each line is one model. The two GX10 servers are listed by
  default. Pick one, and its model, in the Voice panel under Navigation; the pick applies at once, like the voice
  server. The plugin posts to `<URL>/decide` for `jev`.
- **Navigation: API key file** and **API key variable**: leave empty unless your decision server needs a key. The
  plugin sends any key it finds as a bearer token to the decision server.

Keys on a Mac use Cmd where the README says Ctrl or "Mod": Cmd+Shift+Space talks, Cmd+Alt+V switches voice on
and off, Cmd+' is a one-shot navigation turn and Cmd+; is command mode.

Turn voice off in your normal Orca before you start it in the fork: both would hear "Orca".

## 4. Try it

Focus a workspace, click **Voice** in the status bar, then say "Orca, open settings" or "Orca, go back". The
Voice panel shows each navigation turn and what it did. For a check without the microphone:

```sh
"$CLI" plugin dev request "$PWD" nav.go --data '{"utterance":"open settings","dryRun":true}'
```

## A decision server

A decision server answers `POST /v1/decide`. Nothing else is needed by the plugin.

**Request** (from `src/nav/decide-client.ts`):

```json
{ "model": "any-label",
  "state": { "...": "what the user said and where they are" },
  "questions": {
    "next": { "type": "choice", "instructions": "...", "criteria": { "A": "open the ports", "B": "go back" } }
  } }
```

Question types are `choice` (one option), `noul` (yes or no) and `score`. A menu may have at most 52 options
(keys `A`-`Z` then `a`-`z`, or as the plugin sends them). The request can carry `cache_boundary_after`, which a
server may ignore.

**Response**:

```json
{ "answers": {
    "next": { "type": "choice", "choice": "B", "probabilities": { "A": 0.2, "B": 0.8 }, "confidence": 0.8 } } }
```

The plugin reads `answers`. For `choice`, `probabilities` covers the option keys as sent, `choice` is the most
likely, and `confidence` is its probability. A confidence under *Navigation: confirm below* (0.6 by default)
makes Orca ask "Did you mean …?" first. For `noul`, give the probability of yes. Also serve `GET /v1/models` for
checking, as the GX10 server does.

## A decision server on a Mac

The GX10 server runs Infernix, which needs NVIDIA CUDA, so it does not run on a Mac. A Mac needs a different
runner behind the same `/v1/decide` contract. Two models are candidates:

- **Qwen4-35B-A3B-Decision** ([colesmcintosh/Qwen4-35B-A3B-Decision](https://huggingface.co/colesmcintosh/Qwen4-35B-A3B-Decision)),
  a PEFT adapter for Qwen4-35B-A3B. The adapter is Apache-2.0; check the base model's licence too. It is the model
  the model the GX10 server runs. A 4-bit build of the base needs roughly 20 GB of unified memory for the weights, plus
  room for the context, so plan on a Mac with 48 GB or more (an estimate, not measured here).
- **GLiDE-2B** ([fastino/GLiDE-2B](https://huggingface.co/fastino/GLiDE-2B)), 1.88B parameters, a decision model
  that gives probabilities over options in one forward pass. It is much smaller, but its licence is
  `fastino-community`, a custom licence, not an open-source one. Read its LICENSE before you use it. Its card
  describes a hosted API, so confirm it runs locally with transformers and whether it needs custom code. Its
  output (choice, noul and score with probabilities) fits the response above.

Runners on a Mac:

- **MLX** (`mlx-lm`): load the base and the adapter in Python and read the logits of the label tokens at the
  assistant's first position. This is the simplest route, because the shim can call the model in-process.
- **llama.cpp** (`llama-server`): run the base as GGUF with the adapter as a LoRA (`--lora`), then ask for token
  probabilities for one generated token. Check that the label tokens come back as single tokens.

Both need the chat template with thinking off, which is how the adapter was trained.

### What the friend's agent needs to build

1. **A shim** (Python, a few hundred lines; `scripts/decide_shim.py` in qwen4-decision-serving is a reference for
   the contract, though its Infernix proxying is not needed). It serves `POST /v1/decide` and `GET /v1/models` on
   the Mac's Tailscale address, port 8094 by convention.
2. **The prompt.** Render the adapter's trained prompt exactly: the state, the instructions, one `A. <key>: <description>`
   line per option, and the closing line ("Answer with the letter of the option that fits best ... only.").
   The adapter's transformers code and `adapter/decision.json` in the qwen4-decision-serving repo have the details.
3. **The readout.** Read the logits of the label tokens (`A`-`Z`, then `a`-`z` for a choice; `Yes`/`No` for a noul),
   softmax them over the labels in use, and apply the calibration temperature from `decision.json` (choice 1.15,
   noul and score 1.0). Return the response shape above.
4. **A launchd job** to keep the shim running, and a README with the port and the model paths.
5. **Tests**: a probe that puts the right option in each slot (the repo's `scripts/probe_label_case.py` shows
   the idea), then the plugin's own eval against the server: `node --experimental-strip-types eval/run.ts --protocol jev --url http://<decision-host>:8094/v1`.

Prefix caching, the `hf-prefix` trick and the Infernix patches are optional. Start with the exact trained order.

## Contributing

Pull requests are welcome. A Mac decision-server recipe would fit in a new repo or as a PR to
[qwen4-decision-serving](https://github.com/harryslimes/qwen4-decision-serving); changes to the plugin go to
[orca-voice-chat](https://github.com/harryslimes/orca-voice-chat). Please say which model and runner you tested,
and the probe and eval results.
