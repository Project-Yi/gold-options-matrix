#!/usr/bin/env python3
"""
Gold Options & ETF Analysis Dashboard - Free Automated Data Pipeline
Focused on: 黄金ETF 华安 (518880), 沪金 (SHFE AU & Options), 伦敦金 (XAU/USD),
            纽约金 (COMEX GC & CME OG Options via local/repo uploaded files).

Sources (100% free, no API keys required):
  1. Quotes & K-lines: Sina Finance (XAU, COMEX GC, SHFE AU0, SGE Au(T+D), USD/CNY, 518880),
                       Yahoo Finance v8 chart API (GC=F, 518880.SS, CNY=X),
                       Gold-API (XAU fallback).
  2. SHFE AU Options:  Shanghai Futures Exchange official daily option & future JSON archives
                       (with automatic ~75 trading-day historical backfill & incremental update).
  3. CME OG Options:   Auto-parses any user-downloaded CME Gold Options files placed in
                       `data/cme_uploads/` (.csv, .tsv, .txt, .xlsx) and maintains rolling
                       history in `data/history_cme.json`.
"""

from __future__ import annotations

import argparse
import calendar
import csv
import datetime as dt
import io
import json
import math
import re
import time
import xml.etree.ElementTree as ET
import xlrd
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import requests

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
CME_UPLOAD_DIR = DATA_DIR / "cme_uploads"
SHFE_HISTORY_FILE = DATA_DIR / "history_shfe.json"
CME_HISTORY_FILE = DATA_DIR / "history_cme.json"
DASHBOARD_FILE = DATA_DIR / "dashboard.json"

TROY_OZ_TO_GRAM = 31.1034768
CN_TZ = dt.timezone(dt.timedelta(hours=8))

DEFAULT_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    "Accept": "application/json, text/plain, */*",
}

SHFE_HEADERS = {
    "User-Agent": DEFAULT_HEADERS["User-Agent"],
    "Referer": "https://www.shfe.com.cn/",
    "Accept": "application/json, text/plain, */*",
}

SINA_HEADERS = {
    "User-Agent": DEFAULT_HEADERS["User-Agent"],
    "Referer": "https://finance.sina.com.cn",
}


# ---------------------------------------------------------------------------
# Math Utilities: Normal CDF, Black-76 IV Solver, HV, MaxPain
# ---------------------------------------------------------------------------

def norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def black76_price(F: float, K: float, T: float, r: float, sigma: float, is_call: bool) -> float:
    if T <= 0 or sigma <= 0 or F <= 0 or K <= 0:
        intrinsic = max(0.0, F - K) if is_call else max(0.0, K - F)
        return intrinsic * math.exp(-r * max(T, 0.0))
    sqrt_t = math.sqrt(T)
    d1 = (math.log(F / K) + 0.5 * sigma * sigma * T) / (sigma * sqrt_t)
    d2 = d1 - sigma * sqrt_t
    df = math.exp(-r * T)
    if is_call:
        return df * (F * norm_cdf(d1) - K * norm_cdf(d2))
    return df * (K * norm_cdf(-d2) - F * norm_cdf(-d1))


def implied_vol_black76(
    price: float, underlying: float, strike: float, T: float, r: float, is_call: bool
) -> Optional[float]:
    if price <= 0 or underlying <= 0 or strike <= 0 or T <= 1e-4:
        return None
    intrinsic = black76_price(underlying, strike, T, r, 1e-6, is_call)
    if price <= intrinsic + 1e-6:
        return None
    low, high = 0.01, 2.5
    if black76_price(underlying, strike, T, r, high, is_call) < price:
        return None
    for _ in range(40):
        mid = 0.5 * (low + high)
        val = black76_price(underlying, strike, T, r, mid, is_call)
        if abs(val - price) < 1e-5:
            return mid
        if val < price:
            low = mid
        else:
            high = mid
    return 0.5 * (low + high)


def compute_max_pain(strikes_data: List[Dict[str, Any]]) -> Optional[float]:
    """Calculate Max Pain strike minimizing total option buyer payout at expiry."""
    valid = [s for s in strikes_data if (s.get("call_oi", 0) > 0 or s.get("put_oi", 0) > 0)]
    if not valid:
        return None
    strikes = [float(s["strike"]) for s in valid]
    call_ois = [float(s.get("call_oi", 0)) for s in valid]
    put_ois = [float(s.get("put_oi", 0)) for s in valid]

    best_strike = strikes[0]
    min_payout = float("inf")
    for candidate in strikes:
        payout = 0.0
        for k, c_oi, p_oi in zip(strikes, call_ois, put_ois):
            if candidate > k and c_oi > 0:
                payout += (candidate - k) * c_oi
            elif candidate < k and p_oi > 0:
                payout += (k - candidate) * p_oi
        if payout < min_payout:
            min_payout = payout
            best_strike = candidate
    return round(best_strike, 4)


def compute_hv_series(bars: List[Dict[str, Any]], window: int = 20) -> Dict[str, float]:
    """Return date -> annualized HV (as percentage, e.g. 22.5) using rolling log returns."""
    hv_map: Dict[str, float] = {}
    closes: List[Tuple[str, float]] = [
        (b["date"], float(b["close"])) for b in bars if b.get("close") and b["close"] > 0
    ]
    if len(closes) <= window:
        return hv_map
    log_rets: List[Tuple[str, float]] = []
    for i in range(1, len(closes)):
        ret = math.log(closes[i][1] / closes[i - 1][1])
        log_rets.append((closes[i][0], ret))
    for i in range(window - 1, len(log_rets)):
        chunk = [x[1] for x in log_rets[i - window + 1 : i + 1]]
        mean = sum(chunk) / window
        var = sum((x - mean) ** 2 for x in chunk) / (window - 1)
        hv = math.sqrt(var) * math.sqrt(252.0) * 100.0
        hv_map[log_rets[i][0]] = round(hv, 2)
    return hv_map


def parse_float(val: Any, default: float = 0.0) -> float:
    if val is None:
        return default
    if isinstance(val, (int, float)):
        return float(val) if not math.isnan(val) else default
    s = str(val).strip().replace(",", "").replace("$", "").replace("+", "")
    if s in ("", "--", "-", "N/A", "null", "None"):
        return default
    try:
        return float(s)
    except ValueError:
        return default


def parse_int(val: Any, default: int = 0) -> int:
    return int(round(parse_float(val, float(default))))


# ---------------------------------------------------------------------------
# 1. Market Spot / Futures / ETF Quotes & 1-Year K-Line History
# ---------------------------------------------------------------------------

CME_MONTH_CODE_TO_NUM = {
    "F": 1, "G": 2, "H": 3, "J": 4, "K": 5, "M": 6,
    "N": 7, "Q": 8, "U": 9, "V": 10, "X": 11, "Z": 12,
}
COMEX_GOLD_MAIN_MONTHS = {2, 4, 6, 8, 12}


def fetch_futures_main_contracts() -> Dict[str, str]:
    """
    Auto-detect the active futures main continuous contract (主连) directly from Eastmoney:
    - COMEX GC (m:101): match GC00Y against GC{YY}{M} contracts (e.g. GC27G -> '2702')
    - SHFE AU  (m:113): match aum   against au{YYMM} contracts (e.g. au2702)
    """
    out: Dict[str, str] = {}
    em_hosts = ("push2.eastmoney.com", "push2delay.eastmoney.com")

    def query_market(market_fs: str, pz: int = 80) -> List[Dict[str, Any]]:
        for host in em_hosts:
            url = (
                f"https://{host}/api/qt/clist/get?pn=1&pz={pz}&po=1&np=1&fltt=2&invt=2"
                f"&fid=f5&fs={market_fs}&fields=f2,f5,f12,f14,f18&_={int(time.time() * 1000)}"
            )
            for _ in range(2):
                try:
                    r = requests.get(url, headers=DEFAULT_HEADERS, timeout=8)
                    if r.status_code == 200:
                        rows = (r.json().get("data") or {}).get("diff") or []
                        if rows:
                            return rows
                except Exception:
                    pass
                time.sleep(0.25)
        return []

    # 1. COMEX Gold (m:101)
    rows_101 = query_market("m:101", 60)
    gc_main_ref = None
    gc_cands: List[Tuple[str, float, int, float]] = []
    for row in rows_101:
        code = str(row.get("f12") or "").strip().upper()
        p = parse_float(row.get("f2"))
        vol = parse_int(row.get("f5"))
        prev = parse_float(row.get("f18"))
        if code == "GC00Y":
            gc_main_ref = (p, vol, prev)
            continue
        m = re.match(r"^GC(\d{2})([FGHJKMNQUVXZ])$", code)
        if m and m.group(2) in CME_MONTH_CODE_TO_NUM:
            yymm = f"{m.group(1)}{CME_MONTH_CODE_TO_NUM[m.group(2)]:02d}"
            gc_cands.append((yymm, p, vol, prev))
    if gc_cands:
        matched = None
        if gc_main_ref and gc_main_ref[1] > 0:
            exact = [
                c for c in gc_cands
                if c[2] == gc_main_ref[1] and (gc_main_ref[0] <= 0 or abs(c[1] - gc_main_ref[0]) <= 0.5)
            ]
            if exact:
                matched = max(exact, key=lambda c: c[2])[0]
        if not matched and gc_main_ref and gc_main_ref[2] > 0:
            by_prev = [c for c in gc_cands if abs(c[3] - gc_main_ref[2]) <= 0.2 and c[2] > 0]
            if by_prev:
                matched = max(by_prev, key=lambda c: c[2])[0]
        if not matched:
            matched = max(gc_cands, key=lambda c: c[2])[0]
        out["cme_main"] = matched

    # 2. SHFE Gold (m:113)
    rows_113 = query_market("m:113", 100)
    au_main_ref = None
    au_cands: List[Tuple[str, float, int, float]] = []
    for row in rows_113:
        code = str(row.get("f12") or "").strip().lower()
        p = parse_float(row.get("f2"))
        vol = parse_int(row.get("f5"))
        prev = parse_float(row.get("f18"))
        if code == "aum":
            au_main_ref = (p, vol, prev)
            continue
        if re.match(r"^au\d{4}$", code):
            au_cands.append((code, p, vol, prev))
    if au_cands:
        matched = None
        if au_main_ref and au_main_ref[1] > 0:
            exact = [
                c for c in au_cands
                if c[2] == au_main_ref[1] and (au_main_ref[0] <= 0 or abs(c[1] - au_main_ref[0]) <= 0.5)
            ]
            if exact:
                matched = max(exact, key=lambda c: c[2])[0]
        if not matched and au_main_ref and au_main_ref[2] > 0:
            by_prev = [c for c in au_cands if abs(c[3] - au_main_ref[2]) <= 0.1 and c[2] > 0]
            if by_prev:
                matched = max(by_prev, key=lambda c: c[2])[0]
        if not matched:
            matched = max(au_cands, key=lambda c: c[2])[0]
        out["shfe_main"] = matched

    if out:
        print(f"[INFO] Live futures main contracts detected: {out}")
    return out


