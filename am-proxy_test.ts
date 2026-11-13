/**
 * Tests for am-proxy.ts using the builtin Deno test runner.
 *
 * Each test spawns a real `deno run am-proxy.ts` subprocess pointed at an
 * in-process mock upstream (mock.ts logic lives in this file so tests need
 * no extra server process) and asserts on the HTTP surface plus the JSONL
 * log on the proxy's stdout.
 *
 * Run: deno test --allow-net --allow-env --allow-run --allow-read am-proxy_test.ts
 *   or: deno task test
 */

import { assert, assertEquals, assertStringIncludes } from "@std/assert";

// ---------------------------------------------------------------------------
// Mock upstream (in-process; mirrors mock.ts)
// ---------------------------------------------------------------------------

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

function createMock() {
  const recorded: RecordedRequest[] = [];
  const encoder = new TextEncoder();
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  function apiError(type: string, message: string, status: number): Response {
    const requestId = `req_mock_${crypto.randomUUID().replaceAll("-", "")}`;
    return new Response(
      JSON.stringify({
        type: "error",
        error: { type, message },
        request_id: requestId,
      }),
      {
        status,
        headers: {
          "content-type": "application/json",
          "request-id": requestId,
        },
      },
    );
  }

  function lastUserText(body: unknown): string {
    try {
      const messages = (body as { messages?: unknown[] })?.messages;
      if (!Array.isArray(messages)) return "";
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i] as { role?: string; content?: unknown };
        if (m.role !== "user") continue;
        const c = m.content;
        if (typeof c === "string") return c;
        if (Array.isArray(c)) {
          const texts = c.filter((b) =>
            (b as { type?: string })?.type === "text"
          )
            .map((b) => (b as { text?: string }).text ?? "");
          if (texts.length) return texts.join("\n");
        }
        return "";
      }
    } catch { /* ignore */ }
    return "";
  }

  function sseStream(text: string, slow: boolean): ReadableStream<Uint8Array> {
    const id = `msg_mock_${crypto.randomUUID().replaceAll("-", "")}`;
    const mid = Math.ceil(text.length / 2);
    const events: Array<[string, unknown]> = [
      ["message_start", {
        type: "message_start",
        message: {
          id,
          type: "message",
          role: "assistant",
          content: [],
          model: "claude-sonnet-5",
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      }],
      ["content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }],
      ["content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: text.slice(0, mid) },
      }],
      ["content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: text.slice(mid) },
      }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 5 },
      }],
      ["message_stop", { type: "message_stop" }],
    ];
    let i = 0;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (i >= events.length) {
          controller.close();
          return;
        }
        if (slow) await sleep(300);
        const [event, data] = events[i++];
        controller.enqueue(
          encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
        );
      },
    });
  }

  async function handler(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const rawBody = request.method === "GET" || request.method === "HEAD"
      ? ""
      : await request.text();
    const headers: Record<string, string> = {};
    for (const [k, v] of request.headers) headers[k] = v;
    recorded.push({
      method: request.method,
      url: request.url,
      headers,
      body: rawBody,
    });

    if (url.pathname !== "/v1/messages") {
      return apiError("not_found_error", "not found", 404);
    }
    if (request.method !== "POST") {
      return apiError("invalid_request_error", "method not allowed", 405);
    }
    const auth = request.headers.get("authorization") ?? "";
    if (!auth.startsWith("Bearer ") || auth === "Bearer ") {
      return apiError(
        "authentication_error",
        "No authentication credentials",
        401,
      );
    }
    if (!request.headers.get("anthropic-version")) {
      return apiError(
        "invalid_request_error",
        "anthropic-version required",
        400,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return apiError("invalid_request_error", "invalid JSON", 400);
    }
    const body = parsed as Record<string, unknown>;
    const directive = lastUserText(body).trim();

    const statusMatch = directive.match(/^mock:status:(\d{3})$/);
    if (statusMatch) {
      const status = Number(statusMatch[1]);
      const typeByStatus: Record<number, string> = {
        400: "invalid_request_error",
        401: "authentication_error",
        403: "permission_error",
        404: "not_found_error",
        429: "rate_limit_error",
        500: "api_error",
        529: "overloaded_error",
      };
      return apiError(
        typeByStatus[status] ?? "api_error",
        `mock forced status ${status}`,
        status,
      );
    }
    if (directive === "mock:hang") {
      await new Promise<void>((resolve) =>
        request.signal.addEventListener("abort", () => resolve(), {
          once: true,
        })
      );
      return new Response(null, { status: 204 });
    }

    if (typeof body.model !== "string" || !body.model) {
      return apiError("invalid_request_error", "model required", 400);
    }
    if (typeof body.max_tokens !== "number") {
      return apiError("invalid_request_error", "max_tokens required", 400);
    }
    if (!Array.isArray(body.messages) || !body.messages.length) {
      return apiError("invalid_request_error", "messages required", 400);
    }

    const isStream = body.stream === true ||
      url.searchParams.get("stream") === "1";
    const replyText = directive === "mock:echo" ? rawBody : "Hello from mock";
    const slow = directive.includes("mock:slow");

    if (isStream) {
      return new Response(sseStream(replyText, slow), {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        },
      });
    }
    return new Response(
      JSON.stringify({
        id: `msg_mock_${crypto.randomUUID().replaceAll("-", "")}`,
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5",
        content: [{ type: "text", text: replyText }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 5 },
        _echo: body,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  const server = Deno.serve({ hostname: "127.0.0.1", port: 0 }, handler);
  const addr = server.addr as Deno.NetAddr;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    recorded,
    async close() {
      // shutdown() stops accepting; in-flight sockets may keep it alive,
      // so also kill via a no-op — tests use fresh mocks per test.
      await server.shutdown();
    },
  };
}

// ---------------------------------------------------------------------------
// Proxy process harness
// ---------------------------------------------------------------------------

const PROXY_TOKEN = "proxy-secret-token";

interface LogRecord {
  event?: string;
  id?: string;
  method?: string;
  url?: string;
  upstream_url?: string;
  status?: number;
  headers?: Record<string, string[]>;
  upstream_headers?: Record<string, string[]>;
  body?: unknown;
  body_encoding?: string;
  body_bytes?: number;
  stream_end?: string;
  upstream_error?: string;
  ttfb_ms?: number;
  duration_ms?: number;
  [k: string]: unknown;
}

class ProxyProcess {
  child: Deno.ChildProcess;
  stdoutLines: string[] = [];
  stderrLines: string[] = [];
  logRecords: LogRecord[] = [];
  proxyReady: Promise<void>;

  constructor(child: Deno.ChildProcess) {
    this.child = child;
    const decoder = new TextDecoder();

    const drain = async (
      stream: ReadableStream<Uint8Array>,
      onLine: (line: string) => void,
    ) => {
      const reader = stream.getReader();
      let buffer = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buffer.indexOf("\n")) !== -1) {
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            if (line.trim()) onLine(line);
          }
        }
        if (buffer.trim()) onLine(buffer);
      } catch { /* stream closed */ }
    };

    let resolveReady!: () => void;
    this.proxyReady = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    drain(child.stdout, (line) => {
      this.stdoutLines.push(line);
      try {
        this.logRecords.push(JSON.parse(line) as LogRecord);
      } catch { /* non-JSON on stdout would be a proxy bug */ }
    });
    drain(child.stderr, (line) => {
      this.stderrLines.push(line);
      if (line.includes("am-proxy: listening on")) resolveReady();
    });
  }

  async waitForLogs(
    pred: (r: LogRecord[]) => boolean,
    timeoutMs = 5000,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred(this.logRecords)) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(
      `timed out waiting for logs; got ${
        JSON.stringify(this.logRecords)
      } stderr=${this.stderrLines.join(" | ")}`,
    );
  }

  async stop() {
    try {
      this.child.kill("SIGTERM");
    } catch { /* already dead */ }
    try {
      await Promise.race([
        this.child.status,
        new Promise((_, rej) =>
          setTimeout(() => rej(new Error("kill timeout")), 3000)
        ),
      ]);
    } catch {
      try {
        this.child.kill("SIGKILL");
      } catch { /* ignore */ }
    }
  }
}

