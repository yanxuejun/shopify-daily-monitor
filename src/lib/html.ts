import type { JsonLdLocation } from "../types";
import { decodeHtmlEntities } from "./utils";

function collapseWhitespace(text: string): string {
  return decodeHtmlEntities(text).replace(/\s+/g, " ").trim();
}

export function stripHtmlToText(htmlStr: string): string {
  if (!htmlStr) return "";
  const cleaned = htmlStr
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<[^>]+>/g, " ");
  return collapseWhitespace(cleaned);
}

export function extractTitle(htmlStr: string): string {
  const m = htmlStr.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!m) return "";
  return collapseWhitespace(m[1]).slice(0, 120);
}

export function extractMetaDescription(htmlStr: string): string {
  const metaTags = htmlStr.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of metaTags) {
    if (!/\bname\s*=\s*["']description["']/i.test(tag)) continue;
    const contentMatch =
      tag.match(/\bcontent\s*=\s*"([^"]*)"/i) ??
      tag.match(/\bcontent\s*=\s*'([^']*)'/i) ??
      tag.match(/\bcontent\s*=\s*([^\s>]+)/i);
    if (contentMatch) {
      return collapseWhitespace(contentMatch[1]).slice(0, 240);
    }
  }
  return "";
}

export function extractHtmlLang(htmlStr: string): string {
  const m = htmlStr.match(/<html\b[^>]*\blang\s*=\s*["']?([^"'\s>]+)/i);
  return m ? m[1].trim() : "";
}

export function extractFooterText(htmlStr: string): string {
  const matches = htmlStr.match(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi);
  if (matches && matches.length > 0) {
    const last = matches[matches.length - 1];
    return stripHtmlToText(last).slice(0, 4000);
  }
  const bodyText = stripHtmlToText(htmlStr);
  return bodyText.length > 4000 ? bodyText.slice(-4000) : bodyText;
}

export function extractMainPolicyText(htmlStr: string): string {
  const mainMatch = htmlStr.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  if (mainMatch) {
    return stripHtmlToText(mainMatch[1]).slice(0, 3000);
  }
  const policyMatch = htmlStr.match(
    /<div\b[^>]*class\s*=\s*["'][^"']*shopify-policy[^"']*["'][^>]*>([\s\S]*?)<\/div>/i
  );
  if (policyMatch) {
    return stripHtmlToText(policyMatch[1]).slice(0, 3000);
  }
  const bodyMatch = htmlStr.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  return stripHtmlToText(bodyMatch ? bodyMatch[1] : htmlStr).slice(0, 3000);
}

export function extractJsonLdLocation(htmlStr: string): JsonLdLocation {
  const info: JsonLdLocation = {};
  const scriptRe =
    /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;

  function walk(node: unknown): void {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== "object") return;
    const rec = node as Record<string, unknown>;
    for (const key of [
      "addressCountry",
      "addressRegion",
      "addressLocality",
      "telephone",
    ] as const) {
      const val = rec[key];
      if (typeof val === "string" && val.trim() && !info[key]) {
        info[key] = val.trim();
      } else if (
        key === "addressCountry" &&
        val &&
        typeof val === "object" &&
        typeof (val as Record<string, unknown>).name === "string" &&
        !info.addressCountry
      ) {
        const name = String((val as Record<string, unknown>).name).trim();
        if (name) info.addressCountry = name;
      }
    }
    for (const v of Object.values(rec)) {
      if (v && typeof v === "object") walk(v);
    }
  }

  let match: RegExpExecArray | null;
  while ((match = scriptRe.exec(htmlStr)) !== null) {
    const raw = (match[1] ?? "").trim();
    if (!raw) continue;
    try {
      const parsed: unknown = JSON.parse(raw);
      walk(parsed);
    } catch {
      continue;
    }
  }
  return info;
}

export function extractSitemapProductUrls(xmlStr: string): string[] {
  const urls: string[] = [];
  const locRe = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;
  let match: RegExpExecArray | null;
  while ((match = locRe.exec(xmlStr)) !== null) {
    const u = decodeHtmlEntities(match[1]).trim();
    if (u.includes("/products/")) {
      urls.push(u);
    }
  }
  return urls;
}
