#!/usr/bin/env python3
"""
每周 Shopify 独立站流量与活跃度追踪报告。

流程：
1. 从 data/shopify_stores.db 读取全部已发现的独立站域名（及最近一次历史周检快照）
2. 流式比对 3 个免费全球流量/热度榜单（仅在内存中保留库内命中的域名）：
   - Tranco Top 1M（综合多源流量热度榜）
   - Google CrUX Top Lists（Chrome 真实用户访问量分桶榜）
   - Majestic Million（独立外链子网数/权威度榜）
3. 并发实时检测存活状态、广告像素变化、评论插件（真实出单代理信号）、商品数变化与上新时间
4. 计算流量等级、预估月访客区间与活跃评分（0-100），写入 SQLite weekly_traffic_checks 表并导出 CSV
5. 通过 Resend API（或 SMTP 回退）发送手机端自适应卡片 HTML 周报邮件（附 CSV）
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import csv
import gzip
import html
import io
import json
import os
import re
import smtplib
import sqlite3
import tempfile
import zipfile
from dataclasses import dataclass, field
from datetime import datetime, timezone
from email import encoders
from email.header import Header
from email.mime.base import MIMEBase
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from pathlib import Path
from urllib.parse import urlparse

import aiohttp
from dotenv import load_dotenv

# ---------------------------------------------------------------------------
# 常量配置
# ---------------------------------------------------------------------------

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "data"
OUTPUT_DIR = BASE_DIR / "output"
DB_FILE = DATA_DIR / "shopify_stores.db"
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

TRANCO_URL = "https://tranco-list.eu/top-1m.csv.zip"
CRUX_URL = "https://raw.githubusercontent.com/zakird/crux-top-lists/main/data/global/current.csv.gz"
MAJESTIC_URL = "https://downloads.majestic.com/majestic_million.csv"
CRUX_API_URL = "https://chromeuxreport.googleapis.com/v1/records:queryRecord"

PIXEL_RULES: dict[str, tuple[str, ...]] = {
    "Meta": ("connect.facebook.net", "fbq("),
    "Google": ("googletagmanager.com", "gtag("),
    "TikTok": ("analytics.tiktok.com", "ttq."),
    "Klaviyo": ("static.klaviyo.com", "klaviyo"),
    "Pinterest": ("pintrk(", "s.pinimg.com/ct/"),
    "Snap": ("snaptr(", "sc-static.net/scevent"),
}

REVIEW_APP_RULES: dict[str, tuple[str, ...]] = {
    "Judge.me": ("judge.me", "jdgm-"),
    "Loox": ("loox.io", "loox-rating"),
    "Yotpo": ("staticw2.yotpo.com", "yotpo"),
    "Okendo": ("okendo.io", "oke-reviews"),
    "Stamped": ("stamped.io", "stamped-"),
    "Reviews.io": ("reviews.io", "widget.reviews"),
    "Trustpilot": ("trustpilot.com", "tp-widget"),
    "AliReviews": ("alireviews", "fireapps.io"),
    "Fera": ("fera.ai", "fera-"),
    "Vitals": ("vitals.co", "vtls-"),
}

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

TIER_RANKED = "🚀 已上百万榜"
TIER_CRUX_ACTIVE = "📈 真实起量(CrUX)"
TIER_GROWING = "🔥 投流/增长中"
TIER_ALIVE = "🟢 正常在线"
TIER_DEAD = "⚪ 疑似停运"

TIER_PRIORITY = {
    TIER_RANKED: 5,
    TIER_CRUX_ACTIVE: 4,
    TIER_GROWING: 3,
    TIER_ALIVE: 2,
    TIER_DEAD: 1,
}


# ---------------------------------------------------------------------------
# 数据结构与工具函数
# ---------------------------------------------------------------------------


@dataclass
class StoreRecord:
    domain: str
    url: str
    title: str
    category: str
    brand_country: str
    target_market: str
    initial_product_count: int
    price_range: str
    initial_pixels: list[str]
    discovered_date: str
    initial_score: int


@dataclass
class PrevCheck:
    check_date: str
    tranco_rank: int | None
    crux_rank: int | None
    majestic_rank: int | None
    crux_api_hit: bool
    current_product_count: int
    current_pixels: list[str]


@dataclass
class TrafficResult:
    store: StoreRecord
    final_host: str = ""
    is_alive: bool = False
    http_status: int = 0
    tranco_rank: int | None = None
    crux_rank: int | None = None
    majestic_rank: int | None = None
    majestic_ref_subnets: int | None = None
    crux_api_hit: bool = False
    crux_origin: str = ""
    crux_phone_pct: float | None = None
    crux_desktop_pct: float | None = None
    crux_tablet_pct: float | None = None
    crux_lcp_p75: int | None = None
    traffic_tier: str = TIER_DEAD
    estimated_traffic: str = "无（疑似停运/密码锁定）"
    traffic_score: int = 0
    current_product_count: int = 0
    product_delta: int = 0
    latest_product_update: str = ""
    current_pixels: list[str] = field(default_factory=list)
    new_pixels: list[str] = field(default_factory=list)
    review_apps: list[str] = field(default_factory=list)
    notes: str = ""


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


def normalize_host(raw: str) -> str:
    d = (raw or "").strip().lower()
    if not d:
        return ""
    if "://" in d:
        parsed = urlparse(d)
        d = parsed.hostname or ""
    d = d.split("/")[0].split(":")[0].strip().rstrip(".")
    if d.startswith("www."):
        d = d[4:]
    return d


def split_csv_list(raw: str | None) -> list[str]:
    if not raw:
        return []
    return [x.strip() for x in str(raw).split(",") if x.strip() and x.strip() != "-"]


def _is_demo_product(title: str) -> bool:
    t = title.strip().lower()
    if not t:
        return True
    return any(kw in t for kw in DEMO_PRODUCT_KEYWORDS)


def _format_rank(val: int | None) -> str:
    if val is None:
        return "-"
    if val >= 1_000_000:
        return f"Top {val / 1_000_000:.0f}M" if val % 1_000_000 == 0 else f"#{val:,}"
    if val >= 1_000 and val in (1_000, 5_000, 10_000, 50_000, 100_000, 500_000):
        return f"Top {val // 1_000}K"
    return f"#{val:,}"


# ---------------------------------------------------------------------------
# 步骤 1：读取 SQLite 站点与历史周检快照
# ---------------------------------------------------------------------------


def ensure_traffic_table(conn: sqlite3.Connection) -> None:
    conn.execute("PRAGMA journal_mode=DELETE;")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS weekly_traffic_checks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            check_date TEXT NOT NULL,
            checked_at TEXT NOT NULL,
            domain TEXT NOT NULL,
            is_alive INTEGER DEFAULT 0,
            http_status INTEGER DEFAULT 0,
            tranco_rank INTEGER,
            crux_rank INTEGER,
            majestic_rank INTEGER,
            majestic_ref_subnets INTEGER,
            crux_api_hit INTEGER DEFAULT 0,
            crux_origin TEXT,
            crux_phone_pct REAL,
            crux_desktop_pct REAL,
            crux_tablet_pct REAL,
            crux_lcp_p75 INTEGER,
            traffic_tier TEXT,
            estimated_traffic TEXT,
            traffic_score INTEGER DEFAULT 0,
            current_product_count INTEGER DEFAULT 0,
            product_delta INTEGER DEFAULT 0,
            latest_product_update TEXT,
            current_pixels TEXT,
            new_pixels TEXT,
            review_apps TEXT,
            notes TEXT,
            UNIQUE(check_date, domain)
        )
        """
    )
    # 兼容旧版表结构：幂等补齐新增 CrUX API 字段
    existing_cols = {
        row[1] for row in conn.execute("PRAGMA table_info(weekly_traffic_checks)").fetchall()
    }
    new_cols = {
        "crux_api_hit": "INTEGER DEFAULT 0",
        "crux_origin": "TEXT",
        "crux_phone_pct": "REAL",
        "crux_desktop_pct": "REAL",
        "crux_tablet_pct": "REAL",
        "crux_lcp_p75": "INTEGER",
    }
    for col_name, col_type in new_cols.items():
        if col_name not in existing_cols:
            conn.execute(
                f"ALTER TABLE weekly_traffic_checks ADD COLUMN {col_name} {col_type}"
            )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_traffic_date ON weekly_traffic_checks(check_date)"
    )
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_traffic_domain ON weekly_traffic_checks(domain)"
    )
    conn.commit()


