# ClickHouse → VLG（VictoriaMetrics + VictoriaLogs + Grafana）监控迁移方案

> 状态：Ready for Implementation（终稿）  
> 基准数据采集时间：2026-11-30（Server 5 `175.178.13.169` 生产实测）  
> 配套前置减负方案：[sdgb_jobs Redis 短期暂存与 MongoDB 内存减负设计](../sdgb-worker/redis-ephemeral-result/README.md)（建议先执行，再切换 VLG）

---

## 1. 背景与现状实测

### 1.1 为什么要替换 ClickHouse

当前监控栈（`deploy/observability/` + `backend/src/modules/observability/`）存在三个核心问题：

1. **展示与告警能力弱**：Admin 侧仅在 `admin/src/pages/HistoryPage.tsx` 提供静态汇总表格，缺少时序折线图、多维对比、基础设施监控（CPU/内存/磁盘/Mongo/Redis/Nginx）和统一告警推送。
2. **资源占用高、数据模型错配**：93% 以上的磁盘与写入量本质上是低基数高频监控指标，却按明细行写入 ClickHouse，导致后台 Merge 持续吃 CPU、常驻内存偏高。
3. **单人运维负担重**：所有历史指标聚合与查询都需要手写 ClickHouse SQL 并维护独立 Admin 页面。

### 1.2 Server 5 内存紧张原因实测（2026-11-30）

Server 5 总内存 **7.5 GiB（Swap = 0B）**，磁盘 **60 GiB（已用 41 GiB / 68%）**，当前 `MemAvailable` 仅剩 **1.7 GiB**。按进程 RSS 拆解如下：

| 进程 / 容器 | 实测 RSS | 占比 | 说明 |
| :--- | ---: | ---: | :--- |
| `mongod`（`backend-mongo-1`） | **2,471 MB** | 32.1% | 启动参数 `--wiredTigerCacheSizeGB=1.5`（容器上限 `3.5 GiB`），加上索引/连接/tcmalloc 属正常占用 |
| `node dist/main` × 2（双副本 Backend） | **867 MB** | 11.2% | 444 MB + 423 MB（零停机双副本，含曲库与渲染缓存） |
| `clickhouse-server` | **732 ~ 858 MB** | 9.5~11% | **且持续消耗 34%~51% CPU**（头号可削减大户） |
| `dockerd` | **549 MB** | 7.1% | 长期未重启，多次 deploy/build + journald 缓存导致 Go 堆驻留偏高（新启一般 80~150 MB） |
| `YDService` + `barad_agent` | **230 MB** | 3.0% | 腾讯云自带云镜安全 + 监控 Agent |
| 其余进程 + 内核不可回收 Slab | **~580 MB** | ~7.5% | `systemd-journald` (66M)、`biliskipad-api` (61M)、`containerd` (51M)、`redis` (31M)、`rsyslogd` (21M)、`artifact-service` (21M)、`nginx` (15M)、shims + Slab (`224M`) |

> **关键结论**：无 Swap（`Swap: 0B`）+ `5.27 GiB` 匿名内存驻留（其中 `clickhouse-server` 占近 800 MB、`dockerd` 膨胀到 549 MB），导致可用余量只剩 `1.7 GiB`。下线 ClickHouse + 开启 2~4 GB Swap 后，内存紧张局面可立即缓解。

### 1.3 ClickHouse 6 张表真实体量与基数实测

