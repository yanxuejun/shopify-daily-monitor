import { WorkflowEntrypoint, WorkflowStep, type WorkflowEvent } from "cloudflare:workers";
import { enrichCommentariesWithLlm } from "../lib/analyze";
import { buildDailyCsv } from "../lib/csv";
import { loadSeenDomains, saveDailyResultsToDb } from "../lib/db";
import { filterShopifyDomainsViaDoh } from "../lib/dns";
import { buildDailyEmailHtml, buildDailyEmailText, sendResendEmail } from "../lib/email";
import { fetchNrdDomains } from "../lib/nrd";
import {
  chunkArray,
  formatUtcDate,
  log,
  normalizeDomain,
  parseBool,
  parseIntEnv,
  parseLookbackDays,
} from "../lib/utils";
import { sortVerifiedStores, verifyStoresBatch } from "../lib/verify";
import type { DailyWorkflowParams, Env, StoreResult } from "../types";

async function cleanupR2Prefix(bucket: R2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor });
    if (listed.objects.length > 0) {
      await bucket.delete(listed.objects.map((o) => o.key));
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

export class DailyMonitorWorkflow extends WorkflowEntrypoint<Env, DailyWorkflowParams> {
  async run(event: WorkflowEvent<DailyWorkflowParams>, step: WorkflowStep) {
    const params = event.payload ?? {};
    const runId = event.instanceId;
    const dryRun = Boolean(params.dryRun);
    const dateStr = params.dateStr || formatUtcDate();
    const lookbackDays =
      Array.isArray(params.lookbackDays) && params.lookbackDays.length > 0
        ? params.lookbackDays
        : parseLookbackDays(this.env.LOOKBACK_DAYS);
    const minProducts =
      typeof params.minProducts === "number"
        ? params.minProducts
        : parseIntEnv(this.env.MIN_PRODUCTS, 3);
    const minScore =
      typeof params.minScore === "number"
        ? params.minScore
        : parseIntEnv(this.env.MIN_SCORE, 40);
    const requirePixel =
      typeof params.requirePixel === "boolean"
        ? params.requirePixel
        : parseBool(this.env.REQUIRE_PIXEL, false);
    const maxCandidates =
      typeof params.maxCandidates === "number"
        ? Math.max(0, params.maxCandidates)
        : Math.max(0, parseIntEnv(this.env.MAX_CANDIDATES, 0));
    const dnsChunkSize = Math.max(200, parseIntEnv(this.env.DNS_CHUNK_SIZE, 1500));
    const dnsConcurrency = Math.max(5, parseIntEnv(this.env.DNS_CONCURRENCY, 50));
    const httpBatchSize = Math.max(5, parseIntEnv(this.env.HTTP_BATCH_SIZE, 40));
    const httpConcurrency = Math.max(2, parseIntEnv(this.env.HTTP_CONCURRENCY, 15));
    const sendEmptyEmail = parseBool(this.env.SEND_EMPTY_EMAIL, true);
    const tmpPrefix = `tmp/daily/${runId}/`;

    // 步骤 1：拉取 NRD（或使用传入的 inputDomains），扣除已推送域名，分片写入 R2
    const shardInfo = await step.do("fetch-and-shard-nrd", async () => {
      let rawDomains: Set<string>;
      if (Array.isArray(params.inputDomains) && params.inputDomains.length > 0) {
        rawDomains = new Set<string>();
        for (const item of params.inputDomains) {
          const d = normalizeDomain(item);
          if (d) rawDomains.add(d);
        }
        log(`使用传入的 inputDomains，共 ${rawDomains.size} 个独立域名`);
      } else {
        rawDomains = await fetchNrdDomains(dateStr, lookbackDays);
        log(`NRD 在线源合计去重得到 ${rawDomains.size} 个独立域名`);
      }

      const seenDomains = await loadSeenDomains(this.env.DB);
      const fresh: string[] = [];
      // 当显式传入 inputDomains 且为 dryRun 时，不扣除已推送历史，便于复测已知站点
      const skipDedup =
        dryRun && Array.isArray(params.inputDomains) && params.inputDomains.length > 0;
      for (const d of rawDomains) {
        if (skipDedup || !seenDomains.has(d)) fresh.push(d);
      }
      fresh.sort();

      const chunks = chunkArray(fresh, dnsChunkSize);
      for (let i = 0; i < chunks.length; i++) {
        await this.env.BUCKET.put(
          `${tmpPrefix}chunk-${i}.txt`,
          chunks[i].join("\n"),
          { httpMetadata: { contentType: "text/plain; charset=utf-8" } }
        );
      }

      log(
        `去重后待探测独立域名 ${fresh.length} 个（历史已收录 ${seenDomains.size} 个），切分为 ${chunks.length} 个分片`
      );
      return {
        dateStr,
        totalRaw: rawDomains.size,
        totalFresh: fresh.length,
        chunkCount: chunks.length,
        lookbackDays,
      };
    });

    // 步骤 2：按波次并行（每波 6 个分片）通过 DoH 筛选指向 Shopify 的候选域名
    const matchedSet = new Set<string>();
    const dnsWaveSize = 6;
    for (let waveStart = 0; waveStart < shardInfo.chunkCount; waveStart += dnsWaveSize) {
      const waveEnd = Math.min(waveStart + dnsWaveSize, shardInfo.chunkCount);
      const indices: number[] = [];
      for (let i = waveStart; i < waveEnd; i++) indices.push(i);
      const waveResults = await Promise.all(
        indices.map((i) =>
          step.do(
            `dns-chunk-${i}`,
            { retries: { limit: 2, delay: "5 seconds", backoff: "exponential" } },
            async () => {
              const obj = await this.env.BUCKET.get(`${tmpPrefix}chunk-${i}.txt`);
              if (!obj) return [] as string[];
              const text = await obj.text();
              const domains = text
                .split("\n")
                .map((s) => s.trim())
                .filter(Boolean);
              const matched = await filterShopifyDomainsViaDoh(domains, dnsConcurrency);
              log(
                `DNS 分片 ${i + 1}/${shardInfo.chunkCount}: 探测 ${domains.length} -> 命中 ${matched.length}`
              );
              return matched;
            }
          )
        )
      );
      for (const hits of waveResults) {
        for (const d of hits) matchedSet.add(d);
      }
    }

    // 步骤 3：汇总候选域名写入 R2 并计算 HTTP 验真批次
    const candidateInfo = await step.do("prepare-verify-batches", async () => {
      const allMatched = [...matchedSet].sort();
      const candidates =
        maxCandidates > 0 ? allMatched.slice(0, maxCandidates) : allMatched;
      const batches = chunkArray(candidates, httpBatchSize);
      for (let b = 0; b < batches.length; b++) {
        await this.env.BUCKET.put(
          `${tmpPrefix}cand-${b}.json`,
          JSON.stringify(batches[b]),
          { httpMetadata: { contentType: "application/json" } }
        );
      }
      log(
        `DNS 命中合计 ${allMatched.length} 个，本次待 HTTP 验真 ${candidates.length} 个（${batches.length} 批）`
      );
      return {
        dnsMatched: allMatched.length,
        candidateCount: candidates.length,
        batchCount: batches.length,
      };
    });

    // 步骤 4：分批 HTTP 验真与打分，结果写入 R2
    const verifiedBatchKeys: string[] = [];
    for (let b = 0; b < candidateInfo.batchCount; b++) {
      const res = await step.do(
        `verify-batch-${b}`,
        { retries: { limit: 2, delay: "5 seconds", backoff: "exponential" } },
        async () => {
          const obj = await this.env.BUCKET.get(`${tmpPrefix}cand-${b}.json`);
          if (!obj) return { count: 0, key: "" };
          const domains = (await obj.json()) as string[];
          const verified = await verifyStoresBatch(
            domains,
            httpConcurrency,
            minProducts,
            minScore,
            requirePixel
          );
          const outKey = `${tmpPrefix}verified-${b}.json`;
          await this.env.BUCKET.put(outKey, JSON.stringify(verified), {
            httpMetadata: { contentType: "application/json" },
          });
          log(`HTTP 验真批次 ${b + 1}/${candidateInfo.batchCount}: ${domains.length} -> 通过 ${verified.length}`);
          return { count: verified.length, key: outKey };
        }
      );
      if (res.count > 0 && res.key) verifiedBatchKeys.push(res.key);
    }

    // 步骤 5：合并结果、可选 LLM 精炼、导出 CSV 到 R2 并写入 D1
    const persistInfo = await step.do("persist-daily-results", async () => {
      const merged: StoreResult[] = [];
      for (const key of verifiedBatchKeys) {
        const obj = await this.env.BUCKET.get(key);
        if (!obj) continue;
        const arr = (await obj.json()) as StoreResult[];
        merged.push(...arr);
      }
      const sorted = sortVerifiedStores(merged);

      if (this.env.LLM_API_KEY && sorted.length > 0) {
        await enrichCommentariesWithLlm(
          sorted,
          this.env.LLM_API_KEY,
          this.env.LLM_BASE_URL,
          this.env.LLM_MODEL
        );
      }

      const csvContent = buildDailyCsv(sorted);
      const csvKey = dryRun
        ? `reports/dry-run/shopify_stores_${dateStr}_${runId}.csv`
        : `reports/daily/shopify_stores_${dateStr}.csv`;
      await this.env.BUCKET.put(csvKey, csvContent, {
        httpMetadata: { contentType: "text/csv; charset=utf-8" },
      });

      const stats = {
        scanned: shardInfo.totalFresh,
        dnsMatched: candidateInfo.dnsMatched,
      };
      let dbInserted = 0;
      if (!dryRun) {
        dbInserted = await saveDailyResultsToDb(
          this.env.DB,
          dateStr,
          sorted,
          stats,
          lookbackDays
        );
      } else {
        log("处于 dryRun 模式，跳过写入 D1");
      }

      await this.env.BUCKET.put(
        `${tmpPrefix}final-stores.json`,
        JSON.stringify(sorted),
        { httpMetadata: { contentType: "application/json" } }
      );

      return {
        csvKey,
        verifiedCount: sorted.length,
        highIntentCount: sorted.filter(
          (s) => s.score >= 70 || (s.pixels.length > 0 && s.score >= 55)
        ).length,
        dbInserted,
        domains: sorted.map((s) => s.domain),
      };
    });

    // 步骤 6：发送 Resend 日报邮件（retries: 0 避免重复发信）
    const emailInfo = await step.do(
      "send-daily-email",
      { retries: { limit: 0, delay: "5 seconds" } },
      async () => {
        if (dryRun) {
          log("处于 dryRun 模式，跳过发送日报邮件");
          return { sent: false, reason: "dry_run" };
        }
        if (persistInfo.verifiedCount === 0 && !sendEmptyEmail) {
          log("今日无新增且 SEND_EMPTY_EMAIL=false，跳过发送邮件");
          return { sent: false, reason: "empty_skipped" };
        }
        const storesObj = await this.env.BUCKET.get(`${tmpPrefix}final-stores.json`);
        const stores = storesObj ? ((await storesObj.json()) as StoreResult[]) : [];
        const csvObj = await this.env.BUCKET.get(persistInfo.csvKey);
        const csvContent = csvObj ? await csvObj.text() : undefined;
        const stats = {
          scanned: shardInfo.totalFresh,
          dnsMatched: candidateInfo.dnsMatched,
        };
        return sendResendEmail({
          apiKey: this.env.RESEND_API_KEY,
          from: this.env.RESEND_FROM,
          to: this.env.EMAIL_TO,
          subject: `[Shopify日报] ${dateStr} 新增 ${stores.length} 个真实独立站`,
          html: buildDailyEmailHtml(dateStr, stores, stats),
          text: buildDailyEmailText(dateStr, stores, stats),
          csvFilename: `shopify_stores_${dateStr}.csv`,
          csvContent,
        });
      }
    );

    // 步骤 7：清理 R2 临时文件
    await step.do("cleanup-daily-tmp", async () => {
      await cleanupR2Prefix(this.env.BUCKET, tmpPrefix);
      return { cleaned: true };
    });

    return {
      runId,
      dateStr,
      dryRun,
      scanned: shardInfo.totalFresh,
      dnsMatched: candidateInfo.dnsMatched,
      verifiedCount: persistInfo.verifiedCount,
      highIntentCount: persistInfo.highIntentCount,
      dbInserted: persistInfo.dbInserted,
      csvKey: persistInfo.csvKey,
      domains: persistInfo.domains,
      email: emailInfo,
    };
  }
}
