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
import sqlite3
import subprocess
import tempfile
import zipfile
from collections import Counter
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
DB_FILE = DATA_DIR / "shopify_stores.db"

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
LOCALE_RE = re.compile(
    r"Shopify\.locale\s*=\s*[\"']([a-zA-Z]{2}(?:-[a-zA-Z]{2})?)[\"']",
    re.IGNORECASE,
)
SHOPIFY_COUNTRY_RE = re.compile(
    r"(?:Shopify\.country\s*=\s*|\"country\"\s*:\s*)[\"']([A-Z]{2})[\"']"
)

GENERIC_TITLES = {"my store", "shopify", "online store", "store", "home"}

# 多语言主营类目关键词（英文/法语/西语/德语/希伯来语/阿语等）
CATEGORY_RULES: list[tuple[str, tuple[str, ...]]] = [
    ("美甲个护", (
        "nail ", "nails", "nail drill", "acrylic", "builder gel", "cuticle",
        "manicure", "pedicure", "gel polish", "ongle", "uñas",
    )),
    ("美妆护肤", (
        "skincare", "skin care", "serum", "clay mask", "spf", "moisturiz",
        "cleanser", "sunscreen", "makeup", "cosmetic", "lipstick", "mascara",
        "beauty", "hair straight", "hair care", "shampoo", "perfume", "fragrance",
        "rostro", "piel", "belleza", "rutina", "soin", "visage", "beauté",
        "face massage", "facial", "brow", "lash", "retinol", "vitamin c",
    )),
    ("宠物用品", (
        "cat toy", "dog ", "dogs", "cat ", "cats", "pet ", "pets", "puppy",
        "kitten", "collar", "leash", "catnip", "grooming", "chirpypaw", "paw",
        "perro", "gato", "chien", "chat", "animal",
    )),
    ("汽车用品", (
        "car ", "cars", "auto ", "automotive", "vehicle", "windshield", "tire",
        "wheel", "bumper", "seat cover", "dash cam", "vinyl wrap", "carbon 4d",
        "רכב", "מושב לרכב", "גלגלי רכב", "חישוקים", "coche", "voiture",
    )),
    ("运动骑行户外", (
        "bike", "bicycle", "cycling", "vélo", "clignotant", "valve", "helmet",
        "fitness", "gym", "workout", "yoga", "camping", "hiking", "outdoor",
        "sport", "running", "golf", "fishing", "ski", "waterproof", "jacket",
    )),
    ("珠宝水晶配饰", (
        "crystal", "mineral", "stone", "stones", "gem", "quartz", "obsidian",
        "amethyst", "sodalite", "carving", "jewelry", "jewellery", "necklace",
        "bracelet", "ring", "earring", "pendant", "watch", "sunglasses",
    )),
    ("园艺绿植", (
        "seed", "seeds", "bulb", "bulbs", "plant", "plants", "tree", "garden",
        "soil", "flower", "succulent", "bonsai", "planter", "fertilizer",
        "herb", "hoya", "fig tree", "peach tree",
    )),
    ("食品保健", (
        "supplement", "vitamin", "protein", "testo", "health", "wellness",
        "tea", "coffee", "snack", "spice", "achar", "pickle", "honey", "food",
        "chocolate", "organic", "gummy", "gummies", "matcha", "diet", "herbal",
    )),
    ("3C数码与照明", (
        "led", "flashlight", "headlamp", "work light", "reading light",
        "lighting", "usb-c", "usb ", "rechargeable", "charger", "wireless",
        "bluetooth", "earbuds", "speaker", "phone case", "gadget", "smart",
        "lamp", "camera", "keyboard", "gaming", "electronic",
    )),
    ("家居与小家电", (
        "mixer", "blender", "kitchen", "cookware", "mug", "cup", "bottle",
        "pillow", "blanket", "bedding", "curtain", "candle", "decor", "vase",
        "storage", "organizer", "furniture", "sofa", "chair", "bath", "towel",
        "vacuum", "cleaner", "diffuser", "home",
    )),
    ("服饰鞋帽", (
        "dress", "shirt", "t-shirt", "tee", "hoodie", "pullover", "fleece",
        "jacket", "coat", "manteau", "cardigan", "skirt", "robe", "blouse",
        "pants", "jeans", "shoes", "sneaker", "boot", "chaussure", "sac",
        "bag", "handbag", "apparel", "fashion", "clothing", "wear", "prêt à porter",
        "vêtement", "quarter-zip", "sweater", "socks", "hat", "cap", "scarf",
        "lingerie", "swimwear", "moda", "ropa",
    )),
    ("母婴玩具", (
        "baby", "infant", "toddler", "kids", "child", "toy", "toys", "plush",
        "puzzle", "lego", "stroller", "nursery", "maternity", "doll",
    )),
    ("文创图书", (
        "ebook", "e-book", "book", "guide", "journal", "notebook", "planner",
        "poster", "print", "art", "sticker", "stationery", "pen", "canvas",
    )),
]

CC_TLD_COUNTRY: dict[str, str] = {
    "uk": "英国",
    "de": "德国",
    "fr": "法国",
    "in": "印度",
    "au": "澳大利亚",
    "ca": "加拿大",
    "jp": "日本",
    "il": "以色列",
    "cl": "智利",
    "nl": "荷兰",
    "es": "西班牙",
    "it": "意大利",
    "nz": "新西兰",
    "sg": "新加坡",
    "br": "巴西",
    "mx": "墨西哥",
    "kr": "韩国",
    "hk": "中国香港",
    "tw": "中国台湾",
    "cn": "中国",
    "se": "瑞典",
    "no": "挪威",
    "dk": "丹麦",
    "fi": "芬兰",
    "ch": "瑞士",
    "at": "奥地利",
    "be": "比利时",
    "pl": "波兰",
    "pt": "葡萄牙",
    "ie": "爱尔兰",
    "ae": "阿联酋",
    "sa": "沙特",
    "za": "南非",
    "ph": "菲律宾",
    "my": "马来西亚",
    "th": "泰国",
    "vn": "越南",
    "id": "印度尼西亚",
}

