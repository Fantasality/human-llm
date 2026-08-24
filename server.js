/* 人肉大模型 · 总机 —— 把操作员本人打包成 OpenAI 兼容大模型 API
 * 零依赖实现（Node ≥ 18）。启动：node server.js（换端口：$env:PORT=9000; node server.js）
 */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

// ---------- 路径 ----------
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const CONFIG_PATH = path.join(ROOT, "config.json");

// ---------- 配置（持久化到 config.json） ----------
const config = {
  port: Number(process.env.PORT) || 8787,
  replyTimeoutSec: 300,
  accessKey: "",
  upstream: { baseUrl: "", apiKey: "", model: "", enabled: false },
};

try {
  if (fs.existsSync(CONFIG_PATH)) {
    const saved = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    if (Number.isFinite(saved.replyTimeoutSec)) config.replyTimeoutSec = saved.replyTimeoutSec;
    if (typeof saved.accessKey === "string") config.accessKey = saved.accessKey;
    if (saved.upstream && typeof saved.upstream === "object") {
      config.upstream.baseUrl = String(saved.upstream.baseUrl || "");
      config.upstream.apiKey = String(saved.upstream.apiKey || "");
      config.upstream.model = String(saved.upstream.model || "");
      config.upstream.enabled = Boolean(saved.upstream.enabled);
    }
  }
} catch (e) {
  console.warn("[配置] 读取 config.json 失败，使用默认配置：" + e.message);
}

function saveConfig() {
  const tmp = CONFIG_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), "utf8");
  fs.renameSync(tmp, CONFIG_PATH);
}

// ---------- 运行时状态 ----------
let mode = "manual"; // manual=人工接答 | auto=自动托管
const startedAt = Date.now();
const pending = new Map(); // id -> ticket
const sseClients = new Set();

function state() {
  return {
    mode,
    upstream: {
      baseUrl: config.upstream.baseUrl,
      model: config.upstream.model,
      enabled: config.upstream.enabled,
      hasKey: Boolean(config.upstream.apiKey),
    },
    accessKeySet: Boolean(config.accessKey),
    replyTimeoutSec: config.replyTimeoutSec,
    pendingCount: pending.size,
    startedAt,
  };
}

function broadcast(event, data) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of sseClients) {
    try { c.res.write(frame); } catch (_) { /* 忽略单个客户端写失败 */ }
  }
}
const broadcastState = () => broadcast("state", state());

// ---------- 小工具 ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uuid = () => crypto.randomUUID();
const estTokens = (s) => Math.max(1, Math.ceil(String(s || "").length / 4));
const maskKey = (k) => (k ? k.slice(0, 3) + "***" + k.slice(-3) : "(空)");
const authHeaders = () => (config.upstream.apiKey ? { Authorization: "Bearer " + config.upstream.apiKey } : {});

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("请求体超过 2MB 上限")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch (_) { reject(new Error("JSON 解析失败")); }
    });
    req.on("error", reject);
  });
}

function json(res, code, obj) {
  const buf = Buffer.from(JSON.stringify(obj), "utf8");
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Content-Length": buf.length });
  res.end(buf);
}
const errJson = (res, code, message, type = "invalid_request_error", code2) =>
  json(res, code, { error: { message, type, code: code2 } });

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "authorization,content-type,x-api-key");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
}

// ---------- 人工队列 ----------
function enqueue(ticket, req) {
  return new Promise((resolve) => {
    ticket.resolve = resolve;
    pending.set(ticket.id, ticket);
    broadcast("request", { id: ticket.id, createdAt: ticket.createdAt, model: ticket.model, messages: ticket.messages });
    // 客户端在等待期间断开连接 → 撤销工单，避免操作员回复"幽灵工单"
    req.on("close", () => {
      if (pending.delete(ticket.id)) {
        clearTimeout(ticket.timer);
        broadcast("resolved", { id: ticket.id, source: "cancelled", preview: "客户端在等待期间断开连接" });
        broadcastState();
        resolve({ content: "[已取消] 客户端在等待回复期间断开了连接。", source: "cancelled" });
      }
    });
    ticket.timer = setTimeout(() => {
      if (pending.delete(ticket.id)) {
        const msg = `[无人值守超时] 操作员在 ${config.replyTimeoutSec} 秒内未回复，请稍后重试或改用自动托管。`;
        broadcast("resolved", { id: ticket.id, source: "timeout", preview: msg.slice(0, 200) });
        broadcastState();
        resolve({ content: msg, source: "timeout" });
      }
    }, config.replyTimeoutSec * 1000);
  });
}

