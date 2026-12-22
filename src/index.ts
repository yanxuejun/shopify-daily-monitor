import { enrichCommentariesWithLlm } from "./lib/analyze";
import { buildDailyCsv } from "./lib/csv";
import {
  getHealthCounts,
  loadSeenDomains,
  loadStoresAndPrevChecks,
  saveDailyResultsToDb,
} from "./lib/db";
import { buildDailyEmailHtml, buildDailyEmailText, sendResendEmail } from "./lib/email";
import {
  formatUtcDate,
  log,
  parseBool,
  parseLookbackDays,
  safeJsonEqual,
} from "./lib/utils";
import { sortVerifiedStores } from "./lib/verify";
import type {
  DailyStats,
  DailyWorkflowParams,
  Env,
  LiveStoreProbe,
  StoreResult,
  WeeklyWorkflowParams,
} from "./types";

export { DailyMonitorWorkflow } from "./workflows/daily-monitor";
export { WeeklyTrafficWorkflow } from "./workflows/weekly-traffic";

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function checkAuth(request: Request, env: Env): Response | null {
  const token = (env.ADMIN_TOKEN ?? "").trim();
  if (!token) {
    return jsonResponse(
      {
        error: "ADMIN_TOKEN 未配置。请先执行 wrangler secret put ADMIN_TOKEN 后再调用管理接口。",
      },
      503
    );
  }
  const authHeader = request.headers.get("Authorization") ?? "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match || !safeJsonEqual(match[1].trim(), token)) {
    return jsonResponse({ error: "Unauthorized" }, 401);
  }
  return null;
}

