import { Unzip, UnzipInflate } from "fflate";
import { DEFAULT_HEADERS } from "../types";
import { fetchWithTimeout, log, normalizeHost } from "./utils";

export const TRANCO_URL = "https://tranco-list.eu/top-1m.csv.zip";
export const CRUX_URL =
  "https://raw.githubusercontent.com/zakird/crux-top-lists/main/data/global/current.csv.gz";
export const MAJESTIC_URL = "https://downloads.majestic.com/majestic_million.csv";

export type MajesticMatch = [number, number]; // [globalRank, refSubNets]

export async function matchTrancoFromStream(
  body: ReadableStream<Uint8Array>,
  targetDomains: Set<string>
): Promise<Record<string, number>> {
  const matches: Record<string, number> = {};
  const unzipper = new Unzip();
  unzipper.register(UnzipInflate);

  unzipper.onfile = (file) => {
    if (!file.name.toLowerCase().endsWith(".csv")) return;
    const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });
    let carry = "";

    file.ondata = (err, chunk, final) => {
      if (err) return;
      const text = carry + decoder.decode(chunk, { stream: !final });
      const lines = text.split(/\r?\n/);
      carry = final ? "" : (lines.pop() ?? "");
      for (const line of lines) {
        if (!line) continue;
        const commaIdx = line.indexOf(",");
        if (commaIdx <= 0) continue;
        const domain = normalizeHost(line.slice(commaIdx + 1));
        if (targetDomains.has(domain)) {
          const rank = Number.parseInt(line.slice(0, commaIdx).trim(), 10);
          if (Number.isFinite(rank) && (matches[domain] === undefined || rank < matches[domain])) {
            matches[domain] = rank;
          }
        }
      }
      if (final && carry) {
        const commaIdx = carry.indexOf(",");
        if (commaIdx > 0) {
          const domain = normalizeHost(carry.slice(commaIdx + 1));
          if (targetDomains.has(domain)) {
            const rank = Number.parseInt(carry.slice(0, commaIdx).trim(), 10);
            if (Number.isFinite(rank) && (matches[domain] === undefined || rank < matches[domain])) {
              matches[domain] = rank;
            }
          }
        }
        carry = "";
      }
    };
    file.start();
  };

  const reader = body.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      unzipper.push(new Uint8Array(0), true);
      break;
    }
    if (value && value.byteLength > 0) {
      unzipper.push(value, false);
    }
  }
  return matches;
}

export async function matchCruxFromGzipStream(
  body: ReadableStream<Uint8Array>,
  targetDomains: Set<string>
): Promise<Record<string, number>> {
  const matches: Record<string, number> = {};
  const textStream = body
    .pipeThrough(new DecompressionStream("gzip"))
    .pipeThrough(new TextDecoderStream());
  const reader = textStream.getReader();
  let carry = "";
  let lineIdx = 0;

  while (true) {
    const { value, done } = await reader.read();
    const text = carry + (value ?? "");
    const lines = text.split(/\r?\n/);
    carry = done ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      if (lineIdx === 0 && line.toLowerCase().startsWith("origin")) {
        lineIdx++;
        continue;
      }
      lineIdx++;
      const commaIdx = line.indexOf(",");
      if (commaIdx <= 0) continue;
      const domain = normalizeHost(line.slice(0, commaIdx));
      if (targetDomains.has(domain)) {
        const rank = Number.parseInt(line.slice(commaIdx + 1).trim(), 10);
        if (Number.isFinite(rank) && (matches[domain] === undefined || rank < matches[domain])) {
          matches[domain] = rank;
        }
      }
    }
    if (done) {
      if (carry) {
        const commaIdx = carry.indexOf(",");
        if (commaIdx > 0) {
          const domain = normalizeHost(carry.slice(0, commaIdx));
          if (targetDomains.has(domain)) {
            const rank = Number.parseInt(carry.slice(commaIdx + 1).trim(), 10);
            if (Number.isFinite(rank) && (matches[domain] === undefined || rank < matches[domain])) {
              matches[domain] = rank;
            }
          }
        }
      }
      break;
    }
  }
  return matches;
}