ISO_COUNTRY_NAMES: dict[str, str] = {
    "US": "美国", "GB": "英国", "UK": "英国", "DE": "德国", "FR": "法国",
    "CA": "加拿大", "AU": "澳大利亚", "NZ": "新西兰", "IN": "印度", "IL": "以色列",
    "CL": "智利", "SA": "沙特", "AE": "阿联酋", "JP": "日本", "KR": "韩国",
    "CN": "中国", "HK": "中国香港", "TW": "中国台湾", "SG": "新加坡", "MY": "马来西亚",
    "ES": "西班牙", "IT": "意大利", "NL": "荷兰", "BE": "比利时", "CH": "瑞士",
    "AT": "奥地利", "SE": "瑞典", "NO": "挪威", "DK": "丹麦", "FI": "芬兰",
    "IE": "爱尔兰", "PT": "葡萄牙", "PL": "波兰", "BR": "巴西", "MX": "墨西哥",
    "AR": "阿根廷", "CO": "哥伦比亚", "ZA": "南非", "TR": "土耳其", "TH": "泰国",
    "PH": "菲律宾", "VN": "越南", "ID": "印度尼西亚", "EG": "埃及", "KW": "科威特",
}

US_STATES_FULL: tuple[str, ...] = (
    "Alabama", "Alaska", "Arizona", "Arkansas", "California", "Colorado",
    "Connecticut", "Delaware", "Florida", "Georgia", "Hawaii", "Idaho",
    "Illinois", "Indiana", "Iowa", "Kansas", "Kentucky", "Louisiana",
    "Maine", "Maryland", "Massachusetts", "Michigan", "Minnesota",
    "Mississippi", "Missouri", "Montana", "Nebraska", "Nevada",
    "New Hampshire", "New Jersey", "New Mexico", "New York",
    "North Carolina", "North Dakota", "Ohio", "Oklahoma", "Oregon",
    "Pennsylvania", "Rhode Island", "South Carolina", "South Dakota",
    "Tennessee", "Texas", "Utah", "Vermont", "Virginia", "Washington",
    "West Virginia", "Wisconsin", "Wyoming",
)

US_STATE_CITY_RE = re.compile(
    r"\b([A-Za-z][A-Za-z .'-]{1,25}),\s*(AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY)\b"
)

PHONE_COUNTRY_PREFIXES: list[tuple[str, str]] = [
    ("+966", "沙特"),
    ("+972", "以色列"),
    ("+971", "阿联酋"),
    ("+852", "中国香港"),
    ("+886", "中国台湾"),
    ("+86", "中国跨境"),
    ("+91", "印度"),
    ("+56", "智利"),
    ("+61", "澳大利亚"),
    ("+64", "新西兰"),
    ("+65", "新加坡"),
    ("+81", "日本"),
    ("+82", "韩国"),
    ("+49", "德国"),
    ("+44", "英国"),
    ("+33", "法国"),
    ("+34", "西班牙"),
    ("+39", "意大利"),
    ("+31", "荷兰"),
    ("+1", "美国/加拿大"),
]

LANG_NAMES: dict[str, str] = {
    "en": "英语",
    "fr": "法语",
    "es": "西语",
    "de": "德语",
    "it": "意语",
    "pt": "葡语",
    "nl": "荷兰语",
    "he": "希伯来语",
    "iw": "希伯来语",
    "ar": "阿语",
    "ja": "日语",
    "ko": "韩语",
    "zh": "中文",
    "sv": "瑞典语",
    "da": "丹麦语",
    "no": "挪威语",
    "pl": "波兰语",
    "tr": "土耳其语",
    "hi": "印地语",
    "ru": "俄语",
}

CURRENCY_MARKET_MAP: dict[str, tuple[str, str]] = {
    "GBP": ("英国（推测）", "英国市场（GBP）"),
    "INR": ("印度（推测）", "印度市场（INR）"),
    "SAR": ("沙特/中东（推测）", "沙特/中东市场（SAR）"),
    "AED": ("阿联酋/中东（推测）", "阿联酋/中东市场（AED）"),
    "ILS": ("以色列（推测）", "以色列市场（ILS）"),
    "CLP": ("智利（推测）", "智利/拉美市场（CLP）"),
    "MXN": ("墨西哥（推测）", "墨西哥市场（MXN）"),
    "BRL": ("巴西（推测）", "巴西市场（BRL）"),
    "AUD": ("澳大利亚（推测）", "澳大利亚市场（AUD）"),
    "NZD": ("新西兰（推测）", "新西兰市场（NZD）"),
    "CAD": ("加拿大（推测）", "加拿大市场（CAD）"),
    "JPY": ("日本（推测）", "日本市场（JPY）"),
    "KRW": ("韩国（推测）", "韩国市场（KRW）"),
    "SGD": ("新加坡（推测）", "新加坡市场（SGD）"),
    "MYR": ("马来西亚（推测）", "马来西亚市场（MYR）"),
    "PHP": ("菲律宾（推测）", "菲律宾市场（PHP）"),
    "THB": ("泰国（推测）", "泰国市场（THB）"),
    "IDR": ("印度尼西亚（推测）", "印尼市场（IDR）"),
    "ZAR": ("南非（推测）", "南非市场（ZAR）"),
    "PLN": ("波兰（推测）", "波兰市场（PLN）"),
    "SEK": ("瑞典（推测）", "瑞典市场（SEK）"),
    "NOK": ("挪威（推测）", "挪威市场（NOK）"),
    "DKK": ("丹麦（推测）", "丹麦市场（DKK）"),
    "CHF": ("瑞士（推测）", "瑞士市场（CHF）"),
    "TRY": ("土耳其（推测）", "土耳其市场（TRY）"),
}