def load_stores_and_prev(
    db_path: Path, today_date: str, max_stores: int = 0
) -> tuple[list[StoreRecord], dict[str, PrevCheck]]:
    if not db_path.exists():
        log(f"未找到 SQLite 数据库 {db_path}，无待检测站点。")
        return [], {}

    stores: list[StoreRecord] = []
    prev_map: dict[str, PrevCheck] = {}

    conn = sqlite3.connect(str(db_path))
    try:
        cur = conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='stores'"
        )
        if not cur.fetchone():
            log("SQLite 中尚无 stores 表。")
            return [], {}

        query = """
            SELECT domain, url, title, category, brand_country, target_market,
                   product_count, price_range, pixels, discovered_date, score
            FROM stores
            ORDER BY score DESC, discovered_date DESC
        """
        rows = conn.execute(query).fetchall()
        for row in rows:
            domain = normalize_host(str(row[0] or ""))
            if not domain:
                continue
            stores.append(
                StoreRecord(
                    domain=domain,
                    url=(row[1] or f"https://{domain}/").strip(),
                    title=(row[2] or domain).strip(),
                    category=(row[3] or "综合百货").strip(),
                    brand_country=(row[4] or "待确认").strip(),
                    target_market=(row[5] or "待确认").strip(),
                    initial_product_count=int(row[6] or 0),
                    price_range=(row[7] or "-").strip(),
                    initial_pixels=split_csv_list(row[8]),
                    discovered_date=(row[9] or "").strip(),
                    initial_score=int(row[10] or 0),
                )
            )
            if max_stores > 0 and len(stores) >= max_stores:
                break

        cur_wt = conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='weekly_traffic_checks'"
        )
        if cur_wt.fetchone():
            cols = {
                r[1] for r in conn.execute("PRAGMA table_info(weekly_traffic_checks)").fetchall()
            }
            crux_hit_expr = "w.crux_api_hit" if "crux_api_hit" in cols else "0"
            prev_rows = conn.execute(
                f"""
                SELECT w.domain, w.check_date, w.tranco_rank, w.crux_rank,
                       w.majestic_rank, {crux_hit_expr}, w.current_product_count, w.current_pixels
                FROM weekly_traffic_checks w
                INNER JOIN (
                    SELECT domain, MAX(check_date) AS max_date
                    FROM weekly_traffic_checks
                    WHERE check_date < ?
                    GROUP BY domain
                ) latest
                ON w.domain = latest.domain AND w.check_date = latest.max_date
                """,
                (today_date,),
            ).fetchall()
            for prow in prev_rows:
                d = normalize_host(str(prow[0] or ""))
                if d:
                    prev_map[d] = PrevCheck(
                        check_date=str(prow[1] or ""),
                        tranco_rank=int(prow[2]) if prow[2] is not None else None,
                        crux_rank=int(prow[3]) if prow[3] is not None else None,
                        majestic_rank=int(prow[4]) if prow[4] is not None else None,
                        crux_api_hit=bool(prow[5]),
                        current_product_count=int(prow[6] or 0),
                        current_pixels=split_csv_list(prow[7]),
                    )
    finally:
        conn.close()

    return stores, prev_map


# ---------------------------------------------------------------------------
# 步骤 2：流式下载并匹配免费全球流量/热度榜
# ---------------------------------------------------------------------------


async def _download_to_temp(
    session: aiohttp.ClientSession, url: str, suffix: str, label: str
) -> Path | None:
    tmp_path: str | None = None
    try:
        async with session.get(url, headers=DEFAULT_HEADERS, allow_redirects=True) as resp:
            if resp.status != 200:
                log(f"{label} 下载失败: HTTP {resp.status}，跳过")
                return None
            fd, tmp_path = tempfile.mkstemp(suffix=suffix)
            total = 0
            with os.fdopen(fd, "wb") as f:
                async for chunk in resp.content.iter_chunked(128 * 1024):
                    f.write(chunk)
                    total += len(chunk)
            log(f"{label} 下载完成（{total / 1024 / 1024:.1f} MB）")
            return Path(tmp_path)
    except Exception as exc:
        log(f"{label} 下载异常（跳过）: {exc}")
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        return None


def _parse_tranco_zip(zip_path: Path, target_domains: set[str]) -> dict[str, int]:
    matches: dict[str, int] = {}
    try:
        with zipfile.ZipFile(zip_path) as zf:
            csv_names = [n for n in zf.namelist() if n.lower().endswith(".csv")]
            if not csv_names:
                return matches
            with zf.open(csv_names[0]) as raw_entry:
                with io.TextIOWrapper(raw_entry, encoding="utf-8", errors="ignore") as f:
                    for line in f:
                        parts = line.strip().split(",")
                        if len(parts) < 2:
                            continue
                        domain = normalize_host(parts[1])
                        if domain in target_domains:
                            try:
                                rank = int(parts[0].strip())
                            except ValueError:
                                continue
                            if domain not in matches or rank < matches[domain]:
                                matches[domain] = rank
    except Exception as exc:
        log(f"Tranco 解析失败: {exc}")
    finally:
        try:
            zip_path.unlink(missing_ok=True)
        except OSError:
            pass
    log(f"Tranco Top 1M 命中库内域名: {len(matches)} 个")
    return matches


def _parse_crux_gz(gz_path: Path, target_domains: set[str]) -> dict[str, int]:
    matches: dict[str, int] = {}
    try:
        with gzip.open(gz_path, "rt", encoding="utf-8", errors="ignore") as f:
            for idx, line in enumerate(f):
                if idx == 0 and line.lower().startswith("origin"):
                    continue
                parts = line.strip().split(",")
                if len(parts) < 2:
                    continue
                domain = normalize_host(parts[0])
                if domain in target_domains:
                    try:
                        rank = int(parts[1].strip())
                    except ValueError:
                        continue
                    if domain not in matches or rank < matches[domain]:
                        matches[domain] = rank
    except Exception as exc:
        log(f"CrUX 解析失败: {exc}")
    finally:
        try:
            gz_path.unlink(missing_ok=True)
        except OSError:
            pass
    log(f"Google CrUX 榜命中库内域名: {len(matches)} 个")
    return matches


