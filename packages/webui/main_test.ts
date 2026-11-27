/**
 * End-to-end tests: spawn main.ts with a piped stdin, feed it am-proxy JSONL,
 * and observe the HTTP API, the SSE feed, and stdout passthrough.
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { TextLineStream } from "@std/streams/text-line-stream";

const mainPath = new URL("./main.ts", import.meta.url).pathname;
const encoder = new TextEncoder();

interface Webui {
  base: string;
  write(record: unknown): Promise<void>;
  closeInput(): Promise<void>;
  /** stdout so far (the process keeps running after stdin closes). */
  stdout(): string;
  stop(): Promise<void>;
}

async function startWebui(extraArgs: string[] = []): Promise<Webui> {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-prompt",
      "--allow-net=127.0.0.1",
      `--allow-read=${new URL("./static", import.meta.url).pathname}`,
      mainPath,
      "--port",
      "0",
      ...extraArgs,
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    clearEnv: true,
  }).spawn();

  const stderrLines = child.stderr
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new TextLineStream())
    .getReader();
  let base = "";
  while (!base) {
    const { value, done } = await stderrLines.read();
    if (done) throw new Error("webui exited before listening");
    const match = value.match(/listening on (http:\/\/\S+)/);
    if (match) base = match[1].replace(/\/$/, "");
  }
  // Keep draining stderr so the child never blocks on it.
  (async () => {
    while (!(await stderrLines.read()).done) { /* drain */ }
  })();

  let stdoutText = "";
  const stdoutDone = child.stdout.pipeThrough(new TextDecoderStream())
    .pipeTo(
      new WritableStream({
        write(chunk) {
          stdoutText += chunk;
        },
      }),
    );
  const stdin = child.stdin.getWriter();
  let inputOpen = true;

  return {
    base,
    write: (record) =>
      stdin.write(encoder.encode(`${JSON.stringify(record)}\n`)),
    async closeInput() {
      if (inputOpen) {
        inputOpen = false;
        await stdin.close();
      }
    },
    stdout: () => stdoutText,
    async stop() {
      if (inputOpen) await stdin.close().catch(() => {});
      child.kill("SIGTERM");
      await child.status;
      await stdoutDone;
    },
  };
}

// deno-lint-ignore no-explicit-any
type SseEvent = { event: string; data: any };

/** Minimal SSE client over fetch. */
async function openEvents(base: string) {
  const controller = new AbortController();
  const response = await fetch(`${base}/api/events`, {
    signal: controller.signal,
  });
  assertEquals(response.status, 200);
  const reader = response.body!
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(new TextLineStream())
    .getReader();
  return {
    async next(): Promise<SseEvent> {
      let event = "message";
      let data = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) throw new Error("event stream ended");
        if (value.startsWith("event: ")) event = value.slice(7);
        else if (value.startsWith("data: ")) data += value.slice(6);
        else if (value === "" && data) return { event, data: JSON.parse(data) };
      }
    },
    close() {
      controller.abort();
      reader.cancel().catch(() => {});
    },
  };
}

async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function requestRecord(id: string, content = "hello") {
  return {
    ts: new Date().toISOString(),
    event: "request",
    id,
    remote_addr: "127.0.0.1:5555",
    method: "POST",
    url: "http://127.0.0.1:8787/v1/messages",
    upstream_url: "https://api.anthropic.com/v1/messages",
    headers: { "content-type": ["application/json"] },
    body: {
      model: "claude-test",
      max_tokens: 10,
      messages: [{ role: "user", content }],
    },
    body_encoding: "json",
    body_bytes: 99,
  };
}

function responseRecord(id: string) {
  return {
    ts: new Date().toISOString(),
    event: "response",
    id,
    status: 200,
    status_text: "OK",
    headers: { "content-type": ["application/json"] },
    body: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-test",
      content: [{ type: "text", text: "hi" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 3, output_tokens: 1 },
    },
    body_encoding: "json",
    body_bytes: 150,
    ttfb_ms: 10,
    duration_ms: 12,
    stream_end: "complete",
  };
}

