# MaiScoreHub 全站高 ROI 改进调研与路线图（2026-12）

> **调研基准**：结合 **2026-12-02 Server 5 线上实时数据**（ClickHouse 近 24h/7d 遥测、Docker 实时资源、Nginx 访问日志、Redis 状态）与 **全仓库代码深度审计**（Backend / Frontend / Workers / Deploy / Host Nginx）。
>
> **已排除近期已完成项**：SDGB Scheme B（Redis 临时结果）、MongoDB `wiredTigerCacheSizeGB=0.75` + `sdgb_jobs` compact、Server 5 4GB Swap、`MALLOC_ARENA_MAX=2`、阿里云 CDN 静态回源卸载、Frontend Service Worker v3 `/admin` 绕过、101 路由器重拨 URL 修复。

---

## 一、全站现状与关键实测发现

从 Server 5 实测来看，系统当前**并不缺计算能力**，真正的痛点集中在 **数据安全盲区、内部流量放大、可观测组件资源挤占、前端首屏包体/缓存、以及用户核心转化漏斗失败率**：

| 维度 | 2026-12-02 线上实测数据 | 背后暴露的问题 |
| :--- | :--- | :--- |
| **数据容灾** | Server 5 无任何 `cron` / `systemd timer` 备份任务，全站数据仅存单盘 Docker 卷 `mongo_data` | **单点裸奔**：云盘/误操作故障将导致全部用户、成绩历史与绑定关系永久丢失 |
| **流量结构** | 近 24h 后端总请求 `1,192,855` 次，其中内部 Worker 占 **`1,173,663`（98.4%）**，真实用户仅 **`19,192`（1.6%，0.22 req/s）** | 98.4% 的 CPU、内网流量与 ClickHouse 存储全消耗在内部 Worker 碎通信上 |
| **ClickHouse 资源** | 占 Server 5 **`36.4% CPU`、`888 MiB RAM`、`8.5+ GiB` 磁盘**（仅 `http_requests` 1.39 亿行占 `5.98 GiB`） | 单机 4C8G 超过 1/3 算力被自建日志库吃掉 |
| **慢接口（用户侧）** | `GET /api/v1/statistics` P95 **`5,010ms`**；`GET /api/v1/me/score-exports/best50` P50 **`1,277ms` / P95 `3,961ms`**；`GET /api/v1/catalog/music/aliases` P50 **`154ms`** | 无缓存 / 缺 ETag / 重复全表扫描 `musics` |
| **前端包体与体验** | 单体 JS **`1,093 KB`** + CSS `241 KB`，零路由懒加载；`/app/scores` `apiWaitMs` P90 **`526ms`**；近 7d `/app/scores` 出现 `115` 次 `AbortError`、`/app/sync` 出现 `120` 次 `TypeError` | 未做分包与按需加载，登录页也强制拉取 1.2 MB 曲库，同步 `localStorage` 存大 JSON |
| **用户转化漏斗（7d）** | 查分器导出失败 **`177 / 851`（20.8%）**（落雪接口 HTTP 成功率仅 **76.5%**）；机台绑定失败 **`28 / 84`（33.3%，其中 21 次 HTTP 400）** | 产品层最大体感损失点，比抠微秒级后端性能值钱得多 |

---

## 二、总览：按 ROI 排序的改进清单

