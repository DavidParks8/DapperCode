# DapperCode Inference Link

Inference Link is a standalone client for reaching one Agentgateway LLM endpoint in an existing
Tailscale tailnet. The client embeds Tailscale's `tsnet` userspace node; it does not install
`tailscaled`, create a TUN adapter, change routes or DNS, enable an exit node, or expose a general
network proxy.

The local API is an inference-only subset on `127.0.0.1` for OpenAI, Anthropic, and Gemini-style
requests:

- `GET /v1/models`
- `POST /v1/chat/completions`
- `POST /v1/completions`
- `POST /v1/responses`
- `POST /v1/embeddings`
- `POST /v1/messages` and `/v1/messages/count_tokens`
- `POST /v1beta/models/{model}:generateContent`, `:streamGenerateContent`, and `:countTokens`

All requests use one fixed, startup-configured tailnet gateway. Other paths, methods, non-loopback
clients, browser-origin requests, protocol upgrades, redirects, unapproved query parameters, and
oversized request bodies are rejected. The local API token is accepted as a Bearer token,
`x-api-key`, or `x-goog-api-key`, consumed by the client, and never forwarded. If an upstream
gateway token is configured, the client adds that token instead.

## Network and security boundary

```text
OpenAI-compatible local client
        │ HTTP + local bearer token
        ▼
127.0.0.1:12345  Inference Link
        │ embedded userspace TCP; fixed tailnet peer only
        ▼
Existing tailnet ── direct Tailscale connection or encrypted DERP relay
        │
        ▼
Agentgateway ── configured model backends
```

- The app creates an app-specific Tailscale node and stores its identity in per-user application
  state (`%LOCALAPPDATA%\DapperCode\InferenceLink\tsnet` on Windows; the user config directory on
  macOS/Linux). The first run uses Tailscale's interactive authorization URL unless an
  administrator-provisioned `TS_AUTHKEY` is supplied in the process environment. No auth key is
  embedded in the binary or accepted as a command-line argument.
- `--tailnet-tag` can request one admin-approved tag for ACL policy. The tailnet must authorize that
  tag; setting it locally does not grant access by itself.
- Tailnet authorization is still required. Use a dedicated tag/ACL that permits this node to reach
  only the Agentgateway host and port. The app itself also pins the destination and rejects hosts
   outside the Tailscale MagicDNS `.ts.net` suffix and Tailscale IP ranges. At dial time the client
   matches the configured name or address against the embedded node's peer list. The tailnet ACL
   remains the authoritative access control.
- The local API binds to an explicit loopback IP only and requires a separate local bearer token.
  It does not listen on the LAN or tailnet. No CORS access is enabled.
- Tailscale traffic is end-to-end encrypted. DERP may relay encrypted packets when a direct path is
  unavailable; the relay can see connection metadata but not inference content. The Tailscale
  control plane still handles device identity and connection coordination.
- `tsnet` may use its own UDP transport socket for direct peer connectivity and HTTPS connections to
  Tailscale coordination/DERP services. The host firewall may observe or block this app's network
  traffic. This is not a system VPN interface or route, and the UDP transport does not expose the
  local inference API. Tailnet ACLs must restrict the app identity to the gateway listener; no
  subnet routes or exit-node grants should be assigned to it.
- The build disables Tailscale logtail support with `ts_omit_logtail`; the program also invokes
  `logtail.Disable()` before starting `tsnet`. Inference request/response bodies and authorization
  headers are never logged. Tailscale still needs its coordination and DERP network access.
- The only outbound application destination is the configured Agentgateway peer, reached through
  the embedded userspace stack. The transport does not honor `HTTP_PROXY`/`HTTPS_PROXY`, and it does not
  forward cookies, client bearer tokens, proxy credentials, or forwarding headers.
- The client does not configure Tailscale subnet routes, exit nodes, Funnel, or Tailscale Services.
  It is an inference client, not a general-purpose VPN or TCP forwarder.

The gateway may have its own logging, retention, or model-provider behavior; review that separately.
Inference Link only controls the client-to-gateway connection and does not guarantee that the
gateway or its configured model backends avoid retaining prompts.

## Build and test