def fetch_eastmoney_quotes() -> Dict[str, Any]:
    """Fetch live/latest quotes from Eastmoney (same source as browser live polling) so static cards align 100%."""
    secids = "1.518880,113.aum,118.AUTD,122.XAU,101.GC00Y,133.USDCNH"
    em_hosts = ("push2.eastmoney.com", "push2delay.eastmoney.com")
    items: List[Dict[str, Any]] = []
    for host in em_hosts:
        url = (
            f"https://{host}/api/qt/ulist.np/get?fltt=2&invt=2"
            f"&fields=f2,f3,f4,f5,f12,f15,f16,f17,f18,f124&secids={secids}&_={int(time.time() * 1000)}"
        )
        for _ in range(2):
            try:
                r = requests.get(url, headers=DEFAULT_HEADERS, timeout=8)
                if r.status_code == 200:
                    diff = (r.json().get("data") or {}).get("diff") or []
                    if diff:
                        items = diff
                        break
            except Exception:
                pass
            time.sleep(0.25)
        if items:
            break

    result: Dict[str, Any] = {}
    for it in items:
        code = str(it.get("f12") or "").upper()
        price = parse_float(it.get("f2"))
        if price <= 0:
            continue
        chg_pct = round(parse_float(it.get("f3")), 2)
        chg = parse_float(it.get("f4"))
        vol = parse_int(it.get("f5"))
        high = parse_float(it.get("f15")) or price
        low = parse_float(it.get("f16")) or price
        open_p = parse_float(it.get("f17")) or price
        prev_f18 = parse_float(it.get("f18"))
        ts = parse_int(it.get("f124"))
        dt_str = (
            dt.datetime.fromtimestamp(ts, tz=CN_TZ).strftime("%Y-%m-%d")
            if ts > 1_000_000_000
            else dt.datetime.now(CN_TZ).strftime("%Y-%m-%d")
        )
        tm_str = (
            dt.datetime.fromtimestamp(ts, tz=CN_TZ).strftime("%H:%M:%S")
            if ts > 1_000_000_000
            else ""
        )

        if code == "518880":
            prev = prev_f18 or round(price - chg, 3)
            result["etf518880"] = {
                "name": "黄金ETF 华安",
                "code": "518880",
                "price": round(price, 3),
                "prev_close": round(prev, 3),
                "open": round(open_p, 3),
                "high": round(high, 3),
                "low": round(low, 3),
                "change": round(chg, 3),
                "change_pct": chg_pct,
                "volume": vol * 100,
                "date": dt_str,
                "time": tm_str,
            }
        elif code == "AUM":
            prev_settle = round(price - chg, 2) if chg != 0 else (prev_f18 or price)
            result["au0"] = {
                "price": round(price, 2),
                "prev_settle": round(prev_settle, 2),
                "prev_close": round(prev_f18 or prev_settle, 2),
                "change": round(chg, 2),
                "change_pct": chg_pct,
                "open": round(open_p, 2),
                "high": round(high, 2),
                "low": round(low, 2),
                "volume": vol,
                "date": dt_str,
            }
        elif code == "AUTD":
            prev = round(prev_f18 or (price - chg), 2)
            result["autd"] = {
                "price": round(price, 2),
                "prev_close": prev,
                "change": round(chg, 2),
                "change_pct": chg_pct,
                "high": round(high, 2),
                "low": round(low, 2),
                "date": dt_str,
                "time": tm_str,
            }
        elif code == "XAU":
            prev = round(prev_f18 or (price - chg), 2)
            result["xau"] = {
                "price": round(price, 2),
                "prev_close": prev,
                "change": round(chg, 2),
                "change_pct": chg_pct,
                "open": round(open_p, 2),
                "high": round(high, 2),
                "low": round(low, 2),
                "date": dt_str,
                "time": tm_str,
            }
        elif code == "GC00Y":
            prev = round(prev_f18 or (price - chg), 2)
            result["gc"] = {
                "price": round(price, 2),
                "prev_close": prev,
                "change": round(chg, 2),
                "change_pct": chg_pct,
                "open": round(open_p, 2),
                "high": round(high, 2),
                "low": round(low, 2),
                "date": dt_str,
                "time": tm_str,
            }
        elif code == "USDCNH" and 4.0 < price < 12.0:
            result["usdcny"] = {"rate": round(price, 4), "date": dt_str}

    return result


def fetch_sina_quotes() -> Dict[str, Any]:
    """Fetch live/latest XAU, COMEX GC, SHFE AU0, SGE Au(T+D), USD/CNY, 518880 from Sina."""
    url = "https://hq.sinajs.cn/list=hf_XAU,hf_GC,nf_AU0,gds_AUTD,fx_susdcny,sh518880"
    result: Dict[str, Any] = {}
    try:
        resp = requests.get(url, headers=SINA_HEADERS, timeout=12)
        resp.raise_for_status()
        text = resp.content.decode("gb18030", errors="replace")
    except Exception as exc:
        print(f"[WARN] Sina quotes failed: {exc}")
        return result

    raw_map: Dict[str, List[str]] = {}
    for line in text.splitlines():
        m = re.match(r'var hq_str_(\w+)="(.*)";', line.strip())
        if m:
            raw_map[m.group(1)] = m.group(2).split(",")

    if "hf_XAU" in raw_map and len(raw_map["hf_XAU"]) >= 13:
        p = raw_map["hf_XAU"]
        price = parse_float(p[0])
        prev = parse_float(p[7]) or parse_float(p[1])
        result["xau"] = {
            "price": round(price, 2),
            "prev_close": round(prev, 2),
            "change": round(price - prev, 2) if prev else 0.0,
            "change_pct": round((price - prev) / prev * 100.0, 2) if prev else 0.0,
            "high": round(parse_float(p[4]), 2),
            "low": round(parse_float(p[5]), 2),
            "date": p[12],
            "time": p[6],
        }

    if "hf_GC" in raw_map and len(raw_map["hf_GC"]) >= 13:
        p = raw_map["hf_GC"]
        price = parse_float(p[0])
        prev = parse_float(p[7]) or parse_float(p[8])
        result["gc"] = {
            "price": round(price, 2),
            "prev_close": round(prev, 2),
            "change": round(price - prev, 2) if prev else 0.0,
            "change_pct": round((price - prev) / prev * 100.0, 2) if prev else 0.0,
            "high": round(parse_float(p[4]), 2),
            "low": round(parse_float(p[5]), 2),
            "date": p[12],
            "time": p[6],
        }

    if "nf_AU0" in raw_map and len(raw_map["nf_AU0"]) >= 18:
        p = raw_map["nf_AU0"]
        price = parse_float(p[8]) or parse_float(p[6])
        prev_settle = parse_float(p[10]) or parse_float(p[5])
        result["au0"] = {
            "price": round(price, 2),
            "prev_settle": round(prev_settle, 2),
            "change": round(price - prev_settle, 2) if prev_settle else 0.0,
            "change_pct": round((price - prev_settle) / prev_settle * 100.0, 2) if prev_settle else 0.0,
            "high": round(parse_float(p[3]), 2),
            "low": round(parse_float(p[4]), 2),
            "volume": parse_int(p[14]),
            "oi": parse_int(p[13]),
            "date": p[17],
        }

    if "gds_AUTD" in raw_map and len(raw_map["gds_AUTD"]) >= 13:
        p = raw_map["gds_AUTD"]
        price = parse_float(p[0])
        prev = parse_float(p[7]) or parse_float(p[8])
        result["autd"] = {
            "price": round(price, 2),
            "prev_close": round(prev, 2),
            "change": round(price - prev, 2) if prev else 0.0,
            "change_pct": round((price - prev) / prev * 100.0, 2) if prev else 0.0,
            "high": round(parse_float(p[4]), 2),
            "low": round(parse_float(p[5]), 2),
            "date": p[12],
            "time": p[6],
        }

    if "fx_susdcny" in raw_map and len(raw_map["fx_susdcny"]) >= 10:
        p = raw_map["fx_susdcny"]
        rate = parse_float(p[1]) or parse_float(p[8])
        result["usdcny"] = {"rate": round(rate, 4), "date": p[17] if len(p) > 17 else ""}

    if "sh518880" in raw_map and len(raw_map["sh518880"]) >= 32:
        p = raw_map["sh518880"]
        price = parse_float(p[3])
        prev = parse_float(p[2])
        result["etf518880"] = {
            "name": "黄金ETF 华安",
            "code": "518880",
            "price": round(price, 3),
            "prev_close": round(prev, 3),
            "open": round(parse_float(p[1]), 3),
            "high": round(parse_float(p[4]), 3),
            "low": round(parse_float(p[5]), 3),
            "change": round(price - prev, 3) if prev else 0.0,
            "change_pct": round((price - prev) / prev * 100.0, 2) if prev else 0.0,
            "volume": parse_int(p[8]),
            "turnover": round(parse_float(p[9]), 2),
            "date": p[30],
            "time": p[31],
        }

    return result


def fetch_gold_api_xau() -> Optional[float]:
    try:
        r = requests.get("https://api.gold-api.com/price/XAU", headers=DEFAULT_HEADERS, timeout=10)
        if r.status_code == 200:
            return round(parse_float(r.json().get("price")), 2)
    except Exception:
        pass
    return None


def fetch_sina_etf_kline(symbol: str = "sh518880", datalen: int = 200) -> List[Dict[str, Any]]:
    url = (
        "https://quotes.sina.cn/cn/api/jsonp_v2.php/cb/"
        f"CN_MarketDataService.getKLineData?symbol={symbol}&scale=240&ma=no&datalen={datalen}"
    )
    try:
        r = requests.get(url, headers=SINA_HEADERS, timeout=10)
        r.raise_for_status()
        m = re.search(r"\[.*\]", r.text, re.S)
        if not m:
            return []
        rows = json.loads(m.group(0))
        out = []
        for item in rows:
            d = str(item.get("day", ""))[:10]
            if not d:
                continue
            out.append(
                {
                    "date": d,
                    "open": round(parse_float(item.get("open")), 3),
                    "high": round(parse_float(item.get("high")), 3),
                    "low": round(parse_float(item.get("low")), 3),
                    "close": round(parse_float(item.get("close")), 3),
                    "volume": parse_int(item.get("volume")),
                }
            )
        return out
    except Exception as exc:
        print(f"[WARN] Sina ETF K-line failed for {symbol}: {exc}")
        return []


def fetch_sina_global_futures_kline(symbol: str = "GC", limit: int = 200) -> List[Dict[str, Any]]:
    url = (
        "https://stock2.finance.sina.com.cn/futures/api/jsonp.php/cb/"
        f"GlobalFuturesService.getGlobalFuturesDailyKLine?symbol={symbol}"
    )
    try:
        r = requests.get(url, headers=SINA_HEADERS, timeout=12)
        r.raise_for_status()
        m = re.search(r"\[.*\]", r.text, re.S)
        if not m:
            return []
        rows = json.loads(m.group(0))[-limit:]
        out = []
        for item in rows:
            d = str(item.get("date", ""))[:10]
            if not d:
                continue
            o = round(parse_float(item.get("open")), 2)
            h = round(parse_float(item.get("high")), 2)
            l = round(parse_float(item.get("low")), 2)
            c = round(parse_float(item.get("close")), 2)
            if c <= 0 or o <= 0:
                continue
            # Ensure OHLC invariants hold across futures contract roll dates
            h = max(h, o, c)
            l = min(l, o, c) if l > 0 else min(o, c)
            out.append(
                {
                    "date": d,
                    "open": o,
                    "high": h,
                    "low": l,
                    "close": c,
                    "volume": parse_int(item.get("volume")),
                }
            )
        return out
    except Exception as exc:
        print(f"[WARN] Sina Global Futures K-line failed for {symbol}: {exc}")
        return []


def fetch_eastmoney_kline(
    secid: str = "122.XAU",
    limit: int = 200,
    decimals: int = 2,
    vol_scale: int = 1,
) -> List[Dict[str, Any]]:
    url = (
        "https://push2his.eastmoney.com/api/qt/stock/kline/get"
        f"?secid={secid}&klt=101&fqt=0&lmt={limit}&end=20500101"
        "&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f59,f60"
    )
    last_exc: Optional[Exception] = None
    for attempt in range(3):
        try:
            r = requests.get(f"{url}&_={int(time.time() * 1000)}_{attempt}", headers=DEFAULT_HEADERS, timeout=12)
            r.raise_for_status()
            klines = (r.json().get("data") or {}).get("klines") or []
            out = []
            for line in klines[-limit:]:
                parts = str(line).split(",")
                if len(parts) < 6:
                    continue
                d = parts[0][:10]
                o = round(parse_float(parts[1]), decimals)
                c = round(parse_float(parts[2]), decimals)
                h = round(parse_float(parts[3]), decimals)
                l = round(parse_float(parts[4]), decimals)
                if c <= 0 or o <= 0:
                    continue
                h = max(h, o, c)
                l = min(l, o, c) if l > 0 else min(o, c)
                bar: Dict[str, Any] = {
                    "date": d,
                    "open": o,
                    "high": h,
                    "low": l,
                    "close": c,
                    "volume": parse_int(parts[5]) * vol_scale,
                }
                if len(parts) >= 7 and parts[6] not in ("", "-", "--"):
                    bar["chg_pct"] = round(parse_float(parts[6]), 2)
                out.append(bar)
            if out:
                return out
        except Exception as exc:
            last_exc = exc
        time.sleep(0.35)
    if last_exc:
        print(f"[WARN] Eastmoney K-line failed for {secid}: {last_exc}")
    return []