| 优先级 | 编号 | 改进项 | 所属模块 | 预估工时 | 核心收益 |
| :---: | :---: | :--- | :---: | :---: | :--- |
| **P0** | #1 | MongoDB 每日自动加密备份 + 异地对象存储（COS/OSS） | 运维 / 容灾 | 2h | 彻底消除单盘数据归零的灾难风险 |
| **P0** | #2 | 消灭生产热路径里的 3 处阻塞式 `REDIS KEYS` | Backend / Redis | 2–3h | 消除 Redis 单线程每 5 秒及每次同步结束时的全键扫描抖动 |
| **P0** | #3 | 补齐 Docker 容器 `mem_limit`、日志轮转与内网端口收敛 | 运维 / 安全 | 1h | 防止单副本 OOM 连坐 `mongod`、防止容器日志打满 60GB 磁盘 |
| **P1** | #4 | SDGB 探活通信瘦身（全量 Gzip + Scheme C `previousHash` + 去 `GET` + 去 500ms 轮询） | Backend / Workers | 1–2d | SDGB 公网入向流量 **-95%**（25GB/天 → ~1GB/天），后端总 HTTP 降 **33%~75%**，砍掉 **~100 万次/天** Mongo 读 |
| **P1** | #5 | 落地 VLG 替换 ClickHouse（按已定稿 spec 执行） | 可观测 / 运维 | 2–3d | 释放 **~35% CPU + ~400–700MB 内存 + ~8.3GB 磁盘**，并获得统一大盘与 6 条核心告警 |
| **P1** | #6 | 核心大响应优化：`sync/latest` & `best50` 加 `ETag/304` + 修复内网 gzip 阻断 Brotli + 缓存 `/statistics` | Backend / Nginx / FE | 0.5d | 5Mbps 源站出口带宽大幅下降；`statistics` P95 5s→<20ms；`best50` 重复导出 4s→<30ms |
| **P1** | #7 | 前端拆包与启动提速：`React.lazy` + `manualChunks` + 登录页不再预拉 1.2MB 曲库 | Frontend | 0.5–1d | 拆掉 1.09MB 单体 JS，发版不再击穿 vendor 缓存，移动端首屏与回访提速明显 |
| **P1** | #8 | 产品转化止血：查分器导出（水鱼/落雪）失败率与机台绑定 400 错误治理 | Backend / Frontend | 1d | 20.8% 导出失败率与 33.3% 机台绑定失败率是当前最直接的用户流失点 |
| **P2** | #9 | 后端数据库与定时器卫生：节流 `lastActiveAt`、降低空转轮询、补漏索引、复用曲库缓存 | Backend / Mongo | 0.5d | 砍掉 95%+ 用户表无效写入与每日 5 万次空转查询 |
| **P2** | #10 | 前端离线缓存迁至 IndexedDB + 排查高频 `TypeError/AbortError` | Frontend | 1d | 规避 `localStorage` 5MB 配额爆雷与主线程序列化卡顿，压低前端报错 |
| **P2** | #11 | 边缘安全与仓库卫生：生产禁用 Swagger、Nginx 限流/安全头、清理本地密钥 CSV | 安全 / 运维 | 2h | 收敛公开攻击面，杜绝密钥误提交风险 |

---

## 三、逐项深入分析与落地指南

### P0 — 立刻做（低成本、消除系统性炸雷）

#### #1. MongoDB 每日自动备份 + 异地归档（最高优先级）
- **现状证据**：
  - Server 5 上 `crontab -l`、`/etc/cron*`、`systemctl list-timers` 均无任何备份任务；仓库内无 `mongodump` 脚本。
  - 全站用户、成绩、历史、Passkey 全部寄存在 Server 5 单块 60GB 云盘的 `mongo_data` 卷中。
- **落地方案**：
  - 在 Server 5 新增每日凌晨 `03:30`（避开 04:00 101 路由器重拨和 01:00 自动更新高峰）定时任务：
    - 使用 `mongodump --archive --gzip` 排除高频临时集合（`--excludeCollection=sdgb_jobs --excludeCollection=jobs --excludeCollection=auto_update_tasks`），全量压缩包预计仅几十到百来 MB；
    - 上传至已有腾讯云 COS 或阿里云 OSS（配置 14–30 天生命周期自动清理，月成本几乎为 0）；
    - 本地保留最近 3 份，每月做一次自动化恢复演练（拉起临时 mongo 容器校验集合行数）。

#### #2. 消灭生产热路径里的 3 处阻塞式 `REDIS KEYS`
- **现状证据**：
  - `backend/src/common/redis/redis.service.ts:187-189` 直接调用 `this.client.keys(pattern)`，会阻塞单线程 Redis：
    1. `backend/src/modules/sdgb-worker/services/sdgb-worker-registry.service.ts:176`（`listWorkers()`）：被 5 秒一次的 `reconcileWithLock()`、Worker 心跳与 Admin 轮询高频调用。
    2. `backend/src/modules/job/cache/temp-cache.service.ts:52`（`deleteByJobId()`）：每次 DXNet 同步完成都会 `KEYS` 扫描再循环逐条 `DEL`。
    3. `backend/src/modules/observability/services/observability-query.service.ts:1000`：Admin 实时大盘查询触发。
