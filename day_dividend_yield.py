"""
day_dividend_yield.py — 日频股息率推算脚本（修订版）
====================================================
输出文件（写到 D:\\Agens\\easy rich\\）：
  - dividend_yield_kline.json  日频 TTM 股息率序列（JSON）
  - dividend_yield_rss.xml     同内容包成 RSS 2.0 桥接（给 RSS 阅读器/桥接器订阅）

口径：
  1) 不复权日 K 线（fqt=0）→ 东财 1.515450
  2) TTM 股息率(d) = Σ(除息日在 [d-12M, d] 内且已落袋的每份现金分红) / close(d) × 100
  3) 除息日标记：当日 close 相对前一日 close 的跌幅 ≥ 0.15% 视为"疑似除息跳空"，
     作为 gap_pct 字段附在序列里，便于工具端画"除息事件"竖线。
  4) 分红历史需手动维护 DIVIDEND_EVENTS（南方基金 515450 公告）。
     若公告没拿到，可先填 0 值跑通流程，后续补数据。

数据来源（按优先级）：
  a) 本地缓存 kline_cache.json（同目录），如果存在且新鲜（< 3 天），直接用
  b) 东财网络拉取（fqt=0），成功后写回缓存
  c) 都失败 → 报错退出

运行：python day_dividend_yield.py  （需要 Python 3 + 网络）
"""
import json
import os
import sys
import time
import urllib.request
from datetime import datetime, timezone

OUT_DIR = r"D:\Agens\easy rich"
JSON_PATH = os.path.join(OUT_DIR, "dividend_yield_kline.json")
RSS_PATH = os.path.join(OUT_DIR, "dividend_yield_rss.xml")
CACHE_PATH = os.path.join(OUT_DIR, "kline_cache.json")  # 本地 K 线缓存

SECID = "1.515450"
LMT = 800  # 交易日上限
CACHE_MAX_AGE_DAYS = 3  # 缓存有效期（天）

# ------------------------------------------------------------------
# 分红事件（手动维护；数据源：南方基金 515450 分红实施公告）
# 字段说明：
#   ex_date        除息日（YYYY-MM-DD）
#   per_share      每份现金分红（元/份）
#   note           备注
# ------------------------------------------------------------------
# 515450（南方标普中国A股大盘红利低波50ETF）2020-01-17 成立，自 2021 年起每年分红 1-2 次。
# 以下为南方基金实际分红公告数据（除息日 / 每份现金分红，单位：元/份）。
# 数据来源：同花顺基金 F10、中财网、易天富基金网、南方基金公告（多源交叉核对）。
# 注意：per_share 是"每 1 份"分红金额（公告里常以"每 10 份派 X 元"表述，需 ÷10）。
DIVIDEND_EVENTS = [
    # —— 2026 年度（3 次）——
    {"ex_date": "2026-11-10", "per_share": 0.025, "note": "2026-11-09 权益登记，10派0.25元"},
    {"ex_date": "2026-09-09",  "per_share": 0.015, "note": "2026-09-08 权益登记，10派0.15元"},
    {"ex_date": "2026-07-15",  "per_share": 0.010, "note": "2026-07-14 权益登记，10派0.10元"},
    # —— 2025 年度（2 次）——
    {"ex_date": "2025-12-15",  "per_share": 0.030, "note": "2025-12-12 权益登记，10派0.30元"},
    {"ex_date": "2025-07-15",  "per_share": 0.045, "note": "2025-07-14 权益登记，10派0.45元"},
    # —— 2024 年度（2 次）——
    {"ex_date": "2024-12-17",  "per_share": 0.055, "note": "2024-12-16 权益登记，10派0.55元"},
    {"ex_date": "2024-07-22",  "per_share": 0.050, "note": "2024-07-19 权益登记，10派0.50元"},
    # —— 2023 年度（1 次）——
    {"ex_date": "2023-12-18",  "per_share": 0.140, "note": "2023-12-15 权益登记，10派1.40元"},
    # —— 2022 年度（1 次）——
    {"ex_date": "2022-12-12",  "per_share": 0.050, "note": "10派0.50元"},
    # —— 2021 年度（1 次）——
    {"ex_date": "2021-11-15",  "per_share": 0.060, "note": "10派0.60元"},
]

GAP_THRESHOLD = 0.15  # 除息跳空阈值（%）


def load_cache():
    """读本地 K 线缓存，返回 [{date,close,open,high,low,volume}] 或 None。"""
    if not os.path.exists(CACHE_PATH):
        return None
    try:
        with open(CACHE_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data.get("klines"), list) or not data["klines"]:
            return None
        age_days = (time.time() - data.get("fetched_at_epoch", 0)) / 86400
        if age_days > CACHE_MAX_AGE_DAYS:
            print(f"  缓存过期（{age_days:.1f} 天），将尝试重新拉取")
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


def fetch_kline_fqt0():
    """拉取东财 1.515450 不复权日 K 线（fqt=0），返回升序数组。"""
    url = (
        f"https://push2his.eastmoney.com/api/qt/stock/kline/get?secid={SECID}"
        f"&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58"
        f"&klt=101&fqt=0&end=20500101&lmt={LMT}"
    )
    headers = {"User-Agent": "Mozilla/5.0"}
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=30) as res:
                data = json.loads(res.read().decode("utf-8"))
            lines = data.get("data", {}).get("klines", [])
            if not lines:
                raise RuntimeError("东财 K 线接口返回为空")
            out = []
            for line in lines:
                p = line.split(",")
                out.append({
                    "date": p[0],
                    "open": float(p[1]),
                    "close": float(p[2]),
                    "high": float(p[3]),
                    "low": float(p[4]),
                    "volume": float(p[5]),
                })
            return out
        except Exception as e:
            print(f"  第 {attempt+1} 次拉取失败: {e}")
            if attempt < 2:
                time.sleep(2)
    return None


