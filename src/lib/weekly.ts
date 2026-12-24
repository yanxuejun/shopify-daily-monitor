import {
  DEFAULT_HEADERS,
  PIXEL_RULES,
  REVIEW_APP_RULES,
  TIER_ALIVE,
  TIER_CRUX_ACTIVE,
  TIER_DEAD,
  TIER_GROWING,
  TIER_PRIORITY,
  TIER_RANKED,
  type LiveStoreProbe,
  type PrevCheck,
  type StoreRecord,
  type TrafficResult,
} from "../types";
import type { MajesticMatch } from "./rankings";
import {
  detectMarkers,
  fetchShopifyWithRetry,
  fetchWithTimeout,
  formatRank,
  isDemoProduct,
  log,
  runWithConcurrency,
  sleep,
} from "./utils";

const CRUX_API_URL = "https://chromeuxreport.googleapis.com/v1/records:queryRecord";

export function classifyTrafficAndScore(
  res: TrafficResult,
  prev: PrevCheck | undefined
): TrafficResult {
  const rankCandidates = [res.trancoRank, res.cruxRank].filter(
    (r): r is number => r !== null && r !== undefined
  );
  const bestRank = rankCandidates.length > 0 ? Math.min(...rankCandidates) : null;
  const hasAnyRank =
    res.trancoRank !== null ||
    res.cruxRank !== null ||
    res.majesticRank !== null;

  if (hasAnyRank) {
    res.trafficTier = TIER_RANKED;
    if (bestRank !== null && bestRank <= 100_000) {
      res.estimatedTraffic = "高流量（预估月访客 10万+）";
    } else if (bestRank !== null && bestRank <= 500_000) {
      res.estimatedTraffic = "中高流量（预估月访客 3万–10万）";
    } else if (bestRank !== null && bestRank <= 1_000_000) {
      res.estimatedTraffic = "中等流量（预估月访客 1万–3万）";
    } else if (
      (bestRank !== null && bestRank <= 5_000_000) ||
      res.majesticRank !== null
    ) {
      res.estimatedTraffic = "起步流量（预估月访客 2千–1万）";
    } else {
      res.estimatedTraffic = "初期自然流量（预估月访客 数百–2千，已入 Chrome 榜）";
    }
  } else if (res.cruxApiHit) {
    res.trafficTier = TIER_CRUX_ACTIVE;
    res.estimatedTraffic = "真实起量（已入 Chrome 28天真实访问库，预估月访客数百–数千+）";
  } else if (
    res.isAlive &&
    (res.currentPixels.length > 0 ||
      res.reviewApps.length > 0 ||
      res.productDelta >= 3)
  ) {
    res.trafficTier = TIER_GROWING;
    res.estimatedTraffic = "未进全球榜（投流/活跃增长中）";
  } else if (res.isAlive) {
    res.trafficTier = TIER_ALIVE;
    res.estimatedTraffic = "未进全球榜（正常在线）";
  } else {
    res.trafficTier = TIER_DEAD;
    res.estimatedTraffic = "无（疑似停运/密码锁定）";
  }

  let score = 0;
  if (res.isAlive) score += 10;
  if (bestRank !== null) {
    if (bestRank <= 100_000) score += 65;
    else if (bestRank <= 500_000) score += 55;
    else if (bestRank <= 1_000_000) score += 45;
    else if (bestRank <= 5_000_000) score += 35;
    else score += 25;
  } else if (res.majesticRank !== null) {
    score += 30;
  } else if (res.cruxApiHit) {
    score += 30;
  }
  if (res.majesticRank !== null && res.majesticRefSubnets !== null) {
    if (res.majesticRefSubnets >= 20) score += 10;
    else if (res.majesticRefSubnets >= 5) score += 5;
  }
  if (res.currentPixels.length > 0) {
    score += res.currentPixels.length >= 2 ? 15 : 10;
  }
  if (res.reviewApps.length > 0) score += 10;
  if (res.productDelta >= 3) score += 5;
  res.trafficScore = Math.min(score, 100);

  const notes: string[] = [];
  if (prev) {
    const prevRanked =
      prev.trancoRank !== null ||
      prev.cruxRank !== null ||
      prev.majesticRank !== null;
    if (hasAnyRank && !prevRanked) {
      notes.push("本周新上百万榜");
    } else if (
      res.trancoRank !== null &&
      prev.trancoRank !== null &&
      res.trancoRank < prev.trancoRank
    ) {
      notes.push(`Tranco ↑${(prev.trancoRank - res.trancoRank).toLocaleString("en-US")}`);
    } else if (
      res.cruxRank !== null &&
      prev.cruxRank !== null &&
      res.cruxRank < prev.cruxRank
    ) {
      notes.push(`CrUX 升至 ${formatRank(res.cruxRank)}`);
    }
    if (res.cruxApiHit && !prev.cruxApiHit) {
      notes.push("本周首次进入Chrome真实访问库");
    }
    if (res.currentProductCount > prev.currentProductCount) {
      notes.push(`较上周商品 +${res.currentProductCount - prev.currentProductCount}`);
    }
  }
  if (res.cruxPhonePct !== null && res.cruxPhonePct >= 75.0) {
    notes.push("移动端流量占比高（偏社媒投流）");
  }
  if (res.newPixels.length > 0) {
    notes.push(`新装像素: ${res.newPixels.join("/")}`);
  }
  if (res.reviewApps.length > 0) {
    notes.push(`评论插件: ${res.reviewApps.slice(0, 2).join("/")}`);
  }
  if (res.productDelta > 0) {
    notes.push(`较收录时商品 +${res.productDelta}`);
  } else if (res.productDelta < 0) {
    notes.push(`较收录时商品 ${res.productDelta}`);
  }
  if (!res.isAlive && res.httpStatus === 429) {
    notes.push("触发 429 限流（暂不计入停运清理）");
  }
  res.notes = notes.join(" · ");
  return res;
}

