# MaiScoreHub 下一代目标架构总纲（2026-12 定稿）

> **调研基准**：基于 **2026-12-05 Server 5 线上全量只读采数** 与 **全仓库代码架构审计**，忽略历史迁移包袱、纯以数据与工程理性收敛出的目标终态蓝图。  
> **配套详证文档**：
> - 数据库实测画像与 MongoDB/PG 深度对比：[pg-migration-feasibility-2026-12.md](file:///d:/maimaidx-prober-proxy-updater/docs/operations/pg-migration-feasibility-2026-12.md)
> - SDGB 24h 流量拆解与 NATS/Go RPC 细化设计：[sdgb-target-architecture-2026-12.md](file:///d:/maimaidx-prober-proxy-updater/docs/operations/sdgb-target-architecture-2026-12.md)

---

## 一、核心架构决策总览（TL;DR）

| 架构层次 | 定稿选型 | 核心决策依据（数据佐证） |
| :--- | :--- | :--- |
| **前端 & 业务控制面** | **TypeScript 全家桶**（`frontend` / `shared` / `backend` NestJS，拆 **`api ×2` + `scheduler ×1`** 同镜像双入口） | Backend 双副本实测 CPU 合计仅 **3.4%**、真实用户 **0.22 QPS**；强依赖前后端共享 Zod/Rating 算法；拆出单例 `scheduler` 消除选主锁与发版耦合 |
| **图片渲染层** | **远端边缘渲染（101 为主）+ NATS RPC + S3 兼容缓存桶/CDN**，辅以 **Server 5 受限兜底容器**（`cpus: 1.0` / `mem_limit: 512m` / `0 Swap`） | 物理级避免图形计算与内存尖峰拖死 Server 5 主机，并彻底卸掉 Server 5 `5 Mbps` 图片出口带宽；101 重拨断网时凭 NATS `NO_RESPONDERS` 自动降级本机兜底；标准 S3 接口 + 独立域名做到零云厂商锁定 |
| **远端边缘出口代理** | **统一 Go（无框架）**（`sdgb-worker` + `dxnet-worker`） | 分散跑在 4~N 台异构主机（Server 1/2 仅 **2GB RAM**，101 在 NAT 后需代理构建）；Go 12MB 单二进制 5 秒发版、15~30MB 内存、`net/http.Transport` + `cookiejar` + `Dialer.LocalAddr` 多拨多出口极契合网络探针 |
| **跨语言契约边界** | **95% 留 Zod + 5% 用 `proto/` (`buf`)** | 对外 HTTP（FE/Ops ↔ Backend）完全不变；仅 Backend ↔ Go Workers 约 200 行内部 RPC 契约用 Protobuf + `buf generate`/`buf breaking`，**业务逻辑零双写** |
| **控制面 ↔ 边缘总线** | **NATS Core（TLS + ACL）** | ~20MB 内存单容器；天然穿透 101 NAT、兼容 Backend 双副本滚动重启、原生 `Request-Reply` + `NO_RESPONDERS` 0ms 主备秒切、通吃 Interactive 推送与 Probe 主动 Pull |
| **核心存储（冷热分离）** | **PostgreSQL 16/17（SoT）+ Redis 7（热层）** | Redis 现仅用 **26.3 MB / 512 MB**，承接高频调度 `ZSET`（吸收 90+ ops/s）与单人成绩读缓存；PG 承接 ACID 事务、行级 `user_scores`（1,385 万行）、按月分区 `score_changes`（890 万行）与轻量任务表 |
| **管理后台 & 监控看板** | **砍掉 Admin 统计看板 → 迁至独立可观测看板；Admin 仅保留极简运维工具** | 线上 **>90% 的慢查询** 来自后台统计聚合扫 99.99% 终态任务表；剥离看板后，每天 ~60 万条探活流水**彻底不落 OLTP 库**，Admin 仅留 DXNet 获取二维码、Bot 管控等极简操作页 |

---

## 二、全站目标架构全景图

```mermaid
flowchart TB
  subgraph Clients["用户端 & 极简运维"]
    FE["Frontend SPA (React + TS)"]
    OPS["极简 Ops 工具页\n(DXNet 取二维码 / Bot 管控 / 路由开关)"]
    DASH["独立可观测看板 (Grafana / VLG)\n全站 QPS / 成功率 / 延迟 / 报错排查"]
  end

  subgraph S5["Server 5 控制面 (4C8G，三故障域隔离)"]
    API["backend-api ×2 (TS, 滚动零停机)\n纯 HTTP / SSE + 实时 Interactive RPC\n(零 Cron / 零 Canvas / 10s 秒滚)"]
    SCH["backend-scheduler ×1 (同镜像双入口)\nauto-update / prober-export / 曲库封面同步 / 兜底巡检\n(天然单例 / 120s 优雅排空)"]
    REN_FB["render-fallback ×1 (Server 5 兜底容器)\ncpus=1.0 / mem=512m / 0 Swap / maxConcurrency=2\n仅在 101 重拨离线时接管 NATS render.fallback"]
    REDIS["Redis 7 (热层, 仅 127.0.0.1)\n双优先级探活 ZSET + Lua 60s 租约\n单人成绩读缓存 (按 score_version) + 锁"]
    PG["PostgreSQL 16/17 (唯一事实源 SoT)\nusers / auth / musics / aliases\nuser_scores (1,385万行, ACID 事务)\nscore_changes (按月分区, 热月 ~120MB)\n轻量活跃任务表 (周分区 + Partial Index)"]
    NATS["NATS Core (:4222 TLS + ACL)\n~20MB RAM 统一 RPC 总线"]
  end

  subgraph Storage["对象存储 & CDN (标准 S3 协议，零厂商锁定)"]
    S3["S3 兼容缓存桶 (OSS / COS / R2 / MinIO)\n7~30天生命周期自动过期 + 独立自定义域名 CDN"]
  end

  subgraph Edge["边缘工作节点 (主动外连 NATS，天然穿透 NAT)"]
    SDGB["Go sdgb-worker 集群\n101 (Recoverable, 多拨/重拨Hook) + Azure (Stable)\n主动 Pull 微批 + 边缘 Hash 比对 + zstd"]
    DXNET["Go dxnet-worker 集群\nServer 1/2 (2GB) + 101 + Azure\nHTTP Cookie 爬取 + :2222 OAuth 代理"]
    REN_EDGE["Edge render-worker (101 主渲染)\nNode + Skia/Sharp, 订阅 render.edge\n直传 S3 桶，RPC 仅回 60B objectKey"]
  end

  FE <-- "HTTP + SSE + Zod/ts-rest (ETag/304)" --> API
  FE <-- "直接拉取成品图 (不经 Server 5 5Mbps)" --> S3
  OPS <-- "HTTP (极简 Ops 接口)" --> API

  API <--> REDIS
  API <--> PG
  API <== "Interactive & Render RPC" ==> NATS

  SCH <--> REDIS
  SCH <--> PG
  SCH <== "Probe Pull/Report & 异步任务" ==> NATS

  REN_FB <== "NATS render.fallback" ==> NATS
  REN_FB -- "S3 PutObject" --> S3

  SDGB <== "TLS + Protobuf (zstd)" ==> NATS
  DXNET <== "TLS + Protobuf" ==> NATS
  REN_EDGE <== "TLS NATS render.edge\n(入 20KB JSON / 出 60B key)" ==> NATS
  REN_EDGE -- "S3 PutObject (直传成品图)" --> S3

  API -. "Metrics + 结构化日志" .-> DASH
  SCH -. "Metrics + 导出/探活日志" .-> DASH
  SDGB -. "失败样本 / 节点指标" .-> DASH
  DXNET -. "抓取指标 / 异常日志" .-> DASH
```

---

## 三、语言边界决策：为什么是「控制面 TS + 边缘代理 Go」？

### 3.1 为什么 `backend` 坚决保留 TypeScript（不切 Go）
- **实测算力远未触顶**：Server 5 双副本 Node 进程实测 CPU 仅 `3.15% + 0.27%`（4 核占比 <1%）、内存 `309 MiB + 291 MiB`，真实用户请求 **`0.22 req/s`**（~1.9 万/天）。即使增长 50 倍，Node 依然轻松承接。
- **全栈类型共享红利巨大**：`shared/` 中 95% 的文件服务于 `frontend` / `backend`（Zod 契约、OpenAPI、`b50.ts` Rating 计算、前端筛选逻辑），保留 TS 可维持“改一处全栈编译期报错”的迭代速度。
- **重度依赖 Node 生态原生绑定**：`best50` / `stats-card` 渲染依赖 `@napi-rs/canvas`（Skia Rust 绑定）+ `sharp`（libvips），在 Node 中性能已接近原生且排版灵活；Go 生态缺少无 CGO 痛点的同级 2D Canvas 排版库。

### 3.2 为什么 `sdgb-worker` + `dxnet-worker` 统一采用 Go
- **硬件与发版痛点一刀解决**：
  - Server 1（腾讯云）与 Server 2（阿里云）仅 **2C 2GB RAM**，101 节点受家宽出口影响每次 `docker compose build` 必须走代理拉 npm；
  - Go 交叉编译出 **~12 MB 静态二进制**，常驻内存 **15~30 MB**，4 台主机并行推包 **5 秒完成发版**，且可随时向 256 MB 廉价小盒子/软路由水平铺量。
- **直击网络抖动与代理刚需**：
  - `sdgb_jobs` **83.5%** 失败为 `network_error`，DXNet 7d 上游 P95 达 `35.7s`（超时 2.2 万次）；
  - Go 标准库原生提供 `net/http.Transport`、`net/http/cookiejar`、`httputil.ReverseProxy`（接管 DXNet `:2222` OAuth 代理）、`context` 全链路 Socket 超时取消、`x/time/rate` 令牌桶及 `sub.Drain()` 优雅排空；
  - `net.Dialer.LocalAddr` 支持在多拨宽带机器上**单进程原生绑定 N 个源 IP 出口**。
- **两类边缘 Worker 共享同一套基础设施**：同语言 + 同 NATS 总线 + 同 Protobuf 契约 + 同限流/熔断/日志/退出框架，边缘层极度整洁。

---

## 四、跨语言契约治理：`shared/` (95% Zod) + `proto/` (5% Protobuf)

### 4.1 职责切分原则
1. **对外 HTTP 层（95% 契约）保持纯 TS + Zod**：`shared/src/` 里的 `auth`、`users`、`sync`、`music`、`ocr`、`score-export`、`stats-card`、`b50.ts` 等全部原样保留，Go 侧完全不可见。
2. **对内 RPC 层（5% 契约）收口为 2 个 `.proto` 文件**：
   - `proto/sdgb/v1/sdgb.proto`：5 个机台动作 + `ProbePull` / `ProbeReport`；
   - `proto/dxnet/v1/dxnet.proto`：加好友 / 同意好友 / 拉好友列表 / 抓分（原始谱面与 Profile 结构）+ OAuth 代理二维码/状态操作。
3. **业务逻辑零双写铁律**：
   - 评分计算（`b50.ts`）、成绩合并 diff、用户态判断全留在 TS；
   - Go Worker 只做“协议/页面请求 → 返回结构化原始数据”；
   - `rivalHash` 由 Go Worker 计算并回传，Backend 仅将其作为不透明字符串存储与回传，Backend 无需实现第二套 Hash 算法。

### 4.2 工具链与私有仓库隔离
- **代码生成**：统一用 **`buf`**（`buf generate`）生成两套强类型产物：
  - Go：`gen/go/.../*.pb.go`（标准 `google.golang.org/protobuf`）；
  - TS：`shared/src/gen/.../*_pb.ts`（**`@bufbuild/protobuf` / protobuf-es v2**，纯 ESM、强类型、原生二进制编解码）。
- **CI 防漂移与滚动兼容护栏**：PR 必跑 `buf breaking`（禁止破坏字段编号与线上传输兼容性，保证 Backend/Worker 滚动发版零事故）+ `buf generate` 干净检查。
- **私有仓库解耦**：主仓库只保留不含任何协议密钥的抽象 `sdgb.proto`（与生成后的 `gen/go`），私有仓库 `bakapiano/maimai-score-hub-sdgb-worker` 直接引用生成的 Go 类型包，协议机密零外泄。

---

## 五、Server 5 进程解耦：API / Scheduler / Render 三故障域隔离

将原先全塞在 2 个 `backend` 副本里的混合负载，按**零代码重复、故障域硬隔离**的原则拆成 3 个职责单一的进程角色：

### 5.1 `backend-api` ×2 与 `backend-scheduler` ×1（同代码库双启动入口）
不拆独立微服务仓库、也不换 Go（成绩合并、Rating、`prober-export` 业务规则全与 `backend` 强耦合），直接**复用同一份 `backend` 镜像，仅拆分两个启动入口**：

| 容器 | 副本与入口 | 承担职责 | 核心收益 |
| :--- | :--- | :--- | :--- |
| **`backend-api`** | 2 副本，`node dist/api.js` | 只承接用户 HTTP / SSE + 发起低延迟 Interactive RPC（扫码、手动同步） | 零 `@Cron`、零后台重循环、零 Canvas；Event Loop 恒定 `<5ms`，`stop_grace_period: 10s` 秒滚无痛切流 |
| **`backend-scheduler`** | 1 副本（单例），`node dist/scheduler.js` | 统一承载 `auto-update` 调度（处理 NATS `sdgb.probe.pull/report`）、`prober-export` 外部导出、`music/alias/cover` 定时同步、超时会话兜底清理 | **天然单例**，砍掉绝大部分双副本选主锁与 lease 续期代码；`stop_grace_period: 120s` 从容排空在途任务，重启空窗 3 秒对用户零感知（Go Worker 调 `probe.pull/report` 自动退避重试，停机前 `sub.Drain()` 零丢单） |

### 5.2 远端/边缘渲染（`render-worker`）+ NATS RPC + Server 5 限额兜底

- **解决什么问题**：
  1. **绝不卡死主机器（Server 5）**：`@napi-rs/canvas`（Skia）同步绘制大长图会阻塞主线程 200ms~1.5s，且高并发原生 C++ 位图尖峰容易抢满 CPU 或触发主机 Swap 抖动连坐 PG / Redis / API；
  2. **彻底卸掉 Server 5 `5 Mbps` 出口带宽**：高清 Best50 / 全版本查分图单张 `500 KB ~ 3 MB`，走边缘渲染直传对象存储 + CDN，Server 5 一字节图片流量都不沾；
  3. **主 Backend 极度轻量化**：Backend 镜像彻底删掉中文字体、Skia 和 `sharp`。

- **完整执行链路（绝不通过 NATS 回传 2MB 图片二进制）**：
  1. `backend-api` 查 PG/Redis 拼好纯 JSON ViewModel，计算内容键 `objectKey = renders/<type>/<hash>.webp`（按 `friendCode + scoreVersion + type + style` 命中缓存则直接返回 CDN URL，**0 次渲染**）；
  2. 未命中时，经 NATS 发 ~20 KB JSON 请求 **`render.edge`**（由 101 边缘节点订阅，不连任何数据库）；
  3. 101 `render-worker` 渲染出 PNG/WebP（本地缓存曲绘与字体，缺失封面自动按需回源拉取缓存），**直接 `PutObject` 上传到标准 S3 兼容缓存桶**，再经 NATS 仅回传 **~60 字节的 `{ objectKey }`**；
  4. `backend-api` 用环境变量 `PUBLIC_ASSET_BASE_URL + objectKey` 拼出独立自定义域名链接返回/302 给前端。

- **101 重拨断网时的自动兜底 + Server 5 主机级防卡死**：
  - 101 因 `sdgb` 熔断或 04:00 定时重拨离线期间，NATS 0ms 返回 `503 NO_RESPONDERS`，`backend-api` 自动切到 **`render.fallback`**（Server 5 本机常驻的兜底容器）；
  - Server 5 兜底容器通过 Docker cgroups 物理锁死四重围栏，**杜绝任何情况下拖死主机器**：
    ```yaml
    cpus: '1.0'            # 最多只准吃 1 核，永远留 3 核给 PG / Redis / API
    mem_limit: 512m        # 内存硬顶，超限只杀自己
    memswap_limit: 512m    # 关键：禁止吃 Swap，彻底杜绝主机 IO 卡死
    ```
    外加进程内 `maxConcurrency = 2` 排队限流。

- **零云厂商绑定设计（随时切换阿里云 / 腾讯云 / Cloudflare R2 / MinIO）**：
  - 上传统一走**标准 S3 API**（仅认 `S3_ENDPOINT` / `S3_BUCKET` / `S3_ACCESS_KEY` / `S3_SECRET_KEY`，绝不引入厂商专属 SDK）；
  - RPC 与数据库只传相对 `objectKey`，对外 URL 由 `PUBLIC_ASSET_BASE_URL`（自有子域名）拼装，换 CDN 只需改一条 DNS CNAME；
  - 渲染成品桶配置 **7~30 天生命周期自动过期**（本质是可再生缓存，切桶甚至无需迁移历史文件）；
  - 存储抽象为极薄 `AssetStore` 接口，本地开发/早期过渡可切 `LocalDiskStore`，上线外迁无缝切 `S3Store`。

### 5.3 Server 5（4C8G）全容器内存上限预算

| 容器 | 副本 | 建议 `mem_limit` | 职责 |
| :--- | :---: | :---: | :--- |
| `postgres` | 1 | `2.5g` | 唯一事实源（`shared_buffers=1.5g`） |
| `backend-api` | 2 | `512m` ×2 | 纯用户 HTTP / SSE 与 Interactive/Render RPC |
| `backend-scheduler` | 1 | `768m` | 后台调度、导出、曲库与封面同步 |
| `render-fallback` | 1 | `512m`（`cpus: 1.0` / `0 Swap`） | 仅 101 离线时兜底出图（平时 0 负载） |
| `redis` | 1 | `640m` | 热层 ZSET / 锁 / 读缓存（仅 `127.0.0.1`） |
| `nats` | 1 | `128m` | 边缘代理 & 渲染 RPC 总线（实占 ~20 MB） |
| `nginx` | 1 | `128m` | 静态托管 / TLS / Brotli / 限流 |
| **合计上限** | — | **~5.7 GiB / 7.5 GiB** | 留足 ~1.8 GiB 给 OS Page Cache 与缓冲 |

---

## 六、砍掉 Admin 统计看板带来的架构级减负

决定**移除 Admin Portal 内所有统计看板（迁移至独立可观测看板），Admin 仅保留极简运维工具（如 DXNet 获取二维码、Bot 管控、维护开关）**后，全站数据库和代码复杂度会直接下降一个台阶：

1. **线上 >90% 的数据库慢查询自然消失**：
   - 2026-12-05 实测最近 1 万行慢查询日志中，`sdgb_jobs` `COUNT_SCAN`（155 次，最高 575ms）、`prober_export_jobs` 批量扫（53 次，415ms）、`jobs` `COUNT_SCAN`（19 次，208ms）、`auto_update_tasks` 聚合（6 次，695ms）全部由管理大盘与队列统计聚合引发。
2. **OLTP 数据库彻底纯净化（每天少写 ~60 万条短命日志）**：
   - `sdgb_jobs[probe]`（**289,399 条/天**）与 `auto_update_tasks[probe]`（**~295,000 条/天**）原先留库 1~3 天很大程度是为了给 Admin 页面查列表和算成功率；
   - 看板外迁后，**这两类后台探活流水 100% 不再落任何业务数据库**（也不必再建 `UNLOGGED` 折中表），执行指标直接进 Metrics，失败样本（~2,100 条/天）进结构化日志系统。
3. **大幅删减后端与前端维护代码**：
   - 可整体退场 `AdminJobMetricsService`、`AutoUpdateMetricsService`、`SdgbJobAdminQueryService` 等数百行复杂聚合代码，以及 Admin 前端全套统计页面；
   - Admin 收敛为极轻的 **Ops 工具页**（仅保留 DXNet Bot 登录取二维码、Bot 好友清理/状态查看、手动路由/维护控制等极少量人工操作）。

---

## 七、核心数据层与通信层收敛设计

### 7.1 为什么是「PostgreSQL + Redis」而非 MongoDB 或 MySQL 8？

- **相比 MongoDB**：解决 4 大结构性天花板——① 跨表 ACID 事务（消灭 `syncs.__v` 8 次 CAS + `score_changes` `bestEffort` 漂移）；② `score_changes`（890 万行、月增 180 万、1 年后索引奔 ~3 GB）的原生按月分区治理；③ 规范化行级 `user_scores`（1,385 万行，单谱面更新消除 35x~300x 整文档写放大，并原生解锁单曲榜/百分位/好友对比）；④ 任务表 Partial Index + `DROP PARTITION` 彻底消除 67%~94% TTL 碎片。
- **相比 MySQL 8 (InnoDB)**：在搭配 Redis 接管高频状态翻转与单人全量成绩缓存后，MySQL 原地更新和聚簇索引的两大优势被抹平，而 PG 的 **`UPDATE ... RETURNING`**（1:1 平替代码里 34 处 `findOneAndUpdate`，MySQL 8 不支持）、**原生 Partial Index**（MySQL 无原生支持）、**分区表支持外键 + `DETACH CONCURRENTLY` + BRIN**、**`JSONB`/`TEXT[]`/`TIMESTAMPTZ`/`pg_trgm` 别名模糊搜索** 与 **事务性 DDL** 全面占优。

### 7.2 存储三层落位（Server 5 4C8G 极度从容）

| 层级 | 组件 | 承载内容 | 预期资源占用 |
| :--- | :--- | :--- | :--- |
| **热层** | **Redis 7**（现仅用 `26.3 MB / 512 MB`） | 1) 双优先级探活 `ZSET`（`playing`/`normal`）+ Lua 60s 租约；<br>2) `auto_update` / `prober_export` 易变调度计时器与分布式锁；<br>3) `sync:scores:{friendCode}` 单人全量成绩读缓存（按 `score_version` 失效 + `ETag/304`；注意与 `noeviction` 队列/锁做容量或实例隔离） | ~120~180 MB RAM |
| **温层（唯一事实源）** | **PostgreSQL 16/17** | 1) 核心小表：`users`、`auth_sessions`、`passkey_credentials`、`musics`、`music_aliases`（<30 MB 常驻内存）；<br>2) `user_scores`（1,385 万行，PK `(friend_code, music_id, chart_index)`，整型 `score`）；<br>3) `score_changes`（按月分区，热月索引 ~120 MB，历史月 `VACUUM FREEZE` 只读）；<br>4) 轻量任务/会话表：`jobs`（3k/天，无 88KB `result`）、`prober_export_jobs`（9k/天）、`sdgb_score_sync_sessions`（113/天）、`sdgb_maintenance_runs`——统一按周分区 + `WHERE status IN ('queued','processing')` Partial Index | 盘 ~2.5~3.0 GB；`shared_buffers` 1.5 GB，容器上限 2.5 GiB；**总写 QPS 从 109/s 降至个位数** |
| **通信总线** | **NATS Core** | `sdgb.interactive.<class>.*`、`sdgb.worker.<workerId>.*`、`sdgb.probe.pull/report`、`dxnet.*`、`render.edge` / `render.fallback`（TLS + 最小权限 ACL + 4~8 MB `max_payload`） | ~20 MB RAM，零磁盘持久化 |
| **冷层 & 看板** | **可观测栈 + 文件存储** | 全站 QPS/成功率/延迟/失败样本看板（替代原 Admin 统计）；`stats_card` 图片与调试包落本地文件/Artifact | 独立旁路，不抢 OLTP 缓存 |

