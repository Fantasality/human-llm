/* 人肉大模型 · 总机 —— 前端逻辑 */
"use strict";

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const S = {
  mode: "manual",
  upstream: { baseUrl: "", model: "", enabled: false, hasKey: false },
  accessKeySet: false,
  replyTimeoutSec: 300,
  pendingCount: 0,
};
const tickets = new Map(); // id -> {id,createdAt,model,messages,status,answer?,source?}
let selectedId = null;
let bellOn = localStorage.getItem("hllm-bell") !== "off";

// ---------- 基础组件 ----------
function toast(msg, kind) {
  const box = document.createElement("div");
  box.className = "toast " + (kind || "ok");
  box.textContent = msg;
  $("#toasts").appendChild(box);
  setTimeout(() => box.remove(), 3500);
}

async function api(path, opts) {
  const res = await fetch(path, Object.assign({ headers: { "Content-Type": "application/json" } }, opts || {}));
  let data = null;
  try { data = await res.json(); } catch (_) { /* 非 JSON */ }
  if (!res.ok) {
    const msg = (data && data.error && data.error.message) || `HTTP ${res.status}`;
    toast(msg, "err");
    throw new Error(msg);
  }
  return data;
}

function beep() {
  if (!bellOn) return;
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = 880;
    g.gain.value = 0.07;
    osc.connect(g); g.connect(ctx.destination);
    osc.start();
    setTimeout(() => { osc.stop(); ctx.close(); }, 130);
  } catch (_) { /* 无音频设备忽略 */ }
}

function fmtTime(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function contentText(c) {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => (p && p.text) || "").join("");
  return JSON.stringify(c);
}
const lastUserMsg = (t) => [...(t.messages || [])].reverse().find((m) => m.role === "user");

// ---------- 渲染 ----------
function setIfNotFocused(el, val) { if (document.activeElement !== el) el.value = val; }

function applyState(s) { Object.assign(S, s); renderState(); }

function renderState() {
  $("#mode-manual").classList.toggle("active", S.mode === "manual");
  $("#mode-auto").classList.toggle("active", S.mode === "auto");
  const autoBtn = $("#mode-auto");
  autoBtn.disabled = !S.upstream.enabled;
  autoBtn.title = S.upstream.enabled ? "所有新请求转给上游模型代答" : "需要先在右侧配置并启用上游";

  updatePill();

  setIfNotFocused($("#up-base"), S.upstream.baseUrl);
  setIfNotFocused($("#up-model"), S.upstream.model);
  $("#up-key").placeholder = S.upstream.hasKey ? "已保存 ●●●●●●（留空保留旧 Key）" : "sk-…";
  $("#access-key").placeholder = S.accessKeySet ? "已设置 ●●●●●●（留空提交 = 清除）" : "留空提交 = 清除";
  setIfNotFocused($("#timeout-sec"), String(S.replyTimeoutSec));

  const toggleBtn = $("#btn-up-toggle");
  toggleBtn.textContent = S.upstream.enabled ? "停用上游" : "启用上游";
  toggleBtn.classList.toggle("danger", S.upstream.enabled);

  renderCmds();
}

function updatePill() {
  const pill = $("#pending-pill");
  const n = S.pendingCount != null ? S.pendingCount : [...tickets.values()].filter((t) => t.status === "pending").length;
  pill.textContent = n > 0 ? `⏳ ${n} 单待接` : "空闲";
  pill.className = "pill " + (n > 0 ? "busy" : "idle");
}

function renderCmds() {
  const model = S.upstream.enabled ? S.upstream.model : "human-operator";
  const key = S.accessKeySet ? "<你的访问密钥>" : "anything";
  const origin = location.origin;
  $("#cmd-curl").textContent =
    `curl ${origin}/v1/chat/completions -H "Content-Type: application/json" -H "Authorization: Bearer ${key}" -d "{\\"model\\":\\"${model}\\",\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"在吗？\\"}]}"`;
  $("#cmd-ps").textContent =
    `Invoke-RestMethod -Uri "${origin}/v1/chat/completions" -Method Post -ContentType "application/json" -Headers @{Authorization="Bearer ${key}"} -Body '{"model":"${model}","messages":[{"role":"user","content":"在吗？"}]}'`;
}

const SOURCE_TAG = { operator: "🧑‍✈️ 操作员", upstream: "🤖 上游", skip: "⏭ 跳过", timeout: "⏰ 超时", cancelled: "🚫 客户端取消" };

