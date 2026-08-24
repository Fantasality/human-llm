# 内网穿透教程：把本地 http://127.0.0.1:8787 暴露到公网（Windows / PowerShell）

本教程面向 **Windows 10/11 + PowerShell** 用户。你的本地服务是一个 Node 实现的「OpenAI 兼容 API + 聊天接线台」，监听在 `http://127.0.0.1:8787`。目标：让外部的 AI 应用 / OpenAI 兼容客户端能通过一个公网 HTTPS 地址调用它。

---

## ⚠️ 安全清单（暴露前必读，务必逐条确认）

> **把服务暴露到公网 = 任何拿到网址的人都能访问它。** 隧道工具本身不做鉴权，安全要靠你自己：

- 🚨 **暴露前务必先在聊天台的设置里开启「访问密钥」（API Key）**——否则任何拿到网址的人都能无限制地消耗你的接口和上游模型额度。
- 🔒 各方案隧道自带 HTTPS（cloudflared / ngrok / Tailscale Funnel 均如此），公网到隧道的链路是加密的；但**不要把上游供应商的 apiKey 写进前端页面或打印到日志里**。
- ⏹️ **不用时及时 Ctrl+C 关闭隧道**；常驻型配置要用对应的 off/reset 命令关闭（见各方案"如何停止"）。
- 🔍 **定期检查本地服务日志里的异常调用**：陌生来源、异常高频请求、不是你发起的对话。
- 💸 留意流量限制：ngrok 免费版与 Tailscale Funnel 有带宽/流量约束，frp 消耗你 VPS 的流量。

---

## 一、什么是「内网穿透」？

**内网穿透**：通过一个中转服务，把只能在内网访问的本地服务映射成一个公网可访问的地址。

你的服务监听在 `127.0.0.1`（回环地址），只有本机能访问。外部访问不到它有两个原因：

1. **NAT（网络地址转换）**：家用/办公宽带通常没有公网 IP，多台设备共享运营商或路由器的出口 IP。外部发起的连接无法穿过 NAT 找到你这台机器。
2. **防火墙**：Windows 防火墙和路由器默认拦截所有入站连接；公司网络还会严格管控出入站。

内网穿透的思路是**反着连**：本地运行一个小客户端，主动向中转服务器（Cloudflare/ngrok/Tailscale/你自己的 VPS）建立一条出站连接；外部用户访问中转服务器上的公网地址，流量沿这条已建立的连接回流到你的 `8787` 端口。

下面按「上手难度从低到高」介绍四种方案，每种都给出适用场景、安装、完整命令、注册要求、免费额度与停止方法。**文中安装包 ID、免费额度等信息均已联网核对，但以官网实时页面为准。**

---

## 二、方案 A：cloudflared 快速隧道（免注册，30 秒上线）

### 适用场景

最快看到效果的方式：临时演示、给外部 AI 应用试连一下、自己快速验证。不需要 Cloudflare 账号、不需要域名。缺点是**每次重启域名都会变**。

### 安装（winget 包 ID：`Cloudflare.cloudflared`）

```powershell
winget install -e --id Cloudflare.cloudflared
```

安装完成后**关闭并重新打开 PowerShell**（让 PATH 生效），验证：

```powershell
cloudflared --version
```

### 启动隧道

```powershell
cloudflared tunnel --url http://localhost:8787
```

几秒后终端会输出一行类似：

```text
https://random-words-here.trycloudflare.com
```

这个 `*.trycloudflare.com` 地址就是你的公网入口，外部 AI 应用把它当作 OpenAI Base URL（如 `https://random-words-here.trycloudflare.com/v1`）即可调用。

另开一个 PowerShell 窗口验证隧道是否打通（地址换成你实际拿到的域名）：

```powershell
Invoke-RestMethod -Uri "https://random-words-here.trycloudflare.com/v1/models" -Headers @{ Authorization = "Bearer 你的访问密钥" }
```

能返回模型列表 JSON 就说明「公网 → Cloudflare 边缘 → 隧道 → 本地 8787」整条链路已通。后面几种方案都可以用同样的办法验证。

### 要点

- **无需注册账号**，完全免费。
- 域名是**随机分配的临时域名，每次重启 cloudflared 都会变**，不能写死进客户端配置。
- 只要那个 PowerShell 窗口开着隧道就活着；窗口一关，隧道即失效。
- trycloudflare 属于"尽力而为"的免费服务，官方未承诺可用性 SLA 与速率配额（以官网为准）；需要固定域名应改用 Cloudflare 正式 Tunnel（需账号+域名，本文不展开）。

