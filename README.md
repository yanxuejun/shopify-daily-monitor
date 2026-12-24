# Shopify 每日新增真实独立站监控（Cloudflare + GitHub Actions 混合架构版）

本项目采用 **零成本、零 429、无状态采集 + 云端存储编排** 的混合架构：
- **GitHub Actions（极简无状态采集器）**：复用仓库内 TypeScript 核心逻辑，利用 `dnsx` UDP 并发扫描每日新注册域名（NRD），并用 Runner IP 抓取 Shopify 首页与 `/products.json`，**不再向 Git 仓库提交 `.db` / `.csv` 文件**；
- **Cloudflare Workers + Workflows + D1 + R2（核心后端）**：负责历史数据持久化、去重查询、**三大全球流量榜流式比对**（Tranco Top 1M / Google CrUX / Majestic Million）、可选 CrUX API 单域真实访问检测、可选 LLM 点评精炼、低活站点自动瘦身清理、UTF-8-SIG CSV 归档与 Resend 邮件推送。

> 为何采用混合架构？线上实测发现 Cloudflare Workers 出口直接请求 Shopify 站点会被 Shopify 边缘（同样在 Cloudflare）普遍返回 `HTTP 429`，且 Workers 不支持原始 UDP（大规模 DoH 扫 7 万域名会触发限流）。拆出无状态采集器后，既保留了 D1/R2/Workflows 的云端优势，又彻底消除了 `429` 与 DNS 限流。

---

## 一、核心组件与分工

| 组件 | 运行位置 | 职责 |
| --- | --- | --- |
| **Worker API** | Cloudflare (`shopify-daily-monitor`) | `GET /health`、`/api/seen-domains`、`/api/ingest/daily`、`/api/weekly/targets`、`/api/ingest/weekly`、`/api/stores`、`/api/runs`、`/api/weekly`、`/api/reports/:type/:date` |
| **Weekly Workflow** | Cloudflare (`shopify-weekly-traffic-workflow`) | 流式匹配 Tranco ZIP / CrUX GZIP / Majestic CSV → 合并外部 probe → 可选 CrUX API 限速检测 → 写入 D1/R2 → 自动清理低活站 → Resend 周报 |
| **Daily Workflow** | Cloudflare (`shopify-daily-monitor-workflow`) | 保留为备选/小规模指定域名直测入口（支持 `inputDomains` + `dryRun`） |
| **D1 数据库** | Cloudflare (`shopify-daily-monitor-db`) | 存储 `stores`、`daily_runs`、`weekly_traffic_checks`、`seen_domains`（见 [migrations/0001_init.sql](migrations/0001_init.sql)） |
| **R2 存储桶** | Cloudflare (`shopify-daily-monitor-data`) | 存储日报/周报 UTF-8-SIG CSV（`reports/daily/`、`reports/weekly/`）及临时分片 `tmp/` |
| **Daily Collector** | GitHub Actions (`.github/workflows/daily-collector.yml`) | 由 Cloudflare Cron 每天北京时间 **09:00**（`0 1 * * *`）准点调用 `workflow_dispatch`：拉取 NRD（默认 `LOOKBACK_DAYS=1,3`、`MIN_SCORE=55`）→ `dnsx` UDP 初筛（18 解析器 / 根域 A 记录 / 500 并发）→ HTTP 验真打分 → `POST /api/ingest/daily` |
| **Weekly Collector** | GitHub Actions (`.github/workflows/weekly-collector.yml`) | 由 Cloudflare Cron 每周日北京时间 **20:00**（`0 12 * * SUN`）准点调用 `workflow_dispatch`：拉取目标站点 → **50 并发**实时探测存活/像素/评论插件/商品增量 → **精准 CrUX API 筛选**（仅存活 & 入库 ≥7 天 & 高价值站，上限 2500）→ `POST /api/ingest/weekly`（D1 SQL 下推清理连续 **3 周**无流量低分站） |

---

## 二、目录结构

```text
├── .github/workflows/
│   ├── daily-collector.yml       # 每日无状态采集 Workflow（不写回仓库）
│   └── weekly-collector.yml      # 每周无状态探测 Workflow（不写回仓库）
├── collector/
│   ├── tsconfig.json             # 采集器 Node 类型配置
│   ├── dnsx.ts                   # dnsx CLI 封装（无 dnsx 时回退 Node dns/promises）
│   ├── daily.ts                  # 每日采集入口（复用 src/lib/*）
│   └── weekly.ts                 # 每周探测入口（复用 src/lib/*）
├── migrations/0001_init.sql      # D1 表结构与索引
├── src/
│   ├── index.ts                  # Worker HTTP API 与 Workflow 导出
│   ├── types.ts                  # 共享类型与规则常量
│   ├── lib/                      # nrd/dns/verify/analyze/rankings/weekly/db/csv/email/html/utils
│   └── workflows/                # DailyMonitorWorkflow / WeeklyTrafficWorkflow
├── test/core.test.ts             # Vitest 单元测试
└── wrangler.jsonc                # Workers / Workflows / D1 / R2 配置
```

