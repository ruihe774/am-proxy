# am-proxy

A minimal proxy for Anthropic-compatible Messages API with credential control
and logging, implemented in Deno with minimal permissions

## Layout

This repository is a
[Deno workspace](https://docs.deno.com/runtime/fundamentals/workspaces/) with
two packages:

| Package           | Path              | What                                                |
| ----------------- | ----------------- | --------------------------------------------------- |
| `@am-proxy/proxy` | `packages/proxy/` | The logging proxy (`am-proxy.sh`, `am-proxy.ts`)    |
| `@am-proxy/webui` | `packages/webui/` | Live web UI for the proxy's JSONL log (stdin-based) |

Root tasks: `deno task test`, `deno task check`, `deno task lint`,
`deno task fmt`.

## What it does

- Forwards every request to an upstream Anthropic-compatible API.
- Replaces any client-supplied `Authorization` / `x-api-key` header with the
  proxy's own `ANTHROPIC_AUTH_TOKEN`, so clients never need the real credential.
- Logs every request and response (headers and bodies) to **stdout** as one JSON
  object per line (JSONL). Credential-bearing headers are redacted in the log.
  Diagnostics and errors go to **stderr**, so stdout stays pure JSONL.

## Requirements

- [Deno](https://deno.com/) 2.5.0 or later (uses
  `Uint8Array.prototype.toBase64()`, which arrived with V8 14.0 in Deno 2.5.0)
- Bash (only for the `am-proxy.sh` launcher)

## Configuration

All variables are required; the proxy refuses to start if any is missing.

| Variable               | Description                                            |
| ---------------------- | ------------------------------------------------------ |
| `HOST`                 | Hostname/address to listen on (e.g. `127.0.0.1`)       |
| `PORT`                 | TCP port to listen on                                  |
| `ANTHROPIC_BASE_URL`   | Upstream base URL (e.g. `https://api.anthropic.com`)   |
| `ANTHROPIC_AUTH_TOKEN` | Token sent upstream as `Authorization: Bearer <token>` |

## Usage

### Recommended: `am-proxy.sh`

The launcher derives least-privilege Deno flags from the environment: network
access is limited to `HOST:PORT` (inbound) and the host/port of
`ANTHROPIC_BASE_URL` (outbound), and env access to the four variables above.

```sh
HOST=127.0.0.1 PORT=8787 \
ANTHROPIC_BASE_URL=https://api.anthropic.com \
ANTHROPIC_AUTH_TOKEN=sk-ant-... \
./packages/proxy/am-proxy.sh > requests.jsonl
```

### Directly with Deno

```sh
HOST=127.0.0.1 PORT=8787 \
ANTHROPIC_BASE_URL=https://api.anthropic.com \
ANTHROPIC_AUTH_TOKEN=sk-ant-... \
deno run --allow-net --allow-env packages/proxy/am-proxy.ts > requests.jsonl
```

(This grants broader permissions than the launcher.)

### Pointing a client at the proxy

For example, Claude Code:

```sh
ANTHROPIC_BASE_URL=http://127.0.0.1:8787 \
ANTHROPIC_AUTH_TOKEN=anything \
claude
```

The client's token is ignored; the proxy injects its own.

### Installing on your PATH (optional)

Symlink the launchers (they resolve symlinks to find their `.ts` files, so keep
the repository in place):

```sh
ln -s "$PWD/packages/proxy/am-proxy.sh" ~/.local/bin/am-proxy
ln -s "$PWD/packages/webui/am-proxy-webui.sh" ~/.local/bin/am-proxy-webui
```

## Security and limitations

am-proxy assumes trusted clients and a well-behaved upstream.

- **No client authentication.** Anyone who can reach the listening address can
  use the proxy's `ANTHROPIC_AUTH_TOKEN`. Bind to a loopback address (the
  default in the examples) or restrict access at the network level; do not
  expose it to untrusted networks.
- **No size limits.** Request bodies are buffered in memory, and every response
  is retained in full until it is logged, including long streams. Memory use
  therefore scales with the largest request/response, which is fine for ordinary
  Messages API traffic but unsuitable for untrusted or abusive clients.
- **Logs contain full bodies.** Only credential headers are redacted; prompts,
  completions, and any sensitive data inside them are written to stdout as-is.
  Treat the log file accordingly.

## Logs

Pipe stdout to a file and inspect with `jq`:

```sh
./packages/proxy/am-proxy.sh > requests.jsonl
jq . requests.jsonl
```

## Web UI

`am-proxy-webui` reads the proxy's JSONL on stdin and serves a live view of the
traffic, in the spirit of OpenRouter's activity log:

```sh
HOST=127.0.0.1 PORT=8787 \
ANTHROPIC_BASE_URL=https://api.anthropic.com \
ANTHROPIC_AUTH_TOKEN=sk-ant-... \
./packages/proxy/am-proxy.sh | ./packages/webui/am-proxy-webui.sh
# open http://127.0.0.1:8788/
```

- **Request list**, updated in real time over Server-Sent Events: time, model,
  endpoint, status, input/output tokens, cache-hit rate, speed, TTFB, duration,
  and stop reason. In-flight requests show as pending until their response
  record arrives (am-proxy logs a response when its stream ends).
- **Request detail**, shown in Anthropic Messages terms: `system`, each entry of
  `messages[]` with its content blocks (`text`, `thinking`, `tool_use`,
  `tool_result`, images, …), and the response message — reassembled from the SSE
  event stream when the request streamed. Token counts are only those the API
  reports in `usage` (uncached/cache-read/cache-write input, output, thinking
  tokens, cache TTL split, service tier, …); nothing is estimated. Also tool
  definitions, raw request/response JSON (or the raw event stream), and
  headers/timing.
- Keyboard: `j`/`k` move between messages, `[`/`]` between requests, `Esc`
  returns to the list.

Options (`--help` for all):

| Option               | Default     | Description                                                |
| -------------------- | ----------- | ---------------------------------------------------------- |
| `--host`             | `127.0.0.1` | Address to listen on                                       |
| `--port`             | `8788`      | Port to listen on (`0` picks a free one)                   |
| `--max-entries`      | `1000`      | Requests kept in memory (oldest evicted); `0` = no limit   |
| `--[no-]passthrough` | auto        | Copy stdin to stdout; on by default unless stdout is a tty |

Passthrough means you can still keep the log:
`./packages/proxy/am-proxy.sh | ./packages/webui/am-proxy-webui.sh > requests.jsonl`.
A saved log can be replayed with `am-proxy-webui < requests.jsonl`. After stdin
ends the UI keeps serving until interrupted. Note that Ctrl-C in the terminal
stops the whole pipeline, proxy included.

The `am-proxy-webui.sh` launcher grants only `--allow-net=<host>:<port>` and
read access to the bundled `static/` assets. `deno task webui` (from the
repository root) runs the same launcher.

Like the proxy, the UI is meant for a trusted local user: it shows full prompts
and responses and has no authentication, so keep it on loopback. When bound to a
loopback address it rejects requests whose `Host` header is not loopback (DNS
rebinding), and it serves a strict Content-Security-Policy; logged content is
always rendered as text.

## License

See [LICENSE](LICENSE).
