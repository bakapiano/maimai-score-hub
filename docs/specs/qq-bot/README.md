# MaiScoreHub Official QQ Bot — 架构与产品设计文档

> **状态**：架构与全 5 个功能模块 + 测试方案均已定稿，可按实施分期进入 PR 开发。  
> **创建日期**：2026-12-29  
> **代码位置**：`qq-bot/`（独立包）+ `backend/`（身份桥接模块与 PG migration）

---

## 1. 背景与平台实测结论（2026-12-29 已实测验证）

基于个人主体认证通过的官方 QQ 机器人（`MaiScoreHub Bot`，AppID `1906849099`）实测结果：

| 验证项 | 实测结论 | 对设计的影响 |
| --- | --- | --- |
| **主体与公域范围** | 已完成**个人主体认证**；`好友（私聊）`、`群聊（上限 2,000 群）`、`频道`、`允许被搜索到` 开关均已解锁 | 满足面向舞萌玩家的公开发布需求；如未来超 2,000 群再升级企业主体 |
| **用户身份互通** | 同一 `bot_app_id` 下，**单聊 `user_openid` 与多个不同群聊的 `member_openid` 100% 一致**；真实 QQ 号不可获取；频道 `author.id` 独立 | **绑定一次，私聊与所有群聊自动通用**；DB 预留 `id_type` 以兼容未来频道接入 |
| **接入方式** | 同时支持 **WebSocket**（免公网域名，适合本地/Mac mini）与 **Webhook**（HTTPS + Ed25519 验签，适合 Server 5 生产） | 抽象 `BotTransport`，一套代码靠环境变量无缝切换 |
| **富文本与按钮** | 自定义 Markdown (`msg_type=2`)、内联指令标签 (`<qqbot-cmd-enter>` / `<qqbot-cmd-input>`)、自定义 Keyboard 按钮 (`type=0/1/2`) 与 `INTERACTION_CREATE` 回调全部可用 | 可实现零背指令的现代化卡片 + 按钮交互 |
| **单聊流式消息** | `POST /v2/users/{openid}/stream_messages`（`content_raw`、首片不带 `stream_msg_id`、同流共用 `msg_seq`、`input_state: 1 -> 10`）可用 | 极适合私聊二维码同步、DXNet 同步的单气泡实时进度播报 |
| **外链 URL 能力** | 对 `https://maiscorehub.bakapiano.com`，**纯文本 URL、Markdown 超链接、Keyboard 跳转按钮 (`action.type=0`)** 在私聊与群聊均全绿放行 | 网页一键绑定/注册回跳、跳主站详情、跳 B50 Studio 全部可行 |
| **图片发送通道** | `/files` 支持 `url`（QQ 服务端拉取）和 `file_data`（base64 直传 ≤5MB）；拉 `api.maiscorehub` 回源偶发 `850027` 超时，拉 CDN 正常 | 大图一律走 `export-cdn` 签名 URL（失败自动降级 `file_data`）；曲绘走 `cdn.maiscorehub` |
| **账号互通 (`union_openid`)** | 后台已开放关联 QQ 小程序 / 网站应用 `union_openid` | 未来可与 `wechat-miniprogram` 的 QQ 小程序端打通身份 |

### 平台硬约束备忘
1. **被动回复额度**：同一 `msg_id` 单聊最多回复 **4 次**（60 分钟内），群聊最多 **5 次**；同一条流式消息共用一个 `msg_seq`（只占 1 次额度）。
2. **流式消息限制**：仅支持单聊（C2C），且不能直接挂载 Keyboard 按钮——遇到需用户点按钮的节点（如 DXNet `waiting_friend` 或任务完成后的快捷操作）需结束流式气泡后另发 1 条带按钮的 Markdown 消息。
3. **Webhook 超时与重推**：收到事件后必须立刻返回 `200 { op: 12 }`（<5ms）再异步执行业务逻辑，同时对 `event_id` 做内存 LRU 幂等去重。

---

## 2. 技术选型与总体架构

### 2.1 核心选型（已定稿）

