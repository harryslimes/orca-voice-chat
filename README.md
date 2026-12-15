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

### Voice commands

A turn that starts with the command word (*Orca* by default; "Hey Orca, …" works too) is handled by the plugin,
not sent to the chat. It answers in a short spoken line.

| Say | What happens |
|---|---|
| "Orca, new chat" / "new chat with Sonnet on high" / "new Opus chat" | A new chat in the same workspace, on that model and effort; voice moves to it |
| "Orca, switch to Haiku" / "use Qwen 4 on high" | Claude chats switch in place (`/model`, then `/effort`), and so do Pi chats with the voice-switch extension (below). Other agents, and a model from another agent, get a new chat on it |
| "Orca, effort high" / "thinking off" | In place in Claude chats (`/effort`) and Pi chats with the extension. Otherwise a new chat on the model voice started it on |
| "Orca, compact", "clear", "context", "cost", "security review" | Sent to Claude chats as `/compact` and so on, on its own. *Clear* asks "yes or no?" first |
| "Orca, run *name* …" | Any chat command by name, with the rest as its arguments |
| "Orca, help" | The list, spoken |

- **Models** are matched against `orca agent models`, so whatever the agent lists works, local models included:
  "Splash Qwen eight", "Ijah Swift", "Sonnet five point five". When a name fits several, it asks which; when the
  same model runs on two local servers, it takes the one that is up.
- **Local models:** before switching to or starting a Pi chat on a model whose provider in `~/.pi/agent/models.json`
  is on this machine, it checks the server answers, and says so if it doesn't.
- **Pi in place:** Pi chats don't take `/model`, so copy `pi-extension/voice-switch.ts` to `~/.pi/agent/extensions/`.
  It adds `/voice-model <provider>/<id> [level]` and `/voice-thinking <level>`, which Pi runs before the model sees
  anything, as Orca's own model picker does. Pi loads it when a chat starts: chats already open need reopening.
  Without it, a Pi model or effort change starts a new chat.
- **Effort levels** are the model's own: "max" means its highest; a level it lacks is said back with the ones it has.
- Other chat commands ("compact", "clear" and so on) go to Claude chats only: Pi would pass them to the model as text.
- Turn it off with the *Voice commands* setting, or change the word with *Command word*.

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

Types come from `orca plugin types .` (written to `.orca/`, not committed). The native audio helper is built from
`sidecar/` by `scripts/build-sidecar.sh`; Linux can try it with `ORCA_VOICE_AUDIO_BACKEND=cpal` in Orca's
environment.
