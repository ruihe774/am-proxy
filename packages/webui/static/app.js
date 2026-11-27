// am-proxy webui. Plain ES module, no build step.
//
// Everything derived from logged traffic is inserted as text (never as HTML):
// prompts and tool output are attacker-influenced.

const $view = document.getElementById("view");
const $crumb = document.getElementById("crumb");
const $live = document.getElementById("live");
const $pricing = document.getElementById("pricing");

const state = {
  /** @type {Map<string, any>} summaries by id */
  entries: new Map(),
  connected: false,
  inputOpen: true,
  filter: "",
  /** detail view */
  detail: null,
  detailId: null,
  tab: "conversation",
  selected: 0,
  msgSearch: "",
  kindFilter: "all",
  rawItem: false,
  rawSse: false,
  /** @type {Record<string, Record<string, number>>} USD per 1M, by model ID */
  pricing: {},
};

// ---------------------------------------------------------------- helpers

/** Creates an element. Children that are strings become text nodes. */
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") el.className = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "dataset") Object.assign(el.dataset, value);
    else if (key === "style") el.style.cssText = value;
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const child of children) {
    if (child === undefined || child === null || child === false) continue;
    if (Array.isArray(child)) append(el, child);
    else if (child instanceof Node) el.append(child);
    else el.append(document.createTextNode(String(child)));
  }
}

const intFmt = new Intl.NumberFormat("en-US");
const fmtInt = (
  n,
) => (typeof n === "number" ? intFmt.format(Math.round(n)) : "–");
const fmtTok = (n) => (typeof n === "number" ? `${fmtInt(n)} tok` : "–");

function fmtMs(ms) {
  if (typeof ms !== "number") return "–";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

function fmtBytes(n) {
  if (typeof n !== "number") return "–";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

const timeFmt = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});
const fmtTime = (ts) => (ts ? timeFmt.format(new Date(ts)) : "–");

const pct = (
  part,
  whole,
) => (whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : "–");

function totalInput(usage) {
  if (!usage) return undefined;
  const parts = [
    usage.input_tokens,
    usage.cache_read_input_tokens,
    usage.cache_creation_input_tokens,
  ].filter((n) => typeof n === "number");
  return parts.length ? parts.reduce((a, b) => a + b, 0) : undefined;
}

/** Output tokens per second of generation time (after first byte if streamed). */
function speed(s) {
  const out = s.usage?.output_tokens;
  if (typeof out !== "number" || typeof s.duration_ms !== "number") {
    return undefined;
  }
  const gen = s.stream && typeof s.ttfb_ms === "number"
    ? s.duration_ms - s.ttfb_ms
    : s.duration_ms;
  return gen > 0 ? out / (gen / 1000) : undefined;
}

// --------------------------------------------------------------- pricing
//
// Prices are USD per 1M tokens, set by the user per model ID and kept only in
// this browser's localStorage. Cost is computed here from the logged usage.

const PRICING_KEY = "am-proxy:pricing";
const PRICE_FIELDS = [
  ["input", "Input"],
  ["output", "Output"],
  ["cacheRead", "Cache read"],
  ["cacheWrite5m", "Cache write (5m)"],
  ["cacheWrite1h", "Cache write (1h)"],
];

function loadPricing() {
  try {
    const parsed = JSON.parse(localStorage.getItem(PRICING_KEY) ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

state.pricing = loadPricing();

function savePricing() {
  try {
    localStorage.setItem(PRICING_KEY, JSON.stringify(state.pricing));
  } catch (error) {
    console.error("could not save pricing", error);
  }
}

/** Cost in USD, or undefined when the model has no prices or no usage. */
function usageCost(usage, price) {
  if (!usage || !price) return undefined;
  const num = (n) => (typeof n === "number" ? n : 0);
  const rate = (key) => num(price[key]) / 1e6;
  const created = usage.cache_creation;
  // Without the per-TTL breakdown, treat all cache writes as 5m.
  const write5m = created
    ? num(created.ephemeral_5m_input_tokens)
    : num(usage.cache_creation_input_tokens);
  const write1h = created ? num(created.ephemeral_1h_input_tokens) : 0;
  return num(usage.input_tokens) * rate("input") +
    num(usage.output_tokens) * rate("output") +
    num(usage.cache_read_input_tokens) * rate("cacheRead") +
    write5m * rate("cacheWrite5m") +
    write1h * rate("cacheWrite1h");
}

function fmtCost(cost) {
  if (typeof cost !== "number") return "–";
  return `$${cost.toFixed(cost >= 1 ? 2 : 4)}`;
}

const costOf = (model, usage) =>
  model ? usageCost(usage, state.pricing[model]) : undefined;

function openPricingDialog(initialModel) {
  const known = new Set(Object.keys(state.pricing));
  for (const s of state.entries.values()) if (s.model) known.add(s.model);

  const dialog = h("dialog", { class: "pricing" });
  const modelInput = h("input", {
    type: "text",
    list: "pricing-models",
    placeholder: "Model ID",
    spellcheck: "false",
    autocomplete: "off",
    value: initialModel ?? [...known][0] ?? "",
  });
  const fields = new Map(PRICE_FIELDS.map(([key]) => [
    key,
    h("input", {
      type: "number",
      min: "0",
      step: "any",
      inputmode: "decimal",
      placeholder: "0",
    }),
  ]));
  const removeButton = h("button", {
    class: "btn",
    type: "button",
    onclick: () => {
      delete state.pricing[modelInput.value.trim()];
      savePricing();
      refresh();
      refreshView();
    },
  }, "Remove");
  const saveButton = h("button", {
    class: "btn primary",
    type: "button",
    onclick: () => {
      const id = modelInput.value.trim();
      if (!id) return;
      const price = {};
      for (const [key, input] of fields) {
        const value = parseFloat(input.value);
        if (Number.isFinite(value) && value >= 0) price[key] = value;
      }
      if (Object.keys(price).length) state.pricing[id] = price;
      else delete state.pricing[id];
      savePricing();
      refresh();
      refreshView();
    },
  }, "Save");

  function refresh() {
    const id = modelInput.value.trim();
    const price = state.pricing[id];
    for (const [key, input] of fields) input.value = price?.[key] ?? "";
    removeButton.disabled = !price;
    saveButton.disabled = !id;
  }
  modelInput.addEventListener("input", refresh);

  dialog.append(
    h("h2", {}, "Token pricing"),
    h(
      "p",
      { class: "muted" },
      "USD per 1M tokens, saved per model ID in this browser only. ",
      "Blank fields count as $0.",
    ),
    h(
      "datalist",
      { id: "pricing-models" },
      [...known].map((id) => h("option", { value: id })),
    ),
    h(
      "div",
      { class: "pricing-form" },
      h("label", {}, h("span", {}, "Model"), modelInput),
      PRICE_FIELDS.map(([key, label]) =>
        h("label", {}, h("span", {}, `${label} / 1M`), fields.get(key))
      ),
    ),
    h(
      "div",
      { class: "pricing-actions" },
      removeButton,
      h("span", { class: "spacer" }),
      h("button", {
        class: "btn",
        type: "button",
        onclick: () => dialog.close(),
      }, "Close"),
      saveButton,
    ),
  );
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  refresh();
  dialog.showModal();
}

/** Re-render the current view so costs reflect new prices. */
function refreshView() {
  if (currentRoute().view === "list") renderList();
  else renderDetail();
}

async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    if (button) {
      const old = button.textContent;
      button.textContent = "Copied";
      setTimeout(() => (button.textContent = old), 1200);
    }
  } catch (error) {
    console.error("copy failed", error);
  }
}

function copyButton(getText, label = "Copy") {
  const button = h("button", {
    class: "btn",
    type: "button",
    title: "Copy to clipboard",
  }, label);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    copyText(getText(), button);
  });
  return button;
}