| 维度 | 选型 | 理由 |
| --- | --- | --- |
| **语言与运行时** | **TypeScript + Node.js 22+（ESM）** | 与 monorepo (`shared`/`backend`/`worker`) 同栈，复用 `@maimai-score-hub/shared` 类型与校验；原生支持 `fetch`、`WebSocket`、`node:crypto` (Ed25519)，内存占用 ~45 MB |
| **QQ 协议层** | **自研薄封装 QQ v2 Client（不引重型框架）** | 官方 v2 新能力（`stream_messages`、`keyboard`、`file_data`、`api.bot.qq.com`）迭代快，第三方框架易滞后；自研 ~350 行完全可控 |
| **与后端边界** | **纯无状态 BFF（HTTP 调 `/api/v1/*`，不直连 PG/Redis）** | 100% 复用现有出图集群（Mac mini M4 + Redis 12h 缓存 + `export-cdn`）、SDGB 优雅队列、DXNet 队列、限流与 DAU 统计；发版与 `backend` 解耦 |
| **持久化存储** | **共用主站 PostgreSQL 17（由 `backend` 管表）** | 纳入每日 `03:31 CST` `maimai-pg-backup.sh` 备份池；`qq-bot` 无本地状态，迁机/重启零数据迁移；主站网页/小程序可直接展示与解绑 |
| **部署形态** | **内测：Mac mini M4 (`ws`) → 正式：Server 5 独立 Docker 容器 (`webhook`)** | Server 5 同机房内网直连 `http://127.0.0.1:8090`（毫秒级延迟 + 固定 IP + 无路由重启断连），CPU <1%、内存 ~50 MB |
| **未来主动推送** | **预留 NATS TLS 订阅（`qqbot.notify.v1.score_updated`）** | 复用现有 `backend-nats-1`，`backend` 自动更新完成即发布事件，不耦合 `qq-bot` 所在主机网络 |

### 2.2 系统拓扑

```mermaid
flowchart LR
    QQ["QQ 客户端 (私聊 / 群聊 / 频道)"]
    QQGW["QQ 开放平台网关 (api.bot.qq.com)"]
    NGX["Server 5 Host Nginx (/qq/webhook)"]
    BOT["qq-bot (无状态 TS/Node 22)"]
    BE["Score Hub backend x2 (127.0.0.1:8090)"]
    PG["PostgreSQL 17 (qq_bot_identities)"]
    RD["Redis 7 (tickets / revocation / export cache)"]
    NATS["NATS 2 (SDGB / Render / 未来推送)"]
    CDN["Aliyun CDN (export-cdn & cdn.maiscorehub)"]

    QQ <--> QQGW
    QQGW <-->|"生产 Webhook (Ed25519) / 内测 WS"| NGX
    NGX <--> BOT
    BOT -->|"1. 身份桥接 (X-QQ-Bot-Secret)"| BE
    BOT -->|"2. 业务请求 (5min 短命受限 JWT)"| BE
    BE <--> PG
    BE <--> RD
    BE <--> NATS
    QQGW -.->|"拉取签名大图 / 曲绘"| CDN
```

### 2.3 鉴权模型：薄身份桥接 + 5 分钟短命受限 JWT

不重复复制 `/api/v1/me/*` 业务接口，只通过极薄的身份桥接换取受限短命凭证：

1. `qq-bot` 使用独立内部密钥 `X-QQ-Bot-Secret`（不复用 `ADMIN_PASSWORD`）调用 `POST /api/v1/internal/qq-bot/session`（入参 `{ botAppId, idType, externalId }`）。
2. `backend` 查询 `qq_bot_identities` 找到 `userId`，签发 **5 分钟短命 JWT**（不写入 `sessions` 表，不污染用户登录设备列表），携带：
   - `sub: userId`、`friendCode`
   - `sid: "qqbot:<bindingId>"`（用户主站/QQ 解绑时写入 Redis `revokeSession("qqbot:<bindingId>")`，在途 Token 秒级失效）
   - `actor: "qq_bot"`（纵深防御：`DELETE /me`、`PUT /me/password`、`DELETE /me/cabinet`、Passkey 与 Session 管理接口明确拒绝 `actor === 'qq_bot'`）
3. `qq-bot` 内存缓存短命 Token（提前 60 秒自动刷新），直接调用所有现成 `/api/v1/me/*` 接口（统一携带 `User-Agent: MaiScoreHub-QQBot/1.0`），天然计入现有 `AuthGuard` 的 `updateLastActiveAt` 与 Grafana DAU。

### 2.4 `qq-bot/` 目录规划

