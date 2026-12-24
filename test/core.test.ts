import { describe, expect, it } from "vitest";
import { gzipSync, zipSync, strToU8 } from "fflate";
import { analyzeStore, classifyCategory, detectLanguage } from "../src/lib/analyze";
import { buildDailyCsv, buildWeeklyCsv } from "../src/lib/csv";
import { isShopifyDns, isShopifyIpv4 } from "../src/lib/dns";
import {
  extractFooterText,
  extractHtmlLang,
  extractJsonLdLocation,
  extractMetaDescription,
  extractSitemapProductUrls,
  extractTitle,
} from "../src/lib/html";
import { extractDomainsFromZipBytes } from "../src/lib/nrd";
import {
  matchCruxFromGzipStream,
  matchMajesticFromCsvStream,
  matchTrancoFromStream,
} from "../src/lib/rankings";
import {
  computeStoreTier,
  formatPriceRange,
  formatRank,
  isDemoProduct,
  normalizeDomain,
  parseLookbackDays,
} from "../src/lib/utils";
import { computeStoreScore } from "../src/lib/verify";
import { parseDnsxJsonLines } from "../collector/dnsx";
import {
  buildTrafficResultFromProbe,
  classifyTrafficAndScore,
  isDomainStale,
  selectCruxCandidates,
  shouldQueryCruxApi,
} from "../src/lib/weekly";
import {
  TIER_ALIVE,
  TIER_CRUX_ACTIVE,
  TIER_GROWING,
  TIER_RANKED,
  type StoreResult,
  type TrafficResult,
} from "../src/types";

function bytesToStream(bytes: Uint8Array, chunkSize = 16): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkSize) {
        controller.enqueue(bytes.subarray(i, Math.min(i + chunkSize, bytes.length)));
      }
      controller.close();
    },
  });
}

describe("utils", () => {
  it("normalizes valid independent domains and filters platform subdomains", () => {
    expect(normalizeDomain("https://www.Example-Store.COM/products")).toBe(
      "example-store.com"
    );
    expect(normalizeDomain("demo.myshopify.com")).toBeNull();
    expect(normalizeDomain("foo.wixsite.com")).toBeNull();
    expect(normalizeDomain("bar.myshopline.com")).toBeNull();
    expect(normalizeDomain("# comment.com")).toBeNull();
    expect(normalizeDomain("not-a-domain")).toBeNull();
  });

  it("parses lookback days and filters demo products", () => {
    expect(parseLookbackDays("1, 2, 3, 2, 7")).toEqual([1, 2, 3, 7]);
    expect(parseLookbackDays("")).toEqual([1, 3]);
    expect(isDemoProduct("The Complete Snowboard")).toBe(true);
    expect(isDemoProduct("Example T-Shirt")).toBe(true);
    expect(isDemoProduct("Organic Matcha Tea Set")).toBe(false);
  });

  it("formats ranks, prices and tiers", () => {
    expect(formatRank(10000)).toBe("Top 10K");
    expect(formatRank(123456)).toBe("#123,456");
    expect(formatRank(1000000)).toBe("Top 1M");
    expect(formatPriceRange([19.9, 49.5], "USD")).toBe("USD 19.90-49.50");
    expect(formatPriceRange([25], "EUR")).toBe("EUR 25.00");
    expect(computeStoreTier(70, [])).toBe("🔥 高意向");
    expect(computeStoreTier(55, ["Meta"])).toBe("🔥 高意向");
    expect(computeStoreTier(55, [])).toBe("✅ 真实新站");
  });
});

describe("dns", () => {
  it("matches Shopify IPv4 CIDR 23.227.32.0/19 and CNAME roots", () => {
    expect(isShopifyIpv4("23.227.38.65")).toBe(true);
    expect(isShopifyIpv4("23.227.32.0")).toBe(true);
    expect(isShopifyIpv4("23.227.63.255")).toBe(true);
    expect(isShopifyIpv4("23.227.64.1")).toBe(false);
    expect(isShopifyIpv4("104.21.1.2")).toBe(false);
    expect(isShopifyDns(["23.227.38.32"], [])).toBe(true);
    expect(isShopifyDns([], ["shops.myshopify.com."])).toBe(true);
    expect(isShopifyDns(["1.1.1.1"], ["example.cloudfront.net."])).toBe(false);
  });
});

