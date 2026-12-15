# Echo Speak

Read the open note, or the selection, aloud through a speech server you control.
It speaks any server that implements the OpenAI-compatible
`POST {base_url}/audio/speech` endpoint: a local model on your own machine, or a
remote endpoint behind a tunnel with a bearer token.

Echo Speak is designed for long notes. It splits the text into sentence-sized
chunks, plays them back-to-back, and pre-fetches the next chunk while the current
one is still speaking, so a long note starts talking in about a second instead
of after the whole thing is synthesised.

## Features

- Ribbon button and palette commands: read the note, the selection, or from the
  cursor to the end.
- Highlights the chunk being spoken without touching your selection or caret.
  Works in edit mode, live preview and reading mode.
- Floating player at the bottom of the window: play/pause, stop, a progress track
  you can click to seek, and an `n/m` chunk counter. On mobile it sits above
  Obsidian's toolbar and the Android navigation bar.
- Two connection modes: **Remote** for an endpoint URL plus bearer token, and
  **Local** for a llama.cpp Qwen3-TTS server that takes a voice reference clip.
- Runs on desktop and mobile. Local mode needs a desktop file system, so mobile
  always uses Remote.

## Requirements

A speech server that answers `POST {base}/audio/speech` with audio bytes. Any of
these work:

- Kokoro-FastAPI or another OpenAI-compatible TTS server, locally or hosted.
- llama.cpp's `llama-server` running Qwen3-TTS in Base (cloning) mode.
- A hosted provider behind a proxy you control, if it speaks the same wire.

## Setup

Open **Settings → Echo Speak**.

### Remote

1. Set **Where the voice runs** to **Remote**.
2. Set **Remote server URL** to your endpoint including its version path, for
   example `https://tts.example.com/v1`.
3. Paste the **Access token** your endpoint expects. It is sent as
   `Authorization: Bearer <token>`.

Any reverse proxy in front of the server should require that token, or your
speech server is open to anyone who finds the URL.

### Local

1. Set **Where the voice runs** to **Local**.
2. Set **Local server URL**, usually `http://127.0.0.1:8091/v1` for a llama.cpp
   Qwen3-TTS server.
3. Point **Reference audio** at a 3 to 5 second WAV, 24 kHz mono float
   (`pcm_f32le`), and type the exact words spoken in it into **Reference
   transcript**. Both are sent with every request so the server can clone the
   voice. References longer than about 6 seconds slow generation below realtime.

### Both

- **Speed** defaults to 1.05. Remote mode asks the server to apply it; local mode
  applies it during playback, so it is never applied twice.
- **Chunk size** defaults to 280 characters, which fits a 1024-token context with
  the reference clip included. Raise it only if your server has a larger context.
- **Long-note limit** caps how much of a very long note is read in one go.

## Privacy

- Note text goes only to the server URL you configure. There is no telemetry and
  no analytics.
- The access token is stored in this plugin's `data.json` inside your vault's
  `.obsidian` folder, which is not part of your notes.
- Nothing leaves your machine unless you point the plugin at a remote endpoint.
- Local mode reads one file, the reference clip path you choose, and nothing else.

## Design notes

- Highlighting uses the CSS Custom Highlight API and CodeMirror's document
  positions, so it never calls `setSelection`.
- Chunks are built on paragraph and heading boundaries; oversized paragraphs are
  split at sentences.
- One chunk is pre-fetched, never two, so a single-GPU server is never asked for
  two generations at once.

## Development

The plugin is plain CommonJS in `main.js`; there is no build step. `data.json` is
runtime state and is deliberately not committed.

## License

MIT. See [LICENSE](./LICENSE).