### 7.3 关键自愈原则（保证 Redis 与 NATS 零持久化也不丢业务真相）
- **Redis 只放可重建状态**：`last_rival_hash`、`pending_full_update_at`、`prober_export_states.last_success_version` 等低频事实水位（合计 <0.3 writes/s）全部留在 PG；即使 Redis 极端清空，调度器从 PG 拉出 5,006 名开启自动更新的用户按 jitter 铺回 `ZSET`，导出 reconciler 对比版本差自动补导，**零错账、零漏更新**。
- **探活分发天然背压与无限水平扩展**：Worker 按自身 QPS 节奏经 `sdgb.probe.pull` 主动拉微批（5~10 个），本地比对 Hash 后经 `sdgb.probe.report` 带 ACK 回报（95% 仅回 20B `{ unchanged: true }`）；过载时优先保 `playing` 高优 `ZSET`，自动拉长冷用户周期；加新 Go Worker 节点连上 NATS 即插即用。

---

## 八、配套高 ROI 工程与运维改进清单

除上述核心架构升级外，结合 2026-12-05 实测与代码现状，以下 8 项配套改进具备极高投入产出比：

1. **【紧急运维】确认 Server 2 续费或提前迁移隧道**：按 `AGENTS.md` 记录，阿里云 Server 2（`106.14.237.126`）将于 **`2026-12-09 00:00:00`** 到期；其上挂有 101 的反向 SSH 隧道（`:2201` / GH Actions 部署入口）、本地部署跳板与 DXNet Bot 2，需立刻核验续费或迁移。
2. **补齐异地灾备**：Server 5 每日 `03:30` 本地备份目前与主库共处同一块 60GB 云盘；在备份脚本末尾增加异步上传至腾讯云 COS / 阿里云 OSS（14~30 天生命周期），彻底消除单盘归零风险。
3. **全容器 `mem_limit` + Docker 日志轮转 + 公网收敛**：当前 `backend` ×2、`redis`、`nginx` 均无 `mem_limit` 且未配日志轮转（根盘已用 65%）；Worker 切至 NATS TLS 后立刻将 Redis `:6379` 收敛为只监听 `127.0.0.1`，并在生产关闭 `/api/v1/swagger`、给 `/api/v1/auth/*` 补 Nginx `limit_req`。
4. **查分器导出改“差量上传” + 失败分类治理**：历史实测导出失败率达 **20.8%**（落雪成功率仅 76.5%）。结合 `score_changes` / `updated_at` 改为仅差量上传本次变动的谱面；区分“Token 失效（停重试 + 前端直导修改）”与“上游 5xx/429（指数退避自动重试）”。
5. **`prober_export_states` 改事件驱动**：消除目前 **33.9 ops/s** 的定时扫表——成绩事务提交后直接将 `friendCode` 入队待导出，定时对账降频至 10 分钟兜底（写/扫降至 ~0.1 ops/s）。
6. **清理剩余高频无效写与阻塞调用**：`AuthGuard` 写 `lastActiveAt` 改为 Redis `SET NX EX 300` 5 分钟节流（砍 >95% 用户表写）；清完残余阻塞式 `REDIS KEYS`。
7. **前端同步进度改 SSE 推送**：利用后端现有 Redis Pub/Sub / NATS，通过轻量化 SSE 实时推送同步与导出阶段，替代前端 2 秒轮询。
8. **DXNet Cookie 过期告警闭环 + 机台绑定前置校验**：Go `dxnet-worker` 增加定时静默保活探测，Cookie 失效主动 Webhook 推送直链跳到极简 Ops 取码页；前端在机台扫码前做格式/时效校验，压低当前 33.3% 机台绑定失败率。