describe("html & analyze & verify", () => {
  const sampleHtml = `
    <html lang="fr-FR">
      <head>
        <title>  Atelier Lumière &amp; Co  </title>
        <meta name="description" content="Soins visage naturels livrés en France." />
        <script type="application/ld+json">
          {"@type":"Organization","address":{"addressCountry":"FR","addressRegion":"Île-de-France"}}
        </script>
      </head>
      <body>
        <main>Main content</main>
        <footer>© 2026 Atelier Lumière, Paris, France</footer>
      </body>
    </html>
  `;

  it("extracts title, meta description, lang, JSON-LD and footer text", () => {
    expect(extractTitle(sampleHtml)).toBe("Atelier Lumière & Co");
    expect(extractMetaDescription(sampleHtml)).toContain("Soins visage");
    expect(extractHtmlLang(sampleHtml)).toBe("fr-FR");
    expect(extractJsonLdLocation(sampleHtml)).toEqual({
      addressCountry: "FR",
      addressRegion: "Île-de-France",
    });
    expect(extractFooterText(sampleHtml)).toContain("Paris");
  });

  it("extracts sitemap product URLs", () => {
    const xml = `<urlset><url><loc>https://a.com/</loc></url><url><loc>https://a.com/products/silk-serum</loc></url></urlset>`;
    expect(extractSitemapProductUrls(xml)).toEqual(["https://a.com/products/silk-serum"]);
  });

  it("classifies categories, language and brand/market analysis", () => {
    expect(classifyCategory("organic retinol serum skincare routine")).toBe("美妆护肤");
    expect(detectLanguage("", "", "רכב מושב לרכב")).toBe("he");
    const res = analyzeStore({
      domain: "atelierlumiere.fr",
      title: "Atelier Lumière",
      description: "Skincare serum",
      currency: "EUR",
      language: "fr",
      productCount: 12,
      priceRange: "EUR 29.00-59.00",
      pixels: ["Meta", "Google"],
      sampleProducts: ["Vitamin C Serum", "Clay Mask"],
      productTypes: ["Skincare"],
      jsonldLoc: { addressCountry: "FR" },
    });
    expect(res.category).toBe("美妆护肤");
    expect(res.brandCountry).toBe("法国");
    expect(res.targetMarket).toContain("法语欧洲市场");
    expect(res.isHardCountry).toBe(true);
    expect(res.commentary).toContain("Meta/Google");
  });

  it("computes store score accurately", () => {
    expect(
      computeStoreScore({
        productCount: 12,
        productsWithImages: 10,
        productsSource: "products.json",
        pixels: ["Meta", "Google"],
        hasPolicy: true,
        hasDomainEmail: true,
        title: "Awesome Brand",
      })
    ).toBe(100);
    expect(
      computeStoreScore({
        productCount: 4,
        productsWithImages: 2,
        productsSource: "products.json",
        pixels: [],
        hasPolicy: true,
        hasDomainEmail: false,
        title: "My Store",
      })
    ).toBe(45);
  });
});