```text
qq-bot/
├─ package.json / tsconfig.json / Dockerfile / .env.example
└─ src/
   ├─ config.ts                 # Zod 环境变量校验
   ├─ platform/                 # QQ 官方 v2 协议层（与业务解耦）
   │  ├─ qq-client.ts           # access_token 缓存 + OpenAPI + /files + /stream + /interactions
   │  ├─ ws-transport.ts        # WebSocket 长连 + 心跳 + Resume/重连
   │  ├─ webhook-transport.ts   # HTTP + Ed25519 Op13 校验 & 验签 + 立即 Op12 ACK
   │  └─ ui.ts                  # Markdown / Keyboard / <qqbot-cmd-enter> 构建器
   ├─ scorehub/                 # Score Hub HTTP 客户端
   │  ├─ client.ts              # 身份桥接 + 短命 JWT 缓存 + /me/* 业务调用 + CDN 兜底
   │  ├─ catalog.ts             # 曲库 + 别名内存索引（定时刷新）
   │  └─ calculator.ts          # 分数线容错公式 / B50 地板线推分算法
   ├─ commands/                 # 声明式指令 + 图片消息 + Keyboard 回调路由
   │  ├─ router.ts              # event_id 幂等去重 + 单用户长任务防重 + 分发
   │  ├─ bind.ts                # 二维码绑定/注册、好友码绑定/注册、网页 ticket 绑定、解绑
   │  ├─ sync.ts                # 私聊二维码流式同步、DXNet 同步（含加好友回调唤醒）
   │  ├─ export.ts              # /b50、/level、/plate、/history
   │  ├─ song.ts                # 查歌 Markdown 卡片 + 个人单曲成绩 + 分数线
   │  ├─ settings.ts            # /card、/settings（自动更新/通知/导分 Token）
   │  └─ push.ts                # 推分建议 / 随机抽歌
   └─ index.ts                  # 启动入口 + 优雅退出
```

---

## 3. 数据模型与后端接口契约（PR 1 范围）

### 3.1 PostgreSQL Migration：`0014_qq_bot_identities.sql`

对齐现有 `0013_mini_program_identities.sql` 风格，独立建表（避免与小程序 `provider='qq'` 混淆）：

```sql
CREATE TABLE IF NOT EXISTS qq_bot_identities (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_app_id     TEXT NOT NULL,
  id_type        TEXT NOT NULL DEFAULT 'openid',  -- 'openid' (单聊/群聊互通) | 'guild_user' (预留频道)
  external_id    TEXT NOT NULL,
  notify_enabled BOOLEAN NOT NULL DEFAULT FALSE,  -- 预留：自动更新完成后主动私聊推战报
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT qq_bot_identities_id_type_check CHECK (id_type IN ('openid', 'guild_user'))
);

-- 同一 Bot 下同一 QQ 外部 ID 只能绑定一个 Score Hub 账号
CREATE UNIQUE INDEX IF NOT EXISTS qq_bot_identities_app_ext_key
  ON qq_bot_identities (bot_app_id, id_type, external_id);

-- 同一 Bot 下同一 Score Hub 账号在同类 ID 下只能绑定一个 QQ（支持解绑/换绑）
CREATE UNIQUE INDEX IF NOT EXISTS qq_bot_identities_user_app_type_key
  ON qq_bot_identities (user_id, bot_app_id, id_type);
```

### 3.2 Redis 临时票据
- `qqbot:ticket:<ticket>` → `{ botAppId, idType, externalId }`，TTL **15 分钟**，一次性消费（与小程序 `mp:bind:<ticket>` 一致）。

### 3.3 `backend` 新增接口清单

**Bot 内部侧（`QqBotInternalGuard`，校验 `X-QQ-Bot-Secret`）：**
- `POST /api/v1/internal/qq-bot/session` — 按 `{ botAppId, idType, externalId }` 换取 5 分钟短命受限 JWT + 基础绑定信息
- `POST /api/v1/internal/qq-bot/bind-by-token` — 校验刚从 `qr-login` / `login-requests` 取得的临时用户 JWT，写入 `qq_bot_identities` 并撤销该临时登录 session（不污染设备列表）
- `POST /api/v1/internal/qq-bot/bind-ticket` — 生成 15 分钟一次性 `qqBindTicket`（供网页登录/注册后自动绑定）
- `POST /api/v1/internal/qq-bot/unbind` — 解除当前 QQ 绑定并立即 Redis 吊销 `sid: "qqbot:<bindingId>"`
- `PATCH /api/v1/internal/qq-bot/preferences` — 更新 `notifyEnabled` 等 Bot 侧偏好

**用户侧（`AuthGuard`，供网页端 / 小程序使用）：**
- `GET /api/v1/me/qq-bot/bindings` — 查看当前账号已绑定的 QQ Bot 状态与推送开关
- `POST /api/v1/me/qq-bot/bind-ticket` — 消费网页 URL 携带的 `ticket` 完成绑定（若该 QQ 已绑其他账号，支持前端二次确认 `forceRebind`）
- `PATCH /api/v1/me/qq-bot/bindings/:botAppId` — 修改通知开关
- `DELETE /api/v1/me/qq-bot/bindings/:botAppId` — 一键解绑并秒级吊销 Bot Token

---

## 4. 登录、注册与绑定交互设计（已定稿）