| 表名 | 存量行数 / 磁盘 | 24h 新增 | 24h 低基数维度 | 24h 中/高基数维度 | 诊断 |
| :--- | ---: | ---: | :--- | :--- | :--- |
| `http_requests` | **1.37 亿行 / 5.89 GiB** | 125.6 万 | `routeTemplate`: **72** | `friendCode`: 365 / `traceId`: 1 | 90%+ 为 worker 内部高频回调，纯低基数指标，**最不该存明细行** |
| `job_timeline_events` | **8,115 万行 / 1.92 GiB** | 99.9 万 | `eventName`: **8** | `jobId`: **33.6 万** | **95.5% 是自动更新巡检探活**（`get_rival_hash` 60.8 万 + `get_user_map` 34.7 万），仅需计数/耗时指标 |
| `structured_logs` | 1,388 万行 / 341 MiB | 63.1 万 | `service`: **3** | `jobId`: 1 / `traceId`: 1 | 纯结构化日志流，适合 VictoriaLogs |
| `external_api_calls` | 415 万行 / 118 MiB | 5.1 万 | `urlGroup`: **13** | `jobId`: **4,758** / `bot`: 3 | 真正有价值的排障明细，日增不到 1 MB |
| `frontend_rum` | 538 万行 / 80 MiB | 2.9 万 | `routeTemplate`: **9** | `friendCode`: 325 / `sessionId`: 750 | 聚合为指标分桶 + 仅 JS 报错进日志 |
| `analytics_events` | 58.7 万行 / 16 MiB | 3,475 | `eventName`: **14** | `friendCode`: **277**（真实日活） | 日活 ~300 人，Redis `SADD` 仅占 ~15 KB/天 |

---

## 2. 目标架构（VLG + Redis DAU + Grafana 统一告警）

### 2.1 架构总览

```text
[Frontend RUM / Analytics] ──► [Backend (2 replicas)] ──┬── GET /metrics ──► [VictoriaMetrics :8428]
[DXNet / SDGB Workers]     ──►   (prom-client + Redis)  ├── HTTP JSONLine ─► [VictoriaLogs    :9428]
                                                        └── DAU SADD/HLL ──► [Redis] (+ 每日归档 Mongo)

[Server 5 Host & Containers]
  ├── node_exporter (:9100) ───────────────────────────► [VictoriaMetrics :8428]
  ├── cAdvisor / nginx / redis / mongo exporters ──────► [VictoriaMetrics :8428]
  └── Backend / Worker structured logs ────────────────► [VictoriaLogs    :9428]

[Grafana :3000 (via Nginx /grafana/)]
  ├── DataSource 1: VictoriaMetrics (内置 Prometheus 插件) ──► 指标大盘 + 告警
  ├── DataSource 2: VictoriaLogs    (官方 VL 插件)        ──► 日志检索 + jobId 下钻 + 日志告警
  └── Unified Alerting ──► Webhook（飞书 / Telegram / QQ NapCat）

[External Blackbox Probe (Server 1 或 101)]
  └── Uptime Kuma / 轻量 cron ──► 每 1 分钟探测 https://api.maiscorehub.bakapiano.com/api/v1/health
      （兜底 Server 5 整机宕机/断网盲区）
```

### 2.2 为什么选 VLG 而不是标准 LPG

- **内存省一半**：`VictoriaMetrics` (~80–120 MB) + `VictoriaLogs` (~80–150 MB) + `Grafana` (~150–200 MB) + `node_exporter` (~20 MB) ≈ **350–480 MB**；下线 ClickHouse (732–858 MB) 后**净释放 ~350–400 MB 内存、~8.3 GB 磁盘与 ~35% 持续 CPU**。
- **高基数排障零痛点**：`VictoriaLogs` 原生索引 JSON 字段，按 `jobId:xxx` / `botFriendCode:xxx` 查询 30 天记录毫秒级出结果，规避 Loki 禁止高基数 label 的短板。
- **零配置维护成本**：VM/VL 单容器通过启动参数设置 `--retentionPeriod` 即可，无 Loki 复杂的 schema/compactor 配置。
- **协议完全开放**：VM 100% 兼容 Prometheus 抓取与 PromQL 社区模板；VL 原生兼容 Loki `/loki/api/v1/push` 与 JSONLine，无厂商锁定。

### 2.3 旧 ClickHouse 6 张表的精确去向