describe("streaming parsers (NRD zip, Tranco zip, CrUX gz, Majestic csv)", () => {
  it("extracts independent domains from WhoisDS-style ZIP", () => {
    const zipBytes = zipSync({
      "domain-names.txt": strToU8("newbrand1.com\nfoo.myshopify.com\nwww.newbrand2.shop\n"),
    });
    const set = extractDomainsFromZipBytes(zipBytes);
    expect([...set].sort()).toEqual(["newbrand1.com", "newbrand2.shop"]);
  });

  it("matches Tranco ZIP, CrUX GZIP and Majestic CSV in streaming mode", async () => {
    const targets = new Set(["alpha.com", "beta.shop"]);

    const trancoZip = zipSync({
      "top-1m.csv": strToU8("1,google.com\n42500,alpha.com\n999999,other.net\n"),
    });
    expect(await matchTrancoFromStream(bytesToStream(trancoZip, 12), targets)).toEqual({
      "alpha.com": 42500,
    });

    const cruxGz = gzipSync(
      strToU8("origin,rank\nhttps://www.beta.shop,500000\nhttps://example.org,10000\n")
    );
    expect(await matchCruxFromGzipStream(bytesToStream(cruxGz, 10), targets)).toEqual({
      "beta.shop": 500000,
    });

    const majesticCsv = strToU8(
      "GlobalRank,TldRank,Domain,TLD,RefSubNets,RefIPs\n1,1,google.com,com,9999,9999\n8888,123,alpha.com,com,35,50\n"
    );
    expect(await matchMajesticFromCsvStream(bytesToStream(majesticCsv, 15), targets)).toEqual({
      "alpha.com": [8888, 35],
    });
  });
});

