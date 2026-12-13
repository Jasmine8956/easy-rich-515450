"""
day_dividend_yield.py — 日频 TTM 股息率推算（GitHub Actions 兼容版）
====================================================================
输出文件（写到脚本所在目录，GitHub Actions 与本地通用）：
  - dividend_yield_kline.json  日频 TTM 股息率序列（JSON）
  - dividend_yield_rss.xml     同内容包成 RSS 2.0 桥接

取数来源（按优先级，多源兜底）：
  a) 本地缓存 kline_cache.json（同目录），若存在且新鲜（< CACHE_MAX_AGE_DAYS 天）直接用
  b) 东财 push2his（fqt=0 不复权）
  c) 腾讯 web.ifzq.gtimg.cn（不复权 day）
  d) 新浪 money.finance.sina.com.cn（默认不复权）
  e) 全部失败 → 用旧缓存（哪怕过期）兜底，仍无则报错退出

口径：
  TTM 股息率(d) = Σ(除息日落在 (d-365天, d] 内的每份现金分红) / close(d) × 100
  分红历史 DIVIDEND_EVENTS 手动维护（南方基金 515450 公告）。

运行：
  本地：python day_dividend_yield.py
  GitHub Actions：python day_dividend_yield.py   （自动写当前目录，无需 --out）

  可选：python day_dividend_yield.py --seed klines.json  （把已有 K 线灌进缓存）
"""
import json
import os
import sys
import time
import urllib.request
from datetime import datetime, timezone, timedelta

# ------------------------------------------------------------------
# 路径：脚本所在目录（GitHub Actions 与本地通用，不再写死 Windows 盘符）
# ------------------------------------------------------------------
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
JSON_PATH = os.path.join(BASE_DIR, "dividend_yield_kline.json")
RSS_PATH = os.path.join(BASE_DIR, "dividend_yield_rss.xml")
CACHE_PATH = os.path.join(BASE_DIR, "kline_cache.json")

SECID = "1.515450"
SYM = "sh515450"            # 腾讯/新浪用
LMT = 800                  # 交易日上限
CACHE_MAX_AGE_DAYS = 3     # 缓存有效期（天）
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}

# ------------------------------------------------------------------
# 分红事件（手动维护；数据源：南方基金 515450 分红实施公告）
#   ex_date    除息日（YYYY-MM-DD）
#   per_share  每份现金分红（元/份；公告"每10份派X元"需 ÷10）
# ------------------------------------------------------------------
DIVIDEND_EVENTS = [
    {"ex_date": "2026-11-10", "per_share": 0.025, "note": "2026-11-09 权益登记，10派0.25元"},
    {"ex_date": "2026-09-09",  "per_share": 0.015, "note": "2026-09-08 权益登记，10派0.15元"},
    {"ex_date": "2026-07-15",  "per_share": 0.010, "note": "2026-07-14 权益登记，10派0.10元"},
    {"ex_date": "2025-12-15",  "per_share": 0.030, "note": "2025-12-12 权益登记，10派0.30元"},
    {"ex_date": "2025-07-15",  "per_share": 0.045, "note": "2025-07-14 权益登记，10派0.45元"},
    {"ex_date": "2024-12-17",  "per_share": 0.055, "note": "2024-12-16 权益登记，10派0.55元"},
    {"ex_date": "2024-07-22",  "per_share": 0.050, "note": "2024-07-19 权益登记，10派0.50元"},
    {"ex_date": "2023-12-18",  "per_share": 0.140, "note": "2023-12-15 权益登记，10派1.40元"},
    {"ex_date": "2022-12-12",  "per_share": 0.050, "note": "10派0.50元"},
    {"ex_date": "2021-11-15",  "per_share": 0.060, "note": "10派0.60元"},
]

GAP_THRESHOLD = 0.15  # 除息跳空阈值（%）
GITHUB_LINK = "https://github.com/Jasmine8956/easy-rich-515450/"


# ===================== 缓存 =====================
def load_cache(strict=True):
    """读本地 K 线缓存。strict=True 时过期返回 None；strict=False 时过期也返回（最后兜底）。"""
    if not os.path.exists(CACHE_PATH):
        return None
    try:
        with open(CACHE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data.get("klines"), list) or not data["klines"]:
            return None
        age_days = (time.time() - data.get("fetched_at_epoch", 0)) / 86400
        if strict and age_days > CACHE_MAX_AGE_DAYS:
            print(f"  缓存过期（{age_days:.1f} 天），尝试在线拉取")
            return None
        print(f"  使用本地缓存（{len(data['klines'])} 根，{age_days:.1f} 天前）")
        return data["klines"]
    except Exception as e:
        print(f"  缓存读取失败：{e}")
        return None