export async function matchMajesticFromCsvStream(
  body: ReadableStream<Uint8Array>,
  targetDomains: Set<string>
): Promise<Record<string, MajesticMatch>> {
  const matches: Record<string, MajesticMatch> = {};
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let carry = "";
  let headerParsed = false;
  let globalRankIdx = 0;
  let domainIdx = 2;
  let refSubIdx = 4;

  const parseLine = (line: string): void => {
    if (!line) return;
    if (!headerParsed) {
      const cols = line.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
      const g = cols.indexOf("GlobalRank");
      const d = cols.indexOf("Domain");
      const r = cols.indexOf("RefSubNets");
      if (g >= 0) globalRankIdx = g;
      if (d >= 0) domainIdx = d;
      if (r >= 0) refSubIdx = r;
      headerParsed = true;
      return;
    }
    const parts = line.split(",");
    if (parts.length <= Math.max(globalRankIdx, domainIdx)) return;
    const rawDom = parts[domainIdx].replace(/^"|"$/g, "");
    const domain = normalizeHost(rawDom);
    if (!targetDomains.has(domain)) return;
    const gRank = Number.parseInt(parts[globalRankIdx].replace(/^"|"$/g, ""), 10);
    const refSub =
      refSubIdx < parts.length
        ? Number.parseInt(parts[refSubIdx].replace(/^"|"$/g, ""), 10)
        : 0;
    if (Number.isFinite(gRank) && gRank > 0) {
      const prev = matches[domain];
      if (!prev || gRank < prev[0]) {
        matches[domain] = [gRank, Number.isFinite(refSub) ? refSub : 0];
      }
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    const text = carry + (value ?? "");
    const lines = text.split(/\r?\n/);
    carry = done ? "" : (lines.pop() ?? "");
    for (const line of lines) parseLine(line);
    if (done) {
      if (carry) parseLine(carry);
      break;
    }
  }
  return matches;
}

export async function fetchTrancoMatches(
  targetDomains: Set<string>
): Promise<Record<string, number>> {
  if (targetDomains.size === 0) return {};
  try {
    const resp = await fetchWithTimeout(
      TRANCO_URL,
      { headers: DEFAULT_HEADERS, redirect: "follow" },
      120_000
    );
    if (!resp.ok || !resp.body) {
      log(`Tranco Top 1M 下载失败: HTTP ${resp.status}，跳过`);
      return {};
    }
    const matches = await matchTrancoFromStream(resp.body, targetDomains);
    log(`Tranco Top 1M 命中库内域名: ${Object.keys(matches).length} 个`);
    return matches;
  } catch (err) {
    log(`Tranco Top 1M 匹配异常（跳过）: ${String(err)}`);
    return {};
  }
}

export async function fetchCruxListMatches(
  targetDomains: Set<string>
): Promise<Record<string, number>> {
  if (targetDomains.size === 0) return {};
  try {
    const resp = await fetchWithTimeout(
      CRUX_URL,
      { headers: DEFAULT_HEADERS, redirect: "follow" },
      120_000
    );
    if (!resp.ok || !resp.body) {
      log(`Google CrUX 榜下载失败: HTTP ${resp.status}，跳过`);
      return {};
    }
    const matches = await matchCruxFromGzipStream(resp.body, targetDomains);
    log(`Google CrUX 榜命中库内域名: ${Object.keys(matches).length} 个`);
    return matches;
  } catch (err) {
    log(`Google CrUX 榜匹配异常（跳过）: ${String(err)}`);
    return {};
  }
}

export async function fetchMajesticMatches(
  targetDomains: Set<string>
): Promise<Record<string, MajesticMatch>> {
  if (targetDomains.size === 0) return {};
  try {
    const resp = await fetchWithTimeout(
      MAJESTIC_URL,
      { headers: DEFAULT_HEADERS, redirect: "follow" },
      120_000
    );
    if (!resp.ok || !resp.body) {
      log(`Majestic Million 下载失败: HTTP ${resp.status}，跳过`);
      return {};
    }
    const matches = await matchMajesticFromCsvStream(resp.body, targetDomains);
    log(`Majestic Million 命中库内域名: ${Object.keys(matches).length} 个`);
    return matches;
  } catch (err) {
    log(`Majestic Million 匹配异常（跳过）: ${String(err)}`);
    return {};
  }
}