Requires Go 1.27.4 or newer. The dependency is pinned in `go.mod`. The test script also requires
`golangci-lint` v2.16.0, matching CI; install that version using the
[official installation instructions](https://golangci-lint.run/docs/welcome/install/) and ensure it
is available on `PATH`.

The test script runs `go test -cover`, `go vet`, and the configured static/security linters. Every Go
package must reach at least 80% statement coverage, and `cyclop` rejects functions with complexity
above 10. Per-package coverage profiles are written under the ignored `coverage/` directory.

Linux CI separately uses `gomcdc` to require at least 80% coverage for each of three metrics across
the app: decision outcomes, switch clauses, and select clauses. To run that gate locally on Linux:

```sh
mkdir -p coverage
CGO_ENABLED=0 GOFLAGS=-tags=ts_omit_logtail go run github.com/shrydev2020/gomcdc/v2@v2.1.1 test \
  --coverage=decision,switch-clause-body,select-clause-body --strict \
  --fail-under-decision=80 --fail-under-switch-clause-body=80 \
  --fail-under-select-clause-body=80 --output=coverage/branches.txt ./...
```

On Windows PowerShell:

```powershell
.\scripts\test.ps1
.\scripts\build.ps1
```

The Windows executable and third-party notices are written to `dist\`. The Go toolchain is needed
to build the app, but not to run the compiled executable. On macOS or Linux, run `sh scripts/test.sh`
and `sh scripts/build.sh` instead.

## Run

Generate a local API key and keep it in the local client configuration:

```powershell
$env:INFERENCE_LINK_LOCAL_TOKEN = & .\dist\inference-link.exe generate-local-token
```

Optionally set a gateway API token without putting it in the command line:

```powershell
$env:INFERENCE_LINK_UPSTREAM_TOKEN = '<gateway-token>'
```

If the tailnet admin has authorized a tag-based identity, it can be requested with
`--tailnet-tag tag:inference-client`. Do not put an auth key in arguments or source; `tsnet` supports
the normal interactive Tailscale login, or an admin-provisioned key through the `TS_AUTHKEY`
environment variable.

Start the app with the approved gateway hostname and port:

```powershell
.\dist\inference-link.exe --target 'https://gateway.example.ts.net:4000'
```

If the app node is not enrolled, `tsnet` prints a Tailscale login URL. Open it and authorize this
app-specific node in the existing tailnet. If device approval is enabled, an administrator must
approve the node. Subsequent runs reuse its private per-user state directory. Only one instance can
use that state directory at a time.

Configure the endpoint root and local-key header to match the client SDK's path conventions:

- **OpenAI-compatible:** base URL `http://127.0.0.1:12345/v1`; local key as Bearer or `x-api-key`.
- **Anthropic-compatible:** base URL `http://127.0.0.1:12345` when the SDK appends `/v1/messages`;
  local key as `x-api-key`.
- **Gemini-compatible:** endpoint root `http://127.0.0.1:12345` when the client calls
  `/v1beta/models/{model}:generateContent` (or one of the other listed Gemini routes); local key as
  `x-goog-api-key` or `x-api-key`.

For example, after the app is running:

```powershell
Invoke-RestMethod 'http://127.0.0.1:12345/v1/models' `
  -Headers @{ Authorization = "Bearer $env:INFERENCE_LINK_LOCAL_TOKEN" }
```

The app's listen address, target host, target port, request-size cap, concurrency cap, and local
token are all explicit or bounded. The default request cap is 16 MiB and concurrency is capped at
eight; both limits can be lowered. Local uploads have a 45-second deadline. Upstream dial, TLS
handshake, and response headers have separate deadlines. The entire upstream exchange up to the
response headers, including the outbound upload, is capped at three minutes and ten seconds.
An upstream HTTP/2 socket write with no progress times out after 30 seconds.
During streaming, an idle upstream read is canceled after two minutes and local writes, including
the final flush, time out after 30 seconds. Active streams have no total time limit. Do not bind
the local API to a LAN address. Revoke the
app-specific node from the tailnet admin console when it is no longer needed, and remove its local
state directory to delete its stored node identity.

## Review checklist

- Confirm the tailnet ACL permits only the inference client identity to reach the Agentgateway
  inference listener.
- Confirm the Agentgateway listener itself is not exposed to the public internet or unrelated LAN
  devices.
- Confirm the target hostname is a tailnet MagicDNS name or Tailscale IP and that Tailscale
  device-approval/tag policies are enabled as intended.
- Confirm the local OpenAI-compatible client is configured with the loopback endpoint and local
  token, not with the gateway's upstream credential.
- Review the egress requirements for Tailscale coordination, direct connectivity, and DERP fallback
  in the intended environment.

## Third-party component

Inference Link uses `tailscale.com/tsnet` under the BSD 3-Clause License. See the
[Tailscale source license](https://github.com/tailscale/tailscale/blob/v1.106.7/LICENSE).