def _parse_majestic_csv(csv_path: Path, target_domains: set[str]) -> dict[str, tuple[int, int]]:
    matches: dict[str, tuple[int, int]] = {}
    try:
        with csv_path.open("r", encoding="utf-8", errors="ignore", newline="") as f:
            reader = csv.DictReader(f)
            for row in reader:
                raw_dom = row.get("Domain") or ""
                domain = normalize_host(raw_dom)
                if domain not in target_domains:
                    continue
                try:
                    g_rank = int(row.get("GlobalRank") or 0)
                    ref_sub = int(row.get("RefSubNets") or 0)
                except ValueError:
                    continue
                if g_rank > 0:
                    prev = matches.get(domain)
                    if prev is None or g_rank < prev[0]:
                        matches[domain] = (g_rank, ref_sub)
    except Exception as exc:
        log(f"Majestic Million 解析失败: {exc}")
    finally:
        try:
            csv_path.unlink(missing_ok=True)
        except OSError:
            pass
    log(f"Majestic Million 命中库内域名: {len(matches)} 个")
    return matches


async def fetch_ranking_matches(
    target_domains: set[str],
) -> tuple[dict[str, int], dict[str, int], dict[str, tuple[int, int]]]:
    if not target_domains:
        return {}, {}, {}

    timeout = aiohttp.ClientTimeout(total=120)
    async with aiohttp.ClientSession(timeout=timeout) as session:
        tranco_path, crux_path, majestic_path = await asyncio.gather(
            _download_to_temp(session, TRANCO_URL, ".zip", "Tranco Top 1M"),
            _download_to_temp(session, CRUX_URL, ".csv.gz", "Google CrUX"),
            _download_to_temp(session, MAJESTIC_URL, ".csv", "Majestic Million"),
        )

    tranco_matches = (
        await asyncio.to_thread(_parse_tranco_zip, tranco_path, target_domains)
        if tranco_path
        else {}
    )
    crux_matches = (
        await asyncio.to_thread(_parse_crux_gz, crux_path, target_domains)
        if crux_path
        else {}
    )
    majestic_matches = (
        await asyncio.to_thread(_parse_majestic_csv, majestic_path, target_domains)
        if majestic_path
        else {}
    )
    return tranco_matches, crux_matches, majestic_matches


# ---------------------------------------------------------------------------
# 步骤 3：并发实时检测存活、像素、评论插件与商品增长
# ---------------------------------------------------------------------------


def _detect_markers(body_lower: str, rules: dict[str, tuple[str, ...]]) -> list[str]:
    found: list[str] = []
    for name, markers in rules.items():
        if any(m in body_lower for m in markers):
            found.append(name)
    return found


def _classify_traffic_and_score(res: TrafficResult, prev: PrevCheck | None) -> None:
    best_rank = min(
        [r for r in (res.tranco_rank, res.crux_rank) if r is not None],
        default=None,
    )
    has_any_rank = (
        res.tranco_rank is not None
        or res.crux_rank is not None
        or res.majestic_rank is not None
    )

    if has_any_rank:
        res.traffic_tier = TIER_RANKED
        if best_rank is not None and best_rank <= 100_000:
            res.estimated_traffic = "高流量（预估月访客 10万+）"
        elif best_rank is not None and best_rank <= 500_000:
            res.estimated_traffic = "中高流量（预估月访客 3万–10万）"
        elif best_rank is not None and best_rank <= 1_000_000:
            res.estimated_traffic = "中等流量（预估月访客 1万–3万）"
        elif (best_rank is not None and best_rank <= 5_000_000) or (
            res.majestic_rank is not None
        ):
            res.estimated_traffic = "起步流量（预估月访客 2千–1万）"
        else:
            res.estimated_traffic = "初期自然流量（预估月访客 数百–2千，已入 Chrome 榜）"
    elif res.crux_api_hit:
        res.traffic_tier = TIER_CRUX_ACTIVE
        res.estimated_traffic = "真实起量（已入 Chrome 28天真实访问库，预估月访客数百–数千+）"
    elif res.is_alive and (
        res.current_pixels or res.review_apps or res.product_delta >= 3
    ):
        res.traffic_tier = TIER_GROWING
        res.estimated_traffic = "未进全球榜（投流/活跃增长中）"
    elif res.is_alive:
        res.traffic_tier = TIER_ALIVE
        res.estimated_traffic = "未进全球榜（正常在线）"
    else:
        res.traffic_tier = TIER_DEAD
        res.estimated_traffic = "无（疑似停运/密码锁定）"

    # 综合流量/活跃评分（0-100）
    score = 0
    if res.is_alive:
        score += 10
    if best_rank is not None:
        if best_rank <= 100_000:
            score += 65
        elif best_rank <= 500_000:
            score += 55
        elif best_rank <= 1_000_000:
            score += 45
        elif best_rank <= 5_000_000:
            score += 35
        else:
            score += 25
    elif res.majestic_rank is not None:
        score += 30
    elif res.crux_api_hit:
        score += 30
    if res.majestic_rank is not None and res.majestic_ref_subnets:
        if res.majestic_ref_subnets >= 20:
            score += 10
        elif res.majestic_ref_subnets >= 5:
            score += 5
    if res.current_pixels:
        score += 15 if len(res.current_pixels) >= 2 else 10
    if res.review_apps:
        score += 10
    if res.product_delta >= 3:
        score += 5
    res.traffic_score = min(score, 100)

    # 环比与变化备注
    notes: list[str] = []
    if prev:
        prev_ranked = any(
            x is not None for x in (prev.tranco_rank, prev.crux_rank, prev.majestic_rank)
        )
        if has_any_rank and not prev_ranked:
            notes.append("本周新上百万榜")
        elif res.tranco_rank and prev.tranco_rank and res.tranco_rank < prev.tranco_rank:
            notes.append(f"Tranco ↑{prev.tranco_rank - res.tranco_rank:,}")
        elif res.crux_rank and prev.crux_rank and res.crux_rank < prev.crux_rank:
            notes.append(f"CrUX 升至 {_format_rank(res.crux_rank)}")
        if res.crux_api_hit and not prev.crux_api_hit:
            notes.append("本周首次进入Chrome真实访问库")
        if res.current_product_count > prev.current_product_count:
            notes.append(
                f"较上周商品 +{res.current_product_count - prev.current_product_count}"
            )
    if res.crux_phone_pct is not None and res.crux_phone_pct >= 75.0:
        notes.append("移动端流量占比高（偏社媒投流）")
    if res.new_pixels:
        notes.append(f"新装像素: {'/'.join(res.new_pixels)}")
    if res.review_apps:
        notes.append(f"评论插件: {'/'.join(res.review_apps[:2])}")
    if res.product_delta > 0:
        notes.append(f"较收录时商品 +{res.product_delta}")
    elif res.product_delta < 0:
        notes.append(f"较收录时商品 {res.product_delta}")
    res.notes = " · ".join(notes)