def fetch_yahoo_ohlcv(symbol: str, range_str: str = "1y") -> List[Dict[str, Any]]:
    for host in ("query1.finance.yahoo.com", "query2.finance.yahoo.com"):
        url = f"https://{host}/v8/finance/chart/{symbol}?range={range_str}&interval=1d"
        try:
            r = requests.get(url, headers=DEFAULT_HEADERS, timeout=10)
            r.raise_for_status()
            res = r.json()["chart"]["result"][0]
            timestamps = res.get("timestamp") or []
            q = res["indicators"]["quote"][0]
            opens = q.get("open") or []
            highs = q.get("high") or []
            lows = q.get("low") or []
            closes = q.get("close") or []
            volumes = q.get("volume") or []
            by_date: Dict[str, Dict[str, Any]] = {}
            for ts, o, h, l, c, v in zip(timestamps, opens, highs, lows, closes, volumes):
                if c is None or o is None:
                    continue
                d_str = dt.datetime.fromtimestamp(ts, tz=dt.timezone.utc).strftime("%Y-%m-%d")
                by_date[d_str] = {
                    "date": d_str,
                    "open": round(float(o), 3),
                    "high": round(float(h if h is not None else max(o, c)), 3),
                    "low": round(float(l if l is not None else min(o, c)), 3),
                    "close": round(float(c), 3),
                    "volume": int(v or 0),
                }
            return [by_date[k] for k in sorted(by_date.keys())]
        except Exception as exc:
            print(f"[WARN] Yahoo OHLCV ({host}) failed for {symbol}: {exc}")
    return []


# ---------------------------------------------------------------------------
# 2. SHFE Gold Options (au_o) & Futures (au_f) + ~75-Day Historical Backfill
# ---------------------------------------------------------------------------

def estimate_shfe_au_expiry(contract_code: str) -> str:
    m = re.match(r"au(\d{2})(\d{2})", contract_code.lower())
    if not m:
        return ""
    year = 2000 + int(m.group(1))
    month = int(m.group(2))
    prev_year, prev_month = (year - 1, 12) if month == 1 else (year, month - 1)
    last_day = calendar.monthrange(prev_year, prev_month)[1]
    weekdays: List[dt.date] = []
    for day in range(last_day, 0, -1):
        d = dt.date(prev_year, prev_month, day)
        if d.weekday() < 5:
            weekdays.append(d)
        if len(weekdays) == 5:
            return d.strftime("%Y-%m-%d")
    return dt.date(prev_year, prev_month, max(1, last_day - 6)).strftime("%Y-%m-%d")


def fetch_shfe_day(date_str: str) -> Optional[Dict[str, Any]]:
    compact = date_str.replace("-", "")
    opt_url = f"https://www.shfe.com.cn/data/tradedata/option/dailydata/kx{compact}.dat"
    fut_url = f"https://www.shfe.com.cn/data/tradedata/future/dailydata/kx{compact}.dat"
    try:
        ro = requests.get(opt_url, headers=SHFE_HEADERS, timeout=12)
        if ro.status_code != 200:
            return None
        opt_json = ro.json()
    except Exception:
        return None

    fut_map: Dict[str, Dict[str, Any]] = {}
    try:
        rf = requests.get(fut_url, headers=SHFE_HEADERS, timeout=12)
        if rf.status_code == 200:
            fut_json = rf.json()
            for row in fut_json.get("o_curinstrument", []):
                pid = str(row.get("PRODUCTID", "")).strip().lower()
                dm = str(row.get("DELIVERYMONTH", "")).strip()
                if pid == "au_f" and dm.isdigit() and len(dm) == 4:
                    code = f"au{dm}"
                    fut_map[code] = {
                        "code": code,
                        "open": parse_float(row.get("OPENPRICE")),
                        "high": parse_float(row.get("HIGHESTPRICE")),
                        "low": parse_float(row.get("LOWESTPRICE")),
                        "close": parse_float(row.get("CLOSEPRICE")),
                        "settle": parse_float(row.get("SETTLEMENTPRICE")),
                        "prev_settle": parse_float(row.get("PRESETTLEMENTPRICE")),
                        "volume": parse_int(row.get("VOLUME")),
                        "oi": parse_int(row.get("OPENINTEREST")),
                    }
    except Exception:
        pass

    au_rows = [
        r
        for r in opt_json.get("o_curinstrument", [])
        if str(r.get("PRODUCTID", "")).strip().lower() == "au_o"
        and str(r.get("UNDERLYINGINSTRID", "")).strip().lower().startswith("au")
    ]
    if not au_rows:
        return None

    trade_date = dt.datetime.strptime(compact, "%Y%m%d").strftime("%Y-%m-%d")
    trade_dt = dt.datetime.strptime(trade_date, "%Y-%m-%d").date()

    contracts_raw: Dict[str, Dict[float, Dict[str, Any]]] = {}
    for row in au_rows:
        underlying = str(row.get("UNDERLYINGINSTRID", "")).strip().lower()
        strike = parse_float(row.get("STRIKEPRICE"))
        if strike <= 0:
            continue
        is_call = str(row.get("OPTIONSTYPE", "")).strip() == "1"
        oi = parse_int(row.get("OPENINTEREST"))
        oi_chg = parse_int(row.get("OPENINTERESTCHG"))
        vol = parse_int(row.get("VOLUME"))
        settle = parse_float(row.get("SETTLEMENTPRICE"))
        close = parse_float(row.get("CLOSEPRICE"))
        delta = parse_float(row.get("DELTA"))

        c_dict = contracts_raw.setdefault(underlying, {})
        entry = c_dict.setdefault(
            strike,
            {
                "strike": strike,
                "call_oi": 0,
                "call_chg": 0,
                "call_vol": 0,
                "call_price": 0.0,
                "call_iv": None,
                "put_oi": 0,
                "put_chg": 0,
                "put_vol": 0,
                "put_price": 0.0,
                "put_iv": None,
            },
        )
        if is_call:
            entry["call_oi"] = oi
            entry["call_chg"] = oi_chg
            entry["call_vol"] = vol
            entry["call_price"] = round(settle or close, 2)
            entry["call_delta"] = round(delta, 4)
        else:
            entry["put_oi"] = oi
            entry["put_chg"] = oi_chg
            entry["put_vol"] = vol
            entry["put_price"] = round(settle or close, 2)
            entry["put_delta"] = round(delta, 4)

    main_fut = max(fut_map.values(), key=lambda x: x["oi"]) if fut_map else None

    contracts_summary: Dict[str, Dict[str, Any]] = {}
    total_call_oi_all = 0
    total_put_oi_all = 0
    total_vol_all = 0

    for code in sorted(contracts_raw.keys()):
        strike_list = [contracts_raw[code][k] for k in sorted(contracts_raw[code].keys())]
        c_oi = sum(s["call_oi"] for s in strike_list)
        p_oi = sum(s["put_oi"] for s in strike_list)
        c_chg = sum(s["call_chg"] for s in strike_list)
        p_chg = sum(s["put_chg"] for s in strike_list)
        vol = sum(s["call_vol"] + s["put_vol"] for s in strike_list)
        total_call_oi_all += c_oi
        total_put_oi_all += p_oi
        total_vol_all += vol

        expiry = estimate_shfe_au_expiry(code)
        days_to_exp = max(1, (dt.datetime.strptime(expiry, "%Y-%m-%d").date() - trade_dt).days) if expiry else 30
        T = days_to_exp / 365.0

        fut_info = fut_map.get(code, {})
        fut_price = fut_info.get("settle") or fut_info.get("close") or (main_fut["settle"] if main_fut else 0.0)

        atm_ivs: List[float] = []
        if fut_price > 0:
            for s in strike_list:
                k = s["strike"]
                if abs(k - fut_price) / fut_price <= 0.18:
                    if s["call_price"] > 0:
                        iv_c = implied_vol_black76(s["call_price"], fut_price, k, T, 0.018, True)
                        if iv_c is not None:
                            s["call_iv"] = round(iv_c * 100.0, 2)
                            if abs(k - fut_price) / fut_price <= 0.035:
                                atm_ivs.append(iv_c * 100.0)
                    if s["put_price"] > 0:
                        iv_p = implied_vol_black76(s["put_price"], fut_price, k, T, 0.018, False)
                        if iv_p is not None:
                            s["put_iv"] = round(iv_p * 100.0, 2)
                            if abs(k - fut_price) / fut_price <= 0.035:
                                atm_ivs.append(iv_p * 100.0)

        atm_iv = round(sum(atm_ivs) / len(atm_ivs), 2) if atm_ivs else None
        mp = compute_max_pain(strike_list)
        pcr = round(p_oi / c_oi, 4) if c_oi > 0 else 0.0

        contracts_summary[code] = {
            "code": code,
            "label": code.upper().replace("AU", ""),
            "expiry": expiry,
            "days_to_expiry": days_to_exp,
            "futures_price": round(fut_price, 2),
            "futures_close": round(fut_info.get("close", fut_price), 2),
            "futures_oi": fut_info.get("oi", 0),
            "total_call_oi": c_oi,
            "total_put_oi": p_oi,
            "total_oi": c_oi + p_oi,
            "total_call_chg": c_chg,
            "total_put_chg": p_chg,
            "total_vol": vol,
            "pcr": pcr,
            "max_pain": mp,
            "atm_iv": atm_iv,
            "strikes": strike_list,
        }

    # Align default/main contract with the actual SHFE futures main contract (highest futures OI, e.g. au2702),
    # rather than letting an expiring near-month option (e.g. au2701) hijack the main-contract marker.
    if main_fut and main_fut["code"] in contracts_summary:
        main_opt = contracts_summary[main_fut["code"]]
    else:
        eligible = [c for c in contracts_summary.values() if c["days_to_expiry"] >= 15] or list(contracts_summary.values())
        main_opt = max(eligible, key=lambda c: (c.get("futures_oi", 0), c["total_oi"]))
    mf = main_fut or fut_map.get(main_opt["code"]) or {}

    # Strict post-close guard: SHFE only populates SETTLEMENTPRICE after the 15:00 CST close settlement.
    # Skip any intraday / night-session-only file where settlement is missing (0.0).
    if (mf.get("settle") or 0.0) <= 0:
        return None

    return {
        "date": trade_date,
        "main_contract": main_opt["code"],
        "main_max_pain": main_opt["max_pain"],
        "main_atm_iv": main_opt["atm_iv"],
        "main_fut_open": round(mf.get("open") or mf.get("close") or 0.0, 2),
        "main_fut_high": round(mf.get("high") or mf.get("close") or 0.0, 2),
        "main_fut_low": round(mf.get("low") or mf.get("close") or 0.0, 2),
        "main_fut_close": round(mf.get("close") or mf.get("settle") or 0.0, 2),
        "main_fut_settle": round(mf.get("settle") or mf.get("close") or 0.0, 2),
        "main_fut_prev_settle": round(mf.get("prev_settle") or 0.0, 2),
        "main_fut_vol": mf.get("volume", 0),
        "total_call_oi": total_call_oi_all,
        "total_put_oi": total_put_oi_all,
        "total_oi": total_call_oi_all + total_put_oi_all,
        "total_vol": total_vol_all,
        "pcr": round(total_put_oi_all / total_call_oi_all, 4) if total_call_oi_all > 0 else 0.0,
        "contracts": contracts_summary,
    }


