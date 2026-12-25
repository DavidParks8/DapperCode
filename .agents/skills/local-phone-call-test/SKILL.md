---
name: local-phone-call-test
description: Run a repeatable, deterministic, fully isolated local SIP phone call with the AI ("talk about whatever the user wants") that records synchronized audio WAVs and a structured transcript/report bundle for analysis and iterative voice/dialogue improvement.
user-invocable: true
---

# Local Phone Call Test & Analysis

Use this skill to run repeatable, deterministic live phone calls against the local DapperCode voice
pipeline (real `dappercode-bridge`, real SIP/RTP, real local STT/LLM/TTS, and local `baresip`
CoreAudio mic/speakers) without touching the user's running broker, `~/.baresip`, or `config.json`.
Every run produces synchronized audio recordings and a structured transcript/timing report ready to
feed back to an agent for root-cause analysis and improvement.

## Prerequisites

- `baresip` installed (`brew install baresip`)
- `llama.cpp` v0.8.0+ (`brew install llama.cpp`) — the runner automatically starts an isolated
  `llama serve -hf LiquidAI/LFM3-Audio-2B-GGUF:Q8_0` server for native `/v1/realtime` streaming
  speech-to-speech + tool calling (no Python or Ollama needed by default)
- `dappercode-bridge` built once (or pass `--build`):

```bash
pnpm run cargo build --locked --release --manifest-path services/rust-bridge/Cargo.toml
```

## 1. Run a Recorded Local Test Call

From the repository root:

```bash
pnpm run phone:test-call
```

Or invoke the script directly with custom options:

```bash
node .agents/skills/local-phone-call-test/scripts/run-call.mjs \
  --out /tmp/dappercode-phone-tests/my-run
```

By default, the runner:

1. Uses the default realtime speech-to-speech model:
   `LiquidAI/LFM3-Audio-2B-GGUF:Q8_0` (`voice=female`) over local `llama.cpp` `/v1/realtime`
   WebSocket with native tool calling, while picking up `userDisplayName` from desktop
   `config.json`. Pass
   `--use-saved-voice` to inherit saved voice settings from `config.json`, or use CLI flags
   to override any field.
2. Auto-starts a managed, isolated `llama serve` instance on an ephemeral loopback port (or reuses
   an already-running server on `http://127.0.0.1:8000/v1`), logs to `llama-server.log`, and
   terminates cleanly when the call ends. Pass `--no-start-llama` to disable auto-start.
3. Starts an isolated `baresip` instance, an embedded transparent SIP/RTP recording proxy, and an
   isolated production `dappercode-bridge` on ephemeral loopback ports with random ephemeral
   credentials.
4. Triggers `start_phone_call` deterministically through a minimal ACP driver (`acp-call-driver.mjs`)
   with a relaxed, listener-led objective and opening guidance ("Hey! What's on your mind?"),
   then auto-approves the local test call modal on the bridge WebSocket—no phone or manual
   approval needed.
5. Streams live status changes and transcript turns to the terminal. During the call:
   - Speak into your Mac microphone and listen on your speakers. For clean local speakerphone
     tests, use headphones or moderate speaker volume—macOS `baresip` `coreaudio` has no built-in
     acoustic echo cancellation (AEC) module.
   - Type any line + Enter in the terminal to send a private `steer_phone_call` instruction mid-call.
   - Type `/hangup` (or press `Ctrl+C`) to hang up cleanly and flush all artifacts.

### Useful Overrides

| Flag | Purpose |
| --- | --- |
| `--out <dir>` | Output folder for recordings and transcript (never inside the repo) |
| `--objective <text>` | Override the call objective |
| `--first-message <text>` | Override the opening spoken turn guidance |
| `--context <text>` | Add background context for scenario testing |
| `--callee-name <name>` | Override the recipient label in transcripts |
| `--use-saved-voice` | Use saved voice settings from desktop `config.json` instead of LFM3-Audio defaults |
| `--no-start-llama` | Do not auto-start `llama serve` (require an already-running server) |
| `--stt-base-url` / `--stt-model` | Override STT endpoint or model |
| `--llm-base-url` / `--llm-model` | Override LLM endpoint or model |
| `--tts-base-url` / `--tts-model` / `--tts-voice` | Override TTS endpoint, model, or voice |
| `--answer-delay <sec>` | Override `baresip` auto-answer delay (default: `1`) |
| `--max-duration <sec>` | Automatic hang-up deadline in seconds (default: `900`) |
| `--build` | Build release `dappercode-bridge` automatically if missing |

## 2. Recorded Artifacts

Each run writes a self-contained bundle to the output directory (default
`/tmp/dappercode-phone-tests/call-<timestamp>-<hex>/`):

| File | Contents |
| --- | --- |
| `transcript.md` | Analysis-ready Markdown report: metadata, models, phase timings, audio stats, chronological transcript, steers, and errors |
| `transcript.json` | Machine-readable bundle with `metadata`, `timings`, `audio`, `transcript`, `steers`, and raw `callReport` from `get_phone_call` |
| `events.jsonl` | Timestamped JSON Lines of every bridge UI surface event, transcript arrival, steer, and SIP/RTP event |
| `mixed.wav` | Mono 8 kHz PCM16 mix of AI + User (time-aligned) |
| `stereo.wav` | Stereo 8 kHz PCM16 (Left = AI, Right = User) for inspecting barge-in, echo, and turn gaps |
| `ai.wav` / `user.wav` | Separate mono 8 kHz PCM16 tracks for independent ASR or listening checks |
| `bridge.log` / `baresip.log` / `llama-server.log` | Raw process logs for transport or model debugging (`llama-server.log` when auto-started) |

