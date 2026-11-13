#!/usr/bin/env -S deno run --allow-net --allow-env
/**
 * Mock Anthropic Messages API upstream for tests.
 *
 * Implements the shapes from the docs (fetched 2026-11-12):
 *   POST /v1/messages            non-streaming Message JSON
 *   POST /v1/messages?stream=1   (or body {"stream":true}) SSE event stream
 *   Errors: {"type":"error","error":{"type","message"},"request_id"}
 *
 * Env:
 *   MOCK_HOST   default 127.0.0.1
 *   MOCK_PORT   default 0 (ephemeral; prints "listening on ...:<port>" to stderr)
 *
 * Test controls (via request body; each exact string in the *last* user
 * message's text content):
 *   "mock:echo"     -> reply text is the full request JSON, verbatim
 *   "mock:slow"     -> streaming: sleep 300ms between SSE events
 *   "mock:status:NNN" -> respond with HTTP NNN + synthetic API error
 *   "mock:hang"     -> never respond (until the client goes away)
 *   default         -> canned "Hello from mock" message
 *
 * Also records every request; `GET /__requests` returns them as JSON
 * (test-only endpoint, not part of the real API).
 */

const host = Deno.env.get("MOCK_HOST")?.trim() || "127.0.0.1";
const portRaw = Deno.env.get("MOCK_PORT")?.trim() || "0";
const port = Number(portRaw);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`mock: MOCK_PORT must be an integer 0-65535 (got ${portRaw})`);
  Deno.exit(1);
}

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}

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
        "anthropic-version": "2023-06-01",
      },
    },
  );
}

function messageBody(requestJson: unknown, text: string) {
  return {
    id: `msg_mock_${crypto.randomUUID().replaceAll("-", "")}`,
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
    _echo: requestJson,
  };
}

/** Extract the last user message's text, for test-control directives. */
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
        const texts = c.filter((b) => (b as { type?: string })?.type === "text")
          .map((b) => (b as { text?: string }).text ?? "");
        if (texts.length) return texts.join("\n");
      }
      return "";
    }
  } catch { /* fall through */ }
  return "";
}

function sse(
  events: Array<[string, unknown]>,
  slow: boolean,
): ReadableStream<Uint8Array> {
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

function streamEvents(text: string, slow: boolean): ReadableStream<Uint8Array> {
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
  return sse(events, slow);
}

async function handler(request: Request): Promise<Response> {
  const url = new URL(request.url);

  if (url.pathname === "/__requests" && request.method === "GET") {
    return Response.json(recorded);
  }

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
    return apiError(
      "not_found_error",
      `The requested resource could not be found: ${url.pathname}`,
      404,
    );
  }
  if (request.method !== "POST") {
    return apiError(
      "invalid_request_error",
      `Method ${request.method} not allowed`,
      405,
    );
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
      "anthropic-version header is required",
      400,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return apiError(
      "invalid_request_error",
      "Request body is not valid JSON",
      400,
    );
  }
  const body = parsed as Record<string, unknown>;

  // Test controls from the last user message text.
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
    await new Promise<void>((resolve) => {
      request.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    return new Response(null, { status: 204 });
  }

  // Minimal validation of the required fields the real API enforces.
  if (typeof body.model !== "string" || body.model.length === 0) {
    return apiError("invalid_request_error", "model: value is required", 400);
  }
  if (typeof body.max_tokens !== "number" || body.max_tokens < 0) {
    return apiError(
      "invalid_request_error",
      "max_tokens: value is required and must be a non-negative number",
      400,
    );
  }
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return apiError(
      "invalid_request_error",
      "messages: value is required and must be a non-empty array",
      400,
    );
  }

  const isStream = body.stream === true ||
    url.searchParams.get("stream") === "1";
  const replyText = directive === "mock:echo" ? rawBody : "Hello from mock";
  const slow = directive.includes("mock:slow");

  if (isStream) {
    return new Response(streamEvents(replyText, slow), {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "request-id": `req_mock_${crypto.randomUUID().replaceAll("-", "")}`,
      },
    });
  }

  return new Response(JSON.stringify(messageBody(body, replyText)), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "request-id": `req_mock_${crypto.randomUUID().replaceAll("-", "")}`,
      "anthropic-version": "2023-06-01",
    },
  });
}

const server = Deno.serve(
  {
    hostname: host,
    port,
    onListen: ({ hostname, port: p }) => {
      console.error(`mock: listening on http://${hostname}:${p}`);
    },
  },
  handler,
);

await server.finished;