async def _check_single_store(
    session: aiohttp.ClientSession,
    sem: asyncio.Semaphore,
    store: StoreRecord,
    tranco_rank: int | None,
    crux_rank: int | None,
    majestic_info: tuple[int, int] | None,
    prev: PrevCheck | None,
) -> TrafficResult:
    res = TrafficResult(
        store=store,
        tranco_rank=tranco_rank,
        crux_rank=crux_rank,
        majestic_rank=majestic_info[0] if majestic_info else None,
        majestic_ref_subnets=majestic_info[1] if majestic_info else None,
        current_product_count=store.initial_product_count,
    )
    async with sem:
        final_host = store.domain
        try:
            async with session.get(
                store.url or f"https://{store.domain}/",
                headers=DEFAULT_HEADERS,
                allow_redirects=True,
                max_redirects=5,
            ) as resp:
                res.http_status = resp.status
                parsed = urlparse(str(resp.url))
                is_password_page = "/password" in (parsed.path or "").lower()
                if resp.status == 200 and not is_password_page:
                    res.is_alive = True
                    final_host = (parsed.hostname or store.domain).lower().rstrip(".")
                    res.final_host = final_host
                    body = await resp.text(encoding="utf-8", errors="ignore")
                    body_lower = body.lower()
                    res.current_pixels = _detect_markers(body_lower, PIXEL_RULES)
                    init_set = {p.lower() for p in store.initial_pixels}
                    res.new_pixels = [
                        p for p in res.current_pixels if p.lower() not in init_set
                    ]
                    res.review_apps = _detect_markers(body_lower, REVIEW_APP_RULES)
        except Exception:
            res.is_alive = False

        if res.is_alive:
            products_url = f"https://{final_host}/products.json?limit=20"
            try:
                async with session.get(
                    products_url, headers=DEFAULT_HEADERS, allow_redirects=True
                ) as p_resp:
                    if p_resp.status == 200:
                        data = await p_resp.json(content_type=None)
                        if isinstance(data, dict) and isinstance(data.get("products"), list):
                            valid_count = 0
                            latest_dt = ""
                            for prod in data["products"]:
                                if not isinstance(prod, dict):
                                    continue
                                p_title = str(prod.get("title") or "").strip()
                                if _is_demo_product(p_title):
                                    continue
                                valid_count += 1
                                for field_name in ("updated_at", "created_at"):
                                    raw_dt = str(prod.get(field_name) or "")[:10]
                                    if re.match(r"^\d{4}-\d{2}-\d{2}$", raw_dt) and raw_dt > latest_dt:
                                        latest_dt = raw_dt
                            res.current_product_count = valid_count
                            res.latest_product_update = latest_dt
            except Exception:
                pass

            res.product_delta = res.current_product_count - store.initial_product_count

    _classify_traffic_and_score(res, prev)
    return res


async def query_crux_api_for_results(
    results: list[TrafficResult], api_key: str
) -> None:
    """使用免费 Google Chrome UX Report API 单域查询是否具备 28 天真实 Chrome 访问记录。"""
    key = (api_key or "").strip()
    if not key or not results:
        log("未配置 CRUX_API_KEY，跳过 CrUX API 单域名真实访问检测。")
        return

    log(f"开始通过 CrUX API 检测 {len(results)} 个独立站的真实 Chrome 访问记录...")
    url = f"{CRUX_API_URL}?key={key}"
    pace_lock = asyncio.Lock()
    last_call = 0.0
    min_interval = 0.45  # 安全低于 150 QPM 免费限额
    abort_event = asyncio.Event()
    hits = 0
    queried = 0
    errors = 0

    async def paced_post(
        session: aiohttp.ClientSession, origin: str
    ) -> tuple[int, dict[str, object] | None, str]:
        nonlocal last_call
        for attempt in range(2):
            if abort_event.is_set():
                return 0, None, "aborted"
            async with pace_lock:
                now = asyncio.get_running_loop().time()
                wait_for = min_interval - (now - last_call)
                if wait_for > 0:
                    await asyncio.sleep(wait_for)
                last_call = asyncio.get_running_loop().time()
            try:
                async with session.post(
                    url,
                    json={
                        "origin": origin,
                        "metrics": ["form_factors", "largest_contentful_paint"],
                    },
                ) as resp:
                    if resp.status == 200:
                        data = await resp.json(content_type=None)
                        return 200, data if isinstance(data, dict) else None, ""
                    if resp.status == 404:
                        return 404, None, ""
                    err_text = await resp.text(encoding="utf-8", errors="ignore")
                    if resp.status == 429 and attempt == 0:
                        log("CrUX API 触发 429 限流，等待 5 秒后重试一次...")
                        await asyncio.sleep(5)
                        continue
                    return resp.status, None, err_text[:300]
            except Exception as exc:
                return 0, None, str(exc)[:200]
        return 429, None, "rate limited after retry"

    sem = asyncio.Semaphore(3)
    timeout = aiohttp.ClientTimeout(total=15)

    async def check_one(session: aiohttp.ClientSession, r: TrafficResult) -> None:
        nonlocal hits, queried, errors
        if abort_event.is_set():
            return
        async with sem:
            primary_host = (r.final_host or r.store.domain).lower().rstrip(".")
            alt_host = (
                primary_host[4:]
                if primary_host.startswith("www.")
                else f"www.{primary_host}"
            )
            candidates = [f"https://{primary_host}"]
            if alt_host != primary_host:
                candidates.append(f"https://{alt_host}")

            for origin in candidates:
                if abort_event.is_set():
                    return
                status, data, err_text = await paced_post(session, origin)
                queried += 1
                if status == 200 and data:
                    metrics = (data.get("record") or {}).get("metrics") or {}
                    fractions = (metrics.get("form_factors") or {}).get("fractions") or {}
                    r.crux_api_hit = True
                    r.crux_origin = origin
                    if isinstance(fractions.get("phone"), (int, float)):
                        r.crux_phone_pct = round(float(fractions["phone"]) * 100, 1)
                    if isinstance(fractions.get("desktop"), (int, float)):
                        r.crux_desktop_pct = round(float(fractions["desktop"]) * 100, 1)
                    if isinstance(fractions.get("tablet"), (int, float)):
                        r.crux_tablet_pct = round(float(fractions["tablet"]) * 100, 1)
                    lcp_p75 = ((metrics.get("largest_contentful_paint") or {}).get("percentiles") or {}).get("p75")
                    if isinstance(lcp_p75, (int, float)):
                        r.crux_lcp_p75 = int(lcp_p75)
                    hits += 1
                    return
                if status == 404:
                    continue
                if status in (401, 403):
                    errors += 1
                    log(f"CrUX API 认证/权限错误 (HTTP {status})，停止后续 CrUX 查询: {err_text}")
                    abort_event.set()
                    return
                if status != 0:
                    errors += 1
                    log(f"CrUX API 查询异常 ({origin}, HTTP {status}): {err_text}")
                break

    async with aiohttp.ClientSession(timeout=timeout) as session:
        await asyncio.gather(*(check_one(session, r) for r in results), return_exceptions=True)

    log(f"CrUX API 检测完成 | 请求次数={queried} | 命中真实访问={hits} | 异常={errors}")


def sort_traffic_results(results: list[TrafficResult]) -> list[TrafficResult]:
    def sort_key(r: TrafficResult) -> tuple[int, int, int, int, int]:
        best_rank = min(
            [x for x in (r.tranco_rank, r.crux_rank, r.majestic_rank) if x is not None],
            default=999_999_999,
        )
        return (
            TIER_PRIORITY.get(r.traffic_tier, 0),
            r.traffic_score,
            -best_rank,
            len(r.current_pixels),
            r.current_product_count,
        )

    results.sort(key=sort_key, reverse=True)
    return results


