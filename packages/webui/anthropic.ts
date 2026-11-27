/**
 * Interpretation of am-proxy log records in terms of the Anthropic Messages
 * API: summarizing requests/responses and reassembling streamed (SSE)
 * responses into a single Message object.
 */

export type Headers = Record<string, string[]>;

export interface BodyFields {
  body: unknown;
  body_encoding: "json" | "utf8" | "base64" | "none";
  body_bytes: number;
}

/** `event: "request"` line written by am-proxy. */
export interface RequestRecord extends BodyFields {
  ts: string;
  event: "request";
  id: string;
  remote_addr?: string;
  method: string;
  url: string;
  upstream_url?: string;
  headers: Headers;
  upstream_headers?: Headers;
}

/** `event: "response"` line written by am-proxy. */
export interface ResponseRecord extends BodyFields {
  ts: string;
  event: "response";
  id: string;
  remote_addr?: string;
  status: number;
  status_text?: string;
  headers: Headers;
  ttfb_ms?: number;
  duration_ms?: number;
  stream_end?: "complete" | "upstream_error" | "client_cancel";
  error?: string;
  upstream_error?: string;
  proxy_error?: string;
}

export type LogRecord = RequestRecord | ResponseRecord;

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  [key: string]: unknown;
}

export interface ContentBlock {
  type: string;
  [key: string]: unknown;
}

export interface Message {
  id?: string;
  type?: string;
  role?: string;
  model?: string;
  content: ContentBlock[];
  stop_reason?: string | null;
  stop_sequence?: string | null;
  usage?: Usage;
  [key: string]: unknown;
}

export interface ReassembledStream {
  /** The message rebuilt from the events; null if no message_start was seen. */
  message: Message | null;
  /** Number of SSE events parsed. */
  event_count: number;
  /** Payloads of `event: error` frames. */
  errors: unknown[];
}