def save_cache(klines):
    with open(CACHE_PATH, "w", encoding="utf-8") as f:
        json.dump({"fetched_at_epoch": time.time(), "klines": klines}, f, ensure_ascii=False)
    print(f"  缓存已写入 {CACHE_PATH}")


# ===================== 在线多源（东财→腾讯→新浪，均 fqt=0 不复权）=====================
def _http_get(url, headers=None, timeout=30):
    h = dict(UA)
    if headers:
        h.update(headers)
    req = urllib.request.Request(url, headers=h)
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.read().decode("utf-8")


def fetch_eastmoney():
    """东财 push2his fqt=0（含镜像容灾）。"""
    hosts = ["push2his.eastmoney.com", "88.push2his.eastmoney.com", "17.push2his.eastmoney.com"]
    last = None
    for host in hosts:
        try:
            url = (f"https://{host}/api/qt/stock/kline/get?secid={SECID}"
                   f"&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58"
                   f"&klt=101&fqt=0&end=20500101&lmt={LMT}")
            data = json.loads(_http_get(url))
            lines = data.get("data", {}).get("klines", [])
            if not lines:
                raise RuntimeError("东财 K 线为空")
            out = []
            for line in lines:
                p = line.split(",")
                out.append({"date": p[0], "open": float(p[1]), "close": float(p[2]),
                            "high": float(p[3]), "low": float(p[4]), "volume": float(p[5])})
            print(f"  东财 {host} 成功，{len(out)} 根")
            return out
        except Exception as e:
            last = e
            print(f"  东财 {host} 失败：{e}")
    raise RuntimeError(f"东财全部镜像失败：{last}")


def fetch_tencent():
    """腾讯 web.ifzq.gtimg.cn 不复权 day（单次上限 640 根）。"""
    count = min(LMT, 640)
    url = f"https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param={SYM},day,, ,{count},"
    data = json.loads(_http_get(url))
    arr = data.get("data", {}).get(SYM, {}).get("day") or []
    if not arr:
        raise RuntimeError("腾讯 K 线为空")
    out = []
    for r in arr:
        out.append({"date": r[0], "open": float(r[1]), "close": float(r[2]),
                    "high": float(r[3]), "low": float(r[4]), "volume": float(r[5])})
    out = [k for k in out if k["date"] and k["close"] > 0]
    print(f"  腾讯成功，{len(out)} 根")
    return out


def fetch_sina():
    """新浪 money.finance.sina.com.cn（默认不复权，datalen 上限 1023）。"""
    count = min(LMT, 1023)
    url = (f"https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/"
           f"CN_MarketData.getKLineData?symbol={SYM}&scale=240&ma=no&datalen={count}")
    data = json.loads(_http_get(url, headers={"Referer": "https://finance.sina.com.cn"}))
    if not isinstance(data, list) or not data:
        raise RuntimeError("新浪 K 线为空")
    out = []
    for r in data:
        out.append({"date": r["day"], "open": float(r["open"]), "close": float(r["close"]),
                    "high": float(r["high"]), "low": float(r["low"]), "volume": float(r["volume"])})
    out = [k for k in out if k["date"] and k["close"] > 0]
    print(f"  新浪成功，{len(out)} 根")
    return out


def get_klines():
    """缓存 → 东财 → 腾讯 → 新浪 → 旧缓存兜底。返回升序 K 线数组。"""
    # a) 新鲜缓存
    k = load_cache(strict=True)
    if k:
        return k
    # b/c/d) 在线多源
    for name, fn in [("东财", fetch_eastmoney), ("腾讯", fetch_tencent), ("新浪", fetch_sina)]:
        try:
            k = fn()
            if k:
                save_cache(k)
                return k
        except Exception as e:
            print(f"  {name} 源失败：{e}")
    # e) 旧缓存兜底（哪怕过期）
    k = load_cache(strict=False)
    if k:
        print("  在线全部失败，使用过期缓存兜底")
        return k
    raise RuntimeError("K 线所有来源均失败且无缓存，无法计算 TTM 股息率")


# ===================== TTM 计算 =====================
def days_since(a, b):
    """a、b 为 'YYYY-MM-DD'，返回 a 距 b 的天数（b - a）。"""
    da = datetime.strptime(a, "%Y-%m-%d")
    db = datetime.strptime(b, "%Y-%m-%d")
    return (db - da).days