---

## 九、建议演进路线（分阶段、每步独立可交付）

| 阶段 | 核心内容 | 立即可见的收益 |
| :--- | :--- | :--- |
| **Phase 0：止血、容器围栏与砍看板** | 1) 确认 Server 2 续费 + 备份同步 COS/OSS + 全容器 `mem_limit`/日志轮转；<br>2) 迁完可观测看板后直接下线 Admin 统计页与重聚合接口；<br>3) `auto_update` / `prober_export` 高频计时器迁入 Redis、`lastActiveAt` 节流 | 消除容灾/OOM 隐患，立刻消灭 >90% 慢查与 70%+ 无效写库 |
| **Phase 1：Server 5 进程解耦（双入口 + 渲染分离）** | 1) `backend` 同镜像拆 `backend-api ×2` 与 `backend-scheduler ×1`；<br>2) 抽离无状态 `render-service`（抽好 `AssetStore` 抽象，先在 Server 5 以 `cpus: 1.0 / 512m / 0 Swap` 容器运行）；<br>3) 补齐同步进度 SSE 推送 | 彻底消除主线程冻结、主机卡死与选主锁复杂性，API 10s 无感秒滚 |
| **Phase 2：上线 NATS + Go `sdgb-worker` + 101 边缘渲染** | 1) Server 5 部署 `nats-server`（TLS + ACL）；<br>2) 建 `proto/sdgb/v1/sdgb.proto` + `buf` CI，Go 重写 `sdgb-worker`（边缘 Hash 比对 + 主动 Pull + `NO_RESPONDERS` 自动切备）；<br>3) 101 部署边缘 `render-worker` 订阅 `render.edge` 并直传 S3 兼容缓存桶，Server 5 渲染容器退居 `render.fallback` | 主库每天少写 29 万行、少读 110 万次、砍掉 80% 后端 HTTP 与 95% 公网探活流量；同时彻底释放 Server 5 渲染算力与 5Mbps 图片带宽 |
| **Phase 3：MongoDB → PostgreSQL 迁移** | 1) Server 5 起 PG 16/17，建 `users` / `musics` / `user_scores` / 月分区 `score_changes` / 周分区轻量任务表；<br>2) 历史回填 + 影子双写对账 → 切单事务提交 → 落地查分器差量上传 → 下线 MongoDB | 拿到跨表 ACID、消除 35x~300x 写放大与 TTL 碎片、解锁全服单曲榜/百分位等新能力 |
| **Phase 4：Go 重写 `dxnet-worker` + 关闭公网 Redis** | 建 `proto/dxnet/v1/dxnet.proto`，Go 重写 DXNet 爬虫与 `:2222` OAuth 代理接入 NATS；极简 Ops 页对接取二维码与 Cookie 失效告警；Redis `:6379` 仅绑 `127.0.0.1` | Server 1/2（2GB）减负、4 节点 5 秒单二进制发版、公网攻击面彻底收敛 |