- **落地方案**：
  - `JobTempCacheService`：将单任务缓存从多个平铺 key 改为单个 **Redis Hash** `cache:job-temp:{jobId}`（field 为 `${diff}:${type}`，写时刷新 TTL），清理直接一次 O(1) `DEL`。
  - `SdgbWorkerRegistryService`：维护一个轻量的 Redis Set `sdgb:control:workers` + `MGET`，彻底去掉 `KEYS`。
  - 将 `redis.keys()` 替换为游标 `SCAN` 或直接废弃。

#### #3. Docker 容器内存硬上限、日志轮转与端口收敛
- **现状证据**：
  - `backend/docker-compose.yml` 中仅 `mongo` 有 `mem_limit: 2.5g`，双副本 `backend`、`redis`、`nginx` 及 `deploy/observability/docker-compose.yml` 中的 `clickhouse` 均**无 `mem_limit`**。一旦单个 Node 副本（如 `@napi-rs/canvas` 渲染突发）内存飙升，可能直接触发主机 OOM Killer 干掉 `mongod`。
  - `backend/docker-compose.yml` 与 `observability` 均**未配置 Docker `logging` 轮转**，长期运行可能撑爆 60GB 根分区。
  - `deploy/observability/docker-compose.yml` 中 ClickHouse `:8123` 和 Artifact `:3901` 绑在 `0.0.0.0`（目前靠云防火墙拦住，但一旦防火墙再次被重置就会裸露公网）。
- **落地方案**：
  - 为 `backend` 每副本设 `mem_limit: 1g`（`NODE_OPTIONS=--max-old-space-size=768`）、`redis` 设 `mem_limit: 640m`、`nginx` 设 `mem_limit: 128m`。
  - 所有服务统一加 `logging: { driver: json-file, options: { max-size: "20m", max-file: "5" } }`。
  - `:8123` / `:3901` 改为绑定 `127.0.0.1`（或随 VLG 迁移一并下线）。

---

### P1 — 高回报核心优化（直接省机器钱、提用户体感）

#### #4. SDGB 探活通信大瘦身（单点最高技术 ROI）
- **现状证据（24h 实测）**：
  - `PATCH /api/v1/workers/sdgb/jobs/:jobId`：**639,070 次/天**
  - `GET /api/v1/workers/sdgb/jobs/:jobId`：**319,290 次/天**
  - 仅这两条路由就占了全站后端 HTTP 请求的 **80.3%**！
  - 代码根因定位：
    1. `sdgb-job.service.ts:750-758` 推入 BullMQ 时只带了 `{ jobId, attempt }`，逼着 Worker 每接一单必须先 HTTP `GET` 回查；且 `getStoredView()`（`line 339`）未加 `.lean()`。
    2. `sdgb-worker/src/infra/backend-client.ts:65-70` 仅在 `musicScoreCompletion === true` 时开启请求体 gzip，导致每天 ~20 万次 `get_rival_hash`（单次 ~127KB，**约 25 GB/天**）全以**未压缩明文 JSON** 传输！
    3. 95%+ 的探活成绩其实并未变化，但每次仍回传完整 127KB `music[]`（Scheme C `previousHash` 尚未落地）。
    4. `sdgb-job.service.ts:690-712`（`waitForTerminal`）每 **500ms 轮询一次 Mongo**（约 **110 万次 Mongo 读/天**），尽管 `this.sdgbQueueEvents`（`lines 102-108`）已经实例化却未用于终态唤醒。
    5. `sdgb_jobs` 表存在 **21 个索引**（其中 5 个单字段索引 `jobType_1`、`lane_1`、`status_1`、`executionWorkerId_1`、`ownerUserId_1` 被复合索引完全前缀覆盖，纯增写放大）。
