/**
 * HTTP surface of the webui: static assets, a JSON API, and a Server-Sent
 * Events feed that pushes entry summaries as records arrive.
 *
 *   GET /                  the single-page UI
 *   GET /api/entries       all summaries (arrival order)
 *   GET /api/entries/:id   full request/response records for one entry
 *   GET /api/events        SSE: `snapshot`, then `entry` / `remove` / `input`
 */

import type { Store, StoreEvent } from "./store.ts";

export interface StaticAsset {
  body: Uint8Array<ArrayBuffer>;
  contentType: string;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

const STATIC_FILES = ["index.html", "app.js", "app.css", "favicon.svg"];

/** Reads the UI assets once, so no file access is needed after startup. */
export async function loadStatic(
  dir: URL = new URL("./static/", import.meta.url),
): Promise<Map<string, StaticAsset>> {
  const assets = new Map<string, StaticAsset>();
  for (const name of STATIC_FILES) {
    const body = await Deno.readFile(new URL(name, dir));
    const ext = name.slice(name.lastIndexOf("."));
    assets.set(`/${name}`, {
      body,
      contentType: CONTENT_TYPES[ext] ?? "application/octet-stream",
    });
  }
  assets.set("/", assets.get("/index.html")!);
  return assets;
}

// Page content is attacker-influenced (prompts, tool output); the UI renders
// it as text, and this policy forbids anything but our own scripts regardless.
const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

const LOOPBACK_NAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLoopback(hostname: string): boolean {
  return LOOPBACK_NAMES.has(hostname.toLowerCase()) ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname);
}

function hostnameOf(hostHeader: string): string {
  if (hostHeader.startsWith("[")) {
    return hostHeader.slice(0, hostHeader.indexOf("]") + 1);
  }
  const colon = hostHeader.lastIndexOf(":");
  return colon === -1 ? hostHeader : hostHeader.slice(0, colon);
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...SECURITY_HEADERS,
      "content-type": "application/json; charset=utf-8",
    },
  });
}

const encoder = new TextEncoder();

function sseFrame(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function eventStream(store: Store, keepAliveMs: number): Response {
  let unsubscribe = () => {};
  let timer: ReturnType<typeof setInterval> | undefined;
  const cleanup = () => {
    unsubscribe();
    clearInterval(timer);
  };

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (chunk: Uint8Array) => {
        try {
          controller.enqueue(chunk);
        } catch {
          cleanup();
        }
      };
      send(sseFrame("snapshot", {
        entries: store.summaries(),
        input_open: store.inputOpen,
      }));
      unsubscribe = store.subscribe((event: StoreEvent) => {
        switch (event.type) {
          case "entry":
            send(sseFrame("entry", event.summary));
            break;
          case "remove":
            send(sseFrame("remove", { id: event.id }));
            break;
          case "input":
            send(sseFrame("input", { open: event.open }));
            break;
        }
      });
      timer = setInterval(
        () => send(encoder.encode(": ping\n\n")),
        keepAliveMs,
      );
    },
    cancel: cleanup,
  });

  return new Response(body, {
    headers: {
      ...SECURITY_HEADERS,
      "content-type": "text/event-stream; charset=utf-8",
      "x-accel-buffering": "no",
    },
  });
}

export interface HandlerOptions {
  store: Store;
  assets: Map<string, StaticAsset>;
  /** When set, requests whose Host is not loopback are rejected (DNS rebinding). */
  loopbackOnly: boolean;
  keepAliveMs?: number;
}

export function createHandler(
  options: HandlerOptions,
): (request: Request) => Response {
  const { store, assets, loopbackOnly, keepAliveMs = 15_000 } = options;

  return (request) => {
    if (loopbackOnly) {
      const host = request.headers.get("host");
      if (host === null || !isLoopback(hostnameOf(host))) {
        return new Response("forbidden host\n", { status: 403 });
      }
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("method not allowed\n", {
        status: 405,
        headers: { allow: "GET, HEAD" },
      });
    }

    const { pathname } = new URL(request.url);

    if (pathname === "/api/events") return eventStream(store, keepAliveMs);
    if (pathname === "/api/entries") return json(store.summaries());
    if (pathname.startsWith("/api/entries/")) {
      const id = decodeURIComponent(pathname.slice("/api/entries/".length));
      const detail = store.detail(id);
      return detail ? json(detail) : json({ error: "not found" }, 404);
    }

    const asset = assets.get(pathname);
    if (asset) {
      return new Response(asset.body, {
        headers: { ...SECURITY_HEADERS, "content-type": asset.contentType },
      });
    }
    return new Response("not found\n", { status: 404 });
  };
}
