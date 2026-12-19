# Voice chat for Orca

Talk to an [Orca](https://github.com/stablyai/orca) chat out loud and hear its replies. The chat's own agent
(Claude, Codex, …) writes the answers; a separate voice server does the listening and the speaking.

- Press **Ctrl+Shift+Space** and talk. Your words go to the chat in front of you, as if you'd typed them.
- The agent's reply is read aloud as it arrives. Code, tables, links and long paths are skipped, and an agent
  can put details below a line holding only `---`: only the part above it is spoken.
- Voice follows you: switch chat tab or workspace and it talks to that chat instead. A workspace with no chat
  gets one, started by the first thing you say there.

## What you need

- **Orca 1.4.248 or later**, desktop app, with plugins on.
- **A voice server.** The plugin doesn't ship one. It speaks to a server implementing the protocol under
  [Voice server protocol](#voice-server-protocol), such as the voice-harness project. Note its realtime URL,
  e.g. `wss://voice.example:8770/v1/realtime`.
- **Audio:** Linux with PipeWire (`pw-cat`, `pactl`), or macOS / Windows, which use the bundled native audio
  helper (`bin/<os>-<arch>/orca-voice-audio`).

## Quick start

1. Clone this repo and load it into Orca:
   ```
   orca plugin dev load /path/to/orca-voice-chat
   ```
   Orca prints what the plugin may do and an approval fingerprint; approve with
   `orca plugin dev load /path/to/orca-voice-chat --approve <fingerprint>` (or in Settings → Plugins).
2. In Settings → Plugins → Voice chat, add your server(s) to **Voice servers**, one per line: a URL, or
   `name = URL` (e.g. `Home = wss://voice.example:8770/v1/realtime`).
3. Open the **Voice** panel in the right sidebar. Under Settings, pick the server, voice, microphone and
   speaker.
4. Focus a workspace and press **Ctrl+Shift+Space** (or Start in the panel). Talk.

## Using it

- **Ctrl+Shift+Space** switches voice on and off. With *push to talk* on, it starts a turn and the next press
  sends it. **Ctrl+Alt+V** also switches voice on and off.
- **While the agent is working**, what you say steers its running turn (or queues behind it: *Speaking while the
  agent works*).
- **Acknowledgements:** a short "On it" or "Good question, one sec" plays as soon as you finish, picked to fit a
  question, a request or a closing remark. The phrases are editable; each is recorded once per voice and cached
  in `~/.cache/orca-voice-chat`.
- **Replay last reply** (panel) says the target chat's newest reply aloud again, from its text, so a reply that
  was never spoken can be heard too. Press again to stop.
- **Messages nobody asked for** are spoken too: while voice is on, a new assistant message in the target chat (a
  worker reporting back, say) is read aloud, queued until you have stopped talking and any reply in progress has
  finished. Messages already in the chat when voice turns on are not read.
- **The Voice panel:** who voice is talking to, Start/Stop, Talk, Replay and the pin at the top; Settings (voice,
  audio, server) folded below; and what the server heard, live as you speak, at the bottom.
- **The first message to each chat** carries a short note telling the agent its replies are read aloud and to
  put details after `---`. It goes after your words, so a new chat is named from what you said.

### Which chat it talks to

- **The chat tab in front** in the focused workspace. Orca's plugin API doesn't say which tab is in front, so the
  plugin reads the desktop app's saved active tab from its profile database (read-only, once a second). This is
  Orca's private storage: if it can't be read, voice uses the workspace's most recently active chat. (Feature
  request for a proper API: [stablyai/orca#55425](https://github.com/stablyai/orca/issues/55425).)
- **It follows focus.** About 0.4 s after you settle on another workspace or chat tab, voice moves there. A
  sentence goes to the chat you were on when you started saying it, even if you click away mid-way. Once voice
  moves on, a reply still coming from the chat you left is dropped (it stays in that chat, unspoken).
- **A workspace with no chat** becomes the target all the same ("No chat open in … yet: speaking starts one"). The
  first thing you say there starts a Claude chat in it (`orca agent launch --surface chat --focus`, on the
  workspace's own host, paired servers included) and sends your words to it. Nothing starts until you speak.
- **Pin** (the panel switch, the *Voice chat: pin or unpin* command, or the *Target* setting) keeps voice on one
  chat wherever you go. Pinned voice never starts a chat and plays every reply.
- **Announce switch** set to `voice` says "Now talking to …" after a switch, once things are quiet.

## Navigation (experimental)

**Off by default.** Turn on *Navigation (experimental)* in Settings → Plugins → Voice chat. It is experimental
and needs a **decision server**: a model that picks one option from a list. Decision servers are listed in
*Navigation: decision servers*, one per line with its protocol (`jev`, or `openai-json` for an OpenAI-compatible
chat model), menu style (nested, or flat for one long list), options per menu and confirm threshold. Pick the
server and its model in the Voice panel, under Navigation. A single server from before this list is moved into it
on first run. While it is off, nothing of navigation runs: no navigation map is built, no decision server is
asked, the wake word is dictation like any other word, the Voice panel shows nothing of it, and the two
navigation keys (Ctrl+' and Ctrl+;) only answer "Navigation is off" (Orca's keybindings can't follow a
setting, so the keys stay bound).

With it on, say a navigation command in the same breath as talking to the agent and it is navigation, not a
message to the chat: "Orca, go to the snowstorm lite workspace". Voice says the answer ("Now in snowstorm
lite", "I couldn't find that") and the chat receives nothing.

- **Wake word.** A turn that starts with "Orca" (or an alias in *Navigation: wake words*), followed by a comma,
  a full stop, or a navigation word (go, open, show, switch, take, jump, focus, close, hide, toggle, back,
  forward, next, previous, find, bring, maximize, minimize, restore, select, pick, approve, allow, deny, answer), is
  navigation. A greeting before it ("Okay Orca, next tab") is fine. "Orca has a bug" and "Orca's plugin" are
  dictation.
- **"Orca." on its own** says "Yes?" and arms navigation for the next turn, for 8 seconds.
- **One-shot nav key, Ctrl+'** (Cmd+' on a Mac; "Voice chat: next turn is navigation"), arms the next turn too.
  In push to talk it also starts the turn, and the next press sends it. With voice mode off it opens the
  microphone for one navigation turn, with no chat.
- **Follow-ups.** For 6 seconds after a navigation answer has been spoken, a turn that starts with a navigation
  word ("Open appearance", "and now show the ports") is navigation too, with no wake word or key.
- **Command mode, Ctrl+;** (Cmd+; on a Mac; "Voice chat: command mode on or off"): every turn is navigation,
  with no wake word, and nothing goes to a chat, until Ctrl+; again or "Orca, stop". With voice mode on,
  **"Orca, start"** enters it too. The status bar says "Command mode" while it is on.
- **The Voice panel** gets a *Navigation (experimental)* section: type what you'd say ("Where to?", with a dry
  run that decides and does nothing), see where it went and the steps the decision model took, rebuild the
  map, and switch *Say where I landed* or navigation itself off.

### What it can reach

A navigation map of the live app (`src/nav/map.ts`), rebuilt in the background when workspaces, focus or tabs
change: workspaces (local and paired servers'), projects, the focused workspace's tabs, chats, Settings pages,
the app's views, Orca's palette commands, and an approval the focused chat is waiting on. The decision model
walks it one menu at a time; every menu fits the model's option budget ([docs/nav/NAVMAP-BUDGET.md](docs/nav/NAVMAP-BUDGET.md)).
Some requests are answered by the words, before the model: "go back", "go back twice", "go forward" (Orca's own
back/forward history when the host has `navigation.*`), exact names ("open activity"), "start a chat in X",
"collapse X", "change theme to dark", and the Voice panel's own controls ("Orca, mute speech", "pin to this chat",
"patience snappy"), which run in-process.

- **Confirm and undo.** Every action has a risk class (`src/nav/risk.ts`). Safe moves run at once. Undoable ones
  (toggles, tab moves, closing a tab) run and are journaled: "undo that" reverses the newest. Irreversible ones
  (approving or denying an agent, renames, other plugins' commands) ask first, "Confirm: approve …?", and the next
  turn answers it, with no wake word, within 8 seconds of the question being spoken: "yes", "confirm", "go ahead"
  or "no", "cancel". A pick the model is unsure of (below *Navigation: confirm below*) asks too.
- **Approvals by voice** need Orca's `agent.pendingPrompt` and `agent.respond`, and the `agent:respond` permission.
  The manifest does not ask for `agent:respond`: stock Orca does not know that permission and would refuse the whole
  plugin, and Orca has no optional permissions. So approvals by voice are off everywhere until Orca grants it
  optionally. Without them no answer is offered. "New chat in X" starts a chat (`agent.launch` with `kind: 'chat'`).
- **Stock Orca** (engines `>=1.4.248`): voice chat works. Navigation needs host API 1.11 (Orca 1.4.310 or later on
  the Orca Dev line); below it the setting stays off and the nav keys say "needs a newer Orca (host API 1.11)".
  Navigation's host calls newer than 1.4.248 are used only there, so they are not guarded at each call.
- **Already there**, **Say where I landed** (on by default: "Now in …"), and **opening a workspace with no chat**
  (just open, offer a chat, or start one) are settings.

Each turn logs `go "…" -> … (ms since asked: map, state, history, prompt, plan, act, saved)` and
`nav timing: N ms from end of speech to spoken answer (transcript, navigation, speech)`, and each gate decision
`nav-gate: nav|dictation (reason) "…"`, in `orca plugin logs voice-chat`. The design notes are in
[docs/nav/SPIKE.md](docs/nav/SPIKE.md).

## Settings

Everything is in Settings → Plugins → Voice chat. The Voice panel shows the ones you'd change mid-conversation
or that need a live list (voices, models, devices, servers); they're the same settings, and changes apply at
once.

| Setting | What it does |
|---|---|
| Voice servers | The servers to pick from, one per line: a URL, or `name = URL`. Required. |
| Voice server | The one picked in the panel (with none picked, or one no longer listed, the first listed). |
| Voice, Speech-to-text model | Picked in the panel from what the server offers; empty means the server's default. |
| Audio device, Output device | Part of the mic's / speaker's name (Linux: `pactl list short sources` / `sinks`); the panel lists them on Linux. Output empty means the mic's device if it has a speaker, else the system default. |
| Echo cancellation | Removes the reply leaking from speakers into the mic. Not needed with a headset. |
| Patience | How long the server waits before deciding you've finished. |
| Turn taking | Automatic, or push to talk. |
| Speaking while the agent works | Steer its running turn (default) or queue behind it. |
| Target | Follow focus, or pinned. |
| Announce switch | Silent, or say "Now talking to …". |
| Acknowledge, and four phrase lists | The short phrase after you finish. |
| Drop phantom words | Drops stray one- or two-word transcripts (see below). |
| Only respond to my voice, Voice profile | Ignore other people's speech. Set up in the Voice panel (see below); the profile id is stored here. |
| Orca CLI | Path to the `orca` CLI; empty to find it. |
| Navigation (experimental) | Off by default. Voice navigation (see above). |
| Navigation: wake words | What the transcriber may write for "Orca". |
| Navigation: decision protocol, server URL, model, extra request fields, timeout | The decision server. `jev`: `POST <URL>/decide`. `openai-json`: an OpenAI-compatible chat model. |
| Navigation: API key variable, API key file | For a server that needs a key (the plugin secret `apiKey` wins). |
| Navigation: options per step, shortcut slots, unsure threshold, confirm below | How the map is cut into questions and when to ask first. |
| Navigation: say where I landed, opening a workspace with no chat | What a move says and does. |
| Experimental: custom recording commands, recording commands, maximum recording length | Off by default. Record the mic by voice and send it to a URL (see below). |

## Only respond to my voice

In the Voice panel, open **Settings → Voice**: *Only respond to my voice* is at the bottom, under the voice and
patience pickers. It works when the voice server offers speaker verification (`GET /v1/capabilities` says so):

- **Record my voice** reads a few sentences aloud for about 30 s (Stop ends it early) and uploads the clip. The
  server says whether it was good, too short or noisy; only a good one is kept, as the profile.
- **Test my voice** records 3 s and checks it against the profile: green for a match, red otherwise, with the
  score. Test again as often as you like.
- **Only respond to my voice** turns the filter on. Other people's speech is then not transcribed or sent to the
  chat, and doesn't count as an interruption; *Ignored someone else* flashes when that happens.
- **Delete voice profile** removes it from the server too.

The recording is taken from the mic while voice is on, or from a mic opened just for the take while it's off.
Profiles are stored on the voice server. If the server doesn't offer the feature, the switch is greyed out with a
line saying so, and **Check again** asks the server afresh (it is also asked each time the panel opens and each
time voice connects).

## Recording commands (experimental)

Off by default. In a project you name, say **"<wake word> record"** and voice mode records the microphone until
you say **"<wake word> stop"**; the audio between the two phrases goes to a URL as a WAV. Made for humming or
whistling an idea into a DAW (a small HTTP listener that drops the file into Reaper, say) without leaving voice
mode.

Turn on **Experimental: custom recording commands** and add one line per project to **Experimental: recording
commands**:

```
Game Music Studio = reaper | http://127.0.0.1:8765/upload
Podcast = studio | https://rec.example/in | stop=studio that's a take
```

- **Project**: the Orca project's name (case ignored) or its id. Only the project of the workspace voice is
  aimed at counts (the followed or pinned chat's workspace); elsewhere the same words are ordinary speech.
- **Wake word**: the start phrase is `<wake word> record`. The stop phrase is `<wake word> stop` unless `stop=`
  names another.
- **URL**: gets a `multipart/form-data` POST with `file` (`<wake word>-<UTC time>.wav`, 24 kHz mono 16-bit),
  `project`, `wake_word` and `duration_seconds`. Any 2xx is success.
- **Maximum recording length** (default 120 s): the recording then stops by itself and is sent.

While recording, a short rising cue plays, the status bar shows **Recording…** and the Voice panel says what to
say to stop. Every turn heard meanwhile is dropped: nothing goes to the chat or to navigation, nothing is
acknowledged, a reply being read stops (the chat keeps it), and nothing is spoken. The mic keeps streaming to the
voice server so it can hear the stop phrase, push to talk included (to stop in push to talk, press the key, say
the stop phrase, press again). Afterwards a falling cue plays and the result is shown and said: "Sent 42 seconds
to Reaper", or why it failed. Turning voice off mid-recording sends what was recorded.

**How it's cut.** The plugin keeps its own copy of the mic, counted against the server's audio clock. The
recording starts where the server says the start phrase's turn ended (`audio_end_ms`) and ends where the stop
phrase's turn began (`audio_start_ms`). If the stop phrase came straight after humming with no pause, the server
hears one turn ending in it: then the cut is the last short pause in the second or so before the end, or about
0.45 s per word of the phrase before the end when there is none. Phrases are matched on the final transcript
only, the stop phrase as the end of a turn.

## Voice server protocol

The plugin speaks the OpenAI Realtime protocol to a server in an *external agent* mode (`?agent=external`): the
server does turn detection, transcription and speech, and the client supplies the reply text. Extensions it
relies on:

| Direction | Event | Meaning |
|---|---|---|
| client → server | `external.reply.delta {item_id, delta}` / `external.reply.done {item_id}` | reply text to speak for a user turn |
| server → client | `external.turn.cancelled {item_id}` | the user kept talking; a fuller transcript follows |
| server → client | `external.reply.interrupted {item_id, heard}` | the user cut in |

Speaker verification, when the server offers it: `POST /v1/speaker/profiles` (multipart `clip`, 16 kHz mono WAV),
`GET` / `DELETE /v1/speaker/profiles/{id}`, `POST /v1/speaker/verify` (multipart `profile_id` and `clip`), and
`session.update` with `speaker_filter: {profile_id, enabled}`. The server reports `input_audio_buffer.speaker_rejected
{score}` for each segment it drops as someone else's.

Also used: `GET /v1/audio/voices` and `GET /v1/audio/transcription-models` (both optional, for the pickers),
`session.update` with `audio.input.transcription.model` to pick a model per connection (`session.created` /
`session.updated` say which is in use), `POST /v1/audio/speech` (acknowledgements and Replay) and
`POST /v1/audio/transcriptions` (fallback live text). Patience is `?patience=snappy|normal|patient`; push to talk
is `?turn_detection=none` plus `input_audio_buffer.commit`.

### Who cleans up text for speech

- **The plugin** handles document structure, which only it knows is an agent's markdown: code blocks, tables,
  links, URLs, paths, heading / list / quote markers, emphasis markers, and the `---` cut (`src/speech.ts`).
- **The voice server** handles how plain text is said: symbols, emoji, ellipses, numbers, units and
  abbreviations, per TTS engine, since engines differ.

## Dropped transcripts

Two kinds of transcript never reach the chat; each drop is logged (`orca plugin logs local.voice-chat`) as
`transcript dropped: <reason>: "<text>"`:

- **Phantom words:** at most 2 words (or under 12 characters) from speech shorter than 1.5 s whose loudest
  100 ms was below -38 dBFS; while a reply is playing, also anything under 0.5 s. A clear "yes", "no" or "stop"
  is kept, push to talk is never filtered, and *Drop phantom words* turns it off.
- **Repeats:** the same text as the last turn sent within 30 s. A transcript that repeats the last turn and goes
  on sends only the new words.

The thresholds are constants at the top of `src/turnfilter.ts`.

## Echo cancellation

With speakers instead of a headset, the reply leaks back into the mic and the server hears it as you talking.
WebRTC's AEC3 (`@ai-ecoverse/wasm-webrtc-audio-processing`, wasm, about 2% of a core) removes it from the mic
before it's sent. The wasm package is vendored in `vendor/` because Orca installs a plugin from its files with no
npm step; after changing its version run `npm install && npm run vendor`. On Linux, a mic that is already a
PipeWire / PulseAudio echo-cancel source turns AEC3 off, so the echo isn't cancelled twice.

While voice is on, the plugin log gets a `diag:` line every 30 s: AEC3's delay estimate and its own (conservative)
ERLE, the reduction actually measured over that stretch's playback (`cut=27.3dB/12s`; `LOW` under 10 dB), and
counts of speech starts, committed turns and failed transcriptions, split by whether a reply was playing.

To study the canceller offline, `touch ~/.cache/orca-voice-chat/aec-dump`: while that file exists, sessions record
three aligned 16 kHz WAVs (mic, reference, cleaned mic) under `~/.cache/orca-voice-chat/aec-dumps/<time>/`, up to
ten minutes. `node scripts/aec-analyze.mjs <dir>` reports, per reply, the real echo delay, its strength and how
much was removed.

## Known limitations

- **Replies are spoken only once the agent's turn ends** when it used tools on the way: `orca agent read` doesn't
  return a running turn's text yet ([stablyai/orca#66212](https://github.com/stablyai/orca/issues/66212)).
- **The front tab** comes from Orca's private storage (see above), and only for the desktop app on this machine.
- **Device lists** in the panel are Linux-only; elsewhere, type part of the device name in the settings.

## Development

```
orca plugin dev load . --approve <fingerprint>   # Orca prints the fingerprint and what it grants
orca plugin test .
orca plugin dev reload .
```

Navigation's code is in `src/nav/` (`index.ts` is its entry; `src/navigation.ts` wires it into voice turns).
Its specs and evaluation are offline scripts in `eval/`:

```
npm run nav:specs                                   # the map, budget, blocks, confirm and undo, history, exact names
npm run nav:eval -- --url http://decision-host:8094/v1 --model Qwen4-35B-A3B-Decision   # the 1.11 fixture
node --experimental-strip-types eval/confirm-undo.ts --url http://decision-host:8094/v1  # scripted confirm/undo turns
orca plugin dev request . nav.go --data '{"utterance":"open settings","dryRun":true}'      # one typed turn (Navigation on)
```

Types come from `orca plugin types .` (written to `.orca/`, not committed). The native audio helper is built from
`sidecar/` by `scripts/build-sidecar.sh`; Linux can try it with `ORCA_VOICE_AUDIO_BACKEND=cpal` in Orca's
environment.
