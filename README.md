# Shopify 每日新增真实独立站监控（零成本邮件日报版）

本工具基于 **GitHub Actions 免费额度 + 公开每日新注册域名源（NRD）+ DNS/HTTP 自动化验真**，每天北京时间 **09:00** 自动扫描新增独立域名，筛选出**真实运营的 Shopify 自定义域名独立站**，并发送 HTML 日报邮件（附带 Excel 可直接打开的 UTF-8-SIG CSV）。

---

## 一、核心原理与过滤规则

1. **只看独立域名**：
   - 自动剔除 `*.myshopify.com`、`shopify.com`、`wordpress.com`、`wixsite.com`、`myshoplaza.com`、`myshopline.com` 等免费子域。
   - 若访问首页最终跳转回 `*.myshopify.com`，也会直接排除。
2. **双源互补拉取**：
   - **WhoisDS** 每日免费新注册域名压缩包
   - **WhoisFreaks** GitHub 免费每日新注册域名 CSV
3. **DNS 极速初筛**：
   - 优先使用开源工具 `dnsx`（未安装时自动回退到 `dnspython`）并发探测根域名 `A` 记录（Shopify IP 段 `23.227.32.0/19`）和 `www.` 的 `CNAME` 记录（`*.myshopify.com` / `*.shopify.com`）。
4. **真实度验真与打分（0–100 分）**：
   - 排除非 HTTP 200 及 `/password` 密码锁定页；
   - 校验 Shopify 响应头或页面指纹；
   - 读取 `/products.json?limit=20`（若受限则回退读取 `/sitemap_products_1.xml`），自动过滤掉 `Snowboard`、`Example T-Shirt` 等默认测试商品；
   - 检测商业追踪像素：**Meta、Google、TikTok、Klaviyo、Pinterest、Snap**；
   - 检测合规政策页（退款/隐私/条款/物流）和自定义域名邮箱；
   - 综合打分（商品数、有图商品、像素数、政策页、域名邮箱、非模板标题）。
5. **零成本站点分析与点评**：
   - 自动提取并归类 **主营品类 / 主营产品**（覆盖英语、法语、西语、德语、希伯来语、阿语等多语言关键词）；
   - 按 **硬证据（JSON-LD / 联系政策页 / 页脚地址与区号）→ 域名国别后缀 → 币种与语言推测** 三级优先级识别 **品牌国家**；
   - 结合币种、语言及配送/多地区信息判断 **面向市场**，并生成一句话中文 **综合点评**（如已配置 `LLM_API_KEY`，还可选用大模型精炼）。
6. **SQLite 持久化 + 不重复推送 + 自动复检未上线新站**：
   - 每日验真通过的独立站及运行统计自动写入 **`data/shopify_stores.db`**（使用 `DELETE` 日志模式，无 `.db-wal`/`.db-shm` 临时文件），首次运行时会自动从 `output/shopify_stores_*.csv` 回填历史记录；
   - 只有**验真通过**的域名会写入去重记录（`data/seen_domains.txt` 与 SQLite `stores` 表联合去重）；
   - 刚注册还在密码页阶段的新域名**不会**写入去重列表，配合 `LOOKBACK_DAYS=1,2,3,7` 会在后续几天自动复检，一旦上线即刻推送。

---

## 二、5 分钟零成本部署（GitHub Actions）

### 第 1 步：创建私有仓库并上传代码
1. 登录 GitHub，点击 **New repository**，创建一个**Private（私有）**仓库（如 `shopify-daily-monitor`）。
2. 将本目录（`shopify-daily-monitor`）下的所有文件推送或上传到仓库（注意确保包含隐藏目录 `.github/workflows/daily-monitor.yml`）：
   ```bash
   cd shopify-daily-monitor
   git init
   git add .
   git commit -m "init shopify daily monitor"
   git branch -M main
   git remote add origin https://github.com/你的用户名/shopify-daily-monitor.git
   git push -u origin main
   ```

### 第 2 步：配置邮件 Secrets（推荐 Resend，也兼容 SMTP）

打开仓库 → **Settings** → **Secrets and variables** → **Actions** → **New repository secret**：

#### 方式 A：使用 Resend API（推荐，无需 SMTP 授权码）
| Secret 名称 | 说明 | 示例 |
| --- | --- | --- |
| `RESEND_API_KEY` | Resend API Key（`re_` 开头） | `re_xxxxxxxxxxxx` |
| `EMAIL_TO` | 收件邮箱（多个用英文逗号分隔） | `me@example.com` |
| `RESEND_FROM` | （可选）发件人地址，默认 `Shopify Monitor <onboarding@resend.dev>` | `Monitor <report@yourdomain.com>` |

