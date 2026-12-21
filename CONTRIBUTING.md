# Contributing to DapperCode

Read [README.md](README.md), [setup and operations](docs/setup-and-operations.md), and
[troubleshooting](docs/troubleshooting.md) before starting.

## Project Shape

- `apps/mobile`: Expo React Native client
- `apps/desktop`: Rust operator and native platform shells
- `apps/inference-link`: standalone Go inference client using an embedded userspace Tailscale node
- `services/rust-bridge`: authenticated Rust bridge
- `scripts`: development and artifact automation

## Development

```bash
pnpm install --frozen-lockfile
pnpm run desktop:build:macos
pnpm run mobile
```

Useful focused commands:

```bash
pnpm run operator status --workspace "$PWD"
pnpm run desktop:test
pnpm run contract:check
pnpm run lint
pnpm run duplicates:check
pnpm run typecheck
pnpm run test
```

For `apps/inference-link`, run from that directory:

```bash
go mod tidy -diff
go test -tags ts_omit_logtail -cover ./...
go vet -tags ts_omit_logtail ./...
golangci-lint run
go build -tags ts_omit_logtail -trimpath ./cmd/inference-link
```

The Inference Link test scripts enforce at least 80% statement coverage in every Go package.

`pnpm run duplicates:check` validates authored mobile and native source separately. Generated
artifacts and dedicated test files/directories are excluded; inline Rust unit tests remain subject
to the native high-signal threshold.

The repository pins Rust in `rust-toolchain.toml`.

Repository commands run Cargo through `pnpm run cargo <args>`. Local builds use an isolated target
directory per Git worktree under the operating system cache directory. Each invocation removes
inactive managed targets whose worktrees are no longer registered, preventing deleted Copilot
worktrees from leaving Rust build artifacts behind. CI retains its checkout-local targets for
GitHub Actions caching. Set `DAPPERCODE_MANAGED_CARGO_TARGETS=0` to opt out locally, or
`DAPPERCODE_CARGO_TARGET_ROOT` to override the cache root.

## Guidelines

- Keep changes scoped.
- Never expose the bridge publicly.
- Mirror bridge contract changes across Rust, mobile, fixtures, tests, and docs.
- Keep bridge setup and lifecycle in Rust; do not add Node/JavaScript operator fallbacks.
- Native shells should use OS controls and styling rather than hard-coded cross-platform themes.
- Do not edit generated paths such as `node_modules`, `.expo`, `target`, `dist`, or Pods.
- Update documentation when setup, runtime, platform, or distribution behavior changes.

Before a pull request, run the relevant quality gates and include screenshots for native UI changes.
Use private vulnerability reporting for security issues; see [SECURITY.md](SECURITY.md).