def get_klines():
    """获取 K 线（优先缓存，其次网络）。"""
    cached = load_cache()
    if cached:
        return cached
    print("→ 拉取不复权日 K 线（fqt=0）…")
    klines = fetch_kline_fqt0()
    if klines:
        save_cache(klines)
        return klines
    raise RuntimeError("东财 K 线 3 次重试后仍失败，且无可用缓存")


def days_since(d_iso, ref_iso):
    """d_iso 距 ref_iso 的自然日天数（正数 = 更早）。"""
    a = datetime.fromisoformat(d_iso)
    b = datetime.fromisoformat(ref_iso)
    return (b - a).days


def compute_ttm_series(klines, events, lookback_days=365):
    """
    逐日 TTM 股息率：
      ttm_yield(d) = Σ(per_share of events where d-365 ≤ ex_date ≤ d) / close(d) × 100
    同时标注：
      is_ex_day(d)  当日是否为已知除息日
      gap_pct(d)   相对前一日 close 的跌幅（仅向下计，用于画除息竖线）
    返回 [{date, close, ttm_div_yield_pct, is_ex_day, gap_pct}]
    """
    ex_set = {e["ex_date"] for e in events}
    out = []
    for i, k in enumerate(klines):
        d = k["date"]
        ttm = 0.0
        for e in events:
            dd = days_since(e["ex_date"], d)
            if 0 <= dd <= lookback_days:
                ttm += e["per_share"]
        div_yield = (ttm / k["close"] * 100) if k["close"] > 0 else 0.0
        gap = 0.0
        if i > 0:
            prev = klines[i - 1]["close"]
            if prev > 0:
                gap = max(0.0, (prev - k["close"]) / prev * 100)
        out.append({
            "date": d,
            "close": k["close"],
            "ttm_div_yield_pct": round(div_yield, 4),
            "is_ex_day": d in ex_set,
            "gap_pct": round(gap, 4) if gap >= GAP_THRESHOLD else 0.0,
        })
    return out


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
    print(f"[ok] JSON 写入 {JSON_PATH}  (序列 {len(series)} 条)")


def write_rss(events, series):
    """RSS 2.0：每个"除息事件日"作为一条 item；再附一条"最新值"item。"""
    now = datetime.now(timezone.utc).strftime("%a, %d %b %Y %H:%M:%S +0000")
    ex_days = [s for s in series if s["is_ex_day"]]
    items = []
    if series:
        last = series[-1]
        items.append(f"""    <item>
      <title>515450 最新 TTM 股息率 {last['ttm_div_yield_pct']:.2f}%（{last['date']}）</title>
      <link>https://github.com/yourname/easy-rich-dividend-lowvol/</link>
      <guid>https://github.com/yourname/easy-rich-dividend-lowvol/#latest-{last['date']}</guid>
      <pubDate>{now}</pubDate>
      <description>当日 TTM 股息率 {last['ttm_div_yield_pct']:.2f}%，当日 close {last['close']:.4f}。</description>
    </item>""")
    for s in ex_days[-10:]:
        ev = next((e for e in events if e["ex_date"] == s["date"]), None)
        desc = f"除息日 {s['date']}" + (f"，每份分红 {ev['per_share']:.4f} 元" if ev else "")
        items.append(f"""    <item>
      <title>515450 除息日 {s['date']}（TTM 股息率 {s['ttm_div_yield_pct']:.2f}%）</title>
      <link>https://github.com/yourname/easy-rich-dividend-lowvol/</link>
      <guid>https://github.com/yourname/easy-rich-dividend-lowvol/#ex-{s['date']}</guid>
      <pubDate>{now}</pubDate>
      <description>{desc}。当日 TTM 股息率 {s['ttm_div_yield_pct']:.2f}%。</description>
    </item>""")
    rss = f"""<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>515450 红利低波50ETF 日频 TTM 股息率</title>
    <link>https://github.com/yourname/easy-rich-dividend-lowvol/</link>
    <description>由 day_dividend_yield.py 每日生成；不复权 K 线 + 分红事件 TTM 推算</description>
    <lastBuildDate>{now}</lastBuildDate>
{chr(10).join(items)}
  </channel>
</rss>
"""
    with open(RSS_PATH, "w", encoding="utf-8") as f:
        f.write(rss)
    print(f"[ok] RSS XML 写入 {RSS_PATH}  (最新 TTM 股息率 {series[-1]['ttm_div_yield_pct']:.2f}%，除息事件 {len(ex_days)} 条)")


def main():
    # 如果传了 --seed <file.json>，把该文件里的 klines 写进缓存再跑
    if len(sys.argv) >= 3 and sys.argv[1] == "--seed":
        with open(sys.argv[2], "r", encoding="utf-8") as f:
            seed = json.load(f)
        save_cache(seed)

    klines = get_klines()
    print(f"  K 线 {len(klines)} 根，范围 {klines[0]['date']} ~ {klines[-1]['date']}")

    series = compute_ttm_series(klines, DIVIDEND_EVENTS, lookback_days=365)

    latest = series[-1]
    print(f"  最新一日（{latest['date']}）TTM 股息率 = {latest['ttm_div_yield_pct']:.2f}%")
    ex_days = [s for s in series if s["is_ex_day"]]
    print(f"  区间内检测到 {len(ex_days)} 个除息日")

    write_json(DIVIDEND_EVENTS, len(klines), series)
    write_rss(DIVIDEND_EVENTS, series)
    print("done.")


if __name__ == "__main__":
    main()