> 注意：Resend 默认发件地址 `onboarding@resend.dev` 仅支持发往你 **Resend 账号注册邮箱**；如需发往其他邮箱，需在 Resend 控制台验证自定义域名并配置 `RESEND_FROM`。

#### 方式 B：使用 SMTP 邮箱（未配置 `RESEND_API_KEY` 时自动启用）
| Secret 名称 | 说明 | 示例 |
| --- | --- | --- |
| `SMTP_HOST` | SMTP 服务器地址 | `smtp.qq.com` |
| `SMTP_PORT` | SMTP 端口 | `465` |
| `SMTP_USER` | 发件邮箱账号 | `123456@qq.com` |
| `SMTP_PASS` | **SMTP 授权码 / 应用专用密码**（非登录密码） | `abcdefghijklmnop` |
| `EMAIL_TO` | 收件邮箱（多个用英文逗号分隔） | `me@example.com` |

> 可选：SMTP 模式下如需指定不同的发件人显示地址，可额外添加 `EMAIL_FROM`。

### 第 3 步：手动测试运行
1. 打开仓库顶部 **Actions** 标签页。
2. 左侧选择 **Daily Shopify Independent Store Monitor**。
3. 点击右侧 **Run workflow** → **Run workflow**（可勾选 `dry_run` 仅生成 CSV 不发邮件先测试）。
4. 跑通后，每天北京时间 **09:00** 会自动运行并发送邮件日报（可在 `.github/workflows/daily-monitor.yml` 中修改 `cron` 调整时间）。

---

## 三、常见邮箱 SMTP 配置参考

| 邮箱 | `SMTP_HOST` | `SMTP_PORT` | 密码获取方式 |
| --- | --- | --- | --- |
| **QQ 邮箱** | `smtp.qq.com` | `465` | 网页版设置 → 账户 → POP3/IMAP/SMTP 服务 → 开启并生成 **授权码** |
| **163 邮箱** | `smtp.163.com` | `465` | 网页版设置 → POP3/SMTP/IMAP → 开启并获取 **客户端授权密码** |
| **Gmail** | `smtp.gmail.com` | `465` 或 `587` | 开启两步验证 → Google 账号安全 → 创建 **应用专用密码** |

---

## 四、可选调优参数

可在 GitHub 仓库的 **Settings → Secrets and variables → Actions → Variables** 中添加以下变量（或本地写入 `.env`）：

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `LOOKBACK_DAYS` | `1,2,3,7` | 回溯哪些天的 NRD 数据（UTC 日期偏移） |
| `MIN_PRODUCTS` | `3` | 最少真实商品数 |
| `MIN_SCORE` | `40` | 最低真实度评分（0–100） |
| `REQUIRE_PIXEL` | `false` | 设为 `true` 时只推送安装了广告/追踪像素的站点（更精准但数量更少） |
| `SEND_EMPTY_EMAIL` | `true` | 当日无新增时是否仍发送提醒邮件 |
| `HTTP_CONCURRENCY` | `20` | HTTP 验真并发数 |
| `DNS_CONCURRENCY` | `250` | DNS 探测并发数 |
| `MAX_CANDIDATES` | `0` | 最大 HTTP 验真候选域名数（`0` 表示不限制） |
| `LLM_API_KEY` | （空） | 可选 Secret：填入兼容 OpenAI 格式的 API Key 后，自动用大模型精炼点评（留空为 $0 内置规则点评） |
| `LLM_BASE_URL` | `https://api.openai.com/v1` | 可选：LLM 接口地址 |
| `LLM_MODEL` | `gpt-4o-mini` | 可选：LLM 模型名 |

---

## 五、SQLite 数据库结构与查询示例

每日结果自动持久化在 `data/shopify_stores.db`，包含两张表：

- **`stores`**：`discovered_date`、`discovered_at`、`domain`（唯一）、`url`、`title`、`description`、`category`、`product_summary`、`brand_country`、`target_market`、`commentary`、`language`、`currency`、`product_count`、`products_with_images`、`products_source`、`price_range`、`pixels`、`has_policy`、`has_domain_email`、`score`、`tier`、`sample_products`、`product_types`。
- **`daily_runs`**：`run_date`、`ran_at`、`lookback_days`、`scanned_count`、`dns_matched_count`、`verified_count`、`high_intent_count`。
- **`weekly_traffic_checks`**：`check_date`、`checked_at`、`domain`、`is_alive`、`http_status`、`tranco_rank`、`crux_rank`、`majestic_rank`、`majestic_ref_subnets`、`crux_api_hit`、`crux_origin`、`crux_phone_pct`、`crux_desktop_pct`、`crux_tablet_pct`、`crux_lcp_p75`、`traffic_tier`、`estimated_traffic`、`traffic_score`、`current_product_count`、`product_delta`、`latest_product_update`、`current_pixels`、`new_pixels`、`review_apps`、`notes`（`(check_date, domain)` 唯一）。

