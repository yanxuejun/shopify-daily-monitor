import type {
  DailyStats,
  PrevCheck,
  StoreRecord,
  StoreResult,
  TrafficResult,
} from "../types";
import { chunkArray, formatUtcTimestamp, log, normalizeHost, splitCsvList } from "./utils";

const D1_BATCH_SIZE = 50;
const D1_DELETE_IN_SIZE = 80;
const D1_SEEN_PAGE_SIZE = 10000;
const D1_STORE_PAGE_SIZE = 5000;

export async function loadSeenDomains(db: D1Database): Promise<Set<string>> {
  const seen = new Set<string>();
  for (const table of ["seen_domains", "stores"] as const) {
    let offset = 0;
    while (true) {
      const res = await db
        .prepare(`SELECT domain FROM ${table} LIMIT ? OFFSET ?`)
        .bind(D1_SEEN_PAGE_SIZE, offset)
        .all<{ domain: string }>();
      const rows = res.results ?? [];
      for (const row of rows) {
        const d = normalizeHost(row.domain);
        if (d) seen.add(d);
      }
      if (rows.length < D1_SEEN_PAGE_SIZE) break;
      offset += rows.length;
    }
  }
  return seen;
}

export async function appendSeenDomains(
  db: D1Database,
  domains: readonly string[]
): Promise<void> {
  const unique = [...new Set(domains.map((d) => normalizeHost(d)).filter(Boolean))];
  if (unique.length === 0) return;
  const now = formatUtcTimestamp();
  const stmts = unique.map((d) =>
    db
      .prepare("INSERT OR IGNORE INTO seen_domains (domain, added_at) VALUES (?, ?)")
      .bind(d, now)
  );
  for (const batch of chunkArray(stmts, D1_BATCH_SIZE)) {
    await db.batch(batch);
  }
}

