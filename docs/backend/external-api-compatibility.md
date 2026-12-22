# External Developer API Compatibility Inventory

> 最后审计时间：2026-12-22（基于 Server 5 连续 11 天生产 nginx 访问日志 `2026-12-12` – `2026-12-22`）

本文档记录当前已被**外部第三方客户端（iOS / Flutter App、QQ Bot、公共数据同步工具、脚本等）**实际调用的 `/api/v1/*` 接口，以及对应的向后兼容红线。

## 兼容红线（必读）

凡是标注了 `@ExternalApiCompat(...)`（定义见 `backend/src/common/decorators/external-api-compat.decorator.ts`）的路由，修改时必须遵守：

1. **禁止静默删改路由**：不得删除、重命名路径或变更 HTTP Method（CI 守卫单测 `backend/src/api/external-api-compat.spec.ts` 会拦截）。
2. **禁止破坏性 Schema 变更**：
   - 请求参数：只能新增**可选**字段，不得把原本可选的字段改为必填，也不得因 `.strict()` 误杀客户端携带的已知参数。
   - 响应体：只能增量扩展字段，不得删除/重命名外部依赖的顶层或嵌套字段，不得随意改变既有 HTTP 状态码（如 `200`/`201`/`202`/`304`/`400`/`409`）。
3. **保留尾斜杠 `/` 兼容**：iOS 客户端 `Airmai` 发出的所有请求均携带末尾斜杠（例如 `POST /api/v1/me/dxnet-jobs/`、`GET /api/v1/me/`），nginx 与 Express 路由配置必须持续兼容尾斜杠。
4. **Legacy 接口须先通知再下线**：标记为 `stability: 'legacy'` 的接口（如 `POST /api/v1/me/ocr/recognize`、`POST /api/v1/auth/upgrade`）仍有线上外部活跃流量，不得未做迁移公告直接移除。

---

## 已知活跃外部调用方

| 类别 | 客户端 / User-Agent | 11 天请求量 | 活跃情况 | 主要场景 |
| --- | --- | ---: | --- | --- |
| 第三方 App | `Airmai`（iOS `Airmai/0 CFNetwork/...`） | 6,212 | 11 天 / 166 IP | 好友码 & 二维码登录、Token 升级/刷新、DXNet & 机台查分、改配置、导出水鱼（**全部带尾斜杠 `/`**） |
| 第三方 App | `rRanker-mobile/1.0` | 4,481 | 11 天 / 120 IP | 好友码登录（含 `/verify`）、二维码登录、DXNet & 机台查分、最新成绩、站内统计 |
| 第三方 App | `Dart/Flutter App`（`Dart/3.11` & `3.13`） | 1,106 | 11 天 / 195 IP | 曲库/别名、二维码登录、机台查分、**旧同步 OCR（`/me/ocr/recognize`）**、导出水鱼 |
| QQ Bot | `python-httpx/0.27.2`（常驻服务） | 1,910 | 11 天 / 2 IP | 好友码登录、DXNet 查分、绑定机台（`PUT /me/cabinet`）、改配置、导出水鱼 & 落雪 |
| QQ Bot | `MaiScore-QQBot/1.0` | 875 | 2 天 / 1 IP | 好友码登录、DXNet 查分、曲库/别名、成绩历史/变动、B50 导图、导出任务列表 |
| QQ Bot | `MarisaBot-maimai-sync/1.0` (`QingQiz/MarisaBot`) | 272 | 7 天 / 1 IP | 好友码 & 二维码登录、DXNet & 机台查分、导出水鱼 & 落雪 |
| 工具 / Bot | `maiscorehub-top10/1.0` | 115 | 8 天 / 1 IP | 二维码登录 + 机台二维码查分 |
| 公共数据 | `ChiffonMai-PublicData` / `Python-urllib` | 96 | 11 天 / 3 IP | 定时拉取曲库与曲目别名 |
| 脚本 / 嵌入 | `node` 抓取脚本 / `github-camo` | 1,997 | 5 天 | 曲目封面拉取、异步 OCR、GitHub README 嵌入 `card.svg` |

---

## 受保护接口清单（共 34 个）

所有路径均省略 `/api/v1` 前缀。

### 1. 认证与会话（`AuthController`）