export async function probeSingleStoreLive(
  store: StoreRecord,
  paceMs = 250
): Promise<LiveStoreProbe> {
  const probe: LiveStoreProbe = {
    domain: store.domain,
    finalHost: "",
    isAlive: false,
    httpStatus: 0,
    currentProductCount: store.initialProductCount,
    latestProductUpdate: "",
    currentPixels: [],
    newPixels: [],
    reviewApps: [],
  };

  let finalHost = store.domain;
  try {
    if (paceMs > 0) {
      await sleep(paceMs + Math.floor(Math.random() * 150));
    }
    const resp = await fetchShopifyWithRetry(
      store.url || `https://${store.domain}/`,
      { headers: DEFAULT_HEADERS, redirect: "follow" },
      15_000
    );
    probe.httpStatus = resp.status;
    const parsed = new URL(resp.url || `https://${store.domain}/`);
    const isPasswordPage = parsed.pathname.toLowerCase().includes("/password");
    if (resp.status === 200 && !isPasswordPage) {
      probe.isAlive = true;
      finalHost = parsed.hostname.toLowerCase().replace(/\.+$/, "") || store.domain;
      probe.finalHost = finalHost;
      const bodyLower = (await resp.text()).toLowerCase();
      probe.currentPixels = detectMarkers(bodyLower, PIXEL_RULES);
      const initSet = new Set(store.initialPixels.map((p) => p.toLowerCase()));
      probe.newPixels = probe.currentPixels.filter((p) => !initSet.has(p.toLowerCase()));
      probe.reviewApps = detectMarkers(bodyLower, REVIEW_APP_RULES);
    }
  } catch {
    probe.isAlive = false;
  }

  if (probe.isAlive) {
    try {
      const pResp = await fetchShopifyWithRetry(
        `https://${finalHost}/products.json?limit=20`,
        { headers: DEFAULT_HEADERS, redirect: "follow" },
        12_000
      );
      if (pResp.ok) {
        const data = (await pResp.json()) as { products?: unknown };
        if (data && Array.isArray(data.products)) {
          let validCount = 0;
          let latestDt = "";
          for (const item of data.products) {
            if (!item || typeof item !== "object") continue;
            const prod = item as Record<string, unknown>;
            const pTitle = String(prod.title ?? "").trim();
            if (isDemoProduct(pTitle)) continue;
            validCount++;
            for (const fieldName of ["updated_at", "created_at"]) {
              const rawDt = String(prod[fieldName] ?? "").slice(0, 10);
              if (/^\d{4}-\d{2}-\d{2}$/.test(rawDt) && rawDt > latestDt) {
                latestDt = rawDt;
              }
            }
          }
          probe.currentProductCount = validCount;
          probe.latestProductUpdate = latestDt;
        }
      }
    } catch {
      // ignore product refresh failure
    }
  }

  return probe;
}