## 3. Analyze a Recorded Call for Improvements

When the user hands you a call bundle directory (or asks you to analyze the latest run):

1. Read `transcript.md` and `transcript.json` first, then inspect `events.jsonl` for publication
   times, barge-in interruptions (`[interrupted]`), hold transitions, and errors. If a recording
   ended before the reports were written, use `transcript.line` events and the WAVs.
2. Check audio health from `transcript.json` (`audio.tracks.ai` and `audio.tracks.user`):
   - Very low `user` RMS / `nonSilentRatio` suggests microphone gain or CoreAudio input issues.
   - High `clippedSamples` indicates PCMU headroom clipping (`services/rust-bridge/src/phone_call/audio.rs`).
   - Listen to both `user.wav` and `ai.wav` or transcribe them independently **offline**. Compare
     the words actually spoken on each side with the report. Check missing endings, repetition,
     unexpected filler and which speaker a correction refers to.
   - Measure response gaps on the synchronized tracks from the end of recipient speech to the
     first audible assistant syllable. Align WAV time zero with `rtp.started`, not process start.
3. Map concrete failure modes back to the owning layer:
   - Under `services/rust-bridge/src/phone_call/realtime/`: `lfm3_strategy.rs` (provider session),
     `lfm3_response.rs` (native drafts, selected statements and streamed reactions),
     `lfm3_audio.rs` (model instructions, ASR and output encoding), `harness.rs`, `turn_runner.rs`
     and `recipient.rs` (turn timing, recognition, corrections and interruption), `farewell.rs`
     and `tools/` (closing and actions).
   - Under `services/rust-bridge/src/phone_call/`: `audio.rs` (VAD, echo and PCMU), `sip.rs`
     (signaling and RTP pacing), `mod.rs` and `voice.rs` (shared logic and separate
     transcription/dialogue/synthesis pipeline).
4. Add a regression test and replay the recorded inputs with the same objective and opening.
   Use `local-e2e-validation` for isolated loopback replays, not a live microphone. Also try
   an unfamiliar topic. Correct a detail, then ask about it several turns later. Compare news
   about the listener with news about someone else. If their sister is moving, who is excited
   and who will miss whom? Request "more feeling" after both happy and sad news, then ask for
   a demonstration. Check what the voice conveys, not just keywords or a wider pitch range.

## Learnings

- Realtime text can run a sentence ahead of speech, and the first model audio chunk may contain
  only room tone. A transcript can show two opening questions while only one made it to RTP.
  Provider first-audio latency and transcript timestamps are **not** the listener's response gap.
- LFM3 can also **say extra words** absent from the text. For repeated speech, compare the
  native 24 kHz draft, any separately rendered reaction and the 8 kHz audio received over RTP
  before blaming packet replay. Ask for `stream: true` on `/v1/audio/speech`; otherwise the
  local provider can buffer the whole statement.
- A different word in offline recognition isn't proof of packet loss. For ambiguous speech,
  apply the 24-to-8 kHz FIR, lead-in trimming, half-amplitude headroom and mu-law round trip to
  the actual playback source. Check that the resulting samples appear once in `ai.wav`. For a
  clipped two-part answer, check that neither part played before the replacement.
- For choppy speech, align individual 20 ms frames. If they all arrive in order but there is
  extra silence and a new RTP marker mid-word, the playback queue ran dry. Compare chunk
  arrival times to the RTP clock. Try delaying the second chunk by 160 ms after just 60 ms of
  speech, and check for uninterrupted audio as well as a prompt start on fast streams.
- If a reply makes no sense, check what the recognizer heard before blaming the prompt. LFM3 can
  recognize "Do you work for NPR?" perfectly, then misinterpret the same audio and search for it.
  Replies should be grounded in the transcript. Text-only output turns nearly every turn into a
  tool call, so ask for text **and** audio even when only the text will be used.
- Microphone echo can be louder than what was sent (1.8 times, 460 ms later, on a MacBook). To
  see what the recognizer should have heard, compare `user.wav` before and after cancelling
  `ai.wav`. Replay speech over a loud echo, not just in the gaps between replies.
- If the first call fails with `404 Not Found`, look for missing modules in `baresip.log`.
  The runner repairs a saved `module_path` left behind by a Homebrew upgrade.
- For a slow greeting, time **all** local speech requests against the first realtime reply.
  Even unplayed search phrases compete for model slots. Verify the greeting finishes before
  the first filler synthesis starts, and that the phrases are still prepared once per call.
- For a misheard short request, compare the 8 kHz caller track with the 16 kHz ASR input.
  Align the caller's first 100 ms with the even samples of the recognition WAV. A correct
  answer can hide a lost first word when a reply starts near the end of the 700 ms echo guard.
  Replay the same speech at different 20 ms offsets: linear interpolation can lose consonants
  even when no packets are missing. Check "Please end the call" against "Please don't end the
  call" and "Please send the card" rather than accepting ambiguous transcripts as commands.
- For a missing turn, trace `response.create`, `response.cancel` and `response.done` in order.
  Even `response.created` can arrive after cancellation. Delay the old terminal event past
  1.5 seconds and verify the next reply is spoken exactly once. Withhold it entirely to check
  both explicit failure and a listener-requested hang-up during the wait.

## Self-Test

After editing any script in this skill, run:

```bash
node --test .agents/skills/local-phone-call-test/scripts/test.mjs
```