describe("weekly classification, pruning & CSV", () => {
  const baseStore = {
    domain: "shop-a.com",
    url: "https://shop-a.com/",
    title: "Shop A",
    category: "美妆护肤",
    brandCountry: "美国",
    targetMarket: "北美/英语区市场（USD）",
    initialProductCount: 5,
    priceRange: "USD 20.00-50.00",
    initialPixels: ["Meta"],
    discoveredDate: "2026-12-20",
    initialScore: 70,
  };

  function makeTraffic(overrides: Partial<TrafficResult>): TrafficResult {
    return {
      store: baseStore,
      finalHost: "shop-a.com",
      isAlive: true,
      httpStatus: 200,
      trancoRank: null,
      cruxRank: null,
      majesticRank: null,
      majesticRefSubnets: null,
      cruxApiHit: false,
      cruxOrigin: "",
      cruxPhonePct: null,
      cruxDesktopPct: null,
      cruxTabletPct: null,
      cruxLcpP75: null,
      trafficTier: TIER_ALIVE,
      estimatedTraffic: "",
      trafficScore: 0,
      currentProductCount: 5,
      productDelta: 0,
      latestProductUpdate: "2026-12-21",
      currentPixels: [],
      newPixels: [],
      reviewApps: [],
      notes: "",
      ...overrides,
    };
  }

  it("classifies ranked, CrUX active, growing and alive tiers", () => {
    const ranked = classifyTrafficAndScore(
      makeTraffic({ trancoRank: 80000, currentPixels: ["Meta", "Google"] }),
      undefined
    );
    expect(ranked.trafficTier).toBe(TIER_RANKED);
    expect(ranked.trafficScore).toBe(90);

    const crux = classifyTrafficAndScore(
      makeTraffic({ cruxApiHit: true, cruxPhonePct: 82.5, reviewApps: ["Judge.me"] }),
      undefined
    );
    expect(crux.trafficTier).toBe(TIER_CRUX_ACTIVE);
    expect(crux.notes).toContain("移动端流量占比高");

    const growing = classifyTrafficAndScore(
      makeTraffic({ currentPixels: ["Meta"] }),
      undefined
    );
    expect(growing.trafficTier).toBe(TIER_GROWING);

    const alive = classifyTrafficAndScore(makeTraffic({}), undefined);
    expect(alive.trafficTier).toBe(TIER_ALIVE);
  });

  it("prunes only when 5 consecutive checks span >= 28 days with no traffic and score < 30", () => {
    const staleRows = [
      { check_date: "2026-12-28", tranco_rank: null, crux_rank: null, majestic_rank: null, crux_api_hit: 0, traffic_score: 10 },
      { check_date: "2026-12-21", tranco_rank: null, crux_rank: null, majestic_rank: null, crux_api_hit: 0, traffic_score: 20 },
      { check_date: "2026-12-14", tranco_rank: null, crux_rank: null, majestic_rank: null, crux_api_hit: 0, traffic_score: 10 },
      { check_date: "2026-12-07", tranco_rank: null, crux_rank: null, majestic_rank: null, crux_api_hit: 0, traffic_score: 10 },
      { check_date: "2026-11-30", tranco_rank: null, crux_rank: null, majestic_rank: null, crux_api_hit: 0, traffic_score: 25 },
    ];
    expect(isDomainStale(staleRows, 5, 30)).toBe(true);

    // 跨度不足 28 天不应清理
    const tooClose = staleRows.map((r, i) => ({
      ...r,
      check_date: `2026-12-0${9 - i}`,
    }));
    expect(isDomainStale(tooClose, 5, 30)).toBe(false);

    // 其中一周有 CrUX 命中不应清理
    const hasCrux = staleRows.map((r, i) =>
      i === 2 ? { ...r, crux_api_hit: 1 } : r
    );
    expect(isDomainStale(hasCrux, 5, 30)).toBe(false);

    // 其中一周因 429 限流失败不应清理
    const has429 = staleRows.map((r, i) =>
      i === 0 ? { ...r, http_status: 429 } : { ...r, http_status: 200 }
    );
    expect(isDomainStale(has429, 5, 30)).toBe(false);

    // 3 周清理规则（时间跨度 >= 14 天）
    const threeWeekStale = [
      { check_date: "2026-12-28", http_status: 200, tranco_rank: null, crux_rank: null, majestic_rank: null, crux_api_hit: 0, traffic_score: 10 },
      { check_date: "2026-12-21", http_status: 200, tranco_rank: null, crux_rank: null, majestic_rank: null, crux_api_hit: 0, traffic_score: 10 },
      { check_date: "2026-12-14", http_status: 200, tranco_rank: null, crux_rank: null, majestic_rank: null, crux_api_hit: 0, traffic_score: 20 },
    ];
    expect(isDomainStale(threeWeekStale, 3, 30)).toBe(true);
    expect(
      isDomainStale(
        threeWeekStale.map((r, i) => ({ ...r, check_date: `2026-12-1${9 - i}` })),
        3,
        30
      )
    ).toBe(false);
  });

  it("filters and prioritizes CrUX API candidates for large store sets", () => {
    const oldStore = { ...baseStore, domain: "old-high.com", discoveredDate: "2026-12-10", initialScore: 70 };
    const youngStore = { ...baseStore, domain: "young-high.com", discoveredDate: "2026-12-23", initialScore: 80 };
    const lowStore = { ...baseStore, domain: "old-low.com", discoveredDate: "2026-12-01", initialScore: 45 };
    const deadStore = { ...baseStore, domain: "old-dead.com", discoveredDate: "2026-12-01", initialScore: 85 };

    const makeProbe = (domain: string, overrides: Record<string, unknown> = {}) => ({
      domain,
      finalHost: domain,
      isAlive: true,
      httpStatus: 200,
      currentProductCount: 5,
      latestProductUpdate: "2026-12-22",
      currentPixels: [],
      newPixels: [],
      reviewApps: [],
      ...overrides,
    });

    const pOldHigh = makeProbe("old-high.com", { currentPixels: ["Meta"] });
    const pYoungHigh = makeProbe("young-high.com", { currentPixels: ["Meta"] });
    const pLow = makeProbe("old-low.com");
    const pDead = makeProbe("old-dead.com", { isAlive: false, httpStatus: 404 });

    expect(shouldQueryCruxApi(oldStore, pOldHigh, "2026-12-24", 7)).toBe(true);
    expect(shouldQueryCruxApi(youngStore, pYoungHigh, "2026-12-24", 7)).toBe(false);
    expect(shouldQueryCruxApi(lowStore, pLow, "2026-12-24", 7)).toBe(false);
    expect(shouldQueryCruxApi(deadStore, pDead, "2026-12-24", 7)).toBe(false);

    const selected = selectCruxCandidates(
      [oldStore, youngStore, lowStore, deadStore],
      [pOldHigh, pYoungHigh, pLow, pDead],
      "2026-12-24",
      7,
      10
    );
    expect(selected.map((p) => p.domain)).toEqual(["old-high.com"]);
  });

  it("parses dnsx JSON output lines accurately", () => {
    const sample = [
      JSON.stringify({ host: "store1.com", a: ["23.227.38.65"] }),
      JSON.stringify({ host: "www.store2.shop", cname: ["shops.myshopify.com."] }),
      JSON.stringify({ host: "other.com", a: ["104.21.1.2"] }),
      "not-json-line",
    ].join("\n");
    expect(parseDnsxJsonLines(sample)).toEqual(["store1.com", "store2.shop"]);
  });

  it("builds traffic result from external live probe and ranking matches", () => {
    const res = buildTrafficResultFromProbe(
      baseStore,
      {
        domain: "shop-a.com",
        finalHost: "shop-a.com",
        isAlive: true,
        httpStatus: 200,
        currentProductCount: 9,
        latestProductUpdate: "2026-12-22",
        currentPixels: ["Meta", "Google"],
        newPixels: ["Google"],
        reviewApps: ["Judge.me"],
      },
      250000,
      null,
      [50000, 12],
      undefined
    );
    expect(res.trafficTier).toBe(TIER_RANKED);
    expect(res.productDelta).toBe(4);
    expect(res.trafficScore).toBe(100);
    expect(res.notes).toContain("新装像素: Google");
    expect(res.notes).toContain("评论插件: Judge.me");
  });

  it("propagates external CrUX API metrics from probe and promotes tier", () => {
    const res = buildTrafficResultFromProbe(
      baseStore,
      {
        domain: "shop-a.com",
        finalHost: "shop-a.com",
        isAlive: true,
        httpStatus: 200,
        currentProductCount: 5,
        latestProductUpdate: "2026-12-22",
        currentPixels: [],
        newPixels: [],
        reviewApps: [],
        cruxApiHit: true,
        cruxOrigin: "https://shop-a.com",
        cruxPhonePct: 80.5,
        cruxDesktopPct: 19.5,
        cruxTabletPct: 0,
        cruxLcpP75: 1420,
      },
      null,
      null,
      null,
      undefined
    );
    expect(res.trafficTier).toBe(TIER_CRUX_ACTIVE);
    expect(res.cruxApiHit).toBe(true);
    expect(res.cruxPhonePct).toBe(80.5);
    expect(res.cruxLcpP75).toBe(1420);
    expect(res.notes).toContain("移动端流量占比高");
  });

  it("builds UTF-8-SIG daily and weekly CSV", () => {
    const s: StoreResult = {
      domain: "shop-a.com",
      url: "https://shop-a.com/",
      title: 'Shop, "A"',
      description: "Line1\nLine2",
      currency: "USD",
      productCount: 5,
      productsWithImages: 5,
      productsSource: "products.json",
      priceRange: "USD 20.00-50.00",
      pixels: ["Meta", "Google"],
      hasPolicy: true,
      hasDomainEmail: true,
      score: 85,
      tier: "🔥 高意向",
      sampleProducts: ["Item 1"],
      productTypes: ["Beauty"],
      language: "en",
      category: "美妆护肤",
      productSummary: "美妆护肤（主打 Item 1 等，共 5 款）",
      brandCountry: "美国",
      targetMarket: "北美/英语区市场（USD）",
      commentary: "测试点评",
    };
    const dailyCsv = buildDailyCsv([s]);
    expect(dailyCsv.startsWith("\uFEFF排名,评级,评分")).toBe(true);
    expect(dailyCsv).toContain('"Shop, ""A"""');

    const weeklyCsv = buildWeeklyCsv([classifyTrafficAndScore(makeTraffic({}), undefined)]);
    expect(weeklyCsv.startsWith("\uFEFF排名,流量分级,活跃评分")).toBe(true);
    expect(weeklyCsv).toContain("shop-a.com");
  });
});