POLICY_ENRICH_PATHS = (
    "/policies/contact-information",
    "/policies/terms-of-service",
    "/policies/legal-notice",
)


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
    product_types: list[str] = field(default_factory=list)
    language: str = ""
    category: str = ""
    product_summary: str = ""
    brand_country: str = ""
    target_market: str = ""
    commentary: str = ""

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


def load_seen_domains(path: Path, db_path: Path | None = None) -> set[str]:
    seen: set[str] = set()
    if path.exists():
        with path.open("r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                d = normalize_domain(line)
                if d:
                    seen.add(d)
    if db_path and db_path.exists():
        try:
            conn = sqlite3.connect(str(db_path))
            try:
                cur = conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name='stores'"
                )
                if cur.fetchone():
                    for (domain_val,) in conn.execute("SELECT domain FROM stores"):
                        d = normalize_domain(str(domain_val or ""))
                        if d:
                            seen.add(d)
            finally:
                conn.close()
        except sqlite3.Error as exc:
            log(f"读取 SQLite 历史域名失败（忽略继续）: {exc}")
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


def _detect_language(soup: BeautifulSoup, body: str, sample_text: str) -> str:
    lang = ""
    html_tag = soup.find("html")
    if html_tag and html_tag.get("lang"):
        lang = str(html_tag["lang"]).strip()
    if not lang:
        m = LOCALE_RE.search(body)
        if m:
            lang = m.group(1).strip()
    if lang:
        parts = lang.lower().split("-")
        return f"{parts[0]}-{parts[1].upper()}" if len(parts) >= 2 else parts[0]
    # 根据字符集简单兜底识别
    if re.search(r"[\u0590-\u05FF]", sample_text):
        return "he"
    if re.search(r"[\u0600-\u06FF]", sample_text):
        return "ar"
    if re.search(r"[\u3040-\u30FF]", sample_text):
        return "ja"
    if re.search(r"[\uAC00-\uD7AF]", sample_text):
        return "ko"
    if re.search(r"[àâçéèêëîïôùûüÿœ]", sample_text.lower()):
        return "fr"
    if re.search(r"[áéíóúñ¿¡]", sample_text.lower()):
        return "es"
    if re.search(r"[äöüß]", sample_text.lower()):
        return "de"
    return "en"


def _extract_jsonld_location(soup: BeautifulSoup) -> dict[str, str]:
    info: dict[str, str] = {}

    def walk(node: object) -> None:
        if isinstance(node, dict):
            for k in ("addressCountry", "addressRegion", "addressLocality", "telephone"):
                val = node.get(k)
                if isinstance(val, str) and val.strip() and k not in info:
                    info[k] = val.strip()
                elif isinstance(val, dict) and k == "addressCountry":
                    name = val.get("name")
                    if isinstance(name, str) and name.strip() and k not in info:
                        info[k] = name.strip()
            for v in node.values():
                if isinstance(v, (dict, list)):
                    walk(v)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    for script in soup.find_all("script", attrs={"type": re.compile("ld\\+json", re.I)}):
        raw = (script.string or script.get_text() or "").strip()
        if not raw:
            continue
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            continue
        walk(data)
    return info


