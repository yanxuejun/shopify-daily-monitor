import {
  TIER_ALIVE,
  TIER_CRUX_ACTIVE,
  TIER_DEAD,
  TIER_GROWING,
  TIER_RANKED,
  type DailyStats,
  type StoreResult,
  type TrafficResult,
} from "../types";
import { base64EncodeUtf8, escapeHtml, fetchWithTimeout, formatRank, log } from "./utils";

export function buildDailyEmailHtml(
  dateStr: string,
  stores: readonly StoreResult[],
  stats: DailyStats
): string {
  const highIntent = stores.filter(
    (s) => s.score >= 70 || (s.pixels.length > 0 && s.score >= 55)
  ).length;
  const withPixels = stores.filter((s) => s.pixels.length > 0).length;

  const cardsHtml = stores.map((s, idx) => {
    const tierBg = s.tier.includes("高意向") ? "#fef2f2" : "#ecfdf5";
    const tierFg = s.tier.includes("高意向") ? "#b91c1c" : "#047857";
    const cleanTitle = (s.title || "").trim();
    const titleHtml =
      cleanTitle && cleanTitle.toLowerCase() !== s.domain.toLowerCase()
        ? `<div style="font-size:13px;color:#111827;margin-top:6px;line-height:1.4;word-break:break-word;overflow-wrap:anywhere;">${escapeHtml(cleanTitle)}</div>`
        : "";

    const pixelsHtml =
      s.pixels.length > 0
        ? `<div style="margin-top:4px;">${s.pixels
            .map(
              (p) =>
                `<span style="display:inline-block;background:#eef2ff;color:#3730a3;border-radius:4px;padding:2px 6px;font-size:11px;margin:4px 4px 0 0;">${escapeHtml(p)}</span>`
            )
            .join(" ")}</div>`
        : `<div style="font-size:12px;color:#9ca3af;margin-top:6px;">像素: -</div>`;

    const truncatedSamples = s.sampleProducts
      .filter(Boolean)
      .map((t) => (t.length > 48 ? `${t.slice(0, 45)}...` : t));
    const samplesHtml =
      truncatedSamples.length > 0
        ? `<div style="font-size:12px;color:#6b7280;margin-top:6px;line-height:1.4;word-break:break-word;overflow-wrap:anywhere;">示例: ${escapeHtml(truncatedSamples.join(" / "))}</div>`
        : "";

    return `
      <div style="border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;margin-bottom:10px;background:#ffffff;box-sizing:border-box;">
        <table style="width:100%;border-collapse:collapse;table-layout:fixed;">
          <tr>
            <td style="vertical-align:top;padding:0;word-break:break-all;overflow-wrap:anywhere;">
              <span style="font-size:12px;color:#6b7280;margin-right:4px;">#${idx + 1}</span>
              <a href="${escapeHtml(s.url)}" target="_blank" style="font-size:15px;color:#2563eb;text-decoration:none;font-weight:600;line-height:1.35;word-break:break-all;overflow-wrap:anywhere;">${escapeHtml(s.domain)}</a>
            </td>
            <td style="vertical-align:top;text-align:right;white-space:nowrap;padding:0 0 0 8px;width:110px;">
              <span style="display:inline-block;background:${tierBg};color:${tierFg};border-radius:999px;padding:2px 8px;font-size:11px;font-weight:600;">
                ${s.score}分 ${escapeHtml(s.tier)}
              </span>
            </td>
          </tr>
        </table>
        ${titleHtml}
        <div style="font-size:12px;color:#4b5563;margin-top:6px;line-height:1.4;word-break:break-word;overflow-wrap:anywhere;">
          商品 <strong>${s.productCount}</strong> 件 · 价格 ${escapeHtml(s.priceRange)}
        </div>
        ${pixelsHtml}
        <div style="background:#f8fafc;border-left:3px solid #3b82f6;border-radius:4px;padding:8px 10px;margin-top:8px;font-size:12px;line-height:1.5;color:#334155;word-break:break-word;overflow-wrap:anywhere;">
          <div><strong>主营：</strong>${escapeHtml(s.productSummary || s.category || "-")}</div>
          <div><strong>品牌：</strong>${escapeHtml(s.brandCountry || "待确认")} · <strong>市场：</strong>${escapeHtml(s.targetMarket || "待确认")}</div>
          <div><strong>点评：</strong>${escapeHtml(s.commentary || "-")}</div>
        </div>
        ${samplesHtml}
      </div>`;
  });

  const listSection =
    cardsHtml.length > 0
      ? cardsHtml.join("")
      : `<div style="padding:20px 14px;text-align:center;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;color:#6b7280;font-size:13px;line-height:1.5;">
          今日未筛选到符合条件的全新真实 Shopify 独立站（可能是当天 NRD 源尚未更新，或新站点仍在密码页阶段，脚本将在后续几天自动复检）。
        </div>`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin:0;padding:12px;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;">
  <div style="max-width:640px;width:100%;margin:0 auto;background:#ffffff;border-radius:10px;padding:16px;box-sizing:border-box;box-shadow:0 1px 3px rgba(0,0,0,0.08);">
    <h2 style="margin:0 0 6px 0;font-size:18px;line-height:1.35;color:#111827;word-break:break-word;">Shopify 每日新增真实独立站日报（${escapeHtml(dateStr)}）</h2>
    <p style="margin:0 0 14px 0;color:#6b7280;font-size:12px;line-height:1.5;">
      仅收录独立自定义域名（已剔除 *.myshopify.com 等免费子域），已过滤密码页、空站及默认测试商品。完整数据见附件 CSV。
    </p>
    <table style="width:100%;table-layout:fixed;border-collapse:separate;border-spacing:6px;margin:0 0 14px 0;">
      <tr>
        <td style="width:50%;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#6b7280;">扫描独立域名</div>
          <div style="font-size:18px;font-weight:700;color:#111827;margin-top:3px;">${stats.scanned.toLocaleString("en-US")}</div>
        </td>
        <td style="width:50%;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#6b7280;">DNS 命中 Shopify</div>
          <div style="font-size:18px;font-weight:700;color:#111827;margin-top:3px;">${stats.dnsMatched.toLocaleString("en-US")}</div>
        </td>
      </tr>
      <tr>
        <td style="width:50%;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#047857;">验真通过新站</div>
          <div style="font-size:18px;font-weight:700;color:#065f46;margin-top:3px;">${stores.length}</div>
        </td>
        <td style="width:50%;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#b91c1c;">高意向 / 装像素</div>
          <div style="font-size:18px;font-weight:700;color:#991b1b;margin-top:3px;">${highIntent} / ${withPixels}</div>
        </td>
      </tr>
    </table>
    ${listSection}
    <p style="margin:14px 0 0 0;font-size:12px;color:#9ca3af;line-height:1.5;">
      本邮件由 Cloudflare Workers (shopify-daily-monitor) 自动发送。未上线的候选域名不会写入历史去重列表，将在后续回溯窗口自动复检。
    </p>
  </div>
</body>
</html>`;
}

export function buildDailyEmailText(
  dateStr: string,
  stores: readonly StoreResult[],
  stats: DailyStats
): string {
  const lines = [
    `Shopify 每日新增真实独立站日报 (${dateStr})`,
    `扫描独立域名: ${stats.scanned} | DNS 命中 Shopify: ${stats.dnsMatched} | 验真通过: ${stores.length}`,
    "-".repeat(60),
  ];
  if (stores.length === 0) {
    lines.push("今日未筛选到符合条件的全新真实 Shopify 独立站。");
  } else {
    stores.forEach((s, idx) => {
      const px = s.pixels.length > 0 ? s.pixels.join(",") : "-";
      lines.push(
        `${idx + 1}. [${s.tier} ${s.score}分] ${s.url} | ${s.title} | 商品:${s.productCount} (${s.priceRange}) | 像素:${px}`
      );
      lines.push(
        `   主营: ${s.productSummary} | 品牌: ${s.brandCountry} | 市场: ${s.targetMarket}`
      );
      lines.push(`   点评: ${s.commentary}`);
    });
  }
  lines.push("-".repeat(60));
  lines.push("完整明细请查看附件 CSV 文件。");
  return lines.join("\n");
}

function renderWeeklyCard(idx: number, r: TrafficResult): string {
  let badgeBg = "#f3f4f6";
  let badgeFg = "#6b7280";
  if (r.trafficTier === TIER_RANKED) {
    badgeBg = "#eff6ff";
    badgeFg = "#1d4ed8";
  } else if (r.trafficTier === TIER_CRUX_ACTIVE) {
    badgeBg = "#f0fdfa";
    badgeFg = "#0f766e";
  } else if (r.trafficTier === TIER_GROWING) {
    badgeBg = "#fef2f2";
    badgeFg = "#b91c1c";
  } else if (r.trafficTier === TIER_ALIVE) {
    badgeBg = "#ecfdf5";
    badgeFg = "#047857";
  }

  const rankParts: string[] = [];
  if (r.trancoRank !== null) {
    rankParts.push(`Tranco #${r.trancoRank.toLocaleString("en-US")}`);
  }
  if (r.cruxRank !== null) {
    rankParts.push(`CrUX ${formatRank(r.cruxRank)}`);
  }
  if (r.majesticRank !== null) {
    const subTxt =
      r.majesticRefSubnets !== null ? ` (${r.majesticRefSubnets}子网)` : "";
    rankParts.push(`Majestic #${r.majesticRank.toLocaleString("en-US")}${subTxt}`);
  }
  const rankLine =
    rankParts.length > 0
      ? `<div style="font-size:12px;color:#1d4ed8;margin-top:4px;word-break:break-word;">榜单：${escapeHtml(rankParts.join(" · "))}</div>`
      : "";

  let cruxLine = "";
  if (r.cruxApiHit) {
    const deviceParts: string[] = [];
    if (r.cruxPhonePct !== null) deviceParts.push(`手机 ${r.cruxPhonePct.toFixed(1)}%`);
    if (r.cruxDesktopPct !== null) deviceParts.push(`电脑 ${r.cruxDesktopPct.toFixed(1)}%`);
    if (r.cruxTabletPct !== null && r.cruxTabletPct >= 1.0) {
      deviceParts.push(`平板 ${r.cruxTabletPct.toFixed(1)}%`);
    }
    const deviceTxt = deviceParts.length > 0 ? ` · ${deviceParts.join(" / ")}` : "";
    const lcpTxt = r.cruxLcpP75 !== null ? ` · LCP ${r.cruxLcpP75}ms` : "";
    cruxLine = `<div style="font-size:12px;color:#0f766e;margin-top:4px;word-break:break-word;">Chrome 真实访客达标${escapeHtml(deviceTxt)}${escapeHtml(lcpTxt)}</div>`;
  }

  const badges: string[] = r.currentPixels.map(
    (p) =>
      `<span style="display:inline-block;background:#eef2ff;color:#3730a3;border-radius:4px;padding:2px 6px;font-size:11px;margin:4px 4px 0 0;">${escapeHtml(p)}</span>`
  );
  for (const app of r.reviewApps.slice(0, 3)) {
    badges.push(
      `<span style="display:inline-block;background:#fef3c7;color:#92400e;border-radius:4px;padding:2px 6px;font-size:11px;margin:4px 4px 0 0;">评论:${escapeHtml(app)}</span>`
    );
  }
  const badgesHtml =
    badges.length > 0 ? `<div style="margin-top:2px;">${badges.join(" ")}</div>` : "";

  const deltaStr =
    r.productDelta !== 0
      ? ` (${r.productDelta > 0 ? `+${r.productDelta}` : r.productDelta})`
      : "";
  const updateStr = r.latestProductUpdate ? ` · 更新 ${r.latestProductUpdate}` : "";
  const notesHtml = r.notes
    ? `<div style="background:#f8fafc;border-left:3px solid #3b82f6;border-radius:4px;padding:6px 9px;margin-top:7px;font-size:12px;line-height:1.45;color:#334155;word-break:break-word;overflow-wrap:anywhere;">${escapeHtml(r.notes)}</div>`
    : "";

  return `
    <div style="border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;margin-bottom:10px;background:#ffffff;box-sizing:border-box;">
      <table style="width:100%;border-collapse:collapse;table-layout:fixed;">
        <tr>
          <td style="vertical-align:top;padding:0;word-break:break-all;overflow-wrap:anywhere;">
            <span style="font-size:12px;color:#6b7280;margin-right:4px;">#${idx}</span>
            <a href="${escapeHtml(r.store.url)}" target="_blank" style="font-size:15px;color:#2563eb;text-decoration:none;font-weight:600;line-height:1.35;word-break:break-all;overflow-wrap:anywhere;">${escapeHtml(r.store.domain)}</a>
          </td>
          <td style="vertical-align:top;text-align:right;white-space:nowrap;padding:0 0 0 8px;width:118px;">
            <span style="display:inline-block;background:${badgeBg};color:${badgeFg};border-radius:999px;padding:2px 8px;font-size:11px;font-weight:600;">
              ${r.trafficScore}分 ${escapeHtml(r.trafficTier.split(" ")[0])}
            </span>
          </td>
        </tr>
      </table>
      <div style="font-size:13px;color:#111827;margin-top:6px;font-weight:600;word-break:break-word;overflow-wrap:anywhere;">
        ${escapeHtml(r.estimatedTraffic)}
      </div>
      ${rankLine}
      ${cruxLine}
      <div style="font-size:12px;color:#4b5563;margin-top:5px;line-height:1.4;word-break:break-word;overflow-wrap:anywhere;">
        ${escapeHtml(r.store.category)} · ${escapeHtml(r.store.brandCountry)} · 商品 ${r.currentProductCount} 件${escapeHtml(deltaStr)}${escapeHtml(updateStr)}
      </div>
      ${badgesHtml}
      ${notesHtml}
    </div>`;
}

