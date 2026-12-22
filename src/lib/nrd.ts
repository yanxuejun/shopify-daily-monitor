import { Unzip, UnzipInflate } from "fflate";
import { DEFAULT_HEADERS } from "../types";
import {
  base64EncodeAscii,
  fetchWithTimeout,
  log,
  normalizeDomain,
  offsetUtcDate,
} from "./utils";

function isZipMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
  );
}

export function extractDomainsFromZipBytes(raw: Uint8Array): Set<string> {
  const found = new Set<string>();
  if (!isZipMagic(raw)) return found;

  const unzipper = new Unzip();
  unzipper.register(UnzipInflate);

  unzipper.onfile = (file) => {
    if (!file.name.toLowerCase().endsWith(".txt")) return;
    const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });
    let carry = "";

    file.ondata = (err, chunk, final) => {
      if (err) return;
      const text = carry + decoder.decode(chunk, { stream: !final });
      const lines = text.split(/\r?\n/);
      carry = final ? "" : (lines.pop() ?? "");
      for (const line of lines) {
        const d = normalizeDomain(line);
        if (d) found.add(d);
      }
      if (final && carry) {
        const d = normalizeDomain(carry);
        if (d) found.add(d);
        carry = "";
      }
    };
    file.start();
  };

  // 按 256 KB 分块推送，降低峰值内存
  const step = 256 * 1024;
  for (let offset = 0; offset < raw.length; offset += step) {
    const end = Math.min(offset + step, raw.length);
    unzipper.push(raw.subarray(offset, end), end >= raw.length);
  }
  return found;
}

export async function fetchWhoisDsDomains(dateStr: string): Promise<Set<string>> {
  const b64Name = base64EncodeAscii(`${dateStr}.zip`);
  const url = `https://www.whoisds.com/whois-database/newly-registered-domains/${b64Name}/nrd`;
  try {
    const resp = await fetchWithTimeout(
      url,
      { headers: DEFAULT_HEADERS, redirect: "follow" },
      60_000
    );
    if (!resp.ok) {
      log(`WhoisDS ${dateStr} 返回状态码 ${resp.status}，跳过`);
      return new Set();
    }
    const raw = new Uint8Array(await resp.arrayBuffer());
    if (!isZipMagic(raw)) {
      log(`WhoisDS ${dateStr} 返回内容不是有效 ZIP（可能尚未发布），跳过`);
      return new Set();
    }
    const found = extractDomainsFromZipBytes(raw);
    log(`WhoisDS ${dateStr} 获取独立域名 ${found.size} 个`);
    return found;
  } catch (err) {
    log(`WhoisDS ${dateStr} 拉取失败: ${String(err)}`);
    return new Set();
  }
}

export async function fetchWhoisFreaksDomains(
  dateStr: string
): Promise<Set<string>> {
  const url = `https://raw.githubusercontent.com/WhoisFreaks/daily-newly-registered-domains/main/${dateStr}-free-newly-registered-domains.csv`;
  const found = new Set<string>();
  try {
    const resp = await fetchWithTimeout(
      url,
      { headers: DEFAULT_HEADERS, redirect: "follow" },
      60_000
    );
    if (!resp.ok || !resp.body) {
      log(`WhoisFreaks ${dateStr} 返回状态码 ${resp.status}，跳过`);
      return found;
    }

    const reader = resp.body.pipeThrough(new TextDecoderStream()).getReader();
    let carry = "";
    let isFirst = true;
    while (true) {
      const { value, done } = await reader.read();
      const text = carry + (value ?? "");
      const lines = text.split(/\r?\n/);
      carry = done ? "" : (lines.pop() ?? "");
      for (const line of lines) {
        if (isFirst) {
          isFirst = false;
          continue;
        }
        const firstCol = line.split(",")[0];
        const d = normalizeDomain(firstCol);
        if (d) found.add(d);
      }
      if (done) {
        if (!isFirst && carry) {
          const d = normalizeDomain(carry.split(",")[0]);
          if (d) found.add(d);
        }
        break;
      }
    }
    log(`WhoisFreaks ${dateStr} 获取独立域名 ${found.size} 个`);
    return found;
  } catch (err) {
    log(`WhoisFreaks ${dateStr} 拉取失败: ${String(err)}`);
    return found;
  }
}

export async function fetchNrdDomainsForDate(
  dateStr: string
): Promise<Set<string>> {
  const merged = new Set<string>();
  const ds = await fetchWhoisDsDomains(dateStr);
  for (const d of ds) merged.add(d);
  const wf = await fetchWhoisFreaksDomains(dateStr);
  for (const d of wf) merged.add(d);
  return merged;
}

export async function fetchNrdDomains(
  baseDateStr: string,
  lookbackDays: number[]
): Promise<Set<string>> {
  const all = new Set<string>();
  for (const offset of lookbackDays) {
    const targetDate = offsetUtcDate(baseDateStr, offset);
    const daySet = await fetchNrdDomainsForDate(targetDate);
    for (const d of daySet) all.add(d);
  }
  return all;
}