export function buildTrafficResultFromProbe(
  store: StoreRecord,
  probe: LiveStoreProbe | undefined,
  trancoRank: number | null,
  cruxRank: number | null,
  majesticInfo: MajesticMatch | null,
  prev: PrevCheck | undefined
): TrafficResult {
  const isAlive = probe?.isAlive ?? false;
  const currentProductCount = probe?.currentProductCount ?? store.initialProductCount;
  const res: TrafficResult = {
    store,
    finalHost: probe?.finalHost ?? "",
    isAlive,
    httpStatus: probe?.httpStatus ?? 0,
    trancoRank,
    cruxRank,
    majesticRank: majesticInfo ? majesticInfo[0] : null,
    majesticRefSubnets: majesticInfo ? majesticInfo[1] : null,
    cruxApiHit: Boolean(probe?.cruxApiHit),
    cruxOrigin: probe?.cruxOrigin ?? "",
    cruxPhonePct: probe?.cruxPhonePct ?? null,
    cruxDesktopPct: probe?.cruxDesktopPct ?? null,
    cruxTabletPct: probe?.cruxTabletPct ?? null,
    cruxLcpP75: probe?.cruxLcpP75 ?? null,
    trafficTier: TIER_DEAD,
    estimatedTraffic: "无（疑似停运/密码锁定）",
    trafficScore: 0,
    currentProductCount,
    productDelta: isAlive ? currentProductCount - store.initialProductCount : 0,
    latestProductUpdate: probe?.latestProductUpdate ?? "",
    currentPixels: probe?.currentPixels ?? [],
    newPixels: probe?.newPixels ?? [],
    reviewApps: probe?.reviewApps ?? [],
    notes: "",
  };
  return classifyTrafficAndScore(res, prev);
}

export async function checkSingleStore(
  store: StoreRecord,
  trancoRank: number | null,
  cruxRank: number | null,
  majesticInfo: MajesticMatch | null,
  prev: PrevCheck | undefined
): Promise<TrafficResult> {
  const probe = await probeSingleStoreLive(store, 250);
  return buildTrafficResultFromProbe(
    store,
    probe,
    trancoRank,
    cruxRank,
    majesticInfo,
    prev
  );
}

export async function checkStoresBatch(
  stores: readonly StoreRecord[],
  trancoMatches: Record<string, number>,
  cruxMatches: Record<string, number>,
  majesticMatches: Record<string, MajesticMatch>,
  prevMap: Record<string, PrevCheck>,
  concurrency: number
): Promise<TrafficResult[]> {
  return runWithConcurrency(stores, concurrency, (store) =>
    checkSingleStore(
      store,
      trancoMatches[store.domain] ?? null,
      cruxMatches[store.domain] ?? null,
      majesticMatches[store.domain] ?? null,
      prevMap[store.domain]
    )
  );
}

export interface CruxBatchOutcome {
  results: TrafficResult[];
  aborted: boolean;
  hits: number;
  queried: number;
  errors: number;
}

