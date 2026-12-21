#!/usr/bin/env python3
"""
每日新增 Shopify 独立站（仅自定义域名）监控与邮件通知脚本。

流程：
1. 拉取每日新注册域名（NRD）：WhoisDS + WhoisFreaks（支持 --input-file 本地输入）
2. 过滤平台子域名（只保留独立域名）并扣除已推送的历史域名
3. 使用 dnsx（或 dnspython 回退）极速筛出指向 Shopify 的候选域名
4. 异步 HTTP 验真：排除密码页/测试商品/跳转 myshopify，检测像素与合规信息并打分
5. 导出 UTF-8-SIG CSV，更新已推送记录，并发送 HTML 汇总邮件（附带 CSV）
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import csv
import html
import io
import ipaddress
import json
import os
import re
import shutil
import smtplib
import subprocess
import tempfile
import zipfile
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from email import encoders
from email.header import Header
from email.mime.base import MIMEBase
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path
from typing import Iterable
from urllib.parse import urlparse
import xml.etree.ElementTree as ET

import aiohttp
from bs4 import BeautifulSoup
import dns.asyncresolver
from dotenv import load_dotenv

# ---------------------------------------------------------------------------
# 常量配置
# ---------------------------------------------------------------------------

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
OUTPUT_DIR = BASE_DIR / "output"
SEEN_FILE = DATA_DIR / "seen_domains.txt"

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

DEFAULT_HEADERS = {
    "User-Agent": BROWSER_UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
}

DOMAIN_RE = re.compile(
    r"^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$"
)

EXCLUDED_BASE_DOMAINS = (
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
)

SHOPIFY_IP_NETWORK = ipaddress.ip_network("23.227.32.0/19")
SHOPIFY_CNAME_ROOTS = ("myshopify.com", "shopify.com")
DNS_RESOLVERS = ["1.1.1.1", "8.8.8.8", "9.9.9.9", "208.67.222.222"]

DEMO_PRODUCT_KEYWORDS = (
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
)

POLICY_PATHS = (
    "/policies/refund-policy",
    "/policies/privacy-policy",
    "/policies/terms-of-service",
    "/policies/shipping-policy",
)

PIXEL_RULES: dict[str, tuple[str, ...]] = {
    "Meta": ("connect.facebook.net", "fbq("),
    "Google": ("googletagmanager.com", "gtag("),
    "TikTok": ("analytics.tiktok.com", "ttq."),
    "Klaviyo": ("static.klaviyo.com", "klaviyo"),
    "Pinterest": ("pintrk(", "s.pinimg.com/ct/"),
    "Snap": ("snaptr(", "sc-static.net/scevent"),
}

CURRENCY_RE = re.compile(
    r"Shopify\.currency[\s\S]{0,120}?\"active\"\s*:\s*\"([A-Z]{3})\"",
    re.IGNORECASE,
)

GENERIC_TITLES = {"my store", "shopify", "online store", "store", "home"}


# ---------------------------------------------------------------------------
# 数据结构与工具函数
# ---------------------------------------------------------------------------


@dataclass
class StoreResult:
    domain: str
    url: str
    title: str
    description: str
    currency: str
    product_count: int
    products_with_images: int
    products_source: str
    price_range: str
    pixels: list[str] = field(default_factory=list)
    has_policy: bool = False
    has_domain_email: bool = False
    score: int = 0
    sample_products: list[str] = field(default_factory=list)

    @property
    def tier(self) -> str:
        if self.score >= 70 or (len(self.pixels) >= 1 and self.score >= 55):
            return "🔥 高意向"
        return "✅ 真实新站"


def log(msg: str) -> None:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    print(f"[{ts}] {msg}", flush=True)


def parse_bool(value: str | None, default: bool = False) -> bool:
    if value is None or value.strip() == "":
        return default
    return value.strip().lower() in {"1", "true", "yes", "y", "on"}


def parse_int(value: str | None, default: int) -> int:
    if value is None or value.strip() == "":
        return default
    try:
        return int(value.strip())
    except ValueError:
        return default


def parse_lookback_days(raw: str | None) -> list[int]:
    if not raw or not raw.strip():
        return [1, 2, 3, 7]
    result: list[int] = []
    for part in raw.split(","):
        part = part.strip()
        if not part:
            continue
        try:
            d = int(part)
            if d >= 0 and d not in result:
                result.append(d)
        except ValueError:
            continue
    return result or [1, 2, 3, 7]


def matches_base_domain(host: str, base_domains: Iterable[str]) -> bool:
    host = host.lower().strip().rstrip(".")
    for base in base_domains:
        if host == base or host.endswith("." + base):
            return True
    return False


def normalize_domain(raw: str) -> str | None:
    if not raw:
        return None
    d = raw.strip().lower()
    if not d or d.startswith("#"):
        return None
    if "://" in d:
        parsed = urlparse(d)
        d = parsed.hostname or ""
    d = d.split("/")[0].split(":")[0].strip().rstrip(".")
    if d.startswith("www."):
        d = d[4:]
    if not d or not DOMAIN_RE.match(d):
        return None
    if matches_base_domain(d, EXCLUDED_BASE_DOMAINS):
        return None
    return d


def load_seen_domains(path: Path) -> set[str]:
    if not path.exists():
        return set()
    seen: set[str] = set()
    with path.open("r", encoding="utf-8", errors="ignore") as f:
        for line in f:
            d = normalize_domain(line)
            if d:
                seen.add(d)
    return seen


def append_seen_domains(path: Path, domains: Iterable[str]) -> None:
    items = sorted(set(domains))
    if not items:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as f:
        for d in items:
            f.write(f"{d}\n")


def load_domains_from_file(path: Path) -> set[str]:
    if not path.exists():
        raise FileNotFoundError(f"输入文件不存在: {path}")
    domains: set[str] = set()
    with path.open("r", encoding="utf-8", errors="ignore") as f:
        for line in f:
            token = line.split(",")[0].strip()
            d = normalize_domain(token)
            if d:
                domains.add(d)
    return domains


# ---------------------------------------------------------------------------
# 步骤 1：拉取每日新注册域名（NRD）
# ---------------------------------------------------------------------------


async def _fetch_whoisds(session: aiohttp.ClientSession, date_str: str) -> set[str]:
    zip_name = f"{date_str}.zip"
    b64_name = base64.b64encode(zip_name.encode("utf-8")).decode("utf-8")
    url = f"https://www.whoisds.com/whois-database/newly-registered-domains/{b64_name}/nrd"
    found: set[str] = set()
    try:
        async with session.get(url, headers=DEFAULT_HEADERS, allow_redirects=True) as resp:
            if resp.status != 200:
                log(f"WhoisDS {date_str} 返回状态码 {resp.status}，跳过")
                return found
            raw = await resp.read()
    except Exception as exc:
        log(f"WhoisDS {date_str} 拉取失败: {exc}")
        return found

    buf = io.BytesIO(raw)
    if not zipfile.is_zipfile(buf):
        log(f"WhoisDS {date_str} 返回内容不是有效 ZIP（可能当天数据尚未发布），跳过")
        return found

    try:
        with zipfile.ZipFile(buf) as zf:
            for name in zf.namelist():
                if not name.lower().endswith(".txt"):
                    continue
                with zf.open(name) as entry:
                    for raw_line in entry:
                        line = raw_line.decode("utf-8", errors="ignore")
                        d = normalize_domain(line)
                        if d:
                            found.add(d)
    except Exception as exc:
        log(f"WhoisDS {date_str} 解压失败: {exc}")
        return set()

    log(f"WhoisDS {date_str} 获取独立域名 {len(found)} 个")
    return found


async def _fetch_whoisfreaks(session: aiohttp.ClientSession, date_str: str) -> set[str]:
    url = (
        "https://raw.githubusercontent.com/WhoisFreaks/daily-newly-registered-domains"
        f"/main/{date_str}-free-newly-registered-domains.csv"
    )
    found: set[str] = set()
    try:
        async with session.get(url, headers=DEFAULT_HEADERS, allow_redirects=True) as resp:
            if resp.status != 200:
                log(f"WhoisFreaks {date_str} 返回状态码 {resp.status}，跳过")
                return found
            text = await resp.text(encoding="utf-8", errors="ignore")
    except Exception as exc:
        log(f"WhoisFreaks {date_str} 拉取失败: {exc}")
        return found

    reader = csv.reader(io.StringIO(text))
    for idx, row in enumerate(reader):
        if idx == 0 or not row:
            continue
        d = normalize_domain(row[0])
        if d:
            found.add(d)

    log(f"WhoisFreaks {date_str} 获取独立域名 {len(found)} 个")
    return found


async def fetch_nrd_domains(lookback_days: list[int]) -> set[str]:
    today_utc = datetime.now(timezone.utc).date()
    all_domains: set[str] = set()
    timeout = aiohttp.ClientTimeout(total=60)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        tasks = []
        for offset in lookback_days:
            date_str = (today_utc - timedelta(days=offset)).strftime("%Y-%m-%d")
            tasks.append(_fetch_whoisds(session, date_str))
            tasks.append(_fetch_whoisfreaks(session, date_str))
        results = await asyncio.gather(*tasks, return_exceptions=True)
        for res in results:
            if isinstance(res, set):
                all_domains.update(res)
            elif isinstance(res, Exception):
                log(f"NRD 拉取任务异常: {res}")
    return all_domains


# ---------------------------------------------------------------------------
# 步骤 2：DNS 极速筛出指向 Shopify 的候选域名
# ---------------------------------------------------------------------------


def is_shopify_dns(ips: Iterable[str], cnames: Iterable[str]) -> bool:
    for ip_str in ips:
        try:
            ip_obj = ipaddress.ip_address(ip_str.strip())
            if isinstance(ip_obj, ipaddress.IPv4Address) and ip_obj in SHOPIFY_IP_NETWORK:
                return True
        except ValueError:
            continue
    for cname in cnames:
        if matches_base_domain(cname, SHOPIFY_CNAME_ROOTS):
            return True
    return False


def _filter_shopify_dns_dnsx(domains: list[str], dnsx_path: str, concurrency: int) -> list[str]:
    matched: set[str] = set()
    with tempfile.NamedTemporaryFile(mode="w", suffix=".txt", delete=False, encoding="utf-8") as tmp:
        tmp_path = tmp.name
        for d in domains:
            tmp.write(f"{d}\n")
            tmp.write(f"www.{d}\n")

    try:
        cmd = [
            dnsx_path,
            "-silent",
            "-a",
            "-cname",
            "-resp",
            "-json",
            "-t",
            str(concurrency),
            "-retry",
            "1",
            "-r",
            ",".join(DNS_RESOLVERS),
            "-l",
            tmp_path,
        ]
        log(f"使用 dnsx 探测 {len(domains)} 个独立域名（含 www 子域）...")
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="ignore",
            check=False,
        )
        if proc.returncode != 0:
            log(f"dnsx 返回非零退出码 {proc.returncode}: {proc.stderr.strip()[:300]}")
        for line in proc.stdout.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            host = str(record.get("host", "")).lower().strip().rstrip(".")
            ips = record.get("a") or []
            cnames = record.get("cname") or []
            if isinstance(ips, str):
                ips = [ips]
            if isinstance(cnames, str):
                cnames = [cnames]
            if is_shopify_dns(ips, cnames):
                base = host[4:] if host.startswith("www.") else host
                if base:
                    matched.add(base)
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass

    return sorted(matched)


async def _filter_shopify_dns_dnspython(domains: list[str], concurrency: int) -> list[str]:
    log(f"未检测到 dnsx，回退使用 dnspython 异步探测 {len(domains)} 个独立域名...")
    resolver = dns.asyncresolver.Resolver(configure=False)
    resolver.nameservers = DNS_RESOLVERS[:3]
    resolver.lifetime = 3.0
    resolver.timeout = 2.0

    sem = asyncio.Semaphore(max(1, concurrency))
    matched: set[str] = set()

    async def check_one(domain: str) -> None:
        async with sem:
            ips: list[str] = []
            cnames: list[str] = []
            try:
                ans_a = await resolver.resolve(domain, "A")
                ips = [r.to_text() for r in ans_a]
            except Exception:
                pass
            if is_shopify_dns(ips, cnames):
                matched.add(domain)
                return
            try:
                ans_cname = await resolver.resolve(f"www.{domain}", "CNAME")
                cnames = [r.to_text() for r in ans_cname]
            except Exception:
                pass
            if is_shopify_dns(ips, cnames):
                matched.add(domain)

    batch_size = 2000
    for i in range(0, len(domains), batch_size):
        batch = domains[i : i + batch_size]
        await asyncio.gather(*(check_one(d) for d in batch), return_exceptions=True)

    return sorted(matched)


async def filter_shopify_dns(domains: list[str], concurrency: int) -> list[str]:
    if not domains:
        return []
    dnsx_path = shutil.which("dnsx")
    if dnsx_path:
        return await asyncio.to_thread(_filter_shopify_dns_dnsx, domains, dnsx_path, concurrency)
    return await _filter_shopify_dns_dnspython(domains, concurrency)


# ---------------------------------------------------------------------------
# 步骤 3：HTTP 验真与真实度打分
# ---------------------------------------------------------------------------


def _is_demo_product(title: str) -> bool:
    t = title.strip().lower()
    if not t:
        return True
    return any(kw in t for kw in DEMO_PRODUCT_KEYWORDS)


def _format_price_range(prices: list[float], currency: str) -> str:
    if not prices:
        return "-"
    lo, hi = min(prices), max(prices)
    prefix = f"{currency} " if currency else ""
    if abs(lo - hi) < 1e-6:
        return f"{prefix}{lo:.2f}"
    return f"{prefix}{lo:.2f}-{hi:.2f}"


def _detect_pixels(body_lower: str) -> list[str]:
    found: list[str] = []
    for name, markers in PIXEL_RULES.items():
        if any(m in body_lower for m in markers):
            found.append(name)
    return found


def _compute_score(
    product_count: int,
    products_with_images: int,
    products_source: str,
    pixels: list[str],
    has_policy: bool,
    has_domain_email: bool,
    title: str,
) -> int:
    score = 0
    if product_count >= 3:
        score += 25
    if product_count >= 10:
        score += 10
    if products_with_images >= 2 or (products_source == "sitemap" and product_count >= 3):
        score += 15
    if len(pixels) >= 1:
        score += 25
    if len(pixels) >= 2:
        score += 10
    if has_policy:
        score += 5
    if has_domain_email:
        score += 5
    clean_title = title.strip().lower()
    if clean_title and clean_title not in GENERIC_TITLES:
        score += 5
    return min(score, 100)


async def _fetch_products_info(
    session: aiohttp.ClientSession,
    final_host: str,
    currency: str,
) -> tuple[int, int, str, list[str], str]:
    """返回 (product_count, products_with_images, products_source, sample_titles, price_range)."""
    products_url = f"https://{final_host}/products.json?limit=20"
    try:
        async with session.get(products_url, headers=DEFAULT_HEADERS, allow_redirects=True) as resp:
            if resp.status == 200:
                data = await resp.json(content_type=None)
                if isinstance(data, dict) and isinstance(data.get("products"), list):
                    valid_count = 0
                    with_images = 0
                    sample_titles: list[str] = []
                    prices: list[float] = []
                    for prod in data["products"]:
                        if not isinstance(prod, dict):
                            continue
                        p_title = str(prod.get("title") or "").strip()
                        if _is_demo_product(p_title):
                            continue
                        valid_count += 1
                        if len(sample_titles) < 3:
                            sample_titles.append(p_title)
                        images = prod.get("images") or []
                        if isinstance(images, list) and len(images) > 0:
                            with_images += 1
                        for var in prod.get("variants") or []:
                            if not isinstance(var, dict):
                                continue
                            raw_price = var.get("price")
                            try:
                                val = float(raw_price)
                                if val > 0:
                                    prices.append(val)
                            except (TypeError, ValueError):
                                continue
                    return (
                        valid_count,
                        with_images,
                        "products.json",
                        sample_titles,
                        _format_price_range(prices, currency),
                    )
    except Exception:
        pass

    # 回退：尝试读取 sitemap_products_1.xml
    sitemap_url = f"https://{final_host}/sitemap_products_1.xml"
    try:
        async with session.get(sitemap_url, headers=DEFAULT_HEADERS, allow_redirects=True) as resp:
            if resp.status == 200:
                xml_text = await resp.text(encoding="utf-8", errors="ignore")
                root = ET.fromstring(xml_text)
                product_urls: list[str] = []
                for elem in root.iter():
                    if elem.tag.endswith("loc") and elem.text and "/products/" in elem.text:
                        product_urls.append(elem.text.strip())
                if product_urls:
                    sample_slugs = [
                        u.rstrip("/").split("/products/")[-1].replace("-", " ").title()
                        for u in product_urls[:3]
                    ]
                    return len(product_urls), 0, "sitemap", sample_slugs, "-"
    except Exception:
        pass

    return 0, 0, "none", [], "-"


async def _verify_single_store(
    session: aiohttp.ClientSession,
    sem: asyncio.Semaphore,
    domain: str,
    min_products: int,
    min_score: int,
    require_pixel: bool,
) -> StoreResult | None:
    async with sem:
        home_url = f"https://{domain}/"
        try:
            async with session.get(
                home_url,
                headers=DEFAULT_HEADERS,
                allow_redirects=True,
                max_redirects=5,
            ) as resp:
                if resp.status != 200:
                    return None
                final_url = str(resp.url)
                parsed = urlparse(final_url)
                if "/password" in (parsed.path or "").lower():
                    return None
                final_host = (parsed.hostname or "").lower().rstrip(".")
                if not final_host or matches_base_domain(final_host, ("myshopify.com",)):
                    return None

                hdrs = {k.lower(): v.lower() for k, v in resp.headers.items()}
                body = await resp.text(encoding="utf-8", errors="ignore")
        except Exception:
            return None

        body_lower = body.lower()
        is_shopify_hdr = (
            "x-shopid" in hdrs
            or "x-shopify-stage" in hdrs
            or "shopify" in hdrs.get("powered-by", "")
        )
        is_shopify_body = (
            "cdn.shopify.com" in body_lower
            or "shopify.shop" in body_lower
            or "shopify-section" in body_lower
        )
        if not (is_shopify_hdr or is_shopify_body):
            return None

        soup = BeautifulSoup(body, "html.parser")
        title = soup.title.string.strip() if (soup.title and soup.title.string) else ""
        title = re.sub(r"\s+", " ", title)[:120]

        desc_tag = soup.find("meta", attrs={"name": re.compile("^description$", re.I)})
        description = ""
        if desc_tag and desc_tag.get("content"):
            description = re.sub(r"\s+", " ", str(desc_tag["content"]).strip())[:240]

        currency_match = CURRENCY_RE.search(body)
        currency = currency_match.group(1).upper() if currency_match else ""

        pixels = _detect_pixels(body_lower)
        has_policy = any(p in body_lower for p in POLICY_PATHS)
        clean_host = final_host[4:] if final_host.startswith("www.") else final_host
        has_domain_email = (f"@{clean_host}" in body_lower) or (f"@{domain}" in body_lower)

        (
            product_count,
            products_with_images,
            products_source,
            sample_products,
            price_range,
        ) = await _fetch_products_info(session, final_host, currency)

        score = _compute_score(
            product_count=product_count,
            products_with_images=products_with_images,
            products_source=products_source,
            pixels=pixels,
            has_policy=has_policy,
            has_domain_email=has_domain_email,
            title=title,
        )

        if product_count < min_products:
            return None
        if score < min_score:
            return None
        if require_pixel and not pixels:
            return None

        return StoreResult(
            domain=domain,
            url=f"https://{final_host}/",
            title=title or domain,
            description=description,
            currency=currency,
            product_count=product_count,
            products_with_images=products_with_images,
            products_source=products_source,
            price_range=price_range,
            pixels=pixels,
            has_policy=has_policy,
            has_domain_email=has_domain_email,
            score=score,
            sample_products=sample_products,
        )


async def verify_stores(
    candidates: list[str],
    concurrency: int,
    min_products: int,
    min_score: int,
    require_pixel: bool,
) -> list[StoreResult]:
    if not candidates:
        return []
    log(f"开始 HTTP 验真与打分，候选独立域名数: {len(candidates)}...")
    sem = asyncio.Semaphore(max(1, concurrency))
    timeout = aiohttp.ClientTimeout(total=15)
    connector = aiohttp.TCPConnector(limit=max(10, concurrency * 2), ssl=False)
    async with aiohttp.ClientSession(timeout=timeout, connector=connector) as session:
        tasks = [
            _verify_single_store(session, sem, d, min_products, min_score, require_pixel)
            for d in candidates
        ]
        results = await asyncio.gather(*tasks, return_exceptions=True)

    verified = [r for r in results if isinstance(r, StoreResult)]
    verified.sort(key=lambda s: (s.score, len(s.pixels), s.product_count), reverse=True)
    return verified


# ---------------------------------------------------------------------------
# 步骤 4：保存 CSV
# ---------------------------------------------------------------------------


def save_csv(stores: list[StoreResult], csv_path: Path) -> None:
    csv_path.parent.mkdir(parents=True, exist_ok=True)
    with csv_path.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(
            [
                "排名",
                "评级",
                "评分",
                "独立域名",
                "访问链接",
                "店铺标题",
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
            ]
        )
        for idx, s in enumerate(stores, start=1):
            writer.writerow(
                [
                    idx,
                    s.tier,
                    s.score,
                    s.domain,
                    s.url,
                    s.title,
                    s.product_count,
                    s.products_with_images,
                    s.products_source,
                    s.price_range,
                    s.currency,
                    ", ".join(s.pixels) if s.pixels else "-",
                    "是" if s.has_policy else "否",
                    "是" if s.has_domain_email else "否",
                    " | ".join(s.sample_products),
                    s.description,
                ]
            )
    log(f"已导出 CSV 报告: {csv_path}")


# ---------------------------------------------------------------------------
# 步骤 5：发送 HTML 邮件（附带 CSV）
# ---------------------------------------------------------------------------


def _build_email_html(
    date_str: str,
    stores: list[StoreResult],
    stats: dict[str, int],
) -> str:
    high_intent = sum(1 for s in stores if s.score >= 70 or (s.pixels and s.score >= 55))
    with_pixels = sum(1 for s in stores if s.pixels)

    cards_html = []
    for idx, s in enumerate(stores, start=1):
        tier_bg = "#fef2f2" if "高意向" in s.tier else "#ecfdf5"
        tier_fg = "#b91c1c" if "高意向" in s.tier else "#047857"

        clean_title = (s.title or "").strip()
        title_html = ""
        if clean_title and clean_title.lower() != s.domain.lower():
            title_html = (
                f'<div style="font-size:13px;color:#111827;margin-top:6px;line-height:1.4;'
                f'word-break:break-word;overflow-wrap:anywhere;">{html.escape(clean_title)}</div>'
            )

        if s.pixels:
            pixel_badges = " ".join(
                f'<span style="display:inline-block;background:#eef2ff;color:#3730a3;'
                f'border-radius:4px;padding:2px 6px;font-size:11px;margin:4px 4px 0 0;">'
                f"{html.escape(p)}</span>"
                for p in s.pixels
            )
            pixels_html = f'<div style="margin-top:4px;">{pixel_badges}</div>'
        else:
            pixels_html = (
                '<div style="font-size:12px;color:#9ca3af;margin-top:6px;">像素: -</div>'
            )

        truncated_samples = [
            (t[:45] + "...") if len(t) > 48 else t for t in s.sample_products if t
        ]
        samples_html = ""
        if truncated_samples:
            samples_text = html.escape(" / ".join(truncated_samples))
            samples_html = (
                f'<div style="font-size:12px;color:#6b7280;margin-top:6px;line-height:1.4;'
                f'word-break:break-word;overflow-wrap:anywhere;">示例: {samples_text}</div>'
            )

        cards_html.append(
            f"""
            <div style="border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;margin-bottom:10px;background:#ffffff;box-sizing:border-box;">
              <table style="width:100%;border-collapse:collapse;table-layout:fixed;">
                <tr>
                  <td style="vertical-align:top;padding:0;word-break:break-all;overflow-wrap:anywhere;">
                    <span style="font-size:12px;color:#6b7280;margin-right:4px;">#{idx}</span>
                    <a href="{html.escape(s.url)}" target="_blank" style="font-size:15px;color:#2563eb;text-decoration:none;font-weight:600;line-height:1.35;word-break:break-all;overflow-wrap:anywhere;">{html.escape(s.domain)}</a>
                  </td>
                  <td style="vertical-align:top;text-align:right;white-space:nowrap;padding:0 0 0 8px;width:110px;">
                    <span style="display:inline-block;background:{tier_bg};color:{tier_fg};border-radius:999px;padding:2px 8px;font-size:11px;font-weight:600;">
                      {s.score}分 {html.escape(s.tier)}
                    </span>
                  </td>
                </tr>
              </table>
              {title_html}
              <div style="font-size:12px;color:#4b5563;margin-top:6px;line-height:1.4;word-break:break-word;overflow-wrap:anywhere;">
                商品 <strong>{s.product_count}</strong> 件 · 价格 {html.escape(s.price_range)}
              </div>
              {pixels_html}
              {samples_html}
            </div>
            """
        )

    if cards_html:
        list_section = "".join(cards_html)
    else:
        list_section = """
        <div style="padding:20px 14px;text-align:center;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;color:#6b7280;font-size:13px;line-height:1.5;">
          今日未筛选到符合条件的全新真实 Shopify 独立站（可能是当天 NRD 源尚未更新，或新站点仍在密码页阶段，脚本将在后续几天自动复检）。
        </div>
        """

    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="margin:0;padding:12px;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif;">
  <div style="max-width:640px;width:100%;margin:0 auto;background:#ffffff;border-radius:10px;padding:16px;box-sizing:border-box;box-shadow:0 1px 3px rgba(0,0,0,0.08);">
    <h2 style="margin:0 0 6px 0;font-size:18px;line-height:1.35;color:#111827;word-break:break-word;">Shopify 每日新增真实独立站日报（{html.escape(date_str)}）</h2>
    <p style="margin:0 0 14px 0;color:#6b7280;font-size:12px;line-height:1.5;">
      仅收录独立自定义域名（已剔除 *.myshopify.com 等免费子域），已过滤密码页、空站及默认测试商品。完整数据见附件 CSV。
    </p>
    <table style="width:100%;table-layout:fixed;border-collapse:separate;border-spacing:6px;margin:0 0 14px 0;">
      <tr>
        <td style="width:50%;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#6b7280;">扫描独立域名</div>
          <div style="font-size:18px;font-weight:700;color:#111827;margin-top:3px;">{stats["scanned"]:,}</div>
        </td>
        <td style="width:50%;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#6b7280;">DNS 命中 Shopify</div>
          <div style="font-size:18px;font-weight:700;color:#111827;margin-top:3px;">{stats["dns_matched"]:,}</div>
        </td>
      </tr>
      <tr>
        <td style="width:50%;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#047857;">验真通过新站</div>
          <div style="font-size:18px;font-weight:700;color:#065f46;margin-top:3px;">{len(stores)}</div>
        </td>
        <td style="width:50%;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#b91c1c;">高意向 / 装像素</div>
          <div style="font-size:18px;font-weight:700;color:#991b1b;margin-top:3px;">{high_intent} / {with_pixels}</div>
        </td>
      </tr>
    </table>
    {list_section}
    <p style="margin:14px 0 0 0;font-size:12px;color:#9ca3af;line-height:1.5;">
      本邮件由 shopify-daily-monitor 自动发送。未上线的候选域名不会写入历史去重列表，将在后续回溯窗口自动复检。
    </p>
  </div>
</body>
</html>"""