### 如何停止

在该 PowerShell 窗口按 **Ctrl+C** 即可，临时域名随之作废。

---

## 三、方案 B：ngrok（需注册，功能最全）

### 适用场景

需要**相对固定的公网地址**长期接入外部 AI 应用（比如某些平台只允许填一个回调/Base URL），并且想要请求检查界面。免费版够个人使用。

### 安装（winget 包 ID：`Ngrok.Ngrok`）

```powershell
winget install -e --id Ngrok.Ngrok
```

不想用 winget 可从官方直链下载 zip 解压（以官网下载页为准）：

```powershell
Invoke-WebRequest -Uri "https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-windows-amd64.zip" -OutFile "$env:TEMP\ngrok.zip"
Expand-Archive "$env:TEMP\ngrok.zip" -DestinationPath "$env:LOCALAPPDATA\Programs\ngrok" -Force
```

### 注册并配置 authtoken（必须）

1. 到 <https://dashboard.ngrok.com/signup> 注册（邮箱/GitHub/Google 均可），免费。
2. 在仪表盘的 **Your Authtoken** 页复制 token，然后执行（重开 PowerShell 后）：

```powershell
ngrok config add-authtoken <把这里替换成你的authtoken>
```

### 启动隧道

```powershell
ngrok http 8787
```

终端会显示转发地址，形如 `https://xxxx.ngrok-free.app -> http://localhost:8787`。同时可用浏览器打开 <http://127.0.0.1:4040> 查看每个请求的详细内容（调试神器）。

复用账户自带的**固定开发域名**（免费 1 个，在 dashboard 的 Domains 页查看）：

```powershell
ngrok http 8787 --url=你的名字.ngrok-free.app
```

### 免费版限制（以 ngrok 官方 pricing-limits 文档为准）

- **最多 3 个在线端点**；端点本身无在线时长上限。
- **1 个自动分配的开发域名**（形如 `xxx.ngrok-free.app`，名字不可自选），可通过 `--url` 复用实现固定地址；不指定则每次启动随机。
- 免费版会对**浏览器 HTML 流量插入警告拦截页**（interstitial page，防钓鱼滥用）。纯 API 调用不受影响；若某客户端被拦，可在请求头加 `ngrok-skip-browser-warning: 1` 绕过（以官方文档为准）。
- TCP 类型的固定地址需要验证信用卡后才能获得。

### 如何停止

在运行窗口按 **Ctrl+C**；固定域名不会被释放，下次还能用。

---

## 四、方案 C：Tailscale Serve / Funnel（组网思路）

### 适用场景与前两者的区别

Tailscale 先把你的设备组成一张虚拟局域网（tailnet，基于 WireGuard）。它有两种暴露方式，含义完全不同：

- **Serve**：只把服务发布到 **tailnet 内部**——你自己的电脑、手机、VPS 装了 Tailscale 登录同一账号就能访问，**完全不暴露公网**。适合"我自己的几台设备要用我的大模型接口"。
- **Funnel**：把服务经 Tailscale 中继发布到**公网**，任何人都能访问，域名固定为 `机器名.你的tailnet名.ts.net`。

与 cloudflared/ngrok 的区别：没有随机域名、不用管防火墙打洞，但需要注册 Tailscale 账号并在每台访问设备上登录。

### 安装（winget 包 ID：`Tailscale.Tailscale`）

```powershell
winget install -e --id Tailscale.Tailscale
# 安装后从开始菜单打开 Tailscale 并在浏览器中完成登录，然后重开 PowerShell：
tailscale status   # 能列出设备说明组网成功
```

### Serve：仅 tailnet 内可访问（推荐先用这个）

```powershell
tailscale serve 8787
# 输出 https://<机器名>.<tailnet名>.ts.net ，同一账号下的其他设备即可访问
```

### Funnel：公开到互联网

首次使用 Funnel 需要**双重开启**（已核实：Funnel 默认关闭）：既要在 Tailscale 管理后台层面满足条件，也要在设备上开启。好在直接执行命令时 CLI 会弹出网页引导你完成授权，自动签发 HTTPS 证书并把 funnel 节点属性写进策略文件：

```powershell
tailscale funnel 8787
# 输出公网地址 https://<机器名>.<tailnet名>.ts.net （443 端口）
```

手动方式（管理员操作）：管理后台 **DNS → HTTPS Certificates → Enable**，并在 **Access controls** 策略文件中加入 funnel 节点属性（后台 Funnel 区块点 "Add Funnel to policy" 即可自动添加）：