/** Pick a free TCP port by binding port 0 and releasing it. */
async function freePort(): Promise<number> {
  const listener = await Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  listener.close();
  return port;
}

async function waitForPort(port: number, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const conn = await Deno.connect({ hostname: "127.0.0.1", port });
      conn.close();
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw new Error(`port ${port} never became connectable`);
}

interface Harness {
  mock: Awaited<ReturnType<typeof createMock>>;
  proxy: ProxyProcess;
  proxyUrl: string;
  stop: () => Promise<void>;
}

async function startHarness(
  overrides: Record<string, string> = {},
): Promise<Harness> {
  const mock = createMock();
  const proxyPort = await freePort();

  const scriptPath = new URL("./am-proxy.ts", import.meta.url).pathname;
  const env: Record<string, string> = {
    HOST: "127.0.0.1",
    PORT: String(proxyPort),
    ANTHROPIC_BASE_URL: mock.baseUrl,
    ANTHROPIC_AUTH_TOKEN: PROXY_TOKEN,
    ...overrides,
  };

  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-net",
      "--allow-env",
      "--no-prompt",
      scriptPath,
    ],
    // clearEnv: parent env may export ANTHROPIC_* (e.g. under Claude Code),
    // which would otherwise leak into the child and defeat missing-var tests.
    clearEnv: true,
    env,
    stdout: "piped",
    stderr: "piped",
  }).spawn();

  const proxy = new ProxyProcess(child);
  const proxyUrl = `http://127.0.0.1:${proxyPort}`;
  // The proxy prints its listen line after Deno.serve starts; also the port
  // is connectable slightly earlier. Wait for either signal so tests are
  // not flaky on slow CI.
  await Promise.race([
    proxy.proxyReady,
    waitForPort(proxyPort),
  ]);

  return {
    mock,
    proxy,
    proxyUrl,
    async stop() {
      await proxy.stop();
      await mock.close();
    },
  };
}