const JSON_TOKEN =
  /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
const HIGHLIGHT_LIMIT = 400_000;

/** Pretty JSON with syntax colouring (plain text when very large). */
function jsonPre(value) {
  const text = typeof value === "string"
    ? value
    : JSON.stringify(value, null, 2) ?? "undefined";
  const pre = h("pre");
  if (typeof value === "string" || text.length > HIGHLIGHT_LIMIT) {
    pre.textContent = text;
    return pre;
  }
  let last = 0;
  for (const m of text.matchAll(JSON_TOKEN)) {
    if (m.index > last) pre.append(text.slice(last, m.index));
    if (m[1]) {
      pre.append(h("span", { class: m[2] ? "j-key" : "j-str" }, m[1]));
      if (m[2]) pre.append(m[2]);
    } else if (m[3]) pre.append(h("span", { class: "j-lit" }, m[3]));
    else pre.append(h("span", { class: "j-num" }, m[4]));
    last = m.index + m[0].length;
  }
  pre.append(text.slice(last));
  return pre;
}

function codeBox(label, value) {
  const copyValue =
    () => (typeof value === "string" ? value : JSON.stringify(value, null, 2));
  return h(
    "div",
    { class: "code" },
    h("div", { class: "code-head" }, label, copyButton(copyValue, "Copy")),
    jsonPre(value),
  );
}

// ------------------------------------------------------------ live feed

function setLive() {
  let stateName = "offline";
  let label = "Disconnected – retrying";
  if (state.connected) {
    stateName = state.inputOpen ? "live" : "ended";
    label = state.inputOpen ? "Live" : "Input ended";
  }
  $live.dataset.state = stateName;
  $live.querySelector(".label").textContent = `${label} · ${
    fmtInt(state.entries.size)
  } requests`;
}

function connect() {
  const source = new EventSource("/api/events");
  source.addEventListener("open", () => {
    state.connected = true;
    setLive();
  });
  source.addEventListener("error", () => {
    state.connected = false;
    setLive();
  });
  source.addEventListener("snapshot", (event) => {
    const data = JSON.parse(event.data);
    state.entries = new Map(data.entries.map((s) => [s.id, s]));
    state.inputOpen = data.input_open;
    state.connected = true;
    setLive();
    if (currentRoute().view === "list") renderList();
    else if (state.detailId && !state.detail) loadDetail(state.detailId);
  });
  source.addEventListener("entry", (event) => {
    const summary = JSON.parse(event.data);
    const previous = state.entries.get(summary.id);
    state.entries.set(summary.id, summary);
    setLive();
    onEntry(summary, previous);
  });
  source.addEventListener("remove", (event) => {
    const { id } = JSON.parse(event.data);
    state.entries.delete(id);
    setLive();
    document.querySelector(`tr[data-id="${CSS.escape(id)}"]`)?.remove();
  });
  source.addEventListener("input", (event) => {
    state.inputOpen = JSON.parse(event.data).open;
    setLive();
  });
}

function onEntry(summary, previous) {
  const route = currentRoute();
  if (route.view === "list") {
    upsertRow(summary, !previous);
  } else if (
    summary.id === state.detailId && previous?.pending && !summary.pending
  ) {
    // The response for the open request just arrived.
    loadDetail(summary.id, true);
  } else if (route.view === "detail") {
    updateDetailNav();
  }
}

// ------------------------------------------------------------- routing