常用查询示例（可用 DB Browser for SQLite 或 `sqlite3` CLI 打开）：

```sql
-- 查询最近发现的高意向独立站（含点评）
SELECT discovered_date, domain, category, brand_country, target_market, score, commentary
FROM stores
WHERE score >= 70
ORDER BY discovered_date DESC, score DESC
LIMIT 20;

-- 按品类和国家统计分布
SELECT category, brand_country, COUNT(*) AS cnt
FROM stores
GROUP BY category, brand_country
ORDER BY cnt DESC;

-- 查询已进入全球流量榜、CrUX 真实访问库或活跃增长的独立站
SELECT check_date, domain, traffic_tier, estimated_traffic, crux_api_hit, crux_phone_pct, tranco_rank, traffic_score, notes
FROM weekly_traffic_checks
WHERE traffic_tier IN ('🚀 已上百万榜', '📈 真实起量(CrUX)', '🔥 投流/增长中')
ORDER BY check_date DESC, traffic_score DESC;
```

---

## 六、每周流量追踪报告（每周日北京时间 20:00）

仓库内置 `.github/workflows/weekly-traffic.yml` 与 `weekly_traffic.py`，**每周日 UTC 12:00（北京时间 20:00）** 自动评估 `data/shopify_stores.db` 中的全部独立站，并发送手机端自适应卡片周报 + CSV 附件：

- **3 个免费全球流量/热度榜单**（流式匹配，不占用大内存、无需 API Key）：
  - **Tranco Top 1M**：综合多源流量热度排名；
  - **Google CrUX Top Lists**：Chrome 真实用户访问量分桶（`1K`～`1M`）；
  - **Majestic Million**：独立外链子网数与权威度排名。
- **Chrome UX Report (CrUX) API 单域名检测（突破 Top 1M 限制）**：
  - 在 GitHub Secrets 配置免费的 `CRUX_API_KEY` 后，会额外逐站查询 Google 官方 CrUX API（覆盖约 **1500 万+** 真实 Chrome 访问域名，免费额度 150 次/分钟），并返回 **手机/电脑/平板真实访问占比** 与 LCP 性能指标。
- **实时活跃度与增长检测**：检查存活状态 / 密码锁定页、广告像素新增变化、评论插件（Judge.me / Loox / Yotpo / Okendo / Stamped / Trustpilot 等真实出单代理信号）、商品数量增减及最新上新日期。
- **五级分类**：`🚀 已上百万榜`、`📈 真实起量(CrUX)`、`🔥 投流/增长中`、`🟢 正常在线`、`⚪ 疑似停运`。
- **自动瘦身清理规则**：连续 **5 周**（时间跨度 ≥ 28 天，避免手动测试误删）均未进入全球流量榜/CrUX 真实访问库且每周活跃评分 **< 30** 的站点，会自动从 SQLite `stores` 与 `weekly_traffic_checks` 表剔除并 `VACUUM` 压缩；同时保留在 `data/seen_domains.txt` 中，防止后续每日监控重复收录（可通过环境变量 `PRUNE_CONSECUTIVE_WEEKS` / `PRUNE_MAX_SCORE` 调整）。

> 也可在 GitHub Actions → **Weekly Shopify Traffic Report** → **Run workflow** 手动触发（支持 `dry_run` 试跑）。

---

## 七、本地运行与测试

如果你本机已安装 Python 3.10+：

```bash
pip install -r requirements.txt
cp .env.example .env
# 编辑 .env 填入你的 SMTP 配置

# 试运行（不发邮件、不改 seen_domains.txt）
python monitor.py --dry-run

# 使用本地自定义域名列表测试（例如 ICANN CZDS 数据）
python monitor.py --input-file my_domains.txt --dry-run

# 正式运行并发邮件
python monitor.py

# 手动运行每周流量追踪（试运行）
python weekly_traffic.py --dry-run
```

---

## 八、说明与注意事项

- GitHub Actions 定时任务在高峰期可能存在几分钟到十几分钟的启动延迟，属于正常现象。
- WhoisDS 与 WhoisFreaks 属于免费公开数据源，覆盖量足够日常挖掘，但若需**全量无遗漏**的 `.com` / `.net` / `.shop` 等域名，可免费注册 [ICANN CZDS](https://czds.icann.org/) 申请 Zone File 权限，生成新增差集文件后通过 `--input-file` 传入 `monitor.py`。