Deno.test("pushes entries over SSE as records arrive", async () => {
  const webui = await startWebui();
  const events = await openEvents(webui.base);
  try {
    const snapshot = await events.next();
    assertEquals(snapshot.event, "snapshot");
    assertEquals(snapshot.data, { entries: [], input_open: true });

    await webui.write(requestRecord("1-a"));
    const pending = await events.next();
    assertEquals(pending.event, "entry");
    assertEquals(pending.data.id, "1-a");
    assertEquals(pending.data.pending, true);

    await webui.write(responseRecord("1-a"));
    const done = await events.next();
    assertEquals(done.data.pending, false);
    assertEquals(done.data.stop_reason, "end_turn");
    assertEquals(done.data.usage.output_tokens, 1);

    const detail = await fetch(`${webui.base}/api/entries/1-a`).then((r) =>
      r.json()
    );
    assertEquals(detail.request.body.messages[0].content, "hello");
    assertEquals(detail.response_message.content[0].text, "hi");

    await webui.closeInput();
    const input = await events.next();
    assertEquals(input, { event: "input", data: { open: false } });

    // Still serving after stdin closes; a new client gets a full snapshot.
    const later = await openEvents(webui.base);
    const again = await later.next();
    assertEquals(again.data.entries.length, 1);
    assertEquals(again.data.input_open, false);
    later.close();
  } finally {
    events.close();
    await webui.stop();
  }
});

Deno.test("copies stdin to stdout and skips invalid lines", async () => {
  const webui = await startWebui(["--passthrough"]);
  try {
    await webui.write(requestRecord("1-a"));
    await webui.write("not an object");
    await webui.write({ event: "other" });
    await webui.closeInput();
    await waitFor(() => webui.stdout().split("\n").length > 3);
    const lines = webui.stdout().trimEnd().split("\n");
    assertEquals(lines.length, 3);
    assertEquals(JSON.parse(lines[0]).id, "1-a");
    const entries = await fetch(`${webui.base}/api/entries`).then((r) =>
      r.json()
    );
    assertEquals(entries.length, 1);
  } finally {
    await webui.stop();
  }
});

Deno.test("--max-entries evicts the oldest entries", async () => {
  const webui = await startWebui(["--max-entries", "2", "--no-passthrough"]);
  try {
    for (const id of ["1-a", "2-b", "3-c"]) {
      await webui.write(requestRecord(id));
    }
    await webui.closeInput();
    let ids: string[] = [];
    await waitFor(async () => {
      const entries = await fetch(`${webui.base}/api/entries`).then((r) =>
        r.json()
      );
      ids = entries.map((e: { id: string }) => e.id);
      return ids.at(-1) === "3-c";
    });
    assertEquals(ids, ["2-b", "3-c"]);
    assertEquals(webui.stdout(), "");
    const gone = await fetch(`${webui.base}/api/entries/1-a`);
    assertEquals(gone.status, 404);
    await gone.body?.cancel();
  } finally {
    await webui.stop();
  }
});

Deno.test("serves the UI with a restrictive CSP and rejects foreign hosts", async () => {
  const webui = await startWebui();
  try {
    const page = await fetch(`${webui.base}/`);
    assertEquals(page.status, 200);
    assertStringIncludes(
      page.headers.get("content-security-policy") ?? "",
      "script-src 'self'",
    );
    assertStringIncludes(await page.text(), "/app.js");

    const port = new URL(webui.base).port;
    const conn = await Deno.connect({ hostname: "127.0.0.1", port: +port });
    await conn.write(
      encoder.encode(
        "GET /api/entries HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n",
      ),
    );
    const reply = await new Response(conn.readable).text();
    assert(reply.startsWith("HTTP/1.1 403"), reply);
  } finally {
    await webui.stop();
  }
});

Deno.test("rejects invalid arguments", async () => {
  const output = await new Deno.Command(Deno.execPath(), {
    args: ["run", "--no-prompt", mainPath, "--port", "99999"],
    stdin: "null",
    clearEnv: true,
  }).output();
  assertEquals(output.code, 2);
  assertStringIncludes(new TextDecoder().decode(output.stderr), "--port");
});