function currentRoute() {
  const match = location.hash.match(/^#\/r\/(.+)$/);
  return match
    ? { view: "detail", id: decodeURIComponent(match[1]) }
    : { view: "list" };
}

function route() {
  const r = currentRoute();
  if (r.view === "detail") {
    if (r.id !== state.detailId) {
      state.detailId = r.id;
      state.detail = null;
      state.selected = 0;
      state.msgSearch = "";
      state.kindFilter = "all";
      state.rawItem = false;
      state.rawSse = false;
      state.tab = "conversation";
      loadDetail(r.id);
    }
    renderDetail();
  } else {
    state.detailId = null;
    state.detail = null;
    renderList();
  }
}

// ------------------------------------------------------------ list view

const COLUMNS = [
  ["Timestamp", ""],
  ["Model", ""],
  ["Endpoint", ""],
  ["Status", ""],
  ["Input", "r"],
  ["Output", "r"],
  ["Cache hit", "r"],
  ["Cost", "r"],
  ["Speed", "r"],
  ["TTFB", "r"],
  ["Duration", "r"],
  ["Finish", ""],
];

function matchesFilter(s) {
  const q = state.filter.trim().toLowerCase();
  if (!q) return true;
  return [
    s.model,
    s.path,
    s.method,
    String(s.status ?? "pending"),
    s.stop_reason,
    s.id,
    s.error,
  ]
    .some((v) => typeof v === "string" && v.toLowerCase().includes(q));
}

function statusCell(s) {
  if (s.pending) return h("span", { class: "pending" }, "pending");
  const ok = s.status >= 200 && s.status < 300 && s.stream_end === "complete" &&
    !s.error;
  const label = s.stream_end && s.stream_end !== "complete"
    ? `${s.status} · ${s.stream_end}`
    : String(s.status);
  return h("span", {
    class: ok ? "status-ok" : "status-err",
    title: s.error ?? s.status_text ?? "",
  }, label);
}

function rowFor(s) {
  const input = totalInput(s.usage);
  const cacheRead = s.usage?.cache_read_input_tokens;
  const tps = speed(s);
  return h(
    "tr",
    {
      dataset: { id: s.id },
      onclick: () => (location.hash = `#/r/${encodeURIComponent(s.id)}`),
    },
    h("td", { class: "muted num", title: s.ts }, fmtTime(s.ts)),
    h(
      "td",
      {},
      h(
        "span",
        { class: "model", title: s.model ?? "" },
        h("span", { class: "glyph" }, "✳"),
        s.model ?? h("span", { class: "muted" }, "—"),
      ),
    ),
    h(
      "td",
      { class: "mono muted" },
      `${s.method} ${s.path}`,
      s.stream
        ? h("span", { class: "chip", style: "margin-left:6px" }, "stream")
        : null,
    ),
    h("td", {}, statusCell(s)),
    h("td", {
      class: "r num",
      title: s.usage ? `uncached ${fmtInt(s.usage.input_tokens)}` : "",
    }, fmtTok(input)),
    h("td", { class: "r num" }, fmtTok(s.usage?.output_tokens)),
    h(
      "td",
      {
        class: "r num",
        title: s.usage
          ? `read ${fmtInt(cacheRead ?? 0)} · write ${
            fmtInt(s.usage.cache_creation_input_tokens ?? 0)
          }`
          : "",
      },
      typeof cacheRead === "number" && input ? pct(cacheRead, input) : "–",
    ),
    h("td", { class: "r num" }, fmtCost(costOf(s.model, s.usage))),
    h(
      "td",
      { class: "r num" },
      tps === undefined ? "–" : `${tps.toFixed(1)} tok/s`,
    ),
    h("td", { class: "r num" }, fmtMs(s.ttfb_ms)),
    h("td", { class: "r num" }, fmtMs(s.duration_ms)),
    h(
      "td",
      { class: "mono" },
      s.stop_reason ??
        (s.error ? h("span", { class: "status-err" }, "error") : "–"),
    ),
  );
}

function emptyState() {
  return h(
    "div",
    { class: "empty" },
    h(
      "p",
      {},
      state.inputOpen ? "Waiting for requests…" : "No requests in the input.",
    ),
    h(
      "p",
      {},
      "Pipe the proxy into this command: ",
      h("code", {}, "./am-proxy.sh | am-proxy-webui"),
      ", then point a client at the proxy.",
    ),
  );
}

function renderList() {
  $crumb.textContent = "Logs";
  document.title = "am-proxy";
  const filter = h("input", {
    type: "search",
    placeholder: "Filter by model, path, status, finish reason…",
    value: state.filter,
    oninput: (event) => {
      state.filter = event.target.value;
      const body = document.querySelector("table.requests tbody");
      if (body) fillRows(body);
    },
  });
  const body = h("tbody");
  const table = h(
    "table",
    { class: "requests" },
    h(
      "thead",
      {},
      h("tr", {}, COLUMNS.map(([name, cls]) => h("th", { class: cls }, name))),
    ),
    body,
  );
  fillRows(body);
  $view.replaceChildren(
    h("div", { class: "list-toolbar" }, filter),
    h(
      "div",
      { class: "table-wrap" },
      state.entries.size ? table : emptyState(),
    ),
  );
}

function fillRows(body) {
  const rows = [...state.entries.values()].filter(matchesFilter).reverse().map(
    rowFor,
  );
  body.replaceChildren(...rows);
}

function upsertRow(summary, isNew) {
  const body = document.querySelector("table.requests tbody");
  if (!body) return renderList(); // replace the empty state
  const existing = body.querySelector(
    `tr[data-id="${CSS.escape(summary.id)}"]`,
  );
  if (!matchesFilter(summary)) {
    existing?.remove();
    return;
  }
  const row = rowFor(summary);
  if (existing) {
    existing.replaceWith(row);
    row.classList.add("fresh");
  } else {
    // Newest first: insert before the first row with a smaller sequence.
    const before = [...body.children].find((tr) =>
      state.entries.get(tr.dataset.id)?.seq < summary.seq
    );
    body.insertBefore(row, before ?? null);
    if (isNew) row.classList.add("fresh");
  }
}

// ------------------------------------------------------- detail: model

async function loadDetail(id, keepView = false) {
  try {
    const res = await fetch(`/api/entries/${encodeURIComponent(id)}`);
    if (id !== state.detailId) return;
    if (!res.ok) {
      state.detail = { missing: true };
    } else {
      state.detail = buildModel(await res.json());
      if (!keepView) {
        if (!state.detail.items.length) state.tab = "request";
        state.selected = state.detail.items.length
          ? state.detail.items.length - 1
          : 0;
      }
    }
  } catch (error) {
    state.detail = { missing: true, error: String(error) };
  }
  if (currentRoute().view === "detail") renderDetail();
}

function asBlocks(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content;
  if (content === undefined || content === null) return [];
  return [{ type: "unknown", value: content }];
}

/** Text a block contributes, for previews and search. */
function blockText(block) {
  switch (block?.type) {
    case "text":
      return block.text ?? "";
    case "thinking":
      return block.thinking ?? "";
    case "redacted_thinking":
      return block.data ?? "";
    case "compaction":
      return block.content ?? "";
    case "tool_use":
    case "server_tool_use":
    case "mcp_tool_use":
      return JSON.stringify(block.input ?? {});
    case "tool_result":
    case "mcp_tool_result":
    case "search_result":
      return [block.title, ...asBlocks(block.content).map(blockText)]
        .filter(Boolean).join("\n");
    case "document":
      return typeof block.source?.data === "string" &&
          block.source.type === "text"
        ? block.source.data
        : block.title ?? "";
    default:
      return block?.type?.endsWith("_tool_result")
        ? JSON.stringify(block.content ?? "")
        : "";
  }
}

const TOOL_USE_TYPES = ["tool_use", "server_tool_use", "mcp_tool_use"];
const TOOL_RESULT_TYPES = ["tool_result", "mcp_tool_result"];

function kindOf(message, blocks) {
  if (message.role === "assistant") return "assistant";
  if (
    message.role === "user" && blocks.length &&
    blocks.every((b) => TOOL_RESULT_TYPES.includes(b.type))
  ) {
    return "tool_result";
  }
  return message.role === "user" ? "user" : "system";
}

function buildModel(detail) {
  const summary = detail.summary;
  const body = detail.request?.body_encoding === "json"
    ? detail.request.body
    : null;
  const usage = detail.response_message?.usage ?? summary.usage;
  const items = [];
  const toolNames = new Map();
  const isMessages = body && typeof body === "object" &&
    Array.isArray(body.messages);

  if (isMessages) {
    if (body.system !== undefined) {
      const blocks = asBlocks(body.system);
      items.push({
        kind: "system",
        label: "system",
        path: "system",
        blocks,
        raw: body.system,
      });
    }
    body.messages.forEach((message, index) => {
      const blocks = asBlocks(message?.content);
      for (const b of blocks) {
        if (TOOL_USE_TYPES.includes(b.type) && b.id) {
          toolNames.set(b.id, b.name);
        }
      }
      items.push({
        kind: kindOf(message ?? {}, blocks),
        label: message?.role ?? "?",
        path: `messages[${index}]`,
        index,
        blocks,
        raw: message,
      });
    });
  }
  const promptItemCount = items.length;
  if (detail.response_message) {
    for (const b of detail.response_message.content ?? []) {
      if (TOOL_USE_TYPES.includes(b.type) && b.id) toolNames.set(b.id, b.name);
    }
    items.push({
      kind: "response",
      label: "response",
      path: "response",
      blocks: asBlocks(detail.response_message.content),
      raw: detail.response_message,
    });
  }

  const tools = isMessages && Array.isArray(body.tools) ? body.tools : [];

  return {
    detail,
    summary,
    body,
    usage,
    items,
    promptItemCount,
    tools,
    // Total input per the API: input + cache creation + cache read.
    promptTokens: totalInput(usage),
    toolNames,
  };
}

// -------------------------------------------------------- detail: views

const TABS = [
  ["conversation", "Conversation"],
  ["tools", "Tools"],
  ["request", "Request JSON"],
  ["response", "Response JSON"],
  ["meta", "Headers & timing"],
];

function neighbours() {
  const ids = [...state.entries.values()].sort((a, b) => a.seq - b.seq).map((
    s,
  ) => s.id);
  const i = ids.indexOf(state.detailId);
  return {
    older: i > 0 ? ids[i - 1] : null,
    newer: i >= 0 && i < ids.length - 1 ? ids[i + 1] : null,
  };
}

function updateDetailNav() {
  const { older, newer } = neighbours();
  const prev = document.getElementById("req-older");
  const next = document.getElementById("req-newer");
  if (prev) prev.disabled = !older;
  if (next) next.disabled = !newer;
}

function goRequest(id) {
  if (id) location.hash = `#/r/${encodeURIComponent(id)}`;
}

function renderDetail() {
  const model = state.detail;
  const summary = state.entries.get(state.detailId) ?? model?.summary;
  $crumb.textContent = summary ? `/ Request #${summary.seq}` : "";
  document.title = summary ? `#${summary.seq} · am-proxy` : "am-proxy";

  if (!model) {
    $view.replaceChildren(h("div", { class: "empty" }, "Loading…"));
    return;
  }
  if (model.missing) {
    $view.replaceChildren(
      h(
        "div",
        { class: "empty" },
        "This request is not available (it may have been evicted). ",
        h("a", { href: "#/" }, "Back to logs"),
      ),
    );
    return;
  }

  const { older, newer } = neighbours();
  const items = model.items;
  const msgCount = model.body?.messages?.length;
  const head = h(
    "div",
    { class: "detail-head" },
    h("span", { class: "title" }, "Prompt"),
    h(
      "span",
      { class: "muted" },
      msgCount !== undefined ? `${fmtInt(msgCount)} messages · ` : "",
      model.promptTokens !== undefined
        ? `${fmtInt(model.promptTokens)} input tokens`
        : `${model.summary.method} ${model.summary.path}`,
    ),
    model.summary.pending
      ? h("span", { class: "pending" }, "awaiting response")
      : null,
    h("span", { class: "spacer" }),
    h(
      "div",
      { class: "tabs", role: "tablist" },
      TABS.map(([key, label]) =>
        h(
          "button",
          {
            type: "button",
            role: "tab",
            "aria-selected": String(state.tab === key),
            onclick: () => {
              state.tab = key;
              renderDetail();
            },
          },
          key === "tools" ? `${label} (${model.tools.length})` : label,
        )
      ),
    ),
    h("button", {
      class: "btn icon",
      id: "req-older",
      type: "button",
      title: "Older request ([)",
      disabled: !older,
      onclick: () => goRequest(neighbours().older),
    }, "‹"),
    h("button", {
      class: "btn icon",
      id: "req-newer",
      type: "button",
      title: "Newer request (])",
      disabled: !newer,
      onclick: () => goRequest(neighbours().newer),
    }, "›"),
    h("a", { class: "btn icon ghost", href: "#/", title: "Close (Esc)" }, "✕"),
  );

  const body = h("div", { class: "detail-body" });
  if (state.tab === "conversation" && model.promptItemCount) {
    body.append(overview(model));
  }
  const err = model.summary.error;
  if (err) body.append(h("div", { class: "error-banner" }, err));

  switch (state.tab) {
    case "conversation":
      body.append(
        items.length ? conversation(model) : h(
          "div",
          { class: "empty" },
          "Not a Messages request; see Request JSON.",
        ),
      );
      break;
    case "tools":
      body.append(toolsPage(model));
      break;
    case "request":
      body.append(requestPage(model));
      break;
    case "response":
      body.append(responsePage(model));
      break;
    case "meta":
      body.append(metaPage(model));
      break;
  }
  $view.replaceChildren(head, body);
  document.querySelector(".msg-list tr.selected")?.scrollIntoView({
    block: "nearest",
  });
}

const KIND_LABEL = {
  tools: "Tools",
  system: "System",
  user: "User",
  assistant: "Assistant",
  tool_result: "Tool result",
  response: "Response",
};

/** Token usage exactly as the API reported it, plus content counts. */
function overview(model) {
  const usage = model.usage ?? {};
  const input = model.promptTokens;
  const parts = [
    ["uncached", "Uncached input", usage.input_tokens],
    ["cache-read", "Cache read", usage.cache_read_input_tokens],
    ["cache-write", "Cache write", usage.cache_creation_input_tokens],
  ];

  const inputCol = h(
    "div",
    {},
    h(
      "div",
      { class: "usage-title" },
      "Input tokens ",
      h("span", { class: "big num" }, fmtInt(input)),
    ),
    input
      ? h(
        "div",
        { class: "usage-bar" },
        parts.filter(([, , n]) => n > 0).map(([cls, label, n]) =>
          h("div", {
            class: `usage-seg ${cls}`,
            style: `flex-grow:${n}`,
            title: `${label}: ${fmtInt(n)} (${pct(n, input)})`,
          })
        ),
      )
      : null,
    h(
      "dl",
      { class: "stats" },
      parts.map(([cls, label, n]) => [
        h("dt", { class: `swatch ${cls}` }, label),
        h(
          "dd",
          {},
          typeof n === "number" ? `${fmtInt(n)} (${pct(n, input)})` : "–",
        ),
      ]),
      usage.cache_creation
        ? [
          h("dt", { class: "sub-stat" }, "5m / 1h write"),
          h(
            "dd",
            {},
            `${fmtInt(usage.cache_creation.ephemeral_5m_input_tokens ?? 0)} / ${
              fmtInt(usage.cache_creation.ephemeral_1h_input_tokens ?? 0)
            }`,
          ),
        ]
        : null,
    ),
  );

  const response = model.detail.response_message;
  const outputRows = [
    ["Output tokens", fmtInt(usage.output_tokens)],
    usage.output_tokens_details?.thinking_tokens !== undefined
      ? ["Thinking tokens", fmtInt(usage.output_tokens_details.thinking_tokens)]
      : null,
    costOf(model.summary.model, usage) !== undefined
      ? ["Cost", fmtCost(costOf(model.summary.model, usage))]
      : null,
    ["Max tokens", fmtInt(model.body?.max_tokens)],
    ["Stop reason", response?.stop_reason ?? model.summary.stop_reason ?? "–"],
    response?.stop_details
      ? ["Stop details", JSON.stringify(response.stop_details)]
      : null,
    usage.service_tier ? ["Service tier", usage.service_tier] : null,
    usage.speed ? ["Speed mode", usage.speed] : null,
    usage.inference_geo ? ["Inference geo", usage.inference_geo] : null,
    usage.server_tool_use
      ? [
        "Server tools",
        Object.entries(usage.server_tool_use)
          .map(([k, v]) => `${k.replace(/_requests$/, "")} ${v}`).join(", "),
      ]
      : null,
    Array.isArray(usage.iterations)
      ? ["Iterations", fmtInt(usage.iterations.length)]
      : null,
  ].filter(Boolean);

  const outputCol = h(
    "dl",
    { class: "stats" },
    outputRows.map(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]),
    h(
      "div",
      { class: "model-row" },
      h("div", { class: "muted" }, "Model"),
      h(
        "div",
        { class: "mono" },
        model.summary.model ?? "—",
        model.summary.model ? copyButton(() => model.summary.model, "⧉") : null,
      ),
    ),
  );

  const counts = new Map();
  if (model.tools.length) counts.set("tools", model.tools.length);
  for (const it of model.items.slice(0, model.promptItemCount)) {
    counts.set(it.kind, (counts.get(it.kind) ?? 0) + 1);
  }
  const countsCol = h(
    "table",
    { class: "roles" },
    h(
      "thead",
      {},
      h("tr", {}, h("th", {}, "Request content"), h("th", {}, "#")),
    ),
    h(
      "tbody",
      {},
      [...counts].map(([kind, n]) =>
        h(
          "tr",
          {},
          h(
            "td",
            {},
            h("span", { class: "kind", dataset: { kind } }, KIND_LABEL[kind]),
          ),
          h("td", { class: "mono" }, fmtInt(n)),
        )
      ),
    ),
  );

  return h(
    "section",
    { class: "overview" },
    inputCol,
    outputCol,
    h("div", {}, countsCol),
  );
}