- **分步落地**：
  - **第一批（半天搞定）**：Worker 对所有 `>= 16KB` 的 `PATCH` 自动 gzip；落地 Scheme C（`get_rival_hash` 传入 `previousHash`，无变化仅返 `{ hash, unchanged: true }`）；`getStoredView()` 加 `.lean()`；删掉 `sdgb_jobs` 5 个冗余单列索引。
  - **第二批（1–2 天）**：`probe` 通道 BullMQ payload 直接携带执行参数（立砍 **31.9 万次/天 HTTP `GET`**）；`waitForTerminal()` 改为基于 BullMQ `QueueEvents` / Redis PubSub 等待 + 5s 兜底轮询（立砍 **~100 万次/天 Mongo 读**）；进一步可把纯探活合并为单次终态回报（省掉 `PATCH processing`）。

#### #5. 落地 VLG 可观测性迁移（替换 ClickHouse）
- **现状证据**：
  - ClickHouse 当前在 Server 5 占用 **`36.4% CPU` + `888 MiB RAM` + `8.5+ GiB` 磁盘**；
  - 方案文档 `docs/specs/vlg-observability-migration/README.md` 已定稿，且本地 WSL 已跑通你确认的 **单面板 6 个可折叠 Row Group + 6 条告警规则** 预览原型。
- **落地收益**：
  - 净释放约 `35% CPU`、`400–700 MiB RAM`、`~8.3 GiB 磁盘`；
  - 从“有数据但没人看、出事没提醒”升级为“Grafana 一页通览 + Webhook 主动告警（含 04:00 路由器重拨静默窗口）”。

#### #6. 用户侧慢接口与大响应带宽治理
- **现状证据**：
  1. `GET /api/v1/statistics`：**P95 达 `5,010ms`**。`public-statistics.controller.ts` → `job.service.ts:1558-1595` 无缓存，每次直打 3 次 `countDocuments` + 1 次无索引 `aggregate`。
  2. `GET /api/v1/me/score-exports/best50`：**P50 `1,277ms` / P95 `3,961ms`**。`score-export.service.ts:530-532` 每次全表查 `musics`（未复用 `MusicService` 缓存），且 `me-score-export.controller.ts` 未按 `(friendCode, scoreVersion, style)` 做 `ETag` 或短时缓存。
  3. `GET /api/v1/me/sync/latest`（每日 1,579 次，单次 500KB–1MB）无 `ETag`/`304`，`ScorePage.tsx:298-320` 每次切回页面（`visibilitychange` / `pageshow`）都强制全量重拉。
  4. `GET /api/v1/catalog/music/aliases`：**P50 `154ms` / P95 `264ms`**（且前端未做离线缓存），`GET /api/v1/catalog/music` 返回未裁剪的内部字段（`_id`, `__v`, `sync`, `createdAt`, `updatedAt`）。
  5. **隐蔽压缩坑**：内部 `backend/nginx.conf:17-28` 在本机回环 `127.0.0.1:8090` 上开了 `gzip on`，导致上游已带 `Content-Encoding: gzip`，**宿主机 Nginx（`backend/host-nginx/nginx.conf`）被迫跳过 Brotli 压缩**！对大 JSON 而言 Brotli 比 gzip 小 20%–30%。
- **落地方案**：
  - `/api/v1/statistics` 加 60 秒内存/Redis 缓存并合并为单次 `$group`；
  - `sync/latest` 返回弱 `ETag`（基于 `scoreVersion + proberExportState.updatedAt`）支持 `304 Not Modified`，同时前端 `visibilitychange` 增加 30s 防抖；
  - `best50` 复用 `MusicService.findAll()` 缓存并增加 `ETag`（同一份成绩重复下载直接 304 / 命中缓存）；
  - 关闭内部 `backend/nginx.conf` 的 `gzip`，让宿主机 Nginx 统一对公网做 Brotli 压缩；
  - `/catalog/music` 与 `/catalog/music/aliases` 裁剪内部字段并加 `ETag` + CDN/浏览器缓存头。

