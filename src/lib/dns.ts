import { fetchWithTimeout, log, matchesBaseDomain, runWithConcurrency, sleep } from "./utils";

const SHOPIFY_CNAME_ROOTS = ["myshopify.com", "shopify.com"] as const;
// Shopify IPv4 段：23.227.32.0/19（即 23.227.32.0 - 23.227.63.255）
const SHOPIFY_NET_INT = ((23 << 24) | (227 << 16) | (32 << 8) | 0) >>> 0;
const SHOPIFY_NET_MASK = (0xffffffff << 13) >>> 0; // /19

interface DohAnswer {
  name?: string;
  type?: number;
  data?: string;
}

interface DohResponse {
  Status?: number;
  Answer?: DohAnswer[];
}

export function ipv4ToUint32(ip: string): number | null {
  const parts = ip.trim().split(".");
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    result = ((result << 8) | n) >>> 0;
  }
  return result >>> 0;
}

export function isShopifyIpv4(ip: string): boolean {
  const ipInt = ipv4ToUint32(ip);
  if (ipInt === null) return false;
  return (ipInt & SHOPIFY_NET_MASK) >>> 0 === SHOPIFY_NET_INT;
}

export function isShopifyDns(
  ips: readonly string[],
  cnames: readonly string[]
): boolean {
  for (const ip of ips) {
    if (isShopifyIpv4(ip)) return true;
  }
  for (const cname of cnames) {
    if (matchesBaseDomain(cname, SHOPIFY_CNAME_ROOTS)) return true;
  }
  return false;
}

const DOH_ENDPOINTS = [
  (name: string, type: string) =>
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`,
  (name: string, type: string) =>
    `https://dns.google/resolve?name=${encodeURIComponent(name)}&type=${type}`,
];

async function queryDoh(name: string, type: "A" | "CNAME"): Promise<DohResponse | null> {
  for (let attempt = 0; attempt < DOH_ENDPOINTS.length; attempt++) {
    const url = DOH_ENDPOINTS[attempt](name, type);
    try {
      const resp = await fetchWithTimeout(
        url,
        { headers: { Accept: "application/dns-json" } },
        2_500
      );
      if (resp.status === 429 || resp.status >= 500) {
        if (attempt < DOH_ENDPOINTS.length - 1) {
          await sleep(150 * (attempt + 1));
          continue;
        }
        return null;
      }
      if (!resp.ok) return null;
      return (await resp.json()) as DohResponse;
    } catch {
      // 超时或网络异常不重复等待 dns.google，快速跳过死域名
      return null;
    }
  }
  return null;
}

export async function isDomainShopifyViaDoh(domain: string): Promise<boolean> {
  const aRes = await queryDoh(domain, "A");
  if (aRes && Array.isArray(aRes.Answer)) {
    const ips: string[] = [];
    const cnames: string[] = [];
    for (const ans of aRes.Answer) {
      if (!ans.data) continue;
      if (ans.type === 1) ips.push(ans.data);
      else if (ans.type === 5) cnames.push(ans.data);
    }
    if (isShopifyDns(ips, cnames)) return true;
  }

  // NXDOMAIN（Status === 3）表示域名不存在，跳过 www 查询
  if (aRes && aRes.Status === 3) return false;

  const cnameRes = await queryDoh(`www.${domain}`, "CNAME");
  if (cnameRes && Array.isArray(cnameRes.Answer)) {
    const cnames: string[] = [];
    const ips: string[] = [];
    for (const ans of cnameRes.Answer) {
      if (!ans.data) continue;
      if (ans.type === 5) cnames.push(ans.data);
      else if (ans.type === 1) ips.push(ans.data);
    }
    if (isShopifyDns(ips, cnames)) return true;
  }

  return false;
}

export async function filterShopifyDomainsViaDoh(
  domains: readonly string[],
  concurrency = 25
): Promise<string[]> {
  if (domains.length === 0) return [];
  const startedAt = Date.now();
  const flags = await runWithConcurrency(domains, concurrency, (d) =>
    isDomainShopifyViaDoh(d)
  );
  const matched: string[] = [];
  for (let i = 0; i < domains.length; i++) {
    if (flags[i]) matched.push(domains[i]);
  }
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  log(`DoH 分片完成: 探测=${domains.length}, 命中=${matched.length}, 耗时=${elapsedSec}s`);
  return matched;
}