| 原 ClickHouse 表 | 迁移后归属 | 写入/降噪策略 | 留存周期 |
| :--- | :--- | :--- | :---: |
| `http_requests` | **VictoriaMetrics** | `prom-client`：`msh_http_requests_total` + `msh_http_request_duration_ms`（labels: `caller,method,route,status_class`，**将 `user/public` 与 `worker/admin` 彻底拆分**）。**彻底停止逐行落库** | 2 年 |
| `job_timeline_events` | **VictoriaMetrics（全量）** + **VictoriaLogs（降噪后）** | VM 记录所有 job 类型的 Counter/Histogram；VL **过滤掉成功的 `get_rival_hash` / `get_user_map` 探活**，仅保留用户同步类 job 及所有 `failed`/`delayed`/`canceled` 事件（日写入 100 万 → ~1.5 万，降幅 **98.5%**） | VM 2 年 / VL 30 天 |
| `structured_logs` | **VictoriaLogs** | 统一 JSON schema 写入 `/insert/jsonline`，**强制透传 `jobId`/`friendCode`/`botFriendCode`/`errorCode`**（修复旧日志 `jobId` 全为空的问题）；常规心跳/探活成功不打日志 | 14~30 天 |
| `external_api_calls` | **VictoriaMetrics + VictoriaLogs** | VM 统计各 `target/apiGroup/urlGroup/statusCode/bot` 请求数与耗时（支撑 567 告警）；VL 保留带 `jobId` 明细（~5.1 万行/天，< 1 MB/天）支撑排障 | VM 2 年 / VL 30 天 |
| `frontend_rum` | **VictoriaMetrics（分桶）** + **VictoriaLogs（仅 JS Error）** | VM 记录各 `route` 的 `ttfb/fcp/lcp/load/api_wait` Histogram 及 `js_error` Counter；仅 `jsError=1` 写 VL 查堆栈/错误名 | VM 2 年 / VL 30 天 |
| `analytics_events` | **Redis + MongoDB `daily_product_metrics`（永久）+ VictoriaMetrics** | Redis 按天 `SADD msh:dau:{site\|sync\|login\|auto_update}:{YYYY-MM-DD} <friendCode>`（TTL 45d）；每小时 upsert 当天、次日凌晨定稿写入 Mongo `daily_product_metrics`（永久不删，10 年 < 1 MB）；同时吐给 VM 在 Grafana 画多年趋势 | **Mongo 永久** / VM 2 年 |

---

## 3. 部署与基础设施设计（`deploy/observability/`）

### 3.1 Compose 服务清单与资源上限

所有可观测端口**仅绑定 `127.0.0.1`**，禁止公网直连：

| 服务 | 镜像 | 宿主机端口 | 内存上限 (`mem_limit`) | 关键参数 |
| :--- | :--- | :---: | :---: | :--- |
| `victoriametrics` | `victoriametrics/victoria-metrics:v1.106+` | `127.0.0.1:8428` | `256m` | `--retentionPeriod=2y --promscrape.config=/etc/vm/scrape.yml --memory.allowedPercent=70` |
| `victorialogs` | `victoriametrics/victoria-logs:v1.x` | `127.0.0.1:9428` | `300m` | `--retentionPeriod=30d --memory.allowedPercent=70` |
| `grafana` | `grafana/grafana-oss:11.x` | `127.0.0.1:3000` | `300m` | `GF_SERVER_ROOT_URL=https://maiscorehub.bakapiano.com/grafana/`、`GF_SERVER_SERVE_FROM_SUB_PATH=true`、`GF_INSTALL_PLUGINS=victoriametrics-logs-datasource` |
| `node-exporter` | `prom/node-exporter:v1.8+` | `127.0.0.1:9100` | `48m` | 监控 Server 5 CPU / 内存 / 磁盘 / 网络 |
| `artifact-service` | 保留现有 | `127.0.0.1:3901` | `128m` | 保持不变（后续可一并评估是否下线） |

> 宿主机 Nginx（`backend/host-nginx/msh-web-locations.conf`）新增 `location ^~ /grafana/` 反代至 `http://127.0.0.1:3000`（支持 WebSocket Live），同时在 `frontend/public/sw.js` 放行 `/grafana` 与 `/grafana/`，防止主站 Service Worker 劫持。

### 3.2 Server 5 宿主机内存优化配套

