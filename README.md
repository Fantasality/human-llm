# 🎛 人肉大模型 · 总机（Human-as-LLM Switchboard）

把你**本人**打包成一个 **OpenAI 兼容的大模型 API**：任何支持自定义 base_url 的 AI 应用都能"调用你"——请求弹进你的聊天接线台，你打字回复，标准 OpenAI 格式原路返回。也可以一键切换"自动托管"，让配置好的上游供应商模型代答。

```
外部 AI 应用 ──POST /v1/chat/completions──▶ 本机总机 (server.js)
                                             │
                              ┌── 人工接答 ──▶ 你在聊天窗口打字 ─┐
                              │                                  ▼
                              └── 自动托管 ──▶ 上游供应商 API ──▶ 标准 OpenAI 响应返回
```

## 快速开始（零依赖，Node ≥ 18）

```powershell
cd C:\Users\Admin\Documents\worksapce1\human-llm
node server.js
```

- 聊天接线台：<http://127.0.0.1:8787>
- API 端点：`http://127.0.0.1:8787/v1/chat/completions`
- 换端口：`$env:PORT=9000; node server.js`

## 三步接线

1. **开总机**：运行 `node server.js`，浏览器打开 <http://127.0.0.1:8787>。
2. **（可选）接上游**：右侧栏「上游接入」填 baseUrl（如 `https://api.openai.com/v1` 或任意 OpenAI 兼容网关）、apiKey、点 **[测试并拉取模型]** → 选 model → **[保存配置]** → **[启用上游]**。
3. **选模式**：顶栏切 **人工接答**（每单由你亲手回）或 **自动托管**（全部转上游模型代答）。

## 把你接入任意 AI 应用

任何支持 OpenAI 协议的客户端，把 base_url 指过来即可：

| 参数 | 值 |
|---|---|
| base_url | `http://127.0.0.1:8787/v1` |
| api_key | 你在「安全」面板设置的访问密钥（未设置则随便填） |
| model | `human-operator`（人工）；或已启用的上游模型名 |

**curl 自测：**

```bash
curl http://127.0.0.1:8787/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"human-operator","messages":[{"role":"user","content":"在吗？帮我润色一句话"}]}'
```

发出后回到聊天台，会看到琥珀色待接单 → 输入回复 → **发送回 API**，curl 立刻拿到标准响应。

**Python（openai SDK）：**

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="anything")
r = client.chat.completions.create(
    model="human-operator",
    messages=[{"role": "user", "content": "用一句话介绍你自己"}],
)
print(r.choices[0].message.content)
```

**流式**：请求体加 `"stream": true` 即可，总机会在你回复后以 SSE 分片吐出（等待期间不发帧，客户端不会误判结束）。

## 路由规则

| 当前模式 | 请求 model | 实际谁答 |
|---|---|---|
| 人工接答 | 任意 | 你（聊天台） |
| 人工接答 | = 已启用的上游模型名 | 上游模型（按名点单） |
| 自动托管 | 任意 | 上游模型 |
| 任意 | 单卡上点 [转上游代答] | 上游模型（仅此单） |
| 任意 | 超时未回 | 返回超时提示文案（finish_reason=stop） |

## 安全

- 默认只监听本机回环，外网不可见。
- **暴露公网（穿透）之前，务必在「安全」面板设置访问密钥**——否则拿到网址的任何人都能消耗你的接口。
- 上游 apiKey 只存本机 `config.json`，绝不写入日志与前端。

## 内网穿透（让公网调用你）

见 [TUNNEL.md](TUNNEL.md)：cloudflared 免注册快速隧道（30 秒上手）、ngrok、Tailscale、frp 自建四种方案对比与完整命令。

## 文件结构

```
human-llm/
├── server.js          # 零依赖 Node 服务：OpenAI 兼容 API + 接线台 API + SSE
├── public/            # 聊天接线台前端（原生 HTML/CSS/JS）
│   ├── index.html
│   ├── app.js
│   └── style.css
├── test/mock-upstream.js  # 测试用模拟 OpenAI 上游（端口 8799）
├── config.json        # 运行时自动生成的配置（含密钥，勿外传）
├── TUNNEL.md          # 内网穿透完整教程
└── README.md
```