---

## 三、密钥配置清单

### 1. Cloudflare Workers Secrets（在项目目录执行）

```bash
# 必填：Resend 发信 API Key 与收件邮箱（多个用英文逗号分隔）
wrangler secret put RESEND_API_KEY
wrangler secret put EMAIL_TO

# 必填：保护 /api/* 与接收采集器回传的 Bearer Token（可自行生成一个长随机字符串）
wrangler secret put ADMIN_TOKEN

# 必填：用于由 Cloudflare Cron 准点触发 GitHub workflow_dispatch（注意 Token 有效期，到期需更新）
wrangler secret put GITHUB_TOKEN

# 可选：Google Chrome UX Report API Key（免费，突破 Top 1M 榜限制）
wrangler secret put CRUX_API_KEY

# 可选：自定义发件人地址（未验证域名时默认 onboarding@resend.dev，仅发往 Resend 注册邮箱）
wrangler secret put RESEND_FROM

# 可选：兼容 OpenAI 格式的大模型 API Key（精炼中文点评）
wrangler secret put LLM_API_KEY
```

### 2. GitHub Repository Secret（仅需 1 个！）

打开仓库 **Settings → Secrets and variables → Actions → New repository secret**：
- `ADMIN_TOKEN`：填入与 Cloudflare Workers **完全一致**的 `ADMIN_TOKEN`。

> 可选：如需自定义 Worker 地址，可在 GitHub Actions **Variables** 添加 `WORKER_URL`（默认 `https://shopify-daily-monitor.yanxuejun.workers.dev`）。

---

## 四、HTTP API 一览

### 公开端点
- `GET /health`：返回服务状态、运行模式（`hybrid`）、D1 各表行数及密钥配置布尔状态。

### 管理与采集端点（需 `Authorization: Bearer <ADMIN_TOKEN>`）
- `GET /api/seen-domains`：获取 D1 中全部已收录/去重域名。
- `POST /api/ingest/daily`：接收每日采集验真结果，执行可选 LLM 精炼、写入 R2 CSV、写入 D1 并发送 Resend 日报。
- `GET /api/weekly/targets?maxStores=0`：获取待周检独立站列表。
- `POST /api/ingest/weekly`：接收每周实时探测结果（`probes`），存入 R2 并启动 `WeeklyTrafficWorkflow`。
- `GET /api/workflows/:type/:id`：查询 `daily` / `weekly` Workflow 实例状态。
- `GET /api/stores?minScore=50&category=美妆护肤&country=美国&limit=50&offset=0`：查询独立站记录。
- `GET /api/runs?limit=30`：查询最近每日扫描运行统计。
- `GET /api/weekly?date=2026-12-21`：查询指定日期（默认最新一期）每周流量快照。
- `GET /api/reports/:type/:date`：从 R2 下载 `daily` 或 `weekly` CSV 报表。

---

## 五、本地开发、验证与 D1 查询

```bash
npm install
npm run typecheck
npm run typecheck:collector
npm test

# 部署 Cloudflare Worker
npm run deploy

# 本地运行采集器（试运行，需先设置 ADMIN_TOKEN）
WORKER_URL=https://shopify-daily-monitor.yanxuejun.workers.dev ADMIN_TOKEN=xxx DRY_RUN=true npm run collect:daily
WORKER_URL=https://shopify-daily-monitor.yanxuejun.workers.dev ADMIN_TOKEN=xxx DRY_RUN=true MAX_STORES=5 npm run collect:weekly

# 查询 D1 各表数据量
wrangler d1 execute shopify-daily-monitor-db --remote --command \
  "SELECT 'stores' AS tbl, COUNT(*) AS cnt FROM stores UNION ALL SELECT 'daily_runs', COUNT(*) FROM daily_runs UNION ALL SELECT 'weekly_traffic_checks', COUNT(*) FROM weekly_traffic_checks UNION ALL SELECT 'seen_domains', COUNT(*) FROM seen_domains;"
```