export async function queryCruxApiBatch(
  results: TrafficResult[],
  apiKey: string
): Promise<CruxBatchOutcome> {
  const key = apiKey.trim();
  if (!key || results.length === 0) {
    return { results, aborted: false, hits: 0, queried: 0, errors: 0 };
  }

  const endpoint = `${CRUX_API_URL}?key=${encodeURIComponent(key)}`;
  let lastCall = 0;
  let aborted = false;
  let hits = 0;
  let queried = 0;
  let errors = 0;

  for (const r of results) {
    if (aborted) break;
    const primaryHost = (r.finalHost || r.store.domain).toLowerCase().replace(/\.+$/, "");
    const candidates = [`https://${primaryHost}`];
    if (!r.finalHost) {
      const altHost = primaryHost.startsWith("www.")
        ? primaryHost.slice(4)
        : `www.${primaryHost}`;
      if (altHost !== primaryHost) candidates.push(`https://${altHost}`);
    }

    for (const origin of candidates) {
      if (aborted) break;
      for (let attempt = 0; attempt < 2; attempt++) {
        const waitMs = 420 - (Date.now() - lastCall);
        if (waitMs > 0) await sleep(waitMs);
        lastCall = Date.now();

        let status = 0;
        let data: Record<string, unknown> | null = null;
        let errText = "";
        try {
          const resp = await fetchWithTimeout(
            endpoint,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                origin,
                metrics: ["form_factors", "largest_contentful_paint"],
              }),
            },
            15_000
          );
          status = resp.status;
          if (status === 200) {
            data = (await resp.json()) as Record<string, unknown>;
          } else if (status !== 404) {
            errText = (await resp.text()).slice(0, 300);
          }
        } catch (err) {
          errText = String(err).slice(0, 200);
        }

        queried++;
        if (status === 200 && data) {
          const record = (data.record ?? {}) as Record<string, unknown>;
          const metrics = (record.metrics ?? {}) as Record<string, unknown>;
          const ff = (metrics.form_factors ?? {}) as Record<string, unknown>;
          const fractions = (ff.fractions ?? {}) as Record<string, unknown>;
          r.cruxApiHit = true;
          r.cruxOrigin = origin;
          if (typeof fractions.phone === "number") {
            r.cruxPhonePct = Math.round(fractions.phone * 1000) / 10;
          }
          if (typeof fractions.desktop === "number") {
            r.cruxDesktopPct = Math.round(fractions.desktop * 1000) / 10;
          }
          if (typeof fractions.tablet === "number") {
            r.cruxTabletPct = Math.round(fractions.tablet * 1000) / 10;
          }
          const lcp = (metrics.largest_contentful_paint ?? {}) as Record<string, unknown>;
          const pct = (lcp.percentiles ?? {}) as Record<string, unknown>;
          if (typeof pct.p75 === "number") {
            r.cruxLcpP75 = Math.trunc(pct.p75);
          }
          hits++;
          attempt = 2;
          // 命中即可停止尝试备选 origin
          candidates.length = 0;
          break;
        }
        if (status === 404) {
          break; // 尝试下一个 origin
        }
        if (status === 429 && attempt === 0) {
          log("CrUX API 触发 429 限流，等待 5 秒后重试一次...");
          await sleep(5_000);
          continue;
        }
        if (status === 401 || status === 403) {
          errors++;
          log(`CrUX API 认证/权限错误 (HTTP ${status})，停止后续查询: ${errText}`);
          aborted = true;
          break;
        }
        if (status !== 0) {
          errors++;
          log(`CrUX API 查询异常 (${origin}, HTTP ${status}): ${errText}`);
        }
        candidates.length = 0;
        break;
      }
    }
  }

  return { results, aborted, hits, queried, errors };
}