### 设计原则
- **默认零跳网页**：新老用户在 QQ 内直接用 **二维码** 或 **加好友** 即可完成注册/登录/绑定全闭环（100% 复用 `backend` 现成的 `qr-login` 与 `login-requests` 状态机）。
- **网页链接仅作显式外链备选**：通过一次性 `qqBindTicket` 跳转链接，支持在主站登录或注册后自动完成 QQ 绑定；**不做 6 位绑定码**。
- **严禁在聊天框收发主站明文密码**。

### 三种绑定/注册路径

#### 方式 A：私聊直接发舞萌二维码图（最丝滑，新老用户无感统一）
1. 未绑定用户在**私聊**直接发送舞萌二维码图片（无需输入指令），Bot 调用 `POST /api/v1/auth/qr-login`：
   - **已注册老用户（`kind: 'fast'`）**：1~2 秒拿到临时 `token` → 调 `bind-by-token` 落库并撤销临时 session → 回复欢迎卡 + `[🔄 同步最新成绩]` `[📊 看 Best 50]`。
   - **纯新用户（`kind: 'async'`）**：Bot 开启单聊流式气泡轮询 `GET /api/v1/auth/qr-login/:attemptId`，原地播报：`⏳ 识别二维码 → ⏳ 匹配好友码并注册账号 → ⏳ 自动拉取首次成绩 → ✅ 注册并绑定成功！`
2. **群聊防泄漏保护**：若有人在群聊误发舞萌二维码，Bot 拒绝解析并立即提醒撤回、改去私聊发送。

#### 方式 B：加好友绑定 / 注册（`/bind <15位好友码>`）
1. 用户发送 `/bind 634142510810999`（或点击 `/bind` 卡片里的 `<qqbot-cmd-input text="/bind " />`）。
2. Bot 调用 `POST /api/v1/auth/login-requests` 获取 `jobId` 与 `botFriendCode`，回复引导卡：
   - 提示前往「舞萌丨中二」公众号同意机器人好友申请；
   - 挂载回调按钮 **`[✅ 我已同意好友，立即验证]`** → 点击触发 `POST /api/v1/auth/login-requests/:jobId/verify` 立刻唤醒 Worker。
3. 轮询 `GET /api/v1/auth/login-requests/:jobId` 成功后调 `bind-by-token` 完成绑定并清理临时 session。

#### 方式 C：网页一键绑定链接（`/bind` 卡片内提供显式跳转按钮）
1. 用户发送 `/bind`（不带参数）或在群里触发未绑定引导卡时，Bot 调 `POST /api/v1/internal/qq-bot/bind-ticket` 生成 15 分钟一次性 `ticket`。
2. 回复卡片中除引导私聊发二维码 / 输入好友码外，提供显式跳转按钮：
   - **`[🌐 前往 Score Hub 登录 / 注册并自动绑定]`** → `https://maiscorehub.bakapiano.com/app/qq-bind?ticket=<ticket>`
3. 网页端行为：
   - **已登录**：自动弹出确认（或自动完成绑定，遇换绑时提示二次确认）→ 消费 `ticket` 落库；
   - **未登录 / 新用户**：保留 `redirect=/app/qq-bind?ticket=<ticket>`，走完主站登录或注册流程后自动跳回完成 QQ 绑定。

### 冲突、换绑与解绑规则
- **当前 QQ 已绑账号 A，又绑定账号 B**：明确提示换绑，确认后覆盖 `qq_bot_identities` 并立刻吊销旧 `sid`。
- **Score Hub 账号已被 QQ1 绑定，QQ2 来绑**：默认拦截并提示先在主站或原 QQ 解绑，防止误抢绑。
- **双向解绑**：QQ 发 `/unbind`（带二次确认按钮）或主站设置页点「解绑」，均删库 + Redis 秒级吊销短命 Token。

---

## 5. 模块 2：同步与更新设计（已定稿）

### 5.1 核心约束与边界
- **仅限私聊（C2C）**：所有成绩更新与导分操作（机台二维码同步、DXNet 全量同步、导分水鱼/落雪）均**只在私聊中允许触发**；群聊收到 `/sync` 或二维码图片时，直接礼貌提示前往私聊操作（群聊误发二维码额外提醒撤回）。
- **今日战报与主动推送暂不做（放 V2）**：V1 不发今日战报图，也不接 NATS 自动更新主动推送（`qq_bot_identities.notify_enabled` 字段照常建表预留）。
- **DXNet 默认全量更新**：调用 `POST /api/v1/me/dxnet-jobs` 时**不带任何过滤参数（传 `{}`）**，完全对齐主站默认调度。

