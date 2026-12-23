# MiniMax Code 网页版 LLM 协议抓取（2026-12-16）

> 状态：现行。抓包 + 本地复现全部验证通过，Node 端可直连。
> 背景：buddy-switch 仓库 issue #269 希望接入 MiniMax Code 免费积分；本文档是 LLM 链路的完整协议记录。
> 凭据侧（~/.minimax/auth + web JWT）见 lib/minimax-web.js / lib/credentials.js，本文档只覆盖模型调用。

## 链路总览

- 建会话：`POST https://agent.minimax.cn/minimax-cloud/api/v1/agent/{agent_id}/session`
- 发消息：`POST https://agent-stream.minimax.cn/minimax-cloud/api/v1/session/{session_id}/message`
  - 响应 `text/event-stream`，自定义类型化事件流（**非 OpenAI 格式**）

## 认证与签名（已双重验证）

- 鉴权：长期 JWT（~1 年）放 query `token=` 参数即可；`token` 头可选（加了也 200）
- `x-timestamp`：秒级；`x-signature` = `md5("{ts}I*7Cf%WZ#S&%1RlZJ&C2{body}")`
  - 盐硬编码：`I*7Cf%WZ#S&%1RlZJ&C2`；body 为原始 JSON 字符串，GET 空 body 时为 `""`
  - 服务端强校验（错 → 400 `{"error":"invalid signature"}`）
- query 必须带全套设备指纹参数（缺 → 401 空 body，这是当时 curl/python 401 的真实原因）：`device_platform/biz_id/app_id/version_code/unix(毫秒)/timezone_offset/sys_language/lang/uuid/device_id/os_name/browser_name/browser_language/browser_platform/user_id/screen_width/screen_height/token/client/region/timezone_id`——直接用 `webQuery()` 生成
- ~~客户端 TLS 指纹拦截~~（2026-12-16 Rust spike 推翻）：curl / python urllib / **reqwest(rustls) / wreq 裸指纹**在带全套 query + 签名时全部 200。当时观察到的 401 空 body 实为缺设备指纹参数（上一行），不是 TLS 指纹层。网关直接用现有 reqwest 栈即可，无需 rquest/wreq。Rust 端到端已验证（/tmp/mm-spike，建会话+发消息+SSE 收流）
## 请求体

```json
{"content":"...",
 "model":{"provider_id":"minimax","model_id":"MiniMax-M3.1-Flash",
          "reasoning":true,"thinking":{"effort":"default"},"context_limit":512000},
 "turn_id":"<uuid>",        // 可省略（Node 实测没带也行）
 "worktreeMode":false}
```

## 响应 SSE 事件

- `type:6` `agent_message_chunk`：内容增量（`msg_content`、`chunk_index`、`finish`、`finish_reason`）
- `type:2` `agent_message`：完整消息，含 `usage{input_tokens,output_tokens,cache_read,context_window}` 和 `context_usage`（上下文构成：SYSTEM_PROMPT/TOOLS/SKILLS/MEMORY/MESSAGES）
- 其他：`type:10`、`query_collapse_view`（轮次状态）、用户消息回显（type:2 role:user）等

## 关键架构事实

- **云端 harness**：system prompt + ~12.8k 工具定义 + skills 由服务端注入，对话历史在服务端 session 里。发一句"1+1"也计 ~17k input tokens（大头是 cache_read）
- 翻译层要按**会话型协议**做（OpenAI 消息数组 → session + message），同 TRAE Work 模式；参考 dumate2api 的会话型通道设计
- 网页端可用模型：M3.1-Flash（default 档）；免费积分按请求数计费（非 token）

## 复现代码

见 checkin-all 仓库；`lib/minimax-web.js` 的 `webQuery()` + `lib/signin.js` 的 `signRequest()` 组合即可直连（本文档的验证脚本就是用它们写的，未入库）。