def _extract_hard_country(
    text: str,
    jsonld_loc: dict[str, str],
) -> tuple[str, bool]:
    """从 JSON-LD / 联系政策页 / 首页位置文本提取硬证据国家，返回 (country_label, is_hard)."""
    # 1. JSON-LD 明确地址
    raw_c = (jsonld_loc.get("addressCountry") or "").strip()
    region = (jsonld_loc.get("addressRegion") or "").strip()
    if raw_c:
        upper = raw_c.upper()
        c_name = ISO_COUNTRY_NAMES.get(upper)
        if not c_name:
            lower = raw_c.lower()
            if "united states" in lower or lower == "usa":
                c_name = "美国"
            elif "united kingdom" in lower or "great britain" in lower:
                c_name = "英国"
            elif "china" in lower:
                c_name = "中国跨境"
            elif "hong kong" in lower:
                c_name = "中国香港"
            elif "germany" in lower or "deutschland" in lower:
                c_name = "德国"
            elif "france" in lower:
                c_name = "法国"
            elif "australia" in lower:
                c_name = "澳大利亚"
            elif "canada" in lower:
                c_name = "加拿大"
            elif "india" in lower:
                c_name = "印度"
            elif "israel" in lower:
                c_name = "以色列"
            elif "chile" in lower:
                c_name = "智利"
            elif "saudi" in lower:
                c_name = "沙特"
        if c_name:
            return (f"{c_name}（{region}）" if region and len(region) <= 20 else c_name), True

    if not text:
        return "", False

    # 2. 城市/州名等明确文本
    text_lower = text.lower()
    if any(kw in text_lower for kw in ("shenzhen", "guangzhou", "hangzhou", "yiwu", "shanghai", "beijing", "ningbo", "xiamen", "china")):
        if "hong kong" not in text_lower:
            return "中国跨境", True
    if "hong kong" in text_lower or "hk limited" in text_lower:
        return "中国香港", True
    if "united states" in text_lower or re.search(r"\bU\.?S\.?A\.?\b", text):
        for st in US_STATES_FULL:
            if st.lower() in text_lower:
                return f"美国（{st}）", True
        return "美国", True

    state_match = US_STATE_CITY_RE.search(text)
    if state_match:
        return f"美国（{state_match.group(2)}）", True
    for st in US_STATES_FULL:
        if re.search(rf"\b{re.escape(st)}\b", text):
            # 排除常见误匹配词
            if st in {"Washington", "Georgia", "Virginia", "Indiana", "Montana"} and "," not in text:
                continue
            return f"美国（{st}）", True

    country_patterns: list[tuple[str, str]] = [
        ("英国", r"\b(?:united kingdom|england|scotland|wales|london|manchester|birmingham|companies house)\b"),
        ("德国", r"\b(?:germany|deutschland|gmbh|berlin|munich|münchen|hamburg)\b"),
        ("法国", r"\b(?:france|paris|lyon|marseille|\bsas\b|\bsarl\b|\bsiret\b)\b"),
        ("澳大利亚", r"\b(?:australia|pty\.?\s*ltd|sydney|melbourne|brisbane)\b"),
        ("加拿大", r"\b(?:canada|toronto|vancouver|montreal|ontario|alberta|british columbia)\b"),
        ("印度", r"\b(?:india|pvt\.?\s*ltd|mumbai|delhi|bengaluru|bangalore|hyderabad|chennai|pune)\b"),
        ("以色列", r"\b(?:israel|tel aviv|jerusalem|haifa)\b"),
        ("智利", r"\b(?:chile|santiago)\b"),
        ("沙特", r"\b(?:saudi arabia|riyadh|jeddah)\b"),
        ("阿联酋", r"\b(?:united arab emirates|dubai|abu dhabi)\b"),
        ("荷兰", r"\b(?:netherlands|amsterdam|rotterdam|\bb\.?v\.?\b|\bkvk\b)\b"),
        ("西班牙", r"\b(?:spain|españa|madrid|barcelona|\bs\.?l\.?\b)\b"),
        ("意大利", r"\b(?:italy|italia|milan|milano|rome|roma|\bs\.?r\.?l\.?\b)\b"),
        ("日本", r"\b(?:japan|tokyo|osaka|株式会社)\b"),
        ("韩国", r"\b(?:south korea|seoul|busan)\b"),
        ("新加坡", r"\b(?:singapore|pte\.?\s*ltd)\b"),
    ]
    for label, pat in country_patterns:
        if re.search(pat, text_lower):
            return label, True

    # 3. 电话区号
    tel_source = (jsonld_loc.get("telephone") or "") + " " + text
    for prefix, label in PHONE_COUNTRY_PREFIXES:
        if re.search(re.escape(prefix) + r"[\s\-()]*\d", tel_source):
            return label, True

    # 4. 公司后缀兜底
    if re.search(r"\b(?:llc|inc\.?|corp\.?)\b", text_lower):
        return "美国（公司后缀推断）", False
    if re.search(r"\bltd\.?\b", text_lower):
        return "英国/英联邦（公司后缀推断）", False

    return "", False


def _classify_category(combined_lower: str) -> str:
    scores: dict[str, int] = {}
    for cat, keywords in CATEGORY_RULES:
        hits = sum(1 for kw in keywords if kw in combined_lower)
        if hits > 0:
            scores[cat] = hits
    if not scores:
        return "综合百货"
    return max(scores.items(), key=lambda item: item[1])[0]


def _get_cctld(domain: str) -> str:
    parts = domain.lower().rstrip(".").split(".")
    if len(parts) >= 2:
        tld = parts[-1]
        if len(tld) == 2 and tld in CC_TLD_COUNTRY:
            return tld
    return ""


def _short_product_name(name: str, limit: int = 28) -> str:
    clean = re.sub(r"\s+", " ", name).strip()
    if len(clean) > limit:
        return clean[: limit - 3].rstrip() + "..."
    return clean


