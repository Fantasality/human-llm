// 冒烟测试：对运行中的总机做全链路验证
// 前置：node server.js（默认测 8788 端口实例）+ node test/mock-upstream.js（8799）
// 用法：$env:BASE_URL='http://127.0.0.1:8788'; node test/smoke.mjs
const BASE = process.env.BASE_URL || "http://127.0.0.1:8788";
const MOCK = "http://127.0.0.1:8799/v1";
let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${extra}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const post = (p, body) => fetch(BASE + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const getJson = async (p) => (await fetch(BASE + p)).json();

// ---- T1 健康检查 ----
const h = await getJson("/healthz");
ok("T1 healthz", h.ok === true);

// ---- T2 模型列表含 human-operator ----
const m = await getJson("/v1/models");
ok("T2 v1/models", Array.isArray(m.data) && m.data.some((x) => x.id === "human-operator"));

// ---- T3 人工回路（非流式）：请求挂起 → 接线台回复 → 标准响应 ----
let inflight = post("/v1/chat/completions", { model: "human-operator", messages: [{ role: "user", content: "你好，总机" }] });
await sleep(700);
let pend = await getJson("/api/pending");
ok("T3a 工单入队", pend.length === 1 && pend[0].messages?.[0]?.content === "你好，总机", JSON.stringify(pend).slice(0, 200));
await post("/api/reply", { id: pend[0].id, content: "我是人工回复" });
const r3 = await (await inflight).json();
ok("T3b 人工回复原路返回", r3.choices?.[0]?.message?.content === "我是人工回复" && r3.object === "chat.completion" && r3.usage?.total_tokens > 0, JSON.stringify(r3).slice(0, 200));

// ---- T4 跳过 ----
inflight = post("/v1/chat/completions", { messages: [{ role: "user", content: "跳过我" }] });
await sleep(700);
pend = await getJson("/api/pending");
if (pend.length === 1) {
  await post("/api/skip", { id: pend[0].id });
  const r4 = await (await inflight).json();
  ok("T4 skip", (r4.choices?.[0]?.message?.content || "").includes("跳过"), JSON.stringify(r4).slice(0, 150));
} else ok("T4 skip", false, "队列不为1");

// ---- T5 流式：拿到回复后分片 SSE + [DONE] ----
inflight = post("/v1/chat/completions", { model: "human-operator", messages: [{ role: "user", content: "来点流式" }], stream: true });
await sleep(700);
pend = await getJson("/api/pending");
if (pend.length === 1) {
  await post("/api/reply", { id: pend[0].id, content: "这是流式回复内容ABC" });
  const res5 = await inflight;
  const ct = res5.headers.get("content-type") || "";
  const text = await res5.text();
  ok("T5 流式SSE", ct.includes("text/event-stream") && text.includes("chat.completion.chunk") && text.includes("流式回复") && text.includes("[DONE]"), `ct=${ct} head=${text.slice(0, 120)}`);
} else ok("T5 流式SSE", false, "队列为空");

// ---- T6 上游未配置时切自动托管应被拒绝 ----
const r6 = await post("/api/mode", { mode: "auto" });
ok("T6 未配上游禁自动", r6.status === 400);

// ---- T7 配置模拟上游并测试连通 ----
await post("/api/config", { upstream: { baseUrl: MOCK, apiKey: "", model: "mock-mini" } });
const t7 = await (await post("/api/upstream-test")).json();
ok("T7a upstream-test", t7.ok === true && Array.isArray(t7.models) && t7.models.includes("mock-mini"), JSON.stringify(t7).slice(0, 200));

// ---- T8 启用上游 + 自动托管 → 任意请求转上游 ----
await post("/api/upstream-enable", { enabled: true });
const e8 = await (await post("/api/mode", { mode: "auto" })).json();
ok("T8a 切自动成功", e8.mode === "auto");
const r8 = await (await post("/v1/chat/completions", { model: "anything", messages: [{ role: "user", content: "hi" }] })).json();
ok("T8b 自动托管走上游", (r8.choices?.[0]?.message?.content || "").includes("MOCK_REPLY") && r8.served_by === "upstream", JSON.stringify(r8).slice(0, 200));

// ---- T9 按模型名点单：manual 模式下指名上游模型也应转发 ----
await post("/api/mode", { mode: "manual" });
const r9 = await (await post("/v1/chat/completions", { model: "mock-mini", messages: [{ role: "user", content: "点名" }] })).json();
ok("T9 按模型名点单上游", (r9.choices?.[0]?.message?.content || "").includes("MOCK_REPLY"));

// ---- T10 转上游代答（delegate）----
inflight = post("/v1/chat/completions", { messages: [{ role: "user", content: "帮我转接" }] });
await sleep(700);
pend = await getJson("/api/pending");
if (pend.length === 1) {
  const d = await post("/api/delegate", { id: pend[0].id });
  const r10 = await (await inflight).json();
  ok("T10 delegate", d.ok === true && (r10.choices?.[0]?.message?.content || "").includes("MOCK_REPLY"), JSON.stringify(r10).slice(0, 150));
} else ok("T10 delegate", false, "队列为空");

// ---- T11 访问密钥：未带 → 401；带上 → 放行（先切自动托管，避免请求挂到人工队列） ----
await post("/api/mode", { mode: "auto" });
await post("/api/access-key", { accessKey: "secret123" });
const noAuth = await post("/v1/chat/completions", { messages: [{ role: "user", content: "x" }] });
const withAuth = await fetch(BASE + "/v1/chat/completions", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer secret123" }, body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }) });
const r11 = await (await withAuth).json();
ok("T11 访问密钥", noAuth.status === 401 && withAuth.status === 200 && (r11.choices?.[0]?.message?.content || "").includes("MOCK_REPLY"), `noAuth=${noAuth.status}`);
await post("/api/access-key", { accessKey: "" });

// ---- 收尾：恢复人工模式、停用上游 ----
await post("/api/upstream-enable", { enabled: false });
await post("/api/mode", { mode: "manual" });

console.log(`\nSMOKE RESULT: ${pass}/${pass + fail} passed${fail ? `，${fail} failed` : " 🎉"}`);
process.exit(fail ? 1 : 0);