1. **开启 4 GB Swap 文件**（`fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile`，写入 `/etc/fstab`，设置 `vm.swappiness=10`）：让冷匿名页（如 `dockerd` / `YDService` 闲置页）在峰值时可安全换出，避免 OOM Killer 误杀 `mongod` 或 `backend`。
2. **清理 ClickHouse 历史卷**：验收完成后执行 `docker compose down` + `docker volume rm maimai-observability_clickhouse_data`，立即可释放 **~8.37 GiB** 磁盘空间（根分区使用率预计从 `68%` 降至 `~54%`）。
3. **可选**：在低峰期维护窗口重启一次 `dockerd`，回收其长期驻留的 `549 MB` 内存；并评估 `mongod --wiredTigerCacheSizeGB` 是否维持 `1.5` 或微调至 `1.2`。

---

## 4. 代码改造清单

### 4.1 Backend（`backend/src/modules/observability/`）

现有业务代码统一通过 `ObservabilityIngestService` 和 `ObservabilityQueryService` 与存储解耦，**业务层几乎零入侵**：

1. **新增模块组件**：
   - `metrics.service.ts`：引入 `prom-client`，注册所有业务指标（HTTP 路由、RUM 分桶、Job 计数/耗时、External API 计数/耗时、BullMQ 队列深度、可用 Bot 数、Redis DAU/WAU/MAU Gauge），并暴露 `GET /api/v1/internal/metrics`（限内网或 `X-API-Secret` 鉴权，供 VictoriaMetrics 每 15s 抓取双副本）。
   - `victorialogs.service.ts`：内存缓冲批量 POST 到 `http://host.docker.internal:9428/insert/jsonline`（或共享 Docker network `observability`），提供 `queryLogs(logsql, limit)` 封装 `/select/logsql/query`。
   - `dau.service.ts`：封装 Redis `SADD`/`SCARD`/`SUNIONSTORE` 计算今日/7日/30日去重活跃（`site` / `sync` / `login`），每日定时把昨日汇总写入 Mongo `daily_analytics`。
2. **改造 `ObservabilityIngestService`**（`backend/src/modules/observability/services/observability-ingest.service.ts`）：
   - `recordHttpRequest()` → 只写 `MetricsService`，不再写库。
   - `recordFrontendRum()` → 写 `MetricsService` 直方图；仅 `jsError=true` 写 `VictoriaLogsService`。
   - `recordAnalyticsEvents()` → 写 `DauService` + `MetricsService`。
   - `recordStructuredLogs()` → 写 `VictoriaLogsService`（`_msg` 映射 `message`，`_time` 映射 `ts`）。
   - `recordExternalApiCalls()` → 同时写 `MetricsService` 和 `VictoriaLogsService`（`stream="external_api_calls"`）。
   - `recordJobTimelineEvent()` → 全量写 `MetricsService`；过滤成功探活后写 `VictoriaLogsService`（`stream="job_timeline_events"`）。
3. **改造 `ObservabilityQueryService`**（`backend/src/modules/observability/services/observability-query.service.ts`）：
   - `getRealtimeOverview()` / `getRealtimeWorkerGroups()` / `getAutoUpdateOverview()` → 改查 VictoriaMetrics PromQL + Mongo/Redis。
   - `getStructuredLogs()` / `getStructuredLogWorkers()` / `getJobDebug(jobId)` → 改查 VictoriaLogs LogsQL，保持 `JobDebugPage` 与 `WorkerLogsPage` 现有接口契约不变。
   - `getApiHistory()` / `getRumHistory()` / `getAnalyticsHistory()` / `getWorkersHistory()` → 改为返回空/弃用或由前端直接跳转 Grafana。
4. **移除 `ClickHouseService`** 及 `.env` 中的 `CLICKHOUSE_*` 配置。

### 4.2 Admin 前端（`admin/src/`）

- **保留业务操作页**：`RealtimePage`、`SyncPage`、`UsersPage`、`AutoUpdatePage`、`JobDebugPage`、`WorkerLogsPage`。
- **简化 `HistoryPage.tsx`**：移除简陋的 ClickHouse `DynamicTable`，改为导航卡片直接打开对应 Grafana 大盘（API / RUM / Workers / DAU / 宿主机）。

### 4.3 部署与配置即代码（Provisioning）

