# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with
code in this repository.

## Overview

A Deno workspace with two packages:

- `packages/proxy` (`@am-proxy/proxy`) — `am-proxy`, a minimal logging proxy for
  the Anthropic Messages API. It forwards every request to an upstream
  Anthropic-compatible API, replacing client credentials with its own
  `ANTHROPIC_AUTH_TOKEN`, and logs all requests/responses as JSONL to stdout.
- `packages/webui` (`@am-proxy/webui`) — `am-proxy-webui`, which reads that
  JSONL on stdin and serves a live browser UI
  (`am-proxy.sh | am-proxy-webui.sh`).

Requires Deno ≥ 2.5.0 (uses `Uint8Array.prototype.toBase64()`) and Bash (for the
launchers).

## Commands

Root `deno.json` (workspace) tasks:

| Task              | Command                                                                |
| ----------------- | ---------------------------------------------------------------------- |
| Run proxy         | `deno task launch` (least-privilege launcher) — or `deno task proxy`   |
| Run webui         | `<proxy> \| deno task webui` (runs `packages/webui/am-proxy-webui.sh`) |
| Run mock upstream | `deno task mock` (`MOCK_PORT`, default ephemeral)                      |
| Run all tests     | `deno task test` (proxy then webui)                                    |
| Type-check        | `deno task check`                                                      |
| Lint / format     | `deno task lint`, `deno task fmt` (and `:fix` / `:check` variants)     |

Each package also has its own `test`, `test:watch`, and `check` tasks in its
`deno.json`; run them with `deno task --cwd packages/<name> <task>`.

Run a single test by name (from the package directory):
`deno test --allow-net --allow-env --allow-run --allow-read --filter "forwards non-streaming" am-proxy_test.ts`.

Run the proxy (and optionally the UI):

```sh
HOST=127.0.0.1 PORT=8787 \
ANTHROPIC_BASE_URL=https://api.anthropic.com \
ANTHROPIC_AUTH_TOKEN=sk-ant-... \
./packages/proxy/am-proxy.sh | ./packages/webui/am-proxy-webui.sh > requests.jsonl
```

