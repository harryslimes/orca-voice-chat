# Voice navigation on a Mac: setup

Voice chat lets you talk to an Orca chat and hear the replies. Navigation (experimental) lets you say where to go
in Orca ("Orca, go to the ports", "Orca, open the voice chat tab"). This guide sets up all of it on a Mac.

## The pieces

| Piece | What it is | Where |
|---|---|---|
| Orca fork | Orca with the host changes navigation needs. Run it as a second app beside your normal Orca. Branch `voice-nav`. | [harryslimes/orca](https://github.com/harryslimes/orca), branch `voice-nav` |
| This plugin | Voice chat, with navigation inside it as the experimental "Navigation" setting. | [harryslimes/orca-voice-chat](https://github.com/harryslimes/orca-voice-chat), branch `feat/one-plugin` |
| Voice server | Hears you and speaks the replies. On a Mac, voice-harness runs natively (section 3). | [harryslimes/voice-harness](https://github.com/harryslimes/voice-harness), public |
| Decision server | Picks one option from a menu for each navigation step. On a Mac, Flide serving GLiDE-2B (section 4). | [OmniJev/flide](https://github.com/OmniJev/flide) (Apache-2.0) with the shim in [harryslimes/qwen4-decision-serving](https://github.com/harryslimes/qwen4-decision-serving), folder `flide/` |

You need Orca with plugins on, a voice server, and, for navigation, a decision server. Voice chat works on any Orca
that runs the plugin (1.4.248 or later); navigation needs host API 1.11 (Orca 1.4.310 or later on the Orca Dev line)
and the decision server, and stays off with "needs a newer Orca (host API 1.11)" below that.

## What you need

- [ ] The Orca fork: [harryslimes/orca](https://github.com/harryslimes/orca), branch `voice-nav` (section 1).
- [ ] This plugin: [harryslimes/orca-voice-chat](https://github.com/harryslimes/orca-voice-chat), branch `feat/one-plugin` (section 2).
- [ ] A voice server: [voice-harness](https://github.com/harryslimes/voice-harness), which is public. It needs an Apple Silicon Mac and `uv` (section 3).
- [ ] A decision server: Flide with GLiDE-2B on this Mac (section 4).
- [ ] Navigation (experimental) turned on in the plugin's settings (section 5).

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

## 3. A voice server on the Mac (voice-harness)

[voice-harness](https://github.com/harryslimes/voice-harness) is public. On an Apple Silicon Mac it runs without
Docker, as launchd agents that start at login. It does the speech-to-text, turn detection and text-to-speech; the
agent is Orca, through the plugin's external mode, so the server runs with `--agent fake`.

What it needs:

- An Apple Silicon Mac (macOS, arm64). The voice-harness README covers the NVIDIA and CPU-only routes.
- [uv](https://docs.astral.sh/uv/) (it fetches Python 3.12): `curl -LsSf https://astral.sh/uv/install.sh | sh`.
- Internet access on the first start: the speech models download from Hugging Face, which takes a while.
- Optional: FluidAudio's CLI for the Core ML speech-to-text (`~/.local/bin/fluidaudiocli`). Without it, the install
  skips that service.

```sh
git clone https://github.com/harryslimes/voice-harness.git
cd voice-harness
scripts/mac.sh install      # writes the launchd agents and starts them
scripts/mac.sh status       # the services and whether each is up
```

The voice server listens on `127.0.0.1:8770`. In the plugin, put it in the **Voice servers** setting (section 5) as
`Mac = ws://127.0.0.1:8770/v1/realtime`. Settings for the voice server (for example an API key for `/v1/audio/speech`)
go in `~/.voice-harness/mac.env` (for example `VH_SPEECH_API_KEY=...`). Logs: `scripts/mac.sh logs serve`.

## 4. A decision server on a Mac (Flide with GLiDE-2B)

This is the recommended Mac route. [Flide](https://github.com/OmniJev/flide) (Apache-2.0) serves
[fastino/GLiDE-2B](https://huggingface.co/fastino/GLiDE-2B) on Apple silicon through MLX. A small shim in
qwen4-decision-serving's `flide/` folder gives it the `POST /v1/decide` API that the plugin calls. Nothing runs on
the GX10 for this.

**Licence.** Flide is Apache-2.0. GLiDE-2B is under the **Fastino Community License**, which is not an open-source
licence. Read its LICENSE on the [model card](https://huggingface.co/fastino/GLiDE-2B) before you use it.

**Status.** This route is written from the GX10 setup, where GLiDE-2B on Flide scored 95.9% pooled on the flat
52-option menu ([eval/FLAT-GLIDE.md](eval/FLAT-GLIDE.md)). It has not been run on a Mac yet. The Flide README's
own Mac section says the MLX path "should run" for GLiDE-2B and was not tested there either.

### Install (once)

Needs `uv` (section 3) and about 4 GB of free unified memory for the model in bf16.

```sh
uv venv --python 3.12 ~/flide-venv
uv pip install --python ~/flide-venv/bin/python flide flide-contrib
git clone https://github.com/harryslimes/qwen4-decision-serving.git ~/qwen4-decision-serving
```

`flide-contrib` is not in the Flide README's one-line install, but Flide's README says GLiDE's format lives there, so
the install needs it.

### Start (each time, two processes)

Run these in two terminal tabs, or under `nohup` with logs (see below).

```sh
# Tab 1: Flide serving GLiDE-2B on 127.0.0.1:8101 (downloads fastino/GLiDE-2B on the first start)
~/flide-venv/bin/flide serve --model fastino/GLiDE-2B --name GLiDE-2B --host 127.0.0.1 --port 8101

# Tab 2: the /v1/decide shim on 127.0.0.1:8103, in front of Flide
~/flide-venv/bin/python -I ~/qwen4-decision-serving/flide/decide_shim.py \
  --upstream http://127.0.0.1:8101 --host 127.0.0.1 --port 8103
```

If the first start fails with `transformers' loader left 297 weights at their initialization`, GLiDE's config
declares a vision tower its files do not ship. Use the repo's wrapper, which turns the tower off, in tab 1 instead:

```sh
FLIDE_NO_VISION=1 ~/flide-venv/bin/python -I ~/qwen4-decision-serving/flide/flide_serve.py \
  serve --model fastino/GLiDE-2B --name GLiDE-2B --host 127.0.0.1 --port 8101
```

To keep both running after you close the terminal, start each under `nohup` with a log:

```sh
mkdir -p ~/Library/Logs/flide
nohup ~/flide-venv/bin/flide serve --model fastino/GLiDE-2B --name GLiDE-2B --host 127.0.0.1 --port 8101 \
  >> ~/Library/Logs/flide/flide.log 2>&1 < /dev/null &
nohup ~/flide-venv/bin/python -I ~/qwen4-decision-serving/flide/decide_shim.py \
  --upstream http://127.0.0.1:8101 --host 127.0.0.1 --port 8103 \
  >> ~/Library/Logs/flide/shim.log 2>&1 < /dev/null &
```

Stop them with `pkill -f 'flide serve'` and `pkill -f decide_shim.py`.

### Check

```sh
curl -s http://127.0.0.1:8101/health            # Flide: the model name
curl -s http://127.0.0.1:8103/v1/models         # the shim: the served model and max_options
curl -s http://127.0.0.1:8103/v1/decide -H 'content-type: application/json' -d '{
  "model": "any-label",
  "state": { "utterance": "open settings" },
  "questions": { "next": { "type": "choice", "instructions": "Pick the place the user asked for.",
    "criteria": { "A": "open the ports", "B": "open settings", "C": "go back" } } } }'
```

The last call should answer `"choice": "B"` with a high `confidence`. The shim logs one line per decision in
`shim.log` (options, prompt tokens, latency).

For the plugin's own eval of the server (needs Node 22.6 or later, from the cloned `orca-voice-chat` folder):

```sh
node --experimental-strip-types --no-warnings eval/run.ts --protocol jev --url http://127.0.0.1:8103/v1 \
  --model GLiDE-2B --style flat --budget 52 --fixture eval/fixture.json --tag mac-glide-flat52
```

### What to adapt from the GX10 scripts

The GX10 runs the same two processes as systemd user units (`flide/start.sh`, `flide/stop.sh`). The Mac has no
systemd, so the friend's agent can adapt these parts. Everything else in `flide/` is used as it is.

- **`flide/start.sh`** (agent to adapt): replace `systemd-run` with the two commands above (or a launchd agent each).
  Change the GX10 address `100.73.210.77` to `127.0.0.1`. Use the Hugging Face id `fastino/GLiDE-2B` instead of the
  GX10's local model path. Replace the `/proc/meminfo` check with `sysctl hw.memsize` or drop it. Use the venv's
  Python, not `/usr/bin/python3`.
- **`flide/stop.sh`** (agent to adapt): `systemctl --user stop` becomes `pkill` (or unloading the launchd agents).
- **`flide/flide_serve.py`**: only needed for the vision-tower error above. Plain `flide serve` is the first try.
- **`flide/decide_shim.py`**: used as it is; pass `--host 127.0.0.1 --port 8103 --upstream http://127.0.0.1:8101`
  (its default host is the GX10's address).
- **Paths in the README and the eval scripts** (`eval/matrix-*.sh`, `GLIDE_URL`): the defaults are the GX10
  addresses. Pass `--url http://127.0.0.1:8103/v1` to `eval/run.ts`.
- **Not needed on a Mac**: Tailscale in front of Flide (keep both servers on `127.0.0.1`), the GX10 log folder, and
  `glide/`, which is GLiDE's own server on the GX10.

Expect the steps to be slower than on the GB10: there are no CUDA graphs and no session cache on MLX. The Mac has not
been checked against the GX10's answers yet, so run the eval above and compare it with `eval/FLAT-GLIDE.md`.

### Alternative: by hand (MLX or llama.cpp)

If you want the Qwen4 decision adapter rather than GLiDE, there is no Flide route for it on a Mac (Flide does not run
LoRA adapters there), so build the server yourself. This is longer and not tested.

- **MLX** (`mlx-lm`): load the base and the adapter in Python and read the logits of the label tokens at the
  assistant's first position. The simplest route, because the shim can call the model in-process.
- **llama.cpp** (`llama-server`): run the base as GGUF with the adapter as a LoRA (`--lora`), then ask for token
  probabilities for one generated token. Check that the label tokens come back as single tokens.

Qwen4-35B-A3B is the model the GX10's Qwen server runs ([colesmcintosh/Qwen4-35B-A3B-Decision](https://huggingface.co/colesmcintosh/Qwen4-35B-A3B-Decision),
an Apache-2.0 PEFT adapter; check the base model's licence too). A 4-bit build of the base needs roughly 20 GB of
unified memory for the weights, plus room for the context, so plan on 48 GB or more (an estimate, not measured).

Both need the chat template with thinking off, which is how the adapter was trained. The server must answer the
contract below, and the same eval command above works against it.

### The `/v1/decide` contract

A decision server answers `POST /v1/decide`. Nothing else is needed by the plugin. The shim in `flide/` already does
this for GLiDE; for any other server, this is what the plugin reads.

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
checking.

## 5. Settings

In the fork: Settings → Plugins → Voice chat.

- **Orca CLI**: the fork's CLI path from section 1. Without it, voice drives your normal Orca's chats.
- **Voice servers**: one per line, `name = URL` (e.g. `Mac = ws://127.0.0.1:8770/v1/realtime` for voice-harness on
  this Mac, or `Mac = wss://<voice-host>:8770/v1/realtime` for another machine). Pick it in the Voice panel.
- **Audio device** and **Output device**: part of the mic's and speaker's name. The device lists are Linux-only, so type part of the name.
- **Navigation (experimental)**: on.
- **Navigation: decision servers**: one per line, `name = URL | protocol=jev | menu=flat | options=52 | confirm=0.6`
  (`key=VARIABLE` for a server with its own API key). Each line is one model. The plugin lists the two GX10 servers
  and `Mac GLiDE-2B (Flide) = http://127.0.0.1:8103/v1 | protocol=jev | menu=flat | options=52 | confirm=0.6` by default.
  **Pick `Mac GLiDE-2B (Flide)` in the Voice panel under Navigation.** Until you pick one, Navigation uses the first
  line, which is a GX10 server you cannot reach from a Mac. The pick applies at once, like the voice server. The
  plugin posts to `<URL>/decide` for `jev`. You can delete the GX10 lines.
- **Navigation: API key file** and **API key variable**: leave empty unless your decision server needs a key. The
  plugin sends any key it finds as a bearer token to the decision server.

Keys on a Mac use Cmd where the README says Ctrl or "Mod": Cmd+Shift+Space talks, Cmd+Alt+V switches voice on
and off, Cmd+' is a one-shot navigation turn and Cmd+; is command mode.

Turn voice off in your normal Orca before you start it in the fork: both would hear "Orca".

## 6. Try it

Start the voice server (section 3) and Flide (section 4), then focus a workspace, click **Voice** in the status bar,
and say "Orca, open settings" or "Orca, go back". The Voice panel shows each navigation turn and what it did. For a
check without the microphone:

```sh
"$CLI" plugin dev request "$PWD" nav.go --data '{"utterance":"open settings","dryRun":true}'
```

## Contributing

Pull requests are welcome. A Mac decision-server recipe would fit in a new repo or as a PR to
[qwen4-decision-serving](https://github.com/harryslimes/qwen4-decision-serving); changes to the plugin go to
[orca-voice-chat](https://github.com/harryslimes/orca-voice-chat). Please say which model and runner you tested,
and the probe and eval results.