def analyze_store(
    domain: str,
    title: str,
    description: str,
    currency: str,
    language: str,
    product_count: int,
    price_range: str,
    pixels: list[str],
    sample_products: list[str],
    product_types: list[str],
    extra_keywords: str = "",
    evidence_text: str = "",
    jsonld_loc: dict[str, str] | None = None,
    shopify_country: str = "",
    has_multi_market: bool = False,
) -> tuple[str, str, str, str, str, bool]:
    """零成本规则分析，返回 (category, product_summary, brand_country, target_market, commentary, is_hard_country)."""
    jsonld_loc = jsonld_loc or {}
    combined_lower = " ".join(
        [title, description, " ".join(product_types), " ".join(sample_products), extra_keywords]
    ).lower()
    category = _classify_category(combined_lower)

    # 去重示例商品，构建主营产品简述
    unique_samples: list[str] = []
    for p in sample_products:
        short = _short_product_name(p, 26)
        if short and short.lower() not in {x.lower() for x in unique_samples}:
            unique_samples.append(short)
    if unique_samples:
        sample_str = "、".join(unique_samples[:2])
        product_summary = f"{category}（主打 {sample_str} 等，共 {product_count} 款）"
    else:
        product_summary = f"{category}（共 {product_count} 款）"

    # 品牌国家判断（硬证据 > ccTLD > 币种/语言推测）
    hard_country, is_hard = _extract_hard_country(
        f"{title} {description} {evidence_text}", jsonld_loc
    )
    cctld = _get_cctld(domain)
    lang_base = (language or "en").lower().split("-")[0]
    lang_label = LANG_NAMES.get(lang_base, lang_base.upper() if lang_base else "英语")
    cur_upper = (currency or "").upper()

    if is_hard and hard_country:
        brand_country = hard_country
    elif cctld:
        brand_country = f"{CC_TLD_COUNTRY[cctld]}（域名后缀）"
    elif cur_upper == "EUR":
        if lang_base == "fr":
            brand_country = "法国/欧洲（推测）"
        elif lang_base == "de":
            brand_country = "德国/欧洲（推测）"
        elif lang_base == "es":
            brand_country = "西班牙/欧洲（推测）"
        elif lang_base == "it":
            brand_country = "意大利/欧洲（推测）"
        elif lang_base == "nl":
            brand_country = "荷兰/欧洲（推测）"
        else:
            brand_country = "欧洲地区（推测）"
    elif cur_upper == "CLP" or (lang_base == "es" and cur_upper in ("CLP", "ARS", "PEN")):
        brand_country = "智利/拉美（推测）"
    elif cur_upper in CURRENCY_MARKET_MAP:
        brand_country = CURRENCY_MARKET_MAP[cur_upper][0]
    elif hard_country:
        brand_country = hard_country
    elif shopify_country and shopify_country in ISO_COUNTRY_NAMES:
        brand_country = f"{ISO_COUNTRY_NAMES[shopify_country]}（站点配置）"
    else:
        brand_country = "待确认（偏向美国/英语区）"

    # 面向市场判断
    ev_lower = f"{title} {description} {evidence_text}".lower()
    us_ship = bool(
        re.search(
            r"(?:free\s+(?:standard\s+)?shipping\s+(?:across|in|to)\s+(?:the\s+)?u\.?s\.?|u\.?s\.?\s+orders|ships?\s+from\s+(?:the\s+)?u\.?s\.?)",
            ev_lower,
        )
    )
    uk_ship = bool(re.search(r"(?:uk\s+delivery|shipping\s+(?:across|in|to)\s+(?:the\s+)?uk|royal mail)", ev_lower))
    global_ship = bool(re.search(r"(?:worldwide\s+shipping|international\s+shipping|ships?\s+worldwide)", ev_lower))

    if has_multi_market or global_ship:
        cur_part = cur_upper or "多币种"
        target_market = f"欧美多国/全球（{cur_part}，支持多地区/国际配送）"
    elif us_ship:
        target_market = f"美国本土（{cur_upper or 'USD'}，提及美国配送）"
    elif uk_ship or cur_upper == "GBP":
        target_market = f"英国市场（{cur_upper or 'GBP'}）"
    elif cur_upper == "EUR":
        if lang_base == "fr":
            target_market = "法语欧洲市场（EUR/法语）"
        elif lang_base == "de":
            target_market = "德语欧洲市场（EUR/德语）"
        elif lang_base == "es":
            target_market = "西语欧洲市场（EUR/西语）"
        elif lang_base == "it":
            target_market = "意语欧洲市场（EUR/意语）"
        elif lang_base == "nl":
            target_market = "荷语欧洲市场（EUR/荷语）"
        else:
            target_market = f"欧洲市场（EUR/{lang_label}）"
    elif cur_upper in CURRENCY_MARKET_MAP:
        base_market = CURRENCY_MARKET_MAP[cur_upper][1]
        if lang_base not in ("en", "") and lang_label not in base_market:
            target_market = f"{base_market[:-1]}/{lang_label}）"
        else:
            target_market = base_market
    elif cur_upper == "USD":
        if lang_base == "fr":
            target_market = "法语市场/跨境（USD/法语）"
        elif lang_base == "es":
            target_market = "西语市场/北美拉美（USD/西语）"
        elif lang_base == "he":
            target_market = "以色列/英语区（USD/希伯来语）"
        elif lang_base == "ar":
            target_market = "中东市场（USD/阿语）"
        else:
            target_market = "北美/英语区市场（USD）"
    else:
        target_market = f"{lang_label}市场（{cur_upper or '币种未知'}）"

    # 综合点评（1句可读中文）
    price_part = f"，客单价 {price_range}" if price_range and price_range != "-" else ""
    if pixels:
        px_text = "/".join(pixels[:3])
        if len(pixels) >= 2:
            marketing_part = f"已部署 {px_text} 等像素，具备明确投流意向"
        else:
            marketing_part = f"已部署 {px_text} 像素，开始搭建营销追踪"
    else:
        marketing_part = "暂未检测到广告像素，偏自然流量或刚上线阶段"

    commentary = (
        f"主营{category}{price_part}；品牌归属{brand_country}，面向{target_market}，{marketing_part}。"
    )
    return category, product_summary, brand_country, target_market, commentary, is_hard


async def _fetch_policy_text(session: aiohttp.ClientSession, final_host: str) -> str:
    """仅对验真通过的店铺尝试抓取联系/条款政策页，用于补充品牌归属地线索。"""
    short_timeout = aiohttp.ClientTimeout(total=8)
    collected: list[str] = []
    for path in POLICY_ENRICH_PATHS:
        url = f"https://{final_host}{path}"
        try:
            async with session.get(
                url,
                headers=DEFAULT_HEADERS,
                timeout=short_timeout,
                allow_redirects=True,
                max_redirects=3,
            ) as resp:
                if resp.status != 200:
                    continue
                text_html = await resp.text(encoding="utf-8", errors="ignore")
                soup = BeautifulSoup(text_html, "html.parser")
                main_el = soup.find("main") or soup.find("div", class_=re.compile("shopify-policy", re.I)) or soup.body
                if main_el:
                    clean = re.sub(r"\s+", " ", main_el.get_text(" ", strip=True))
                    if clean:
                        collected.append(clean[:3000])
                if path == "/policies/contact-information" and collected:
                    break
        except Exception:
            continue
    return " ".join(collected)