/** Prose of an item: text and tool results, else thinking (tool inputs are on the sub-line). */
function previewOf(item) {
  const pick = (types) =>
    item.blocks.filter((b) => types.includes(b.type)).map(blockText)
      .filter(Boolean).join(" ");
  const text = pick([
    "text",
    "tool_result",
    "mcp_tool_result",
    "document",
    "search_result",
    "compaction",
  ]) ||
    pick(["thinking"]);
  item.preview ??= text.slice(0, 2000).replace(/\s+/g, " ").trim().slice(
    0,
    300,
  );
  return item.preview;
}

function searchTextOf(item) {
  item.searchText ??= item.blocks.map((b) => `${b.name ?? ""}\n${blockText(b)}`)
    .join("\n").toLowerCase();
  return item.searchText;
}

function subLineOf(item, toolNames) {
  const uses = item.blocks.filter((b) => TOOL_USE_TYPES.includes(b.type));
  const results = item.blocks.filter((b) => TOOL_RESULT_TYPES.includes(b.type));
  const parts = [];
  if (uses.length) {
    parts.push(
      `🔧 ${uses.length} tool call${uses.length > 1 ? "s" : ""} `,
      h("span", { class: "mono" }, uses.map((b) => b.name).join(", ")),
    );
  }
  if (results.length) {
    const names = results.map((b) => toolNames.get(b.tool_use_id) ?? "?");
    const errors = results.filter((b) => b.is_error).length;
    parts.push(
      `${parts.length ? " · " : ""}↳ ${results.length} result${
        results.length > 1 ? "s" : ""
      } `,
      h("span", { class: "mono" }, names.join(", ")),
    );
    if (errors) {
      parts.push(
        h(
          "span",
          { class: "is-error" },
          ` · ${errors} error${errors > 1 ? "s" : ""}`,
        ),
      );
    }
  }
  if (
    item.blocks.some((b) =>
      b.type === "thinking" || b.type === "redacted_thinking"
    )
  ) parts.push(parts.length ? " · thinking" : "thinking");
  if (item.blocks.some((b) => b.type === "image")) {
    parts.push(parts.length ? " · image" : "image");
  }
  return parts.length ? h("div", { class: "sub" }, parts) : null;
}

