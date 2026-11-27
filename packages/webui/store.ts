/**
 * In-memory store of request/response pairs, keyed by am-proxy's record id.
 */

import {
  type EntrySummary,
  isObject,
  type LogRecord,
  type Message,
  parseResponse,
  type RequestRecord,
  type ResponseRecord,
  summarize,
} from "./anthropic.ts";

export interface Entry {
  id: string;
  request: RequestRecord | null;
  response: ResponseRecord | null;
  summary: EntrySummary;
}

export interface EntryDetail {
  summary: EntrySummary;
  request: RequestRecord | null;
  response: ResponseRecord | null;
  /** Response message, reassembled from SSE when the response streamed. */
  response_message: Message | null;
  response_error: unknown;
  response_event_count?: number;
}

export type StoreEvent =
  | { type: "entry"; summary: EntrySummary }
  | { type: "remove"; id: string }
  | { type: "input"; open: boolean };

export class Store {
  #entries = new Map<string, Entry>();
  #listeners = new Set<(event: StoreEvent) => void>();
  #inputOpen = true;

  constructor(readonly maxEntries = 0) {}

  get inputOpen(): boolean {
    return this.#inputOpen;
  }

  get size(): number {
    return this.#entries.size;
  }

  /** Summaries in arrival order. */
  summaries(): EntrySummary[] {
    return [...this.#entries.values()].map((entry) => entry.summary);
  }

  detail(id: string): EntryDetail | undefined {
    const entry = this.#entries.get(id);
    if (!entry) return undefined;
    const parsed = entry.response ? parseResponse(entry.response) : null;
    return {
      summary: entry.summary,
      request: entry.request,
      response: entry.response,
      response_message: parsed?.message ?? null,
      response_error: parsed?.error ?? null,
      response_event_count: parsed?.event_count,
    };
  }

  subscribe(listener: (event: StoreEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Adds one parsed log line. Returns false if it is not a proxy record. */
  ingest(record: unknown): boolean {
    if (!isObject(record) || typeof record.id !== "string") return false;
    if (record.event !== "request" && record.event !== "response") {
      return false;
    }
    const log = record as unknown as LogRecord;

    let entry = this.#entries.get(log.id);
    if (!entry) {
      entry = { id: log.id, request: null, response: null } as Entry;
      this.#entries.set(log.id, entry);
    }
    if (log.event === "request") entry.request = log;
    else entry.response = log;
    entry.summary = summarize(entry.id, entry.request, entry.response);
    this.#emit({ type: "entry", summary: entry.summary });
    this.#evict();
    return true;
  }

  closeInput(): void {
    this.#inputOpen = false;
    this.#emit({ type: "input", open: false });
  }

  #evict(): void {
    if (this.maxEntries <= 0) return;
    while (this.#entries.size > this.maxEntries) {
      const oldest = this.#entries.keys().next().value!;
      this.#entries.delete(oldest);
      this.#emit({ type: "remove", id: oldest });
    }
  }

  #emit(event: StoreEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch (error) {
        console.error("am-proxy-webui: listener failed:", error);
      }
    }
  }
}
