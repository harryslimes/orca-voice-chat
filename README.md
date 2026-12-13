# Voice chat for Orca

Talk to an Orca chat through a headset and hear its replies. The chat's own agent (Claude, Codex, …)
writes the answers; a voice server does the listening and speaking.

- **Ctrl+Shift+Space** switches voice mode on and off (with push to talk: talk, then press again to send).
  Ctrl+Alt+V also switches it on and off.
- Voice mode talks to the chat tab in front in the focused workspace (or, when that can't be told, its most
  recently active chat); the status bar shows which. Orca gives plugins no event for tab switches, so the plugin
  reads the desktop app's saved active tab from its profile database (read-only, once a second); switching tabs
  retargets like switching workspaces, and a reply still coming from the tab you left is dropped. This is Orca's
  private storage: if it can't be read, voice falls back to the most recently active chat.
  It follows focus: the moment you leave a workspace its chat stops being the target, and about 0.4 s
  after you settle on another, the target moves to that workspace's newest chat. A sentence you start
  while focus is still settling waits for it and goes to the settled chat. A sentence goes to the chat
  you were on when you started saying it, even if you click away mid-way. Once the target moves to
  another chat, a reply still coming from the one you left is dropped (it stays in that chat, unspoken),
  even one half-said; pinned, replies always play. With *Announce switch* set to `voice`, "Now talking to …" is said once things
  are quiet (never over a reply); by default it is silent and only the status bar and panel change. A workspace with no chat becomes the target
  all the same ("No chat open in … yet: speaking starts one"): the first thing you say there starts a Claude chat
  in it (`orca agent launch --surface chat --focus`, on the workspace's own host, paired servers included), opens
  it in the app, and sends your words to it. Nothing starts until you speak, so passing through costs nothing. If
  you typed into an empty chat tab in the meantime, that chat is used instead. Pinned mode never starts one:
  starting voice pinned in a workspace with no chat says so.
- **Pin** (the panel's switch, the *Voice chat: pin or unpin* command, or the *Target* setting) keeps
  voice on one chat wherever you go; the status bar shows `pinned`.
- Your words go into the chat as your message. While the agent is still working, they steer its turn.
- Replies are read aloud a paragraph at a time. Code, tables, links and long paths are skipped. An agent can
  put details after a line containing only `---`: only the part above it is spoken.
- A short acknowledgement plays as soon as you finish ("On it", "Good question, one sec", …), picked to fit a
  question, a request or a closing remark. Phrases are editable and recorded once per voice, then cached in
  `~/.cache/orca-voice-chat`.
- **Replay last reply** in the panel says the target chat's newest reply aloud, from its text (the part above
  `---`), so a reply that was never spoken can be heard too; press it again to stop. It is synthesised a few
  sentences at a time through `/v1/audio/speech`. The mic isn't sent while it plays, so its echo can't start a turn.
- The **Voice** sidebar panel: start/stop, patience, push to talk, voice model then voice and the speech-to-text model (all applied live; the lists reload when the server URL changes), and
  what the server heard, live as you speak.

## Setup

1. **Run a voice server.** The plugin only speaks to one; it does not ship one. The server is the separate
   voice-harness project (any server implementing the protocol under *Voice server* below works). Note its
   realtime URL, e.g. `wss://voice.example:8770/v1/realtime`.
2. **Install** the plugin in Orca (Settings, Plugins; or `orca plugin dev load . --approve <fingerprint>` from a
   checkout, see *Development*). It needs Linux with PipeWire, see *Requirements*.
3. **Set the server URL.** Until you do, the **Voice** panel shows a setup card in place of the pickers: type the
   URL and press **Test connection**, which saves it and reports "Connected, N voices" or the error. The same
   setting is *Voice server* in the plugin settings, and the panel has a small **Test** button beside the server
   line later. Switching voice on with no URL set does nothing but say where to set it.
   To switch between several servers, list them in *Voice servers* (one per line, a URL or `name = URL`); the
   panel's Server section then has a picker, and switching moves a running session to the new server without
   stopping it.
4. **Choose devices.** On Linux, the panel's Settings section has Microphone and Speaker pickers listing what
   PipeWire has (Refresh devices after plugging something in). They set *Audio device* and *Output device*, which
   can also be typed: any part of a PipeWire name (`pactl list short sources` / `sinks`). Output device empty means
   the mic's device if it has a speaker, else the system default. A change applies at once, mid-session; the panel
   shows the mic and speaker in use. On macOS and Windows, type a part of the device's name.
5. **Pick a voice and a speech-to-text model** in the panel, once the lists have loaded. Both default to
   "the server's default" (empty setting: nothing is sent and the server chooses).
6. Press **Ctrl+Shift+Space** (or Start in the panel) in a workspace. If it has no chat, the first thing you say starts one.

## Voice server

The plugin speaks the OpenAI Realtime protocol to a server running in an *external agent* mode
(`?agent=external`): the server does turn detection, transcription and speech, and the client supplies the
reply text. Extensions it relies on:

| Direction | Event | Meaning |
|---|---|---|
| client → server | `external.reply.delta {item_id, delta}` / `external.reply.done {item_id}` | reply text to speak for a user turn |
| server → client | `external.turn.cancelled {item_id}` | the user kept talking; a fuller transcript follows |
| server → client | `external.reply.interrupted {item_id, heard}` | the user cut in |

Also used: `GET /v1/audio/voices` and `GET /v1/audio/transcription-models` (both optional, for the pickers; a server without the second
just shows no speech-to-text choice), `session.update` with `audio.input.transcription.model` to pick one per connection (the
server's `session.created` / `session.updated` say which is in use; `unknown_transcription_model` and `transcription_model_failed`
errors are logged and shown in the panel, not retried), `POST /v1/audio/speech` (acknowledgements) and
`POST /v1/audio/transcriptions` (fallback live text). Patience is `?patience=snappy|normal|patient`; push to
talk is `?turn_detection=none` plus `input_audio_buffer.commit`.

## Settings

Voice server URL (required, no default), target (follow focus or pinned), announce switch (off or spoken), voice, speech-to-text model (`sttModel`; empty for the server's default), audio device (part of the mic's PipeWire name, e.g. a headset; empty for the system default), output device (part
of the speaker's name, e.g. `hdmi`, when it isn't the mic's device), echo cancellation, patience, turn taking, speaking while the agent works (`whenBusy`: steer its running turn, the default, or queue behind it),
acknowledgements (on/off and four phrase lists), drop phantom words (`dropPhantomTurns`, on by default), and the path to the `orca` CLI.

### Dropped transcripts

Two kinds of transcript never reach the chat, and each drop is logged (`orca plugin logs local.voice-chat`) as
`transcript dropped: <reason>: "<text>"` with the numbers it was judged on:

- **Phantom words**: at most 2 words (or under 12 characters) from speech shorter than 1.5 s whose loudest 100 ms
  was below -38 dBFS; while a reply is playing, also anything under 0.5 s however loud. A clear "yes", "no" or
  "stop" is kept. Push to talk is never filtered. Off with *Drop phantom words*.
- **Repeats**: the same text as the last turn sent (ignoring case and punctuation) within 30 s. A transcript that
  repeats the last turn and goes on is a re-transcribed continuation: only the new words are sent.

The thresholds are constants at the top of `src/turnfilter.ts`.

## Echo cancellation

With speakers instead of a headset, the reply leaks back into the mic and the server hears it as you
talking. WebRTC's AEC3 (`@ai-ecoverse/wasm-webrtc-audio-processing`, wasm, ~2% of a core) removes it from
the mic before it is sent. The wasm package is vendored in `vendor/` because Orca installs a plugin from its
files with no npm step; after changing its version run `npm install && npm run vendor`. On Linux, a mic that is
already a PipeWire/PulseAudio echo-cancel source turns AEC3 off, so the echo isn't cancelled twice. While voice mode is
on, the plugin log gets a `diag:` line every 30 s: AEC3's delay estimate and ERLE (its own, conservative, estimate), the reduction actually measured over that stretch's playback (`cut=27.3dB/12s`, mic against cleaned mic; `LOW` under 10 dB), and how many speech starts,
committed turns and failed transcriptions there were, and how many of each came while a reply was playing.

To study the canceller offline, `touch ~/.cache/orca-voice-chat/aec-dump`: while that file exists (checked
every 30 s) the session records what AEC3 sees as three aligned 16 kHz WAVs (mic, the reference beside it,
the cleaned mic) under `~/.cache/orca-voice-chat/aec-dumps/<time>/`, up to ten minutes. Remove the file to
stop. `node scripts/aec-analyze.mjs <dir>` then gives, per reply, where the echo really sits against the
reference (cross-correlation), how strong it is, and how much the canceller removed.

## Requirements

- Linux with PipeWire (`pw-cat`, `pactl`); macOS and Windows use the bundled native audio helper
  (`bin/<os>-<arch>/orca-voice-audio`, built from `sidecar/` by `scripts/build-sidecar.sh`), which Linux can
  try too with `ORCA_VOICE_AUDIO_BACKEND=cpal` in Orca's environment.
- Orca 1.4.248 or later, with plugins on. The plugin runs as a trusted worker: it uses the `orca` CLI
  (`agent list/send/read/launch`, `worktree show`) to reach and start chats.

## Development

```
orca plugin dev load . --approve <fingerprint>   # Orca prints the fingerprint and what it grants
orca plugin test .
orca plugin dev reload .
```

Types come from `orca plugin types .` (written to `.orca/`, not committed).