async function dispatchGitHubWorkflow(
  env: Env,
  workflowFile: string
): Promise<void> {
  const token = (env.GITHUB_TOKEN ?? "").trim();
  if (!token) {
    log(`未配置 GITHUB_TOKEN，跳过触发 GitHub Actions 工作流 ${workflowFile}`);
    return;
  }
  const repo = (env.GITHUB_REPO ?? "yanxuejun/shopify-daily-monitor").trim();
  const ref = (env.GITHUB_REF ?? "main").trim() || "main";
  const url = `https://api.github.com/repos/${repo}/actions/workflows/${workflowFile}/dispatches`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "shopify-daily-monitor-worker/2.0",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ref }),
  });
  if (resp.status === 204 || resp.ok) {
    log(`已准点触发 GitHub Actions: ${repo}/${workflowFile} @ ${ref} (HTTP ${resp.status})`);
    return;
  }
  const errBody = await resp.text();
  throw new Error(
    `触发 GitHub Actions 失败 (${workflowFile}, HTTP ${resp.status}): ${errBody.slice(0, 300)}`
  );
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const { pathname } = url;
    const method = request.method.toUpperCase();

    if (method === "GET" && (pathname === "/" || pathname === "/health")) {
      const counts = await getHealthCounts(env.DB);
      return jsonResponse({
        service: "shopify-daily-monitor",
        runtime: "cloudflare-workers",
        mode: "hybrid",
        status: "ok",
        counts,
        secrets: {
          hasResendKey: Boolean((env.RESEND_API_KEY ?? "").trim()),
          hasEmailTo: Boolean((env.EMAIL_TO ?? "").trim()),
          hasCruxKey: Boolean((env.CRUX_API_KEY ?? "").trim()),
          hasLlmKey: Boolean((env.LLM_API_KEY ?? "").trim()),
          hasAdminToken: Boolean((env.ADMIN_TOKEN ?? "").trim()),
          hasGithubToken: Boolean((env.GITHUB_TOKEN ?? "").trim()),
        },
        schedules: {
          daily: "Cloudflare Cron 0 1 * * * (北京时间 09:00) -> GitHub workflow_dispatch daily-collector.yml",
          weekly: "Cloudflare Cron 0 12 * * SUN (北京时间每周日 20:00) -> GitHub workflow_dispatch weekly-collector.yml",
        },
      });
    }

    if (pathname.startsWith("/api/")) {
      const authErr = checkAuth(request, env);
      if (authErr) return authErr;
    }

    // GET /api/seen-domains (供无状态采集器去重)
    if (method === "GET" && pathname === "/api/seen-domains") {
      const seen = await loadSeenDomains(env.DB);
      const domains = [...seen].sort();
      return jsonResponse({ count: domains.length, domains });
    }

    // POST /api/ingest/daily (接收外部采集器验真结果：LLM 精炼、存 R2 CSV、写 D1、Resend 发信)
    if (method === "POST" && pathname === "/api/ingest/daily") {
      let body: {
        dateStr?: string;
        lookbackDays?: number[];
        stats?: Partial<DailyStats>;
        stores?: StoreResult[];
        dryRun?: boolean;
      };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, 400);
      }

      const dateStr =
        typeof body.dateStr === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.dateStr)
          ? body.dateStr
          : formatUtcDate();
      const dryRun = Boolean(body.dryRun);
      const lookbackDays =
        Array.isArray(body.lookbackDays) && body.lookbackDays.length > 0
          ? body.lookbackDays
          : parseLookbackDays(env.LOOKBACK_DAYS);
      const stats: DailyStats = {
        scanned: Math.max(0, Number(body.stats?.scanned ?? 0)),
        dnsMatched: Math.max(0, Number(body.stats?.dnsMatched ?? 0)),
      };
      const sorted = sortVerifiedStores(Array.isArray(body.stores) ? body.stores : []);

      if (env.LLM_API_KEY && sorted.length > 0) {
        await enrichCommentariesWithLlm(
          sorted,
          env.LLM_API_KEY,
          env.LLM_BASE_URL,
          env.LLM_MODEL
        );
      }

      const csvContent = buildDailyCsv(sorted);
      const csvKey = dryRun
        ? `reports/dry-run/shopify_stores_${dateStr}_${crypto.randomUUID()}.csv`
        : `reports/daily/shopify_stores_${dateStr}.csv`;
      await env.BUCKET.put(csvKey, csvContent, {
        httpMetadata: { contentType: "text/csv; charset=utf-8" },
      });

      let dbInserted = 0;
      if (!dryRun) {
        dbInserted = await saveDailyResultsToDb(env.DB, dateStr, sorted, stats, lookbackDays);
      } else {
        log("ingest/daily 处于 dryRun 模式，跳过写入 D1");
      }

      const sendEmptyEmail = parseBool(env.SEND_EMPTY_EMAIL, true);
      let emailInfo: { sent: boolean; id?: string; reason?: string };
      if (dryRun) {
        emailInfo = { sent: false, reason: "dry_run" };
      } else if (sorted.length === 0 && !sendEmptyEmail) {
        emailInfo = { sent: false, reason: "empty_skipped" };
      } else {
        emailInfo = await sendResendEmail({
          apiKey: env.RESEND_API_KEY,
          from: env.RESEND_FROM,
          to: env.EMAIL_TO,
          subject: `[Shopify日报] ${dateStr} 新增 ${sorted.length} 个真实独立站`,
          html: buildDailyEmailHtml(dateStr, sorted, stats),
          text: buildDailyEmailText(dateStr, sorted, stats),
          csvFilename: `shopify_stores_${dateStr}.csv`,
          csvContent,
        });
      }

      return jsonResponse({
        dateStr,
        dryRun,
        stats,
        verifiedCount: sorted.length,
        highIntentCount: sorted.filter(
          (s) => s.score >= 70 || (s.pixels.length > 0 && s.score >= 55)
        ).length,
        dbInserted,
        csvKey,
        domains: sorted.map((s) => s.domain),
        email: emailInfo,
      });
    }

    // GET /api/weekly/targets (供无状态采集器获取待探测站点)
    if (method === "GET" && pathname === "/api/weekly/targets") {
      const maxStores = Math.max(
        0,
        Number.parseInt(url.searchParams.get("maxStores") ?? "0", 10) || 0
      );
      const checkDate = formatUtcDate();
      const { stores } = await loadStoresAndPrevChecks(env.DB, checkDate, maxStores);
      return jsonResponse({ checkDate, count: stores.length, stores });
    }

    // POST /api/ingest/weekly (接收外部探测结果，存入 R2 并启动 WeeklyTrafficWorkflow)
    if (method === "POST" && pathname === "/api/ingest/weekly") {
      let body: {
        checkDate?: string;
        dryRun?: boolean;
        probes?: LiveStoreProbe[];
      };
      try {
        body = (await request.json()) as typeof body;
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, 400);
      }

      const probes = Array.isArray(body.probes) ? body.probes : [];
      if (probes.length === 0) {
        return jsonResponse({ error: "probes array is empty" }, 400);
      }
      const checkDate =
        typeof body.checkDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.checkDate)
          ? body.checkDate
          : formatUtcDate();
      const dryRun = Boolean(body.dryRun);
      const probesR2Key = `tmp/weekly-ingest/${crypto.randomUUID()}.json`;
      await env.BUCKET.put(probesR2Key, JSON.stringify(probes), {
        httpMetadata: { contentType: "application/json" },
      });

      const instance = await env.WEEKLY_WORKFLOW.create({
        params: { dryRun, checkDate, probesR2Key },
      });
      return jsonResponse(
        {
          id: instance.id,
          workflow: "weekly",
          checkDate,
          dryRun,
          probeCount: probes.length,
          status: await instance.status(),
        },
        202
      );
    }

    // POST /api/trigger/daily
    if (method === "POST" && pathname === "/api/trigger/daily") {
      let body: DailyWorkflowParams = {};
      try {
        body = (await request.json()) as DailyWorkflowParams;
      } catch {
        // allow empty body
      }
      const instance = await env.DAILY_WORKFLOW.create({ params: body });
      return jsonResponse(
        { id: instance.id, workflow: "daily", status: await instance.status() },
        202
      );
    }

    // POST /api/trigger/weekly
    if (method === "POST" && pathname === "/api/trigger/weekly") {
      let body: WeeklyWorkflowParams = {};
      try {
        body = (await request.json()) as WeeklyWorkflowParams;
      } catch {
        // allow empty body
      }
      const instance = await env.WEEKLY_WORKFLOW.create({ params: body });
      return jsonResponse(
        { id: instance.id, workflow: "weekly", status: await instance.status() },
        202
      );
    }

    // GET /api/workflows/:type/:id
    const wfMatch = pathname.match(/^\/api\/workflows\/(daily|weekly)\/([^/]+)$/);
    if (method === "GET" && wfMatch) {
      const [, wfType, id] = wfMatch;
      const binding = wfType === "daily" ? env.DAILY_WORKFLOW : env.WEEKLY_WORKFLOW;
      const instance = await binding.get(id);
      return jsonResponse({ id, workflow: wfType, status: await instance.status() });
    }

    // GET /api/stores
    if (method === "GET" && pathname === "/api/stores") {
      const minScore = Number.parseInt(url.searchParams.get("minScore") ?? "0", 10) || 0;
      const category = (url.searchParams.get("category") ?? "").trim();
      const country = (url.searchParams.get("country") ?? "").trim();
      const limit = Math.min(200, Math.max(1, Number.parseInt(url.searchParams.get("limit") ?? "50", 10) || 50));
      const offset = Math.max(0, Number.parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);

      const conditions: string[] = ["score >= ?"];
      const binds: unknown[] = [minScore];
      if (category) {
        conditions.push("category = ?");
        binds.push(category);
      }
      if (country) {
        conditions.push("brand_country LIKE ?");
        binds.push(`%${country}%`);
      }
      binds.push(limit, offset);

      const res = await env.DB.prepare(
        `SELECT * FROM stores
         WHERE ${conditions.join(" AND ")}
         ORDER BY discovered_date DESC, score DESC
         LIMIT ? OFFSET ?`
      )
        .bind(...binds)
        .all();
      return jsonResponse({
        limit,
        offset,
        count: res.results?.length ?? 0,
        items: res.results ?? [],
      });
    }

    // GET /api/runs
    if (method === "GET" && pathname === "/api/runs") {
      const limit = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get("limit") ?? "30", 10) || 30));
      const res = await env.DB.prepare(
        "SELECT * FROM daily_runs ORDER BY id DESC LIMIT ?"
      )
        .bind(limit)
        .all();
      return jsonResponse({ count: res.results?.length ?? 0, items: res.results ?? [] });
    }

    // GET /api/weekly
    if (method === "GET" && pathname === "/api/weekly") {
      const dateParam = (url.searchParams.get("date") ?? "").trim();
      let targetDate = dateParam;
      if (!targetDate) {
        const latest = await env.DB.prepare(
          "SELECT MAX(check_date) AS max_date FROM weekly_traffic_checks"
        ).first<{ max_date: string | null }>();
        targetDate = latest?.max_date ?? "";
      }
      if (!targetDate) return jsonResponse({ checkDate: null, count: 0, items: [] });
      const res = await env.DB.prepare(
        `SELECT * FROM weekly_traffic_checks
         WHERE check_date = ?
         ORDER BY traffic_score DESC, domain ASC`
      )
        .bind(targetDate)
        .all();
      return jsonResponse({
        checkDate: targetDate,
        count: res.results?.length ?? 0,
        items: res.results ?? [],
      });
    }

    // GET /api/email-draft/:runId (读取并删除周报邮件草稿，供采集器在 Worker 未配发信密钥时回退发送)
    const draftMatch = pathname.match(/^\/api\/email-draft\/([^/]+)$/);
    if (method === "GET" && draftMatch) {
      const runId = draftMatch[1];
      const key = `tmp/email-draft/${runId}.json`;
      const obj = await env.BUCKET.get(key);
      if (!obj) return jsonResponse({ error: "Draft not found" }, 404);
      const draft = await obj.text();
      await env.BUCKET.delete(key);
      return new Response(draft, {
        status: 200,
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }

    // GET /api/reports/:type/:date
    const repMatch = pathname.match(/^\/api\/reports\/(daily|weekly)\/(\d{4}-\d{2}-\d{2})$/);
    if (method === "GET" && repMatch) {
      const [, repType, repDate] = repMatch;
      const filename =
        repType === "daily"
          ? `shopify_stores_${repDate}.csv`
          : `weekly_traffic_${repDate}.csv`;
      const key = `reports/${repType}/${filename}`;
      const obj = await env.BUCKET.get(key);
      if (!obj) return jsonResponse({ error: "Report not found", key }, 404);
      return new Response(obj.body, {
        status: 200,
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${filename}"`,
        },
      });
    }

    return jsonResponse({ error: "Not found" }, 404);
  },

  async scheduled(controller: ScheduledController, env: Env): Promise<void> {
    log(`收到 Cloudflare Cron 触发: ${controller.cron} @ ${new Date(controller.scheduledTime).toISOString()}`);
    if (controller.cron === "0 12 * * SUN" || controller.cron === "0 12 * * 0") {
      await dispatchGitHubWorkflow(env, "weekly-collector.yml");
    } else {
      await dispatchGitHubWorkflow(env, "daily-collector.yml");
    }
  },
} satisfies ExportedHandler<Env>;