```json
"nodeAttrs": [ { "target": ["autogroup:member"], "attr": ["funnel"] } ]
```

Funnel 已知限制（以官网为准）：仅支持 443/8443/10000 三个公网端口、仅 TLS 流量、带宽限速不可调、域名只能是 ts.net 子域、新 DNS 记录全球生效最长约 10 分钟。

### 如何停止

```powershell
Ctrl+C                       # 结束前台命令
tailscale serve --https=443 off    # 关闭 serve 发布
tailscale funnel --https=443 off   # 关闭 funnel 公网发布
tailscale serve reset        # 或一次性清空全部 serve/funnel 配置
```

不同版本参数略有差异，以 `tailscale serve -h` 输出为准。

---

## 五、方案 D：frp（自有 VPS 时，完全可控）

### 适用场景

你有一台带公网 IP 的 VPS（阿里云/腾讯云/Vultr 等），最好再有一个域名。frp 开源免费，速度和稳定性取决于你的 VPS，数据不过第三方隧道商的手。以下为 frp 新版（v0.52+，TOML 配置格式）的最小可用配置，字段名已按 frp 官方 README 核对。

### 服务端（VPS 上，Linux 为例）

到 <https://github.com/fatedier/frp/releases> 下载对应系统版本，解压后在 VPS 上创建 `frps.toml`：

```toml
bindPort = 7000          # frpc 连接 frps 用的端口
vhostHTTPPort = 8080     # HTTP 访问入口端口
auth.token = "请改成一段随机长字符串"   # 强烈建议：客户端连接口令
```

启动：`./frps -c frps.toml`（记得在云厂商安全组放行 7000 和 8080 端口）。

### 客户端（Windows 本机）

下载 Windows 版并解压到例如 `C:\Tools\frp`，在同目录创建 `frpc.toml`（可用下面这条 PowerShell 命令直接生成）：

```powershell
@"
serverAddr = "你的VPS公网IP"
serverPort = 7000
auth.token = "与服务端一致"

[[proxies]]
name = "my-llm"
type = "http"
localPort = 8787
customDomains = ["llm.example.com"]   # 换成你的域名
"@ | Set-Content -Path C:\Tools\frp\frpc.toml -Encoding utf8

C:\Tools\frp\frpc.exe -c C:\Tools\frp\frpc.toml
```

启动后终端出现 `start proxy success` 字样即连接成功。

然后把域名 `llm.example.com` 用 A 记录解析到 VPS 公网 IP，外部即可用 `http://llm.example.com:8080/v1` 访问。

### customDomains 说明与"没有域名怎么办"

- `type = "http"` 的代理靠 **Host 请求头**区分不同客户端，所以**必须配域名**（customDomains 或 subdomain），不能只填 IP。
- **没有域名时改用 tcp 类型**，用「VPS IP + 远程端口」直连：

```toml
[[proxies]]
name = "my-llm-tcp"
type = "tcp"
localPort = 8787
remotePort = 18787   # 外部访问 VPS的18787 端口（安全组需放行）
```

此时外部 Base URL 为 `http://VPS公网IP:18787/v1`。注意这是明文 HTTP 且 IP 直接暴露，务必开启聊天台访问密钥，并考虑自行在前面加反向代理做 HTTPS（以 frp 官方文档为准）。

### 如何停止

客户端与服务器各自在运行窗口 **Ctrl+C**；生产环境建议注册为系统服务常驻（见 frp 官方文档）。

---

## 六、动手前先自测：本地服务必须先跑通

无论选哪种方案，隧道只是搬运工——**先把本地服务本身调通**再暴露：

```powershell
# 本机直接请求，应返回正常响应（模型列表 JSON 或欢迎页内容）
Invoke-RestMethod -Uri "http://127.0.0.1:8787/v1/models"

# 若报错"无法连接到远程服务器"，说明 8787 服务根本没起来，先解决本地服务
```

再记住一条通用排错链路：**外部客户端 → 隧道公网域名（HTTPS）→ 本地隧道进程 → 127.0.0.1:8787**。哪一段断了就去查哪一段：

- 公网域名打不开：隧道进程是否还在运行？
- 隧道在运行但外部访问报 502/503 网关错误：本地 8787 服务是否存活、端口有没有写对？
- 本机能通、外部不行：防火墙/公司出站限制（见常见坑）。

---

不确定怎么选？一句话建议：

