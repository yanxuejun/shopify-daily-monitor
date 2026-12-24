import { sendResendEmail } from "../src/lib/email";
import { log, parseBool, parseIntEnv, runWithConcurrency, sleep } from "../src/lib/utils";
import {
  enrichProbesWithCruxApi,
  probeSingleStoreLive,
  selectCruxCandidates,
} from "../src/lib/weekly";
import type { StoreRecord } from "../src/types";

function requireEnv(name: string): string {
  const val = (process.env[name] ?? "").trim();
  if (!val) {
    throw new Error(`缺少必需环境变量: ${name}`);
  }
  return val;
}

async function main(): Promise<void> {
  const workerUrl = (
    process.env.WORKER_URL || "https://shopify-daily-monitor.yanxuejun.workers.dev"
  ).replace(/\/+$/, "");
  const adminToken = requireEnv("ADMIN_TOKEN");
  const httpConcurrency = Math.max(1, parseIntEnv(process.env.HTTP_CONCURRENCY, 50));
  const maxStores = Math.max(0, parseIntEnv(process.env.MAX_STORES, 0));
  const cruxMinAgeDays = Math.max(0, parseIntEnv(process.env.CRUX_MIN_AGE_DAYS, 7));
  const cruxMaxQueries = Math.max(0, parseIntEnv(process.env.CRUX_MAX_QUERIES, 2500));
  const dryRun = parseBool(process.env.DRY_RUN, false);

  const authHeaders = {
    Authorization: `Bearer ${adminToken}`,
    "Content-Type": "application/json",
  };

  log(`启动每周无状态探测 | 并发=${httpConcurrency} | maxStores=${maxStores} | dryRun=${dryRun}`);

  // 0. 查询 Worker /health 检查密钥状态（用于决定是否启用 Runner 端 CrUX 回退）
  let workerHasCruxKey = false;
  try {
    const hResp = await fetch(`${workerUrl}/health`);
    if (hResp.ok) {
      const hData = (await hResp.json()) as { secrets?: { hasCruxKey?: boolean } };
      workerHasCruxKey = Boolean(hData.secrets?.hasCruxKey);
    }
  } catch {
    // ignore
  }

  // 1. 从 Worker/D1 获取待探测站点列表
  const targetsUrl = `${workerUrl}/api/weekly/targets?maxStores=${maxStores}`;
  const tResp = await fetch(targetsUrl, { headers: authHeaders });
  if (!tResp.ok) {
    throw new Error(`拉取周检目标失败: HTTP ${tResp.status} ${await tResp.text()}`);
  }
  const targetsData = (await tResp.json()) as {
    checkDate: string;
    count: number;
    stores: StoreRecord[];
  };
  const stores = targetsData.stores ?? [];
  log(`获取到待探测独立站 ${stores.length} 个（日期 ${targetsData.checkDate}）`);
  if (stores.length === 0) {
    log("D1 中暂无待检测独立站，结束。");
    return;
  }

  // 2. 在 GitHub Actions Runner 上高速并发探测存活/像素/评论插件/商品增量（paceMs=0）
  let completed = 0;
  const startedProbeAt = Date.now();
  const probes = await runWithConcurrency(stores, httpConcurrency, async (store) => {
    const p = await probeSingleStoreLive(store, 0);
    completed++;
    if (completed % 500 === 0 || completed === stores.length) {
      const elapsedSec = ((Date.now() - startedProbeAt) / 1000).toFixed(1);
      log(`实时探测进度: ${completed}/${stores.length}（耗时 ${elapsedSec}s）`);
    }
    return p;
  });
  const aliveCount = probes.filter((p) => p.isAlive).length;
  const rateLimitedCount = probes.filter((p) => p.httpStatus === 429).length;
  log(
    `实时探测完成: 总数=${probes.length}, 存活=${aliveCount}, 429限流=${rateLimitedCount}`
  );

  // 2.5 精准 CrUX API 探测（仅在 Worker 未配 CRUX_API_KEY 且 Runner 具备时启用；跳过刚入库与低活站）
  const localCruxKey = (process.env.CRUX_API_KEY ?? "").trim();
  if (!workerHasCruxKey && localCruxKey) {
    const candidates = selectCruxCandidates(
      stores,
      probes,
      targetsData.checkDate,
      cruxMinAgeDays,
      cruxMaxQueries
    );
    log(
      `CrUX API 精准筛选: 总站=${probes.length}, 符合条件=${candidates.length}（跳过 ${probes.length - candidates.length}，规则: 存活 & 入库≥${cruxMinAgeDays}天 & 高价值信号，上限 ${cruxMaxQueries}）`
    );
    if (candidates.length > 0) {
      const cruxOut = await enrichProbesWithCruxApi(candidates, localCruxKey);
      log(
        `CrUX API 检测完成 | 请求=${cruxOut.queried} | 命中=${cruxOut.hits} | 异常=${cruxOut.errors}`
      );
    }
  }

  // 3. 回传 probes 给 Worker 启动 WeeklyTrafficWorkflow（流式三榜 + CrUX API + D1/R2 + 自动清理 + 发信）
  const ingestResp = await fetch(`${workerUrl}/api/ingest/weekly`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      checkDate: targetsData.checkDate,
      dryRun,
      probes,
    }),
  });
  const ingestText = await ingestResp.text();
  if (!ingestResp.ok) {
    throw new Error(`回传 Worker /api/ingest/weekly 失败: HTTP ${ingestResp.status} ${ingestText}`);
  }
  const ingestJson = JSON.parse(ingestText) as { id: string };
  const instanceId = ingestJson.id;
  log(`已启动 Cloudflare WeeklyTrafficWorkflow: ${instanceId}，开始轮询结果...`);

  // 4. 轮询直到 Workflow 完成（最长 15 分钟）
  const deadline = Date.now() + 15 * 60_000;
  while (Date.now() < deadline) {
    await sleep(5_000);
    const stResp = await fetch(`${workerUrl}/api/workflows/weekly/${instanceId}`, {
      headers: authHeaders,
    });
    if (!stResp.ok) continue;
    const stData = (await stResp.json()) as {
      status?: {
        status?: string;
        output?: {
          checkDate?: string;
          email?: { sent?: boolean; draftAvailable?: boolean; reason?: string };
        };
        error?: unknown;
      };
    };
    const status = stData.status?.status ?? "unknown";
    if (status === "complete") {
      const output = stData.status?.output;
      log(`WeeklyTrafficWorkflow 完成！输出: ${JSON.stringify(output)}`);

      // 5. 无缝回退：若 Worker 未配发信密钥且生成了草稿，则由 Runner 读取草稿与 CSV 并发送
      const resendKey = (process.env.RESEND_API_KEY ?? "").trim();
      const emailTo = (process.env.EMAIL_TO ?? "").trim();
      if (
        !dryRun &&
        !output?.email?.sent &&
        output?.email?.draftAvailable &&
        resendKey &&
        emailTo
      ) {
        log("Worker 未配置发信密钥，拉取邮件草稿并通过 GitHub Actions Secrets 发送周报...");
        const dResp = await fetch(`${workerUrl}/api/email-draft/${instanceId}`, {
          headers: authHeaders,
        });
        if (dResp.ok) {
          const draft = (await dResp.json()) as {
            subject: string;
            html: string;
            text: string;
            csvFilename: string;
          };
          const csvDate = output.checkDate || targetsData.checkDate;
          const csvResp = await fetch(`${workerUrl}/api/reports/weekly/${csvDate}`, {
            headers: authHeaders,
          });
          const csvContent = csvResp.ok ? await csvResp.text() : undefined;
          await sendResendEmail({
            apiKey: resendKey,
            from: process.env.RESEND_FROM,
            to: emailTo,
            subject: draft.subject,
            html: draft.html,
            text: draft.text,
            csvFilename: draft.csvFilename,
            csvContent,
          });
        } else {
          log(`拉取周报邮件草稿失败: HTTP ${dResp.status}`);
        }
      }
      return;
    }
    if (status === "errored" || status === "terminated") {
      throw new Error(
        `WeeklyTrafficWorkflow 执行失败 (${status}): ${JSON.stringify(stData.status?.error)}`
      );
    }
  }
  log("轮询已达 15 分钟上限，Workflow 仍在 Cloudflare 后台继续运行，请通过 API 或控制台查看。");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