All four env vars (`HOST`, `PORT`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`)
are required; the proxy refuses to start if any is missing or invalid.

## Architecture: proxy (`packages/proxy`)

Only four source files:

- `am-proxy.ts` — the proxy. Single-file server via `Deno.serve`.
- `am-proxy.sh` — Bash launcher that derives least-privilege Deno flags from the
  environment
  (`--allow-net=HOST:PORT,upstream:port --allow-env=HOST,PORT,ANTHROPIC_BASE_URL,ANTHROPIC_AUTH_TOKEN`)
  and resolves symlinks to find `am-proxy.ts`, so the pair can be installed on
  `PATH` as a symlink.
- `mock.ts` — standalone mock Anthropic upstream for manual testing.
- `am-proxy_test.ts` — test suite; spawns a real `deno run am-proxy.ts`
  subprocess per test against an **in-process mock that duplicates `mock.ts`'s
  logic** (the two mocks are copies, not shared code — keep them in sync when
  changing mock behavior).

### Request handling (`am-proxy.ts`)

`handleRequest` in `am-proxy.ts:302`:

1. **Buffer** the request body once (`arrayBuffer`) — needed for logging and
   lets `fetch` compute `Content-Length`.
2. **Copy headers** via `copyHeaders`: strips hop-by-hop headers (static set
   plus any named in the incoming `Connection` header), `host`,
   `content-length`, `expect`, and client credentials (`authorization`,
   `x-api-key`); then sets `Authorization: Bearer <ANTHROPIC_AUTH_TOKEN>`
   (tolerates a token already carrying a `Bearer` prefix) and
   `accept-encoding: identity`. `Set-Cookie` gets special handling because
   header iteration combines multiple values — restored via `getSetCookie()`.
3. **Forward** via `fetch` with `redirect: "manual"` and
   `signal: request.signal`, so a client disconnect aborts the upstream call.
   Upstream URL = `upstreamPrefix` (base URL minus trailing slash, path prefix
   preserved) + incoming path + query. Note Deno's `fetch` would auto-decompress
   a response it negotiated encoding for, which is why `identity` is requested.
4. **Stream the response through unchanged** via `loggingBodyStream`, which
   collects chunks and logs only when the stream ends. `pull()` is driven by the
   client, so backpressure follows the client. `stream_end` is recorded as
   `complete`, `upstream_error`, or `client_cancel` (an upstream read error
   while `request.signal.aborted` is reclassified as `client_cancel`). Fetch
   failures synthesize an Anthropic-style `api_error` JSON body: 499 if the
   client went away, else 502; unexpected handler exceptions produce 500.

### Logging contract

- **stdout is pure JSONL** (one object per line, serialized through a `logQueue`
  promise chain so concurrent requests can't interleave); **stderr** carries all
  diagnostics (`listening on ...`, errors). Never log to stdout except via
  `logRecord`.
- Two records per request (`event: "request"` then `event: "response"`),
  correlated by `id` (`<counter>-<uuid>`), with `ttfb_ms`/`duration_ms`.
- Bodies are encoded by `bodyForLog` as `json` (parsed), `utf8`, `base64`
  (non-UTF-8 or content-encoded), or `none`, always with `body_bytes`.
- `SENSITIVE_HEADERS` (`authorization`, `x-api-key`, `proxy-authorization`,
  `cookie`, `set-cookie`) are redacted to `<redacted>` in logs — but only
  headers; bodies are logged verbatim. If adding a sensitive header, add it
  there.

### Validation is duplicated

Env validation (required vars, `PORT` range, base-URL
scheme/no-credentials/no-query, no CR/LF in token) is implemented **twice**: in
`am-proxy.ts` at startup and in `am-proxy.sh` before launch. The shell script
additionally validates `HOST` (bare hostname/address, no port) and derives
network permissions from the parsed hosts/ports. Changes to validation rules
need both places updated.

### Mock upstream (`mock.ts`)

Serves `POST /v1/messages` (non-streaming JSON, or SSE when `stream: true` in
the body or `?stream=1`), validates `Authorization`, `anthropic-version`,
`model`, `max_tokens`, `messages`, and records requests at `GET /__requests`.
Test directives are read from the **last user message's text**: exact
`mock:echo` (reply is the raw request JSON), `mock:slow` (300 ms between SSE
events), `mock:status:NNN` (forced error status), `mock:hang` (never responds
until client aborts). This same directive protocol is duplicated in the test
file's in-process mock.

### Tests (`am-proxy_test.ts`)

Each test uses `startHarness()`: a fresh in-process mock plus a spawned proxy
subprocess (`ProxyProcess`), waiting for the `am-proxy: listening on` stderr
line or port connectability. The subprocess is spawned with `clearEnv: true` —
the parent environment often exports `ANTHROPIC_*` (e.g. under Claude Code),
which would leak in and defeat the missing-var startup tests.
`runProxyExpectExit` covers startup validation. Tests assert on the HTTP
surface, on what the mock recorded upstream (e.g. token replacement, `x-api-key`
stripping), and on the parsed JSONL (`waitForLogs`).

### Security model (documented in README)

Trusted clients only: no client authentication (anyone reaching the listen
address can spend the proxy's token — bind loopback), no size limits
(request/response bodies fully buffered in memory, so memory scales with the
largest response), and full bodies in logs. Don't expose it beyond loopback
without addressing these.

## Architecture: webui (`packages/webui`)

Consumes the proxy's **logging contract** above — if the JSONL record shape
changes, update `anthropic.ts` (`RequestRecord` / `ResponseRecord`) too.

- `main.ts` — CLI (`--host`, `--port` default 8788, `--max-entries` default
  1000, `--[no-]passthrough`). Reads stdin line by line (`TextLineStream`),
  copies each line to stdout when passthrough is on (default: stdout is not a
  tty), and feeds parsed records to the store. Keeps serving after stdin EOF.
  Diagnostics go to stderr.
- `anthropic.ts` — pure functions over log records: `summarize` (list row:
  model, usage, stop reason, timing, error), `parseSse` / `reassembleStream`
  (rebuild the final `Message` from an SSE body: text/thinking/signature/
  input_json/citations deltas, `message_delta` usage merge), `parseResponse`.
- `store.ts` — `Store`: entries keyed by record id (request + response merged),
  arrival-ordered, evicts oldest beyond `maxEntries`, emits `entry` / `remove` /
  `input` events to subscribers.
- `server.ts` — `GET /` and static assets (read once at startup by
  `loadStatic`), `GET /api/entries`, `GET /api/entries/:id` (full records plus
  reassembled response message), `GET /api/events` (SSE: `snapshot` first, then
  live `entry`/`remove`/`input`; reconnecting clients get a fresh snapshot).
  Sends a strict CSP; when bound to loopback, rejects non-loopback `Host`
  headers (DNS-rebinding guard).
- `static/` — the UI: `index.html`, `app.css`, `app.js` (plain ES module, no
  build step, not type-checked). Hash routing (`#/` list, `#/r/<id>` detail).
  **Logged content is attacker-influenced: only ever insert it as text** (the
  `h()` helper creates text nodes; never use `innerHTML`). Adding a static file
  requires listing it in `STATIC_FILES` in `server.ts`.
- `am-proxy-webui.sh` — launcher granting only `--allow-net=<host>:<port>` (it
  scans args for `--host`/`--port`) and `--allow-read=<pkg>/static`.
- Tests: `anthropic_test.ts` (unit) and `main_test.ts` (spawns `main.ts` with a
  piped stdin and `--port 0`, asserts on SSE events, API, passthrough, eviction,
  CSP/Host check). The webui process does not exit on stdin EOF, so tests must
  poll (`waitFor`) rather than read stdout to the end.