### 5.2 私聊发图片 / 二维码的确认机制（防误触）
1. 用户在私聊发送图片附件（或 `SGWCMAID...` 文本）时，**`qq-bot` 先本地快速解码检测**是否包含 `SGWCMAID` 舞萌二维码：
   - **非舞萌二维码图片**：直接回复「未识别到舞萌二维码，如需更新请发送微信公众号里的舞萌二维码截图」，不打后端、不弹窗。
   - **识别到舞萌二维码**：在内存中缓存解码结果 **3 分钟**（生成短 `pendingId`，消费一次即删防连点），回复确认卡片 + Keyboard 回调按钮（按钮 `data` 仅传 `qr_confirm:<pendingId>` / `qr_cancel:<pendingId>`，不暴露原始码）：
     - 未绑定 QQ → `检测到舞萌二维码，确认登录/注册并绑定当前 QQ？` → `[✅ 确认绑定]` `[❌ 取消]`
     - 已绑 QQ 但 `hasCabinetUserId=false` → `检测到舞萌二维码，确认将该机台二维码绑定到当前账号？` → `[✅ 确认绑定机台]` `[❌ 取消]`
     - 已绑 QQ 且已绑机台 → `检测到舞萌二维码，确认立即触发机台成绩同步？（当前账号：<昵称>）` → `[✅ 确认更新成绩]` `[❌ 取消]`
2. 用户点击 `[✅ 确认...]` 后，Bot 在 `INTERACTION_CREATE` 中立即 `PUT /interactions/{id}` 应答，并**复用原消息的 `msg_id`**（递增 `msg_seq`）开启单聊流式进度，**不消耗主动消息额度**。

### 5.3 机台二维码同步流程（单聊流式进度）
1. 提交 `POST /api/v1/me/cabinet-score-jobs`，开启单聊流式气泡（`POST /v2/users/{openid}/stream_messages`，同流共用 `msg_seq`），每 `1.5s` 轮询 `GET /api/v1/me/cabinet-score-jobs/:jobId`，**仅在 `stage` 变化时刷新气泡**：
   - `⏳ 正在识别并排队…` → `⏳ 正在连接机台拉取成绩…` → `⏳ 正在安全登出并保存成绩…`
2. **轮询上限**：**2 分钟**；超时提示“任务仍在后台处理，稍后可发 `/sync` 查看最新状态”。
3. **完成定稿（`input_state = 10`）**：展示精炼文字/Markdown 摘要（最新 Rating 及变化、本次变动曲目数与 Top 3 亮点；若用户配了水鱼/落雪 Token 则注明已自动触发导分），随后补发 1 条快捷按钮卡：`[📊 查看最新 B50]` `[🔄 DXNet 全量更新]`。
4. **并发与错误兜底**：已有 `active` 任务时直接接管轮询并播报进度；二维码过期/机台在线/维护等错误透传后端中文友好提示。

### 5.4 `/sync` 同步面板与 DXNet 全量更新
1. 私聊发送 `/sync`（或点底部菜单「同步成绩」）：
   - 若后端存在进行中的 `active` 同步任务（机台或 DXNet），优先展示该任务当前状态（若处于 `waiting_friend` 则直接附带 `[✅ 我已同意好友，立即继续]` 按钮）；
   - 否则展示同步状态卡（上次更新时间、自动更新开关、机台绑定状态、DXNet 好友状态）及操作按钮：
     - **`[🔄 DXNet 全量更新]`**（回调触发 `POST /api/v1/me/dxnet-jobs {}`）
     - **`[🚀 导分水鱼]`**（触发 `POST /api/v1/me/sync/latest/exports/diving-fish` 并轮询回报结果）
     - **`[🚀 导分落雪]`**（触发 `POST /api/v1/me/sync/latest/exports/lxns` 并轮询回报结果）
     - 文案提示：「💡 想用机台二维码秒更？直接把舞萌二维码截图发给我就行！」
2. **DXNet 更新流转**：
   - **轮询上限**：**15 分钟**；单聊用流式气泡播报进度。
   - **进入 `waiting_friend`**（未加好友或好友满 100 人 fallback）：结束流式气泡，发 1 条带 `botFriendCode` 的引导卡 + 回调按钮 **`[✅ 我已同意好友，立即继续]`**（点击调 `POST /api/v1/me/dxnet-jobs/:jobId/verify` 立刻唤醒 Worker）。
   - **完成后**：发简洁完成摘要 + `[📊 查看最新 B50]`。
3. **手动导分（水鱼 / 落雪）**：
   - 未配置对应 Token 时提示去 `/settings`（仅私聊）配置；已配置则创建 `prober-export-job` 并轮询 `GET /api/v1/me/sync/prober-export-jobs/:exportJobId` 回报成功/失败。

---

## 6. 模块 3：查分、出图与个人设置（已定稿）