function settle(ticket, out) {
  clearTimeout(ticket.timer);
  pending.delete(ticket.id);
  broadcast("resolved", { id: ticket.id, source: out.source, preview: String(out.content || out.error || "").slice(0, 200) });
  broadcastState();
  ticket.resolve(out);
}

// ---------- 上游转发 ----------
async function forwardUpstream(messages) {
  const base = config.upstream.baseUrl.replace(/\/+$/, "");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const r = await fetch(base + "/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify({ model: config.upstream.model, messages, stream: false }),
      signal: ctrl.signal,
    });
    const text = await r.text();
    if (!r.ok) throw new Error(`上游 HTTP ${r.status}：${text.slice(0, 300)}`);
    let data;
    try { data = JSON.parse(text); } catch (_) { throw new Error("上游返回非 JSON：" + text.slice(0, 120)); }
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (typeof content !== "string") throw new Error("上游响应缺少 choices[0].message.content");
    return { content, model: data.model || config.upstream.model };
  } finally {
    clearTimeout(timer);
  }
}

async function upstreamTest() {
  const base = config.upstream.baseUrl.replace(/\/+$/, "");
  try {
    const r = await fetch(base + "/models", { headers: { ...authHeaders() }, signal: AbortSignal.timeout(15000) });
    const text = await r.text();
    if (!r.ok) return { ok: false, models: [], status: r.status, error: `HTTP ${r.status}：${text.slice(0, 200)}` };
    const data = JSON.parse(text);
    const models = ((data && data.data) || []).map((x) => x && x.id).filter(Boolean);
    return { ok: true, models, status: r.status, error: null };
  } catch (e) {
    return { ok: false, models: [], status: null, error: String((e && e.message) || e) };
  }
}

// ---------- /v1 处理 ----------
function checkAuth(req) {
  if (!config.accessKey) return true;
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ""));
  const key = (m ? m[1] : String(req.headers["x-api-key"] || "")).trim();
  return key === config.accessKey;
}