function visibleIndices(model) {
  const q = state.msgSearch.trim().toLowerCase();
  const out = [];
  model.items.forEach((item, i) => {
    if (state.kindFilter !== "all" && item.kind !== state.kindFilter) return;
    if (q && !searchTextOf(item).includes(q)) return;
    out.push(i);
  });
  return out;
}

function selectItem(i) {
  const n = state.detail?.items?.length ?? 0;
  if (!n) return;
  state.selected = Math.max(0, Math.min(n - 1, i));
  state.rawItem = false;
  renderDetail();
}

function conversation(model) {
  const search = h("input", {
    type: "search",
    placeholder: "Search messages…",
    value: state.msgSearch,
    oninput: (event) => {
      state.msgSearch = event.target.value;
      refreshList();
    },
  });
  const kinds = ["all", ...new Set(model.items.map((it) => it.kind))];
  const kindSelect = h(
    "select",
    {
      onchange: (event) => {
        state.kindFilter = event.target.value;
        refreshList();
      },
    },
    kinds.map((k) =>
      h(
        "option",
        { value: k, selected: k === state.kindFilter },
        k === "all" ? "All kinds" : KIND_LABEL[k],
      )
    ),
  );

  const tbody = h("tbody");
  const refreshList = () => {
    const rows = visibleIndices(model).map((i) => {
      const item = model.items[i];
      return h(
        "tr",
        {
          class: i === state.selected ? "selected" : "",
          onclick: () => selectItem(i),
        },
        h(
          "td",
          { class: "mono muted" },
          item.index ?? (item.kind === "system" ? "sys" : "↩"),
        ),
        h(
          "td",
          {},
          h("span", {
            class: "kind",
            dataset: { kind: item.kind },
            title: item.label,
          }, KIND_LABEL[item.kind]),
        ),
        h(
          "td",
          {},
          h(
            "div",
            { class: "preview" },
            previewOf(item) || h("span", { class: "muted" }, "(no text)"),
          ),
          subLineOf(item, model.toolNames),
        ),
      );
    });
    tbody.replaceChildren(...rows);
  };
  refreshList();

  const listPane = h(
    "div",
    { class: "pane" },
    h("div", { class: "pane-toolbar" }, search, kindSelect),
    h(
      "div",
      { class: "pane-scroll" },
      h(
        "table",
        { class: "msg-list" },
        h(
          "colgroup",
          {},
          h("col", { class: "idx" }),
          h("col", { class: "role" }),
          h("col"),
        ),
        h(
          "thead",
          {},
          h(
            "tr",
            {},
            h("th", {}, "#"),
            h("th", {}, "Kind"),
            h("th", {}, "Preview"),
          ),
        ),
        tbody,
      ),
    ),
  );

  return h("div", { class: "split" }, listPane, viewerPane(model));
}