### 6.1 指令兼容原则与气泡克制
- **双语法兼容**：同时支持带 `/` 的官方标准指令（匹配 QQ `/` 指令面板）以及不带 `/` 的舞萌社区习惯简写（如 `b50`、`14+完成表`、`真极`、`今日成绩`）。
- **单图不刷屏**：出图指令（`/b50`、`/level`、`/plate`、`/history`）命中后**只发 1 条干净的富媒体图片消息**（不额外多发第二条按钮尾巴，避免刷屏；快捷切换统一由私聊底部菜单与 `/` 面板承担）。仅在缺少参数（如单独发 `/level`、`/plate`）时返回 Markdown + 快捷选择按钮。
- **CDN 优先 + base64 兜底**：统一请求 `?format=jpg&delivery=url` 拿 `export-cdn` 签名 URL 交由 QQ 服务端拉取；拉图失败/超时时自动降级本地下载转 `file_data`（base64）直传。
- **防刷屏保护**：单用户出图类指令加 `5~10s` 轻冷却 + 并发防重（同一用户同一类型渲染中不重复派发）。

### 6.2 查分与出图指令清单（群聊 + 私聊均可用）

| 指令 | 兼容简写 / 别名 | 后端接口 | 行为说明 |
| --- | --- | --- | --- |
| **`/b50`** | `b50` | `GET /me/score-exports/best50?format=jpg&delivery=url` | 直接发送 Best 50 图片（附简短 caption：玩家名 · Rating） |
| **`/level <等级>`** | `/lv <等级>`、`14完成表`、`13+进度` | `GET /me/score-exports/level?level=...&format=jpg&delivery=url` | 发送指定等级定数完成表；不带参数时弹出 `12+`/`13`/`13+`/`14`/`14+`/`15` 按钮选择 |
| **`/plate <牌子>`** | `/version ...`、`真极`、`舞将`、`霸者`、`真极完成表` | `GET /me/score-exports/version?version=...&plan=jiang\|ji\|wuwu\|shen&format=jpg&delivery=url` | 自动解析中文版本/牌子名映射 `version` + `plan` 并出图；不带参数时提示常用牌子写法 |
| **`/history [日期]`** | `/today`、`今日成绩`、`今天打了啥` | `GET /me/score-exports/history?date=YYYY-MM-DD&format=jpg&delivery=url` | 默认导出**当日（`Asia/Shanghai`）**历史成绩图，也支持指定 `YYYY-MM-DD`；若当日无记录则友好提示先同步 |
| **`/card`** | `/me`、`me`、`我的` | `GET /me` + `GET /me/sync/latest` | 发送个人 Markdown 档案卡（昵称、Rating、好友码、段位/阶级、上次同步时间、自动更新状态）+ 快捷指令入口 |

*(注：自定义视图 `/views` 暂不纳入 V1，后续按需扩展。)*

### 6.3 个人轻设置（`/settings`，仅限私聊）
- 展示当前状态卡：机台二维码绑定状态、自动更新开关、水鱼导入 Token 状态、落雪导入 Token 状态。
- 提供交互按钮：
  - **`[🔁 开启/关闭自动更新]`**（回调按钮调 `PATCH /me { autoUpdate }` 并刷新卡片）
  - **`[🔑 设置水鱼 Token]`**（`<qqbot-cmd-input text="/token df " />`）
  - **`[🔑 设置落雪 Token]`**（`<qqbot-cmd-input text="/token lxns " />`）
  - **`[🌐 前往主站更多设置]`**（显式跳转按钮：改密 / Passkey / 解绑机台 / 注销账号）
  - **`[🔓 解绑 QQ]`**（触发二次确认解绑）
- `/token df <token>` 与 `/token lxns <token>` **强制仅限私聊**，群聊触发时立即拒绝并提醒撤回防泄露。

---

## 7. 模块 4：查歌、单曲成绩、分数线与推分（已定稿）

> 群聊 + 私聊均可用；查歌、分数线、定数查歌、随机抽歌**免绑定**，绑定后自动叠加个人单曲成绩与推分建议。

### 7.1 查歌 + 个人单曲成绩三合一（`/song <关键词|别名|ID>`）
- **兼容简写**：`查歌 <词>`、`id<数字>`、`<别名>是什么歌`、`minfo <词>`。
- **单张 Markdown 卡片**（曲绘走 `cdn.maiscorehub` 内嵌 `#180px`）：
  - 基础信息：`[ID] 曲名 (DX/标准)`、曲师、BPM、分类、版本、常用别名
  - 各难度定数 & 谱师（BAS / ADV / EXP / MAS / Re:MAS）
  - **已绑定用户**：同一张卡片直接附上各难度个人最高达成率 / 评级 / FC·FS / DX 星数 / 单曲 Rating（使用 60s 内存成绩缓存，零额外 DB 压力）
