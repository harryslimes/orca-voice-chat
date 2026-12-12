# Voice chat for Orca

Talk to an Orca chat through a headset and hear its replies. The chat's own agent (Claude, Codex, …)
writes the answers; a voice server does the listening and speaking.

- **Ctrl+Shift+Space** switches voice mode on and off (with push to talk: talk, then press again to send).
  Ctrl+Alt+V also switches it on and off.
- Voice mode talks to the most recently active chat in the focused workspace; the status bar shows which.
- Your words go into the chat as your message. While the agent is still working, they steer its turn.
- Replies are read aloud a paragraph at a time. Code, tables, links and long paths are skipped. An agent can
  put details after a line containing only `---`: only the part above it is spoken.
- A short acknowledgement plays as soon as you finish ("On it", "Good question, one sec", …), picked to fit a
  question, a request or a closing remark. Phrases are editable and recorded once per voice, then cached in
  `~/.cache/orca-voice-chat`.
- The **Voice** sidebar panel: start/stop, patience, push to talk, voice model then voice (applied live), and
  what the server heard, live as you speak.

## Voice server

The plugin speaks the OpenAI Realtime protocol to a server running in an *external agent* mode
(`?agent=external`): the server does turn detection, transcription and speech, and the client supplies the
reply text. Extensions it relies on:

| Direction | Event | Meaning |
|---|---|---|
| client → server | `external.reply.delta {item_id, delta}` / `external.reply.done {item_id}` | reply text to speak for a user turn |
| server → client | `external.turn.cancelled {item_id}` | the user kept talking; a fuller transcript follows |
| server → client | `external.reply.interrupted {item_id, heard}` | the user cut in |

Also used: `GET /v1/audio/voices` (optional, for the picker), `POST /v1/audio/speech` (acknowledgements) and
`POST /v1/audio/transcriptions` (fallback live text). Patience is `?patience=snappy|normal|patient`; push to
talk is `?turn_detection=none` plus `input_audio_buffer.commit`.

## Settings

Voice server URL, voice, audio device (part of the PipeWire name, e.g. a headset), patience, turn taking,
acknowledgements (on/off and four phrase lists), and the path to the `orca` CLI.

## Requirements

- Linux with PipeWire (`pw-cat`, `pactl`). macOS and Windows audio are not supported yet.
- Orca 1.4.248 or later, with plugins on. The plugin runs as a trusted worker: it uses the `orca` CLI
  (`agent list/send/read`) to reach chats.

## Development

```
orca plugin dev load . --approve <fingerprint>   # Orca prints the fingerprint and what it grants
orca plugin test .
orca plugin dev reload .
```

Types come from `orca plugin types .` (written to `.orca/`, not committed).