#### #7. 前端拆包与启动链路减负
- **现状证据**：
  - `frontend/dist/assets/index-D49MUKX7.js` 为 **1,093 KB 单体文件**，`cssCodeSplit: false` 产出 `241 KB` 单体 CSS。
  - `frontend/src/App.tsx:12-18` 静态引入全部 6 个路由页，`ScorePage.tsx:22-27` 静态引入全部 5 个 Tab（仅 `AllScoresTab` 就 1,346 行）以及 OCR、Lightbox、WebAuthn 等低频重依赖。
  - `frontend/src/api/appClient.ts:6` 使用 `import * as sharedContract from "@maimai-score-hub/shared"`，整包拉入 admin/worker 契约，破坏 Tree-shaking。
  - `<MusicProvider>` 挂在 `<Routes>` 外层（`App.tsx:48`），导致**未登录用户访问 `/login`、`/about` 也会立即下载 1.2 MB 曲库 + 别名表**并在主线程跑全量 Zod parse。
- **落地方案**：
  - `vite.config.ts` 增加 `manualChunks` 拆出稳定的 `react-vendor` / `mantine-vendor` / `router-vendor`（发版后用户浏览器/CDN 复用 vendor 缓存）；
  - 路由页与 `ScorePage` 非默认 Tab、OCR、Lightbox、WebAuthn 改为 `React.lazy()`；
  - `appClient.ts` 改为具名导入；
  - `<MusicProvider>` 下沉至登录态 `/app/*` 路由内按需触发，且仅在 `/app/scores`、`/app/sync` 需要时加载别名表并持久化缓存。

#### #8. 用户核心转化漏斗止血（产品层最高 ROI）
- **现状证据（近 7 天真实漏斗）**：
  - **查分器导出**：`export_started: 851` → `export_completed: 647`，显式 **`export_failed: 177`（20.8% 失败率，波及 55 位独立用户）**。
    - 拆分：`diving-fish` 失败 109 次（38 人），`lxns` 失败 68 次（21 人）；
    - 外部调用表显示 **`lxns / prober_export` HTTP 成功率仅 76.5%**（8,674 次调用中 822 次 5xx/超时 + ~1,200 次 4xx），`diving_fish / prober_export` 也有 2,222 次 5xx/超时。
  - **机台绑定**：`cabinet_bind_started: 84` → `cabinet_bind_completed: 39`，显式 **`cabinet_bind_failed: 28`（33.3% 失败率）**，其中 21 次是 `HTTP 400`。
  - **扫码同步**：`sync_failed` 中 `QR_AUTH_FAILED: 49`、`QR_EXPIRED: 30`、`ACCOUNT_ALREADY_LOGGED_IN: 10`。
- **落地方案**：
  - 导出任务细化失败归因（区分“Token 失效/未填”、“落雪/水鱼限流 429/5xx”、“超时”），对上游临时 5xx/超时做指数退避自动重试，对 Token 失效给用户一行直达修改指引；
  - 复盘机台绑定 21 次 `400` 的具体错误码，优化二维码扫描/过期提示与重扫引导；
  - DXNet 外部调用（7d P95 达 `35.7s`，5xx/超时 22,705 次）检查单请求超时阈值与慢 Bot 自动切流。

---

### P2 — 顺手收尾的卫生项（长期稳态 & 体验打磨）

#### #9. 后端数据库写入与后台定时器清理
- **`AuthGuard` 高频写库节流**：`backend/src/modules/auth/guards/auth.guard.ts:50-52` → `users.service.ts:559-567` 每次带 Token 的请求（包括 2 秒一次的进度轮询）都会 `updateOne` 写一次 `lastActiveAt`。改为内存/Redis 5 分钟节流（`SET NX EX 300`），可削减 >95% 用户表写操作。
- **`auto-update-daily-drain` 空转降频**：`auto-update-daily-full-update.service.ts:90-92` 24 小时每 5 秒抢锁查库（每日 3.4 万次锁 + 5.1 万次 Mongo 查询），但任务每天仅 01:00 产生且半小时内跑完。空闲时退避到 60s，有任务时再切回 5s。
- **补漏索引**：`auto_update_metrics.service.ts:49-80` 每分钟对 ~70 万行的 `auto_update_tasks` 做带 `updatedAt` 的聚合，但表上没有包含 `updatedAt` 的索引 → 补 `{ status: 1, type: 1, updatedAt: -1 }`（或在切 VLG 后直接用计数器替代定时扫表）。
- **消除重复全表扫描**：`SyncService.refreshProfileRating`（`sync.service.ts:522-537`）每次成绩提交（即使 `changedChartCount === 0`！）都重新全表扫 `musics` 并整包重写 300–600KB `scores` 数组 → 复用 `MusicService` 缓存，且 `changedChartCount === 0` 时跳过整包重写。
- **补执行上次遗留的索引收尾**：核对线上 `prober_export_jobs` 7 天 TTL 索引是否已生效（`docs/operations/server5-memory-storage-optimization.md:44-51`）。