function viewerPane(model) {
  const item = model.items[state.selected];
  const n = model.items.length;
  const toolbar = h(
    "div",
    { class: "pane-toolbar" },
    copyButton(
      () => (typeof item.raw === "string"
        ? item.raw
        : JSON.stringify(item.raw, null, 2)),
    ),
    h(
      "button",
      {
        class: "btn",
        type: "button",
        "aria-pressed": String(state.rawItem),
        onclick: () => {
          state.rawItem = !state.rawItem;
          renderDetail();
        },
      },
      "</> View raw",
    ),
    h(
      "span",
      { class: "viewer-nav" },
      h("button", {
        class: "btn icon ghost",
        type: "button",
        title: "Previous (k)",
        disabled: state.selected === 0,
        onclick: () => selectItem(state.selected - 1),
      }, "‹"),
      h("span", { class: "mono" }, item.path),
      h("span", { class: "muted" }, ` · ${state.selected + 1} of ${n}`),
      h("button", {
        class: "btn icon ghost",
        type: "button",
        title: "Next (j)",
        disabled: state.selected >= n - 1,
        onclick: () => selectItem(state.selected + 1),
      }, "›"),
    ),
  );

  const content = h("div", { class: "viewer" });
  const meta = [
    h(
      "span",
      { class: "kind", dataset: { kind: item.kind } },
      item.kind === "response" ? "Response · assistant" : `role: ${item.label}`,
    ),
  ];
  if (item.kind === "response" && item.raw?.stop_reason) {
    meta.push(
      h("span", { class: "chip" }, `stop_reason: ${item.raw.stop_reason}`),
    );
  }
  if (item.kind === "response" && item.raw?.stop_details) {
    meta.push(
      h(
        "span",
        { class: "chip", title: JSON.stringify(item.raw.stop_details) },
        `stop_details: ${
          item.raw.stop_details.category ?? item.raw.stop_details.type ?? "…"
        }`,
      ),
    );
  }
  if (item.raw?.clear_at) {
    meta.push(h("span", { class: "chip" }, `clear_at: ${item.raw.clear_at}`));
  }
  content.append(
    h("div", { class: "block-label", style: "margin-top:4px" }, meta),
  );

  if (state.rawItem) {
    content.append(h("div", { class: "block" }, codeBox("JSON", item.raw)));
  } else content.append(renderBlocks(item.blocks, model.toolNames));

  return h(
    "div",
    { class: "pane" },
    toolbar,
    h("div", { class: "pane-scroll" }, content),
  );
}

