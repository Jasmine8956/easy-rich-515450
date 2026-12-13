// indicators.mjs — 纯技术/评分逻辑，Node 与浏览器共用
export function sma(values, n) {
  if (values.length < n) return null;
  let sum = 0;
  for (let i = values.length - n; i < values.length; i++) sum += values[i];
  return sum / n;
}

export function rsi(closes, period = 14) {
  if (closes.length < period + 1) return null;
  let gains = 0, losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const chg = closes[i] - closes[i - 1];
    if (chg >= 0) gains += chg; else losses -= chg;
  }
  if (gains + losses === 0) return 50;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

export function bollinger(closes, period = 20, mult = 2) {
  if (closes.length < period) return null;
  const win = closes.slice(-period);
  const mid = win.reduce((a, b) => a + b, 0) / period;
  const variance = win.reduce((a, b) => a + (b - mid) ** 2, 0) / period;
  const sd = Math.sqrt(variance);
  return { upper: mid + mult * sd, mid, lower: mid - mult * sd };
}

// 百分位：当前值在序列中 >= 的比例（含自身），返回 0~100
export function percentileRank(value, series) {
  if (!series || series.length === 0) return null;
  let count = 0;
  for (const v of series) if (value >= v) count++;
  return (count / series.length) * 100;
}

// 24 个月 ≈ 504 个交易日
export const LOOKBACK = 504;
// 评分所需最少交易日 = 24 个月 + 21 日反转 + 10 日 SMA
export const SCORE_MIN_LEN = LOOKBACK + 21 + 10;

// 65/75 评分：严格按需求公式。
// closes：升序收盘价（最早在前）。divYields：与 closes 对齐的股息率序列(%)，可为 null（自动场景无历史分红）。
// 返回 { score, A, B, composite } 或 { insufficient: true, reason }
export function computeScore(closes, divYields) {
  if (closes.length < SCORE_MIN_LEN) {
    return { insufficient: true, reason: `K线不足（需 ${SCORE_MIN_LEN} 交易日，实际 ${closes.length}）` };
  }
  const hasDiv = Array.isArray(divYields) && divYields.length === closes.length &&
    divYields[divYields.length - 1] != null && !isNaN(divYields[divYields.length - 1]);
  if (!hasDiv) {
    return { insufficient: true, reason: '缺股息率数据' };
  }
  const W = LOOKBACK + 21; // 滚动窗口长度（24 个月 + 21 日）
  // 滚动分位：每个交易日 i（i≥21），在 [0..i] 窗口内计算合成值再分位
  const revPctAt = (i, win, winDiv) => {
    const curR = win[i] - win[i - 21];
    let cnt = 0;
    for (let j = 21; j <= i; j++) if (curR >= win[j] - win[j - 21]) cnt++;
    const bPct = (cnt / (i - 20)) * 100;
    // A：股息率在 [21..i] 的百分位（恒定股息率序列 → 100）
    const dvSoFar = winDiv.slice(21, i + 1);
    const aPct = percentileRank(winDiv[i], dvSoFar);
    if (aPct == null) return null;
    return (aPct + bPct) / 2;
  };
  // 合成值再取分位序列：对每个 i（滚动窗口 [i-W+1 .. i]）取分位
  const pctSeries = [];
  const winAll = closes.slice(-(W + 10));
  const divAll = divYields.slice(winAll.length);
  for (let i = W - 1; i < winAll.length; i++) {
    const start = Math.max(21, i - W + 1);
    const p = revPctAt(i, winAll, divAll);
    if (p == null) continue;
    // 在 [start..i] 的滚动合成值序列上取 p 的分位
    let c = 0;
    for (let j = start; j <= i; j++) {
      const pj = revPctAt(j, winAll, divAll);
      if (pj != null && p >= pj) c++;
    }
    const denom = i - start + 1;
    pctSeries.push((c / denom) * 100);
  }
  if (pctSeries.length < 10) {
    return { insufficient: true, reason: '分位序列不足 10 日（K线需 ≥24 个月）' };
  }
  // 当前 A/B/合成
  const cur = winAll[winAll.length - 1];
  const c21 = winAll[winAll.length - 1 - 21];
  const curRev = cur - c21;
  let cnt = 0;
  for (let j = 21; j < winAll.length; j++) if (curRev >= winAll[j] - winAll[j - 21]) cnt++;
  const B = (cnt / (winAll.length - 21)) * 100;
  const dvSoFar = divAll.slice(21);
  const A = percentileRank(divAll[divAll.length - 1], dvSoFar);
  if (A == null || B == null) return { insufficient: true, reason: '分位序列为空' };
  const composite = (A + B) / 2;
  // 10 日 SMA 平滑（对分位序列）
  const last10 = pctSeries.slice(-10);
  const score = Math.round(last10.reduce((a, b) => a + b, 0) / 10);
  return { score, A, B, composite, rawCompositePercentile: pctSeries[pctSeries.length - 1] };
}

export function gate(score) {
  if (score == null) return { state: 'unknown', label: '评分不可用' };
  if (score >= 75) return { state: 'open', label: '闸门开放 · 允许做 T' };
  if (score <= 65) return { state: 'closed', label: '闸门关闭 · 建议清仓 · 禁止买入' };
  return { state: 'middle', label: '中间区间 · 只允许止盈卖出' };
}