def update_shfe_history(max_lookback_days: int = 115) -> Tuple[List[Dict[str, Any]], Optional[Dict[str, Any]]]:
    now_cn = dt.datetime.now(CN_TZ)
    today_cn = now_cn.date()
    # SHFE Gold Options close at 15:00 CST and publish final settlement around 15:30~16:00 CST.
    # Before 15:30 CST, strictly cut off at yesterday so intraday data is never fetched or shown.
    max_closed_date = today_cn if (now_cn.hour, now_cn.minute) >= (15, 30) else (today_cn - dt.timedelta(days=1))
    max_closed_str = max_closed_date.strftime("%Y-%m-%d")

    existing: Dict[str, Dict[str, Any]] = {}
    if SHFE_HISTORY_FILE.exists():
        try:
            for rec in json.loads(SHFE_HISTORY_FILE.read_text(encoding="utf-8")):
                if (rec.get("settle") or 0.0) > 0 and rec.get("date", "") <= max_closed_str:
                    existing[rec["date"]] = rec
        except Exception:
            pass

    if existing:
        last_saved = dt.datetime.strptime(max(existing.keys()), "%Y-%m-%d").date()
        start_d = max(last_saved - dt.timedelta(days=3), max_closed_date - dt.timedelta(days=max_lookback_days))
    else:
        start_d = max_closed_date - dt.timedelta(days=max_lookback_days)

    candidate_dates: List[str] = []
    cur = start_d
    while cur <= max_closed_date:
        if cur.weekday() < 5:
            ds = cur.strftime("%Y-%m-%d")
            if ds not in existing or (max_closed_date - cur).days <= 4:
                candidate_dates.append(ds)
        cur += dt.timedelta(days=1)

    print(
        f"[INFO] SHFE: post-close cutoff <= {max_closed_str} (now {now_cn.strftime('%H:%M')} CST); "
        f"checking {len(candidate_dates)} weekdays (cached={len(existing)})..."
    )
    fetched_full: Dict[str, Dict[str, Any]] = {}
    if candidate_dates:
        with ThreadPoolExecutor(max_workers=6) as pool:
            futs = {pool.submit(fetch_shfe_day, ds): ds for ds in candidate_dates}
            for fut in as_completed(futs):
                res = fut.result()
                if res:
                    fetched_full[res["date"]] = res

    for d_str, full in fetched_full.items():
        existing[d_str] = {
            "date": d_str,
            "main_contract": full["main_contract"],
            "max_pain": full["main_max_pain"],
            "atm_iv": full["main_atm_iv"],
            "open": full["main_fut_open"],
            "high": full["main_fut_high"],
            "low": full["main_fut_low"],
            "close": full["main_fut_close"],
            "settle": full["main_fut_settle"],
            "prev_settle": full.get("main_fut_prev_settle") or 0.0,
            "fut_vol": full["main_fut_vol"],
            "total_call_oi": full["total_call_oi"],
            "total_put_oi": full["total_put_oi"],
            "total_oi": full["total_oi"],
            "total_vol": full["total_vol"],
            "pcr": full["pcr"],
            "contract_max_pains": {code: c["max_pain"] for code, c in full["contracts"].items()},
        }

    sorted_dates = sorted(existing.keys())[-365:]
    history_list = [existing[d] for d in sorted_dates]

    hv_map = compute_hv_series(
        [{"date": r["date"], "close": r["close"] or r["settle"]} for r in history_list], window=20
    )
    for rec in history_list:
        rec["hv"] = hv_map.get(rec["date"])

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    SHFE_HISTORY_FILE.write_text(json.dumps(history_list, ensure_ascii=False, indent=2), encoding="utf-8")

    latest_date = sorted_dates[-1] if sorted_dates else None
    latest_full = fetched_full.get(latest_date) if latest_date else None
    if latest_date and latest_full is None:
        latest_full = fetch_shfe_day(latest_date)

    if latest_full and len(history_list) >= 2:
        prev_mps = history_list[-2].get("contract_max_pains", {})
        for code, c in latest_full["contracts"].items():
            prev_mp = prev_mps.get(code)
            c["max_pain_chg"] = round(c["max_pain"] - prev_mp, 2) if (c["max_pain"] is not None and prev_mp is not None) else None
    elif latest_full:
        for c in latest_full["contracts"].values():
            c["max_pain_chg"] = None

    print(f"[OK] SHFE history ready: {len(history_list)} trading days, latest={latest_date}")
    return history_list, latest_full


# ---------------------------------------------------------------------------
# 3. CME Gold Options (OG / 192) Parser (.xls VoiDetailsForProduct / .csv / .xlsx)
# ---------------------------------------------------------------------------

MONTH_ABBR_MAP = {
    "JAN": 1, "FEB": 2, "MAR": 3, "APR": 4, "MAY": 5, "JUN": 6,
    "JUL": 7, "AUG": 8, "SEP": 9, "OCT": 10, "NOV": 11, "DEC": 12,
}


def estimate_cme_og_expiry(year: int, month: int) -> str:
    """
    COMEX Gold Options (OG) expire on the 4th-to-last business day of the month
    preceding the option contract month.
    """
    prev_year, prev_month = (year - 1, 12) if month == 1 else (year, month - 1)
    last_day = calendar.monthrange(prev_year, prev_month)[1]
    weekdays: List[dt.date] = []
    for day in range(last_day, 0, -1):
        d = dt.date(prev_year, prev_month, day)
        if d.weekday() < 5:
            weekdays.append(d)
        if len(weekdays) == 4:
            return d.strftime("%Y-%m-%d")
    return dt.date(prev_year, prev_month, max(1, last_day - 5)).strftime("%Y-%m-%d")


def parse_cme_voi_xls(path: Path, gc_price: float, fallback_date: str) -> Optional[Dict[str, Any]]:
    """
    Parse CME Group's official `VoiDetailsForProduct.xls` (BIFF8 Excel workbook).
    Extracts all `OPTION TYPE: American Options` monthly expirations (e.g. JAN 27, FEB 27, ...)
    with exact Strike, Total Volume, At Close (Open Interest), and Change (OI Change).
    """
    try:
        wb = xlrd.open_workbook(str(path))
        sh = wb.sheet_by_index(0)
    except Exception as exc:
        print(f"[WARN] xlrd failed on {path.name}: {exc}")
        return None

    date_m = re.search(r"(20\d{2})[-_]?(\d{2})[-_]?(\d{2})", path.stem)
    trade_date = (
        f"{date_m.group(1)}-{date_m.group(2)}-{date_m.group(3)}"
        if date_m
        else (fallback_date or dt.datetime.now(CN_TZ).strftime("%Y-%m-%d"))
    )
    trade_dt = dt.datetime.strptime(trade_date, "%Y-%m-%d").date()

    # Also aggregate ALL options (American + Weekly) totals directly from TOTALS rows
    all_opt_vol = 0
    all_opt_oi = 0
    all_opt_chg = 0
    tmp_type = "Futures"
    for r in range(sh.nrows):
        c0 = str(sh.cell_value(r, 0)).strip()
        if c0.startswith("OPTION TYPE:"):
            tmp_type = c0
        elif tmp_type != "Futures" and c0.upper() == "TOTALS":
            all_opt_vol += parse_int(sh.cell_value(r, 4)) if 4 < sh.ncols else 0
            all_opt_oi += parse_int(sh.cell_value(r, 8)) if 8 < sh.ncols else 0
            all_opt_chg += parse_int(sh.cell_value(r, 9)) if 9 < sh.ncols else 0

    # Structure: OPTION TYPE: American Options -> "JAN 27 Calls" / "JAN 27 Puts"
    cur_option_type = ""
    cur_month_key: Optional[str] = None   # e.g. "2701"
    cur_month_meta: Dict[str, Tuple[int, int, str]] = {}  # code -> (year, month, display)
    cur_is_call: Optional[bool] = None
    col_map: Dict[str, int] = {}

    grouped: Dict[str, Dict[float, Dict[str, Any]]] = {}

    for r in range(sh.nrows):
        c0 = str(sh.cell_value(r, 0)).strip()
        if not c0:
            continue
        if c0.startswith("OPTION TYPE:"):
            cur_option_type = c0
            cur_month_key = None
            cur_is_call = None
            continue

        # Only parse standard monthly American Options (OG) for medium/long-term analysis
        if cur_option_type != "OPTION TYPE: American Options":
            continue

        bm = re.match(r"^([A-Z]{3})\s+(\d{2})\s+(Calls|Puts)$", c0, re.IGNORECASE)
        if bm:
            mon_abbr = bm.group(1).upper()
            yy = int(bm.group(2))
            side = bm.group(3).lower()
            mon_num = MONTH_ABBR_MAP.get(mon_abbr)
            if mon_num:
                code = f"{yy:02d}{mon_num:02d}"
                cur_month_key = code
                cur_month_meta[code] = (2000 + yy, mon_num, f"{mon_abbr} {yy:02d}")
                cur_is_call = side == "calls"
                col_map = {}
            continue

        if c0.lower() == "strike":
            for ci in range(sh.ncols):
                h = str(sh.cell_value(r, ci)).strip().lower()
                if "total vol" in h:
                    col_map["vol"] = ci
                elif "at close" in h or "open int" in h:
                    col_map["oi"] = ci
                elif "change" in h:
                    col_map["chg"] = ci
            continue

        if c0.upper().startswith("TOTAL") or cur_month_key is None or cur_is_call is None:
            continue

        strike = parse_float(c0, -1.0)
        if strike <= 0:
            continue

        vol_i = col_map.get("vol", 4)
        oi_i = col_map.get("oi", 8)
        chg_i = col_map.get("chg", 9)

        vol = parse_int(sh.cell_value(r, vol_i)) if vol_i < sh.ncols else 0
        oi = parse_int(sh.cell_value(r, oi_i)) if oi_i < sh.ncols else 0
        chg = parse_int(sh.cell_value(r, chg_i)) if chg_i < sh.ncols else 0

        if oi == 0 and chg == 0 and vol == 0:
            continue

        s_map = grouped.setdefault(cur_month_key, {})
        entry = s_map.setdefault(
            strike,
            {
                "strike": round(strike, 2),
                "call_oi": 0,
                "call_chg": 0,
                "call_vol": 0,
                "put_oi": 0,
                "put_chg": 0,
                "put_vol": 0,
            },
        )
        if cur_is_call:
            entry["call_oi"] = oi
            entry["call_chg"] = chg
            entry["call_vol"] = vol
        else:
            entry["put_oi"] = oi
            entry["put_chg"] = chg
            entry["put_vol"] = vol

    # Aggregate full American Options totals across ALL months (INCLUDING expiring months with OI=0 & small months)
    agg_call_oi = 0
    agg_put_oi = 0
    agg_call_chg = 0
    agg_put_chg = 0
    agg_vol = 0

    contracts: Dict[str, Dict[str, Any]] = {}
    for code in sorted(grouped.keys()):
        raw_strikes = [grouped[code][k] for k in sorted(grouped[code].keys())]
        if not raw_strikes:
            continue

        c_oi = sum(s["call_oi"] for s in raw_strikes)
        p_oi = sum(s["put_oi"] for s in raw_strikes)
        c_chg = sum(s["call_chg"] for s in raw_strikes)
        p_chg = sum(s["put_chg"] for s in raw_strikes)
        vol = sum(s["call_vol"] + s["put_vol"] for s in raw_strikes)

        agg_call_oi += c_oi
        agg_put_oi += p_oi
        agg_call_chg += c_chg
        agg_put_chg += p_chg
        agg_vol += vol

        total_oi = c_oi + p_oi
        if total_oi < 200:
            continue

        mp = compute_max_pain(raw_strikes)

        # Keep strikes within +/- 45% of current GC price (or high-OI strikes) so JSON stays compact & fast
        trimmed = (
            [
                s
                for s in raw_strikes
                if gc_price <= 0
                or abs(s["strike"] - gc_price) / gc_price <= 0.45
                or s["call_oi"] >= 500
                or s["put_oi"] >= 500
            ]
            if len(raw_strikes) > 120
            else raw_strikes
        )

        yr, mn, disp = cur_month_meta.get(code, (2027, 1, code))
        expiry = estimate_cme_og_expiry(yr, mn)
        days_to_exp = (dt.datetime.strptime(expiry, "%Y-%m-%d").date() - trade_dt).days
        if days_to_exp < 0:
            continue

        contracts[code] = {
            "code": code,
            "label": code,
            "name": f"20{code} 纽约金期权 ({disp})",
            "expiry": expiry,
            "days_to_expiry": days_to_exp,
            "underlying_price": round(gc_price, 2),
            "total_call_oi": c_oi,
            "total_put_oi": p_oi,
            "total_call_chg": c_chg,
            "total_put_chg": p_chg,
            "total_oi": total_oi,
            "total_vol": vol,
            "pcr": round(p_oi / c_oi, 4) if c_oi > 0 else 0.0,
            "max_pain": mp,
            "max_pain_chg": None,
            "strikes": trimmed,
        }

    if not contracts:
        return None
    return {
        "date": trade_date,
        "contracts": contracts,
        "agg_totals": {
            "total_call_oi": agg_call_oi,
            "total_put_oi": agg_put_oi,
            "total_oi": agg_call_oi + agg_put_oi,
            "total_call_chg": agg_call_chg,
            "total_put_chg": agg_put_chg,
            "total_vol": agg_vol,
        },
        "all_opt_vol": all_opt_vol,
        "all_opt_oi": all_opt_oi,
        "all_opt_chg": all_opt_chg,
    }