function cacheChip(block) {
  return block.cache_control
    ? h(
      "span",
      { class: "chip", title: JSON.stringify(block.cache_control) },
      `cache_control: ${block.cache_control.type ?? "?"}${
        block.cache_control.ttl ? ` ${block.cache_control.ttl}` : ""
      }`,
    )
    : null;
}

function textBlock(text) {
  return text
    ? h("div", { class: "text-block" }, text)
    : h("div", { class: "text-block empty-text" }, "(empty)");
}

function renderBlocks(blocks, toolNames) {
  const wrap = h("div");
  if (!blocks.length) {
    wrap.append(
      h(
        "div",
        { class: "block" },
        h("div", { class: "text-block empty-text" }, "(no content)"),
      ),
    );
  }
  blocks.forEach((block, i) => wrap.append(renderBlock(block, i, toolNames)));
  return wrap;
}

function renderBlock(block, i, toolNames) {
  const label = (...extra) =>
    h(
      "div",
      { class: "block-label" },
      `[${i}] ${block?.type ?? "?"}`,
      ...extra,
      cacheChip(block ?? {}),
    );
  switch (block?.type) {
    case "text":
      return h(
        "div",
        { class: "block" },
        label(
          block.citations
            ? h(
              "span",
              { class: "chip" },
              `${block.citations.length} citations`,
            )
            : null,
        ),
        textBlock(block.text),
      );
    case "thinking":
      return h(
        "details",
        { class: "block thinking collapsible", open: true },
        h(
          "summary",
          {},
          label(
            block.signature
              ? h("span", { class: "chip", title: block.signature }, "signed")
              : null,
          ),
        ),
        textBlock(block.thinking),
      );
    case "redacted_thinking":
      return h(
        "div",
        { class: "block" },
        label(),
        h(
          "div",
          { class: "text-block empty-text" },
          `(redacted, ${fmtInt(block.data?.length ?? 0)} chars)`,
        ),
      );
    case "tool_use":
    case "server_tool_use":
    case "mcp_tool_use":
      return h(
        "details",
        { class: "block collapsible", open: true },
        h(
          "summary",
          {},
          label(
            h(
              "span",
              { class: "tool-name" },
              `🔧 ${
                block.server_name ? `${block.server_name} · ` : ""
              }${block.name}`,
            ),
            h("span", { class: "chip mono" }, block.id ?? ""),
          ),
        ),
        h("div", { class: "nested" }, codeBox("input", block.input ?? {})),
      );
    case "tool_result":
    case "mcp_tool_result": {
      const name = toolNames.get(block.tool_use_id);
      return h(
        "details",
        { class: "block collapsible", open: true },
        h(
          "summary",
          {},
          label(
            name ? h("span", { class: "tool-name" }, `↳ ${name}`) : null,
            h("span", { class: "chip mono" }, block.tool_use_id ?? ""),
            block.is_error
              ? h("span", { class: "chip is-error" }, "is_error")
              : null,
          ),
        ),
        h(
          "div",
          { class: "nested" },
          renderBlocks(asBlocks(block.content), toolNames),
        ),
      );
    }
    case "compaction":
      return h(
        "div",
        { class: "block" },
        label(
          block.encrypted_content
            ? h("span", { class: "chip" }, "encrypted_content")
            : null,
        ),
        block.content === null || block.content === undefined
          ? h(
            "div",
            { class: "text-block empty-text" },
            "(compaction failed: no content)",
          )
          : textBlock(block.content),
      );
    case "fallback":
      return h(
        "div",
        { class: "block" },
        label(
          h(
            "span",
            { class: "chip mono" },
            `${block.from?.model ?? "?"} → ${block.to?.model ?? "?"}`,
          ),
          block.trigger
            ? h(
              "span",
              { class: "chip" },
              `${block.trigger.type ?? ""}${
                block.trigger.category ? `: ${block.trigger.category}` : ""
              }`,
            )
            : null,
        ),
      );
    case "search_result":
      return h(
        "div",
        { class: "block" },
        label(
          h("span", { class: "chip" }, block.title ?? ""),
          h("span", { class: "chip mono" }, block.source ?? ""),
        ),
        h(
          "div",
          { class: "nested" },
          renderBlocks(asBlocks(block.content), toolNames),
        ),
      );
    case "image": {
      const src = block.source ?? {};
      let preview;
      if (
        src.type === "base64" &&
        /^image\/(png|jpeg|gif|webp)$/.test(src.media_type ?? "") &&
        typeof src.data === "string"
      ) {
        preview = h("img", {
          src: `data:${src.media_type};base64,${src.data}`,
          alt: "image block",
        });
      } else {
        preview = codeBox("source", {
          ...src,
          data: src.data ? `<${fmtInt(src.data.length)} chars>` : undefined,
        });
      }
      return h(
        "div",
        { class: "block image-block" },
        label(h("span", { class: "chip" }, src.media_type ?? src.type ?? "")),
        preview,
      );
    }
    case "document": {
      const src = block.source ?? {};
      const shown = typeof src.data === "string" && src.type === "text"
        ? textBlock(src.data)
        : codeBox("source", {
          ...src,
          data: src.data
            ? `<${fmtInt(String(src.data).length)} chars>`
            : undefined,
        });
      return h(
        "div",
        { class: "block" },
        label(block.title ? h("span", { class: "chip" }, block.title) : null),
        shown,
      );
    }
    default:
      return h(
        "div",
        { class: "block" },
        label(),
        codeBox("JSON", block?.type === "unknown" ? block.value : block),
      );
  }
}

