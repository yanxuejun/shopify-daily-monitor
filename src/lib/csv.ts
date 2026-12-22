import type { StoreResult, TrafficResult } from "../types";
import { formatRank } from "./utils";

function escapeCsvCell(value: unknown): string {
  const str = value === null || value === undefined ? "" : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCsvLine(cells: readonly unknown[]): string {
  return cells.map(escapeCsvCell).join(",");
}

export function buildDailyCsv(stores: readonly StoreResult[]): string {
  const header = [
    "排名",
    "评级",
    "评分",
    "独立域名",
    "访问链接",
    "店铺标题",
    "主营品类",
    "主营产品",
    "品牌国家",
    "面向市场",
    "站点点评",
    "站点语言",
    "商品数",
    "有图商品数",
    "商品来源",
    "价格区间",
    "币种",
    "广告像素",
    "含政策页",
    "含域名邮箱",
    "示例商品",
    "描述",
  ];
  const lines = [toCsvLine(header)];
  stores.forEach((s, i) => {
    lines.push(
      toCsvLine([
        i + 1,
        s.tier,
        s.score,
        s.domain,
        s.url,
        s.title,
        s.category,
        s.productSummary,
        s.brandCountry,
        s.targetMarket,
        s.commentary,
        s.language,
        s.productCount,
        s.productsWithImages,
        s.productsSource,
        s.priceRange,
        s.currency,
        s.pixels.length > 0 ? s.pixels.join(", ") : "-",
        s.hasPolicy ? "是" : "否",
        s.hasDomainEmail ? "是" : "否",
        s.sampleProducts.join(" | "),
        s.description,
      ])
    );
  });
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

export function buildWeeklyCsv(results: readonly TrafficResult[]): string {
  const header = [
    "排名",
    "流量分级",
    "活跃评分",
    "预估月流量",
    "独立域名",
    "访问链接",
    "存活",
    "HTTP状态",
    "Tranco排名",
    "CrUX排名桶",
    "Majestic排名",
    "外链子网数",
    "CrUX真实访问",
    "手机端占比%",
    "桌面端占比%",
    "CrUX匹配Origin",
    "LCP_p75_ms",
    "主营品类",
    "品牌国家",
    "面向市场",
    "当前商品数",
    "商品变化",
    "最新上新日期",
    "当前像素",
    "新增像素",
    "评论插件",
    "变化备注",
    "入库日期",
  ];
  const lines = [toCsvLine(header)];
  results.forEach((r, i) => {
    lines.push(
      toCsvLine([
        i + 1,
        r.trafficTier,
        r.trafficScore,
        r.estimatedTraffic,
        r.store.domain,
        r.store.url,
        r.isAlive ? "是" : "否",
        r.httpStatus,
        r.trancoRank !== null ? r.trancoRank : "-",
        formatRank(r.cruxRank),
        r.majesticRank !== null ? r.majesticRank : "-",
        r.majesticRefSubnets !== null ? r.majesticRefSubnets : "-",
        r.cruxApiHit ? "是" : "否",
        r.cruxPhonePct !== null ? r.cruxPhonePct.toFixed(1) : "-",
        r.cruxDesktopPct !== null ? r.cruxDesktopPct.toFixed(1) : "-",
        r.cruxOrigin || "-",
        r.cruxLcpP75 !== null ? r.cruxLcpP75 : "-",
        r.store.category,
        r.store.brandCountry,
        r.store.targetMarket,
        r.currentProductCount,
        r.productDelta !== 0
          ? r.productDelta > 0
            ? `+${r.productDelta}`
            : `${r.productDelta}`
          : "0",
        r.latestProductUpdate || "-",
        r.currentPixels.length > 0 ? r.currentPixels.join(", ") : "-",
        r.newPixels.length > 0 ? r.newPixels.join(", ") : "-",
        r.reviewApps.length > 0 ? r.reviewApps.join(", ") : "-",
        r.notes || "-",
        r.store.discoveredDate,
      ])
    );
  });
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}