// BOLL+RSI 共振信号。返回 { signal, direction, basis }，signal: none|buy|sell
export function tradeSignal(price, ma200, boll, rsiVal, opts = {}) {
  const nearLower = price <= boll.lower * 1.01;
  const nearUpper = price >= boll.upper * 0.99;
  const longSide = price >= ma200;
  if (!longSide) {
    // 空头：优先反T，只滚动底仓。上轨+超买 → 反T卖出；下轨+超卖 → 反T低吸（仅滚动）
    if (nearUpper && rsiVal > 70) return { signal: 'sell', direction: '反T止盈', basis: '空头·BOLL上轨+RSI>70' };
    if (nearLower && rsiVal < 30) return { signal: 'buy', direction: '反T低吸(仅滚动)', basis: '空头·BOLL下轨+RSI<30' };
    return { signal: 'none', direction: '空头观望', basis: '无共振' };
  }
  // 多头
  if (nearLower && rsiVal < 30) return { signal: 'buy', direction: '低吸做T', basis: '多头·BOLL下轨+RSI<30' };
  if (nearUpper && rsiVal > 70) return { signal: 'sell', direction: '止盈卖出', basis: '多头·BOLL上轨+RSI>70' };
  return { signal: 'none', direction: '无共振信号', basis: 'BOLL/RSI 未共振' };
}

export function positionAdvice(signal, gateState) {
  if (gateState === 'closed')
    return '底仓：建议全部清仓。加仓：禁止。止盈：全部离场。';
  if (gateState === 'middle')
    return '底仓：维持，不新增。加仓：禁止。止盈：可卖出（比例 30%~50% 视仓位）。';
  if (gateState === 'open') {
    if (signal.signal === 'buy')
      return '底仓：维持。加仓：做T低吸 10%~20%。止盈：暂无。';
    if (signal.signal === 'sell')
      return '底仓：维持。加仓：暂缓。止盈：卖出做T仓 30%~50%。';
    return '底仓：维持。加仓：观望。止盈：暂无共振，不加仓不追卖。';
  }
  return '评分不可用：维持观望，不加仓、不新增操作，等待数据完整后再判断。';
}

// 移动均线序列：返回与 closes 等长数组，前 n-1 项为 null（基于除权后收盘价）
export function maSeries(closes, n) {
  return closes.map((_, i) => (i >= n - 1 ? sma(closes.slice(0, i + 1), n) : null));
}

// RSI 序列（Wilder 平滑）：返回与 closes 等长数组，前 period 项为 null
export function rsiSeries(closes, period = 14) {
  const n = closes.length;
  const out = new Array(n).fill(null);
  if (n <= period) return out;
  let avgGain = 0, avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const chg = closes[i] - closes[i - 1];
    if (chg > 0) avgGain += chg; else avgLoss -= chg;
  }
  avgGain /= period; avgLoss /= period;
  const calc = (g, l) => (l === 0 ? 100 : 100 - 100 / (1 + g / l));
  out[period] = calc(avgGain, avgLoss);
  for (let i = period + 1; i < n; i++) {
    const chg = closes[i] - closes[i - 1];
    const g = chg > 0 ? chg : 0;
    const l = chg < 0 ? -chg : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    out[i] = calc(avgGain, avgLoss);
  }
  return out;
}

// ---- 做T策略：MA250/120/60 趋势 + BOLL(20,2) + RSI(14)（超买80/超卖20）----
// 基础规则：只做T不换标的；底仓上限6成、机动T仓上限4成，总仓位不超100%；
// 单笔T仓亏损≥5.5%无条件离场；指标矛盾或量能极度萎缩 → 观望不开新仓。

// 趋势判断：基于最新收盘价相对 MA60/120/250 的位置
export function makeTTrend(closes, mas) {
  const p = closes[closes.length - 1];
  const last = (arr) => (arr && arr.length ? arr[arr.length - 1] : null);
  const ma60 = last(mas.ma60), ma120 = last(mas.ma120), ma250 = last(mas.ma250);
  if (p == null || ma250 == null) return null;
  if (p > ma60 && p > ma120 && p > ma250) return '多头';
  if (p < ma60 && p < ma120 && p < ma250) return '空头';
  return '震荡';
}

