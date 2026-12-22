import { DEMO_PRODUCT_KEYWORDS } from "../types";

const DOMAIN_RE =
  /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export const EXCLUDED_BASE_DOMAINS = [
  "myshopify.com",
  "shopify.com",
  "wordpress.com",
  "blogspot.com",
  "wixsite.com",
  "weebly.com",
  "squarespace.com",
  "bigcartel.com",
  "github.io",
  "netlify.app",
  "vercel.app",
  "pages.dev",
  "myshoplaza.com",
  "myshopline.com",
];

export function log(msg: string): void {
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
  console.log(`[${ts}] ${msg}`);
}

export function parseBool(value: string | undefined | null, defaultValue = false): boolean {
  if (!value || value.trim() === "") return defaultValue;
  return ["1", "true", "yes", "y", "on"].includes(value.trim().toLowerCase());
}

export function parseIntEnv(value: string | undefined | null, defaultValue: number): number {
  if (!value || value.trim() === "") return defaultValue;
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

export function parseLookbackDays(raw: string | undefined | null): number[] {
  if (!raw || !raw.trim()) return [1, 2, 3, 7];
  const result: number[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const d = Number.parseInt(trimmed, 10);
    if (Number.isFinite(d) && d >= 0 && !result.includes(d)) {
      result.push(d);
    }
  }
  return result.length > 0 ? result : [1, 2, 3, 7];
}

export function formatUtcDate(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function formatUtcTimestamp(date: Date = new Date()): string {
  return date.toISOString().replace("T", " ").slice(0, 19);
}

export function offsetUtcDate(baseDateStr: string, daysAgo: number): string {
  const d = new Date(`${baseDateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return formatUtcDate(d);
}

export function matchesBaseDomain(host: string, baseDomains: readonly string[]): boolean {
  const h = host.toLowerCase().trim().replace(/\.+$/, "");
  for (const base of baseDomains) {
    if (h === base || h.endsWith(`.${base}`)) return true;
  }
  return false;
}

export function normalizeHost(raw: string | undefined | null): string {
  let d = (raw ?? "").trim().toLowerCase();
  if (!d) return "";
  if (d.includes("://")) {
    try {
      d = new URL(d).hostname;
    } catch {
      return "";
    }
  }
  d = d.split("/")[0].split(":")[0].trim().replace(/\.+$/, "");
  if (d.startsWith("www.")) d = d.slice(4);
  return d;
}

export function normalizeDomain(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const d = normalizeHost(trimmed);
  if (!d || !DOMAIN_RE.test(d)) return null;
  if (matchesBaseDomain(d, EXCLUDED_BASE_DOMAINS)) return null;
  return d;
}

export function isDemoProduct(title: string): boolean {
  const t = title.trim().toLowerCase();
  if (!t) return true;
  return DEMO_PRODUCT_KEYWORDS.some((kw) => t.includes(kw));
}

export function splitCsvList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return String(raw)
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x.length > 0 && x !== "-");
}

export function detectMarkers(
  bodyLower: string,
  rules: Record<string, string[]>
): string[] {
  const found: string[] = [];
  for (const [name, markers] of Object.entries(rules)) {
    if (markers.some((m) => bodyLower.includes(m))) {
      found.push(name);
    }
  }
  return found;
}

export function escapeHtml(str: string): string {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

export function base64EncodeUtf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64EncodeAscii(input: string): string {
  return btoa(input);
}

export function formatRank(val: number | null | undefined): string {
  if (val === null || val === undefined) return "-";
  if (val >= 1_000_000) {
    return val % 1_000_000 === 0
      ? `Top ${Math.round(val / 1_000_000)}M`
      : `#${val.toLocaleString("en-US")}`;
  }
  if (
    val >= 1_000 &&
    [1_000, 5_000, 10_000, 50_000, 100_000, 500_000].includes(val)
  ) {
    return `Top ${Math.round(val / 1_000)}K`;
  }
  return `#${val.toLocaleString("en-US")}`;
}

export function formatPriceRange(prices: number[], currency: string): string {
  if (prices.length === 0) return "-";
  let lo = prices[0];
  let hi = prices[0];
  for (let i = 1; i < prices.length; i++) {
    if (prices[i] < lo) lo = prices[i];
    if (prices[i] > hi) hi = prices[i];
  }
  const prefix = currency ? `${currency} ` : "";
  if (Math.abs(lo - hi) < 1e-6) return `${prefix}${lo.toFixed(2)}`;
  return `${prefix}${lo.toFixed(2)}-${hi.toFixed(2)}`;
}

export function computeStoreTier(score: number, pixels: string[]): string {
  if (score >= 70 || (pixels.length >= 1 && score >= 55)) {
    return "🔥 高意向";
  }
  return "✅ 真实新站";
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 15_000
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchShopifyWithRetry(
  url: string,
  init: RequestInit = {},
  timeoutMs = 15_000,
  maxRetries = 2
): Promise<Response> {
  const backoffs = [1500, 3500];
  let lastResp!: Response;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const resp = await fetchWithTimeout(url, init, timeoutMs);
    if (resp.status !== 429 && resp.status !== 503) {
      return resp;
    }
    lastResp = resp;
    if (attempt < maxRetries) {
      const retryAfterRaw = resp.headers.get("retry-after");
      const retrySec = retryAfterRaw ? Number.parseFloat(retryAfterRaw) : NaN;
      const baseMs = Number.isFinite(retrySec) && retrySec > 0
        ? Math.min(retrySec * 1000, 8000)
        : (backoffs[attempt] ?? 3500);
      const jitterMs = Math.floor(Math.random() * 400);
      try {
        await resp.body?.cancel();
      } catch {
        // ignore cancel error
      }
      await sleep(baseMs + jitterMs);
    }
  }
  const ra = lastResp.headers.get("retry-after") ?? "-";
  const srv = lastResp.headers.get("server") ?? "-";
  const ray = lastResp.headers.get("cf-ray") ?? "-";
  log(
    `Shopify 请求重试后仍受限: url=${url} status=${lastResp.status} retry-after=${ra} server=${srv} cf-ray=${ray}`
  );
  return lastResp;
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let cursor = 0;

  async function next(): Promise<void> {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => next()));
  return results;
}

export function chunkArray<T>(items: readonly T[], size: number): T[][] {
  if (items.length === 0) return [];
  const out: T[][] = [];
  const step = Math.max(1, size);
  for (let i = 0; i < items.length; i += step) {
    out.push(items.slice(i, i + step));
  }
  return out;
}

export function safeJsonEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}
