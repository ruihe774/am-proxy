import { assertEquals } from "@std/assert";
import {
  parseSse,
  reassembleStream,
  type RequestRecord,
  type ResponseRecord,
  summarize,
} from "./anthropic.ts";

function sse(events: Record<string, unknown>[]): string {
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join("");
}

const STREAM = sse([
  {
    type: "message_start",
    message: {
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-test",
      content: [],
      stop_reason: null,
      usage: {
        input_tokens: 12,
        cache_read_input_tokens: 100,
        output_tokens: 1,
      },
    },
  },
  {
    type: "content_block_start",
    index: 0,
    content_block: { type: "thinking", thinking: "" },
  },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "Let me " },
  },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "think." },
  },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "signature_delta", signature: "sig" },
  },
  { type: "content_block_stop", index: 0 },
  { type: "ping" },
  {
    type: "content_block_start",
    index: 1,
    content_block: { type: "text", text: "" },
  },
  {
    type: "content_block_delta",
    index: 1,
    delta: { type: "text_delta", text: "Hello" },
  },
  {
    type: "content_block_delta",
    index: 1,
    delta: { type: "text_delta", text: " world" },
  },
  { type: "content_block_stop", index: 1 },
  {
    type: "content_block_start",
    index: 2,
    content_block: { type: "tool_use", id: "toolu_1", name: "Bash", input: {} },
  },
  {
    type: "content_block_delta",
    index: 2,
    delta: { type: "input_json_delta", partial_json: '{"command":' },
  },
  {
    type: "content_block_delta",
    index: 2,
    delta: { type: "input_json_delta", partial_json: '"ls"}' },
  },
  { type: "content_block_stop", index: 2 },
  {
    type: "message_delta",
    delta: { stop_reason: "tool_use", stop_sequence: null },
    // Per the API docs, delta usage fields are nullable when not reported.
    usage: {
      input_tokens: null,
      cache_read_input_tokens: null,
      output_tokens: 42,
    },
    context_management: { applied_edits: [] },
  },
  { type: "message_stop" },
]);

Deno.test("parseSse handles CRLF, comments, and multi-line data", () => {
  const frames = parseSse(
    ": comment\r\nevent: a\r\ndata: 1\r\ndata: 2\r\n\r\ndata: x\n\n",
  );
  assertEquals(frames, [
    { event: "a", data: "1\n2" },
    { event: "message", data: "x" },
  ]);
});

Deno.test("reassembleStream rebuilds the final message", () => {
  const { message, event_count, errors } = reassembleStream(STREAM);
  assertEquals(event_count, 17);
  assertEquals(errors, []);
  assertEquals(message?.content, [
    { type: "thinking", thinking: "Let me think.", signature: "sig" },
    { type: "text", text: "Hello world" },
    { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } },
  ]);
  assertEquals(message?.stop_reason, "tool_use");
  assertEquals(message?.context_management, { applied_edits: [] });
  assertEquals(message?.usage, {
    input_tokens: 12,
    cache_read_input_tokens: 100,
    output_tokens: 42,
  });
});

Deno.test("reassembleStream applies compaction_delta", () => {
  const { message } = reassembleStream(sse([
    {
      type: "message_start",
      message: { id: "m", role: "assistant", content: [] },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "compaction", content: null },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: {
        type: "compaction_delta",
        content: "Summary so far",
        encrypted_content: "enc",
      },
    },
    { type: "content_block_stop", index: 0 },
  ]));
  assertEquals(message?.content, [
    { type: "compaction", content: "Summary so far", encrypted_content: "enc" },
  ]);
});

Deno.test("reassembleStream keeps truncated tool input and errors", () => {
  const text = sse([
    {
      type: "message_start",
      message: { id: "m", role: "assistant", content: [] },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "t", name: "Read", input: {} },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"file_pa' },
    },
    {
      type: "error",
      error: { type: "overloaded_error", message: "Overloaded" },
    },
  ]);
  const { message, errors } = reassembleStream(text);
  assertEquals(message?.content[0].input, '{"file_pa');
  assertEquals(errors, [{ type: "overloaded_error", message: "Overloaded" }]);
});

const request: RequestRecord = {
  ts: "2026-01-01T00:00:00.000Z",
  event: "request",
  id: "7-abc",
  method: "POST",
  url: "http://127.0.0.1:8787/v1/messages?beta=true",
  headers: {},
  body: {
    model: "claude-test",
    max_tokens: 100,
    stream: true,
    messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "Bash" }],
  },
  body_encoding: "json",
  body_bytes: 123,
};

Deno.test("summarize: pending request", () => {
  const s = summarize("7-abc", request, null);
  assertEquals(s.seq, 7);
  assertEquals(s.pending, true);
  assertEquals(s.path, "/v1/messages?beta=true");
  assertEquals(s.model, "claude-test");
  assertEquals(s.stream, true);
  assertEquals(s.message_count, 1);
  assertEquals(s.tool_count, 1);
});

Deno.test("summarize: streamed response", () => {
  const response: ResponseRecord = {
    ts: "2026-01-01T00:00:01.000Z",
    event: "response",
    id: "7-abc",
    status: 200,
    headers: { "content-type": ["text/event-stream; charset=utf-8"] },
    body: STREAM,
    body_encoding: "utf8",
    body_bytes: STREAM.length,
    ttfb_ms: 100,
    duration_ms: 900,
    stream_end: "complete",
  };
  const s = summarize("7-abc", request, response);
  assertEquals(s.pending, false);
  assertEquals(s.usage?.output_tokens, 42);
  assertEquals(s.stop_reason, "tool_use");
  assertEquals(s.error, undefined);
});

Deno.test("summarize: error response", () => {
  const response: ResponseRecord = {
    ts: "2026-01-01T00:00:01.000Z",
    event: "response",
    id: "7-abc",
    status: 529,
    headers: { "content-type": ["application/json"] },
    body: {
      type: "error",
      error: { type: "overloaded_error", message: "Overloaded" },
    },
    body_encoding: "json",
    body_bytes: 80,
    stream_end: "complete",
  };
  const s = summarize("7-abc", request, response);
  assertEquals(s.status, 529);
  assertEquals(s.error, "overloaded_error: Overloaded");
});

Deno.test("summarize: prefers error.details.error_code", () => {
  const response: ResponseRecord = {
    ts: "2026-01-01T00:00:01.000Z",
    event: "response",
    id: "7-abc",
    status: 400,
    headers: { "content-type": ["application/json"] },
    body: {
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "Image too large",
        details: { error_code: "image_dimensions_too_large" },
      },
    },
    body_encoding: "json",
    body_bytes: 120,
    stream_end: "complete",
  };
  const s = summarize("7-abc", request, response);
  assertEquals(s.error, "image_dimensions_too_large: Image too large");
});