#### #10. 前端离线缓存迁移至 IndexedDB + 报错治理
- **现状证据**：
  - `frontend/src/utils/offlineCache.ts` 用同步 `localStorage` 存放 ~1.2MB `musicList` + 500KB–1.2MB `syncLatest`，接近 5MB 浏览器配额上限且阻塞主线程 50–150ms；同时 `MusicProvider` 延迟 300ms 读取缓存导致 `/app/scores` 首屏白屏闪烁。
  - 近 7 天前端 JS 报错：`Error` 827 次（150 会话）、`TypeError` 247 次（130 会话）、`AbortError` 174 次（135 会话，集中在 `/app/scores` 切页取消请求未静默吞掉）。
- **落地方案**：
  - 将 `musicList`、`musicAliases`、`syncLatest` 迁移至异步 IndexedDB（如轻量 `idb-keyval`），首屏立即 hydrate 消除闪烁；
  - 将导航切换产生的 `AbortError` 从 JS 异常上报中过滤，并重点排查 `/app/sync`（60 会话）与 `/login`（34 会话）的 `TypeError`。

#### #11. 边缘安全、Nginx 清理与密钥卫生
- **生产关闭 Swagger**：`backend/src/main.ts:117` 在生产无条件暴露 `/api/v1/swagger`（泄露所有内部/Admin/Worker 路由定义），改为仅非生产环境挂载或由宿主机 Nginx 拦截。
- **宿主机 Nginx 加固**：给 `/api/v1/auth/*`、`/api/v1/statistics` 加基础 `limit_req` 防刷；补充 `Strict-Transport-Security`、`X-Content-Type-Options: nosniff`、`Referrer-Policy`；清理 `backend/host-nginx/msh.conf:37-50` 已废弃的 `/api/music` 死配置。
- **本地密钥文件清理**：仓库根目录的 `AccessKey (1).csv`、`SecretKey-tencent-server1.csv`、`SecretKey-tencent-server5.csv` 已在 `.gitignore` 中全面加紧匹配（涵盖大小写、下划线、连字符与 `*.pem`），长期仍建议统一移到仓库外的安全目录保管。
- **101 白天断网体感（可选）**：近 3 天 `15:44–18:16` 连续触发 SDGB 换 IP 重启光猫，可按需在 `auto_reboot_router` 增加白天静默时段（白天熔断由 Azure S3 兜底，夜里再重拨）。

---

## 四、建议执行节奏（两周内可轻松收完）

1. **第 1 天（保命 & 止血，~4 小时）**：`#1 MongoDB 自动异地备份` + `#2 干掉 3 处 REDIS KEYS` + `#3 Docker mem_limit/日志轮转/关 Swagger`。
2. **第 2–3 天（立竿见影降负载 & 提速）**：`#6 ETag/Brotli/statistics 缓存` + `#4 SDGB 探活第一批（gzip + Scheme C + .lean + 删冗余索引）` + `#9 数据库写入/定时器卫生`。
3. **第 4–6 天（可观测落地）**：`#5 执行 VLG 迁移替换 ClickHouse`（回收 35% CPU / 8.3GB 磁盘，顺手把单面板 Grafana 接上真实数据）。
4. **第 7–10 天（前端体验 & 转化率）**：`#7 前端拆包 + 登录页去曲库预拉` + `#8 治理落雪/水鱼 20.8% 导出失败率与机台绑定 400`。