- 更新 `deploy/observability/docker-compose.yml` 与 `.github/workflows/deploy-observability.yml`：
  - 将 `grafana/provisioning/datasources/`、`grafana/provisioning/dashboards/`、`grafana/provisioning/alerting/` 纳入 Git 仓库版本控制，保证重建容器后大盘与告警规则自动就绪。
  - 健康检查从 `127.0.0.1:8123/ping` 改为 `127.0.0.1:8428/health`、`127.0.0.1:9428/health`、`127.0.0.1:3000/api/health`。

---

## 5. Grafana 指标目录、日志规范、长期留存与告警规划

### 5.1 精确指标目录与 5 张核心 Dashboard

所有自定义指标统一 `msh_` 前缀，**严禁将 `friendCode`、`jobId`、`sessionId`、`traceId` 等高基数字段放入指标 label**：

#### Dashboard 1：业务总览 & 产品增长（`Overview & Product`）
- `msh_dau_users{type="site|sync|login|auto_update"}`（Gauge，今日去重日活）
- `msh_wau_users{type="site|sync"}`、`msh_mau_users{type="site|sync"}`（Gauge，7 日 / 30 日去重）
- `msh_users_total`、`msh_users_cabinet_bound_total`、`msh_users_auto_update_enabled_total`（Gauge，存量规模）
- `msh_product_events_total{event="login|sync|cabinet_bind|b50_export|prober_export",source="web|android"}`（Counter）
- 玩家手动同步成功率（按渠道 `dxnet` / `cabinet_qr` / `android_proxy` 计算）

#### Dashboard 2：API 性能 & 前端真实体验（`API & Frontend RUM`）
- `msh_http_requests_total{caller="user|public|worker|admin",method,route,status_class}`（Counter）
- `msh_http_request_duration_ms{caller,route}`（Histogram → 拆分展示用户 API 与 Worker 回调的 P50/P90/P95/P99）
- `msh_http_in_flight_requests{caller}`（Gauge）
- `msh_rum_ttfb_ms{route}` / `msh_rum_fcp_ms{route}` / `msh_rum_lcp_ms{route}` / `msh_rum_api_wait_ms{route}`（Histogram）
- `msh_rum_js_errors_total{route,error_name}`（Counter，具体堆栈进 VictoriaLogs）

#### Dashboard 3：DXNet Bot 舰队 & 限流（`DXNet Fleet`）
- `msh_dxnet_bot_available{bot,worker}`（0/1 Gauge → 直观呈现每台 Bot 在线时间轴与断线窗口）
- `msh_dxnet_bot_cookie_expired_total{bot,worker,reason="100001|200002|401|403|logout"}`（Counter → 追踪 Cookie 过期频率与原因）
- `msh_dxnet_bot_friends{bot,worker}`（Gauge → 80 好友上限与负载均衡）
- `msh_external_api_requests_total{target="maimai_dxnet",url_group,status_code,bot}` & `msh_external_api_duration_ms`（计算单 Bot 567 限流率曲线与华立响应耗时）
- `msh_queue_depth{queue="dxnet_immediate|dxnet_background|dxnet_maintenance",state="waiting|active|delayed|failed"}`（Gauge）
- `msh_job_total{kind="dxnet",type,status="completed|failed|canceled",error_class}` & `msh_job_duration_seconds`

#### Dashboard 4：SDGB 机台协议 & 自动更新 & 导出（`SDGB & Auto-Update`）
- `msh_sdgb_worker_up{worker,lane="probe|interactive"}`（Gauge）
- `msh_sdgb_jobs_total{type,status="completed|failed",error_code}`（低基数 `error_code`：`QR_EXPIRED` / `QR_UPSTREAM_BUSY` / `QR_AUTH_FAILED` / `SESSION_CONFLICT` 等）
- `msh_sdgb_job_duration_seconds{type,lane}`（Histogram）
- `msh_sdgb_active_leases`（Gauge → 监控 Redis 活跃 lease 数，防僵尸 lease 堆积）
- `msh_sdgb_redis_result_fallback_total`（Counter → 监控方案 B Redis 暂存是否发生降级）
- `msh_auto_update_changes_detected_total{stage="rival_hash|user_map"}`、`msh_auto_update_backlog_users{tier="hot|warm|cold"}`
- `msh_prober_export_total{provider="diving_fish|lxns",kind="auto|manual",status,error_class}`