function messagesRequest(text: string, extra: Record<string, unknown> = {}) {
  return {
    model: "claude-sonnet-5",
    max_tokens: 128,
    messages: [{ role: "user", content: text }],
    ...extra,
  };
}

function postMessages(
  proxyUrl: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${proxyUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      authorization: "Bearer client-token-should-be-replaced",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

Deno.test("forwards non-streaming request and replaces Authorization", async () => {
  const h = await startHarness();
  try {
    const res = await postMessages(h.proxyUrl, messagesRequest("hello"));
    assertEquals(res.status, 200);
    const json = await res.json();
    assertEquals(json.type, "message");
    assertEquals(json.content[0].text, "Hello from mock");

    // Mock saw the proxy's token, not the client's.
    assertEquals(h.mock.recorded.length, 1);
    assertEquals(
      h.mock.recorded[0].headers["authorization"],
      `Bearer ${PROXY_TOKEN}`,
    );
    assertEquals(
      JSON.parse(h.mock.recorded[0].body).messages[0].content,
      "hello",
    );

    await h.proxy.waitForLogs((r) => r.some((x) => x.event === "response"));
    const reqLog = h.proxy.logRecords.find((x) => x.event === "request");
    const resLog = h.proxy.logRecords.find((x) => x.event === "response");
    assert(reqLog && resLog);
    assertEquals(reqLog.id, resLog.id);
    assertEquals(reqLog.method, "POST");
    assertEquals(resLog.status, 200);
    assertEquals(resLog.stream_end, "complete");
    assertEquals((resLog.body as { type?: string }).type, "message");
    assertEquals(reqLog.body_encoding, "json");
  } finally {
    await h.stop();
  }
});

Deno.test("replaces x-api-key and redacts credentials in logs", async () => {
  const h = await startHarness();
  try {
    const res = await fetch(`${h.proxyUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": "sk-ant-client-secret",
      },
      body: JSON.stringify(messagesRequest("hi")),
    });
    assertEquals(res.status, 200);
    await res.text();

    const upstream = h.mock.recorded[0];
    assertEquals(upstream.headers["authorization"], `Bearer ${PROXY_TOKEN}`);
    assert(
      !("x-api-key" in upstream.headers),
      "x-api-key must be stripped upstream",
    );

    await h.proxy.waitForLogs((r) => r.some((x) => x.event === "response"));
    const reqLog = h.proxy.logRecords.find((x) => x.event === "request")!;
    // Incoming credentials redacted; upstream Authorization also redacted.
    assertEquals(reqLog.headers?.["x-api-key"], ["<redacted>"]);
    assertEquals(reqLog.upstream_headers?.["authorization"], ["<redacted>"]);
    // Raw secrets must not appear anywhere in the JSONL.
    for (const line of h.proxy.stdoutLines) {
      assert(
        !line.includes("sk-ant-client-secret"),
        "client key leaked into logs",
      );
      assert(!line.includes(PROXY_TOKEN), "proxy token leaked into logs");
    }
  } finally {
    await h.stop();
  }
});

Deno.test("streams SSE through unchanged and logs full body", async () => {
  const h = await startHarness();
  try {
    const res = await postMessages(
      h.proxyUrl,
      messagesRequest("stream please", { stream: true }),
    );
    assertEquals(res.status, 200);
    assertStringIncludes(
      res.headers.get("content-type") ?? "",
      "text/event-stream",
    );
    const text = await res.text();
    assertStringIncludes(text, "event: message_start");
    assertStringIncludes(text, "event: content_block_delta");
    assertStringIncludes(text, "Hello fr");
    assertStringIncludes(text, "event: message_stop");

    await h.proxy.waitForLogs((r) =>
      r.some((x) => x.event === "response" && x.stream_end === "complete")
    );
    const resLog = h.proxy.logRecords.find((x) => x.event === "response")!;
    assertEquals(resLog.stream_end, "complete");
    assertStringIncludes(String(resLog.body), "message_stop");
    assertEquals(resLog.body_encoding, "utf8");
  } finally {
    await h.stop();
  }
});

Deno.test("passes through upstream error status and body", async () => {
  const h = await startHarness();
  try {
    const res = await postMessages(
      h.proxyUrl,
      messagesRequest("mock:status:529"),
    );
    assertEquals(res.status, 529);
    const json = await res.json();
    assertEquals(json.type, "error");
    assertEquals(json.error.type, "overloaded_error");

    await h.proxy.waitForLogs((r) => r.some((x) => x.event === "response"));
    const resLog = h.proxy.logRecords.find((x) => x.event === "response")!;
    assertEquals(resLog.status, 529);
    assertEquals((resLog.body as { type?: string }).type, "error");
  } finally {
    await h.stop();
  }
});

Deno.test("returns 502 when upstream is unreachable", async () => {
  const deadPort = await freePort();
  const h = await startHarness({
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${deadPort}`,
  });
  try {
    const res = await postMessages(h.proxyUrl, messagesRequest("hello"));
    assertEquals(res.status, 502);
    const json = await res.json();
    assertEquals(json.type, "error");
    assertEquals(json.error.type, "api_error");
    assertStringIncludes(json.error.message, "upstream request failed");

    await h.proxy.waitForLogs((r) => r.some((x) => x.event === "response"));
    const resLog = h.proxy.logRecords.find((x) => x.event === "response")!;
    assertEquals(resLog.status, 502);
    assertEquals(resLog.stream_end, "upstream_error");
    assert(resLog.upstream_error, "upstream_error detail must be logged");
  } finally {
    await h.stop();
  }
});

Deno.test("preserves query string and base-URL path prefix", async () => {
  const h = await startHarness();
  try {
    const res = await fetch(`${h.proxyUrl}/v1/messages?beta=true&foo=bar`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(messagesRequest("hello")),
    });
    // Mock only serves /v1/messages (no query dependence), so 200 proves the
    // proxy constructed a valid upstream URL; assert the recorded URL keeps
    // the query string.
    assertEquals(res.status, 200);
    await res.text();
    assertStringIncludes(h.mock.recorded[0].url, "beta=true");

    await h.proxy.waitForLogs((r) => r.some((x) => x.event === "request"));
    const reqLog = h.proxy.logRecords.find((x) => x.event === "request")!;
    assertStringIncludes(String(reqLog.upstream_url), "beta=true");
  } finally {
    await h.stop();
  }
});

Deno.test("base-URL path prefix is preserved", async () => {
  // Point the proxy at mock + "/prefix"; the mock will 404 (it only knows
  // /v1/messages), but the recorded upstream URL proves prefixing.
  const mock = createMock();
  const proxyPort = await freePort();
  const scriptPath = new URL("./am-proxy.ts", import.meta.url).pathname;
  const child = new Deno.Command(Deno.execPath(), {
    args: ["run", "--allow-net", "--allow-env", "--no-prompt", scriptPath],
    clearEnv: true,
    env: {
      HOST: "127.0.0.1",
      PORT: String(proxyPort),
      ANTHROPIC_BASE_URL: `${mock.baseUrl}/prefix`,
      ANTHROPIC_AUTH_TOKEN: PROXY_TOKEN,
    },
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const proxy = new ProxyProcess(child);
  try {
    await waitForPort(proxyPort);
    const res = await postMessages(
      `http://127.0.0.1:${proxyPort}`,
      messagesRequest("hello"),
    );
    assertEquals(res.status, 404);
    await res.text();
    assertStringIncludes(mock.recorded[0].url, "/prefix/v1/messages");
  } finally {
    await proxy.stop();
    await mock.close();
  }
});

Deno.test("client disconnect aborts upstream and logs client_cancel", async () => {
  const h = await startHarness();
  try {
    const controller = new AbortController();
    const requestPromise = fetch(`${h.proxyUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(messagesRequest("mock:hang")),
      signal: controller.signal,
    });
    // Give the proxy time to reach the (hanging) mock, then disconnect.
    await new Promise((r) => setTimeout(r, 400));
    controller.abort();
    await requestPromise.catch(() => {/* expected abort */});

    await h.proxy.waitForLogs(
      (r) =>
        r.some((x) =>
          x.event === "response" && x.stream_end === "client_cancel"
        ),
      8000,
    );
    const resLog = h.proxy.logRecords.find(
      (x) => x.event === "response" && x.stream_end === "client_cancel",
    )!;
    assertEquals(resLog.status, 499);
  } finally {
    await h.stop();
  }
});

Deno.test("proxies non-JSON and empty bodies without mangling", async () => {
  const h = await startHarness();
  try {
    // A request the mock rejects (invalid JSON) still proves the proxy
    // forwards bytes verbatim and logs them as utf8.
    const res = await postMessages(h.proxyUrl, "not-json{{{");
    assertEquals(res.status, 400);
    await res.text();

    await h.proxy.waitForLogs((r) => r.some((x) => x.event === "request"));
    const reqLog = h.proxy.logRecords.find((x) => x.event === "request")!;
    assertEquals(reqLog.body, "not-json{{{");
    assertEquals(reqLog.body_encoding, "utf8");
    assertEquals(h.mock.recorded[0].body, "not-json{{{");
  } finally {
    await h.stop();
  }
});

Deno.test("forwards arbitrary methods and paths", async () => {
  const h = await startHarness();
  try {
    const res = await fetch(`${h.proxyUrl}/v1/models`, {
      method: "GET",
      headers: { "anthropic-version": "2023-06-01" },
    });
    assertEquals(res.status, 404); // mock: unknown path
    await res.text();
    assertEquals(h.mock.recorded[0].method, "GET");
    assertStringIncludes(h.mock.recorded[0].url, "/v1/models");

    await h.proxy.waitForLogs((r) => r.some((x) => x.event === "request"));
    const reqLog = h.proxy.logRecords.find((x) => x.event === "request")!;
    assertEquals(reqLog.method, "GET");
    assertEquals(reqLog.body_encoding, "none");
    assertEquals(reqLog.body_bytes, 0);
  } finally {
    await h.stop();
  }
});

// ---------------------------------------------------------------------------
// Startup validation: proxy must refuse to start without required envλούν
// ---------------------------------------------------------------------------

async function runProxyExpectExit(
  env: Record<string, string>,
): Promise<{ code: number; stderr: string }> {
  const scriptPath = new URL("./am-proxy.ts", import.meta.url).pathname;
  const output = await new Deno.Command(Deno.execPath(), {
    args: ["run", "--allow-net", "--allow-env", "--no-prompt", scriptPath],
    clearEnv: true,
    env,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return {
    code: output.code,
    stderr: new TextDecoder().decode(output.stderr),
  };
}

const BASE_ENV: Record<string, string> = {
  HOST: "127.0.0.1",
  PORT: "18999",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
  ANTHROPIC_AUTH_TOKEN: "x",
};

Deno.test("refuses to start when a required env var is missing", async () => {
  for (
    const name of ["HOST", "PORT", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"]
  ) {
    const env = { ...BASE_ENV };
    delete env[name];
    const { code, stderr } = await runProxyExpectExit(env);
    assertEquals(code, 1, `expected exit 1 when ${name} missing`);
    assertStringIncludes(stderr, name);
  }
});

Deno.test("refuses to start with invalid PORT or base URL", async () => {
  const badPort = await runProxyExpectExit({ ...BASE_ENV, PORT: "not-a-port" });
  assertEquals(badPort.code, 1);
  assertStringIncludes(badPort.stderr, "PORT");

  const badUrl = await runProxyExpectExit({
    ...BASE_ENV,
    ANTHROPIC_BASE_URL: "not a url",
  });
  assertEquals(badUrl.code, 1);
  assertStringIncludes(badUrl.stderr, "ANTHROPIC_BASE_URL");

  const ftpUrl = await runProxyExpectExit({
    ...BASE_ENV,
    ANTHROPIC_BASE_URL: "ftp://example.com",
  });
  assertEquals(ftpUrl.code, 1);
  assertStringIncludes(ftpUrl.stderr, "http");
});