async def check_all_stores(
    stores: list[StoreRecord],
    tranco_matches: dict[str, int],
    crux_matches: dict[str, int],
    majestic_matches: dict[str, tuple[int, int]],
    prev_map: dict[str, PrevCheck],
    concurrency: int,
    crux_api_key: str = "",
) -> list[TrafficResult]:
    if not stores:
        return []
    log(f"开始实时检测 {len(stores)} 个独立站的存活状态、像素、评论插件与商品增长...")
    sem = asyncio.Semaphore(max(1, concurrency))
    timeout = aiohttp.ClientTimeout(total=15)
    connector = aiohttp.TCPConnector(limit=max(10, concurrency * 2), ssl=False)
    async with aiohttp.ClientSession(timeout=timeout, connector=connector) as session:
        tasks = [
            _check_single_store(
                session=session,
                sem=sem,
                store=s,
                tranco_rank=tranco_matches.get(s.domain),
                crux_rank=crux_matches.get(s.domain),
                majestic_info=majestic_matches.get(s.domain),
                prev=prev_map.get(s.domain),
            )
            for s in stores
        ]
        results = await asyncio.gather(*tasks, return_exceptions=True)

    valid = [r for r in results if isinstance(r, TrafficResult)]

    if crux_api_key:
        await query_crux_api_for_results(valid, crux_api_key)
        for r in valid:
            _classify_traffic_and_score(r, prev_map.get(r.store.domain))

    return sort_traffic_results(valid)


# ---------------------------------------------------------------------------
# 步骤 4：写入 SQLite 与 CSV
# ---------------------------------------------------------------------------