#### Dashboard 5：宿主机 & 数据库 & Node 运行时（`Infra`）
- **Server 5 宿主机**（`node_exporter`）：CPU、内存 & Swap、磁盘余量、网络出网带宽。
- **MongoDB**：RSS、WiredTiger 缓存占比、`tcmalloc` 碎片 `freeMB`、连接数、读写 ops。
- **Redis**：已用内存（vs 512 MB 上限）、连接数、key 总数、命令 QPS。
- **Backend Node.js**（`prom-client` `collectDefaultMetrics()`）：双副本 RSS、V8 Heap、**Event Loop Lag**、GC 耗时。
- **Nginx**：连接数、2xx/4xx/5xx QPS。

### 5.2 VictoriaLogs 统一日志规范与降噪红线

1. **统一结构化 JSON 字段**（Backend / DXNet Worker / SDGB Worker 全链路遵守）：
   - `_time`、`_msg`、`service`（`backend` / `dxnet-worker` / `sdgb-worker`）、`workerId`、`level`（`info/warn/error`）、`event`、`jobId`、`friendCode`、`botFriendCode`、`errorCode`、`durationMs`。
   - **必须修复现有透传缺失**：在任务执行上下文中强制写入 `jobId` 与 `friendCode`，让 Grafana Explore `jobId:xxx` 一秒查出全链路日志。
2. **明确进/不进日志边界**：
   - ✅ **进 VictoriaLogs**：所有 `warn`/`error`；用户手动任务（`update_score`/`get_music_score`/`scan_qr`/`add_rival`/`prober_export`）全周期与外部请求；DXNet Cookie 过期/恢复；前端 JS Error；失败/延迟的探活任务。
   - ❌ **绝不进日志（只进指标）**：每 10s 健康检查成功、每秒 worker 心跳/轮询 200 OK、每日 30 万次成功的 `get_rival_hash`/`get_user_map` 常规探活。

### 5.3 长期业务数据留存与 ClickHouse 历史回灌

为保证 DAU / WAU / MAU、用户增长与每日业务量等长期数据**永久不丢、随时可看多年趋势**：

1. **永久事实账本（MongoDB `daily_product_metrics`）**：
   - 主键 `date`（`YYYY-MM-DD`，Asia/Shanghai），每小时 upsert 当天数据、次日凌晨 `00:05` 定稿昨日数据，记录 `dau` / `wau` / `mau` / `users`（total, new, cabinetBound, autoUpdateEnabled）/ `syncs` / `exports`。
   - 单条 ~300 字节，**10 年存量 < 1 MB**，永久随主业务库备份。
2. **多年趋势展示（VictoriaMetrics `--retentionPeriod=2y`）**：
   - 低基数指标压缩极高，留存 2 年仅占数百 MB 磁盘；Grafana 直接拉「90d / 1y / 2y」曲线，未来如更换监控系统也可从 Mongo `daily_product_metrics` 一键回灌。
3. **ClickHouse 历史回灌（Phase 4 下线前执行）**：
   - 从 ClickHouse `analytics_events`（2026-07 至今）按天聚合导出历史 DAU 与事件计数，一次性写入 Mongo `daily_product_metrics`，并通过 VictoriaMetrics `/api/v1/import/prometheus`（带历史时间戳）回灌，确保 Grafana 上线首日即展示自 2026-07 起的完整连续曲线。

### 5.4 Grafana Unified Alerting 核心规则（8 条）