// 做T信号：加仓/减仓/观望。输出 { action, addPct, sellPct, tLow, tHigh, reason, watch }
// addPct/sellPct 为占总资金百分点（一成=10）；tLow/tHigh 为建议成交区间（基于 BOLL）。
export function makeTSignal(price, mas, boll, rsiVal, volRatio, tCost, stopPct = 0.055) {
  const out = { action: '观望', addPct: 0, sellPct: 0, tLow: null, tHigh: null, reason: '', watch: false };
  if (price == null || !boll || rsiVal == null) { out.reason = '指标数据不足（需 BOLL + RSI）'; out.watch = true; return out; }
  const last = (arr) => (arr && arr.length ? arr[arr.length - 1] : null);
  const ma60 = last(mas.ma60), ma120 = last(mas.ma120), ma250 = last(mas.ma250);

  // ① 5.5% 止损优先：单笔T仓亏损≥5.5% 无条件离场
  if (tCost != null && !isNaN(tCost) && tCost > 0 && price <= tCost * (1 - stopPct)) {
    out.action = '减仓'; out.sellPct = 10;
    out.tLow = price; out.tHigh = price;
    out.reason = '触发 5.5% 止损：T仓成本 ' + tCost.toFixed(3) + ' → 现价 ' + price.toFixed(3) + '（亏 ' + ((tCost - price) / tCost * 100).toFixed(1) + '%），无条件离场不扛单';
    return out;
  }
  // ② 矛盾信号 / 量能极度萎缩 → 观望
  const contrad = (rsiVal > 80 && ma250 != null && price < ma250) || (rsiVal < 20 && ma250 != null && price > ma250);
  if (contrad) { out.reason = '指标矛盾（RSI 与均线位置背离），不开新仓'; out.watch = true; return out; }
  if (volRatio != null && volRatio < 0.5) { out.reason = '成交量极度萎缩（当日量 ≈ 20日均量的 ' + Math.round(volRatio * 100) + '%），不开新仓'; out.watch = true; return out; }

  const belowAll = ma60 != null && ma120 != null && ma250 != null && price < ma60 && price < ma120 && price < ma250;
  const aboveAll = ma60 != null && ma120 != null && ma250 != null && price > ma60 && price > ma120 && price > ma250;
  const nearLower = price <= boll.lower * 1.01;
  const nearUpper = price >= boll.upper * 0.99;
  const bandSpan = (boll.upper > boll.lower) ? (price - boll.lower) / (boll.upper - boll.lower) : 0.5;

  // ③ 加仓（回踩下轨 + RSI 阈值 + 三均线下方）
  if (nearLower && rsiVal < 45 && belowAll) {
    out.action = '加仓'; out.addPct = 30;
    out.tLow = boll.lower; out.tHigh = price;
    out.reason = 'BOLL下轨共振 + RSI ' + rsiVal.toFixed(0) + '<45 + 价格跌破 60/120/250 三线 → 加三成机动仓';
    return out;
  }
  if (nearLower && rsiVal < 50 && belowAll) {
    out.action = '加仓'; out.addPct = 10;
    out.tLow = boll.lower; out.tHigh = price;
    out.reason = 'BOLL下轨共振 + RSI ' + rsiVal.toFixed(0) + '<50 + 价格跌破 60/120/250 三线 → 加一成机动仓';
    return out;
  }
  // ④ 止盈减仓（上轨~中轨 + RSI 阈值 + 三均线上方）
  if (aboveAll) {
    if (nearUpper && rsiVal > 60 && bandSpan >= 0.75) {
      out.action = '减仓'; out.sellPct = 30; out.tLow = price; out.tHigh = boll.upper;
      out.reason = '接近BOLL上轨 + RSI ' + rsiVal.toFixed(0) + '>60 逼近70 + 站上三线 → 减三成机动仓';
      return out;
    }
    if (bandSpan >= 0.5 && rsiVal > 60) {
      out.action = '减仓'; out.sellPct = 20; out.tLow = boll.mid; out.tHigh = price;
      out.reason = 'BOLL中上区 + RSI ' + rsiVal.toFixed(0) + '>60 + 站上三线 → 减二成机动仓';
      return out;
    }
    if (bandSpan >= 0.5 && rsiVal > 55) {
      out.action = '减仓'; out.sellPct = 10; out.tLow = boll.mid; out.tHigh = price;
      out.reason = 'BOLL上轨~中轨间 + RSI ' + rsiVal.toFixed(0) + '>55 + 站上三线 → 减一成机动仓';
      return out;
    }
  }
  // ⑤ 远离下轨 + RSI>50 + 均线上方 → 不新开加仓
  if (aboveAll && !nearUpper && rsiVal > 50) { out.reason = '远离BOLL下轨 + RSI ' + rsiVal.toFixed(0) + '>50 + 站上三线，不新开加仓'; return out; }
  out.reason = '无共振条件满足（当前 RSI ' + rsiVal.toFixed(0) + '，BOLL 位置 ' + (bandSpan * 100).toFixed(0) + '%）';
  return out;
}

// 底仓建议（叠加 65/75 闸门）：返回 { basePct, tPct, note }
export function makeTSuggest(sig, gateState) {
  const out = { basePct: 40, tPct: sig.action === '加仓' ? sig.addPct : (sig.action === '减仓' ? -sig.sellPct : 0), note: '' };
  if (gateState === 'closed') { out.basePct = 0; out.note = '闸门关闭：建议底仓清仓，禁止新开 T 仓'; return out; }
  if (gateState === 'middle') { out.basePct = Math.min(out.basePct, 40); out.note = '中间区间：底仓上限 4 成，只允许止盈'; return out; }
  if (gateState === 'open') { out.note = '闸门开放：允许做 T，底仓上限 6 成'; return out; }
  out.note = '评分不可用：默认底仓 4 成，机动仓随信号';
  return out;
}