- **Keyboard 交互按钮**：
  - 第一行（分数线快捷按钮，纯内存物量公式计算）：`[🎯 MAS 100.5%]` `[🎯 MAS 100.0%]`（含 Re:MAS 时补 `[🎯 Re:MAS 100.5%]`）
  - 第二行（多候选切换）：命中多首曲目时列出候选快捷指令按钮，一键切换。

### 7.2 独立分数线计算（`/line <难度><曲目> [目标达成率]`）
- **兼容简写**：`分数线 紫11820 100.5`、`分数线 白潘 100`（默认目标 `100.5%`）。
- 基于 `/api/v1/catalog/music` 自带的 `tap / hold / slide / touch / break` 精确物量计算：总物量拆分、各类判定单键扣分、50落/100落扣分、以及达到目标达成率的最大容错（折合 Tap Great 数）。

### 7.3 定数查歌 & 随机抽歌（`/ds` & `/rand`）
- **`/ds <定数>` 或 `/ds <下限> <上限>`**（兼容 `定数查歌 14.4`、`定数查歌 13.7 13.9`）：列出该定数区间谱面（超长分页）。
- **`/rand [等级或条件]`**（兼容 `随个 14+`、`随个 紫13+`）：随机抽 1 首曲目输出 `/song` 卡片 + `[🎲 再随一首]` 按钮。

### 7.4 智能推分建议（`/push`，需绑定）
- **兼容简写**：`推分`、`上分`、`打什么上分`。
- 纯内存根据用户成绩与曲库定数计算当前 **B35 / B15 地板 Rating**，分别给出 Top 5 新歌（B15）与旧歌（B35）最容易加分的谱面（优先 `99.0% ~ 100.49%` 临近 SSS/SSS+ 且吃分收益最高的曲目），展示当前达成率 → 目标达成率 → 预计 `+Rating`，并附 `<qqbot-cmd-enter>` 快捷直达单曲与分数线。

---

## 8. 模块 5：私聊底部菜单 & `/` 指令面板（已定稿）

### 8.1 私聊底部自定义菜单（4 个常驻一级入口）
- **`📊 查分出图`**：`Best 50` / `今日成绩` / `Lv.14 完成表` / `Lv.14+ 完成表` / `牌子进度`
- **`🔄 同步成绩`**：`同步面板 & DXNet` / `导分水鱼` / `导分落雪` / `如何二维码秒更`
- **`🔎 查歌工具`**：`查歌 & 分数线` / `推分建议` / `随机抽歌 14`
- **`⚙️ 我的账号`**：`个人档案卡` / `绑定与设置` / `使用帮助`

### 8.2 `/` 快捷指令面板
- **群聊面板**：`/b50`、`/level`、`/plate`、`/history`、`/song`、`/line`、`/ds`、`/rand`、`/push`、`/card`、`/bind`、`/help`
- **私聊面板**：上述全部 + `/sync`、`/settings`、`/unbind`

---

## 9. 测试策略与 QQ 平台测试隔离方案（已定稿）

### 9.1 QQ 官方支持的测试隔离方式
1. **双 Bot 环境隔离（个人主体最多可建 5 个机器人）**：
   - **生产 Bot**：`MaiScoreHub Bot`（`1906849099`）— 部署在 Server 5（Webhook），成熟后开启公域开关面向玩家。
   - **开发测试 Bot**：新建一个 `MaiScoreHub Dev Bot` — **公域开关永远关闭**，仅管理员（+ 最多 20 位「开发体验成员」）与管理员自建测试群可用，跑在本地/Mac mini（WebSocket）或预发环境，**开发调试 100% 不影响生产**。
2. **不依赖官方沙箱（`sandbox.api.sgroup.qq.com`）**：
   - 官方沙箱在 `stream_messages`、自定义 `keyboard` 等 v2 新能力上常滞后于正式网关；测试 Bot 同样直连正式网关 `api.bot.qq.com`（关闭公域开关即可），最贴近线上真实行为。
3. **不采用违规客户端自动化 / 不造仿 QQ 网页 UI**：
   - 遵循 GitHub 主流官方 QQ Bot 生态（`koishi/@koishijs/plugin-mock`、`nonebot/nonebug`、`botgo-plus`）共识：不通过非官方小号协议或脆弱 UI 自动化模拟 QQ 用户端，也不额外维护仿 QQ 网页聊天框；用「无头 Mock + Dev Bot 真网关探针」实现零重叠闭环。

