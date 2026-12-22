import { DEFAULT_HEADERS, PIXEL_RULES, type StoreResult } from "../types";
import { analyzeStore, detectLanguage } from "./analyze";
import {
  extractFooterText,
  extractHtmlLang,
  extractJsonLdLocation,
  extractMainPolicyText,
  extractMetaDescription,
  extractSitemapProductUrls,
  extractTitle,
} from "./html";
import {
  computeStoreTier,
  detectMarkers,
  fetchShopifyWithRetry,
  formatPriceRange,
  isDemoProduct,
  matchesBaseDomain,
  runWithConcurrency,
  sleep,
} from "./utils";

const POLICY_PATHS = [
  "/policies/refund-policy",
  "/policies/privacy-policy",
  "/policies/terms-of-service",
  "/policies/shipping-policy",
];

const POLICY_ENRICH_PATHS = [
  "/policies/contact-information",
  "/policies/terms-of-service",
  "/policies/legal-notice",
];

const GENERIC_TITLES = new Set(["my store", "shopify", "online store", "store", "home"]);

const CURRENCY_RE =
  /Shopify\.currency[\s\S]{0,120}?"active"\s*:\s*"([A-Z]{3})"/i;
const SHOPIFY_COUNTRY_RE =
  /(?:Shopify\.country\s*=\s*|"country"\s*:\s*)["']([A-Z]{2})["']/;

export function computeStoreScore(params: {
  productCount: number;
  productsWithImages: number;
  productsSource: string;
  pixels: string[];
  hasPolicy: boolean;
  hasDomainEmail: boolean;
  title: string;
}): number {
  let score = 0;
  if (params.productCount >= 3) score += 25;
  if (params.productCount >= 10) score += 10;
  if (
    params.productsWithImages >= 2 ||
    (params.productsSource === "sitemap" && params.productCount >= 3)
  ) {
    score += 15;
  }
  if (params.pixels.length >= 1) score += 25;
  if (params.pixels.length >= 2) score += 10;
  if (params.hasPolicy) score += 5;
  if (params.hasDomainEmail) score += 5;
  const cleanTitle = params.title.trim().toLowerCase();
  if (cleanTitle && !GENERIC_TITLES.has(cleanTitle)) score += 5;
  return Math.min(score, 100);
}

interface ProductsInfo {
  productCount: number;
  productsWithImages: number;
  productsSource: string;
  sampleTitles: string[];
  priceRange: string;
  productTypes: string[];
  extraKeywords: string;
}

async function fetchProductsInfo(
  finalHost: string,
  currency: string
): Promise<ProductsInfo> {
  const productsUrl = `https://${finalHost}/products.json?limit=20`;
  try {
    const resp = await fetchShopifyWithRetry(
      productsUrl,
      { headers: DEFAULT_HEADERS, redirect: "follow" },
      12_000
    );
    if (resp.ok) {
      const data = (await resp.json()) as { products?: unknown };
      if (data && Array.isArray(data.products)) {
        let validCount = 0;
        let withImages = 0;
        const sampleTitles: string[] = [];
        const prices: number[] = [];
        const typeCounts = new Map<string, number>();
        const extraParts: string[] = [];

        for (const item of data.products) {
          if (!item || typeof item !== "object") continue;
          const prod = item as Record<string, unknown>;
          const pTitle = String(prod.title ?? "").trim();
          if (isDemoProduct(pTitle)) continue;

          validCount++;
          if (sampleTitles.length < 3) sampleTitles.push(pTitle);

          const pType = String(prod.product_type ?? "").trim();
          if (pType) typeCounts.set(pType, (typeCounts.get(pType) ?? 0) + 1);

          const vendor = String(prod.vendor ?? "").trim();
          if (vendor && extraParts.length < 20) extraParts.push(vendor);

          if (Array.isArray(prod.tags)) {
            for (const t of prod.tags.slice(0, 5)) {
              const s = String(t ?? "").trim();
              if (s) extraParts.push(s);
            }
          } else if (typeof prod.tags === "string" && prod.tags.trim()) {
            extraParts.push(prod.tags.trim().slice(0, 120));
          }

          if (Array.isArray(prod.images) && prod.images.length > 0) {
            withImages++;
          }

          if (Array.isArray(prod.variants)) {
            for (const v of prod.variants) {
              if (!v || typeof v !== "object") continue;
              const priceVal = Number.parseFloat(String((v as Record<string, unknown>).price ?? ""));
              if (Number.isFinite(priceVal) && priceVal > 0) {
                prices.push(priceVal);
              }
            }
          }
        }

        const topTypes = [...typeCounts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 5)
          .map(([t]) => t);

        return {
          productCount: validCount,
          productsWithImages: withImages,
          productsSource: "products.json",
          sampleTitles,
          priceRange: formatPriceRange(prices, currency),
          productTypes: topTypes,
          extraKeywords: extraParts.join(" ").slice(0, 1000),
        };
      }
    }
  } catch {
    // fallback to sitemap
  }

  const sitemapUrl = `https://${finalHost}/sitemap_products_1.xml`;
  try {
    const resp = await fetchShopifyWithRetry(
      sitemapUrl,
      { headers: DEFAULT_HEADERS, redirect: "follow" },
      12_000
    );
    if (resp.ok) {
      const xmlText = await resp.text();
      const productUrls = extractSitemapProductUrls(xmlText);
      if (productUrls.length > 0) {
        const sampleSlugs = productUrls.slice(0, 3).map((u) => {
          const slug = u.replace(/\/+$/, "").split("/products/").pop() ?? "";
          return slug
            .replace(/-/g, " ")
            .replace(/\b\w/g, (c) => c.toUpperCase());
        });
        return {
          productCount: productUrls.length,
          productsWithImages: 0,
          productsSource: "sitemap",
          sampleTitles: sampleSlugs,
          priceRange: "-",
          productTypes: [],
          extraKeywords: "",
        };
      }
    }
  } catch {
    // ignore
  }

  return {
    productCount: 0,
    productsWithImages: 0,
    productsSource: "none",
    sampleTitles: [],
    priceRange: "-",
    productTypes: [],
    extraKeywords: "",
  };
}

async function fetchPolicyText(finalHost: string): Promise<string> {
  const collected: string[] = [];
  for (const path of POLICY_ENRICH_PATHS) {
    try {
      const resp = await fetchShopifyWithRetry(
        `https://${finalHost}${path}`,
        { headers: DEFAULT_HEADERS, redirect: "follow" },
        8_000
      );
      if (!resp.ok) continue;
      const htmlStr = await resp.text();
      const clean = extractMainPolicyText(htmlStr);
      if (clean) collected.push(clean);
      if (path === "/policies/contact-information" && collected.length > 0) break;
    } catch {
      continue;
    }
  }
  return collected.join(" ");
}

export async function verifySingleStore(
  domain: string,
  minProducts: number,
  minScore: number,
  requirePixel: boolean,
  paceMs = 250
): Promise<StoreResult | null> {
  let finalHost = "";
  let body = "";
  let hdrs: Headers;

  try {
    if (paceMs > 0) {
      await sleep(paceMs + Math.floor(Math.random() * 150));
    }
    const resp = await fetchShopifyWithRetry(
      `https://${domain}/`,
      { headers: DEFAULT_HEADERS, redirect: "follow" },
      15_000
    );
    if (resp.status !== 200) return null;
    const finalUrl = resp.url || `https://${domain}/`;
    const parsed = new URL(finalUrl);
    if (parsed.pathname.toLowerCase().includes("/password")) return null;
    finalHost = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    if (!finalHost || matchesBaseDomain(finalHost, ["myshopify.com"])) return null;
    hdrs = resp.headers;
    body = await resp.text();
  } catch {
    return null;
  }

  const bodyLower = body.toLowerCase();
  const isShopifyHdr =
    hdrs.has("x-shopid") ||
    hdrs.has("x-shopify-stage") ||
    (hdrs.get("powered-by") ?? "").toLowerCase().includes("shopify");
  const isShopifyBody =
    bodyLower.includes("cdn.shopify.com") ||
    bodyLower.includes("shopify.shop") ||
    bodyLower.includes("shopify-section");
  if (!isShopifyHdr && !isShopifyBody) return null;

  const title = extractTitle(body);
  const description = extractMetaDescription(body);
  const currencyMatch = body.match(CURRENCY_RE);
  const currency = currencyMatch ? currencyMatch[1].toUpperCase() : "";

  const pixels = detectMarkers(bodyLower, PIXEL_RULES);
  const hasPolicy = POLICY_PATHS.some((p) => bodyLower.includes(p));
  const cleanHost = finalHost.startsWith("www.") ? finalHost.slice(4) : finalHost;
  const hasDomainEmail =
    bodyLower.includes(`@${cleanHost}`) || bodyLower.includes(`@${domain}`);

  const productsInfo = await fetchProductsInfo(finalHost, currency);
  const score = computeStoreScore({
    productCount: productsInfo.productCount,
    productsWithImages: productsInfo.productsWithImages,
    productsSource: productsInfo.productsSource,
    pixels,
    hasPolicy,
    hasDomainEmail,
    title,
  });

  if (productsInfo.productCount < minProducts) return null;
  if (score < minScore) return null;
  if (requirePixel && pixels.length === 0) return null;

  const sampleTextForLang = [title, description, productsInfo.sampleTitles.join(" ")].join(" ");
  const language = detectLanguage(extractHtmlLang(body), body, sampleTextForLang);
  const scMatch = body.match(SHOPIFY_COUNTRY_RE);
  const shopifyCountry = scMatch ? scMatch[1].toUpperCase() : "";
  const hreflangMatches = bodyLower.match(/\bhreflang\s*=/g);
  const hasMultiMarket =
    bodyLower.includes('name="country_code"') ||
    bodyLower.includes("localization-form") ||
    (hreflangMatches ? hreflangMatches.length >= 2 : false);

  const jsonldLoc = extractJsonLdLocation(body);
  const footerText = extractFooterText(body);

  let analysis = analyzeStore({
    domain,
    title,
    description,
    currency,
    language,
    productCount: productsInfo.productCount,
    priceRange: productsInfo.priceRange,
    pixels,
    sampleProducts: productsInfo.sampleTitles,
    productTypes: productsInfo.productTypes,
    extraKeywords: productsInfo.extraKeywords,
    evidenceText: footerText,
    jsonldLoc,
    shopifyCountry,
    hasMultiMarket,
  });

  if (!analysis.isHardCountry) {
    const policyText = await fetchPolicyText(finalHost);
    if (policyText) {
      analysis = analyzeStore({
        domain,
        title,
        description,
        currency,
        language,
        productCount: productsInfo.productCount,
        priceRange: productsInfo.priceRange,
        pixels,
        sampleProducts: productsInfo.sampleTitles,
        productTypes: productsInfo.productTypes,
        extraKeywords: productsInfo.extraKeywords,
        evidenceText: `${footerText} ${policyText}`,
        jsonldLoc,
        shopifyCountry,
        hasMultiMarket,
      });
    }
  }

  return {
    domain,
    url: `https://${finalHost}/`,
    title: title || domain,
    description,
    currency,
    productCount: productsInfo.productCount,
    productsWithImages: productsInfo.productsWithImages,
    productsSource: productsInfo.productsSource,
    priceRange: productsInfo.priceRange,
    pixels,
    hasPolicy,
    hasDomainEmail,
    score,
    tier: computeStoreTier(score, pixels),
    sampleProducts: productsInfo.sampleTitles,
    productTypes: productsInfo.productTypes,
    language,
    category: analysis.category,
    productSummary: analysis.productSummary,
    brandCountry: analysis.brandCountry,
    targetMarket: analysis.targetMarket,
    commentary: analysis.commentary,
  };
}

export async function verifyStoresBatch(
  domains: readonly string[],
  concurrency: number,
  minProducts: number,
  minScore: number,
  requirePixel: boolean,
  paceMs = 250
): Promise<StoreResult[]> {
  if (domains.length === 0) return [];
  const results = await runWithConcurrency(domains, concurrency, (d) =>
    verifySingleStore(d, minProducts, minScore, requirePixel, paceMs)
  );
  return results.filter((r): r is StoreResult => r !== null);
}

export function sortVerifiedStores(stores: StoreResult[]): StoreResult[] {
  return [...stores].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.pixels.length !== a.pixels.length) return b.pixels.length - a.pixels.length;
    return b.productCount - a.productCount;
  });
}