| Method | Path | Stability | 已知调用方 | 兼容注意事项 |
| --- | --- | --- | --- | --- |
| `POST` | `/auth/login-requests` | `stable` | Airmai, rRanker, python-httpx, MaiScore-QQBot, MarisaBot | 兼容尾斜杠；保持 `friendCode`/`method` 入参与 `jobId` 响应 |
| `GET` | `/auth/login-requests/:jobId` | `stable` | Airmai, rRanker, python-httpx, MaiScore-QQBot, MarisaBot | 兼容尾斜杠；保持 `status`/`token`/`user` 字段 |
| `POST` | `/auth/login-requests/:jobId/verify` | `stable` | rRanker-mobile | 保持 HTTP `200` 与 `{ job }` 响应 |
| `POST` | `/auth/qr-login` | `stable` | Airmai, rRanker, Dart, MarisaBot, maiscorehub-top10 | 支持 JSON `{ qrCode }` 和 multipart `image`；保留 `fast`/`async` 结构与 `code: "qr_expired"` |
| `GET` | `/auth/qr-login/:attemptId` | `stable` | Airmai, rRanker, Dart, MarisaBot, maiscorehub-top10 | 兼容尾斜杠；保留慢路径状态枚举与 `token`/`user` |
| `POST` | `/auth/refresh` | `stable` | Airmai | 兼容尾斜杠；保持 `refreshToken` 刷新语义 |
| `POST` | `/auth/upgrade` | `legacy` | Airmai | **旧 JWT 升级接口，Airmai 仍在调用，禁止静默删除** |

### 2. 账户信息与机台绑定（`MeController`）

| Method | Path | Stability | 已知调用方 | 兼容注意事项 |
| --- | --- | --- | --- | --- |
| `GET` | `/me` | `stable` | Airmai, rRanker, Dart, python-httpx, MaiScore-QQBot, MarisaBot | 兼容尾斜杠；保留 `has*` 布尔标记与用户基础字段 |
| `PATCH` | `/me` | `stable` | Airmai, Dart, python-httpx | 兼容尾斜杠；保持 `divingFishImportToken`/`lxnsImportToken`/`autoUpdate` 可选更新 |
| `PUT` | `/me/cabinet` | `stable` | python-httpx | 支持 JSON `{ qrCode }` 和 multipart `image`；保持 `201`/`202`/`409` 语义 |

### 3. DXNet 查分任务（`MeDxnetJobsController`）

| Method | Path | Stability | 已知调用方 | 兼容注意事项 |
| --- | --- | --- | --- | --- |
| `POST` | `/me/dxnet-jobs` | `stable` | Airmai, rRanker, python-httpx, MaiScore-QQBot, MarisaBot | 兼容尾斜杠；保持 `jobType`/`musicIds`/`diffsToScrape` 可选字段 |
| `GET` | `/me/dxnet-jobs/:jobId` | `stable` | Airmai, rRanker, python-httpx, MaiScore-QQBot, MarisaBot | 外部最高频轮询接口；兼容尾斜杠 |
| `GET` | `/me/dxnet-jobs/active` | `stable` | MaiScore-QQBot, python-httpx | 保持 `{ job }` 包装结构 |
| `GET` | `/me/dxnet-jobs/friendship` | `stable` | Airmai, MaiScore-QQBot, python-httpx | 兼容尾斜杠；保持好友状态字段 |

### 4. 机台二维码查分（`MeCabinetScoreJobsController`）

| Method | Path | Stability | 已知调用方 | 兼容注意事项 |
| --- | --- | --- | --- | --- |
| `POST` | `/me/cabinet-score-jobs` | `stable` | Airmai, rRanker, Dart, MarisaBot, maiscorehub-top10 | 兼容尾斜杠；支持 JSON `{ qrCode }` 和 multipart `image`，返回 `202` |
| `GET` | `/me/cabinet-score-jobs/:jobId` | `stable` | Airmai, rRanker, Dart, MarisaBot, maiscorehub-top10 | 兼容尾斜杠；保持状态/阶段/`errorCode` 轮询结构 |
| `GET` | `/me/cabinet-score-jobs/active` | `stable` | rRanker-mobile | 保持活跃任务查询响应 |