def _build_email_text(
    date_str: str,
    stores: list[StoreResult],
    stats: dict[str, int],
) -> str:
    lines = [
        f"Shopify 每日新增真实独立站日报 ({date_str})",
        f"扫描独立域名: {stats['scanned']} | DNS 命中 Shopify: {stats['dns_matched']} | 验真通过: {len(stores)}",
        "-" * 60,
    ]
    if not stores:
        lines.append("今日未筛选到符合条件的全新真实 Shopify 独立站。")
    else:
        for idx, s in enumerate(stores, start=1):
            px = ",".join(s.pixels) if s.pixels else "-"
            lines.append(
                f"{idx}. [{s.tier} {s.score}分] {s.url} | {s.title} | 商品:{s.product_count} ({s.price_range}) | 像素:{px}"
            )
    lines.append("-" * 60)
    lines.append("完整明细请查看附件 CSV 文件。")
    return "\n".join(lines)


async def send_email(
    date_str: str,
    stores: list[StoreResult],
    stats: dict[str, int],
    csv_path: Path,
    dry_run: bool,
) -> None:
    if dry_run:
        log("处于 --dry-run 模式，跳过发送邮件。")
        return

    send_empty = parse_bool(os.getenv("SEND_EMPTY_EMAIL"), default=True)
    if not stores and not send_empty:
        log("今日无新增真实新站且 SEND_EMPTY_EMAIL=false，跳过发送邮件。")
        return

    email_to_raw = (os.getenv("EMAIL_TO") or "").strip()
    recipients = [r.strip() for r in email_to_raw.split(",") if r.strip()]
    if not recipients:
        log("EMAIL_TO 未配置有效收件人，跳过发送邮件。")
        return

    subject = f"[Shopify日报] {date_str} 新增 {len(stores)} 个真实独立站"
    text_body = _build_email_text(date_str, stores, stats)
    html_body = _build_email_html(date_str, stores, stats)

    # 优先使用 Resend HTTP API
    resend_api_key = (os.getenv("RESEND_API_KEY") or "").strip()
    if resend_api_key:
        email_from = (
            os.getenv("RESEND_FROM")
            or os.getenv("EMAIL_FROM")
            or "Shopify Monitor <onboarding@resend.dev>"
        ).strip()
        payload: dict[str, object] = {
            "from": email_from,
            "to": recipients,
            "subject": subject,
            "html": html_body,
            "text": text_body,
        }
        if csv_path.exists():
            payload["attachments"] = [
                {
                    "filename": csv_path.name,
                    "content": base64.b64encode(csv_path.read_bytes()).decode("ascii"),
                }
            ]

        headers = {
            "Authorization": f"Bearer {resend_api_key}",
            "Content-Type": "application/json",
            "User-Agent": "shopify-daily-monitor/1.0",
        }
        log(f"正在通过 Resend API 发送邮件至 {', '.join(recipients)}（发件人: {email_from}）...")
        timeout = aiohttp.ClientTimeout(total=30)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.post(
                "https://api.resend.com/emails",
                headers=headers,
                json=payload,
            ) as resp:
                resp_text = await resp.text(encoding="utf-8", errors="ignore")
                if resp.status in (200, 201):
                    try:
                        email_id = json.loads(resp_text).get("id", "unknown")
                    except json.JSONDecodeError:
                        email_id = "unknown"
                    log(f"Resend 邮件发送成功！id={email_id}")
                    return
                raise RuntimeError(
                    f"Resend API 发送失败 (HTTP {resp.status}): {resp_text}"
                )

    # 回退使用 SMTP 发信
    smtp_host = (os.getenv("SMTP_HOST") or "").strip()
    smtp_port = parse_int(os.getenv("SMTP_PORT"), 465)
    smtp_user = (os.getenv("SMTP_USER") or "").strip()
    smtp_pass = (os.getenv("SMTP_PASS") or "").strip()
    email_from = (os.getenv("EMAIL_FROM") or smtp_user).strip()

    if not all([smtp_host, smtp_user, smtp_pass]):
        log(
            "未配置 RESEND_API_KEY 且 SMTP 配置不完整"
            "（需设置 RESEND_API_KEY 或 SMTP_HOST/SMTP_USER/SMTP_PASS），跳过发送邮件。"
        )
        return

    msg = MIMEMultipart("mixed")
    msg["Subject"] = Header(subject, "utf-8")
    msg["From"] = email_from
    msg["To"] = ", ".join(recipients)

    body_part = MIMEMultipart("alternative")
    body_part.attach(MIMEText(text_body, "plain", "utf-8"))
    body_part.attach(MIMEText(html_body, "html", "utf-8"))
    msg.attach(body_part)

    if csv_path.exists():
        with csv_path.open("rb") as f:
            part = MIMEBase("application", "octet-stream")
            part.set_payload(f.read())
        encoders.encode_base64(part)
        part.add_header("Content-Disposition", f'attachment; filename="{csv_path.name}"')
        msg.attach(part)

    log(f"正在通过 {smtp_host}:{smtp_port} 发送邮件至 {', '.join(recipients)}...")
    if smtp_port == 465:
        with smtplib.SMTP_SSL(smtp_host, smtp_port, timeout=30) as server:
            server.login(smtp_user, smtp_pass)
            server.sendmail(email_from, recipients, msg.as_string())
    else:
        with smtplib.SMTP(smtp_host, smtp_port, timeout=30) as server:
            server.ehlo()
            server.starttls()
            server.ehlo()
            server.login(smtp_user, smtp_pass)
            server.sendmail(email_from, recipients, msg.as_string())
    log("邮件发送成功！")


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="每日新增 Shopify 独立站（自定义域名）监控与邮件通知工具"
    )
    parser.add_argument(
        "--input-file",
        type=str,
        default=None,
        help="本地域名列表文件路径（每行一个域名，指定后跳过在线拉取 NRD）",
    )
    parser.add_argument(
        "--lookback-days",
        type=str,
        default=None,
        help="覆盖 LOOKBACK_DAYS，例如 1,2,3,7",
    )
    parser.add_argument(
        "--min-products",
        type=int,
        default=None,
        help="覆盖 MIN_PRODUCTS（最少真实商品数）",
    )
    parser.add_argument(
        "--min-score",
        type=int,
        default=None,
        help="覆盖 MIN_SCORE（最低真实度评分 0-100）",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="试运行模式：仍导出 CSV，但不发送邮件、不更新 data/seen_domains.txt",
    )
    return parser.parse_args()