export function shouldQueryCruxApi(
  store: StoreRecord,
  probe: LiveStoreProbe,
  checkDate: string,
  minAgeDays = 7
): boolean {
  if (!probe.isAlive) return false;
  if (minAgeDays > 0 && store.discoveredDate && /^\d{4}-\d{2}-\d{2}$/.test(store.discoveredDate)) {
    const checkMs = Date.parse(`${checkDate}T00:00:00Z`);
    const discMs = Date.parse(`${store.discoveredDate}T00:00:00Z`);
    if (Number.isFinite(checkMs) && Number.isFinite(discMs)) {
      const ageDays = (checkMs - discMs) / 86_400_000;
      if (ageDays < minAgeDays) return false;
    }
  }
  const productDelta = probe.currentProductCount - store.initialProductCount;
  return (
    probe.currentPixels.length > 0 ||
    probe.reviewApps.length > 0 ||
    productDelta >= 3 ||
    store.initialScore >= 60
  );
}

export function selectCruxCandidates(
  stores: readonly StoreRecord[],
  probes: readonly LiveStoreProbe[],
  checkDate: string,
  minAgeDays = 7,
  maxQueries = 2500
): LiveStoreProbe[] {
  const storeByDomain = new Map(stores.map((s) => [s.domain, s]));
  const eligible: Array<{ probe: LiveStoreProbe; priority: number }> = [];
  for (const probe of probes) {
    const store = storeByDomain.get(probe.domain);
    if (!store) continue;
    if (!shouldQueryCruxApi(store, probe, checkDate, minAgeDays)) continue;
    const priority =
      (probe.reviewApps.length > 0 ? 40 : 0) +
      Math.min(probe.currentPixels.length, 3) * 20 +
      (probe.currentProductCount - store.initialProductCount >= 3 ? 15 : 0) +
      store.initialScore;
    eligible.push({ probe, priority });
  }
  eligible.sort((a, b) => b.priority - a.priority);
  const limit = maxQueries > 0 ? Math.min(maxQueries, eligible.length) : eligible.length;
  return eligible.slice(0, limit).map((item) => item.probe);
}

export async function enrichProbesWithCruxApi(
  probes: LiveStoreProbe[],
  apiKey: string
): Promise<{ probes: LiveStoreProbe[]; hits: number; queried: number; errors: number; aborted: boolean }> {
  const key = apiKey.trim();
  if (!key || probes.length === 0) {
    return { probes, hits: 0, queried: 0, errors: 0, aborted: false };
  }

  const endpoint = `${CRUX_API_URL}?key=${encodeURIComponent(key)}`;
  let lastCall = 0;
  let aborted = false;
  let hits = 0;
  let queried = 0;
  let errors = 0;

  for (const p of probes) {
    if (aborted) break;
    const primaryHost = (p.finalHost || p.domain).toLowerCase().replace(/\.+$/, "");
    const candidates = [`https://${primaryHost}`];
    if (!p.finalHost) {
      const altHost = primaryHost.startsWith("www.")
        ? primaryHost.slice(4)
        : `www.${primaryHost}`;
      if (altHost !== primaryHost) candidates.push(`https://${altHost}`);
    }

    for (const origin of candidates) {
      if (aborted) break;
      for (let attempt = 0; attempt < 2; attempt++) {
        const waitMs = 420 - (Date.now() - lastCall);
        if (waitMs > 0) await sleep(waitMs);
        lastCall = Date.now();

        let status = 0;
        let data: Record<string, unknown> | null = null;
        let errText = "";
        try {
          const resp = await fetchWithTimeout(
            endpoint,
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                origin,
                metrics: ["form_factors", "largest_contentful_paint"],
              }),
            },
            15_000
          );
          status = resp.status;
          if (status === 200) {
            data = (await resp.json()) as Record<string, unknown>;
          } else if (status !== 404) {
            errText = (await resp.text()).slice(0, 300);
          }
        } catch (err) {
          errText = String(err).slice(0, 200);
        }

        queried++;
        if (status === 200 && data) {
          const record = (data.record ?? {}) as Record<string, unknown>;
          const metrics = (record.metrics ?? {}) as Record<string, unknown>;
          const ff = (metrics.form_factors ?? {}) as Record<string, unknown>;
          const fractions = (ff.fractions ?? {}) as Record<string, unknown>;
          p.cruxApiHit = true;
          p.cruxOrigin = origin;
          if (typeof fractions.phone === "number") {
            p.cruxPhonePct = Math.round(fractions.phone * 1000) / 10;
          }
          if (typeof fractions.desktop === "number") {
            p.cruxDesktopPct = Math.round(fractions.desktop * 1000) / 10;
          }
          if (typeof fractions.tablet === "number") {
            p.cruxTabletPct = Math.round(fractions.tablet * 1000) / 10;
          }
          const lcp = (metrics.largest_contentful_paint ?? {}) as Record<string, unknown>;
          const pct = (lcp.percentiles ?? {}) as Record<string, unknown>;
          if (typeof pct.p75 === "number") {
            p.cruxLcpP75 = Math.trunc(pct.p75);
          }
          hits++;
          attempt = 2;
          candidates.length = 0;
          break;
        }
        if (status === 404) {
          break;
        }
        if (status === 429 && attempt === 0) {
          log("CrUX API 触发 429 限流，等待 5 秒后重试一次...");
          await sleep(5_000);
          continue;
        }
        if (status === 401 || status === 403) {
          errors++;
          log(`CrUX API 认证/权限错误 (HTTP ${status})，停止后续查询: ${errText}`);
          aborted = true;
          break;
        }
        if (status !== 0) {
          errors++;
          log(`CrUX API 查询异常 (${origin}, HTTP ${status}): ${errText}`);
        }
        candidates.length = 0;
        break;
      }
    }
  }

  return { probes, hits, queried, errors, aborted };
}