async def enrich_commentaries_with_llm(stores: list[StoreResult]) -> None:
    """可选：当用户自行配置 LLM_API_KEY（兼容 OpenAI Chat Completions 接口）时精炼点评。"""
    api_key = (os.getenv("LLM_API_KEY") or "").strip()
    if not api_key or not stores:
        return

    base_url = (os.getenv("LLM_BASE_URL") or "https://api.openai.com/v1").strip().rstrip("/")
    model = (os.getenv("LLM_MODEL") or "gpt-4o-mini").strip()
    endpoint = f"{base_url}/chat/completions"
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }

    log(f"检测到 LLM_API_KEY，使用 {model} 精炼 {len(stores)} 个站点的中文点评...")
    sem = asyncio.Semaphore(5)
    timeout = aiohttp.ClientTimeout(total=25)

    async def refine_one(session: aiohttp.ClientSession, store: StoreResult) -> None:
        async with sem:
            prompt = (
                "你是跨境电商独立站分析师。请基于以下信息用简短中文输出 JSON："
                '{"product_summary":"...","brand_country":"...","target_market":"...","commentary":"一句话综合点评"}'
                f"\n域名: {store.domain}\n标题: {store.title}\n描述: {store.description}"
                f"\n语言: {store.language}\n币种: {store.currency}\n价格区间: {store.price_range}"
                f"\n示例商品: {' / '.join(store.sample_products)}\n像素: {', '.join(store.pixels) or '无'}"
                f"\n初步判断: 品牌={store.brand_country} | 市场={store.target_market} | 品类={store.category}"
            )
            payload = {
                "model": model,
                "messages": [{"role": "user", "content": prompt}],
                "temperature": 0.2,
                "response_format": {"type": "json_object"},
            }
            try:
                async with session.post(endpoint, headers=headers, json=payload) as resp:
                    if resp.status != 200:
                        return
                    data = await resp.json(content_type=None)
                    content = data["choices"][0]["message"]["content"]
                    parsed = json.loads(content)
                    if isinstance(parsed, dict):
                        if parsed.get("product_summary"):
                            store.product_summary = str(parsed["product_summary"]).strip()[:120]
                        if parsed.get("brand_country"):
                            store.brand_country = str(parsed["brand_country"]).strip()[:60]
                        if parsed.get("target_market"):
                            store.target_market = str(parsed["target_market"]).strip()[:80]
                        if parsed.get("commentary"):
                            store.commentary = str(parsed["commentary"]).strip()[:200]
            except Exception:
                return

    async with aiohttp.ClientSession(timeout=timeout) as session:
        await asyncio.gather(*(refine_one(session, s) for s in stores), return_exceptions=True)