### 5. 成绩读取、历史与导图（`MeSyncController` / `MeScoreHistoryController` / `MeScoreChangesController` / `MeScoreExportController`）

| Method | Path | Stability | 已知调用方 | 兼容注意事项 |
| --- | --- | --- | --- | --- |
| `GET` | `/me/sync/latest` | `stable` | Airmai, rRanker, MaiScore-QQBot, python-httpx | 兼容尾斜杠；保持 `ETag`/`304`、`scores` 与 `autoExportResult` |
| `POST` | `/me/sync/latest/exports/diving-fish` | `stable` | Airmai, Dart, MarisaBot, python-httpx | 兼容尾斜杠；保持 `{ exportJobId, status, job }` |
| `POST` | `/me/sync/latest/exports/lxns` | `stable` | MarisaBot, python-httpx | 保持 `{ exportJobId, status, job }` |
| `GET` | `/me/sync/prober-export-jobs/:exportJobId` | `stable` | Airmai, Dart, MarisaBot, python-httpx | 兼容尾斜杠 |
| `GET` | `/me/sync/prober-export-jobs` | `stable` | MaiScore-QQBot | 保持 `{ items }` 包装结构 |
| `GET` | `/me/score-history` | `stable` | MaiScore-QQBot | 保持分页/时间范围查询参数兼容 |
| `GET` | `/me/score-changes` | `stable` | MaiScore-QQBot | 保持变更列表结构兼容 |
| `GET` | `/me/score-exports/best50` | `stable` | MaiScore-QQBot, Node scripts | 默认返回图片流或 `302` 重定向；`delivery=url` 返回 JSON `{ url, filename }` |

### 6. 图片 OCR（`MeOcrController`）

| Method | Path | Stability | 已知调用方 | 兼容注意事项 |
| --- | --- | --- | --- | --- |
| `POST` | `/me/ocr/recognize` | `legacy` | Dart/Flutter App | **旧同步直传接口，Dart 客户端仍在调用，未迁移前禁止删除** |
| `POST` | `/me/ocr/jobs` | `stable` | Node scripts | multipart 异步识别，保持 `202` 与任务结构 |
| `GET` | `/me/ocr/jobs/:jobId` | `stable` | Node scripts | 保持任务状态与识别结果字段 |

### 7. 公开只读接口（无鉴权）

| Method | Path | Stability | 已知调用方 | 兼容注意事项 |
| --- | --- | --- | --- | --- |
| `GET` | `/catalog/music` | `stable` | Dart, MaiScore-QQBot, ChiffonMai-PublicData, python-httpx, Python-urllib | 保持曲目字段向后兼容 |
| `GET` | `/catalog/music/aliases` | `stable` | Dart, MaiScore-QQBot, ChiffonMai-PublicData, Python-urllib | 保持别名结构向后兼容 |
| `GET` | `/catalog/covers/:id` | `stable` | Node scripts / 外部封面同步 | 保持 `format`/`size` 参数与长期缓存头 |
| `GET` | `/statistics` | `stable` | rRanker-mobile, python-httpx | 保持 `{ dxnetJobs }` 顶层结构 |
| `GET` | `/stats/:code/card.svg` | `stable` | github-camo (GitHub README) | 保持 URL 格式与 `image/svg+xml` 响应 |
| `GET` | `/health` | `stable` | MaiScore-QQBot, 外部探针 | 健康返回 `200 { status: "ok" }`，优雅关闭期间返回 `503 { status: "draining" }` |

---

## 如何在代码与 CI 中保障兼容

1. **装饰器标注**：所有上述路由均在对应 Controller 方法上标注 `@ExternalApiCompat({ consumers, stability, notes })`。
2. **CI 路由与 Schema 守卫**：`backend/src/api/external-api-compat.spec.ts` 通过 NestJS 反射校验上述 34 个 `(METHOD, PATH)` 均存在且带有 `@ExternalApiCompat` 元数据，同时校验核心请求体 Zod Schema 的最小向后兼容输入。
3. **新增或下线外部接口**：若需增补或正式下线清单中的接口，必须同步更新对应 Controller 的 `@ExternalApiCompat` 装饰器、`external-api-compat.spec.ts` 与本文档。