### 9.2 Golden Fixtures 真包录制 + 严格契约校验（防止 Mock 写歪）
- 在 `qq-bot` 中内置开发开关 `QQ_RECORD_FIXTURES=1`：连接 Dev Bot 时自动将腾讯网关发来的真实入站事件（`C2C_MESSAGE_CREATE`、`GROUP_AT_MESSAGE_CREATE`、`INTERACTION_CREATE`、图片附件）及腾讯 API 真实响应（脱敏 `openid`/`token`）落盘至 `qq-bot/test/fixtures/`。
- 无头 Mock QQ Server（~100 行，仅暴露模拟 5 个出站接口：`getAppAccessToken`、`/messages`、`/files`、`/stream_messages`、`/interactions/:id`）回放这些真包结构，并用严格 Zod Schema 校验入参：
  - Ed25519 签名 & `<50ms` Op 12 ACK
  - `msg_id + msg_seq` 防重 + 单聊 4 次 / 群聊 5 次被动回复上限
  - `/stream_messages` 必传 `content_raw`、首片禁止带 `stream_msg_id`、后续片必带服务端返回 `id` 且共用 `msg_seq`、`input_state ∈ {1, 10}`
  - `/files` 的 `file_data` base64 合法性与 ≤5MB 上限

### 9.3 四层自动化 + 真机验收体系

| 层级 | 运行方式 | 覆盖重点 | 自动化 |
| --- | --- | --- | :---: |
| **L1 单元测试**（CI 必跑） | `backend` Jest + `qq-bot` 测试 | • `backend`：`qq_bot_identities` 绑定/换绑/防撞车/解绑、Redis 秒级吊销 `qqbot:<id>`、`actor === 'qq_bot'` 拦截改密/删号/解绑机台、`qqBindTicket` 一次性消费与过期<br>• `qq-bot`：Ed25519 Op 13 签名与验签、`event_id` 去重、中文别名指令解析（`14+完成表`/`真极`/`分数线`）、分数线公式精度、B50 推分算法、冷却与并发锁 | 全自动（0 凭证） |
| **L2 无头 Mock E2E**（CI 必跑） | 无头 Mock QQ Server（Golden Fixtures + Zod 严检）+ Mock Score Hub | • Webhook `<50ms` 回 `Op 12 ACK`<br>• 私聊发二维码 → 确认按钮 → `INTERACTION_CREATE` → 流式进度协议严检<br>• 群聊发二维码 / `/sync` / `/token` 拦截提醒私聊<br>• DXNet `waiting_friend` 结束流式 → `[✅ 我已同意好友]` → `POST /:jobId/verify`<br>• 故障注入 `850027` 拉图超时 → 自动降级 `file_data` base64 直传 | 全自动（0 凭证） |
| **L3a 真网关出站探针**（发版前） | `npm run smoke:dev-bot`（用 Dev Bot 真实凭证直连 `api.bot.qq.com`） | 自动校验 `getAppAccessToken`（凭证/IP 白名单）、`/gateway`、向管理员 `openid` 真测 `export-cdn` & `cdn.maiscorehub` `/files` 拉图（拦截 `850027`）、以及 Markdown + Keyboard + 跳转链接发送（拦截 `304003` / `11253`） | 全自动（需 Dev Bot 凭证） |
| **L3b 真机点验**（大改动时） | 手机/PC QQ + Dev Bot（私聊 + 个人测试群） | 1 分钟目视验收 Markdown 排版/曲绘清晰度、按钮手感、流式刷新与网页绑定链接在 QQ 内置浏览器打开回跳 | 手动 |

---

## 10. 实施分期（PR-Only）

- [x] **设计定稿**：架构 + 模块 1~5 + 测试方案
- [ ] **PR 1（`backend` + `shared`）**：`0014_qq_bot_identities.sql` + `qq-bot-auth` 模块（内部身份桥接 / 短命受限 JWT / 高危接口拦截 / `qqBindTicket` / 用户侧管理接口）+ Jest 完整单测
- [ ] **PR 2（`frontend`）**：`/app/qq-bind` 自动绑定落地页（兼容未登录/注册后自动回跳）+ 设置页「QQ 机器人绑定状态与解绑」卡片
- [ ] **PR 3（`qq-bot/`）**：无状态 TS + Node 22 正式服务（`ws` + `webhook` 双模 + 模块 1~4 全指令 + L1 单测 & L2 Mock E2E + Dockerfile）
- [ ] **PR 4（上线与配置）**：配置 Dev Bot / Prod Bot 后台底部菜单与 `/` 指令面板 → Server 5 部署 `qq-bot` Webhook 容器 + Nginx `/qq/webhook` → 清理临时 `qq-bot-demo/`
