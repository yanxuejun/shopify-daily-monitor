import { WorkflowEntrypoint, WorkflowStep, type WorkflowEvent } from "cloudflare:workers";
import { buildWeeklyCsv } from "../lib/csv";
import {
  findAndPruneStaleStores,
  loadStoresAndPrevChecks,
  saveWeeklyResultsToDb,
} from "../lib/db";
import { buildWeeklyEmailHtml, buildWeeklyEmailText, sendResendEmail } from "../lib/email";
import {
  fetchCruxListMatches,
  fetchMajesticMatches,
  fetchTrancoMatches,
  type MajesticMatch,
} from "../lib/rankings";
import { chunkArray, formatUtcDate, log, parseIntEnv } from "../lib/utils";
import {
  buildTrafficResultFromProbe,
  checkStoresBatch,
  classifyTrafficAndScore,
  queryCruxApiBatch,
  sortTrafficResults,
} from "../lib/weekly";
import {
  TIER_ALIVE,
  TIER_CRUX_ACTIVE,
  TIER_DEAD,
  TIER_GROWING,
  TIER_RANKED,
  type Env,
  type LiveStoreProbe,
  type PrevCheck,
  type StoreRecord,
  type TrafficResult,
  type WeeklyWorkflowParams,
} from "../types";

const CHECK_BATCH_SIZE = 35;
const CRUX_API_BATCH_SIZE = 30;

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