function cardEl(t) {
  const card = document.createElement("div");
  card.className = "card " + (t.status === "pending" ? "pending" : "resolved") + (t.id === selectedId ? " selected" : "");
  if (t.status === "pending") card.addEventListener("click", () => { selectedId = t.id; renderCards(); renderDock(); });

  const head = document.createElement("div");
  head.className = "card-head";
  const mkSpan = (cls, txt) => { const el = document.createElement("span"); el.className = cls; el.textContent = txt; return el; };
  head.append(
    mkSpan("card-time", fmtTime(t.createdAt)),
    mkSpan("badge", t.model || "human-operator"),
    mkSpan("hint", `${(t.messages || []).length} 条消息`)
  );
  if (t.status === "resolved") head.append(mkSpan("src-tag", SOURCE_TAG[t.source] || t.source));
  card.appendChild(head);

  const lu = lastUserMsg(t);
  const body = document.createElement("div");
  body.className = "card-body";
  body.textContent = lu ? contentText(lu.content) : "(无用户消息)";
  card.appendChild(body);

  if ((t.messages || []).length > 1 || (lu && contentText(lu.content).length > 200)) {
    const details = document.createElement("details");
    const sum = document.createElement("summary");
    sum.textContent = "全部消息";
    const pre = document.createElement("pre");
    pre.className = "msgs";
    for (const m of t.messages || []) {
      const line = document.createElement("div");
      line.className = "msg " + m.role;
      line.append(mkSpan("role", m.role), mkSpan("", "  " + contentText(m.content)));
      pre.appendChild(line);
    }
    details.append(sum, pre);
    card.appendChild(details);
  }

  if (t.status === "resolved" && t.answer) {
    const ans = document.createElement("div");
    ans.className = "answer";
    ans.textContent = "↩ " + t.answer;
    card.appendChild(ans);
  }
  return card;
}

function renderCards() {
  const wrap = $("#cards");
  wrap.textContent = "";
  const list = [...tickets.values()].sort((a, b) => b.createdAt - a.createdAt);
  for (const t of list) wrap.appendChild(cardEl(t));
  $("#empty-hint").style.display = list.length ? "none" : "";
}

function renderDock() {
  const hasSel = selectedId && tickets.get(selectedId) && tickets.get(selectedId).status === "pending";
  $("#dock-target").textContent = hasSel ? `回复工单 ${selectedId.slice(0, 8)}…` : "未选中待接工单";
  for (const id of ["#btn-send", "#btn-skip", "#btn-delegate"]) $(id).disabled = !hasSel;
}

function autoSelect() {
  const cur = selectedId && tickets.get(selectedId);
  if (cur && cur.status === "pending") { renderCards(); renderDock(); return; }
  const pend = [...tickets.values()].filter((t) => t.status === "pending").sort((a, b) => b.createdAt - a.createdAt);
  selectedId = pend.length ? pend[0].id : null;
  renderCards();
  renderDock();
}

// ---------- 数据加载 ----------
async function loadPending() {
  try {
    const list = await api("/api/pending");
    for (const t of list) if (!tickets.has(t.id)) tickets.set(t.id, Object.assign({}, t, { status: "pending" }));
    const ids = new Set(list.map((t) => t.id));
    for (const t of tickets.values()) {
      if (t.status === "pending" && !ids.has(t.id)) {
        t.status = "resolved"; t.source = "timeout"; t.answer = "(工单已离开队列)";
      }
    }
    renderCards();
    autoSelect();
    updatePill();
  } catch (_) { /* 服务未就绪 */ }
}

// ---------- SSE ----------
function setConn(ok) {
  const light = $("#conn-light");
  light.className = "light " + (ok ? "green" : "red");
  light.title = ok ? "事件流已连接" : "事件流断开，重连中…";
}

function connect() {
  const es = new EventSource("/api/events");
  es.onopen = () => setConn(true);
  es.onerror = () => setConn(false);
  es.addEventListener("hello", (e) => { applyState(JSON.parse(e.data)); loadPending(); });
  es.addEventListener("request", (e) => {
    const t = JSON.parse(e.data);
    if (!tickets.has(t.id)) {
      tickets.set(t.id, Object.assign({}, t, { status: "pending" }));
      beep();
    }
    renderCards();
    autoSelect();
    S.pendingCount = [...tickets.values()].filter((x) => x.status === "pending").length;
    updatePill();
  });
  es.addEventListener("resolved", (e) => {
    const r = JSON.parse(e.data);
    const t = tickets.get(r.id);
    if (t) {
      t.status = "resolved"; t.source = r.source; t.answer = r.preview;
      if (selectedId === r.id) selectedId = null;
      renderCards();
      renderDock();
    }
    loadPending();
  });
  es.addEventListener("state", (e) => applyState(JSON.parse(e.data)));
}

// ---------- 动作 ----------
async function sendReply() {
  const content = $("#reply-box").value.trim();
  if (!selectedId) return toast("先选择一个待接工单", "err");
  if (!content) return toast("回复内容不能为空", "err");
  await api("/api/reply", { method: "POST", body: JSON.stringify({ id: selectedId, content }) });
  $("#reply-box").value = "";
  toast("已发送回 API ✓");
}