async def _fetch_products_info(
    session: aiohttp.ClientSession,
    final_host: str,
    currency: str,
) -> tuple[int, int, str, list[str], str, list[str], str]:
    """返回 (product_count, products_with_images, products_source, sample_titles, price_range, product_types, extra_keywords)."""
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
                    type_counter: Counter[str] = Counter()
                    extra_parts: list[str] = []
                    for prod in data["products"]:
                        if not isinstance(prod, dict):
                            continue
                        p_title = str(prod.get("title") or "").strip()
                        if _is_demo_product(p_title):
                            continue
                        valid_count += 1
                        if len(sample_titles) < 3:
                            sample_titles.append(p_title)
                        p_type = str(prod.get("product_type") or "").strip()
                        if p_type:
                            type_counter[p_type] += 1
                        vendor = str(prod.get("vendor") or "").strip()
                        if vendor and len(extra_parts) < 20:
                            extra_parts.append(vendor)
                        tags = prod.get("tags")
                        if isinstance(tags, list) and tags:
                            extra_parts.extend(str(t).strip() for t in tags[:5] if t)
                        elif isinstance(tags, str) and tags.strip():
                            extra_parts.append(tags.strip()[:120])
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
                    top_types = [t for t, _ in type_counter.most_common(5)]
                    return (
                        valid_count,
                        with_images,
                        "products.json",
                        sample_titles,
                        _format_price_range(prices, currency),
                        top_types,
                        " ".join(extra_parts)[:1000],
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
                    return len(product_urls), 0, "sitemap", sample_slugs, "-", [], ""
    except Exception:
        pass

    return 0, 0, "none", [], "-", [], ""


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
            product_types,
            extra_keywords,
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

        # 提取语言、地区、多市场及页脚/JSON-LD 位置线索
        sample_text_for_lang = " ".join([title, description, " ".join(sample_products)])
        language = _detect_language(soup, body, sample_text_for_lang)
        sc_match = SHOPIFY_COUNTRY_RE.search(body)
        shopify_country = sc_match.group(1).upper() if sc_match else ""
        hreflang_count = len(re.findall(r"\bhreflang\s*=", body_lower))
        has_multi_market = (
            'name="country_code"' in body_lower
            or "localization-form" in body_lower
            or hreflang_count >= 2
        )
        jsonld_loc = _extract_jsonld_location(soup)
        footer_el = soup.find("footer")
        if footer_el:
            footer_text = re.sub(r"\s+", " ", footer_el.get_text(" ", strip=True))[:4000]
        else:
            footer_text = re.sub(r"\s+", " ", soup.get_text(" ", strip=True))[-4000:]

        (
            category,
            product_summary,
            brand_country,
            target_market,
            commentary,
            is_hard_country,
        ) = analyze_store(
            domain=domain,
            title=title,
            description=description,
            currency=currency,
            language=language,
            product_count=product_count,
            price_range=price_range,
            pixels=pixels,
            sample_products=sample_products,
            product_types=product_types,
            extra_keywords=extra_keywords,
            evidence_text=footer_text,
            jsonld_loc=jsonld_loc,
            shopify_country=shopify_country,
            has_multi_market=has_multi_market,
        )

        # 仅在未获取到硬证据国家时，轻量补抓联系/条款页
        if not is_hard_country:
            policy_text = await _fetch_policy_text(session, final_host)
            if policy_text:
                (
                    category,
                    product_summary,
                    brand_country,
                    target_market,
                    commentary,
                    _,
                ) = analyze_store(
                    domain=domain,
                    title=title,
                    description=description,
                    currency=currency,
                    language=language,
                    product_count=product_count,
                    price_range=price_range,
                    pixels=pixels,
                    sample_products=sample_products,
                    product_types=product_types,
                    extra_keywords=extra_keywords,
                    evidence_text=f"{footer_text} {policy_text}",
                    jsonld_loc=jsonld_loc,
                    shopify_country=shopify_country,
                    has_multi_market=has_multi_market,
                )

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
            product_types=product_types,
            language=language,
            category=category,
            product_summary=product_summary,
            brand_country=brand_country,
            target_market=target_market,
            commentary=commentary,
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
# 步骤 4：保存 SQLite 数据库与 CSV
# ---------------------------------------------------------------------------


def _backfill_csv_into_db(conn: sqlite3.Connection) -> None:
    """当 stores 表为空时，自动导入 output/ 下已有的历史 CSV 文件。"""
    csv_files = sorted(OUTPUT_DIR.glob("shopify_stores_*.csv"))
    if not csv_files:
        return
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    imported = 0
    for csv_file in csv_files:
        m = re.search(r"(\d{4}-\d{2}-\d{2})", csv_file.name)
        disc_date = m.group(1) if m else datetime.now(timezone.utc).strftime("%Y-%m-%d")
        try:
            with csv_file.open("r", encoding="utf-8-sig", newline="") as f:
                reader = csv.DictReader(f)
                for row in reader:
                    domain = normalize_domain(row.get("独立域名") or "")
                    if not domain:
                        continue
                    url = (row.get("访问链接") or f"https://{domain}/").strip()
                    title = (row.get("店铺标题") or domain).strip()
                    desc = (row.get("描述") or "").strip()
                    cur = (row.get("币种") or "").strip()
                    price_range = (row.get("价格区间") or "-").strip()
                    prod_count = parse_int(row.get("商品数"), 0)
                    img_count = parse_int(row.get("有图商品数"), 0)
                    prod_src = (row.get("商品来源") or "products.json").strip()
                    px_raw = (row.get("广告像素") or "").strip()
                    pixels = (
                        [p.strip() for p in px_raw.split(",") if p.strip() and p.strip() != "-"]
                        if px_raw and px_raw != "-"
                        else []
                    )
                    has_policy = 1 if (row.get("含政策页") or "").strip() == "是" else 0
                    has_email = 1 if (row.get("含域名邮箱") or "").strip() == "是" else 0
                    score = parse_int(row.get("评分"), 0)
                    tier = (row.get("评级") or "").strip()
                    samples_raw = (row.get("示例商品") or "").strip()
                    samples = [s.strip() for s in samples_raw.split("|") if s.strip()]
                    lang = (row.get("站点语言") or "").strip()
                    if not lang:
                        sample_text = f"{title} {desc} {' '.join(samples)}"
                        if re.search(r"[\u0590-\u05FF]", sample_text):
                            lang = "he"
                        elif re.search(r"[\u0600-\u06FF]", sample_text):
                            lang = "ar"
                        elif re.search(r"[àâçéèêëîïôùûüÿœ]", sample_text.lower()):
                            lang = "fr"
                        elif re.search(r"[áéíóúñ¿¡]", sample_text.lower()):
                            lang = "es"
                        elif cur == "CLP":
                            lang = "es"
                        else:
                            lang = "en"
                    cat = (row.get("主营品类") or "").strip()
                    p_sum = (row.get("主营产品") or "").strip()
                    b_country = (row.get("品牌国家") or "").strip()
                    t_market = (row.get("面向市场") or "").strip()
                    comm = (row.get("站点点评") or "").strip()
                    if not (cat and p_sum and b_country and t_market and comm):
                        cat, p_sum, b_country, t_market, comm, _ = analyze_store(
                            domain=domain,
                            title=title,
                            description=desc,
                            currency=cur,
                            language=lang,
                            product_count=prod_count,
                            price_range=price_range,
                            pixels=pixels,
                            sample_products=samples,
                            product_types=[],
                        )
                    cur_res = conn.execute(
                        """
                        INSERT OR IGNORE INTO stores (
                            discovered_date, discovered_at, domain, url, title, description,
                            category, product_summary, brand_country, target_market, commentary,
                            language, currency, product_count, products_with_images, products_source,
                            price_range, pixels, has_policy, has_domain_email, score, tier,
                            sample_products, product_types
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            disc_date,
                            now_iso,
                            domain,
                            url,
                            title,
                            desc,
                            cat,
                            p_sum,
                            b_country,
                            t_market,
                            comm,
                            lang,
                            cur,
                            prod_count,
                            img_count,
                            prod_src,
                            price_range,
                            ", ".join(pixels),
                            has_policy,
                            has_email,
                            score,
                            tier,
                            " | ".join(samples),
                            "",
                        ),
                    )
                    if cur_res.rowcount > 0:
                        imported += 1
        except Exception as exc:
            log(f"历史 CSV 回填失败 ({csv_file.name}): {exc}")
    conn.commit()
    if imported > 0:
        log(f"已从历史 CSV 自动回填 {imported} 条记录到 SQLite ({DB_FILE.name})")


def init_db(db_path: Path) -> None:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute("PRAGMA journal_mode=DELETE;")
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS stores (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                discovered_date TEXT NOT NULL,
                discovered_at TEXT NOT NULL,
                domain TEXT NOT NULL UNIQUE,
                url TEXT NOT NULL,
                title TEXT,
                description TEXT,
                category TEXT,
                product_summary TEXT,
                brand_country TEXT,
                target_market TEXT,
                commentary TEXT,
                language TEXT,
                currency TEXT,
                product_count INTEGER DEFAULT 0,
                products_with_images INTEGER DEFAULT 0,
                products_source TEXT,
                price_range TEXT,
                pixels TEXT,
                has_policy INTEGER DEFAULT 0,
                has_domain_email INTEGER DEFAULT 0,
                score INTEGER DEFAULT 0,
                tier TEXT,
                sample_products TEXT,
                product_types TEXT
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS daily_runs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                run_date TEXT NOT NULL,
                ran_at TEXT NOT NULL,
                lookback_days TEXT,
                scanned_count INTEGER DEFAULT 0,
                dns_matched_count INTEGER DEFAULT 0,
                verified_count INTEGER DEFAULT 0,
                high_intent_count INTEGER DEFAULT 0
            )
            """
        )
        conn.execute("CREATE INDEX IF NOT EXISTS idx_stores_date ON stores(discovered_date)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_stores_country ON stores(brand_country)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_stores_category ON stores(category)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_stores_score ON stores(score)")
        conn.commit()

        count = conn.execute("SELECT COUNT(*) FROM stores").fetchone()[0]
        if count == 0:
            _backfill_csv_into_db(conn)
    finally:
        conn.close()


def save_to_sqlite(
    db_path: Path,
    date_str: str,
    stores: list[StoreResult],
    stats: dict[str, int],
    lookback_days: list[int],
) -> None:
    db_path.parent.mkdir(parents=True, exist_ok=True)
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    high_intent_count = sum(1 for s in stores if s.score >= 70 or (s.pixels and s.score >= 55))
    inserted = 0
    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute("PRAGMA journal_mode=DELETE;")
        for s in stores:
            cur = conn.execute(
                """
                INSERT OR IGNORE INTO stores (
                    discovered_date, discovered_at, domain, url, title, description,
                    category, product_summary, brand_country, target_market, commentary,
                    language, currency, product_count, products_with_images, products_source,
                    price_range, pixels, has_policy, has_domain_email, score, tier,
                    sample_products, product_types
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    date_str,
                    now_iso,
                    s.domain,
                    s.url,
                    s.title,
                    s.description,
                    s.category,
                    s.product_summary,
                    s.brand_country,
                    s.target_market,
                    s.commentary,
                    s.language,
                    s.currency,
                    s.product_count,
                    s.products_with_images,
                    s.products_source,
                    s.price_range,
                    ", ".join(s.pixels),
                    1 if s.has_policy else 0,
                    1 if s.has_domain_email else 0,
                    s.score,
                    s.tier,
                    " | ".join(s.sample_products),
                    ", ".join(s.product_types),
                ),
            )
            if cur.rowcount > 0:
                inserted += 1

        conn.execute(
            """
            INSERT INTO daily_runs (
                run_date, ran_at, lookback_days, scanned_count,
                dns_matched_count, verified_count, high_intent_count
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (
                date_str,
                now_iso,
                ",".join(str(d) for d in lookback_days),
                stats.get("scanned", 0),
                stats.get("dns_matched", 0),
                len(stores),
                high_intent_count,
            ),
        )
        conn.commit()
    finally:
        conn.close()
    log(f"SQLite 已写入 {inserted} 条新站点及本次运行记录: {db_path}")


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
                "主营品类",
                "主营产品",
                "品牌国家",
                "面向市场",
                "站点点评",
                "站点语言",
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
                    s.category,
                    s.product_summary,
                    s.brand_country,
                    s.target_market,
                    s.commentary,
                    s.language,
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
              <div style="background:#f8fafc;border-left:3px solid #3b82f6;border-radius:4px;padding:8px 10px;margin-top:8px;font-size:12px;line-height:1.5;color:#334155;word-break:break-word;overflow-wrap:anywhere;">
                <div><strong>主营：</strong>{html.escape(s.product_summary or s.category or '-')}</div>
                <div><strong>品牌：</strong>{html.escape(s.brand_country or '待确认')} · <strong>市场：</strong>{html.escape(s.target_market or '待确认')}</div>
                <div><strong>点评：</strong>{html.escape(s.commentary or '-')}</div>
              </div>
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
            lines.append(
                f"   主营: {s.product_summary} | 品牌: {s.brand_country} | 市场: {s.target_market}"
            )
            lines.append(f"   点评: {s.commentary}")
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

    # 初始化 SQLite 数据库（如为空会自动回填历史 CSV）
    if not args.dry_run:
        init_db(DB_FILE)

    # 步骤 1：获取独立域名列表并去重
    if args.input_file:
        raw_domains = load_domains_from_file(Path(args.input_file))
        log(f"从本地文件读取到 {len(raw_domains)} 个独立域名")
    else:
        raw_domains = await fetch_nrd_domains(lookback_days)
        log(f"NRD 在线源合计去重得到 {len(raw_domains)} 个独立域名")

    seen_domains = load_seen_domains(SEEN_FILE, DB_FILE)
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

    # 可选：若配置了 LLM_API_KEY，精炼中文点评
    await enrich_commentaries_with_llm(verified_stores)

    stats = {
        "scanned": len(fresh_domains),
        "dns_matched": len(dns_matched),
    }

    # 步骤 4：保存 CSV、SQLite 并更新已推送列表（仅记录验真通过的域名）
    save_csv(verified_stores, csv_path)
    if not args.dry_run:
        save_to_sqlite(DB_FILE, date_str, verified_stores, stats, lookback_days)
        if verified_stores:
            append_seen_domains(SEEN_FILE, [s.domain for s in verified_stores])
            log(f"已将 {len(verified_stores)} 个新站写入 {SEEN_FILE}")
    else:
        log("处于 --dry-run 模式，不更新 data/seen_domains.txt 与 SQLite 数据库")

    # 步骤 5：发送邮件
    await send_email(date_str, verified_stores, stats, csv_path, args.dry_run)


def main() -> None:
    asyncio.run(async_main())


if __name__ == "__main__":
    main()
