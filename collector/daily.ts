import { readFileSync } from "node:fs";
import { buildDailyCsv } from "../src/lib/csv";
import {
  buildDailyEmailHtml,
  buildDailyEmailText,
  sendResendEmail,
} from "../src/lib/email";
import { fetchNrdDomains } from "../src/lib/nrd";
import {
  formatUtcDate,
  log,
  normalizeDomain,
  parseBool,
  parseIntEnv,
  parseLookbackDays,
} from "../src/lib/utils";
import { sortVerifiedStores, verifyStoresBatch } from "../src/lib/verify";
import { filterShopifyViaDnsx } from "./dnsx";

function requireEnv(name: string): string {
  const val = (process.env[name] ?? "").trim();
  if (!val) {
    throw new Error(`缺少必需环境变量: ${name}`);
  }
  return val;
}

function loadDomainsFromFile(filePath: string): Set<string> {
  const content = readFileSync(filePath, "utf8");
  const domains = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const token = line.split(",")[0].trim();
    const d = normalizeDomain(token);
    if (d) domains.add(d);
  }
  return domains;
}

async function main(): Promise<void> {
  const workerUrl = (
    process.env.WORKER_URL || "https://shopify-daily-monitor.yanxuejun.workers.dev"
  ).replace(/\/+$/, "");
  const adminToken = requireEnv("ADMIN_TOKEN");
  const lookbackDays = parseLookbackDays(process.env.LOOKBACK_DAYS);
  const minProducts = parseIntEnv(process.env.MIN_PRODUCTS, 3);
  const minScore = parseIntEnv(process.env.MIN_SCORE, 55);
  const requirePixel = parseBool(process.env.REQUIRE_PIXEL, false);
  const dnsConcurrency = Math.max(10, parseIntEnv(process.env.DNS_CONCURRENCY, 500));
  const httpConcurrency = Math.max(1, parseIntEnv(process.env.HTTP_CONCURRENCY, 15));
  const maxCandidates = Math.max(0, parseIntEnv(process.env.MAX_CANDIDATES, 0));
  const dryRun = parseBool(process.env.DRY_RUN, false);
  const inputFile = (process.env.INPUT_FILE ?? "").trim();
  const dateStr = formatUtcDate();

  const authHeaders = {
    Authorization: `Bearer ${adminToken}`,
    "Content-Type": "application/json",
  };

  log(
    `启动每日无状态采集 | 日期=${dateStr} | 回溯=${lookbackDays.join(",")} | 最少商品=${minProducts} | 最低评分=${minScore} | dryRun=${dryRun}`
  );

  // 1. 从 Worker/D1 拉取历史已收录域名
  const seenResp = await fetch(`${workerUrl}/api/seen-domains`, {
    headers: authHeaders,
  });
  if (!seenResp.ok) {
    throw new Error(`拉取 seen-domains 失败: HTTP ${seenResp.status} ${await seenResp.text()}`);
  }
  const seenData = (await seenResp.json()) as { count: number; domains: string[] };
  const seenSet = new Set(seenData.domains ?? []);
  log(`从 Cloudflare D1 获取已收录域名 ${seenSet.size} 个`);

  // 2. 拉取 NRD（或本地输入文件）并扣除已收录域名
  let rawDomains: Set<string>;
  if (inputFile) {
    rawDomains = loadDomainsFromFile(inputFile);
    log(`从本地文件读取独立域名 ${rawDomains.size} 个`);
  } else {
    rawDomains = await fetchNrdDomains(dateStr, lookbackDays);
    log(`NRD 在线源合计去重得到 ${rawDomains.size} 个独立域名`);
  }

  const freshDomains: string[] = [];
  const skipDedup = dryRun && Boolean(inputFile);
  for (const d of rawDomains) {
    if (skipDedup || !seenSet.has(d)) freshDomains.push(d);
  }
  freshDomains.sort();
  log(`扣除历史后待探测独立域名 ${freshDomains.length} 个`);

  // 3. 使用 dnsx UDP 极速筛选指向 Shopify 的候选域名
  const dnsMatched = await filterShopifyViaDnsx(freshDomains, dnsConcurrency);
  const candidates =
    maxCandidates > 0 ? dnsMatched.slice(0, maxCandidates) : dnsMatched;
  if (maxCandidates > 0 && dnsMatched.length > maxCandidates) {
    log(`受 MAX_CANDIDATES=${maxCandidates} 限制，仅验真前 ${candidates.length} 个候选域名`);
  }

  // 4. 在 GitHub Actions Runner（Azure IP）上高速 HTTP 验真与打分（paceMs=0，无 429）
  log(`开始 HTTP 验真与打分，候选数=${candidates.length}，并发=${httpConcurrency}...`);
  const verified = sortVerifiedStores(
    await verifyStoresBatch(
      candidates,
      httpConcurrency,
      minProducts,
      minScore,
      requirePixel,
      0
    )
  );
  log(`验真通过的真实 Shopify 独立站数: ${verified.length}`);

  const stats = {
    scanned: freshDomains.length,
    dnsMatched: dnsMatched.length,
  };

  // 5. 回传给 Cloudflare Worker 完成 LLM 精炼、R2 CSV 归档、D1 落库与 Resend 发信
  const ingestResp = await fetch(`${workerUrl}/api/ingest/daily`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      dateStr,
      lookbackDays,
      dryRun,
      stats,
      stores: verified,
    }),
  });
  const ingestText = await ingestResp.text();
  if (!ingestResp.ok) {
    throw new Error(`回传 Worker /api/ingest/daily 失败: HTTP ${ingestResp.status} ${ingestText}`);
  }
  log(`Worker 回传完成: ${ingestText}`);

  // 6. 无缝回退：若 Worker 未配置 Resend 密钥且 Runner 环境具备密钥，则由 Runner 完成发信
  const ingestResult = JSON.parse(ingestText) as {
    email?: { sent?: boolean; reason?: string };
  };
  const resendKey = (process.env.RESEND_API_KEY ?? "").trim();
  const emailTo = (process.env.EMAIL_TO ?? "").trim();
  if (
    !dryRun &&
    !ingestResult.email?.sent &&
    (ingestResult.email?.reason === "missing_resend_api_key" ||
      ingestResult.email?.reason === "missing_email_to") &&
    resendKey &&
    emailTo
  ) {
    log("Worker 未配置发信密钥，回退使用 GitHub Actions Secrets 通过 Resend 发送日报...");
    await sendResendEmail({
      apiKey: resendKey,
      from: process.env.RESEND_FROM,
      to: emailTo,
      subject: `[Shopify日报] ${dateStr} 新增 ${verified.length} 个真实独立站`,
      html: buildDailyEmailHtml(dateStr, verified, stats),
      text: buildDailyEmailText(dateStr, verified, stats),
      csvFilename: `shopify_stores_${dateStr}.csv`,
      csvContent: buildDailyCsv(verified),
    });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
