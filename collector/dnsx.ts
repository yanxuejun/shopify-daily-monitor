import { execFileSync } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isShopifyDns } from "../src/lib/dns";
import { log, runWithConcurrency } from "../src/lib/utils";

const DNS_RESOLVERS = [
  "1.1.1.1",
  "1.0.0.1",
  "8.8.8.8",
  "8.8.4.4",
  "9.9.9.9",
  "149.112.112.112",
  "208.67.222.222",
  "208.67.220.220",
  "94.140.14.14",
  "94.140.15.15",
  "76.76.2.0",
  "76.76.10.0",
  "185.228.168.9",
  "185.228.169.9",
  "64.6.64.6",
  "64.6.65.6",
  "4.2.2.1",
  "4.2.2.2",
];

export function parseDnsxJsonLines(stdout: string): string[] {
  const matched = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const host = String(record.host ?? "")
      .toLowerCase()
      .trim()
      .replace(/\.+$/, "");
    const rawA = record.a;
    const rawCname = record.cname;
    const ips = Array.isArray(rawA)
      ? rawA.map((x) => String(x))
      : typeof rawA === "string"
        ? [rawA]
        : [];
    const cnames = Array.isArray(rawCname)
      ? rawCname.map((x) => String(x))
      : typeof rawCname === "string"
        ? [rawCname]
        : [];
    if (isShopifyDns(ips, cnames)) {
      const base = host.startsWith("www.") ? host.slice(4) : host;
      if (base) matched.add(base);
    }
  }
  return [...matched].sort();
}

function findDnsxBinary(): string | null {
  try {
    execFileSync("dnsx", ["-version"], { stdio: "ignore" });
    return "dnsx";
  } catch {
    return null;
  }
}

function runDnsxScan(domains: readonly string[], concurrency: number): string[] {
  const tempDir = mkdtempSync(join(tmpdir(), "shopify-dnsx-"));
  const listPath = join(tempDir, "domains.txt");
  try {
    writeFileSync(listPath, domains.join("\n") + "\n", "utf8");
    log(
      `使用 dnsx UDP 并发探测 ${domains.length} 个独立域名（仅根域 A 记录，${DNS_RESOLVERS.length} 解析器，t=${concurrency}）...`
    );
    const stdout = execFileSync(
      "dnsx",
      [
        "-silent",
        "-a",
        "-resp",
        "-json",
        "-t",
        String(concurrency),
        "-retry",
        "1",
        "-r",
        DNS_RESOLVERS.join(","),
        "-l",
        listPath,
      ],
      {
        encoding: "utf8",
        maxBuffer: 128 * 1024 * 1024,
      }
    );
    return parseDnsxJsonLines(stdout);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function runNodeDnsFallback(
  domains: readonly string[],
  concurrency: number
): Promise<string[]> {
  log(`未检测到 dnsx，回退使用 Node dns/promises 探测 ${domains.length} 个独立域名...`);
  const resolver = new Resolver({ timeout: 2500, tries: 1 });
  resolver.setServers(DNS_RESOLVERS.slice(0, 3));

  const matched = new Set<string>();
  await runWithConcurrency(domains, Math.max(1, concurrency), async (domain) => {
    try {
      const ips = await resolver.resolve4(domain);
      if (isShopifyDns(ips, [])) {
        matched.add(domain);
        return;
      }
    } catch {
      // ignore
    }
    try {
      const cnames = await resolver.resolveCname(`www.${domain}`);
      if (isShopifyDns([], cnames)) {
        matched.add(domain);
      }
    } catch {
      // ignore
    }
  });
  return [...matched].sort();
}

export async function filterShopifyViaDnsx(
  domains: readonly string[],
  concurrency = 500
): Promise<string[]> {
  if (domains.length === 0) return [];
  const started = Date.now();
  const dnsx = findDnsxBinary();
  const matched = dnsx
    ? runDnsxScan(domains, concurrency)
    : await runNodeDnsFallback(domains, Math.min(concurrency, 100));
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  log(`DNS 扫描完成: 探测=${domains.length}, 命中=${matched.length}, 耗时=${elapsed}s`);
  return matched;
}