- 只想 30 秒试一下效果 → **方案 A**；
- 要固定网址长期给外部 AI 应用用、不想买 VPS → **方案 B**；
- 主要给自己多台设备用 → **方案 C 的 Serve**；偶尔公开分享 → Funnel；
- 有 VPS 和域名、追求速度与完全掌控 → **方案 D**。

## 七、方案对比表

| 方案 | 需要注册 | 固定域名 | 免费程度 | 最适合的场景 |
|------|----------|----------|----------|--------------|
| cloudflared 快速隧道 | ❌ 不需要 | ❌ 每次重启随机变 | 完全免费，无需账号 | 临时演示、快速试用 |
| ngrok | ✅ 需要账号 | ✅ 免费 1 个固定开发域（名字不可自选） | 免费版 3 个端点/1 个域名，有浏览器警告页 | 外部 AI 应用长期接入、需要固定回调地址 |
| Tailscale Serve/Funnel | ✅ 需要账号 | ✅ 固定（机器名.ts.net） | 个人版免费；Funnel 带宽受限 | 自己多设备互访（Serve）/小范围公开（Funnel） |
| frp | ❌ 工具免注册 | ✅ 完全自有（自己的域名/IP） | 软件开源免费，VPS 自费 | 有 VPS 和域名，追求速度与完全可控 |

---

## 八、常见坑

1. **公司防火墙拦截出站连接**：隧道依赖出站 HTTPS（443）。企业网络若限制出站，cloudflared/ngrok 连不上中转服务器会一直重连；Tailscale 直连失败会退回 DERP 中继（能通但慢）。先换手机热点验证是不是网络环境问题。
2. **Windows 防火墙首次弹窗要点"允许"**：首次运行 cloudflared/ngrok/frpc 会弹出入站/出站许可框，点允许。你的本地服务只监听 `127.0.0.1:8787`，本来就不对外，无需额外开入站规则。
3. **cloudflared 首次下载慢/失败**：winget 拉取慢时可改为从 GitHub Releases 直链手动下载 `cloudflared-windows-amd64.exe`：<https://github.com/cloudflare/cloudflared/releases/latest>，放到 PATH 目录或直接用完整路径运行。
4. **winget 装完提示"找不到命令"**：当前 PowerShell 窗口的 PATH 未刷新，关掉重开一个窗口即可。
5. **端口改成非 8787 时所有命令要同步改**：本文所有示例中的 `8787` 都要换成实际端口（cloudflared 的 `--url`、ngrok 的 `http 8787`、tailscale 的 `serve/funnel 8787`、frpc 的 `localPort`）。
6. **trycloudflare 域名是随机的**：每次重启都变，绝不能写死进 AI 应用的 Base URL 配置；需要固定地址请用 ngrok 固定开发域、Tailscale ts.net 域名或 frp 自有域名。
7. **API 客户端收到 ngrok 拦截页/报错**：那是免费版浏览器警告页，给请求加 `ngrok-skip-browser-warning` 头即可绕过（以官方文档为准）。
8. **隧道开着但外部访问报 502/网关错误**：多半是本地 8787 服务挂了或端口对不上，先用第六节的命令自测本地服务是否存活。
9. **本机挂着代理软件（Clash/V2Ray 等）时隧道连不上**：隧道进程可能走了系统代理，可尝试退出代理软件、或为其配置直连规则后再启动（以各代理工具文档为准）。

---

## 九、参考文档（以上安装包 ID / 链接均以官网为准）

- cloudflared winget 包信息：<https://winget.run/pkg/Cloudflare/cloudflared>；官方仓库：<https://github.com/cloudflare/cloudflared>
- Cloudflare Quick Tunnels 官方文档：<https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/>
- ngrok 免费计划限制（官方）：<https://ngrok.com/docs/pricing-limits/free-plan-limits>；定价与限制总览：<https://ngrok.com/docs/pricing-limits>
- ngrok Windows 安装与 authtoken（官方）：<https://ngrok.com/docs/gateway/device-gateway/windows>；下载页：<https://ngrok.com/download>
- Tailscale Funnel 官方文档：<https://tailscale.com/kb/1223/funnel>；Tailscale Serve：<https://tailscale.com/docs/features/tailscale-serve>
- frp 官方仓库（含 TOML 配置示例）：<https://github.com/fatedier/frp>；HTTP 自定义域名示例：<https://gofrp.org/en/docs/examples/vhost-http/>

> 本文撰写时已联网核实各方案的 winget 包 ID、命令语法与免费额度；产品策略随时可能调整，动手前请以上述官方页面最新内容为准。
