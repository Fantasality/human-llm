// 测试用模拟 OpenAI 上游：端口 8799，提供 /v1/models 与 /v1/chat/completions
// 用法：node test/mock-upstream.js
const http = require("http");

const PORT = 8799;
const REPLY = "MOCK_REPLY：我是模拟上游模型，这条回复来自 mock-upstream。";

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  res.setHeader("Content-Type", "application/json");

  if (req.method === "GET" && url.pathname === "/v1/models") {
    res.end(JSON.stringify({
      object: "list",
      data: [{ id: "mock-mini", object: "model" }, { id: "mock-large", object: "model" }],
    }));
    return;
  }

  if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.end(JSON.stringify({
        id: "chatcmpl-mock-001",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: "mock-mini",
        choices: [{ index: 0, message: { role: "assistant", content: REPLY }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
    return;
  }

  res.statusCode = 404;
  res.end(JSON.stringify({ error: { message: "mock upstream: not found " + url.pathname } }));
});

server.listen(PORT, "127.0.0.1", () => console.log(`[mock-upstream] listening http://127.0.0.1:${PORT}/v1`));