export function sortTrafficResults(results: TrafficResult[]): TrafficResult[] {
  return [...results].sort((a, b) => {
    const pDiff =
      (TIER_PRIORITY[b.trafficTier] ?? 0) - (TIER_PRIORITY[a.trafficTier] ?? 0);
    if (pDiff !== 0) return pDiff;
    if (b.trafficScore !== a.trafficScore) return b.trafficScore - a.trafficScore;
    const bestA = Math.min(
      ...[a.trancoRank, a.cruxRank, a.majesticRank].filter(
        (x): x is number => x !== null
      ),
      999_999_999
    );
    const bestB = Math.min(
      ...[b.trancoRank, b.cruxRank, b.majesticRank].filter(
        (x): x is number => x !== null
      ),
      999_999_999
    );
    if (bestA !== bestB) return bestA - bestB;
    if (b.currentPixels.length !== a.currentPixels.length) {
      return b.currentPixels.length - a.currentPixels.length;
    }
    return b.currentProductCount - a.currentProductCount;
  });
}

export interface StaleCheckRow {
  check_date: string;
  http_status?: number | null;
  tranco_rank: number | null;
  crux_rank: number | null;
  majestic_rank: number | null;
  crux_api_hit: number | null;
  traffic_score: number | null;
}

export function isDomainStale(
  rowsDesc: readonly StaleCheckRow[],
  consecutiveWeeks: number,
  maxScore: number
): boolean {
  if (consecutiveWeeks <= 0 || rowsDesc.length < consecutiveWeeks) return false;
  const windowRows = rowsDesc.slice(0, consecutiveWeeks);
  const minSpanDays = Math.max(0, (consecutiveWeeks - 1) * 7);

  const newestMs = Date.parse(`${windowRows[0].check_date}T00:00:00Z`);
  const oldestMs = Date.parse(
    `${windowRows[windowRows.length - 1].check_date}T00:00:00Z`
  );
  if (!Number.isFinite(newestMs) || !Number.isFinite(oldestMs)) return false;
  const spanDays = (newestMs - oldestMs) / 86_400_000;
  if (spanDays < minSpanDays) return false;

  for (const row of windowRows) {
    if (Number(row.http_status ?? 0) === 429) {
      return false;
    }
    const hasTraffic =
      row.tranco_rank !== null ||
      row.crux_rank !== null ||
      row.majestic_rank !== null ||
      Number(row.crux_api_hit ?? 0) === 1;
    if (hasTraffic || Number(row.traffic_score ?? 0) >= maxScore) {
      return false;
    }
  }
  return true;
}