function toolsPage(model) {
  if (!model.tools.length) {
    return h("div", { class: "empty" }, "No tools in this request.");
  }
  return h(
    "div",
    { class: "page" },
    h(
      "h3",
      {},
      `${model.tools.length} tools`,
      model.body.tool_choice
        ? ` · tool_choice: ${JSON.stringify(model.body.tool_choice)}`
        : "",
    ),
    model.tools.map((tool) =>
      h(
        "details",
        { class: "tool-def collapsible" },
        h(
          "summary",
          {},
          h("span", { class: "tool-name" }, tool.name ?? "(unnamed)"),
          tool.type ? h("span", { class: "chip" }, tool.type) : null,
          cacheChip(tool),
          h(
            "span",
            { class: "muted tool-summary" },
            (tool.description ?? "").split("\n", 1)[0],
          ),
        ),
        tool.description ? h("div", { class: "desc" }, tool.description) : null,
        codeBox("JSON", tool),
      )
    ),
  );
}

function requestPage(model) {
  const req = model.detail.request;
  if (!req) {
    return h(
      "div",
      { class: "empty" },
      "The request record has not been seen.",
    );
  }
  return h(
    "div",
    { class: "page full" },
    h(
      "h3",
      {},
      `${req.method} ${model.summary.path} · ${req.body_encoding} · ${
        fmtBytes(req.body_bytes)
      }`,
    ),
    req.body_encoding === "none"
      ? h("div", { class: "muted" }, "(no body)")
      : codeBox(req.body_encoding.toUpperCase(), req.body),
  );
}

function responsePage(model) {
  const res = model.detail.response;
  if (!res) return h("div", { class: "empty" }, "Awaiting response…");
  const streamed = model.detail.response_event_count !== undefined;
  const page = h("div", { class: "page full" });
  const title = h(
    "h3",
    {},
    `${res.status} ${res.status_text ?? ""} · ${res.body_encoding} · ${
      fmtBytes(res.body_bytes)
    }`,
    streamed
      ? ` · ${fmtInt(model.detail.response_event_count)} SSE events`
      : "",
  );
  page.append(title);
  if (streamed) {
    page.append(
      h(
        "div",
        { style: "margin-bottom:10px" },
        h(
          "button",
          {
            class: "btn",
            type: "button",
            "aria-pressed": String(state.rawSse),
            onclick: () => {
              state.rawSse = !state.rawSse;
              renderDetail();
            },
          },
          state.rawSse ? "Show reassembled message" : "Show raw event stream",
        ),
      ),
    );
    page.append(
      state.rawSse ? codeBox("text/event-stream", String(res.body)) : codeBox(
        "Message (reassembled from stream)",
        model.detail.response_message ?? model.detail.response_error,
      ),
    );
  } else {
    page.append(
      res.body_encoding === "none"
        ? h("div", { class: "muted" }, "(no body)")
        : codeBox(res.body_encoding.toUpperCase(), res.body),
    );
  }
  return page;
}

function kvTable(record) {
  return h(
    "table",
    { class: "kv" },
    h(
      "tbody",
      {},
      Object.entries(record ?? {}).map(([key, value]) =>
        h(
          "tr",
          {},
          h("td", {}, key),
          h(
            "td",
            { class: "mono" },
            Array.isArray(value) ? value.join("\n") : String(value),
          ),
        )
      ),
    ),
  );
}

function metaPage(model) {
  const { request: req, response: res } = model.detail;
  const timing = {
    id: model.summary.id,
    received: req?.ts ?? "–",
    remote_addr: req?.remote_addr ?? "–",
    url: req?.url ?? "–",
    upstream_url: req?.upstream_url ?? "–",
    ttfb: fmtMs(res?.ttfb_ms),
    duration: fmtMs(res?.duration_ms),
    stream_end: res?.stream_end ?? "–",
  };
  for (const key of ["error", "upstream_error", "proxy_error"]) {
    if (res?.[key]) timing[key] = res[key];
  }
  return h(
    "div",
    { class: "page" },
    h("h3", {}, "Timing"),
    kvTable(timing),
    h("h3", {}, "Request headers (from client)"),
    kvTable(req?.headers),
    h("h3", {}, "Upstream request headers (as forwarded)"),
    kvTable(req?.upstream_headers),
    h("h3", {}, "Response headers"),
    res
      ? kvTable(res.headers)
      : h("div", { class: "muted" }, "Awaiting response…"),
  );
}

// ------------------------------------------------------------ keyboard

document.addEventListener("keydown", (event) => {
  if (
    event.target instanceof HTMLInputElement ||
    event.target instanceof HTMLSelectElement
  ) {
    if (event.key === "Escape") event.target.blur();
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  if (currentRoute().view !== "detail") return;
  switch (event.key) {
    case "Escape":
      location.hash = "#/";
      break;
    case "[":
      goRequest(neighbours().older);
      break;
    case "]":
      goRequest(neighbours().newer);
      break;
    case "j":
    case "ArrowDown":
    case "k":
    case "ArrowUp": {
      if (state.tab !== "conversation" || !state.detail?.items) return;
      const visible = visibleIndices(state.detail);
      const pos = visible.indexOf(state.selected);
      const down = event.key === "j" || event.key === "ArrowDown";
      const next = visible[pos === -1 ? 0 : pos + (down ? 1 : -1)];
      if (next !== undefined) {
        event.preventDefault();
        selectItem(next);
      }
      break;
    }
  }
});

$pricing.addEventListener("click", () => {
  const open = currentRoute().view === "detail"
    ? state.entries.get(state.detailId)?.model
    : undefined;
  openPricingDialog(open);
});
addEventListener("hashchange", route);
setLive();
route();
connect();