/** Compact, list-friendly view of one request/response pair. */
export interface EntrySummary {
  id: string;
  seq: number;
  ts: string;
  method: string;
  path: string;
  remote_addr?: string;
  pending: boolean;
  request_bytes: number;
  model?: string;
  stream?: boolean;
  message_count?: number;
  tool_count?: number;
  max_tokens?: number;
  status?: number;
  status_text?: string;
  stream_end?: string;
  ttfb_ms?: number;
  duration_ms?: number;
  response_bytes?: number;
  response_model?: string;
  usage?: Usage;
  stop_reason?: string | null;
  error?: string;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Splits an SSE body into `{event, data}` frames (data lines joined by \n). */
export function parseSse(text: string): { event: string; data: string }[] {
  const frames: { event: string; data: string }[] = [];
  for (const chunk of text.split(/\r\n\r\n|\n\n|\r\r/)) {
    let event = "message";
    const data: string[] = [];
    for (const line of chunk.split(/\r\n|\n|\r/)) {
      if (line === "" || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
    if (data.length > 0) frames.push({ event, data: data.join("\n") });
  }
  return frames;
}

/**
 * Rebuilds the final Message from a Messages API event stream, applying
 * text/thinking/signature/input_json/citations deltas and message_delta.
 */
export function reassembleStream(text: string): ReassembledStream {
  let message: Message | null = null;
  const errors: unknown[] = [];
  const partialJson = new Map<number, string>();
  let eventCount = 0;

  const finishBlock = (index: number) => {
    const partial = partialJson.get(index);
    const block = message?.content[index];
    if (partial === undefined || !block) return;
    partialJson.delete(index);
    if (partial === "") return;
    try {
      block.input = JSON.parse(partial);
    } catch {
      // Truncated stream: keep what arrived so it can still be inspected.
      block.input = partial;
    }
  };

  for (const frame of parseSse(text)) {
    let data: unknown;
    try {
      data = JSON.parse(frame.data);
    } catch {
      continue;
    }
    if (!isObject(data)) continue;
    eventCount += 1;
    const type = typeof data.type === "string" ? data.type : frame.event;

    switch (type) {
      case "message_start": {
        if (isObject(data.message)) {
          message = structuredClone(data.message) as Message;
          if (!Array.isArray(message.content)) message.content = [];
        }
        break;
      }
      case "content_block_start": {
        if (!message || typeof data.index !== "number") break;
        if (isObject(data.content_block)) {
          message.content[data.index] = structuredClone(
            data.content_block,
          ) as ContentBlock;
        }
        break;
      }
      case "content_block_delta": {
        if (!message || typeof data.index !== "number") break;
        const block = message.content[data.index];
        const delta = data.delta;
        if (!block || !isObject(delta)) break;
        switch (delta.type) {
          case "text_delta":
            block.text = String(block.text ?? "") + String(delta.text ?? "");
            break;
          case "compaction_delta":
            // Carries the block's full content, not a fragment.
            if (delta.content !== undefined && delta.content !== null) {
              block.content = delta.content;
            }
            if (
              delta.encrypted_content !== undefined &&
              delta.encrypted_content !== null
            ) {
              block.encrypted_content = delta.encrypted_content;
            }
            break;
          case "thinking_delta":
            block.thinking = String(block.thinking ?? "") +
              String(delta.thinking ?? "");
            break;
          case "signature_delta":
            block.signature = String(block.signature ?? "") +
              String(delta.signature ?? "");
            break;
          case "input_json_delta":
            partialJson.set(
              data.index,
              (partialJson.get(data.index) ?? "") +
                String(delta.partial_json ?? ""),
            );
            break;
          case "citations_delta": {
            const citations = Array.isArray(block.citations)
              ? block.citations
              : [];
            citations.push(delta.citation);
            block.citations = citations;
            break;
          }
        }
        break;
      }
      case "content_block_stop": {
        if (typeof data.index === "number") finishBlock(data.index);
        break;
      }
      case "message_delta": {
        if (!message) break;
        // delta: stop_reason, stop_sequence, stop_details, container.
        if (isObject(data.delta)) Object.assign(message, data.delta);
        // Top-level siblings of delta that also belong on the final message.
        for (const key of ["context_management", "input_transformations"]) {
          if (data[key] !== undefined) message[key] = data[key];
        }
        // Usage counts are cumulative; null means "not reported in this
        // event", so it must not clobber the value from message_start.
        if (isObject(data.usage)) {
          const usage: Usage = { ...message.usage };
          for (const [key, value] of Object.entries(data.usage)) {
            if (value !== null && value !== undefined) usage[key] = value;
          }
          message.usage = usage;
        }
        break;
      }
      case "error": {
        errors.push(data.error ?? data);
        break;
      }
    }
  }

  for (const index of [...partialJson.keys()]) finishBlock(index);
  if (message) message.content = message.content.filter(Boolean);
  return { message, event_count: eventCount, errors };
}

function isEventStream(record: ResponseRecord): boolean {
  return (record.headers["content-type"] ?? []).some((value) =>
    value.toLowerCase().includes("text/event-stream")
  );
}

export interface ParsedResponse {
  /** The Message (non-streaming body, or reassembled from the stream). */
  message: Message | null;
  /** Anthropic-style error payload (`{type: "error", error: {...}}`), if any. */
  error: unknown;
  streamed: boolean;
  event_count?: number;
}

export function parseResponse(record: ResponseRecord): ParsedResponse {
  if (record.body_encoding === "utf8" && isEventStream(record)) {
    const stream = reassembleStream(String(record.body));
    return {
      message: stream.message,
      error: stream.errors.at(-1) ?? null,
      streamed: true,
      event_count: stream.event_count,
    };
  }
  if (record.body_encoding === "json" && isObject(record.body)) {
    const body = record.body;
    if (body.type === "error") {
      return { message: null, error: body.error ?? body, streamed: false };
    }
    if (body.type === "message" || Array.isArray(body.content)) {
      return { message: body as Message, error: null, streamed: false };
    }
  }
  return { message: null, error: null, streamed: false };
}

/** Sequence number from am-proxy's `<counter>-<uuid>` ids. */
export function idSequence(id: string): number {
  const n = Number.parseInt(id, 10);
  return Number.isFinite(n) ? n : 0;
}

function describeError(error: unknown): string | undefined {
  if (error === null || error === undefined) return undefined;
  if (isObject(error)) {
    // Prefer the specific error_code when the API provides one.
    const code = isObject(error.details) &&
        typeof error.details.error_code === "string"
      ? error.details.error_code
      : "";
    const type = code || (typeof error.type === "string" ? error.type : "");
    const message = typeof error.message === "string" ? error.message : "";
    return [type, message].filter(Boolean).join(": ") || JSON.stringify(error);
  }
  return String(error);
}

export function summarize(
  id: string,
  request: RequestRecord | null,
  response: ResponseRecord | null,
): EntrySummary {
  const summary: EntrySummary = {
    id,
    seq: idSequence(id),
    ts: request?.ts ?? response?.ts ?? "",
    method: request?.method ?? "?",
    path: "?",
    remote_addr: request?.remote_addr ?? response?.remote_addr,
    pending: response === null,
    request_bytes: request?.body_bytes ?? 0,
  };

  if (request) {
    try {
      const url = new URL(request.url);
      summary.path = url.pathname + url.search;
    } catch {
      summary.path = request.url;
    }
    const body = request.body_encoding === "json" ? request.body : null;
    if (isObject(body)) {
      if (typeof body.model === "string") summary.model = body.model;
      if (typeof body.stream === "boolean") summary.stream = body.stream;
      if (typeof body.max_tokens === "number") {
        summary.max_tokens = body.max_tokens;
      }
      if (Array.isArray(body.messages)) {
        summary.message_count = body.messages.length;
      }
      if (Array.isArray(body.tools)) summary.tool_count = body.tools.length;
    }
  }

  if (response) {
    summary.status = response.status;
    summary.status_text = response.status_text;
    summary.stream_end = response.stream_end;
    summary.ttfb_ms = response.ttfb_ms;
    summary.duration_ms = response.duration_ms;
    summary.response_bytes = response.body_bytes;

    const parsed = parseResponse(response);
    if (parsed.streamed) summary.stream = true;
    if (parsed.message) {
      if (parsed.message.usage) summary.usage = parsed.message.usage;
      if (parsed.message.stop_reason !== undefined) {
        summary.stop_reason = parsed.message.stop_reason;
      }
      if (typeof parsed.message.model === "string") {
        summary.response_model = parsed.message.model;
        summary.model ??= parsed.message.model;
      }
    } else if (
      isObject(response.body) && typeof response.body.input_tokens === "number"
    ) {
      // /v1/messages/count_tokens
      summary.usage = { input_tokens: response.body.input_tokens };
    }
    summary.error = describeError(parsed.error) ??
      response.upstream_error ?? response.proxy_error ?? response.error;
  }
  return summary;
}