def compute_ttm_series(klines, events, lookback_days=365):
    ex_set = {e["ex_date"] for e in events}
    series = []
    for i, k in enumerate(klines):
        d = k["date"]
        ttm = 0.0
        for e in events:
            dd = days_since(e["ex_date"], d)
            if 0 <= dd <= lookback_days:
                ttm += e["per_share"]
        div_yield = (ttm / k["close"] * 100) if k["close"] > 0 else 0.0
        gap = 0.0
        if i > 0 and klines[i - 1]["close"] > 0:
            gap = max(0.0, (klines[i - 1]["close"] - k["close"]) / klines[i - 1]["close"] * 100)
        series.append({
            "date": d,
            "close": k["close"],
            "ttm_div_yield_pct": round(div_yield, 4),
            "is_ex_day": d in ex_set,
            "gap_pct": round(gap, 4) if gap >= GAP_THRESHOLD else 0.0,
        })
    return series


# ===================== 输出 =====================
def write_json(events, kline_count, series):
    payload = {
        "secid": SECID,
        "name": "红利低波50ETF南方(515450)",
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "kline_count": kline_count,
        "dividend_events": events,
        "ttm_div_yield_series": series,
        "latest": series[-1] if series else None,
    }
    with open(JSON_PATH, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)
    print(f"[ok] JSON 写入 {JSON_PATH}（序列 {len(series)} 条）")


def write_rss(events, series):
    now = datetime.now(timezone.utc).strftime("%a, %d %b %Y %H:%M:%S +0000")
    ex_days = [s for s in series if s["is_ex_day"]]
    items = []
    if series:
        last = series[-1]
        items.append(f"""    <item>
      <title>515450 最新 TTM 股息率 {last['ttm_div_yield_pct']:.2f}%（{last['date']}）</title>
      <link>{GITHUB_LINK}</link>
      <guid>{GITHUB_LINK}#latest-{last['date']}</guid>
      <pubDate>{now}</pubDate>
      <description>当日 TTM 股息率 {last['ttm_div_yield_pct']:.2f}%，当日 close {last['close']:.4f}。</description>
    </item>""")
    for s in ex_days[-10:]:
        ev = next((e for e in events if e["ex_date"] == s["date"]), None)
        desc = f"除息日 {s['date']}" + (f"，每份分红 {ev['per_share']:.4f} 元" if ev else "")
        items.append(f"""    <item>
      <title>515450 除息日 {s['date']}（TTM 股息率 {s['ttm_div_yield_pct']:.2f}%）</title>
      <link>{GITHUB_LINK}</link>
      <guid>{GITHUB_LINK}#ex-{s['date']}</guid>
      <pubDate>{now}</pubDate>
      <description>{desc}。当日 TTM 股息率 {s['ttm_div_yield_pct']:.2f}%。</description>
    </item>""")
    rss = f"""<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>515450 红利低波50ETF 日频 TTM 股息率</title>
    <link>{GITHUB_LINK}</link>
    <description>由 day_dividend_yield.py 每日生成；不复权 K 线 + 分红事件 TTM 推算</description>
    <lastBuildDate>{now}</lastBuildDate>
{chr(10).join(items)}
  </channel>
</rss>
"""
    with open(RSS_PATH, "w", encoding="utf-8") as f:
        f.write(rss)
    print(f"[ok] RSS 写入 {RSS_PATH}（最新 TTM {series[-1]['ttm_div_yield_pct']:.2f}%，除息事件 {len(ex_days)} 条）")


def main():
    if len(sys.argv) >= 3 and sys.argv[1] == "--seed":
        with open(sys.argv[2], "r", encoding="utf-8") as f:
            save_cache(json.load(f))

    klines = get_klines()
    klines.sort(key=lambda x: x["date"])
    print(f"  K 线 {len(klines)} 根，范围 {klines[0]['date']} ~ {klines[-1]['date']}")

    series = compute_ttm_series(klines, DIVIDEND_EVENTS, lookback_days=365)
    latest = series[-1]
    ex_days = [s for s in series if s["is_ex_day"]]
    print(f"  最新一日（{latest['date']}）TTM 股息率 = {latest['ttm_div_yield_pct']:.2f}%")
    print(f"  区间内检测到 {len(ex_days)} 个除息日")

    write_json(DIVIDEND_EVENTS, len(klines), series)
    write_rss(DIVIDEND_EVENTS, series)
    print("done.")


if __name__ == "__main__":
    main()