export async function saveDailyResultsToDb(
  db: D1Database,
  dateStr: string,
  stores: readonly StoreResult[],
  stats: DailyStats,
  lookbackDays: readonly number[]
): Promise<number> {
  const nowIso = formatUtcTimestamp();
  let inserted = 0;

  if (stores.length > 0) {
    const stmts = stores.map((s) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO stores (
            discovered_date, discovered_at, domain, url, title, description,
            category, product_summary, brand_country, target_market, commentary,
            language, currency, product_count, products_with_images, products_source,
            price_range, pixels, has_policy, has_domain_email, score, tier,
            sample_products, product_types
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          dateStr,
          nowIso,
          s.domain,
          s.url,
          s.title,
          s.description,
          s.category,
          s.productSummary,
          s.brandCountry,
          s.targetMarket,
          s.commentary,
          s.language,
          s.currency,
          s.productCount,
          s.productsWithImages,
          s.productsSource,
          s.priceRange,
          s.pixels.join(", "),
          s.hasPolicy ? 1 : 0,
          s.hasDomainEmail ? 1 : 0,
          s.score,
          s.tier,
          s.sampleProducts.join(" | "),
          s.productTypes.join(", ")
        )
    );
    for (const batch of chunkArray(stmts, D1_BATCH_SIZE)) {
      const results = await db.batch(batch);
      for (const r of results) {
        if ((r.meta?.changes ?? 0) > 0) inserted++;
      }
    }
    await appendSeenDomains(
      db,
      stores.map((s) => s.domain)
    );
  }

  const highIntentCount = stores.filter(
    (s) => s.score >= 70 || (s.pixels.length > 0 && s.score >= 55)
  ).length;

  await db
    .prepare(
      `INSERT INTO daily_runs (
        run_date, ran_at, lookback_days, scanned_count,
        dns_matched_count, verified_count, high_intent_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      dateStr,
      nowIso,
      lookbackDays.join(","),
      stats.scanned,
      stats.dnsMatched,
      stores.length,
      highIntentCount
    )
    .run();

  log(`D1 已写入 ${inserted} 条新站点及本次运行记录`);
  return inserted;
}

export async function loadStoresAndPrevChecks(
  db: D1Database,
  todayDate: string,
  maxStores = 0
): Promise<{ stores: StoreRecord[]; prevMap: Record<string, PrevCheck> }> {
  const stores: StoreRecord[] = [];
  let storeOffset = 0;
  while (true) {
    const remaining = maxStores > 0 ? maxStores - stores.length : D1_STORE_PAGE_SIZE;
    if (remaining <= 0) break;
    const pageSize = Math.min(D1_STORE_PAGE_SIZE, remaining);
    const storeRows = await db
      .prepare(
        `SELECT domain, url, title, category, brand_country, target_market,
                product_count, price_range, pixels, discovered_date, score
         FROM stores
         ORDER BY score DESC, discovered_date DESC
         LIMIT ? OFFSET ?`
      )
      .bind(pageSize, storeOffset)
      .all<Record<string, unknown>>();
    const rows = storeRows.results ?? [];
    for (const row of rows) {
      const domain = normalizeHost(String(row.domain ?? ""));
      if (!domain) continue;
      stores.push({
        domain,
        url: String(row.url ?? `https://${domain}/`).trim(),
        title: String(row.title ?? domain).trim(),
        category: String(row.category ?? "综合百货").trim(),
        brandCountry: String(row.brand_country ?? "待确认").trim(),
        targetMarket: String(row.target_market ?? "待确认").trim(),
        initialProductCount: Number(row.product_count ?? 0),
        priceRange: String(row.price_range ?? "-").trim(),
        initialPixels: splitCsvList(row.pixels as string | null),
        discoveredDate: String(row.discovered_date ?? "").trim(),
        initialScore: Number(row.score ?? 0),
      });
    }
    if (rows.length < pageSize || (maxStores > 0 && stores.length >= maxStores)) break;
    storeOffset += rows.length;
  }

  const prevMap: Record<string, PrevCheck> = {};
  let prevOffset = 0;
  while (true) {
    const prevRows = await db
      .prepare(
        `SELECT w.domain, w.check_date, w.tranco_rank, w.crux_rank,
                w.majestic_rank, COALESCE(w.crux_api_hit, 0) AS crux_api_hit,
                w.current_product_count, w.current_pixels
         FROM weekly_traffic_checks w
         INNER JOIN (
           SELECT domain, MAX(check_date) AS max_date
           FROM weekly_traffic_checks
           WHERE check_date < ?
           GROUP BY domain
         ) latest
         ON w.domain = latest.domain AND w.check_date = latest.max_date
         ORDER BY w.domain ASC
         LIMIT ? OFFSET ?`
      )
      .bind(todayDate, D1_STORE_PAGE_SIZE, prevOffset)
      .all<Record<string, unknown>>();
    const rows = prevRows.results ?? [];
    for (const row of rows) {
      const d = normalizeHost(String(row.domain ?? ""));
      if (!d) continue;
      prevMap[d] = {
        checkDate: String(row.check_date ?? ""),
        trancoRank: row.tranco_rank !== null && row.tranco_rank !== undefined ? Number(row.tranco_rank) : null,
        cruxRank: row.crux_rank !== null && row.crux_rank !== undefined ? Number(row.crux_rank) : null,
        majesticRank:
          row.majestic_rank !== null && row.majestic_rank !== undefined
            ? Number(row.majestic_rank)
            : null,
        cruxApiHit: Number(row.crux_api_hit ?? 0) === 1,
        currentProductCount: Number(row.current_product_count ?? 0),
        currentPixels: splitCsvList(row.current_pixels as string | null),
      };
    }
    if (rows.length < D1_STORE_PAGE_SIZE) break;
    prevOffset += rows.length;
  }

  return { stores, prevMap };
}

