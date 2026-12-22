export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  DAILY_WORKFLOW: Workflow;
  WEEKLY_WORKFLOW: Workflow;

  // Config vars
  LOOKBACK_DAYS?: string;
  MIN_PRODUCTS?: string;
  MIN_SCORE?: string;
  REQUIRE_PIXEL?: string;
  SEND_EMPTY_EMAIL?: string;
  DNS_CHUNK_SIZE?: string;
  DNS_CONCURRENCY?: string;
  HTTP_BATCH_SIZE?: string;
  HTTP_CONCURRENCY?: string;
  MAX_CANDIDATES?: string;
  PRUNE_CONSECUTIVE_WEEKS?: string;
  PRUNE_MAX_SCORE?: string;
  RESEND_FROM?: string;
  LLM_BASE_URL?: string;
  LLM_MODEL?: string;
  GITHUB_REPO?: string;
  GITHUB_REF?: string;

  // Secrets
  RESEND_API_KEY?: string;
  EMAIL_TO?: string;
  CRUX_API_KEY?: string;
  LLM_API_KEY?: string;
  ADMIN_TOKEN?: string;
  GITHUB_TOKEN?: string;
}

export interface DailyWorkflowParams {
  dryRun?: boolean;
  lookbackDays?: number[];
  minProducts?: number;
  minScore?: number;
  requirePixel?: boolean;
  maxCandidates?: number;
  inputDomains?: string[];
  dateStr?: string;
}

export interface WeeklyWorkflowParams {
  dryRun?: boolean;
  maxStores?: number;
  checkDate?: string;
  probesR2Key?: string;
}

export interface LiveStoreProbe {
  domain: string;
  finalHost: string;
  isAlive: boolean;
  httpStatus: number;
  currentProductCount: number;
  latestProductUpdate: string;
  currentPixels: string[];
  newPixels: string[];
  reviewApps: string[];
  cruxApiHit?: boolean;
  cruxOrigin?: string;
  cruxPhonePct?: number | null;
  cruxDesktopPct?: number | null;
  cruxTabletPct?: number | null;
  cruxLcpP75?: number | null;
}

export interface StoreResult {
  domain: string;
  url: string;
  title: string;
  description: string;
  currency: string;
  productCount: number;
  productsWithImages: number;
  productsSource: string;
  priceRange: string;
  pixels: string[];
  hasPolicy: boolean;
  hasDomainEmail: boolean;
  score: number;
  tier: string;
  sampleProducts: string[];
  productTypes: string[];
  language: string;
  category: string;
  productSummary: string;
  brandCountry: string;
  targetMarket: string;
  commentary: string;
}

export interface DailyStats {
  scanned: number;
  dnsMatched: number;
}

export interface StoreRecord {
  domain: string;
  url: string;
  title: string;
  category: string;
  brandCountry: string;
  targetMarket: string;
  initialProductCount: number;
  priceRange: string;
  initialPixels: string[];
  discoveredDate: string;
  initialScore: number;
}

export interface PrevCheck {
  checkDate: string;
  trancoRank: number | null;
  cruxRank: number | null;
  majesticRank: number | null;
  cruxApiHit: boolean;
  currentProductCount: number;
  currentPixels: string[];
}

export interface TrafficResult {
  store: StoreRecord;
  finalHost: string;
  isAlive: boolean;
  httpStatus: number;
  trancoRank: number | null;
  cruxRank: number | null;
  majesticRank: number | null;
  majesticRefSubnets: number | null;
  cruxApiHit: boolean;
  cruxOrigin: string;
  cruxPhonePct: number | null;
  cruxDesktopPct: number | null;
  cruxTabletPct: number | null;
  cruxLcpP75: number | null;
  trafficTier: string;
  estimatedTraffic: string;
  trafficScore: number;
  currentProductCount: number;
  productDelta: number;
  latestProductUpdate: string;
  currentPixels: string[];
  newPixels: string[];
  reviewApps: string[];
  notes: string;
}

export interface JsonLdLocation {
  addressCountry?: string;
  addressRegion?: string;
  addressLocality?: string;
  telephone?: string;
}

export const TIER_RANKED = "🚀 已上百万榜";
export const TIER_CRUX_ACTIVE = "📈 真实起量(CrUX)";
export const TIER_GROWING = "🔥 投流/增长中";
export const TIER_ALIVE = "🟢 正常在线";
export const TIER_DEAD = "⚪ 疑似停运";

export const TIER_PRIORITY: Record<string, number> = {
  [TIER_RANKED]: 5,
  [TIER_CRUX_ACTIVE]: 4,
  [TIER_GROWING]: 3,
  [TIER_ALIVE]: 2,
  [TIER_DEAD]: 1,
};

export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export const DEFAULT_HEADERS: Record<string, string> = {
  "User-Agent": BROWSER_UA,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

export const PIXEL_RULES: Record<string, string[]> = {
  Meta: ["connect.facebook.net", "fbq("],
  Google: ["googletagmanager.com", "gtag("],
  TikTok: ["analytics.tiktok.com", "ttq."],
  Klaviyo: ["static.klaviyo.com", "klaviyo"],
  Pinterest: ["pintrk(", "s.pinimg.com/ct/"],
  Snap: ["snaptr(", "sc-static.net/scevent"],
};

export const REVIEW_APP_RULES: Record<string, string[]> = {
  "Judge.me": ["judge.me", "jdgm-"],
  Loox: ["loox.io", "loox-rating"],
  Yotpo: ["staticw2.yotpo.com", "yotpo"],
  Okendo: ["okendo.io", "oke-reviews"],
  Stamped: ["stamped.io", "stamped-"],
  "Reviews.io": ["reviews.io", "widget.reviews"],
  Trustpilot: ["trustpilot.com", "tp-widget"],
  AliReviews: ["alireviews", "fireapps.io"],
  Fera: ["fera.ai", "fera-"],
  Vitals: ["vitals.co", "vtls-"],
};

export const DEMO_PRODUCT_KEYWORDS: string[] = [
  "the complete snowboard",
  "the 3p fulfilled snowboard",
  "the collection snowboard",
  "the compare at price snowboard",
  "the archived snowboard",
  "the multi-location snowboard",
  "the out of stock snowboard",
  "the draft snowboard",
  "the videogame snowboard",
  "selling plans ski wax",
  "example t-shirt",
  "sample product",
  "test product",
  "dummy product",
];