function bind() {
  $("#btn-send").addEventListener("click", () => sendReply().catch(() => {}));
  $("#reply-box").addEventListener("keydown", (e) => { if (e.ctrlKey && e.key === "Enter") sendReply().catch(() => {}); });
  $("#btn-skip").addEventListener("click", async () => {
    if (!selectedId) return;
    await api("/api/skip", { method: "POST", body: JSON.stringify({ id: selectedId }) }).catch(() => {});
  });
  $("#btn-delegate").addEventListener("click", async () => {
    if (!selectedId) return;
    toast("正在转接上游…");
    await api("/api/delegate", { method: "POST", body: JSON.stringify({ id: selectedId }) }).catch(() => {});
  });

  $("#mode-manual").addEventListener("click", async () => applyState(await api("/api/mode", { method: "POST", body: '{"mode":"manual"}' }).catch(() => S)));
  $("#mode-auto").addEventListener("click", async () => applyState(await api("/api/mode", { method: "POST", body: '{"mode":"auto"}' }).catch(() => S)));

  $("#btn-up-save").addEventListener("click", async () => {
    const s = await api("/api/config", {
      method: "POST",
      body: JSON.stringify({ upstream: { baseUrl: $("#up-base").value, apiKey: $("#up-key").value, model: $("#up-model").value } }),
    });
    $("#up-key").value = "";
    applyState(s);
    toast("上游配置已保存 ✓");
  });

  $("#btn-up-test").addEventListener("click", async () => {
    toast("正在测试上游连通…");
    const r = await api("/api/upstream-test", { method: "POST" });
    if (r.ok) {
      const dl = $("#model-list");
      dl.textContent = "";
      for (const m of r.models) { const o = document.createElement("option"); o.value = m; dl.appendChild(o); }
      toast(`上游连通 ✓ 模型 ${r.models.length} 个${r.models.length ? "：" + r.models.slice(0, 5).join(", ") + (r.models.length > 5 ? " …" : "") : ""}`);
      if (!$("#up-model").value && r.models.length) $("#up-model").value = r.models[0];
    } else {
      toast("上游测试失败：" + (r.error || "HTTP " + r.status), "err");
    }
  });

  $("#btn-up-toggle").addEventListener("click", async () => {
    applyState(await api("/api/upstream-enable", { method: "POST", body: JSON.stringify({ enabled: !S.upstream.enabled }) }).catch(() => S));
  });

  $("#btn-sec-save").addEventListener("click", async () => {
    const keyVal = $("#access-key").value;
    const tVal = Number($("#timeout-sec").value);
    let changed = false;
    if (Number.isInteger(tVal) && tVal >= 10 && tVal <= 3600 && tVal !== S.replyTimeoutSec) {
      applyState(await api("/api/timeout", { method: "POST", body: JSON.stringify({ replyTimeoutSec: tVal }) }));
      changed = true;
    }
    if (keyVal || S.accessKeySet) {
      applyState(await api("/api/access-key", { method: "POST", body: JSON.stringify({ accessKey: keyVal }) }));
      $("#access-key").value = "";
      toast(keyVal ? "访问密钥已保存 ✓" : "访问密钥已清除");
      changed = true;
    }
    if (changed) toast("安全设置已更新 ✓");
    else toast("没有需要保存的更改");
  });

  $$(".copy").forEach((b) => b.addEventListener("click", async () => {
    const text = b.dataset.cmd || ($("#" + b.dataset.target) ? $("#" + b.dataset.target).textContent : "");
    try { await navigator.clipboard.writeText(text); toast("已复制 ✓"); }
    catch (_) {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      toast("已复制 ✓");
    }
  }));

  const bellBtn = $("#bell");
  const renderBell = () => {
    bellBtn.textContent = bellOn ? "🔔" : "🔕";
    bellBtn.title = bellOn ? "新单提示音：开（点击关闭）" : "新单提示音：关（点击开启）";
  };
  bellBtn.addEventListener("click", () => {
    bellOn = !bellOn;
    localStorage.setItem("hllm-bell", bellOn ? "on" : "off");
    renderBell();
    if (bellOn) beep();
  });
  renderBell();

  $("#side-toggle").addEventListener("click", () => {
    const collapsed = document.body.classList.toggle("side-collapsed");
    $("#side-toggle").textContent = collapsed ? "⟨" : "⟩";
  });
}

// ---------- 启动 ----------
bind();
connect();
loadPending();
api("/api/state").then(applyState).catch(() => {});
setInterval(() => {
  loadPending();
  api("/api/state").then(applyState).catch(() => {});
}, 20000);