| 级别 | 规则名 | 触发条件 | 防抖 `for` |
| :---: | :--- | :--- | :---: |
| **P0** | Backend 不可用 / 5xx 突增 | 任一 Backend 实例 `up == 0` 或 5xx > 5 次/2m | `2m` |
| **P0** | DXNet 可用 Bot 不足 | `msh_bots_available <= 1` | `5m` |
| **P0** | SDGB 查分失败异常 | 15m 内 `get_music_score` 失败 ≥ 3 且成功 = 0 | `3m` |
| **P1** | DXNet 567 限流飙升 | 10m 内 `statusCode="567"` 占比 > 15% | `5m` |
| **P1** | 同步队列积压 | 手动同步队列等待数 > 20 | `5m` |
| **P1** | Server 5 磁盘 / 内存告警 | 根分区使用率 > 82% 或 `MemAvailable < 600 MiB` | `5m` |
| **P2** | Worker 节点失联 | 任意 DXNet / SDGB worker 心跳消失 | `5m` |
| **P0 外部兜底** | 站点外网可达性 | 部署于 **Server 1 或 101** 的 Uptime Kuma / cron 探针，每 1m 探测 `https://api.maiscorehub.bakapiano.com/api/v1/health` | `2m` |

- **静默窗（Mute Timing）**：每日 `03:58 ~ 04:06 CST` 自动静默 101 相关断联告警（匹配光猫凌晨 04:00 定时重启换 IP）。
- **通知渠道**：Grafana Contact Point 配置飞书 / Telegram / Webhook（含恢复通知 Resolved）。

---

## 6. 分阶段迁移与回滚计划

| 阶段 | 内容 | 风险与回滚 |
| :--- | :--- | :--- |
| **Phase 0：宿主机兜底** | Server 5 开通 4 GB Swap（`swappiness=10`），确认磁盘余量充足 | 零业务风险 |
| **Phase 1：部署 VLG 基础设施** | 在 `deploy/observability/` 并行起 `VictoriaMetrics + VictoriaLogs + Grafana + node_exporter`（暂保留 ClickHouse），配置 Nginx `/grafana/` 与 `sw.js` 放行 | 完全独立于业务，随时 `docker compose stop` 回滚 |
| **Phase 2：Backend 指标与日志切换** | 上线 `MetricsService`（`/internal/metrics`）、`DauService`（Redis + Mongo）、`VictoriaLogsService`；`ObservabilityIngestService` 切写 VLG（停止写 ClickHouse） | 保留 env 开关 `OBSERVABILITY_BACKEND=vlg\|clickhouse` 过渡一版，有问题秒切回 |
| **Phase 3：Admin & Grafana 告警验收** | `ObservabilityQueryService` 切查 VLG；导入 4 张大盘 + 8 条告警并实测推送一次（含 Server 1/101 外部探针）；验证 `JobDebugPage` 和 `WorkerLogsPage` 正常 | 验收通过前不删 ClickHouse 数据卷 |
| **Phase 4：历史回灌与下线 ClickHouse** | 先从 ClickHouse `analytics_events` 导出 2026-07 至今每日 DAU/事件，回灌到 Mongo `daily_product_metrics` 与 VictoriaMetrics `/api/v1/import/prometheus`；再从 `deploy/observability/docker-compose.yml` 与代码库彻底删除 ClickHouse 相关文件/依赖，清理 `clickhouse_data` 卷释放 ~8.3 GB 磁盘与 ~800 MB 内存 | 回灌数据已落永久 Mongo 账本；确认 Grafana 历史曲线连续后再删 `clickhouse_data` 卷 |

---

## 7. 验收清单

- [ ] Server 5 `free -h` 显示 Swap 已启用，`MemAvailable` 较迁移前提升 ≥ 300 MB，磁盘释放 ≥ 7 GB。
- [ ] `https://maiscorehub.bakapiano.com/grafana/` 正常打开且不被主站 `sw.js` 劫持；`8428` / `9428` / `3000` 均不暴露公网。
- [ ] Grafana 4 张核心大盘数据完整（HTTP P50/P90/P95、RUM、Workers 567 & SDGB、DAU/WAU/MAU、宿主机资源）。
- [ ] Admin `RealtimePage`、`JobDebugPage`（按 `jobId` 查时间线 + 外部调用）、`WorkerLogsPage` 全部正常工作。
- [ ] 模拟触发一次告警（如测试规则）能正常推送到目标通知渠道，且外部探针（Server 1 / 101）在线运行。
- [ ] ClickHouse 容器与卷完全移除，Backend 与 `deploy-observability.yml` 无任何残留 `CLICKHOUSE_*` 强依赖。
