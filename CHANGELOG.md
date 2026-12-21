# Changelog

All notable DapperCode changes are documented here.

## 0.1.0 - Unreleased

### Added

- Added DapperCode Inference Link, a separate Go client that embeds Tailscale's userspace `tsnet`
  node, exposes a bounded inference-only API on loopback, and forwards to one configured tailnet
  Agentgateway endpoint without installing a system VPN or changing host routes.
- Enforced strict Go quality gates for Inference Link, including 80% minimum statement coverage per
  package, 80% minimum branch coverage in Linux CI, and a maximum cyclomatic complexity of 10.
- On-device (local) inference gains the **Nanbeige4.3** family (**Nanbeige4.3 3B** in **Q4_K_M**,
  **Q6_K**, and **Q8_0**): pinned public GGUFs from `Nanbeige/Nanbeige4.3-3B-GGUF` at revision
  `fe50591c889c2beeb957f0bc39a9bec23783846f` (Apache-2.0; BF16 sibling excluded) with looped-layer
  full-attention KV memory admission (`22 × 2 = 44` logical KV layers → `kvBytesPerToken` 180,224,
  `stateCacheBytes` 0, 384 MiB working reserve, up to 524,288-token context, 8 GiB RAM-class floor
  for Q4_K_M and 12 GiB for Q6_K/Q8_0), fast non-thinking mode, measured `reminder` research
  guidance, and native tool-response turn boundaries without synthetic assistant turns.
- On-device (local) inference gains **Qwen3.5 4B Q4_K_M** in the Qwen3.5 family: a pinned public
  GGUF (`ggml-org/Qwen3.5-4B-GGUF`, revision `8d43d974efc48399cb58957ad49c8b26bf5a109c`, SHA-256
  `217002fa8008ef4fc6d548353a3aebef055a96e6ff8e0e2c0953ef8254a89c14`, 3,032,091,584 bytes,
  Apache-2.0) with hybrid-attention memory admission (`kvBytesPerToken` 32,768, 128 MiB prompt-state
  budget, 384 MiB working reserve, ~4.1 GB at the 4,096-token minimum context, 8 GiB RAM-class
  floor, up to 262,144-token context). Vision (`mmproj`), draft-head (`mtp`), and BF16 siblings are
  not offered; no arbitrary model import.

### Fixed

- The model picker's Close button no longer sits in the rounded bottom corner of the phone screen
  where it was visually clipped: it is centred in the sheet footer, sized to a full 44pt target, and
  every sheet now keeps a corner clearance below its content even on devices that report no bottom
  safe-area inset. Sheet content also respects left/right insets in landscape.
- The bottom sheet's drag handle is now a full 44pt touch target instead of the stock 24pt, so a
  drag aimed at the handle drags the sheet rather than scrolling the list underneath it.
- Renaming a session from the chat header works again. The title was wrapped in a press target that
  also had to host a horizontally scrolling view, so the tap was swallowed and nothing happened.
  The title is now a plain drag-to-scroll surface that reveals a long session name in full, and a
  dedicated pencil button beside it opens the rename form.
- Long-pressing an AI response now opens it for real text selection instead of doing nothing useful.
  React Native's `selectable` text only offers a menu whose one action copies the whole block, so the
  response is now handed to a read-only text field where a range can actually be selected, and the
  same view is reachable from a select-text button beside Copy.
- Sub-agent cards now open a known child chat while it is running, summarize streamed answer text as
  `Responding...`, keep the latest activity on one horizontally scrollable line, and show one working
  update per child tool instead of flashing its pending and completed lifecycle states.
- A sub-agent now streams while it works instead of appearing only once it has finished. The bridge
	asks OpenCode which sessions a running thread has spawned, resumes the sub-agent's session as soon
	as it exists, and links it to the tool call that spawned it, so both the sub-agent's own thread and
	the card on the parent update live.
- A sub-agent now shows a sub-agent card while it works instead of an ordinary tool call. The
	bridge remembers that a tool call spawns a sub-agent from the update that names it, so agents
	that relabel the tool with the task description — OpenCode does — no longer hide the sub-agent
	until it finishes.
- The composer status no longer settles on "Ready" while an agent is still working. A thread with
	a live ACP run is reported as running, so a turn that goes quiet — which is what a parent thread
	does for the whole of a sub-agent run — keeps the header, run watchdog, and stop button honest.

### Changed

- Assistant responses in the mobile transcript now end with a copy button that puts the response
	text on the clipboard and confirms with a checkmark, so a long markdown answer no longer has to
	be extracted with text selection.
- Rebranded the mobile app, CLI, bridge, protocol extensions, persistence paths, and package
	identities as DapperCode.
- Reset native and hosted-service ownership so new Expo, Apple, Google, Firebase, npm, and store
	accounts can be connected explicitly.
- Removed the inherited payment SDK, tip purchase flow, payment environment variables, and
	offering configuration.
- Replaced the inherited automation with stack-specific build, test, coverage, artifact, npm, and
	mobile-release workflows.

### Removed

- Removed the predecessor static site, screenshots, store-submission material, historical plans,
	release notes, and hosted-service identifiers.
