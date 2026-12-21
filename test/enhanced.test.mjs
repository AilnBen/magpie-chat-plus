// Node.js built-in test runner suite (node --test test/enhanced.test.mjs).
// Mirrors all original security/contract invariants from chat.test.mjs AND
// verifies the enhanced fork features (systemEnabled, rememberModel, metadata,
// restoreUpdated, recall/undo/regenerate/fork/search/copy/export/shortcuts).
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const rootDir = join(here, "..");
const tmp = mkdtempSync(join(tmpdir(), "page-chat-node-"));
const cfg = join(tmp, "magpie");
mkdirSync(cfg, { recursive: true });
writeFileSync(join(cfg, "caller-keys.json"), JSON.stringify([{ name: "chat", secret: "mk-node-key" }]));
process.env.XDG_CONFIG_HOME = tmp;
delete process.env.MAGPIE_API_KEY;
delete process.env.MAGPIE_GATEWAY_KEY;
delete process.env.MAGPIE_ADDR;

const seen = [];
const gateway = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (url.pathname === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      data: [
        { id: "fake/model-a", display_name: "Model A", owned_by: "fake", reasoning: true, reasoning_levels: ["low", "high"] },
        { id: "fake/model-b", display_name: "Model B", owned_by: "openai" }
      ]
    }));
    return;
  }
  if (url.pathname === "/v1/chat/completions") {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    seen.push({ auth: req.headers.authorization, body });
    const chunk = (o) => `data: ${JSON.stringify(o)}\n\n`;
    const sseBody = chunk({ choices: [{ delta: { content: "hel" } }] })
      + chunk({ choices: [{ delta: { content: "lo" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })
      + "data: [DONE]\n\n";
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(sseBody);
    return;
  }
  res.writeHead(404);
  res.end("no");
});

let svc, port, token;

function raw(method, path, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      method,
      path,
      headers: { host: `127.0.0.1:${port}`, ...headers }
    }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

test.before(async () => {
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  process.env.MAGPIE_CHAT_GATEWAY = `http://127.0.0.1:${gateway.address().port}`;
  const { startServer } = await import("../lib/server.mjs");
  svc = await startServer({ configDir: cfg, options: { port: 0 } });
  port = svc.port;
  const page = await raw("GET", "/");
  token = /name="magpie-chat-token" content="([0-9a-f]+)"/.exec(page.body)?.[1];
});

test.after(async () => {
  await svc?.close();
  await new Promise((resolve) => gateway.close(resolve));
  rmSync(tmp, { recursive: true, force: true });
});

const json = { "content-type": "application/json" };

test("security: HTML carries token without CORS, and API enforces token + Origin + Host", async () => {
  const page = await raw("GET", "/", { origin: "null" });
  assert.equal(page.status, 200);
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(page.headers["access-control-allow-origin"], undefined);

  assert.equal((await raw("GET", "/api/conversations", { origin: "null" })).status, 403);
  assert.equal((await raw("GET", "/api/conversations", { origin: "https://evil.example", "x-magpie-chat-token": token })).status, 403);
  assert.equal((await raw("GET", "/api/ping", { host: `evil.example:${port}` })).status, 403);
  assert.equal((await raw("GET", "/api/ping", { host: `localhost:${port}` })).status, 200);
});

test("security & portability: chat UI keeps relative URLs, exactly 2 fetch calls, no localStorage, safeImgSrc", () => {
  const app = readFileSync(join(rootDir, "chat", "app.js"), "utf8");
  const appNoComments = app.replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(appNoComments, /["'`]\/api\//);
  assert.doesNotMatch(app, /localStorage|sessionStorage|indexedDB|XMLHttpRequest|new WebSocket|EventSource|sendBeacon/);

  const calls = [...app.matchAll(/fetch\(([^,)]+),\s*([^\n]*)/g)].map((m) => m[2]);
  assert.equal(calls.length, 2, "chat/app.js must keep exactly 2 fetch() calls");
  assert.ok(calls[0].startsWith("init"));
  assert.match(app, /fetch\("api\/chat", \{\s*method: "POST",\s*headers: authHeaders\(/);

  const html = readFileSync(join(rootDir, "chat", "index.html"), "utf8");
  assert.doesNotMatch(html, /(href|src)="\//);
  assert.ok(html.includes('href="api/fonts.css"'));

  const start = app.indexOf("function safeImgSrc");
  const end = app.indexOf("function remoteImgLink");
  assert.ok(start > 0 && end > start);
  const safeImgSrc = new Function(app.slice(start, end) + "\nreturn safeImgSrc")();
  assert.equal(safeImgSrc("data:image/png;base64,AA=="), "data:image/png;base64,AA==");
  assert.equal(safeImgSrc("https://evil.example/a.png"), "");
  assert.equal(safeImgSrc("blob:https://evil.example/a.png"), "");

  assert.match(app, /else if \(refs\.body && refs\.msg\.content\) renderMarkdown\(refs\.body, refs\.msg\.content\)/);
});

test("plugin manifest declares standalone magpie-chat-plus metadata for marketplace coexistence", async () => {
  const mod = await import("../index.mjs");
  assert.equal(mod.default.id, "magpie-chat-plus");
  assert.equal(typeof mod.default.server, "function");
  const pkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));
  assert.equal(pkg.name, "magpie-chat-plus");
  assert.equal(pkg.magpie.page.title, "Chat+");
  assert.equal(pkg.magpie.page.titles.zh, "对话+");
  assert.equal(pkg.magpie.page.file, "page/index.html");
  assert.equal(pkg.magpie.options.port, 3478);
  assert.deepEqual(pkg.magpie.page.service, { port: 3478, option: "port" });
  assert.ok(pkg.keywords.includes("magpie-plugin"));
  assert.equal(pkg.scripts?.postinstall, undefined);
  const ping = JSON.parse((await raw("GET", "/api/ping")).body);
  assert.equal(ping.ok, true);
  assert.equal(ping.plugin, "magpie-chat-plus");
});

test("bugfix: systemEnabled and rememberModel persist in /api/settings", async () => {
  const h = { ...json, origin: "null", "x-magpie-chat-token": token };
  const saved = JSON.parse((await raw("POST", "/api/settings", h, {
    system: "MY_CUSTOM_PROMPT",
    systemEnabled: false,
    rememberModel: false
  })).body);
  assert.equal(saved.systemEnabled, false);
  assert.equal(saved.rememberModel, false);
  assert.equal(saved.system, "MY_CUSTOM_PROMPT");

  const fetched = JSON.parse((await raw("GET", "/api/settings", h)).body);
  assert.equal(fetched.systemEnabled, false);
  assert.equal(fetched.rememberModel, false);
});

test("bugfix: /api/chat honors body.systemEnabled=false and body.system override", async () => {
  const h = { ...json, origin: "null", "x-magpie-chat-token": token };
  await raw("POST", "/api/settings", h, { system: "STORED_SYS", systemEnabled: true });

  const offRes = await raw("POST", "/api/chat", h, {
    model: "fake/model-a",
    system: "STORED_SYS",
    systemEnabled: false,
    messages: [{ role: "user", content: "hello" }]
  });
  assert.equal(offRes.status, 200);
  const offSent = seen.at(-1);
  assert.equal(offSent.auth, "Bearer mk-node-key");
  assert.equal(offSent.body.messages.some((m) => m.role === "system" && String(m.content).includes("STORED_SYS")), false);

  const onRes = await raw("POST", "/api/chat", h, {
    model: "fake/model-a",
    system: "OVERRIDE_SYS",
    systemEnabled: true,
    messages: [{ role: "user", content: "hello" }]
  });
  assert.equal(onRes.status, 200);
  const onSent = seen.at(-1);
  assert.equal(onSent.body.messages.some((m) => m.role === "system" && String(m.content).includes("OVERRIDE_SYS")), true);

  await raw("POST", "/api/settings", h, { system: "", systemEnabled: true, rememberModel: true });
});

test("bugfix: image-only user messages are forwarded to gateway as multimodal content", async () => {
  const h = { ...json, origin: "null", "x-magpie-chat-token": token };
  const imgData = "data:image/png;base64,iVBORw0KGgo=";
  const res = await raw("POST", "/api/chat", h, {
    model: "fake/model-a",
    messages: [{ role: "user", content: "", files: [{ name: "shot.png", kind: "image", data: imgData }] }]
  });
  assert.equal(res.status, 200);
  const lastMsg = seen.at(-1).body.messages.at(-1);
  assert.equal(lastMsg.role, "user");
  assert.ok(Array.isArray(lastMsg.content));
  assert.equal(lastMsg.content[0].type, "image_url");
  assert.equal(lastMsg.content[0].image_url.url, imgData);
});

test("conversations support model, effort, restoreUpdated (for delete undo), and attachment preview", async () => {
  const h = { ...json, origin: "null", "x-magpie-chat-token": token };
  const origTs = 1712345678000;
  const saved = JSON.parse((await raw("POST", "/api/conversations", h, {
    title: "Undo Target",
    model: "fake/model-a",
    effort: "high",
    restoreUpdated: origTs,
    messages: [
      { role: "user", content: "", files: [{ name: "pic.png", kind: "image", data: "data:image/png;base64,AA==" }] },
      { role: "assistant", content: "looks nice", model: "fake/model-a" }
    ]
  })).body);
  assert.equal(saved.model, "fake/model-a");
  assert.equal(saved.effort, "high");
  assert.equal(saved.updated, origTs);

  // Delete and verify gone
  assert.equal((await raw("DELETE", "/api/conversations/" + saved.id, h)).status, 200);
  assert.equal((await raw("GET", "/api/conversations/" + saved.id, h)).status, 404);

  // Restore with exact ID and timestamp (undo delete)
  const restored = JSON.parse((await raw("POST", "/api/conversations", h, {
    id: saved.id,
    title: saved.title,
    model: saved.model,
    effort: saved.effort,
    restoreUpdated: saved.updated,
    messages: saved.messages
  })).body);
  assert.equal(restored.id, saved.id);
  assert.equal(restored.updated, origTs);
  assert.equal(restored.messages.length, 2);

  const list = JSON.parse((await raw("GET", "/api/conversations", h)).body);
  const item = list.items.find((x) => x.id === saved.id);
  assert.ok(item);
  assert.equal(item.model, "fake/model-a");
  assert.equal(item.preview, "[附件]");
  assert.equal(item.count, 2);
});

test("UI contains all enhanced interactive controls and pure-attachment history retention", () => {
  const html = readFileSync(join(rootDir, "chat", "index.html"), "utf8");
  const app = readFileSync(join(rootDir, "chat", "app.js"), "utf8");
  for (const id of [
    "sessionSearch", "sessionSearchClear", "scrollBottomBtn", "exportBtn",
    "exportPop", "convStats", "stopRecallBtn", "rememberModel", "toastAct"
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html missing #${id}`);
  }
  for (const fn of [
    "function recallTurn", "function stopAndRecall", "function deleteAssistantTurn",
    "function regenerateFrom", "function resendFrom", "function forkConversation",
    "function formatMarkdownExport", "function exportConversationFile",
    "function applyRememberedModel", "function updateConvStats", "function updateScrollBottomBtn"
  ]) {
    assert.ok(app.includes(fn), `app.js missing ${fn}`);
  }
  assert.ok(app.includes("code-copy"), "app.js should render code copy button");
  assert.ok(app.includes("Boolean(m.files && m.files.length)"), "history filter should keep attachment-only user turns");
  assert.ok(app.includes("modelSearchClear"), "app.js should include model search clear button");
  assert.ok(app.includes("pop-search-box"), "app.js should include dedicated model search header");
});