export async function saveWeeklyResultsToDb(
  db: D1Database,
  checkDate: string,
  results: readonly TrafficResult[]
): Promise<void> {
  if (results.length === 0) return;
  const nowIso = formatUtcTimestamp();
  const stmts = results.map((r) =>
    db
      .prepare(
        `INSERT OR REPLACE INTO weekly_traffic_checks (
          check_date, checked_at, domain, is_alive, http_status,
          tranco_rank, crux_rank, majestic_rank, majestic_ref_subnets,
          crux_api_hit, crux_origin, crux_phone_pct, crux_desktop_pct,
          crux_tablet_pct, crux_lcp_p75,
          traffic_tier, estimated_traffic, traffic_score,
          current_product_count, product_delta, latest_product_update,
          current_pixels, new_pixels, review_apps, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        checkDate,
        nowIso,
        r.store.domain,
        r.isAlive ? 1 : 0,
        r.httpStatus,
        r.trancoRank,
        r.cruxRank,
        r.majesticRank,
        r.majesticRefSubnets,
        r.cruxApiHit ? 1 : 0,
        r.cruxOrigin,
        r.cruxPhonePct,
        r.cruxDesktopPct,
        r.cruxTabletPct,
        r.cruxLcpP75,
        r.trafficTier,
        r.estimatedTraffic,
        r.trafficScore,
        r.currentProductCount,
        r.productDelta,
        r.latestProductUpdate,
        r.currentPixels.join(", "),
        r.newPixels.join(", "),
        r.reviewApps.join(", "),
        r.notes
      )
  );
  for (const batch of chunkArray(stmts, D1_BATCH_SIZE)) {
    await db.batch(batch);
  }
  log(`D1 weekly_traffic_checks 已写入 ${results.length} 条本周快照`);
}

export async function findAndPruneStaleStores(
  db: D1Database,
  consecutiveWeeks: number,
  maxScore: number,
  dryRun: boolean
): Promise<string[]> {
  if (consecutiveWeeks <= 0) return [];

  const minSpan = Math.max(0, (consecutiveWeeks - 1) * 7);
  // 下推到 D1 SQLite 窗口函数筛选，避免把 80,000+ 行拉入 Worker 内存
  const staleRes = await db
    .prepare(
      `WITH ranked AS (
         SELECT
           w.domain,
           w.check_date,
           w.http_status,
           w.tranco_rank,
           w.crux_rank,
           w.majestic_rank,
           COALESCE(w.crux_api_hit, 0) AS crux_api_hit,
           COALESCE(w.traffic_score, 0) AS traffic_score,
           ROW_NUMBER() OVER (PARTITION BY w.domain ORDER BY w.check_date DESC) AS rn
         FROM weekly_traffic_checks w
         INNER JOIN stores s ON s.domain = w.domain
       )
       SELECT domain
       FROM ranked
       WHERE rn <= ?1
       GROUP BY domain
       HAVING COUNT(*) = ?1
         AND (julianday(MAX(check_date)) - julianday(MIN(check_date))) >= ?2
         AND SUM(CASE
           WHEN tranco_rank IS NOT NULL
             OR crux_rank IS NOT NULL
             OR majestic_rank IS NOT NULL
             OR crux_api_hit = 1
             OR traffic_score >= ?3
             OR COALESCE(http_status, 0) = 429
           THEN 1 ELSE 0 END) = 0
       ORDER BY domain ASC`
    )
    .bind(consecutiveWeeks, minSpan, maxScore)
    .all<{ domain: string }>();

  const pruned = (staleRes.results ?? [])
    .map((r) => String(r.domain ?? "").trim())
    .filter(Boolean);

  if (pruned.length === 0) {
    log(
      `自动清理检查完成 | 规则: 连续 ${consecutiveWeeks} 周(≥${minSpan}天)无流量且评分 < ${maxScore} | 剔除=0 个`
    );
    return [];
  }

  if (dryRun) {
    log(
      `[dry-run] 命中待剔除站点 ${pruned.length} 个（未实际删除）: ${pruned.slice(0, 20).join(", ")}`
    );
    return pruned;
  }

  // 先写入 seen_domains，避免后续每日监控重复收录
  await appendSeenDomains(db, pruned);

  const deleteStmts: D1PreparedStatement[] = [];
  for (const chunk of chunkArray(pruned, D1_DELETE_IN_SIZE)) {
    const placeholders = chunk.map(() => "?").join(", ");
    deleteStmts.push(
      db.prepare(`DELETE FROM stores WHERE domain IN (${placeholders})`).bind(...chunk)
    );
    deleteStmts.push(
      db
        .prepare(`DELETE FROM weekly_traffic_checks WHERE domain IN (${placeholders})`)
        .bind(...chunk)
    );
  }
  for (const batch of chunkArray(deleteStmts, D1_BATCH_SIZE)) {
    await db.batch(batch);
  }

  log(
    `已自动剔除 ${pruned.length} 个低活站点: ${pruned.slice(0, 20).join(", ")}${
      pruned.length > 20 ? " ..." : ""
    }`
  );
  return pruned;
}

export async function getHealthCounts(db: D1Database): Promise<{
  stores: number;
  seenDomains: number;
  dailyRuns: number;
  weeklyTrafficChecks: number;
}> {
  const [s, seen, dr, wt] = await db.batch<{ cnt: number }>([
    db.prepare("SELECT COUNT(*) AS cnt FROM stores"),
    db.prepare("SELECT COUNT(*) AS cnt FROM seen_domains"),
    db.prepare("SELECT COUNT(*) AS cnt FROM daily_runs"),
    db.prepare("SELECT COUNT(*) AS cnt FROM weekly_traffic_checks"),
  ]);
  return {
    stores: Number(s.results?.[0]?.cnt ?? 0),
    seenDomains: Number(seen.results?.[0]?.cnt ?? 0),
    dailyRuns: Number(dr.results?.[0]?.cnt ?? 0),
    weeklyTrafficChecks: Number(wt.results?.[0]?.cnt ?? 0),
  };
}