export function buildWeeklyEmailHtml(
  checkDate: string,
  results: readonly TrafficResult[],
  prunedDomains: readonly string[] = [],
  pruneWeeks = 3,
  pruneMaxScore = 30
): string {
  const ranked = results.filter((r) => r.trafficTier === TIER_RANKED);
  const cruxActive = results.filter((r) => r.trafficTier === TIER_CRUX_ACTIVE);
  const growing = results.filter((r) => r.trafficTier === TIER_GROWING);
  const alive = results.filter((r) => r.trafficTier === TIER_ALIVE);
  const dead = results.filter((r) => r.trafficTier === TIER_DEAD);

  const highlighted = [...ranked, ...cruxActive, ...growing];
  const shownCards = highlighted.slice(0, 50);
  const cardsHtml = shownCards.map((r, i) => renderWeeklyCard(i + 1, r)).join("");

  const highlightSection =
    highlighted.length > 0
      ? `<h3 style="margin:16px 0 10px 0;font-size:15px;color:#111827;">重点关注：百万榜（${ranked.length}） / CrUX起量（${cruxActive.length}） / 投流增长（${growing.length}）</h3>${cardsHtml}${
          highlighted.length > 50
            ? `<p style="font-size:12px;color:#6b7280;margin:4px 0 12px 0;">（以上展示前 50 个高关注站点，完整 ${highlighted.length} 个见附件 CSV）</p>`
            : ""
        }`
      : `<div style="padding:16px 14px;text-align:center;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;color:#6b7280;font-size:13px;line-height:1.5;margin-top:10px;">
          本周库内站点暂未进入全球公开流量榜或 Chrome 28天真实访问库，也暂无新增投流/评论插件信号。刚上线的新独立站通常需要 1–4 周沉淀流量后才会陆续达标。
        </div>`;

  const aliveSection =
    alive.length > 0
      ? `<h3 style="margin:18px 0 6px 0;font-size:14px;color:#111827;">${TIER_ALIVE}（${alive.length}）</h3>
        <div style="border:1px solid #e5e7eb;border-radius:8px;padding:6px 12px;background:#ffffff;">
          ${alive
            .slice(0, 15)
            .map(
              (r) =>
                `<div style="padding:6px 0;border-bottom:1px solid #f1f5f9;font-size:12px;color:#334155;word-break:break-all;overflow-wrap:anywhere;">
                  <a href="${escapeHtml(r.store.url)}" target="_blank" style="color:#2563eb;text-decoration:none;font-weight:500;">${escapeHtml(r.store.domain)}</a>
                  · ${escapeHtml(r.store.category)} · 商品 ${r.currentProductCount} 件
                </div>`
            )
            .join("")}
          ${
            alive.length > 15
              ? `<div style="font-size:11px;color:#9ca3af;margin-top:6px;">另有 ${alive.length - 15} 个在线站点，详见附件 CSV。</div>`
              : ""
          }
        </div>`
      : "";

  const deadSection =
    dead.length > 0
      ? `<h3 style="margin:18px 0 6px 0;font-size:14px;color:#6b7280;">${TIER_DEAD}（${dead.length}）</h3>
        <div style="border:1px solid #e5e7eb;border-radius:8px;padding:10px 12px;background:#f9fafb;font-size:12px;color:#6b7280;line-height:1.5;word-break:break-all;overflow-wrap:anywhere;">
          ${dead.slice(0, 20).map((r) => escapeHtml(r.store.domain)).join(", ")}${
          dead.length > 20 ? ` 等共 ${dead.length} 个` : ""
        }
        </div>`
      : "";

  const prunedSection =
    prunedDomains.length > 0
      ? `<h3 style="margin:18px 0 6px 0;font-size:14px;color:#6b7280;">🧹 本周自动清理（连续 ${pruneWeeks} 周无流量且评分 &lt; ${pruneMaxScore}）：共 ${prunedDomains.length} 个</h3>
        <div style="border:1px solid #e5e7eb;border-radius:8px;padding:10px 12px;background:#f9fafb;font-size:12px;color:#6b7280;line-height:1.5;word-break:break-all;overflow-wrap:anywhere;">
          ${prunedDomains.slice(0, 20).map((d) => escapeHtml(d)).join(", ")}${
          prunedDomains.length > 20 ? ` 等共 ${prunedDomains.length} 个` : ""
        }（已从 D1 数据库移除，但保留在去重列表中避免重复收录）
        </div>`
      : "";

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin:0;padding:12px;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;">
  <div style="max-width:640px;width:100%;margin:0 auto;background:#ffffff;border-radius:10px;padding:16px;box-sizing:border-box;box-shadow:0 1px 3px rgba(0,0,0,0.08);">
    <h2 style="margin:0 0 6px 0;font-size:18px;line-height:1.35;color:#111827;">Shopify 独立站每周流量追踪报告（${escapeHtml(checkDate)}）</h2>
    <p style="margin:0 0 14px 0;color:#6b7280;font-size:12px;line-height:1.5;">
      数据源：Tranco Top 1M、Google CrUX 榜与单域 API（覆盖 1500万+ 真实访问站）、Majestic 外链榜，叠加像素/评论插件/商品变化检测。完整明细见附件 CSV。
    </p>
    <table style="width:100%;table-layout:fixed;border-collapse:separate;border-spacing:6px;margin:0 0 12px 0;">
      <tr>
        <td style="width:50%;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#6b7280;">库内总站点</div>
          <div style="font-size:18px;font-weight:700;color:#111827;margin-top:3px;">${results.length}</div>
        </td>
        <td style="width:50%;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#1d4ed8;">🚀 百万榜 / 📈 CrUX起量</div>
          <div style="font-size:18px;font-weight:700;color:#1e40af;margin-top:3px;">${ranked.length} / ${cruxActive.length}</div>
        </td>
      </tr>
      <tr>
        <td style="width:50%;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#b91c1c;">🔥 投流/增长中</div>
          <div style="font-size:18px;font-weight:700;color:#991b1b;margin-top:3px;">${growing.length}</div>
        </td>
        <td style="width:50%;background:#f3f4f6;border:1px solid #e5e7eb;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#4b5563;">⚪ 疑似停运</div>
          <div style="font-size:18px;font-weight:700;color:#374151;margin-top:3px;">${dead.length}</div>
        </td>
      </tr>
    </table>
    ${highlightSection}
    ${aliveSection}
    ${deadSection}
    ${prunedSection}
    <p style="margin:16px 0 0 0;font-size:12px;color:#9ca3af;line-height:1.5;">
      提示：全球公开榜单（Tranco/CrUX）通常只覆盖月访客数百至千级以上的站点；连续 ${pruneWeeks} 周无流量且评分 &lt; ${pruneMaxScore} 的站点会自动从数据库剔除。本报告由 Cloudflare Workers 每周日北京时间 20:00 自动发送。
    </p>
  </div>
</body>
</html>`;
}

export function buildWeeklyEmailText(
  checkDate: string,
  results: readonly TrafficResult[],
  prunedDomains: readonly string[] = [],
  pruneWeeks = 3,
  pruneMaxScore = 30
): string {
  const ranked = results.filter((r) => r.trafficTier === TIER_RANKED);
  const cruxActive = results.filter((r) => r.trafficTier === TIER_CRUX_ACTIVE);
  const growing = results.filter((r) => r.trafficTier === TIER_GROWING);
  const dead = results.filter((r) => r.trafficTier === TIER_DEAD);
  const lines = [
    `Shopify 独立站每周流量追踪报告 (${checkDate})`,
    `总站点: ${results.length} | 百万榜: ${ranked.length} | CrUX起量: ${cruxActive.length} | 投流/增长中: ${growing.length} | 疑似停运: ${dead.length}`,
    "-".repeat(60),
  ];
  [...ranked, ...cruxActive, ...growing].slice(0, 50).forEach((r, idx) => {
    lines.push(
      `${idx + 1}. [${r.trafficTier} ${r.trafficScore}分] ${r.store.url} | ${r.estimatedTraffic} | 商品:${r.currentProductCount} | ${r.notes}`
    );
  });
  if (prunedDomains.length > 0) {
    lines.push("-".repeat(60));
    lines.push(
      `本周自动清理（连续 ${pruneWeeks} 周无流量且评分 < ${pruneMaxScore}）: ${prunedDomains.length} 个`
    );
    lines.push(prunedDomains.slice(0, 20).join(", "));
  }
  lines.push("-".repeat(60));
  lines.push("完整明细请查看附件 CSV 文件。");
  return lines.join("\n");
}

export interface SendResendParams {
  apiKey?: string;
  from?: string;
  to?: string;
  subject: string;
  html: string;
  text: string;
  csvFilename?: string;
  csvContent?: string;
}

export async function sendResendEmail(params: SendResendParams): Promise<{
  sent: boolean;
  id?: string;
  reason?: string;
}> {
  const apiKey = (params.apiKey ?? "").trim();
  const recipients = (params.to ?? "")
    .split(",")
    .map((r) => r.trim())
    .filter(Boolean);

  if (!apiKey) {
    log("未配置 RESEND_API_KEY，跳过发送邮件。");
    return { sent: false, reason: "missing_resend_api_key" };
  }
  if (recipients.length === 0) {
    log("未配置 EMAIL_TO，跳过发送邮件。");
    return { sent: false, reason: "missing_email_to" };
  }

  const from = (params.from ?? "").trim() || "Shopify Monitor <onboarding@resend.dev>";
  const payload: Record<string, unknown> = {
    from,
    to: recipients,
    subject: params.subject,
    html: params.html,
    text: params.text,
  };
  if (params.csvFilename && params.csvContent !== undefined) {
    payload.attachments = [
      {
        filename: params.csvFilename,
        content: base64EncodeUtf8(params.csvContent),
      },
    ];
  }

  log(`正在通过 Resend API 发送邮件至 ${recipients.join(", ")}（发件人: ${from}）...`);
  const resp = await fetchWithTimeout(
    "https://api.resend.com/emails",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "User-Agent": "shopify-daily-monitor-worker/2.0",
      },
      body: JSON.stringify(payload),
    },
    30_000
  );

  const respText = await resp.text();
  if (resp.status === 200 || resp.status === 201) {
    let id = "unknown";
    try {
      const parsed = JSON.parse(respText) as { id?: string };
      if (parsed.id) id = parsed.id;
    } catch {
      // ignore
    }
    log(`Resend 邮件发送成功！id=${id}`);
    return { sent: true, id };
  }

  throw new Error(`Resend API 发送失败 (HTTP ${resp.status}): ${respText}`);
}