def save_results_to_sqlite(
    db_path: Path, check_date: str, results: list[TrafficResult]
) -> None:
    if not db_path.exists():
        return
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
    conn = sqlite3.connect(str(db_path))
    try:
        ensure_traffic_table(conn)
        for r in results:
            conn.execute(
                """
                INSERT OR REPLACE INTO weekly_traffic_checks (
                    check_date, checked_at, domain, is_alive, http_status,
                    tranco_rank, crux_rank, majestic_rank, majestic_ref_subnets,
                    crux_api_hit, crux_origin, crux_phone_pct, crux_desktop_pct,
                    crux_tablet_pct, crux_lcp_p75,
                    traffic_tier, estimated_traffic, traffic_score,
                    current_product_count, product_delta, latest_product_update,
                    current_pixels, new_pixels, review_apps, notes
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    check_date,
                    now_iso,
                    r.store.domain,
                    1 if r.is_alive else 0,
                    r.http_status,
                    r.tranco_rank,
                    r.crux_rank,
                    r.majestic_rank,
                    r.majestic_ref_subnets,
                    1 if r.crux_api_hit else 0,
                    r.crux_origin,
                    r.crux_phone_pct,
                    r.crux_desktop_pct,
                    r.crux_tablet_pct,
                    r.crux_lcp_p75,
                    r.traffic_tier,
                    r.estimated_traffic,
                    r.traffic_score,
                    r.current_product_count,
                    r.product_delta,
                    r.latest_product_update,
                    ", ".join(r.current_pixels),
                    ", ".join(r.new_pixels),
                    ", ".join(r.review_apps),
                    r.notes,
                ),
            )
        conn.commit()
    finally:
        conn.close()
    log(f"SQLite weekly_traffic_checks 已写入 {len(results)} 条本周快照")


def _ensure_seen_domains(seen_path: Path, domains: list[str]) -> None:
    if not domains:
        return
    existing: set[str] = set()
    if seen_path.exists():
        with seen_path.open("r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                d = normalize_host(line)
                if d:
                    existing.add(d)
    to_add = sorted({normalize_host(d) for d in domains if normalize_host(d)} - existing)
    if not to_add:
        return
    seen_path.parent.mkdir(parents=True, exist_ok=True)
    with seen_path.open("a", encoding="utf-8") as f:
        for d in to_add:
            f.write(f"{d}\n")


def find_and_prune_stale_stores(
    db_path: Path,
    consecutive_weeks: int,
    max_score: int,
    dry_run: bool,
) -> list[str]:
    """剔除连续 N 周无全球榜/CrUX 真实流量且活跃评分 < max_score 的站点，并保留在 seen_domains.txt。"""
    if consecutive_weeks <= 0 or not db_path.exists():
        return []

    min_span_days = max(0, (consecutive_weeks - 1) * 7)
    pruned: list[str] = []

    conn = sqlite3.connect(str(db_path))
    try:
        conn.execute("PRAGMA journal_mode=DELETE;")
        has_stores = conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='stores'"
        ).fetchone()
        has_checks = conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name='weekly_traffic_checks'"
        ).fetchone()
        if not (has_stores and has_checks):
            return []

        cols = {
            row[1] for row in conn.execute("PRAGMA table_info(weekly_traffic_checks)").fetchall()
        }
        crux_hit_expr = "COALESCE(crux_api_hit, 0)" if "crux_api_hit" in cols else "0"
        all_domains = [
            str(r[0] or "").strip()
            for r in conn.execute("SELECT domain FROM stores").fetchall()
            if str(r[0] or "").strip()
        ]

        for domain in all_domains:
            rows = conn.execute(
                f"""
                SELECT check_date, tranco_rank, crux_rank, majestic_rank,
                       {crux_hit_expr}, COALESCE(traffic_score, 0)
                FROM weekly_traffic_checks
                WHERE domain = ?
                ORDER BY check_date DESC
                LIMIT ?
                """,
                (domain, consecutive_weeks),
            ).fetchall()
            if len(rows) < consecutive_weeks:
                continue

            try:
                newest_dt = datetime.strptime(str(rows[0][0]), "%Y-%m-%d").date()
                oldest_dt = datetime.strptime(str(rows[-1][0]), "%Y-%m-%d").date()
            except ValueError:
                continue
            if (newest_dt - oldest_dt).days < min_span_days:
                continue

            all_stale = True
            for _, tranco_r, crux_r, maj_r, crux_hit, t_score in rows:
                has_traffic = (
                    tranco_r is not None
                    or crux_r is not None
                    or maj_r is not None
                    or int(crux_hit or 0) == 1
                )
                if has_traffic or int(t_score or 0) >= max_score:
                    all_stale = False
                    break

            if all_stale:
                pruned.append(domain)

        pruned = sorted(set(pruned))
        if pruned and not dry_run:
            # 先确保写入 seen_domains.txt，防止 daily monitor 后续重复收录
            _ensure_seen_domains(SEEN_FILE, pruned)
            for domain in pruned:
                conn.execute("DELETE FROM stores WHERE domain = ?", (domain,))
                conn.execute(
                    "DELETE FROM weekly_traffic_checks WHERE domain = ?", (domain,)
                )
            conn.commit()
            conn.execute("VACUUM")
            log(
                f"已自动剔除 {len(pruned)} 个低活站点（连续 {consecutive_weeks} 周无流量且评分 < {max_score}）: "
                + ", ".join(pruned[:20])
                + (" ..." if len(pruned) > 20 else "")
            )
        elif pruned and dry_run:
            log(
                f"[dry-run] 命中待剔除站点 {len(pruned)} 个（连续 {consecutive_weeks} 周无流量且评分 < {max_score}，未实际删除）: "
                + ", ".join(pruned[:20])
            )
        else:
            log(
                f"自动清理检查完成 | 规则: 连续 {consecutive_weeks} 周(≥{min_span_days}天)无流量且评分 < {max_score} | 剔除=0 个"
            )
    finally:
        conn.close()

    return pruned


def save_csv(results: list[TrafficResult], csv_path: Path) -> None:
    csv_path.parent.mkdir(parents=True, exist_ok=True)
    with csv_path.open("w", encoding="utf-8-sig", newline="") as f:
        writer = csv.writer(f)
        writer.writerow(
            [
                "排名",
                "流量分级",
                "活跃评分",
                "预估月流量",
                "独立域名",
                "访问链接",
                "存活",
                "HTTP状态",
                "Tranco排名",
                "CrUX排名桶",
                "Majestic排名",
                "外链子网数",
                "CrUX真实访问",
                "手机端占比%",
                "桌面端占比%",
                "CrUX匹配Origin",
                "LCP_p75_ms",
                "主营品类",
                "品牌国家",
                "面向市场",
                "当前商品数",
                "商品变化",
                "最新上新日期",
                "当前像素",
                "新增像素",
                "评论插件",
                "变化备注",
                "入库日期",
            ]
        )
        for idx, r in enumerate(results, start=1):
            writer.writerow(
                [
                    idx,
                    r.traffic_tier,
                    r.traffic_score,
                    r.estimated_traffic,
                    r.store.domain,
                    r.store.url,
                    "是" if r.is_alive else "否",
                    r.http_status,
                    r.tranco_rank if r.tranco_rank is not None else "-",
                    _format_rank(r.crux_rank),
                    r.majestic_rank if r.majestic_rank is not None else "-",
                    r.majestic_ref_subnets if r.majestic_ref_subnets is not None else "-",
                    "是" if r.crux_api_hit else "否",
                    f"{r.crux_phone_pct:.1f}" if r.crux_phone_pct is not None else "-",
                    f"{r.crux_desktop_pct:.1f}" if r.crux_desktop_pct is not None else "-",
                    r.crux_origin or "-",
                    r.crux_lcp_p75 if r.crux_lcp_p75 is not None else "-",
                    r.store.category,
                    r.store.brand_country,
                    r.store.target_market,
                    r.current_product_count,
                    f"{r.product_delta:+d}" if r.product_delta else "0",
                    r.latest_product_update or "-",
                    ", ".join(r.current_pixels) if r.current_pixels else "-",
                    ", ".join(r.new_pixels) if r.new_pixels else "-",
                    ", ".join(r.review_apps) if r.review_apps else "-",
                    r.notes or "-",
                    r.store.discovered_date,
                ]
            )
    log(f"已导出每周流量报告 CSV: {csv_path}")


# ---------------------------------------------------------------------------
# 步骤 5：发送手机端自适应卡片 HTML 周报邮件
# ---------------------------------------------------------------------------


def _render_card(idx: int, r: TrafficResult) -> str:
    if r.traffic_tier == TIER_RANKED:
        badge_bg, badge_fg = "#eff6ff", "#1d4ed8"
    elif r.traffic_tier == TIER_CRUX_ACTIVE:
        badge_bg, badge_fg = "#f0fdfa", "#0f766e"
    elif r.traffic_tier == TIER_GROWING:
        badge_bg, badge_fg = "#fef2f2", "#b91c1c"
    elif r.traffic_tier == TIER_ALIVE:
        badge_bg, badge_fg = "#ecfdf5", "#047857"
    else:
        badge_bg, badge_fg = "#f3f4f6", "#6b7280"

    rank_parts: list[str] = []
    if r.tranco_rank is not None:
        rank_parts.append(f"Tranco #{r.tranco_rank:,}")
    if r.crux_rank is not None:
        rank_parts.append(f"CrUX {_format_rank(r.crux_rank)}")
    if r.majestic_rank is not None:
        sub_txt = f" ({r.majestic_ref_subnets}子网)" if r.majestic_ref_subnets is not None else ""
        rank_parts.append(f"Majestic #{r.majestic_rank:,}{sub_txt}")
    rank_line = (
        f'<div style="font-size:12px;color:#1d4ed8;margin-top:4px;word-break:break-word;">'
        f'榜单：{html.escape(" · ".join(rank_parts))}</div>'
        if rank_parts
        else ""
    )

    crux_line = ""
    if r.crux_api_hit:
        device_parts: list[str] = []
        if r.crux_phone_pct is not None:
            device_parts.append(f"手机 {r.crux_phone_pct:.1f}%")
        if r.crux_desktop_pct is not None:
            device_parts.append(f"电脑 {r.crux_desktop_pct:.1f}%")
        if r.crux_tablet_pct is not None and r.crux_tablet_pct >= 1.0:
            device_parts.append(f"平板 {r.crux_tablet_pct:.1f}%")
        device_txt = f" · {' / '.join(device_parts)}" if device_parts else ""
        lcp_txt = f" · LCP {r.crux_lcp_p75}ms" if r.crux_lcp_p75 is not None else ""
        crux_line = (
            f'<div style="font-size:12px;color:#0f766e;margin-top:4px;word-break:break-word;">'
            f'Chrome 真实访客达标{html.escape(device_txt)}{html.escape(lcp_txt)}</div>'
        )

    badges_list = [
        f'<span style="display:inline-block;background:#eef2ff;color:#3730a3;'
        f'border-radius:4px;padding:2px 6px;font-size:11px;margin:4px 4px 0 0;">'
        f"{html.escape(p)}</span>"
        for p in r.current_pixels
    ]
    for app in r.review_apps[:3]:
        badges_list.append(
            f'<span style="display:inline-block;background:#fef3c7;color:#92400e;'
            f'border-radius:4px;padding:2px 6px;font-size:11px;margin:4px 4px 0 0;">'
            f"评论:{html.escape(app)}</span>"
        )
    badges_html = f'<div style="margin-top:2px;">{" ".join(badges_list)}</div>' if badges_list else ""

    delta_str = f" ({r.product_delta:+d})" if r.product_delta else ""
    update_str = f" · 更新 {r.latest_product_update}" if r.latest_product_update else ""
    notes_html = (
        f'<div style="background:#f8fafc;border-left:3px solid #3b82f6;border-radius:4px;'
        f'padding:6px 9px;margin-top:7px;font-size:12px;line-height:1.45;color:#334155;'
        f'word-break:break-word;overflow-wrap:anywhere;">'
        f'{html.escape(r.notes)}</div>'
        if r.notes
        else ""
    )

    return f"""
    <div style="border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;margin-bottom:10px;background:#ffffff;box-sizing:border-box;">
      <table style="width:100%;border-collapse:collapse;table-layout:fixed;">
        <tr>
          <td style="vertical-align:top;padding:0;word-break:break-all;overflow-wrap:anywhere;">
            <span style="font-size:12px;color:#6b7280;margin-right:4px;">#{idx}</span>
            <a href="{html.escape(r.store.url)}" target="_blank" style="font-size:15px;color:#2563eb;text-decoration:none;font-weight:600;line-height:1.35;word-break:break-all;overflow-wrap:anywhere;">{html.escape(r.store.domain)}</a>
          </td>
          <td style="vertical-align:top;text-align:right;white-space:nowrap;padding:0 0 0 8px;width:118px;">
            <span style="display:inline-block;background:{badge_bg};color:{badge_fg};border-radius:999px;padding:2px 8px;font-size:11px;font-weight:600;">
              {r.traffic_score}分 {html.escape(r.traffic_tier.split()[0])}
            </span>
          </td>
        </tr>
      </table>
      <div style="font-size:13px;color:#111827;margin-top:6px;font-weight:600;word-break:break-word;overflow-wrap:anywhere;">
        {html.escape(r.estimated_traffic)}
      </div>
      {rank_line}
      {crux_line}
      <div style="font-size:12px;color:#4b5563;margin-top:5px;line-height:1.4;word-break:break-word;overflow-wrap:anywhere;">
        {html.escape(r.store.category)} · {html.escape(r.store.brand_country)} · 商品 {r.current_product_count} 件{html.escape(delta_str)}{html.escape(update_str)}
      </div>
      {badges_html}
      {notes_html}
    </div>
    """


def _build_email_html(
    check_date: str,
    results: list[TrafficResult],
    pruned_domains: list[str] | None = None,
    prune_weeks: int = 5,
    prune_max_score: int = 30,
) -> str:
    pruned_domains = pruned_domains or []
    ranked = [r for r in results if r.traffic_tier == TIER_RANKED]
    crux_active = [r for r in results if r.traffic_tier == TIER_CRUX_ACTIVE]
    growing = [r for r in results if r.traffic_tier == TIER_GROWING]
    alive = [r for r in results if r.traffic_tier == TIER_ALIVE]
    dead = [r for r in results if r.traffic_tier == TIER_DEAD]

    highlighted = ranked + crux_active + growing
    shown_cards = highlighted[:50]
    cards_html = "".join(_render_card(i, r) for i, r in enumerate(shown_cards, start=1))

    if highlighted:
        overflow_note = (
            f'<p style="font-size:12px;color:#6b7280;margin:4px 0 12px 0;">'
            f'（以上展示前 50 个高关注站点，完整 {len(highlighted)} 个见附件 CSV）</p>'
            if len(highlighted) > 50
            else ""
        )
        highlight_section = (
            f'<h3 style="margin:16px 0 10px 0;font-size:15px;color:#111827;">'
            f'重点关注：百万榜（{len(ranked)}） / CrUX起量（{len(crux_active)}） / 投流增长（{len(growing)}）</h3>'
            f'{cards_html}{overflow_note}'
        )
    else:
        highlight_section = """
        <div style="padding:16px 14px;text-align:center;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;color:#6b7280;font-size:13px;line-height:1.5;margin-top:10px;">
          本周库内站点暂未进入全球公开流量榜或 Chrome 28天真实访问库，也暂无新增投流/评论插件信号。刚上线的新独立站通常需要 1–4 周沉淀流量后才会陆续达标。
        </div>
        """

    alive_section = ""
    if alive:
        alive_items = "".join(
            f'<div style="padding:6px 0;border-bottom:1px solid #f1f5f9;font-size:12px;color:#334155;word-break:break-all;overflow-wrap:anywhere;">'
            f'<a href="{html.escape(r.store.url)}" target="_blank" style="color:#2563eb;text-decoration:none;font-weight:500;">{html.escape(r.store.domain)}</a>'
            f' · {html.escape(r.store.category)} · 商品 {r.current_product_count} 件</div>'
            for r in alive[:15]
        )
        more_alive = (
            f'<div style="font-size:11px;color:#9ca3af;margin-top:6px;">另有 {len(alive) - 15} 个在线站点，详见附件 CSV。</div>'
            if len(alive) > 15
            else ""
        )
        alive_section = f"""
        <h3 style="margin:18px 0 6px 0;font-size:14px;color:#111827;">{TIER_ALIVE}（{len(alive)}）</h3>
        <div style="border:1px solid #e5e7eb;border-radius:8px;padding:6px 12px;background:#ffffff;">
          {alive_items}{more_alive}
        </div>
        """

    dead_section = ""
    if dead:
        dead_list = ", ".join(html.escape(r.store.domain) for r in dead[:20])
        more_dead = f" 等共 {len(dead)} 个" if len(dead) > 20 else ""
        dead_section = f"""
        <h3 style="margin:18px 0 6px 0;font-size:14px;color:#6b7280;">{TIER_DEAD}（{len(dead)}）</h3>
        <div style="border:1px solid #e5e7eb;border-radius:8px;padding:10px 12px;background:#f9fafb;font-size:12px;color:#6b7280;line-height:1.5;word-break:break-all;overflow-wrap:anywhere;">
          {dead_list}{more_dead}
        </div>
        """

    pruned_section = ""
    if pruned_domains:
        pruned_list = ", ".join(html.escape(d) for d in pruned_domains[:20])
        more_pruned = f" 等共 {len(pruned_domains)} 个" if len(pruned_domains) > 20 else ""
        pruned_section = f"""
        <h3 style="margin:18px 0 6px 0;font-size:14px;color:#6b7280;">🧹 本周自动清理（连续 {prune_weeks} 周无流量且评分 &lt; {prune_max_score}）：共 {len(pruned_domains)} 个</h3>
        <div style="border:1px solid #e5e7eb;border-radius:8px;padding:10px 12px;background:#f9fafb;font-size:12px;color:#6b7280;line-height:1.5;word-break:break-all;overflow-wrap:anywhere;">
          {pruned_list}{more_pruned}（已从数据库移除，但保留在去重列表中避免重复收录）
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
    <h2 style="margin:0 0 6px 0;font-size:18px;line-height:1.35;color:#111827;">Shopify 独立站每周流量追踪报告（{html.escape(check_date)}）</h2>
    <p style="margin:0 0 14px 0;color:#6b7280;font-size:12px;line-height:1.5;">
      数据源：Tranco Top 1M、Google CrUX 榜与单域 API（覆盖 1500万+ 真实访问站）、Majestic 外链榜，叠加像素/评论插件/商品变化检测。完整明细见附件 CSV。
    </p>
    <table style="width:100%;table-layout:fixed;border-collapse:separate;border-spacing:6px;margin:0 0 12px 0;">
      <tr>
        <td style="width:50%;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#6b7280;">库内总站点</div>
          <div style="font-size:18px;font-weight:700;color:#111827;margin-top:3px;">{len(results)}</div>
        </td>
        <td style="width:50%;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#1d4ed8;">🚀 百万榜 / 📈 CrUX起量</div>
          <div style="font-size:18px;font-weight:700;color:#1e40af;margin-top:3px;">{len(ranked)} / {len(crux_active)}</div>
        </td>
      </tr>
      <tr>
        <td style="width:50%;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#b91c1c;">🔥 投流/增长中</div>
          <div style="font-size:18px;font-weight:700;color:#991b1b;margin-top:3px;">{len(growing)}</div>
        </td>
        <td style="width:50%;background:#f3f4f6;border:1px solid #e5e7eb;border-radius:8px;padding:10px 6px;text-align:center;">
          <div style="font-size:11px;color:#4b5563;">⚪ 疑似停运</div>
          <div style="font-size:18px;font-weight:700;color:#374151;margin-top:3px;">{len(dead)}</div>
        </td>
      </tr>
    </table>
    {highlight_section}
    {alive_section}
    {dead_section}
    {pruned_section}
    <p style="margin:16px 0 0 0;font-size:12px;color:#9ca3af;line-height:1.5;">
      提示：全球公开榜单（Tranco/CrUX）通常只覆盖月访客数百至千级以上的站点；连续 {prune_weeks} 周无流量且评分 &lt; {prune_max_score} 的站点会自动从数据库剔除。本报告每周日北京时间 20:00 自动发送。
    </p>
  </div>
</body>
</html>"""


def _build_email_text(
    check_date: str,
    results: list[TrafficResult],
    pruned_domains: list[str] | None = None,
    prune_weeks: int = 5,
    prune_max_score: int = 30,
) -> str:
    pruned_domains = pruned_domains or []
    ranked = [r for r in results if r.traffic_tier == TIER_RANKED]
    crux_active = [r for r in results if r.traffic_tier == TIER_CRUX_ACTIVE]
    growing = [r for r in results if r.traffic_tier == TIER_GROWING]
    dead = [r for r in results if r.traffic_tier == TIER_DEAD]
    lines = [
        f"Shopify 独立站每周流量追踪报告 ({check_date})",
        f"总站点: {len(results)} | 百万榜: {len(ranked)} | CrUX起量: {len(crux_active)} | 投流/增长中: {len(growing)} | 疑似停运: {len(dead)}",
        "-" * 60,
    ]
    for idx, r in enumerate((ranked + crux_active + growing)[:50], start=1):
        lines.append(
            f"{idx}. [{r.traffic_tier} {r.traffic_score}分] {r.store.url} | {r.estimated_traffic} | 商品:{r.current_product_count} | {r.notes}"
        )
    if pruned_domains:
        lines.append("-" * 60)
        lines.append(
            f"本周自动清理（连续 {prune_weeks} 周无流量且评分 < {prune_max_score}）: {len(pruned_domains)} 个"
        )
        lines.append(", ".join(pruned_domains[:20]))
    lines.append("-" * 60)
    lines.append("完整明细请查看附件 CSV 文件。")
    return "\n".join(lines)


async def send_email(
    check_date: str,
    results: list[TrafficResult],
    csv_path: Path,
    dry_run: bool,
    pruned_domains: list[str] | None = None,
    prune_weeks: int = 5,
    prune_max_score: int = 30,
) -> None:
    pruned_domains = pruned_domains or []
    if dry_run:
        log("处于 --dry-run 模式，跳过发送周报邮件。")
        return

    email_to_raw = (os.getenv("EMAIL_TO") or "").strip()
    recipients = [r.strip() for r in email_to_raw.split(",") if r.strip()]
    if not recipients:
        log("EMAIL_TO 未配置有效收件人，跳过发送邮件。")
        return

    ranked_count = sum(1 for r in results if r.traffic_tier == TIER_RANKED)
    crux_count = sum(1 for r in results if r.traffic_tier == TIER_CRUX_ACTIVE)
    growing_count = sum(1 for r in results if r.traffic_tier == TIER_GROWING)
    subject = (
        f"[Shopify流量周报] {check_date} 共 {len(results)} 站"
        f"（百万榜 {ranked_count} / CrUX起量 {crux_count} / 增长 {growing_count}）"
    )
    text_body = _build_email_text(
        check_date, results, pruned_domains, prune_weeks, prune_max_score
    )
    html_body = _build_email_html(
        check_date, results, pruned_domains, prune_weeks, prune_max_score
    )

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
            "User-Agent": "shopify-weekly-traffic/1.0",
        }
        log(f"正在通过 Resend API 发送周报至 {', '.join(recipients)}（发件人: {email_from}）...")
        timeout = aiohttp.ClientTimeout(total=30)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.post(
                "https://api.resend.com/emails", headers=headers, json=payload
            ) as resp:
                resp_text = await resp.text(encoding="utf-8", errors="ignore")
                if resp.status in (200, 201):
                    try:
                        email_id = json.loads(resp_text).get("id", "unknown")
                    except json.JSONDecodeError:
                        email_id = "unknown"
                    log(f"Resend 流量周报发送成功！id={email_id}")
                    return
                raise RuntimeError(
                    f"Resend API 发送失败 (HTTP {resp.status}): {resp_text}"
                )

    smtp_host = (os.getenv("SMTP_HOST") or "").strip()
    smtp_port = parse_int(os.getenv("SMTP_PORT"), 465)
    smtp_user = (os.getenv("SMTP_USER") or "").strip()
    smtp_pass = (os.getenv("SMTP_PASS") or "").strip()
    email_from = (os.getenv("EMAIL_FROM") or smtp_user).strip()
    if not all([smtp_host, smtp_user, smtp_pass]):
        log("未配置 RESEND_API_KEY 且 SMTP 配置不完整，跳过发送邮件。")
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

    log(f"正在通过 {smtp_host}:{smtp_port} 发送周报至 {', '.join(recipients)}...")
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
    log("流量周报邮件发送成功！")


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="每周检查 SQLite 中 Shopify 独立站的流量排名与活跃度并发送报告"
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="试运行模式：仅生成 CSV，不写入 SQLite 也不发送邮件",
    )
    parser.add_argument(
        "--max-stores",
        type=int,
        default=0,
        help="最多检测多少个站点（0 表示全部）",
    )
    return parser.parse_args()


async def async_main() -> None:
    load_dotenv(BASE_DIR / ".env")
    args = parse_args()
    http_concurrency = max(1, parse_int(os.getenv("HTTP_CONCURRENCY"), 20))
    check_date = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    csv_path = OUTPUT_DIR / f"weekly_traffic_{check_date}.csv"

    log(f"启动每周流量追踪 | 日期={check_date} | dry_run={args.dry_run}")
    stores, prev_map = load_stores_and_prev(DB_FILE, check_date, args.max_stores)
    if not stores:
        log("数据库中暂无待检测的独立站，结束。")
        return

    target_domains = {s.domain for s in stores}
    log(f"已读取 {len(stores)} 个独立站（含 {len(prev_map)} 条上周对比快照）")

    tranco_matches, crux_matches, majestic_matches = await fetch_ranking_matches(
        target_domains
    )
    crux_api_key = (os.getenv("CRUX_API_KEY") or "").strip()
    results = await check_all_stores(
        stores=stores,
        tranco_matches=tranco_matches,
        crux_matches=crux_matches,
        majestic_matches=majestic_matches,
        prev_map=prev_map,
        concurrency=http_concurrency,
        crux_api_key=crux_api_key,
    )

    ranked_n = sum(1 for r in results if r.traffic_tier == TIER_RANKED)
    crux_n = sum(1 for r in results if r.traffic_tier == TIER_CRUX_ACTIVE)
    growing_n = sum(1 for r in results if r.traffic_tier == TIER_GROWING)
    alive_n = sum(1 for r in results if r.traffic_tier == TIER_ALIVE)
    dead_n = sum(1 for r in results if r.traffic_tier == TIER_DEAD)
    log(
        f"检测完成 | 百万榜={ranked_n} | CrUX起量={crux_n} | 投流/增长={growing_n} | 正常在线={alive_n} | 疑似停运={dead_n}"
    )

    save_csv(results, csv_path)
    if not args.dry_run:
        save_results_to_sqlite(DB_FILE, check_date, results)
    else:
        log("处于 --dry-run 模式，不写入 SQLite")

    prune_weeks = parse_int(os.getenv("PRUNE_CONSECUTIVE_WEEKS"), 5)
    prune_max_score = parse_int(os.getenv("PRUNE_MAX_SCORE"), 30)
    pruned_domains = find_and_prune_stale_stores(
        DB_FILE, prune_weeks, prune_max_score, args.dry_run
    )

    await send_email(
        check_date,
        results,
        csv_path,
        args.dry_run,
        pruned_domains=pruned_domains,
        prune_weeks=prune_weeks,
        prune_max_score=prune_max_score,
    )


def main() -> None:
    asyncio.run(async_main())


if __name__ == "__main__":
    main()
