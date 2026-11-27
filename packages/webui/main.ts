#!/usr/bin/env -S deno run --allow-net --allow-read
/**
 * Web UI for am-proxy logs.
 *
 * Reads am-proxy's JSONL from stdin and serves a live-updating browser view:
 *
 *   ./am-proxy.sh | am-proxy-webui [--host 127.0.0.1] [--port 8788]
 *   am-proxy-webui < requests.jsonl
 *
 * When stdout is not a terminal, every input line is copied to it unchanged,
 * so the log can still be saved: `./am-proxy.sh | am-proxy-webui > log.jsonl`.
 * Diagnostics go to stderr.
 */

import { parseArgs } from "@std/cli/parse-args";
import { TextLineStream } from "@std/streams/text-line-stream";
import { createHandler, isLoopback, loadStatic } from "./server.ts";
import { Store } from "./store.ts";

const USAGE = `usage: am-proxy | am-proxy-webui [options]

Reads am-proxy JSONL on stdin and serves a live web UI.

options:
  --host <addr>         address to listen on (default 127.0.0.1)
  --port <n>            port to listen on; 0 picks a free one (default 8788)
  --max-entries <n>     keep at most n requests in memory; 0 = unlimited
                        (default 1000)
  --passthrough         copy stdin to stdout (default when stdout is not a tty)
  --no-passthrough      never copy stdin to stdout
  -h, --help            show this help
`;

function fail(message: string): never {
  console.error(`am-proxy-webui: ${message}`);
  Deno.exit(2);
}

const args = parseArgs(Deno.args, {
  string: ["host", "port", "max-entries"],
  boolean: ["help", "passthrough"],
  negatable: ["passthrough"],
  alias: { h: "help" },
  default: { host: "127.0.0.1", port: "8788", "max-entries": "1000" },
  unknown: (arg) => fail(`unknown argument ${arg}\n\n${USAGE}`),
});

if (args.help) {
  console.log(USAGE);
  Deno.exit(0);
}

const host = args.host.trim();
if (!host || /[\s/?#@\\]/.test(host)) {
  fail(
    `--host must be a bare hostname or address (got ${JSON.stringify(host)})`,
  );
}
const port = Number(args.port);
if (!/^\d+$/.test(args.port) || port > 65535) {
  fail(`--port must be an integer between 0 and 65535 (got ${args.port})`);
}
const maxEntries = Number(args["max-entries"]);
if (!/^\d+$/.test(args["max-entries"])) {
  fail(`--max-entries must be a non-negative integer`);
}
// parseArgs defaults booleans to false, so look for an explicit flag instead.
const passthroughFlag = Deno.args.findLast((arg) =>
  arg === "--passthrough" || arg === "--no-passthrough"
);
const passthrough = passthroughFlag
  ? passthroughFlag === "--passthrough"
  : !Deno.stdout.isTerminal();

const store = new Store(maxEntries);
const assets = await loadStatic().catch((error) =>
  fail(
    `cannot load UI assets: ${error instanceof Error ? error.message : error}`,
  )
);

const listenHost = host.replace(/^\[(.*)\]$/, "$1");
try {
  Deno.serve({
    hostname: listenHost,
    port,
    onListen: ({ hostname, port }) => {
      const shown = hostname.includes(":") ? `[${hostname}]` : hostname;
      console.error(`am-proxy-webui: listening on http://${shown}:${port}/`);
    },
  }, createHandler({ store, assets, loopbackOnly: isLoopback(host) }));
} catch (error) {
  fail(
    `failed to start server: ${error instanceof Error ? error.message : error}`,
  );
}

async function writeAll(bytes: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    offset += await Deno.stdout.write(bytes.subarray(offset));
  }
}

async function readInput(): Promise<void> {
  const encoder = new TextEncoder();
  const lines = Deno.stdin.readable
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new TextLineStream({ allowCR: true }));

  let lineNumber = 0;
  let copying = passthrough;
  for await (const line of lines) {
    lineNumber += 1;
    if (copying) {
      try {
        await writeAll(encoder.encode(`${line}\n`));
      } catch (error) {
        // e.g. the downstream reader went away; keep serving the UI.
        console.error("am-proxy-webui: stopped copying to stdout:", error);
        copying = false;
      }
    }
    if (line.trim() === "") continue;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      console.error(
        `am-proxy-webui: stdin line ${lineNumber} is not JSON; skipped`,
      );
      continue;
    }
    if (!store.ingest(record)) {
      console.error(
        `am-proxy-webui: stdin line ${lineNumber} is not an am-proxy record; skipped`,
      );
    }
  }
}

try {
  await readInput();
  console.error("am-proxy-webui: end of input; still serving (Ctrl-C to quit)");
} catch (error) {
  console.error("am-proxy-webui: reading stdin failed:", error);
}
store.closeInput();