async def async_main() -> None:
    load_dotenv(BASE_DIR / ".env")
    args = parse_args()

    lookback_days = parse_lookback_days(args.lookback_days or os.getenv("LOOKBACK_DAYS"))
    min_products = (
        args.min_products if args.min_products is not None else parse_int(os.getenv("MIN_PRODUCTS"), 3)
    )
    min_score = (
        args.min_score if args.min_score is not None else parse_int(os.getenv("MIN_SCORE"), 40)
    )
    require_pixel = parse_bool(os.getenv("REQUIRE_PIXEL"), default=False)
    http_concurrency = max(1, parse_int(os.getenv("HTTP_CONCURRENCY"), 20))
    dns_concurrency = max(1, parse_int(os.getenv("DNS_CONCURRENCY"), 250))
    max_candidates = max(0, parse_int(os.getenv("MAX_CANDIDATES"), 0))

    date_str = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    csv_path = OUTPUT_DIR / f"shopify_stores_{date_str}.csv"

    log(
        f"启动监控 | 回溯天数={lookback_days} | 最少商品={min_products} | "
        f"最低评分={min_score} | 强制像素={require_pixel} | dry_run={args.dry_run}"
    )

    # 步骤 1：获取独立域名列表并去重
    if args.input_file:
        raw_domains = load_domains_from_file(Path(args.input_file))
        log(f"从本地文件读取到 {len(raw_domains)} 个独立域名")
    else:
        raw_domains = await fetch_nrd_domains(lookback_days)
        log(f"NRD 在线源合计去重得到 {len(raw_domains)} 个独立域名")

    seen_domains = load_seen_domains(SEEN_FILE)
    fresh_domains = sorted(raw_domains - seen_domains)
    log(f"历史已推送 {len(seen_domains)} 个，扣除后待探测独立域名 {len(fresh_domains)} 个")

    # 步骤 2：DNS 筛选 Shopify 候选域名
    dns_matched = await filter_shopify_dns(fresh_domains, dns_concurrency)
    log(f"DNS 命中 Shopify 的独立域名数: {len(dns_matched)}")

    candidates = dns_matched[:max_candidates] if max_candidates > 0 else dns_matched
    if max_candidates > 0 and len(dns_matched) > max_candidates:
        log(f"受 MAX_CANDIDATES={max_candidates} 限制，本次仅验真前 {len(candidates)} 个候选域名")

    # 步骤 3：HTTP 验真与评分
    verified_stores = await verify_stores(
        candidates=candidates,
        concurrency=http_concurrency,
        min_products=min_products,
        min_score=min_score,
        require_pixel=require_pixel,
    )
    log(f"验真通过的真实 Shopify 独立站数: {len(verified_stores)}")

    # 步骤 4：保存 CSV 并更新已推送列表（仅记录验真通过的域名）
    save_csv(verified_stores, csv_path)
    if not args.dry_run and verified_stores:
        append_seen_domains(SEEN_FILE, [s.domain for s in verified_stores])
        log(f"已将 {len(verified_stores)} 个新站写入 {SEEN_FILE}")
    elif args.dry_run:
        log("处于 --dry-run 模式，不更新 data/seen_domains.txt")

    # 步骤 5：发送邮件
    stats = {
        "scanned": len(fresh_domains),
        "dns_matched": len(dns_matched),
    }
    await send_email(date_str, verified_stores, stats, csv_path, args.dry_run)


def main() -> None:
    asyncio.run(async_main())


if __name__ == "__main__":
    main()