def read_xlsx_rows(path: Path) -> List[List[str]]:
    import zipfile
    ns = {"main": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
    with zipfile.ZipFile(path, "r") as zf:
        shared: List[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
            root_ss = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in root_ss.findall("main:si", ns):
                texts = [t.text or "" for t in si.findall(".//main:t", ns)]
                shared.append("".join(texts))

        sheet_names = sorted(
            n for n in zf.namelist() if re.match(r"xl/worksheets/sheet\d+\.xml$", n)
        )
        if not sheet_names:
            return []
        root_sh = ET.fromstring(zf.read(sheet_names[0]))
        rows: List[List[str]] = []
        for row_el in root_sh.findall(".//main:sheetData/main:row", ns):
            cells: Dict[int, str] = {}
            max_col = -1
            for c_el in row_el.findall("main:c", ns):
                ref = c_el.attrib.get("r", "")
                col_letters = re.sub(r"\d+", "", ref)
                col_idx = 0
                for ch in col_letters:
                    col_idx = col_idx * 26 + (ord(ch.upper()) - ord("A") + 1)
                col_idx -= 1
                if col_idx < 0:
                    continue
                max_col = max(max_col, col_idx)
                c_type = c_el.attrib.get("t", "")
                v_el = c_el.find("main:v", ns)
                if c_type == "s" and v_el is not None and v_el.text is not None:
                    idx = int(v_el.text)
                    val = shared[idx] if 0 <= idx < len(shared) else ""
                elif c_type == "inlineStr":
                    val = "".join(t.text or "" for t in c_el.findall(".//main:t", ns))
                else:
                    val = v_el.text if (v_el is not None and v_el.text is not None) else ""
                cells[col_idx] = val.strip()
            if max_col >= 0:
                rows.append([cells.get(i, "") for i in range(max_col + 1)])
        return rows


def read_tabular_file(path: Path) -> List[List[str]]:
    ext = path.suffix.lower()
    if ext == ".xlsx":
        return read_xlsx_rows(path)
    raw = path.read_text(encoding="utf-8-sig", errors="replace")
    delim = "\t" if "\t" in raw[:2000] else ","
    return [[c.strip() for c in r] for r in csv.reader(io.StringIO(raw), delimiter=delim) if any(c.strip() for c in r)]


def parse_cme_upload_file(path: Path, gc_price: float) -> Optional[Dict[str, Any]]:
    """Parse a user-downloaded CME Gold Options file into standardized contract dict(s)."""
    try:
        rows = read_tabular_file(path)
    except Exception as exc:
        print(f"[WARN] Failed reading CME file {path.name}: {exc}")
        return None
    if len(rows) < 2:
        return None

    # Locate header row containing Strike
    header_idx = -1
    headers: List[str] = []
    for i, r in enumerate(rows[:20]):
        low = [c.lower().strip() for c in r]
        if any("strike" in c or "行权价" in c for c in low):
            header_idx = i
            headers = low
            break
    if header_idx == -1:
        print(f"[WARN] No Strike column in {path.name}")
        return None

    def find_idx(patterns: List[str]) -> int:
        for idx, h in enumerate(headers):
            if any(p in h for p in patterns):
                return idx
        return -1

    strike_idx = find_idx(["strike", "行权价"])
    type_idx = find_idx(["type", "put/call", "call/put", "option type", "方向"])
    exp_idx = find_idx(["expir", "month", "contract", "合约", "到期"])

    oi_indices = [
        i for i, h in enumerate(headers)
        if any(k in h for k in ("open int", "openinterest", "at close", "prior oi", "存量")) or h == "oi"
    ]
    chg_indices = [
        i for i, h in enumerate(headers)
        if any(k in h for k in ("change", "chg", "变动", "增减"))
    ]
    vol_indices = [
        i for i, h in enumerate(headers)
        if any(k in h for k in ("total vol", "volume", "成交")) or h == "vol"
    ]
    call_oi_idx = find_idx(["call oi", "call_oi", "c_oi", "call open", "看涨存量"])
    put_oi_idx = find_idx(["put oi", "put_oi", "p_oi", "put open", "看跌存量"])
    call_chg_idx = find_idx(["call chg", "call_chg", "call change", "看涨变动"])
    put_chg_idx = find_idx(["put chg", "put_chg", "put change", "看跌变动"])

    # Infer date & default contract code from filename if present (e.g. 20261204_192-F27.csv)
    date_m = re.search(r"(20\d{2})[-_]?(\d{2})[-_]?(\d{2})", path.stem)
    file_date = f"{date_m.group(1)}-{date_m.group(2)}-{date_m.group(3)}" if date_m else dt.datetime.fromtimestamp(
        path.stat().st_mtime, tz=CN_TZ
    ).strftime("%Y-%m-%d")

    default_code = re.sub(r"20\d{2}[-_]?\d{2}[-_]?\d{2}[-_]?", "", path.stem).strip("_- ") or "OG"

    grouped: Dict[str, Dict[float, Dict[str, Any]]] = {}
    for r in rows[header_idx + 1 :]:
        if len(r) <= strike_idx:
            continue
        raw_k = r[strike_idx]
        km = re.search(r"([0-9,.]+)", raw_k)
        if not km:
            continue
        strike = parse_float(km.group(1))
        if strike <= 0:
            continue

        code = r[exp_idx].strip() if (exp_idx != -1 and exp_idx < len(r) and r[exp_idx].strip()) else default_code
        s_map = grouped.setdefault(code, {})
        entry = s_map.setdefault(
            strike,
            {"strike": strike, "call_oi": 0, "call_chg": 0, "call_vol": 0, "put_oi": 0, "put_chg": 0, "put_vol": 0},
        )

        if call_oi_idx != -1 or put_oi_idx != -1:
            if call_oi_idx != -1 and call_oi_idx < len(r):
                entry["call_oi"] += parse_int(r[call_oi_idx])
            if put_oi_idx != -1 and put_oi_idx < len(r):
                entry["put_oi"] += parse_int(r[put_oi_idx])
            if call_chg_idx != -1 and call_chg_idx < len(r):
                entry["call_chg"] += parse_int(r[call_chg_idx])
            if put_chg_idx != -1 and put_chg_idx < len(r):
                entry["put_chg"] += parse_int(r[put_chg_idx])
        elif len(oi_indices) >= 2 and type_idx == -1:
            if oi_indices[0] < len(r):
                entry["call_oi"] += parse_int(r[oi_indices[0]])
            if oi_indices[1] < len(r):
                entry["put_oi"] += parse_int(r[oi_indices[1]])
            if len(chg_indices) >= 2:
                if chg_indices[0] < len(r):
                    entry["call_chg"] += parse_int(r[chg_indices[0]])
                if chg_indices[1] < len(r):
                    entry["put_chg"] += parse_int(r[chg_indices[1]])
            if len(vol_indices) >= 2:
                if vol_indices[0] < len(r):
                    entry["call_vol"] += parse_int(r[vol_indices[0]])
                if vol_indices[1] < len(r):
                    entry["put_vol"] += parse_int(r[vol_indices[1]])
        elif oi_indices:
            type_str = (r[type_idx] if (type_idx != -1 and type_idx < len(r)) else raw_k).lower()
            is_put = bool(re.search(r"\bp\b|put|看跌|沽", type_str))
            oi = parse_int(r[oi_indices[0]]) if oi_indices[0] < len(r) else 0
            chg = parse_int(r[chg_indices[0]]) if (chg_indices and chg_indices[0] < len(r)) else 0
            vol = parse_int(r[vol_indices[0]]) if (vol_indices and vol_indices[0] < len(r)) else 0
            if is_put:
                entry["put_oi"] += oi
                entry["put_chg"] += chg
                entry["put_vol"] += vol
            else:
                entry["call_oi"] += oi
                entry["call_chg"] += chg
                entry["call_vol"] += vol

    contracts: Dict[str, Dict[str, Any]] = {}
    for code, s_map in grouped.items():
        slist = [
            s_map[k]
            for k in sorted(s_map.keys())
            if (s_map[k]["call_oi"] > 0 or s_map[k]["put_oi"] > 0 or s_map[k]["call_chg"] != 0 or s_map[k]["put_chg"] != 0)
        ]
        if not slist:
            continue
        c_oi = sum(s["call_oi"] for s in slist)
        p_oi = sum(s["put_oi"] for s in slist)
        vol = sum(s["call_vol"] + s["put_vol"] for s in slist)
        contracts[code] = {
            "code": code,
            "label": code[:16],
            "expiry": code,
            "days_to_expiry": "--",
            "underlying_price": round(gc_price, 2),
            "total_call_oi": c_oi,
            "total_put_oi": p_oi,
            "total_oi": c_oi + p_oi,
            "total_vol": vol,
            "pcr": round(p_oi / c_oi, 4) if c_oi > 0 else 0.0,
            "max_pain": compute_max_pain(slist),
            "max_pain_chg": None,
            "strikes": slist,
        }

    if not contracts:
        return None
    return {"date": file_date, "contracts": contracts}


def parse_cme_api_payload(
    payload: Dict[str, Any], trade_date: str, gc_price: float
) -> Optional[Dict[str, Any]]:
    """Parse CME public `/CmeWS/mvc/Volume/Details/O/192/{YYYYMMDD}/{P|F}` JSON response."""
    month_data = payload.get("monthData") or []
    if not month_data:
        return None

    trade_dt = dt.datetime.strptime(trade_date, "%Y-%m-%d").date()
    grouped: Dict[str, Dict[float, Dict[str, Any]]] = {}
    month_meta: Dict[str, Tuple[int, int, str]] = {}

    # Authoritative daily totals directly from CME `totalData` across ALL American Option months
    # (critical on option expiry days like 10-27 and 11-24 where expiring month has OI=0 but huge Volume!)
    agg_call_oi = 0
    agg_put_oi = 0
    agg_call_chg = 0
    agg_put_chg = 0
    agg_vol = 0

    for block in month_data:
        m_label = str(block.get("month") or "").strip()
        bm = re.match(r"^([A-Z]{3})\s+(\d{2})\s+(Calls|Puts)$", m_label, re.IGNORECASE)
        if not bm:
            continue
        mon_abbr = bm.group(1).upper()
        yy = int(bm.group(2))
        is_call = bm.group(3).lower() == "calls"
        mon_num = MONTH_ABBR_MAP.get(mon_abbr)
        if not mon_num:
            continue

        td = block.get("totalData") or {}
        td_vol = parse_int(td.get("totalVolume"))
        td_oi = parse_int(td.get("atClose"))
        td_chg = parse_int(td.get("change"))
        agg_vol += td_vol
        if is_call:
            agg_call_oi += td_oi
            agg_call_chg += td_chg
        else:
            agg_put_oi += td_oi
            agg_put_chg += td_chg

        code = f"{yy:02d}{mon_num:02d}"
        month_meta[code] = (2000 + yy, mon_num, f"{mon_abbr} {yy:02d}")
        s_map = grouped.setdefault(code, {})

        for row in block.get("strikeData") or []:
            strike = parse_float(row.get("strike"), -1.0)
            if strike <= 0:
                continue
            vol = parse_int(row.get("totalVolume"))
            oi = parse_int(row.get("atClose"))
            chg = parse_int(row.get("change"))
            if oi == 0 and chg == 0 and vol == 0:
                continue
            entry = s_map.setdefault(
                strike,
                {
                    "strike": round(strike, 2),
                    "call_oi": 0,
                    "call_chg": 0,
                    "call_vol": 0,
                    "put_oi": 0,
                    "put_chg": 0,
                    "put_vol": 0,
                },
            )
            if is_call:
                entry["call_oi"] = oi
                entry["call_chg"] = chg
                entry["call_vol"] = vol
            else:
                entry["put_oi"] = oi
                entry["put_chg"] = chg
                entry["put_vol"] = vol

    contracts: Dict[str, Dict[str, Any]] = {}
    for code in sorted(grouped.keys()):
        raw_strikes = [grouped[code][k] for k in sorted(grouped[code].keys())]
        if not raw_strikes:
            continue
        c_oi = sum(s["call_oi"] for s in raw_strikes)
        p_oi = sum(s["put_oi"] for s in raw_strikes)
        c_chg = sum(s["call_chg"] for s in raw_strikes)
        p_chg = sum(s["put_chg"] for s in raw_strikes)
        total_oi = c_oi + p_oi
        if total_oi < 200:
            continue
        vol = sum(s["call_vol"] + s["put_vol"] for s in raw_strikes)
        mp = compute_max_pain(raw_strikes)

        trimmed = (
            [
                s
                for s in raw_strikes
                if gc_price <= 0
                or abs(s["strike"] - gc_price) / gc_price <= 0.45
                or s["call_oi"] >= 500
                or s["put_oi"] >= 500
            ]
            if len(raw_strikes) > 120
            else raw_strikes
        )

        yr, mn, disp = month_meta.get(code, (2027, 1, code))
        expiry = estimate_cme_og_expiry(yr, mn)
        days_to_exp = (dt.datetime.strptime(expiry, "%Y-%m-%d").date() - trade_dt).days
        if days_to_exp < 0:
            continue

        contracts[code] = {
            "code": code,
            "label": code,
            "name": f"20{code} 纽约金期权 ({disp})",
            "expiry": expiry,
            "days_to_expiry": days_to_exp,
            "underlying_price": round(gc_price, 2),
            "total_call_oi": c_oi,
            "total_put_oi": p_oi,
            "total_call_chg": c_chg,
            "total_put_chg": p_chg,
            "total_oi": total_oi,
            "total_vol": vol,
            "pcr": round(p_oi / c_oi, 4) if c_oi > 0 else 0.0,
            "max_pain": mp,
            "max_pain_chg": None,
            "strikes": trimmed,
        }

    if not contracts:
        return None
    return {
        "date": trade_date,
        "contracts": contracts,
        "agg_totals": {
            "total_call_oi": agg_call_oi,
            "total_put_oi": agg_put_oi,
            "total_oi": agg_call_oi + agg_put_oi,
            "total_call_chg": agg_call_chg,
            "total_put_chg": agg_put_chg,
            "total_vol": agg_vol,
        },
    }


def download_cme_voi_xls(
    date_str: str,
    gc_price: float,
    preferred_flag: str = "F",
    product_id: int = 437,
    save_to_uploads: bool = True,
) -> Tuple[Optional[Dict[str, Any]], str]:
    """
    Download CME Group's official `VoiDetailsForProduct.xls` directly via:
      https://www.cmegroup.com/CmeWS/exp/voiProductDetailsViewExport.ctl
        ?media=xls&tradeDate={YYYYMMDD}&reportType={P|F}&productId=437
    Zero login required. Saves to `data/cme_uploads/{YYYYMMDD}_VoiDetailsForProduct.xls`
    and parses full American Monthly Options + all-options totals via `parse_cme_voi_xls`.
    """
    compact = date_str.replace("-", "")
    flags = [preferred_flag, "P" if preferred_flag == "F" else "F"]
    headers = {"User-Agent": DEFAULT_HEADERS["User-Agent"]}
    saw_empty = False

    for flag in flags:
        url = (
            "https://www.cmegroup.com/CmeWS/exp/voiProductDetailsViewExport.ctl"
            f"?media=xls&tradeDate={compact}&reportType={flag}&productId={product_id}"
        )
        try:
            r = requests.get(url, headers=headers, timeout=30)
            if r.status_code == 403:
                print(f"[WARN] CME XLS Export {compact}/{flag} HTTP 403")
                return None, "blocked"
            if r.status_code != 200:
                print(f"[WARN] CME XLS Export {compact}/{flag} HTTP {r.status_code}")
                continue
            raw = r.content or b""
            # Verify OLE2 BIFF8 XLS magic header (d0 cf 11 e0) and non-trivial payload
            if len(raw) < 10000 or not raw.startswith(b"\xd0\xcf\x11\xe0"):
                saw_empty = True
                continue

            CME_UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
            tmp_path = CME_UPLOAD_DIR / f"_tmp_{compact}.xls"
            tmp_path.write_bytes(raw)
            try:
                parsed = parse_cme_voi_xls(tmp_path, gc_price, date_str)
            except Exception:
                parsed = None
            if parsed:
                parsed["report_type"] = flag
                target = CME_UPLOAD_DIR / f"{compact}_VoiDetailsForProduct.xls"
                if save_to_uploads:
                    if target.exists():
                        target.unlink()
                    tmp_path.replace(target)
                    print(f"[OK] Downloaded CME XLS {compact}/{flag} ({len(raw) / 1024:.0f} KB) -> data/cme_uploads/{target.name}")
                else:
                    tmp_path.unlink(missing_ok=True)
                    print(f"[OK] Downloaded CME XLS {compact}/{flag} ({len(raw) / 1024:.0f} KB, parsed in memory)")
                return parsed, "ok"
            tmp_path.unlink(missing_ok=True)
            saw_empty = True
        except Exception as exc:
            print(f"[WARN] CME XLS Export {compact}/{flag} failed: {exc}")

    return None, ("empty" if saw_empty else "error")


def fetch_cme_day_api(date_str: str, gc_price: float, preferred_flag: str = "F") -> Tuple[Optional[Dict[str, Any]], str]:
    """
    Fetch one day of public CME Gold Options Volume & OI (product 192, no login required).
    Returns (parsed_dict_or_None, status) where status in ('ok', 'empty', 'blocked', 'error').
    """
    compact = date_str.replace("-", "")
    flags = [preferred_flag, "P" if preferred_flag == "F" else "F"]
    headers = {"User-Agent": DEFAULT_HEADERS["User-Agent"], "Accept": "application/json"}
    saw_empty = False
    for flag in flags:
        url = f"https://www.cmegroup.com/CmeWS/mvc/Volume/Details/O/192/{compact}/{flag}"
        try:
            r = requests.get(url, headers=headers, timeout=25)
            if r.status_code == 403:
                print(f"[WARN] CME API {compact}/{flag} HTTP 403")
                return None, "blocked"
            if r.status_code != 200:
                print(f"[WARN] CME API {compact}/{flag} HTTP {r.status_code}")
                continue
            j = r.json()
            if j.get("empty") or not j.get("monthData"):
                saw_empty = True
                continue
            parsed = parse_cme_api_payload(j, date_str, gc_price)
            if parsed:
                parsed["report_type"] = flag
                return parsed, "ok"
        except Exception as exc:
            print(f"[WARN] CME API {compact}/{flag} failed: {exc}")
    return None, ("empty" if saw_empty else "error")


def fetch_cme_trade_dates() -> List[Tuple[str, str]]:
    """Return list of (YYYY-MM-DD, 'P'|'F') from CME public TradeDates endpoint."""
    url = "https://www.cmegroup.com/CmeWS/mvc/Volume/TradeDates?exchange=COMEX"
    headers = {"User-Agent": DEFAULT_HEADERS["User-Agent"], "Accept": "application/json"}
    for attempt in range(2):
        try:
            r = requests.get(url, headers=headers, timeout=20)
            if r.status_code != 200:
                print(f"[WARN] CME TradeDates HTTP {r.status_code}")
                return []
            out: List[Tuple[str, str]] = []
            for item in r.json():
                td = str(item.get("tradeDate") or "")
                if len(td) == 8 and td.isdigit():
                    iso = f"{td[:4]}-{td[4:6]}-{td[6:8]}"
                    flag = "P" if str(item.get("reportType", "")).upper().startswith("PRELIM") else "F"
                    out.append((iso, flag))
            return out
        except Exception as exc:
            print(f"[WARN] CME TradeDates error (attempt {attempt + 1}): {exc}")
            if attempt == 0:
                time.sleep(1.5)
    return []


def archive_cme_uploads(default_trade_date: str, keep_latest_archives: int = 10) -> List[Path]:
    """
    Auto-prefix any unprefixed uploaded CME files (e.g. `VoiDetailsForProduct.xls` or
    `VoiDetailsForProduct (1).xls` in `data/` or `data/cme_uploads/`) with `{YYYYMMDD}_`
    into `data/cme_uploads/{YYYYMMDD}_VoiDetailsForProduct.xls` so repeated daily uploads
    never collide, and prune old raw archives to keep the repo lightweight long-term.
    """
    CME_UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    compact_date = (default_trade_date or dt.datetime.now(CN_TZ).strftime("%Y-%m-%d")).replace("-", "")

    candidates: List[Path] = []
    candidates.extend(sorted(DATA_DIR.glob("VoiDetailsForProduct*.xls*")))
    candidates.extend(
        sorted(
            p for p in CME_UPLOAD_DIR.iterdir()
            if p.is_file() and p.suffix.lower() in (".xls", ".xlsx", ".csv", ".tsv", ".txt")
        )
    )

    for fp in candidates:
        if not fp.exists():
            continue
        # Already prefixed with YYYYMMDD_ inside data/cme_uploads/
        if fp.parent == CME_UPLOAD_DIR and re.match(r"^20\d{6}_", fp.name):
            continue
        # Strip browser duplicate suffixes like " (1)" / " (2)"
        clean_stem = re.sub(r"\s*\(\d+\)$", "", fp.stem).strip()
        # If filename already had an embedded date like 2026-12-04, reuse it; else use trade date
        dm = re.search(r"(20\d{2})[-_]?(\d{2})[-_]?(\d{2})", clean_stem)
        prefix = f"{dm.group(1)}{dm.group(2)}{dm.group(3)}" if dm else compact_date
        clean_base = re.sub(r"^20\d{2}[-_]?\d{2}[-_]?\d{2}[-_]?", "", clean_stem).strip("_- ") or "VoiDetailsForProduct"
        target = CME_UPLOAD_DIR / f"{prefix}_{clean_base}{fp.suffix.lower()}"
        if fp.resolve() != target.resolve():
            try:
                if target.exists():
                    target.unlink()
                fp.replace(target)
                print(f"[INFO] Auto-prefixed CME upload: {fp.name} -> data/cme_uploads/{target.name}")
            except Exception as exc:
                print(f"[WARN] Could not auto-rename {fp.name}: {exc}")

    archived = sorted(
        p for p in CME_UPLOAD_DIR.iterdir()
        if p.is_file() and p.suffix.lower() in (".xls", ".xlsx", ".csv", ".tsv", ".txt")
    )
    # Keep only the latest N raw .xls/.xlsx archives (all parsed history stays permanently in history_cme.json)
    if keep_latest_archives > 0 and len(archived) > keep_latest_archives:
        for old_fp in archived[:-keep_latest_archives]:
            try:
                old_fp.unlink()
                print(f"[INFO] Pruned old raw CME archive: {old_fp.name} (history preserved in history_cme.json)")
            except Exception:
                pass
        archived = archived[-keep_latest_archives:]
    return archived


def pick_cme_main_contract(
    contracts_map: Dict[str, Dict[str, Any]],
    preferred_code: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """
    Pick the active COMEX Gold futures main continuous contract (主连):
    1) Exact live match from Eastmoney GC00Y (e.g. '2702') when present in option contracts.
    2) Otherwise COMEX active main delivery months (Feb/Apr/Jun/Aug/Dec) with DTE >= 15 by OI.
    3) Final fallback: any contract with DTE >= 7 by OI.
    """
    if not contracts_map:
        return None
    if preferred_code and preferred_code in contracts_map:
        return contracts_map[preferred_code]

    def is_main_month(code: str) -> bool:
        return len(code) == 4 and code.isdigit() and int(code[2:]) in COMEX_GOLD_MAIN_MONTHS

    main_month_eligible = [
        c for code, c in contracts_map.items()
        if is_main_month(code) and (not isinstance(c.get("days_to_expiry"), int) or c["days_to_expiry"] >= 15)
    ]
    if main_month_eligible:
        return max(main_month_eligible, key=lambda c: c.get("total_oi", 0))

    eligible = [
        c for c in contracts_map.values()
        if isinstance(c.get("days_to_expiry"), int) and c["days_to_expiry"] >= 7
    ]
    return max(eligible or list(contracts_map.values()), key=lambda c: c.get("total_oi", 0))


def update_cme_data(
    gc_price: float,
    gc_bars: List[Dict[str, Any]],
    fallback_date: str,
    max_api_days: int = 4,
    skip_api: bool = False,
    force_refetch_dates: Optional[List[str]] = None,
    cme_main_code: Optional[str] = None,
) -> Tuple[Optional[Dict[str, Any]], List[Dict[str, Any]]]:
    """
    Primary: Auto-fetch public zero-login CME Gold Options (192) API politely
             (capped to `max_api_days` per run with 2.5s spacing to respect rate limits;
             stops immediately on HTTP 403 cooldown) and cache history in `data/history_cme.json`.
    Fallback / Supplement: Merges local files in `data/cme_uploads/` or `data/VoiDetailsForProduct*.xls`.
    """
    CME_UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    hist_map: Dict[str, Dict[str, Any]] = {}
    if CME_HISTORY_FILE.exists():
        try:
            for rec in json.loads(CME_HISTORY_FILE.read_text(encoding="utf-8")):
                hist_map[rec["date"]] = rec
        except Exception:
            pass

    fetched_full: Dict[str, Dict[str, Any]] = {}

    td_flags: Dict[str, str] = {}
    if not skip_api and max_api_days > 0:
        td_list = fetch_cme_trade_dates()
        td_flags = dict(td_list)
        if not td_flags:
            # Fallback if TradeDates endpoint fails: compute the latest 2 strictly closed US weekdays
            # (US Eastern UTC-5 conservative: anything >= 17:00 ET is closed; before 17:00 ET cut off at yesterday)
            now_us = dt.datetime.now(dt.timezone(dt.timedelta(hours=-5)))
            cutoff_us = now_us.date() if now_us.hour >= 18 else (now_us.date() - dt.timedelta(days=1))
            probe_dates: List[str] = []
            cur_d = cutoff_us
            while len(probe_dates) < 2:
                if cur_d.weekday() < 5:
                    probe_dates.append(cur_d.strftime("%Y-%m-%d"))
                cur_d -= dt.timedelta(days=1)
            td_flags = {d: ("P" if idx == 0 else "F") for idx, d in enumerate(probe_dates)}
            print(f"[INFO] CME TradeDates unavailable; directly trying official XLS export for closed US dates {probe_dates}...")

        # Strict post-close guard: exclude any intraday date newer than latest closed trade date.
        max_cme_closed = max(td_flags.keys())
        gc_recent_dates = [b["date"] for b in gc_bars[-35:] if b["date"] <= max_cme_closed] if gc_bars else []
        all_recent = sorted(set(gc_recent_dates) | set(td_flags.keys()))
        latest_two = set(all_recent[-2:]) if all_recent else set()
        forced = set(force_refetch_dates or [])
        # Refresh missing dates, forced dates, newest closed date, or any Preliminary ('P') upgraded to Final ('F')
        missing_newest_first = [
            d
            for d in reversed(all_recent)
            if (
                d in forced
                or d not in hist_map
                or d == max_cme_closed
                or (d in latest_two and hist_map.get(d, {}).get("report_type") != td_flags.get(d))
            )
        ]
        to_fetch = missing_newest_first[:max_api_days]

        print(
            f"[INFO] CME Auto-Download: post-close cutoff <= {max_cme_closed} ({td_flags.get(max_cme_closed, '?')}); "
            f"fetching up to {len(to_fetch)} dates politely (cached={len(hist_map)})..."
        )
        consec_empty = 0
        for idx, ds in enumerate(to_fetch):
            if idx > 0:
                time.sleep(1.5)
            flag = td_flags.get(ds, "F")
            # Primary: Official CME XLS Export URL (productId=437 -> saves YYYYMMDD_VoiDetailsForProduct.xls)
            # Keep raw .xls saved on disk for the latest 2 dates; older backfill dates use temp parse to avoid repo bloat
            parsed, status = download_cme_voi_xls(
                ds, gc_price, preferred_flag=flag, save_to_uploads=(ds in latest_two)
            )
            # Layer 2 Fallback: Official CME JSON Volume/Details API
            if status not in ("ok", "blocked"):
                parsed, status = fetch_cme_day_api(ds, gc_price, preferred_flag=flag)

            if status == "ok" and parsed:
                fetched_full[ds] = parsed
                consec_empty = 0
            elif status == "empty":
                consec_empty += 1
                if consec_empty >= 4:
                    print(f"[INFO] Reached start of CME public archive window near {ds}.")
                    break
            elif status == "blocked":
                print("[WARN] Stopping CME batch early to respect server rate limits.")
                break
            else:
                consec_empty += 1
                if consec_empty >= 3:
                    break

    # 2) Auto-prefix & scan local uploaded .xls/.xlsx/.csv files as supplement/fallback
    local_files = archive_cme_uploads(fallback_date, keep_latest_archives=10)
    # Preserve all-options totals from API/XLS downloads as well as local archives
    by_date_all_totals: Dict[str, Dict[str, int]] = {}
    for d, p_obj in fetched_full.items():
        if p_obj.get("all_opt_oi"):
            by_date_all_totals[d] = {
                "all_opt_vol": p_obj.get("all_opt_vol", 0),
                "all_opt_oi": p_obj.get("all_opt_oi", 0),
                "all_opt_chg": p_obj.get("all_opt_chg", 0),
            }
    for fp in local_files:
        parsed = parse_cme_voi_xls(fp, gc_price, fallback_date) if fp.suffix.lower() == ".xls" else parse_cme_upload_file(fp, gc_price)
        if not parsed:
            continue
        d = parsed["date"]
        if parsed.get("all_opt_oi") and d not in by_date_all_totals:
            by_date_all_totals[d] = {
                "all_opt_vol": parsed.get("all_opt_vol", 0),
                "all_opt_oi": parsed.get("all_opt_oi", 0),
                "all_opt_chg": parsed.get("all_opt_chg", 0),
            }
        if d not in fetched_full:
            fetched_full[d] = parsed

    # 3) Update rolling history_cme.json using authoritative full American Options totals (agg_totals)
    latest_fetched_date = max(fetched_full.keys()) if fetched_full else ""
    for d, parsed in sorted(fetched_full.items()):
        cmap = parsed["contracts"]
        agg = parsed.get("agg_totals") or {}
        c_oi = agg.get("total_call_oi", sum(c["total_call_oi"] for c in cmap.values()))
        p_oi = agg.get("total_put_oi", sum(c["total_put_oi"] for c in cmap.values()))
        vol = agg.get("total_vol", sum(c["total_vol"] for c in cmap.values()))
        main_c = pick_cme_main_contract(cmap, preferred_code=cme_main_code if d == latest_fetched_date else None)
        if not main_c:
            continue
        hist_map[d] = {
            "date": d,
            "report_type": parsed.get("report_type") or td_flags.get(d) or hist_map.get(d, {}).get("report_type") or "F",
            "main_contract": main_c["code"],
            "max_pain": main_c["max_pain"],
            "total_call_oi": c_oi,
            "total_put_oi": p_oi,
            "total_oi": c_oi + p_oi,
            "total_vol": vol,
            "pcr": round(p_oi / c_oi, 4) if c_oi > 0 else 0.0,
            "contract_max_pains": {code: c["max_pain"] for code, c in cmap.items()},
        }

    hist_list = [hist_map[d] for d in sorted(hist_map.keys())[-365:]]
    if hist_list:
        CME_HISTORY_FILE.write_text(json.dumps(hist_list, ensure_ascii=False, indent=2), encoding="utf-8")

    # 4) Build latest full CME options object for the dual-wing chart
    if not fetched_full:
        return None, hist_list

    latest_date = sorted(fetched_full.keys())[-1]
    latest_parsed = fetched_full[latest_date]
    latest_contracts = latest_parsed["contracts"]
    latest_agg = latest_parsed.get("agg_totals") or {}
    prev_dates = [d for d in sorted(hist_map.keys()) if d < latest_date]
    if prev_dates:
        prev_mps = hist_map[prev_dates[-1]].get("contract_max_pains", {})
        for code, c in latest_contracts.items():
            pmp = prev_mps.get(code)
            c["max_pain_chg"] = round(c["max_pain"] - pmp, 2) if (c["max_pain"] is not None and pmp is not None) else None

    main_c = pick_cme_main_contract(latest_contracts, preferred_code=cme_main_code) or next(iter(latest_contracts.values()))
    has_chg = any(any(s["call_chg"] != 0 or s["put_chg"] != 0 for s in c["strikes"]) for c in latest_contracts.values())

    tot_call_oi = latest_agg.get("total_call_oi", sum(c["total_call_oi"] for c in latest_contracts.values()))
    tot_put_oi = latest_agg.get("total_put_oi", sum(c["total_put_oi"] for c in latest_contracts.values()))
    tot_call_chg = latest_agg.get("total_call_chg", sum(c.get("total_call_chg", 0) for c in latest_contracts.values()))
    tot_put_chg = latest_agg.get("total_put_chg", sum(c.get("total_put_chg", 0) for c in latest_contracts.values()))
    tot_vol = latest_agg.get("total_vol", sum(c["total_vol"] for c in latest_contracts.values()))
    prev_call_oi = max(1, tot_call_oi - tot_call_chg)
    prev_put_oi = max(0, tot_put_oi - tot_put_chg)
    prev_pcr = round(prev_put_oi / prev_call_oi, 4) if (tot_call_chg != 0 or tot_put_chg != 0) else None
    all_tot = by_date_all_totals.get(latest_date) or {}

    print(
        f"[OK] CME ready: history={len(hist_list)} days, latest={latest_date}, "
        f"contracts={len(latest_contracts)}, default={main_c['code']}, total_oi={tot_call_oi + tot_put_oi}, vol={tot_vol}"
    )
    return {
        "as_of": latest_date,
        "report_type": latest_parsed.get("report_type") or td_flags.get(latest_date) or "F",
        "has_oi_change": has_chg,
        "underlying_price": round(gc_price, 2),
        "default_contract": main_c["code"],
        "futures_main_contract": cme_main_code or main_c["code"],
        "total_call_oi": tot_call_oi,
        "total_put_oi": tot_put_oi,
        "total_call_chg": tot_call_chg,
        "total_put_chg": tot_put_chg,
        "total_oi": tot_call_oi + tot_put_oi,
        "total_oi_chg": tot_call_chg + tot_put_chg,
        "total_vol": tot_vol,
        "all_opt_vol": all_tot.get("all_opt_vol"),
        "all_opt_oi": all_tot.get("all_opt_oi"),
        "all_opt_chg": all_tot.get("all_opt_chg"),
        "pcr": round(tot_put_oi / max(1, tot_call_oi), 4),
        "prev_pcr": prev_pcr,
        "contracts": latest_contracts,
    }, hist_list


# ---------------------------------------------------------------------------
# 4. Assemble Unified Compact Dashboard JSON
# ---------------------------------------------------------------------------

def option_data_fingerprint(opt: Optional[Dict[str, Any]]) -> Tuple[Any, ...]:
    if not opt:
        return ()
    return (
        str(opt.get("as_of") or ""),
        int(opt.get("total_oi") or 0),
        int(opt.get("total_vol") or 0),
        int(opt.get("total_call_oi") or 0),
        int(opt.get("total_put_oi") or 0),
        int(opt.get("total_call_chg") or 0),
        int(opt.get("total_put_chg") or 0),
        len(opt.get("contracts") or {}),
    )


def resolve_option_updated_date(
    curr_opt: Optional[Dict[str, Any]],
    prev_opt: Optional[Dict[str, Any]],
    today_cn_str: str,
    prev_dash_date: str = "",
) -> str:
    """
    Only stamp today's Beijing date when this option dataset actually changed
    (new settlement date or changed OI/Vol/Chg totals). Otherwise preserve the
    previous `updated_date` so unchanged option charts never show a newer date.
    """
    if not curr_opt:
        return ""
    if prev_opt and option_data_fingerprint(curr_opt) == option_data_fingerprint(prev_opt):
        prev_upd = str(prev_opt.get("updated_date") or "").strip()
        if prev_upd:
            return prev_upd
        return (prev_dash_date or str(curr_opt.get("as_of") or "") or today_cn_str)[:10]
    return today_cn_str


def build_dashboard(
    cme_max_days: int = 4,
    skip_cme_api: bool = False,
    cme_refetch_dates: Optional[List[str]] = None,
) -> None:
    t0 = time.time()
    now_cn = dt.datetime.now(CN_TZ)
    print(f"=== Gold Analysis Pipeline Start ({now_cn.strftime('%Y-%m-%d %H:%M:%S')} CST) ===")

    # Load previous dashboard as fallback cache in case any upstream K-line source times out
    prev_dash: Dict[str, Any] = {}
    if DASHBOARD_FILE.exists():
        try:
            prev_dash = json.loads(DASHBOARD_FILE.read_text(encoding="utf-8"))
        except Exception:
            prev_dash = {}

    sina_raw = fetch_sina_quotes()
    em_quotes = fetch_eastmoney_quotes()
    # Prefer Eastmoney quotes (identical source to browser live cards) with Sina seamless fallback
    sina: Dict[str, Any] = {**sina_raw, **em_quotes}
    live_main = fetch_futures_main_contracts()
    cme_main_code = live_main.get("cme_main")
    shfe_main_code = live_main.get("shfe_main")

    # Prefer Eastmoney push2his daily K-lines (same vendor & exact official f59 chg_pct as top quote cards),
    # seamlessly falling back to Sina / Yahoo / previous dashboard cache if unavailable.
    etf518880_bars = (
        fetch_eastmoney_kline("1.518880", 200, decimals=3, vol_scale=100)
        or fetch_sina_etf_kline("sh518880", 200)
        or fetch_yahoo_ohlcv("518880.SS", "1y")
        or (prev_dash.get("trends", {}).get("etf518880") or [])
    )
    gc_bars = (
        fetch_eastmoney_kline("101.GC00Y", 200, decimals=2)
        or fetch_sina_global_futures_kline("GC", 200)
        or fetch_yahoo_ohlcv("GC=F", "1y")
        or (prev_dash.get("trends", {}).get("gc") or [])
    )
    xau_bars = (
        fetch_eastmoney_kline("122.XAU", 200, decimals=2)
        or fetch_sina_global_futures_kline("XAU", 200)
        or (prev_dash.get("trends", {}).get("xau") or [])
    )
    usdcny = (sina.get("usdcny") or {}).get("rate") or (prev_dash.get("quotes", {}).get("usdcny")) or 7.0

    xau_price = (sina.get("xau") or {}).get("price") or fetch_gold_api_xau() or (gc_bars[-1]["close"] if gc_bars else 0.0)
    gc_price = (sina.get("gc") or {}).get("price") or (gc_bars[-1]["close"] if gc_bars else xau_price)
    etf518880_price = (sina.get("etf518880") or {}).get("price") or (etf518880_bars[-1]["close"] if etf518880_bars else 0.0)

    shfe_history, shfe_latest = update_shfe_history(max_lookback_days=115)
    gc_latest_date = gc_bars[-1]["date"] if gc_bars else now_cn.strftime("%Y-%m-%d")
    cme_data, cme_history = update_cme_data(
        gc_price,
        gc_bars,
        gc_latest_date,
        max_api_days=cme_max_days,
        skip_api=skip_cme_api,
        force_refetch_dates=cme_refetch_dates,
        cme_main_code=cme_main_code,
    )
    # Preserve previous cme_options in dashboard.json if current host could not fetch fresh CME & no local file exists
    if cme_data is None and prev_dash.get("cme_options"):
        cme_data = prev_dash["cme_options"]
        if isinstance(cme_data, dict) and cme_data.get("contracts"):
            picked_prev_cme = pick_cme_main_contract(cme_data["contracts"], preferred_code=cme_main_code)
            if picked_prev_cme:
                cme_data["default_contract"] = picked_prev_cme["code"]
                cme_data["futures_main_contract"] = cme_main_code or picked_prev_cme["code"]

    # Conversion ratios (used ONLY inside the option wing table's optional unit toggle)
    shfe_day_close_map = {r["date"]: (r["close"] or r["settle"]) for r in shfe_history if (r.get("close") or r.get("settle"))}
    etf_close_map = {b["date"]: b["close"] for b in etf518880_bars}
    common_cn_dates = sorted(set(shfe_day_close_map.keys()) & set(etf_close_map.keys()))
    if common_cn_dates:
        ref_d = common_cn_dates[-1]
        ratio_shfe_to_518880 = round(etf_close_map[ref_d] / shfe_day_close_map[ref_d], 6)
    else:
        au_ref = (sina.get("au0") or {}).get("price") or 800.0
        ratio_shfe_to_518880 = round(etf518880_price / au_ref, 6) if etf518880_price > 0 else 0.00948

    au0_price = (sina.get("au0") or {}).get("price") or (shfe_history[-1]["close"] if shfe_history else 0.0)
    autd_price = (sina.get("autd") or {}).get("price") or au0_price
    autd_prev_close = (sina.get("autd") or {}).get("prev_close") or 0.0
    prev_autd_ratio = (prev_dash.get("conversions") or {}).get("autd_to_518880")
    # Synchronized daytime 518880 / Au(T+D) ratio: compute live during daytime/after-close (09:00~19:59 CST),
    # and preserve synchronized daytime close ratio during SGE night session (20:00~08:59 CST) so night moves aren't distorted.
    if now_cn.weekday() < 5 and 9 <= now_cn.hour <= 19 and etf518880_price > 0 and autd_price > 0:
        ratio_autd_to_518880 = round(etf518880_price / autd_price, 6)
    elif prev_autd_ratio and 0.005 < float(prev_autd_ratio) < 0.02:
        ratio_autd_to_518880 = round(float(prev_autd_ratio), 6)
    elif etf518880_price > 0 and autd_prev_close > 0:
        ratio_autd_to_518880 = round(etf518880_price / autd_prev_close, 6)
    elif etf518880_price > 0 and autd_price > 0:
        ratio_autd_to_518880 = round(etf518880_price / autd_price, 6)
    else:
        ratio_autd_to_518880 = ratio_shfe_to_518880

    gc_hv_map = compute_hv_series(gc_bars, 20)
    etf518880_hv_map = compute_hv_series(etf518880_bars, 20)
    xau_hv_map = compute_hv_series(xau_bars, 20)
    cme_by_date = {r["date"]: r for r in cme_history}

    shfe_trend = []
    shfe_slice_start = max(0, len(shfe_history) - 150)
    for idx_i in range(shfe_slice_start, len(shfe_history)):
        r = shfe_history[idx_i]
        prev_settle = parse_float(r.get("prev_settle"))
        if prev_settle <= 0 and idx_i > 0:
            prev_settle = parse_float(shfe_history[idx_i - 1].get("settle")) or parse_float(shfe_history[idx_i - 1].get("close"))
        chg_pct = round((r["close"] - prev_settle) / prev_settle * 100.0, 2) if (prev_settle > 0 and r.get("close")) else None
        shfe_trend.append(
            {
                "date": r["date"],
                "open": r["open"],
                "high": r["high"],
                "low": r["low"],
                "close": r["close"],
                "settle": r["settle"],
                "chg_pct": chg_pct,
                "volume": r["fut_vol"],
                "hv": r.get("hv"),
                "iv": r.get("atm_iv"),
                "max_pain": r.get("max_pain"),
                "opt_oi": r.get("total_oi"),
                "opt_vol": r.get("total_vol"),
                "pcr": r.get("pcr"),
            }
        )

    def resolve_bar_chg_pct(bars_list: List[Dict[str, Any]], idx_i: int) -> Optional[float]:
        b = bars_list[idx_i]
        if b.get("chg_pct") is not None:
            return round(float(b["chg_pct"]), 2)
        if idx_i > 0:
            pc = parse_float(bars_list[idx_i - 1].get("close"))
            if pc > 0 and b.get("close"):
                return round((b["close"] - pc) / pc * 100.0, 2)
        return None

    etf518880_trend = []
    etf_start = max(0, len(etf518880_bars) - 150)
    for idx_i in range(etf_start, len(etf518880_bars)):
        b = etf518880_bars[idx_i]
        etf518880_trend.append(
            {
                "date": b["date"],
                "open": b["open"],
                "high": b["high"],
                "low": b["low"],
                "close": b["close"],
                "chg_pct": resolve_bar_chg_pct(etf518880_bars, idx_i),
                "volume": b["volume"],
                "hv": etf518880_hv_map.get(b["date"]),
            }
        )

    xau_trend = []
    xau_start = max(0, len(xau_bars) - 150)
    for idx_i in range(xau_start, len(xau_bars)):
        b = xau_bars[idx_i]
        xau_trend.append(
            {
                "date": b["date"],
                "open": b["open"],
                "high": b["high"],
                "low": b["low"],
                "close": b["close"],
                "chg_pct": resolve_bar_chg_pct(xau_bars, idx_i),
                "volume": 0,
                "hv": xau_hv_map.get(b["date"]),
            }
        )

    gc_trend = []
    gc_start = max(0, len(gc_bars) - 150)
    for idx_i in range(gc_start, len(gc_bars)):
        b = gc_bars[idx_i]
        d = b["date"]
        cr = cme_by_date.get(d) or {}
        gc_trend.append(
            {
                "date": d,
                "open": b["open"],
                "high": b["high"],
                "low": b["low"],
                "close": b["close"],
                "chg_pct": resolve_bar_chg_pct(gc_bars, idx_i),
                "volume": b["volume"],
                "hv": gc_hv_map.get(d),
                "max_pain": cr.get("max_pain"),
                "opt_oi": cr.get("total_oi"),
                "opt_vol": cr.get("total_vol"),
                "pcr": cr.get("pcr"),
            }
        )

    today_cn_str = now_cn.strftime("%Y-%m-%d")
    prev_dash_date = str(prev_dash.get("updated_at") or "")[:10]

    shfe_contracts_map = shfe_latest["contracts"] if shfe_latest else {}
    shfe_default_contract = (
        shfe_main_code
        if (shfe_main_code and shfe_main_code in shfe_contracts_map)
        else (shfe_latest["main_contract"] if shfe_latest else "")
    )
    shfe_main_short = re.sub(r"^au", "", shfe_default_contract, flags=re.I) if shfe_default_contract else ""
    cme_main_short = cme_main_code or (cme_data.get("default_contract") if isinstance(cme_data, dict) else "") or ""

    shfe_options_obj: Dict[str, Any] = {
        "as_of": shfe_latest["date"] if shfe_latest else "",
        "has_oi_change": True,
        "underlying_price": au0_price,
        "spot_price": autd_price,
        "default_contract": shfe_default_contract,
        "futures_main_contract": shfe_main_code or shfe_default_contract,
        "atm_iv": shfe_latest["main_atm_iv"] if shfe_latest else None,
        "hv_20d": shfe_history[-1].get("hv") if shfe_history else None,
        "total_call_oi": shfe_latest["total_call_oi"] if shfe_latest else 0,
        "total_put_oi": shfe_latest["total_put_oi"] if shfe_latest else 0,
        "total_oi": shfe_latest["total_oi"] if shfe_latest else 0,
        "total_vol": shfe_latest["total_vol"] if shfe_latest else 0,
        "pcr": shfe_latest["pcr"] if shfe_latest else 0.0,
        "contracts": shfe_contracts_map,
    }
    shfe_options_obj["updated_date"] = resolve_option_updated_date(
        shfe_options_obj, prev_dash.get("shfe_options"), today_cn_str, prev_dash_date
    )
    if cme_data is not None:
        cme_data["updated_date"] = resolve_option_updated_date(
            cme_data, prev_dash.get("cme_options"), today_cn_str, prev_dash_date
        )

    gc_quote = dict(sina.get("gc") or {"price": gc_price, "prev_close": gc_price, "change": 0.0, "change_pct": 0.0, "high": gc_price, "low": gc_price, "date": ""})
    if cme_main_short:
        gc_quote["main_contract"] = cme_main_short
    au0_quote = dict(sina.get("au0") or {"price": au0_price, "prev_settle": au0_price, "change": 0.0, "change_pct": 0.0, "high": au0_price, "low": au0_price, "date": ""})
    if shfe_main_short:
        au0_quote["main_contract"] = shfe_main_short

    dashboard = {
        "updated_at": now_cn.strftime("%Y-%m-%d %H:%M"),
        "updated_at_iso": now_cn.isoformat(),
        "quotes": {
            "xau": sina.get("xau") or {"price": xau_price, "prev_close": xau_price, "change": 0.0, "change_pct": 0.0, "high": xau_price, "low": xau_price, "date": ""},
            "gc": gc_quote,
            "intl_basis": round(gc_price - xau_price, 2),
            "au0": au0_quote,
            "autd": sina.get("autd") or {"price": autd_price, "prev_close": autd_price, "change": 0.0, "change_pct": 0.0, "high": autd_price, "low": autd_price, "date": ""},
            "cn_basis": round(au0_price - autd_price, 2),
            "usdcny": usdcny,
            "etf518880": sina.get("etf518880") or {
                "name": "黄金ETF 华安",
                "code": "518880",
                "price": etf518880_price,
                "prev_close": etf518880_price,
                "open": etf518880_price,
                "high": etf518880_price,
                "low": etf518880_price,
                "change": 0.0,
                "change_pct": 0.0,
                "date": "",
            },
        },
        "conversions": {
            "usdcny": usdcny,
            "troy_oz_to_gram": TROY_OZ_TO_GRAM,
            "shfe_to_518880": ratio_shfe_to_518880,
            "autd_to_518880": ratio_autd_to_518880,
        },
        "shfe_options": shfe_options_obj,
        "cme_options": cme_data,
        "trends": {
            "shfe": shfe_trend,
            "etf518880": etf518880_trend,
            "xau": xau_trend,
            "gc": gc_trend,
        },
    }

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    DASHBOARD_FILE.write_text(json.dumps(dashboard, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    size_kb = DASHBOARD_FILE.stat().st_size / 1024.0
    print(f"=== Done in {time.time() - t0:.1f}s -> {DASHBOARD_FILE} ({size_kb:.1f} KB) ===")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Gold Options & ETF Free Data Pipeline")
    parser.add_argument("--cme-days", type=int, default=4, help="Max CME API dates to fetch per run (default: 4)")
    parser.add_argument("--skip-cme-api", action="store_true", help="Skip live CME API and use local files/cache only")
    parser.add_argument("--refetch-cme-dates", type=str, default="", help="Comma-separated YYYY-MM-DD dates to force re-fetch from CME API")
    args = parser.parse_args()
    refetch = [x.strip() for x in args.refetch_cme_dates.split(",") if x.strip()]
    build_dashboard(cme_max_days=args.cme_days, skip_cme_api=args.skip_cme_api, cme_refetch_dates=refetch)