async function handleChat(req, res) {
  const body = await readBody(req);
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0 ||
      !messages.every((m) => m && typeof m === "object" && typeof m.role === "string")) {
    return errJson(res, 400, "messages 必须为非空数组，且每个元素包含 role 字段");
  }
  const model = typeof body.model === "string" && body.model ? body.model : "human-operator";
  const created = Math.floor(Date.now() / 1000);
  const id = "chatcmpl-" + uuid();

  // 路由：上游已启用 且（自动托管 或 按模型名点单）→ 转上游；否则进人工队列
  const useUpstream = config.upstream.enabled && (mode === "auto" || model === config.upstream.model);

  let content, servedBy;
  if (useUpstream) {
    try {
      const out = await forwardUpstream(messages);
      content = out.content;
      servedBy = "upstream";
    } catch (e) {
      return errJson(res, 502, "上游转发失败：" + e.message, "upstream_error");
    }
  } else {
    const out = await enqueue({ id: uuid(), createdAt: Date.now(), model, messages }, req);
    if (out.error) return errJson(res, 502, out.error, "upstream_error");
    content = out.content;
    servedBy = out.source; // operator | skip | timeout | upstream(delegate)
  }

  if (body.stream) {
    // 说明：人工接答可能等待数分钟，拿到答案之前不发任何 data 帧，避免客户端误判流已结束。
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "x-request-id": id,
    });
    const frame = (delta, finish) =>
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish === undefined ? null : finish }] })}\n\n`;
    res.write(frame({ role: "assistant", content: "" }));
    for (let i = 0; i < content.length; i += 24) {
      res.write(frame({ content: content.slice(i, i + 24) }));
      await sleep(30);
    }
    res.write(frame({}, "stop"));
    res.write("data: [DONE]\n\n");
    return res.end();
  }

  const pt = estTokens(JSON.stringify(messages));
  const ct = estTokens(content);
  return json(res, 200, {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct },
    served_by: servedBy,
  });
}

// ---------- /api 处理（接线台内部，同源无鉴权） ----------
async function handleApi(req, res, pathname) {
  const M = req.method;
  if (M === "GET" && pathname === "/api/state") return json(res, 200, state());
  if (M === "GET" && pathname === "/api/pending") {
    return json(res, 200, [...pending.values()].map(({ id, createdAt, model, messages }) => ({ id, createdAt, model, messages })));
  }

  const body = await readBody(req);

  if (M === "POST" && pathname === "/api/config") {
    const up = body.upstream || {};
    if (typeof up.baseUrl === "string") config.upstream.baseUrl = up.baseUrl.trim().replace(/\/+$/, "");
    if (typeof up.model === "string") config.upstream.model = up.model.trim();
    if (typeof up.apiKey === "string" && up.apiKey.trim() !== "") config.upstream.apiKey = up.apiKey.trim(); // 留空=保留旧值
    saveConfig();
    console.log("[配置] 上游已保存 baseUrl=%s model=%s apiKey=%s", config.upstream.baseUrl, config.upstream.model, maskKey(config.upstream.apiKey));
    broadcastState();
    return json(res, 200, state());
  }

  if (M === "POST" && pathname === "/api/upstream-enable") {
    const want = Boolean(body.enabled);
    if (want && (!config.upstream.baseUrl || !config.upstream.model)) {
      return errJson(res, 400, "上游未配置完整（baseUrl 与 model 必填；apiKey 可选，本地模型服务可免 Key），请先保存配置");
    }
    config.upstream.enabled = want;
    saveConfig();
    broadcastState();
    return json(res, 200, state());
  }

  if (M === "POST" && pathname === "/api/upstream-test") {
    return json(res, 200, await upstreamTest());
  }

  if (M === "POST" && pathname === "/api/mode") {
    if (body.mode !== "manual" && body.mode !== "auto") return errJson(res, 400, 'mode 必须为 "manual" 或 "auto"');
    if (body.mode === "auto" && !config.upstream.enabled) return errJson(res, 400, "自动托管需要先启用上游（右侧面板配置并启用）");
    mode = body.mode;
    console.log("[模式] 已切换 → " + (mode === "auto" ? "自动托管（上游代答）" : "人工接答"));
    broadcastState();
    return json(res, 200, state());
  }

  if (M === "POST" && pathname === "/api/access-key") {
    config.accessKey = typeof body.accessKey === "string" ? body.accessKey.trim() : "";
    saveConfig();
    broadcastState();
    return json(res, 200, state());
  }

  if (M === "POST" && pathname === "/api/timeout") {
    const n = Number(body.replyTimeoutSec);
    if (!Number.isInteger(n) || n < 10 || n > 3600) return errJson(res, 400, "replyTimeoutSec 必须为 10..3600 的整数");
    config.replyTimeoutSec = n;
    saveConfig();
    broadcastState();
    return json(res, 200, state());
  }

  if (M === "POST" && pathname === "/api/reply") {
    const t = pending.get(body.id);
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!t) return errJson(res, 404, "工单不存在或已处理", "invalid_request_error", "not_found");
    if (!content) return errJson(res, 400, "回复内容不能为空");
    settle(t, { content, source: "operator" });
    return json(res, 200, { ok: true });
  }

  if (M === "POST" && pathname === "/api/skip") {
    const t = pending.get(body.id);
    if (!t) return errJson(res, 404, "工单不存在或已处理", "invalid_request_error", "not_found");
    settle(t, { content: "[已跳过] 操作员未处理该请求。", source: "skip" });
    return json(res, 200, { ok: true });
  }

  if (M === "POST" && pathname === "/api/delegate") {
    const t = pending.get(body.id);
    if (!t) return errJson(res, 404, "工单不存在或已处理", "invalid_request_error", "not_found");
    if (!config.upstream.enabled) return errJson(res, 400, "上游未启用，无法转接");
    clearTimeout(t.timer);
    pending.delete(t.id);
    try {
      const out = await forwardUpstream(t.messages);
      broadcast("resolved", { id: t.id, source: "upstream", preview: out.content.slice(0, 200) });
      broadcastState();
      t.resolve({ content: out.content, source: "upstream" });
      return json(res, 200, { ok: true });
    } catch (e) {
      broadcast("resolved", { id: t.id, source: "upstream", preview: "上游转发失败：" + e.message });
      t.resolve({ error: "上游转发失败：" + e.message });
      return json(res, 200, { ok: true }); // 转接指令本身成功，失败已回传给原始调用方
    }
  }

  return errJson(res, 404, "Not Found: " + pathname);
}

// ---------- 静态文件 ----------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function serveStatic(req, res, pathname) {
  const rel = pathname === "/" ? "/index.html" : pathname;
  let fp;
  try { fp = path.normalize(path.join(PUBLIC_DIR, decodeURIComponent(rel))); } catch (_) { return errJson(res, 400, "Bad path"); }
  if (!fp.startsWith(PUBLIC_DIR)) return errJson(res, 403, "Forbidden");
  fs.readFile(fp, (err, buf) => {
    if (err) return errJson(res, 404, "Not Found: " + pathname);
    res.writeHead(200, { "Content-Type": MIME[path.extname(fp).toLowerCase()] || "application/octet-stream" });
    res.end(buf);
  });
}

// ---------- 总路由 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const pathname = url.pathname;
  try {
    if (req.method === "OPTIONS" && pathname.startsWith("/v1/")) {
      cors(res);
      res.writeHead(204);
      return res.end();
    }

    if (pathname.startsWith("/v1/")) {
      cors(res);
      if (!checkAuth(req)) {
        res.setHeader("Connection", "close");
        return errJson(res, 401, "访问密钥缺失或不正确（请在聊天台「安全」面板设置后携带 Authorization: Bearer <密钥>）", "invalid_request_error", "invalid_api_key");
      }
      if (req.method === "GET" && pathname === "/v1/models") {
        const data = [{ id: "human-operator", object: "model", created: Math.floor(startedAt / 1000), owned_by: "you" }];
        if (config.upstream.enabled) data.push({ id: config.upstream.model, object: "model", created: Math.floor(startedAt / 1000), owned_by: "upstream" });
        return json(res, 200, { object: "list", data });
      }
      if (req.method === "POST" && pathname === "/v1/chat/completions") return await handleChat(req, res);
      return errJson(res, 404, "Not Found: " + pathname);
    }

    if (pathname === "/healthz") {
      return json(res, 200, { ok: true, uptime: Math.floor((Date.now() - startedAt) / 1000), pendingCount: pending.size });
    }

    if (pathname === "/api/events" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
      });
      res.write(`event: hello\ndata: ${JSON.stringify(state())}\n\n`);
      const client = { res };
      sseClients.add(client);
      const ping = setInterval(() => {
        try { res.write(`event: ping\ndata: {"t":${Date.now()}}\n\n`); } catch (_) { /* ignore */ }
      }, 15000);
      req.on("close", () => { clearInterval(ping); sseClients.delete(client); });
      return;
    }

    if (pathname.startsWith("/api/")) return await handleApi(req, res, pathname);

    if (req.method === "GET") return serveStatic(req, res, pathname);
    return errJson(res, 404, "Not Found");
  } catch (e) {
    console.error("[错误]", req.method, pathname, e);
    if (!res.headersSent) errJson(res, 500, "服务器内部错误：" + e.message, "server_error");
    else { try { res.end(); } catch (_) { /* ignore */ } }
  }
});

server.on("error", (e) => {
  if (e && e.code === "EADDRINUSE") {
    console.error(`[启动失败] 端口 ${config.port} 已被占用。换端口：$env:PORT=9000; node server.js`);
    process.exit(1);
  }
  throw e;
});

server.listen(config.port, "127.0.0.1", () => {
  const base = `http://127.0.0.1:${config.port}`;
  console.log("──────────────────────────────────────────────");
  console.log("🎛  人肉大模型 · 总机 已就绪");
  console.log(`   聊天接线台 : ${base}`);
  console.log(`   API 端点   : ${base}/v1/chat/completions`);
  console.log(`   模型列表   : ${base}/v1/models`);
  console.log(`   外部客户端把 base_url 指到 ${base}/v1 即可调用你`);
  console.log("──────────────────────────────────────────────");
});

process.on("SIGINT", () => {
  console.log("\n[关闭] 总机下线，再见。");
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
});