export class WeeklyTrafficWorkflow extends WorkflowEntrypoint<Env, WeeklyWorkflowParams> {
  async run(event: WorkflowEvent<WeeklyWorkflowParams>, step: WorkflowStep) {
    const params = event.payload ?? {};
    const runId = event.instanceId;
    const dryRun = Boolean(params.dryRun);
    const checkDate = params.checkDate || formatUtcDate();
    const maxStores = typeof params.maxStores === "number" ? Math.max(0, params.maxStores) : 0;
    const probesR2Key = (params.probesR2Key ?? "").trim();
    const httpConcurrency = Math.max(2, parseIntEnv(this.env.HTTP_CONCURRENCY, 3));
    const pruneWeeks = parseIntEnv(this.env.PRUNE_CONSECUTIVE_WEEKS, 3);
    const pruneMaxScore = parseIntEnv(this.env.PRUNE_MAX_SCORE, 30);
    const tmpPrefix = `tmp/weekly/${runId}/`;

    // 步骤 1：从 D1 加载全部站点与最近一期历史周检快照，写入 R2
    const context = await step.do("load-stores", async () => {
      const { stores: allStores, prevMap } = await loadStoresAndPrevChecks(
        this.env.DB,
        checkDate,
        maxStores
      );
      let stores = allStores;
      if (probesR2Key) {
        const probeObj = await this.env.BUCKET.get(probesR2Key);
        if (!probeObj) {
          throw new Error(`未找到外部探测结果对象: ${probesR2Key}`);
        }
        const probes = (await probeObj.json()) as LiveStoreProbe[];
        const probeDomainSet = new Set(probes.map((p) => p.domain));
        stores = allStores.filter((s) => probeDomainSet.has(s.domain));
        log(`外部 probe 模式: 收到 ${probes.length} 条探测，匹配 D1 站点 ${stores.length} 个`);
      }
      const domains = stores.map((s) => s.domain);
      await this.env.BUCKET.put(
        `${tmpPrefix}context.json`,
        JSON.stringify({ stores, prevMap, domains }),
        { httpMetadata: { contentType: "application/json" } }
      );
      log(`已读取 ${stores.length} 个独立站（含 ${Object.keys(prevMap).length} 条历史对比快照）`);
      return {
        checkDate,
        storeCount: stores.length,
        prevCount: Object.keys(prevMap).length,
      };
    });

    if (context.storeCount === 0) {
      await step.do("cleanup-empty", async () => {
        await cleanupR2Prefix(this.env.BUCKET, tmpPrefix);
        if (probesR2Key) await this.env.BUCKET.delete(probesR2Key);
        return { cleaned: true };
      });
      return {
        runId,
        checkDate,
        dryRun,
        storeCount: 0,
        message: "D1 中暂无待检测独立站",
      };
    }

    const loadTargetDomains = async (): Promise<Set<string>> => {
      const obj = await this.env.BUCKET.get(`${tmpPrefix}context.json`);
      if (!obj) return new Set();
      const ctx = (await obj.json()) as { domains: string[] };
      return new Set(ctx.domains);
    };

    // 步骤 2–4：分别流式下载并匹配 3 个免费全球榜单（单步独立、避免 OOM）
    const trancoMatches = await step.do(
      "match-tranco",
      { retries: { limit: 1, delay: "10 seconds" } },
      async () => fetchTrancoMatches(await loadTargetDomains())
    );

    const cruxMatches = await step.do(
      "match-crux-list",
      { retries: { limit: 1, delay: "10 seconds" } },
      async () => fetchCruxListMatches(await loadTargetDomains())
    );

    const majesticMatches = await step.do(
      "match-majestic",
      { retries: { limit: 1, delay: "10 seconds" } },
      async () => fetchMajesticMatches(await loadTargetDomains())
    );

    // 步骤 5：若传入外部 probe，则直接合并三榜；否则由 Worker 自行分批实时探测
    const checkedKeys: string[] = [];
    if (probesR2Key) {
      const outKey = await step.do("apply-external-probes", async () => {
        const ctxObj = await this.env.BUCKET.get(`${tmpPrefix}context.json`);
        if (!ctxObj) return "";
        const ctx = (await ctxObj.json()) as {
          stores: StoreRecord[];
          prevMap: Record<string, PrevCheck>;
        };
        const probeObj = await this.env.BUCKET.get(probesR2Key);
        const probes = probeObj ? ((await probeObj.json()) as LiveStoreProbe[]) : [];
        const probeByDomain = new Map(probes.map((p) => [p.domain, p]));
        const checked = ctx.stores.map((s) =>
          buildTrafficResultFromProbe(
            s,
            probeByDomain.get(s.domain),
            trancoMatches[s.domain] ?? null,
            cruxMatches[s.domain] ?? null,
            (majesticMatches as Record<string, MajesticMatch>)[s.domain] ?? null,
            ctx.prevMap[s.domain]
          )
        );
        const key = `${tmpPrefix}checked-0.json`;
        await this.env.BUCKET.put(key, JSON.stringify(checked), {
          httpMetadata: { contentType: "application/json" },
        });
        log(`已合并外部 probe 与三大榜单，共 ${checked.length} 站`);
        return key;
      });
      if (outKey) checkedKeys.push(outKey);
    } else {
      const batchCount = Math.ceil(context.storeCount / CHECK_BATCH_SIZE);
      for (let b = 0; b < batchCount; b++) {
        const outKey = await step.do(
          `check-stores-batch-${b}`,
          { retries: { limit: 2, delay: "5 seconds", backoff: "exponential" } },
          async () => {
            const obj = await this.env.BUCKET.get(`${tmpPrefix}context.json`);
            if (!obj) return "";
            const ctx = (await obj.json()) as {
              stores: StoreRecord[];
              prevMap: Record<string, PrevCheck>;
            };
            const slice = ctx.stores.slice(b * CHECK_BATCH_SIZE, (b + 1) * CHECK_BATCH_SIZE);
            const checked = await checkStoresBatch(
              slice,
              trancoMatches,
              cruxMatches,
              majesticMatches as Record<string, MajesticMatch>,
              ctx.prevMap,
              httpConcurrency
            );
            const key = `${tmpPrefix}checked-${b}.json`;
            await this.env.BUCKET.put(key, JSON.stringify(checked), {
              httpMetadata: { contentType: "application/json" },
            });
            log(`周检实时探测批次 ${b + 1}/${batchCount}: ${checked.length} 站`);
            return key;
          }
        );
        if (outKey) checkedKeys.push(outKey);
      }
    }

    // 步骤 6：如配置 CRUX_API_KEY，分批限速查询 Chrome UX Report API
    const hasCruxKey = Boolean((this.env.CRUX_API_KEY ?? "").trim());
    if (hasCruxKey) {
      const totalCruxBatches = Math.ceil(context.storeCount / CRUX_API_BATCH_SIZE);
      let aborted = false;
      for (let b = 0; b < totalCruxBatches; b++) {
        if (aborted) break;
        const outcome = await step.do(
          `crux-api-batch-${b}`,
          { retries: { limit: 1, delay: "5 seconds" } },
          async () => {
            // 读取对应范围的结果（从 checkedKeys 合并）
            const allChecked: TrafficResult[] = [];
            for (const key of checkedKeys) {
              const obj = await this.env.BUCKET.get(key);
              if (obj) allChecked.push(...((await obj.json()) as TrafficResult[]));
            }
            const start = b * CRUX_API_BATCH_SIZE;
            const end = Math.min(start + CRUX_API_BATCH_SIZE, allChecked.length);
            if (start >= end) {
              return { aborted: false, hits: 0, queried: 0, errors: 0 };
            }
            const slice = allChecked.slice(start, end);
            const res = await queryCruxApiBatch(slice, this.env.CRUX_API_KEY ?? "");
            await this.env.BUCKET.put(
              `${tmpPrefix}crux-${b}.json`,
              JSON.stringify(res.results),
              { httpMetadata: { contentType: "application/json" } }
            );
            log(
              `CrUX API 批次 ${b + 1}/${totalCruxBatches}: 请求=${res.queried}, 命中=${res.hits}, 异常=${res.errors}`
            );
            return {
              aborted: res.aborted,
              hits: res.hits,
              queried: res.queried,
              errors: res.errors,
            };
          }
        );
        if (outcome.aborted) aborted = true;
      }
    }

    // 步骤 7：汇总分类、排序、导出 CSV 到 R2、写入 D1、执行自动清理
    const persistInfo = await step.do("persist-weekly-results", async () => {
      const ctxObj = await this.env.BUCKET.get(`${tmpPrefix}context.json`);
      const prevMap: Record<string, PrevCheck> = ctxObj
        ? ((await ctxObj.json()) as { prevMap: Record<string, PrevCheck> }).prevMap
        : {};

      const merged: TrafficResult[] = [];
      for (const key of checkedKeys) {
        const obj = await this.env.BUCKET.get(key);
        if (obj) merged.push(...((await obj.json()) as TrafficResult[]));
      }

      if (hasCruxKey) {
        const cruxByDomain = new Map<string, TrafficResult>();
        const totalCruxBatches = Math.ceil(context.storeCount / CRUX_API_BATCH_SIZE);
        for (let b = 0; b < totalCruxBatches; b++) {
          const obj = await this.env.BUCKET.get(`${tmpPrefix}crux-${b}.json`);
          if (!obj) continue;
          const arr = (await obj.json()) as TrafficResult[];
          for (const item of arr) cruxByDomain.set(item.store.domain, item);
        }
        for (const r of merged) {
          const updated = cruxByDomain.get(r.store.domain);
          if (updated && updated.cruxApiHit) {
            r.cruxApiHit = updated.cruxApiHit;
            r.cruxOrigin = updated.cruxOrigin;
            r.cruxPhonePct = updated.cruxPhonePct;
            r.cruxDesktopPct = updated.cruxDesktopPct;
            r.cruxTabletPct = updated.cruxTabletPct;
            r.cruxLcpP75 = updated.cruxLcpP75;
          }
          classifyTrafficAndScore(r, prevMap[r.store.domain]);
        }
      }

      const sorted = sortTrafficResults(merged);
      const csvContent = buildWeeklyCsv(sorted);
      const csvKey = dryRun
        ? `reports/dry-run/weekly_traffic_${checkDate}_${runId}.csv`
        : `reports/weekly/weekly_traffic_${checkDate}.csv`;
      await this.env.BUCKET.put(csvKey, csvContent, {
        httpMetadata: { contentType: "text/csv; charset=utf-8" },
      });

      if (!dryRun) {
        await saveWeeklyResultsToDb(this.env.DB, checkDate, sorted);
      } else {
        log("处于 dryRun 模式，跳过写入 D1 weekly_traffic_checks");
      }

      const prunedDomains = await findAndPruneStaleStores(
        this.env.DB,
        pruneWeeks,
        pruneMaxScore,
        dryRun
      );

      await this.env.BUCKET.put(
        `${tmpPrefix}final-weekly.json`,
        JSON.stringify(sorted),
        { httpMetadata: { contentType: "application/json" } }
      );

      return {
        csvKey,
        total: sorted.length,
        ranked: sorted.filter((r) => r.trafficTier === TIER_RANKED).length,
        cruxActive: sorted.filter((r) => r.trafficTier === TIER_CRUX_ACTIVE).length,
        growing: sorted.filter((r) => r.trafficTier === TIER_GROWING).length,
        alive: sorted.filter((r) => r.trafficTier === TIER_ALIVE).length,
        dead: sorted.filter((r) => r.trafficTier === TIER_DEAD).length,
        prunedDomains,
      };
    });

    // 步骤 8：发送 Resend 周报邮件（retries: 0 防重复发信；若 Worker 未配密钥则保留草稿供采集器回退发信）
    const emailInfo = await step.do(
      "send-weekly-email",
      { retries: { limit: 0, delay: "5 seconds" } },
      async () => {
        if (dryRun) {
          log("处于 dryRun 模式，跳过发送周报邮件");
          return { sent: false, reason: "dry_run" };
        }
        const obj = await this.env.BUCKET.get(`${tmpPrefix}final-weekly.json`);
        const results = obj ? ((await obj.json()) as TrafficResult[]) : [];
        const csvObj = await this.env.BUCKET.get(persistInfo.csvKey);
        const csvContent = csvObj ? await csvObj.text() : undefined;
        const subject = `[Shopify流量周报] ${checkDate} 共 ${results.length} 站（百万榜 ${persistInfo.ranked} / CrUX起量 ${persistInfo.cruxActive} / 增长 ${persistInfo.growing}）`;
        const html = buildWeeklyEmailHtml(
          checkDate,
          results,
          persistInfo.prunedDomains,
          pruneWeeks,
          pruneMaxScore
        );
        const text = buildWeeklyEmailText(
          checkDate,
          results,
          persistInfo.prunedDomains,
          pruneWeeks,
          pruneMaxScore
        );
        const csvFilename = `weekly_traffic_${checkDate}.csv`;
        const emailRes = await sendResendEmail({
          apiKey: this.env.RESEND_API_KEY,
          from: this.env.RESEND_FROM,
          to: this.env.EMAIL_TO,
          subject,
          html,
          text,
          csvFilename,
          csvContent,
        });
        if (
          !emailRes.sent &&
          (emailRes.reason === "missing_resend_api_key" ||
            emailRes.reason === "missing_email_to")
        ) {
          await this.env.BUCKET.put(
            `tmp/email-draft/${runId}.json`,
            JSON.stringify({
              subject,
              html,
              text,
              csvFilename,
              csvKey: persistInfo.csvKey,
            }),
            { httpMetadata: { contentType: "application/json" } }
          );
          return { ...emailRes, draftAvailable: true };
        }
        return emailRes;
      }
    );

    // 步骤 9：清理 R2 临时文件（含外部回传的 probe 文件）
    await step.do("cleanup-weekly-tmp", async () => {
      await cleanupR2Prefix(this.env.BUCKET, tmpPrefix);
      if (probesR2Key) {
        await this.env.BUCKET.delete(probesR2Key);
      }
      return { cleaned: true };
    });

    return {
      runId,
      checkDate,
      dryRun,
      usedExternalProbes: Boolean(probesR2Key),
      trancoMatched: Object.keys(trancoMatches).length,
      cruxListMatched: Object.keys(cruxMatches).length,
      majesticMatched: Object.keys(majesticMatches).length,
      hasCruxKey,
      ...persistInfo,
      email: emailInfo,
    };
  }
}
