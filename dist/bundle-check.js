// ===== 模块 indicators.mjs =====
function __m0() {
// indicators.mjs — 纯技术/评分逻辑，Node 与浏览器共用
function sma(values, n) {
  if (values.length < n) return null;
  let sum = 0;
  for (let i = values.length - n; i < values.length; i++) sum += values[i];
  return sum / n;
}

function rsi(closes, period = 14) {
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

function bollinger(closes, period = 20, mult = 2) {
  if (closes.length < period) return null;
  const win = closes.slice(-period);
  const mid = win.reduce((a, b) => a + b, 0) / period;
  const variance = win.reduce((a, b) => a + (b - mid) ** 2, 0) / period;
  const sd = Math.sqrt(variance);
  return { upper: mid + mult * sd, mid, lower: mid - mult * sd };
}

// 百分位：当前值在序列中 >= 的比例（含自身），返回 0~100
function percentileRank(value, series) {
  if (!series || series.length === 0) return null;
  let count = 0;
  for (const v of series) if (value >= v) count++;
  return (count / series.length) * 100;
}

// 24 个月 ≈ 504 个交易日
const LOOKBACK = 504;
// 评分所需最少交易日 = 24 个月 + 21 日反转 + 10 日 SMA
const SCORE_MIN_LEN = LOOKBACK + 21 + 10;

// 65/75 评分：严格按需求公式。
// closes：升序收盘价（最早在前）。divYields：与 closes 对齐的股息率序列(%)，可为 null（自动场景无历史分红）。
// 返回 { score, A, B, composite } 或 { insufficient: true, reason }
function computeScore(closes, divYields) {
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

function gate(score) {
  if (score == null) return { state: 'unknown', label: '评分不可用' };
  if (score >= 75) return { state: 'open', label: '闸门开放 · 允许做 T' };
  if (score <= 65) return { state: 'closed', label: '闸门关闭 · 建议清仓 · 禁止买入' };
  return { state: 'middle', label: '中间区间 · 只允许止盈卖出' };
}

// BOLL+RSI 共振信号。返回 { signal, direction, basis }，signal: none|buy|sell
function tradeSignal(price, ma200, boll, rsiVal, opts = {}) {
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

function positionAdvice(signal, gateState) {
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
function maSeries(closes, n) {
  return closes.map((_, i) => (i >= n - 1 ? sma(closes.slice(0, i + 1), n) : null));
}

// RSI 序列（Wilder 平滑）：返回与 closes 等长数组，前 period 项为 null
function rsiSeries(closes, period = 14) {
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
function makeTTrend(closes, mas) {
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
function makeTSignal(price, mas, boll, rsiVal, volRatio, tCost, stopPct = 0.055) {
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
function makeTSuggest(sig, gateState) {
  const out = { basePct: 40, tPct: sig.action === '加仓' ? sig.addPct : (sig.action === '减仓' ? -sig.sellPct : 0), note: '' };
  if (gateState === 'closed') { out.basePct = 0; out.note = '闸门关闭：建议底仓清仓，禁止新开 T 仓'; return out; }
  if (gateState === 'middle') { out.basePct = Math.min(out.basePct, 40); out.note = '中间区间：底仓上限 4 成，只允许止盈'; return out; }
  if (gateState === 'open') { out.note = '闸门开放：允许做 T，底仓上限 6 成'; return out; }
  out.note = '评分不可用：默认底仓 4 成，机动仓随信号';
  return out;
}
return { sma, rsi, bollinger, maSeries, rsiSeries, percentileRank, LOOKBACK, SCORE_MIN_LEN, computeScore, gate, tradeSignal, positionAdvice, makeTTrend, makeTSignal, makeTSuggest };
}
const { sma, rsi, bollinger, maSeries, rsiSeries, percentileRank, LOOKBACK, SCORE_MIN_LEN, computeScore, gate, tradeSignal, positionAdvice, makeTTrend, makeTSignal, makeTSuggest } = __m0();
// ===== 模块 data.mjs =====
function __m1() {
// data.mjs — 行情获取（自动模式）。纯逻辑部分（解析K线、百分位等）在 indicators.mjs。
// K 线多数据源依次尝试：东财 push2his → 腾讯 web.ifzq.gtimg.cn → 新浪 money.finance.sina.com.cn → 本地 klines.json（离线兜底）。
// 任一在线源失败/被墙/限流时自动切到下一个；全部失败才回退到同目录的 klines.json（file:// 也支持）。
// 复权口径：东财 fqt=1 / 腾讯 qfq / 新浪默认不复权——前两者前复权，新浪为原始价。多源混用时以"能取到即返回"为原则，同一会话内只用单一源。

let localKlines = null;
async function loadLocalKlines() {
  if (localKlines) return localKlines;
  // 打包时内联的 klines.json 永远优先（零网络、零 fetch，file:// 也能跑）
  const embedded = window.__EMBEDDED_KLINES__;
  if (embedded && Array.isArray(embedded) && embedded.length > 0) {
    localKlines = embedded.map((k) => ({ date: k.date, open: +k.open, close: +k.close, high: +k.high, low: +k.low, volume: +k.volume }));
    window.__klineSource = '内置数据（离线）';
    return localKlines;
  }
  const res = await fetch('klines.json', { cache: 'no-store' });
  if (!res.ok) throw new Error('本地 klines.json HTTP ' + res.status);
  const obj = await res.json();
  const arr = Array.isArray(obj.klines) ? obj.klines : (Array.isArray(obj) ? obj : []);
  if (arr.length === 0) throw new Error('klines.json 数据为空');
  localKlines = arr.map((k) => ({ date: k.date, open: +k.open, close: +k.close, high: +k.high, low: +k.low, volume: +k.volume }));
  window.__klineSource = '本地 klines.json（离线兜底）';
  return localKlines;
}

function secidToSina(code) {
  // '1.515450' -> 'sh515450'；'0.159915' -> 'sz159915'
  const [m, n] = code.split('.');
  return (m === '1' ? 'sh' : 'sz') + n;
}
function secidToTencent(code) {
  // '1.515450' -> 'sh515450'
  const [m, n] = code.split('.');
  return (m === '1' ? 'sh' : 'sz') + n;
}

// ---------- 东财（首选，含多个镜像域名容灾）----------
const EM_HOSTS = ['push2his.eastmoney.com', '88.push2his.eastmoney.com', '17.push2his.eastmoney.com'];
async function fetchKlineEastMoney(secid, lmt) {
  let lastErr = null;
  for (const host of EM_HOSTS) {
    try {
      const url = `https://${host}/api/qt/stock/kline/get?secid=${secid}`
        + `&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58&klt=101&fqt=1&end=20500101&lmt=${lmt}`;
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!res.ok) throw new Error('K线接口 HTTP ' + res.status);
      const json = await res.json();
      const klines = json?.data?.klines;
      if (!Array.isArray(klines) || klines.length === 0) throw new Error('K线数据为空');
      return klines.map((line) => {
        const p = line.split(',');
        return { date: p[0], open: +p[1], close: +p[2], high: +p[3], low: +p[4], volume: +p[5] };
      });
    } catch (e) { lastErr = e; }
  }
  throw new Error('东财全部镜像失败：' + (lastErr?.message || lastErr));
}

// ---------- 腾讯（备用 1）----------
async function fetchKlineTencent(secid, lmt) {
  const sym = secidToTencent(secid);
  // 参数：symbol,day,start,end,count,qfq。start/end 留空=取最近 count 个交易日。
  const count = Math.min(lmt, 640); // 腾讯单次最多 640 根
  const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${sym},day,, ,${count},qfq`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error('K线接口 HTTP ' + res.status);
  const json = await res.json();
  const arr = json?.data?.[sym]?.qfqday || json?.data?.[sym]?.day;
  if (!Array.isArray(arr) || arr.length === 0) throw new Error('K线数据为空');
  // 每行：[date, open, close, high, low, volume, ...]
  return arr.map((r) => ({ date: r[0], open: +r[1], close: +r[2], high: +r[3], low: +r[4], volume: +r[5] }))
    .filter((k) => k.date && isFinite(k.close));
}

// ---------- 新浪（备用 2）----------
async function fetchKlineSina(secid, lmt) {
  const sym = secidToSina(secid);
  const count = Math.min(lmt, 1023); // 新浪 datalen 上限 1023
  const url = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData`
    + `?symbol=${sym}&scale=240&ma=no&datalen=${count}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://finance.sina.com.cn' } });
  if (!res.ok) throw new Error('K线接口 HTTP ' + res.status);
  const json = await res.json();
  if (!Array.isArray(json) || json.length === 0) throw new Error('K线数据为空');
  // 每行：{day, open, high, low, close, volume}
  return json.map((r) => ({ date: r.day, open: +r.open, close: +r.close, high: +r.high, low: +r.low, volume: +r.volume }));
}

// ---------- 多源调度：在线优先；全失败时内嵌/本地离线兜底 ----------
async function fetchDailyKline(secid = '1.515450', lmt = 800) {
  const sources = [
    { name: '东财', fn: () => fetchKlineEastMoney(secid, lmt) },
    { name: '腾讯', fn: () => fetchKlineTencent(secid, lmt) },
    { name: '新浪', fn: () => fetchKlineSina(secid, lmt) },
  ];
  const errors = [];
  for (const s of sources) {
    try {
      const klines = await s.fn();
      if (klines.length === 0) throw new Error('K线数据为空');
      window.__klineSource = `在线-${s.name}`;
      return klines.slice(-lmt);
    } catch (e) {
      errors.push(`${s.name}: ${e.message || e}`);
    }
  }
  // 在线源全失败 → 内嵌数据 / 本地 klines.json 兜底
  try {
    const local = await loadLocalKlines();
    window.__klineSource = (window.__EMBEDDED_KLINES__ && Array.isArray(window.__EMBEDDED_KLINES__) && window.__EMBEDDED_KLINES__.length > 0)
      ? '内置数据（离线兜底）'
      : '本地 klines.json（离线兜底）';
    window.__klineErrors = errors;
    return local.slice(-lmt);
  } catch (le) {
    throw new Error('在线源均失败（' + errors.join(' | ') + '），本地兜底失败：' + (le.message || le));
  }
}

// ---------- 实时最新价（刷新行情按钮用，多源兜底）----------
async function fetchLatestEastMoney(secid) {
  const url = `https://push2.eastmoney.com/api/qt/stock/get?secid=${secid}`
    + '&fields=f43,f57,f58,f60,f170&fltt=2&np=1';
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error('实时价接口 HTTP ' + res.status);
  const json = await res.json();
  const d = json?.data;
  if (!d) throw new Error('实时价数据为空');
  return { code: d.f57, name: d.f58, price: d.f43, prevClose: d.f60, pct: d.f170 };
}

async function fetchLatestTencent(secid) {
  // 腾讯实时行情：qt.gtimg.cn/q=sh515450 → 文本 "v_sh515450="...""
  const sym = secidToTencent(secid);
  const url = `https://qt.gtimg.cn/q=${sym}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error('实时价接口 HTTP ' + res.status);
  const txt = await res.text();
  // 形如 v_sh515450="1~红利低波50ETF南方~515450~1.519~1.519~..."（~ 分隔）
  const m = txt.match(/="([^"]*)"/);
  if (!m) throw new Error('实时价解析失败');
  const f = m[1].split('~');
  if (f.length < 4) throw new Error('实时价字段不足');
  const price = +f[3];
  const prevClose = +f[4];
  const pct = prevClose ? ((price - prevClose) / prevClose * 100) : 0;
  return { code: f[2], name: f[1], price, prevClose, pct };
}

async function fetchLatest(secid = '1.515450') {
  const sources = [
    { name: '东财', fn: () => fetchLatestEastMoney(secid) },
    { name: '腾讯', fn: () => fetchLatestTencent(secid) },
  ];
  const errors = [];
  for (const s of sources) {
    try {
      const r = await s.fn();
      if (!r.price) throw new Error('实时价数据为空');
      window.__latestSource = `在线-${s.name}`;
      return r;
    } catch (e) { errors.push(`${s.name}: ${e.message || e}`); }
  }
  throw new Error('实时价各源均失败（' + errors.join(' | ') + '）');
}

// ============================================================
// TTM 股息率自动计算（多源 + 本地兜底）
// ============================================================
// 分红事件（515450 南方基金 公告，手动维护；新分红公告出来后在此追加一行即可）。
// per_share 为"每 1 份"派息金额（公告"每10份派X元"需 ÷10）。
const DIVIDEND_EVENTS = [
  { ex_date: '2026-11-10', per_share: 0.025, note: '2026-11-09 权益登记，10派0.25元' },
  { ex_date: '2026-09-09',  per_share: 0.015, note: '2026-09-08 权益登记，10派0.15元' },
  { ex_date: '2026-07-15',  per_share: 0.010, note: '2026-07-14 权益登记，10派0.10元' },
  { ex_date: '2025-12-15',  per_share: 0.030, note: '2025-12-12 权益登记，10派0.30元' },
  { ex_date: '2025-07-15',  per_share: 0.045, note: '2025-07-14 权益登记，10派0.45元' },
  { ex_date: '2024-12-17',  per_share: 0.055, note: '2024-12-16 权益登记，10派0.55元' },
  { ex_date: '2024-07-22',  per_share: 0.050, note: '2024-07-19 权益登记，10派0.50元' },
  { ex_date: '2023-12-18',  per_share: 0.140, note: '2023-12-15 权益登记，10派1.40元' },
  { ex_date: '2022-12-12',  per_share: 0.050, note: '10派0.50元' },
  { ex_date: '2021-11-15',  per_share: 0.060, note: '10派0.60元' },
];

// 不复权日 K 线多源（TTM 股息率分母要用原始价；东财 fqt=0 / 腾讯 raw / 新浪默认不复权）
function fetchRawEastMoney(secid, lmt) {
  let lastErr = null;
  for (const host of EM_HOSTS) {
    try {
      const url = `https://${host}/api/qt/stock/kline/get?secid=${secid}`
        + `&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58&klt=101&fqt=0&end=20500101&lmt=${lmt}`;
      return fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } })
        .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
        .then((json) => {
          const klines = json?.data?.klines;
          if (!Array.isArray(klines) || klines.length === 0) throw new Error('K线数据为空');
          return klines.map((line) => { const p = line.split(','); return { date: p[0], close: +p[2] }; });
        });
    } catch (e) { lastErr = e; }
  }
  throw new Error('东财不复权源失败：' + (lastErr?.message || lastErr));
}

async function fetchRawTencent(secid, lmt) {
  const sym = secidToTencent(secid);
  const count = Math.min(lmt, 640);
  const url = `https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=${sym},day,, ,${count},`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error('K线接口 HTTP ' + res.status);
  const json = await res.json();
  const arr = json?.data?.[sym]?.day;
  if (!Array.isArray(arr) || arr.length === 0) throw new Error('K线数据为空');
  return arr.map((r) => ({ date: r[0], close: +r[2] })).filter((k) => isFinite(k.close));
}

async function fetchRawSina(secid, lmt) {
  const sym = secidToSina(secid);
  const count = Math.min(lmt, 1023);
  const url = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData`
    + `?symbol=${sym}&scale=240&ma=no&datalen=${count}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://finance.sina.com.cn' } });
  if (!res.ok) throw new Error('K线接口 HTTP ' + res.status);
  const json = await res.json();
  if (!Array.isArray(json) || json.length === 0) throw new Error('K线数据为空');
  return json.map((r) => ({ date: r.day, close: +r.close })).filter((k) => isFinite(k.close));
}

// TTM 股息率序列：给定不复权收盘价（升序）+ 分红事件 → 每日 TTM 股息率(%)。
// TTM(d) = Σ(除息日落在 (d-12个月, d] 内的每份分红) / close(d) × 100。
function computeTtmDivYieldSeries(rawKlines, events = DIVIDEND_EVENTS) {
  const exDateSet = new Set(events.map((e) => e.ex_date));
  const sorted = [...events].sort((a, b) => (a.ex_date < b.ex_date ? -1 : 1));
  const out = [];
  for (let i = 0; i < rawKlines.length; i++) {
    const k = rawKlines[i];
    if (!k.close || k.close <= 0) { out.push({ date: k.date, ttm_div_yield_pct: 0, is_ex_day: exDateSet.has(k.date) }); continue; }
    // 12 个月窗口：以 (d - 365 天) 为下界（含当日之前的 365 天）
    const d = new Date(k.date + 'T00:00:00Z');
    const lo = new Date(d); lo.setUTCDate(lo.getUTCDate() - 365);
    const loStr = lo.toISOString().slice(0, 10);
    let sum = 0;
    for (const e of sorted) { if (e.ex_date > loStr && e.ex_date <= k.date) sum += e.per_share; }
    out.push({ date: k.date, ttm_div_yield_pct: +(sum / k.close * 100).toFixed(4), is_ex_day: exDateSet.has(k.date) });
  }
  return out;
}

// 取本地 dividend_yield_kline.json（离线兜底，结构与 GitHub Actions 生成的完全一致）
// 优先用打包时内联的 TTM 序列（__EMBEDDED_DIVYIELD__），再退到 fetch。
let localDivYield = null;
async function loadLocalDivYield() {
  if (localDivYield) return localDivYield;
  const embedded = window.__EMBEDDED_DIVYIELD__;
  if (embedded && Array.isArray(embedded.series) && embedded.series.length > 0) {
    localDivYield = {
      series: embedded.series,
      events: embedded.events || DIVIDEND_EVENTS,
      sourceFile: 'embedded',
      generated_at: embedded.generated_at || '',
    };
    return localDivYield;
  }
  const res = await fetch('dividend_yield_kline.json', { cache: 'no-store' });
  if (!res.ok) throw new Error('本地 dividend_yield_kline.json HTTP ' + res.status);
  const obj = await res.json();
  const series = obj.ttm_div_yield_series || obj.series;
  if (!Array.isArray(series) || series.length === 0) throw new Error('本地 JSON 缺 TTM 序列');
  localDivYield = {
    series,
    events: obj.dividend_events || DIVIDEND_EVENTS,
    sourceFile: 'dividend_yield_kline.json',
    generated_at: obj.generated_at_utc || '',
  };
  return localDivYield;
}

// 主入口：优先在线多源；全失败时内嵌 TTM 序列 / 本地 JSON 兜底。
// 返回 { series:[{date,ttm_div_yield_pct,is_ex_day}], events, source }
async function fetchDividendYieldSeries(secid = '1.515450', lmt = 800) {
  const sources = [
    { name: '腾讯', fn: () => fetchRawTencent(secid, lmt) },
    { name: '新浪', fn: () => fetchRawSina(secid, lmt) },
    { name: '东财', fn: async () => { const p = []; for (const h of EM_HOSTS) { try { return await fetchRawEastMoneyOne(h, secid, lmt); } catch (_) {} } throw new Error('东财不复权源失败'); } },
  ];
  const errors = [];
  for (const s of sources) {
    try {
      const raw = await s.fn();
      if (!raw || raw.length === 0) throw new Error('K线数据为空');
      const series = computeTtmDivYieldSeries(raw.slice(-lmt));
      window.__divYieldSource = `在线-${s.name}`;
      return { series, events: DIVIDEND_EVENTS, source: `在线-${s.name}`, generated_at: new Date().toISOString() };
    } catch (e) { errors.push(`${s.name}: ${e.message || e}`); }
  }
  // 在线全失败 → 本地兜底
  try {
    const local = await loadLocalDivYield();
    window.__divYieldSource = '本地 dividend_yield_kline.json（离线兜底）';
    window.__divYieldErrors = errors;
    return local;
  } catch (le) {
    throw new Error('在线 TTM 各源均失败（' + errors.join(' | ') + '），本地兜底失败：' + (le.message || le));
  }
}

// 东财 fqt=0 单镜像（避免循环里重复声明）
async function fetchRawEastMoneyOne(host, secid, lmt) {
  const url = `https://${host}/api/qt/stock/kline/get?secid=${secid}`
    + `&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58&klt=101&fqt=0&end=20500101&lmt=${lmt}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const json = await res.json();
  const klines = json?.data?.klines;
  if (!Array.isArray(klines) || klines.length === 0) throw new Error('K线数据为空');
  return klines.map((line) => { const p = line.split(','); return { date: p[0], close: +p[2] }; });
}

return { fetchDailyKline, fetchLatest, fetchDividendYieldSeries, computeTtmDivYieldSeries, DIVIDEND_EVENTS };
}
const { fetchDailyKline, fetchLatest, fetchDividendYieldSeries, computeTtmDivYieldSeries, DIVIDEND_EVENTS } = __m1();
// ===== 模块 storage.mjs =====
function __m2() {
// storage.mjs — 每日记录复盘，localStorage + 导入导出 JSON
const KEY = 'dividend_lowvol_records_v1';

function loadRecords() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function saveRecord(record) {
  const list = loadRecords();
  const idx = list.findIndex((r) => r.date === record.date);
  if (idx >= 0) list[idx] = record; else list.push(record);
  list.sort((a, b) => a.date < b.date ? -1 : 1);
  try { localStorage.setItem(KEY, JSON.stringify(list)); } catch (e) { /* 配额满则忽略 */ }
  return list;
}

function clearRecords() {
  localStorage.removeItem(KEY);
}

function exportJson() {
  const blob = new Blob([JSON.stringify(loadRecords(), null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'dividend-lowvol-records.json';
  a.click();
  URL.revokeObjectURL(a.href);
}

function importJson(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const arr = JSON.parse(reader.result);
        if (!Array.isArray(arr)) throw new Error('格式错误');
        localStorage.setItem(KEY, JSON.stringify(arr));
        resolve(arr);
      } catch (e) { reject(e); }
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

return { loadRecords, saveRecord, clearRecords, exportJson, importJson };
}
const { loadRecords, saveRecord, clearRecords, exportJson, importJson } = __m2();
// ===== 模块 chart.mjs =====
function __m3() {
﻿// chart.mjs — 多联图画布：主 K 线（MA60/120/250 除权价）+ RSI(14) 副图（30/50/70）+ BOLL(20) 副图（上/中/下轨）。
// 共享缩放（滚轮/双指/按钮）+ 平移（拖动），主图与副图同步联动。零依赖。
// view = { scale: 显示窗口 = 全量/scale, offset: 起始索引 }。scale=1 显示全部。
function makeMultiChart(mainCanvas, subCanvases) {
  const canvases = [mainCanvas].concat(subCanvases || []);
  const dpr = () => window.devicePixelRatio || 1;
  const view = { scale: 1, offset: 0 };
  let data = null;
  let dragging = false, lastX = 0, pinchDist = 0;

  function clampView(n) {
    const visible = Math.max(2, Math.round(n / view.scale));
    if (view.scale > n) view.scale = n;
    if (view.offset > n - visible) view.offset = n - visible;
    if (view.offset < 0) view.offset = 0;
  }
  // 可见窗口（基于共享 view + data）
  function winInfo() {
    const n = data ? data.klines.length : 0;
    if (n === 0) return { n: 0, visible: 0, start: 0, end: 0 };
    clampView(n);
    const visible = Math.max(2, Math.round(n / view.scale));
    let start = Math.round(view.offset);
    start = Math.max(0, Math.min(start, n - visible));
    const end = Math.min(n, start + visible);
    return { n, visible, start, end };
  }
  function nOr() { return data ? data.klines.length : 0; }

  // 主图：K 线 + MA60/120/250（除权价口径）
  function renderMain() {
    const canvas = mainCanvas;
    const d = dpr(); const w = canvas.clientWidth, h = canvas.clientHeight;
    canvas.width = w * d; canvas.height = h * d;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const { n, visible, start, end } = winInfo();
    if (n === 0) return;
    const padL = 6, padR = 46, padT = 14, padB = 18;
    const plotW = w - padL - padR, plotH = h - padT - padB;
    const xAt = (i) => padL + (i - start + 0.5) * (plotW / visible);
    let lo = Infinity, hi = -Infinity;
    for (let i = start; i < end; i++) {
      lo = Math.min(lo, data.klines[i].low); hi = Math.max(hi, data.klines[i].high);
      ['ma60', 'ma120', 'ma250'].forEach((k) => { if (data[k] && data[k][i] != null) { lo = Math.min(lo, data[k][i]); hi = Math.max(hi, data[k][i]); } });
    }
    const span = (hi - lo) || 1;
    const yAt = (v) => padT + plotH - ((v - lo) / span) * plotH;
    // 网格 + 价格刻度
    ctx.strokeStyle = '#232833'; ctx.lineWidth = 1;
    for (let g = 0; g <= 4; g++) {
      const y = padT + (plotH * g) / 4;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillStyle = '#9aa0a6'; ctx.font = '11px monospace';
      ctx.fillText((hi - (span * g) / 4).toFixed(3), w - padR + 4, y + 4);
    }
    // K 线
    const bw = Math.max(1.5, (plotW / visible) * 0.6);
    for (let i = start; i < end; i++) {
      const k = data.klines[i];
      const up = k.close >= k.open;
      ctx.strokeStyle = ctx.fillStyle = up ? '#ff4d5e' : '#3fb27f';
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(xAt(i), yAt(k.high)); ctx.lineTo(xAt(i), yAt(k.low)); ctx.stroke();
      const top = yAt(Math.max(k.open, k.close)), bot = yAt(Math.min(k.open, k.close));
      ctx.fillRect(xAt(i) - bw / 2, top, bw, Math.max(1, bot - top));
    }
    // MA60 / MA120 / MA250
    const maSpec = [['ma60', '#f4c145', 'MA60'], ['ma120', '#5b9bd5', 'MA120'], ['ma250', '#b07fd6', 'MA250']];
    let lx = padL + 6;
    maSpec.forEach(([key, color, label]) => {
      const s = data[key]; if (!s) return;
      ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.beginPath();
      let started = false;
      for (let i = start; i < end; i++) if (s[i] != null) { if (!started) { ctx.moveTo(xAt(i), yAt(s[i])); started = true; } else ctx.lineTo(xAt(i), yAt(s[i])); }
      ctx.stroke();
      // 图例
      ctx.fillStyle = color; ctx.font = '11px monospace';
      ctx.fillText(label, lx, padT + 4);
      lx += ctx.measureText(label).width + 14;
    });
    // 日期刻度
    ctx.fillStyle = '#9aa0a6'; ctx.font = '10px monospace';
    const step = Math.max(1, Math.floor(visible / 5));
    const useYear = visible <= 40;
    for (let i = start; i < end; i += step) {
      const raw = data.klines[i].date || '';
      const label = useYear ? raw : raw.slice(5);
      ctx.fillText(label, xAt(i) - 14, h - 4);
    }
    if (data.asOfKline) {
      ctx.fillStyle = '#f4c145';
      ctx.fillText('数据截至 ' + data.asOfKline, w - 150, h - 4);
    }
  }

  // RSI(14) 副图：序列 + 30/50/70 参考线，y 轴固定 0-100
  function renderSubRsi() {
    const canvas = subCanvases[0]; if (!canvas) return;
    const d = dpr(); const w = canvas.clientWidth, h = canvas.clientHeight;
    canvas.width = w * d; canvas.height = h * d;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const { n, visible, start, end } = winInfo();
    if (n === 0) return;
    const padL = 6, padR = 46, padT = 8, padB = 14;
    const plotW = w - padL - padR, plotH = h - padT - padB;
    const xAt = (i) => padL + (i - start + 0.5) * (plotW / visible);
    const yAt = (v) => padT + plotH - ((v - 0) / 100) * plotH;
    // 超买区(70-100) / 超卖区(0-30) 底色
    ctx.fillStyle = 'rgba(255,77,94,0.07)'; ctx.fillRect(padL, yAt(100), plotW, yAt(70) - yAt(100));
    ctx.fillStyle = 'rgba(63,178,127,0.07)'; ctx.fillRect(padL, yAt(30), plotW, yAt(0) - yAt(30));
    // 参考线 30/50/70
    [30, 50, 70].forEach((v) => {
      const y = yAt(v);
      ctx.strokeStyle = v === 50 ? '#3a4050' : '#232833'; ctx.lineWidth = 1;
      ctx.setLineDash(v === 50 ? [] : [4, 4]);
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#9aa0a6'; ctx.font = '10px monospace';
      ctx.fillText(String(v), w - padR + 4, y + 4);
    });
    // RSI 曲线
    const s = data.rsiSeries; if (!s) return;
    ctx.strokeStyle = '#e8e6e3'; ctx.lineWidth = 1.5; ctx.beginPath();
    let started = false;
    for (let i = start; i < end; i++) if (s[i] != null) { if (!started) { ctx.moveTo(xAt(i), yAt(s[i])); started = true; } else ctx.lineTo(xAt(i), yAt(s[i])); }
    ctx.stroke();
    // 日期刻度
    ctx.fillStyle = '#9aa0a6'; ctx.font = '10px monospace';
    const step = Math.max(1, Math.floor(visible / 5));
    const useYear = visible <= 40;
    for (let i = start; i < end; i += step) {
      const raw = data.klines[i].date || '';
      const label = useYear ? raw : raw.slice(5);
      ctx.fillText(label, xAt(i) - 14, h - 3);
    }
    if (data.asOfKline) {
      ctx.fillStyle = '#f4c145';
      ctx.fillText('数据截至 ' + data.asOfKline, w - 150, h - 3);
    }
  }

  // BOLL(20) 副图：上轨/中轨/下轨三条线，y 轴自适应可见窗口
  function renderSubBoll() {
    const canvas = subCanvases[1]; if (!canvas) return;
    const d = dpr(); const w = canvas.clientWidth, h = canvas.clientHeight;
    canvas.width = w * d; canvas.height = h * d;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const { n, visible, start, end } = winInfo();
    if (n === 0) return;
    const padL = 6, padR = 46, padT = 8, padB = 14;
    const plotW = w - padL - padR, plotH = h - padT - padB;
    const xAt = (i) => padL + (i - start + 0.5) * (plotW / visible);
    let lo = Infinity, hi = -Infinity;
    for (let i = start; i < end; i++) if (data.bollSeries && data.bollSeries[i]) { lo = Math.min(lo, data.bollSeries[i].lower); hi = Math.max(hi, data.bollSeries[i].upper); }
    if (lo === Infinity) { lo = 0; hi = 1; }
    const span = (hi - lo) || 1;
    const yAt = (v) => padT + plotH - ((v - lo) / span) * plotH;
    // 网格
    ctx.strokeStyle = '#232833'; ctx.lineWidth = 1;
    for (let g = 0; g <= 4; g++) {
      const y = padT + (plotH * g) / 4;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillStyle = '#9aa0a6'; ctx.font = '10px monospace';
      ctx.fillText((hi - (span * g) / 4).toFixed(3), w - padR + 4, y + 4);
    }
    // 上/中/下 三条线
    const spec = [['upper', '#ff4d5e', '上轨'], ['mid', '#f4c145', '中轨'], ['lower', '#3fb27f', '下轨']];
    let lx = padL + 6;
    spec.forEach(([key, color, label]) => {
      const s = data.bollSeries; if (!s) return;
      ctx.strokeStyle = color; ctx.lineWidth = 1.5; ctx.beginPath();
      let started = false;
      for (let i = start; i < end; i++) if (s[i] && s[i][key] != null) { if (!started) { ctx.moveTo(xAt(i), yAt(s[i][key])); started = true; } else ctx.lineTo(xAt(i), yAt(s[i][key])); }
      ctx.stroke();
      ctx.fillStyle = color; ctx.font = '10px monospace';
      ctx.fillText(label, lx, padT + 2);
      lx += ctx.measureText(label).width + 12;
    });
    // 日期刻度
    ctx.fillStyle = '#9aa0a6'; ctx.font = '10px monospace';
    const step = Math.max(1, Math.floor(visible / 5));
    const useYear = visible <= 40;
    for (let i = start; i < end; i += step) {
      const raw = data.klines[i].date || '';
      const label = useYear ? raw : raw.slice(5);
      ctx.fillText(label, xAt(i) - 14, h - 3);
    }
    if (data.asOfKline) {
      ctx.fillStyle = '#f4c145';
      ctx.fillText('数据截至 ' + data.asOfKline, w - 150, h - 3);
    }
  }

  // TTM 股息率副图：data.ttmSeries = [{date, ttm_div_yield_pct, is_ex_day}]，
  // 已按 currentKlines 的日期对齐（缺失日 = null）。y 轴自适应可见窗口，除息日画虚线。
  function renderSubDivYield() {
    const canvas = subCanvases[2]; if (!canvas) return;
    const d = dpr(); const w = canvas.clientWidth, h = canvas.clientHeight;
    canvas.width = w * d; canvas.height = h * d;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(d, 0, 0, d, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const { n, visible, start, end } = winInfo();
    if (n === 0) return;
    const padL = 6, padR = 46, padT = 8, padB = 14;
    const plotW = w - padL - padR, plotH = h - padT - padB;
    const xAt = (i) => padL + (i - start + 0.5) * (plotW / visible);
    let lo = Infinity, hi = -Infinity;
    const hasTtm = data.ttmSeries && data.ttmSeries.length === n;
    if (hasTtm) {
      for (let i = start; i < end; i++) {
        const v = data.ttmSeries[i];
        if (v != null && !isNaN(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
      }
    }
    if (lo === Infinity) { lo = 0; hi = 1; }
    const span = (hi - lo) || 1;
    const yAt = (v) => padT + plotH - ((v - lo) / span) * plotH;
    ctx.strokeStyle = '#232833'; ctx.lineWidth = 1;
    for (let g = 0; g <= 4; g++) {
      const y = padT + (plotH * g) / 4;
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
      ctx.fillStyle = '#9aa0a6'; ctx.font = '10px monospace';
      ctx.fillText((hi - (span * g) / 4).toFixed(2) + '%', w - padR + 4, y + 4);
    }
    if (!hasTtm) {
      ctx.fillStyle = '#9aa0a6'; ctx.font = '11px monospace';
      ctx.fillText('未加载 TTM 股息率数据（点【导入 TTM 股息率 JSON】）', padL + 6, padT + 12);
      return;
    }
    ctx.strokeStyle = 'rgba(244,193,69,0.4)'; ctx.lineWidth = 1; ctx.setLineDash([3, 3]);
    for (let i = start; i < end; i++) {
      if (data.ttmSeries[i] != null && data.exDayMap && data.exDayMap[i]) {
        const x = xAt(i);
        ctx.beginPath(); ctx.moveTo(x, padT); ctx.lineTo(x, padT + plotH); ctx.stroke();
      }
    }
    ctx.setLineDash([]);
    ctx.strokeStyle = '#f4c145'; ctx.lineWidth = 1.5; ctx.beginPath();
    let started = false;
    for (let i = start; i < end; i++) {
      const v = data.ttmSeries[i];
      if (v != null && !isNaN(v)) { if (!started) { ctx.moveTo(xAt(i), yAt(v)); started = true; } else ctx.lineTo(xAt(i), yAt(v)); }
    }
    ctx.stroke();
    ctx.fillStyle = '#f4c145'; ctx.font = '10px monospace';
    ctx.fillText('TTM 股息率', padL + 6, padT + 2);
    ctx.fillStyle = '#9aa0a6'; ctx.font = '10px monospace';
    const step = Math.max(1, Math.floor(visible / 5));
    const useYear = visible <= 40;
    for (let i = start; i < end; i += step) {
      const raw = data.klines[i].date || '';
      const label = useYear ? raw : raw.slice(5);
      ctx.fillText(label, xAt(i) - 14, h - 3);
    }
    if (data.asOfTtm) {
      ctx.fillStyle = '#f4c145';
      ctx.fillText('TTM 截至 ' + data.asOfTtm, w - 170, h - 3);
    }
  }

  function renderAll() { renderMain(); renderSubRsi(); renderSubBoll(); renderSubDivYield(); }

  function zoom(factor, centerRatio = 0.5) {
    const n = nOr(); if (n === 0) return;
    const oldScale = view.scale;
    view.scale = Math.max(1, Math.min(20, view.scale * factor));
    const visibleOld = Math.round(n / oldScale), visibleNew = Math.round(n / view.scale);
    const anchorIdx = view.offset + centerRatio * visibleOld;
    view.offset = anchorIdx - centerRatio * visibleNew;
    clampView(n);
    renderAll();
  }
  function reset() { view.scale = 1; view.offset = 0; if (data) renderAll(); }

  // 交互：绑定到主图 + 各副图，共享同一 view
  function bindEvents(cv) {
    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = cv.getBoundingClientRect();
      const center = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      zoom(e.deltaY < 0 ? 1.15 : 1 / 1.15, center);
    }, { passive: false });
    cv.addEventListener('mousedown', (e) => { dragging = true; lastX = e.clientX; });
    cv.addEventListener('touchstart', (e) => {
      if (e.touches.length === 1) { dragging = true; lastX = e.touches[0].clientX; }
      else if (e.touches.length === 2) { dragging = false; pinchDist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY); }
    }, { passive: true });
    cv.addEventListener('touchmove', (e) => {
      e.preventDefault();
      if (nOr() === 0) return;
      if (e.touches.length === 1 && dragging) {
        const visible = Math.round(nOr() / view.scale);
        const dx = e.touches[0].clientX - lastX; lastX = e.touches[0].clientX;
        view.offset -= dx * (visible / cv.clientWidth);
        clampView(nOr());
        renderAll();
      } else if (e.touches.length === 2) {
        const dd = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
        if (pinchDist > 0) zoom(dd / pinchDist, 0.5);
        pinchDist = dd;
      }
    }, { passive: false });
    cv.addEventListener('touchend', () => { dragging = false; pinchDist = 0; });
  }
  canvases.forEach((cv) => bindEvents(cv));
  window.addEventListener('mousemove', (e) => {
    if (!dragging || nOr() === 0) return;
    const visible = Math.round(nOr() / view.scale);
    const refW = mainCanvas.clientWidth || 1;
    const dx = e.clientX - lastX; lastX = e.clientX;
    view.offset -= dx * (visible / refW);
    clampView(nOr());
    renderAll();
  });
  window.addEventListener('mouseup', () => { dragging = false; });

  // data = { klines, closes, ma60, ma120, ma250, rsiSeries, bollSeries }
  function draw(d) { data = d; renderAll(); }
  return {
    draw, zoom, reset,
    zoomIn: () => zoom(1.4), zoomOut: () => zoom(1 / 1.4),
  };
}

return { makeMultiChart };
}
const { makeMultiChart } = __m3();
// ===== 模块 app.mjs（入口，import 行已删除，直接运行）=====
function __m4() {
// app.mjs — 界面编排 + 手动/自动模式 + 面板渲染





const $ = (id) => document.getElementById(id);
let currentKlines = [];
let dataAsOfKline = null;
let dataAsOfTtm = null;

function closesFrom(klines) { return klines.map((k) => k.close); }

function bollSeries(closes) {
  return closes.map((_, i) => (i >= 19 ? bollinger(closes.slice(0, i + 1)) : null));
}

function fmt(v, d = 4) { return v == null ? '—' : Number(v).toFixed(d); }

let tCostInput = null;
function evaluate(closes, divYield, volumes) {
  // 自动模式无历史股息率序列 → 构造"恒定股息率"序列喂给 computeScore，
  // 使 A 退化为常数分位，B 仍由 24 个月反转值历史决定，严格不强行估算。
  const hasEnough = closes.length >= SCORE_MIN_LEN && divYield != null && !isNaN(divYield);
  const divSeries = hasEnough ? closes.map(() => divYield) : null;
  const sc = computeScore(closes, divSeries);

  const last = closes[closes.length - 1];
  const c21 = closes.length > 21 ? closes[closes.length - 1 - 21] : null;
  const ma200 = sma(closes, 200);
  const boll = bollinger(closes, 20, 2);
  const rsiVal = rsi(closes, 14);
  // 做T策略数据：MA60/120/250 + MA5/20 + 当日量/20日均量
  const mas = { ma5: maSeries(closes, 5), ma20: maSeries(closes, 20), ma60: maSeries(closes, 60), ma120: maSeries(closes, 120), ma250: maSeries(closes, 250) };
  const lastVol = volumes && volumes.length ? volumes[volumes.length - 1] : null;
  const avgVol20 = volumes && volumes.length >= 20 ? sma(volumes.slice(-20), 20) : null;
  const volRatio = (lastVol != null && avgVol20 != null && avgVol20 > 0) ? lastVol / avgVol20 : null;
  const tSig = makeTSignal(last, mas, boll, rsiVal, volRatio, tCostInput);
  const tTrend = makeTTrend(closes, mas);
  const sig = (last != null && ma200 != null && boll && rsiVal != null)
    ? tradeSignal(last, ma200, boll, rsiVal)
    : { signal: 'none', direction: '数据不足', basis: '无法计算' };

  if (sc.insufficient) {
    return {
      dataOk: false, score: null, gate: gate(null), close: last, c21, rev: last - c21,
      A: null, B: null, composite: null, rawCompositePercentile: null,
      ma200, boll, rsi: rsiVal, signal: sig, advice: positionAdvice(sig, 'unknown'),
      longSide: ma200 != null ? last >= ma200 : null,
      trendText: 'K线/股息率数据不足，无法计算 65/75 评分。',
      reason: sc.reason,
      tSig, tTrend, tSug: makeTSuggest(tSig, null), volRatio, mas,
    };
  }
  const g = gate(sc.score);
  const advice = positionAdvice(sig, g.state);
  return {
    dataOk: true, score: sc.score, gate: g, close: last, c21, rev: last - c21,
    A: sc.A, B: sc.B, composite: sc.composite, rawCompositePercentile: sc.rawCompositePercentile,
    ma200, boll, rsi: rsiVal, signal: sig, advice,
    longSide: last >= ma200,
    trendText: trendText(last, ma200, boll, rsiVal),
    tSig, tTrend, tSug: makeTSuggest(tSig, g.state), volRatio, mas,
  };
}

function renderTStrategy(r) {
  const el = { trend: $('tTrend'), metrics: $('tMetrics'), base: $('tBase'), plan: $('tPlan'), risk: $('tRisk') };
  if (!el.trend) return;
  const t = r.tSig || { action: '观望', addPct: 0, sellPct: 0, reason: '数据不足', watch: true };
  const tr = r.tTrend || '待计算';
  const lastOf = (arr) => (arr && arr.length ? arr[arr.length - 1] : null);
  const ma60 = r.mas ? lastOf(r.mas.ma60) : null;
  const ma120 = r.mas ? lastOf(r.mas.ma120) : null;
  const ma250 = r.mas ? lastOf(r.mas.ma250) : null;
  const ma5 = r.mas ? lastOf(r.mas.ma5) : null;
  const ma20 = r.mas ? lastOf(r.mas.ma20) : null;
  const boll = r.boll;
  const rsi = r.rsi;
  const price = r.close;
  el.trend.textContent = '① 趋势判断：' + tr + (ma250 != null ? `（价 ${fmt(price)} vs MA250 ${fmt(ma250)} / MA120 ${fmt(ma120)} / MA60 ${fmt(ma60)}` : '');
  const bandPos = (boll && price != null && boll.upper > boll.lower) ? ((price - boll.lower) / (boll.upper - boll.lower) * 100).toFixed(0) : '—';
  el.metrics.textContent = `② 指标状态：MA5 ${fmt(ma5)} / MA20 ${fmt(ma20)}；BOLL 位置 ${bandPos}%（上 ${fmt(boll && boll.upper)} / 中 ${fmt(boll && boll.mid)} / 下 ${fmt(boll && boll.lower)}）；RSI ${rsi == null ? '—' : rsi.toFixed(1)}${rsi != null && rsi > 80 ? '（超买）' : (rsi != null && rsi < 20 ? '（超卖）' : '')}`;
  const sug = r.tSug || { basePct: 40, tPct: 0, note: '' };
  el.base.textContent = `③ 底仓建议：${sug.basePct} 成${sug.note ? ' · ' + sug.note : ''}`;
  let planTxt;
  if (t.action === '加仓') planTxt = `④ 今日机动T仓计划：【加仓】+${t.addPct} 成（占总资金），区间 ${fmt(t.tLow)} ~ ${fmt(t.tHigh)} · ${t.reason}`;
  else if (t.action === '减仓') planTxt = `④ 今日机动T仓计划：【减仓】-${t.sellPct} 成（占总资金），区间 ${fmt(t.tLow)} ~ ${fmt(t.tHigh)} · ${t.reason}`;
  else planTxt = `④ 今日机动T仓计划：【观望，不开新仓】· ${t.reason}`;
  el.plan.textContent = planTxt;
  const riskTxt = t.watch ? '⑤ 风险提示：信号矛盾或量能萎缩，今日不建议任何新开仓操作。'
    : (t.action === '加仓' ? '⑤ 风险提示：加仓仅限机动T仓，单笔亏损 5.5% 止损，总仓位不得超 100%。'
    : (t.action === '减仓' ? '⑤ 风险提示：减仓后机动仓回落，保留底仓应对震荡。'
    : '⑤ 风险提示：无明确共振，维持现状，不追涨不杀跌。'));
  el.risk.textContent = riskTxt;
}

function trendText(price, ma200, boll, rsiVal) {
  const bits = [];
  bits.push(price > ma200 ? `价格站上 MA200（多头环境）` : `价格跌破 MA200（空头环境）`);
  if (boll) {
    if (price <= boll.lower * 1.01) bits.push('触及/跌破布林下轨');
    else if (price >= boll.upper * 0.99) bits.push('触及/突破布林上轨');
    else bits.push('处于布林通道内（未触边）');
  }
  if (rsiVal != null) {
    if (rsiVal < 30) bits.push(`RSI ${rsiVal.toFixed(1)} 超卖`);
    else if (rsiVal > 70) bits.push(`RSI ${rsiVal.toFixed(1)} 超买`);
    else bits.push(`RSI ${rsiVal.toFixed(1)} 中性`);
  }
  return bits.join('；');
}

function renderPanel(r, mode) {
  const gEl = $('scoreBig'), gState = $('gateState');
  if (!r.dataOk) {
    gEl.textContent = '—'; gState.textContent = '数据不足，无法计算 65/75 评分，暂停策略判断';
    gState.className = 'gate gate-warn';
    const cells = [];
    if (r.close != null) cells.push(['收盘价', fmt(r.close)]);
    if (r.ma200 != null) cells.push(['MA200', fmt(r.ma200)]);
    if (r.boll) cells.push(['BOLL 上轨', fmt(r.boll.upper)], ['BOLL 中轨', fmt(r.boll.mid)], ['BOLL 下轨', fmt(r.boll.lower)]);
    if (r.rsi != null) cells.push(['RSI(14)', r.rsi.toFixed(2)]);
    if (r.c21 != null) cells.push(['21日前收盘', fmt(r.c21)], ['21日反转', (r.rev || 0).toFixed(3)]);
    $('metricGrid').innerHTML = cells.length
      ? cells.map(([k, v]) => `<div class="mcell"><span class="mk">${k}</span><b>${v}</b></div>`).join('')
      : '<div class="mcell"><span class="mk">指标</span><b>—</b></div>';
    $('trendText').textContent = r.trendText || (r.reason ? `数据不足：${r.reason}` : '接口报错 / 分红缺失 / K线不足 24 个月，暂不强行估算分数。');
    $('advice').textContent = r.advice || '请检查数据源或切换手动录入模式。';
    renderTStrategy(r);
    $('recordBtn').disabled = true;
    return;
  }
  gEl.textContent = String(r.score);
  const gl = { open: 'gate-open', closed: 'gate-closed', middle: 'gate-mid' }[r.gate.state] || 'gate-warn';
  gState.textContent = r.gate.label; gState.className = 'gate ' + gl;
  $('metricGrid').innerHTML = [
    ['收盘价', fmt(r.close)], ['MA200', fmt(r.ma200)],
    ['BOLL 上轨', fmt(r.boll.upper)], ['BOLL 中轨', fmt(r.boll.mid)],
    ['BOLL 下轨', fmt(r.boll.lower)], ['RSI(14)', r.rsi == null ? '—' : r.rsi.toFixed(2)],
    ['A 股息率分位', r.A == null ? '—' : r.A.toFixed(1)], ['B 反转分位', r.B == null ? '—' : r.B.toFixed(1)],
    ['合成值', r.composite == null ? '—' : r.composite.toFixed(1)],
    ['合成再分位', r.rawCompositePercentile == null ? '—' : r.rawCompositePercentile.toFixed(1)],
  ].map(([k, v]) => `<div class="mcell"><span class="mk">${k}</span><b>${v}</b></div>`).join('');
  $('trendText').textContent = r.trendText;
  $('advice').textContent = r.advice;
  renderTStrategy(r);
  $('recordBtn').disabled = false;
  currentResult = r;
}

let currentResult = null;

async function doAuto() {
  $('status').textContent = '正在拉取日 K 线（约 800 交易日）…';
  try {
    const klines = await fetchDailyKline('1.515450', 800);
    currentKlines = klines;
    const closes = closesFrom(klines);
    // 自动取标的名：实时价接口返回 name（红利低波50ETF南方）
    let name = '';
    try { const l = await fetchLatest('1.515450'); name = l.name || ''; } catch (e) { /* 忽略，回退占位 */ }
    setBrand(name);
    // 自动 TTM 股息率序列（在线多源 → 本地 JSON 兜底），喂给副图
    let divSource = '';
    try {
      const dy = await fetchDividendYieldSeries('1.515450', 800);
      ttmData = {
        series: dy.series,
        events: dy.events || [],
        loadedAt: new Date().toLocaleString(),
        sourceFile: dy.source || dy.generated_at || '',
      };
      divSource = window.__divYieldSource || '';
      dataAsOfTtm = dy.series && dy.series.length ? dy.series[dy.series.length - 1].date : null;
      const ttmAsOf = dataAsOfTtm ? ` · 截至 ${dataAsOfTtm}` : '';
      $('divYieldStatus').textContent = '自动 TTM 股息率 · ' + divSource + ttmAsOf + '（' + dy.series.length + ' 条，' + ttmData.loadedAt + '）';
    } catch (e) {
      $('divYieldStatus').textContent = '自动 TTM 股息率失败：' + e.message;
    }
    // 评分用的"当前股息率"：优先取 TTM 序列最新值；取不到再读手动录入框
    let divYield;
    const lastTtm = ttmData?.series?.length ? ttmData.series[ttmData.series.length - 1].ttm_div_yield_pct : NaN;
    divYield = !isNaN(lastTtm) ? lastTtm : parseFloat($('divYield').value);
    // 回填到可见输入框，让用户看得到自动算出的股息率
    if (!isNaN(divYield)) {
      const dyInput = $('divYield');
      if (dyInput && dyInput.value === '') dyInput.value = divYield.toFixed(2);
    }
    const volumes = klines.map((k) => k.volume);
    tCostInput = parseFloat($('tCost').value);
    const r = evaluate(closes, divYield, volumes);
    renderPanel(r, 'auto');
    drawChart();
    const src = window.__klineSource ? ` · K线源：${window.__klineSource}` : '';
    dataAsOfKline = currentKlines && currentKlines.length ? currentKlines[currentKlines.length - 1].date : null;
    const klineAsOf = dataAsOfKline ? ` · K线截至 ${dataAsOfKline}` : '';
    const ttmAsOfStatus = dataAsOfTtm ? ` · TTM截至 ${dataAsOfTtm}` : '';
    $('status').textContent = '已刷新 · ' + new Date().toLocaleString() + `（股息率自动计算${divSource ? ' · ' + divSource : ''}${src}${klineAsOf}${ttmAsOfStatus}）`;
  } catch (e) {
    $('status').textContent = '自动拉取失败：' + e.message + '。请手动录入或用【刷新行情】重试。';
  }
}

// 自动更新工具名：Easy Rich（<标的名>版）；取不到回退"红利低波50ETF南方版"
function setBrand(name) {
  const label = name ? `${name}版` : '红利低波50ETF南方版';
  document.title = `Easy Rich（${label}）`;
  const b = $('brandName');
  if (b) b.textContent = `Easy Rich（${label}）`;
}

async function doManual() {
  const mClose = parseFloat($('mClose').value);
  const mC21 = parseFloat($('mC21').value);
  const divYield = parseFloat($('mDivYield').value);
  if (isNaN(mClose) || isNaN(mC21)) { $('status').textContent = '请填写今日收盘价与 21 日前收盘价'; return; }
  // 手动模式无 24 个月历史序列 → 评分数据不足（不强行估算），但仍可验算反转值
  const r = {
    dataOk: false, score: null, gate: gate(null), close: mClose, c21: mC21, rev: mClose - mC21,
    A: null, B: null, composite: null, rawCompositePercentile: null,
    ma200: null, boll: null, rsi: null,
    signal: { signal: 'none', direction: '手动验算', basis: '无历史序列' },
    advice: '手动录入仅验算价格/21日反转值；65/75 评分需 24 个月历史，当前数据不足。',
    longSide: null,
    trendText: `21 日反转 = ${(mClose - mC21).toFixed(3)}；无历史序列，BOLL/MA200/RSI 不适用。`,
    reason: '手动模式无 24 个月历史序列',
  };
  currentKlines = [];
  renderPanel(r, 'manual');
  drawChart();
  $('status').textContent = '手动验算 · ' + new Date().toLocaleString() + '（评分数据不足，仅验算）';
}

let chart = null;
let ttmData = null; // { series: [{date,ttm_div_yield_pct,is_ex_day}] } 或 null
function initChart() {
  chart = makeMultiChart($('kline'), [$('rsiSub'), $('bollSub'), $('divYieldSub')]);
  $('zoomIn').addEventListener('click', () => chart.zoomIn());
  $('zoomOut').addEventListener('click', () => chart.zoomOut());
  $('zoomReset').addEventListener('click', () => chart.reset());
  $('importDivYield').addEventListener('click', () => pickDivYieldFile());
}

function pickDivYieldFile() {
  const fi = document.createElement('input');
  fi.type = 'file'; fi.accept = 'application/json,.json';
  fi.addEventListener('change', async () => {
    if (!fi.files[0]) return;
    try {
      const text = await fi.files[0].text();
      const obj = JSON.parse(text);
      const series = obj.ttm_div_yield_series || obj.series || null;
      if (!Array.isArray(series) || series.length === 0) throw new Error('JSON 缺 ttm_div_yield_series 数组');
      ttmData = {
        series: series,
        events: obj.dividend_events || [],
        loadedAt: new Date().toLocaleString(),
        sourceFile: fi.files[0].name,
      };
      $('divYieldStatus').textContent = '已加载 ' + ttmData.sourceFile + '（' + series.length + ' 条，' + ttmData.loadedAt + '）';
      drawChart();
    } catch (e) {
      $('divYieldStatus').textContent = '导入失败：' + e.message;
    }
  });
  fi.click();
}

function alignTtmToKlines() {
  if (!ttmData || !currentKlines || currentKlines.length === 0) return null;
  const map = new Map();
  for (const r of ttmData.series) map.set(r.date, r.ttm_div_yield_pct);
  const exMap = new Map();
  for (const r of ttmData.series) if (r.is_ex_day) exMap.set(r.date, true);
  const exDateSet = new Set((ttmData.events || []).map((e) => e.ex_date));
  const aligned = currentKlines.map((k) => map.has(k.date) ? map.get(k.date) : null);
  const exDayMap = currentKlines.map((k) => exMap.has(k.date) || exDateSet.has(k.date));
  return { aligned, exDayMap };
}

function drawChart() {
  const cvs = [$('kline'), $('rsiSub'), $('bollSub'), $('divYieldSub')];
  if (!currentKlines || currentKlines.length === 0) {
    cvs.forEach((cv) => cv.getContext('2d').clearRect(0, 0, cv.clientWidth, cv.clientHeight));
    dataAsOfKline = null;
    return;
  }
  const closes = closesFrom(currentKlines);
  const ttmAligned = alignTtmToKlines();
  dataAsOfKline = currentKlines[currentKlines.length - 1].date;
  dataAsOfTtm = ttmData && ttmData.series && ttmData.series.length ? ttmData.series[ttmData.series.length - 1].date : null;
  const d = {
    klines: currentKlines,
    closes: closes,
    ma60: maSeries(closes, 60),
    ma120: maSeries(closes, 120),
    ma250: maSeries(closes, 250),
    rsiSeries: rsiSeries(closes, 14),
    bollSeries: bollSeries(closes).map((b) => b && { upper: b.upper, mid: b.mid, lower: b.lower }),
    ttmSeries: ttmAligned ? ttmAligned.aligned : null,
    exDayMap: ttmAligned ? ttmAligned.exDayMap : null,
    asOfKline: dataAsOfKline,
    asOfTtm: dataAsOfTtm,
  };
  chart.draw(d);
}

function recordToday() {
  if (!currentResult) return;
  const r = currentResult;
  const today = new Date().toISOString().slice(0, 10);
  const rec = {
    date: today, mode: currentMode, score: r.dataOk ? r.score : null,
    gate: r.gate.label, close: r.close, c21: r.c21, rev: r.rev,
    ma200: r.ma200, bollU: r.boll && r.boll.upper, bollM: r.boll && r.boll.mid, bollL: r.boll && r.boll.lower,
    rsi: r.rsi, signal: r.signal.direction, advice: r.advice,
    divYield: currentMode === 'manual' ? parseFloat($('mDivYield').value) : parseFloat($('divYield').value),
    note: $('note').value || '',
  };
  saveRecord(rec);
  refreshRecordList();
}

function refreshRecordList() {
  const list = loadRecords();
  const el = $('recordList');
  if (list.length === 0) { el.innerHTML = '<p class="muted">暂无记录。刷新后点【保存今日记录】。</p>'; return; }
  el.innerHTML = list.slice(0, 30).map((r) => `
    <div class="rec">
      <div class="rec-h"><b>${r.date}</b><span class="rec-mode">${r.mode}</span></div>
      <div class="rec-b">
        评分 ${r.score ?? '—'} · ${r.gate}<br>
        收 ${r.close ?? '—'} · MA200 ${fmt(r.ma200)} · RSI ${r.rsi == null ? '—' : Number(r.rsi).toFixed(1)}<br>
        信号 ${r.signal} · ${r.advice}
      </div>
    </div>`).join('');
}

// 仓位计算器：已买金额 / 总仓位 → 仓位占比 + 加仓/减仓建议
function calcPosition() {
  const invested = parseFloat($('posInvested').value);
  const total = parseFloat($('posTotal').value);
  const el = $('posResult');
  if (isNaN(invested) || isNaN(total) || total <= 0) {
    el.textContent = '请填写有效的已买金额与总仓位（总仓位须 > 0）。';
    return;
  }
  const pct = (invested / total) * 100;
  const res = currentResult; // 可能为 null（未刷新行情）
  let gateState = 'unknown', sig = null;
  if (res && res.dataOk) { gateState = res.gate.state; sig = res.signal; }

  let action, amountText;
  if (gateState === 'closed') {
    action = '建议减仓/清仓';
    amountText = `当前仓位占 ${pct.toFixed(1)}%。闸门关闭，建议将持仓减至 0（离场 ${invested} 元）。`;
  } else if (gateState === 'middle') {
    action = '只允许止盈减仓';
    amountText = `当前仓位占 ${pct.toFixed(1)}%。中间区间，建议止盈卖出 30%~50%（约 ${Math.round(invested * 0.3)}~${Math.round(invested * 0.5)} 元），不加仓、不新增底仓。`;
  } else if (gateState === 'open') {
    if (sig && sig.signal === 'buy') {
      action = '允许低吸做 T（加仓）';
      amountText = `当前仓位占 ${pct.toFixed(1)}%。多头+共振低吸，建议加仓 10%~20% 总仓位（约 ${Math.round(total * 0.1)}~${Math.round(total * 0.2)} 元）。`;
    } else if (sig && sig.signal === 'sell') {
      action = '止盈减仓';
      amountText = `当前仓位占 ${pct.toFixed(1)}%。共振止盈，建议卖出 30%~50% 做T仓（约 ${Math.round(invested * 0.3)}~${Math.round(invested * 0.5)} 元）。`;
    } else {
      action = '维持底仓，观望';
      amountText = `当前仓位占 ${pct.toFixed(1)}%。无共振信号，维持不加仓、不追卖。`;
    }
  } else {
    action = '评分不可用，观望';
    amountText = `当前仓位占 ${pct.toFixed(1)}%。65/75 评分数据不足，暂不建议加仓或减仓，等待数据完整。`;
  }
  el.textContent = `当前仓位 ${pct.toFixed(1)}%（已买 ${invested} 元 / 总仓位 ${total} 元）。【${action}】${amountText}`;
}

let currentMode = 'auto';
function setMode(m) {
  currentMode = m;
  document.querySelectorAll('.mode-btn').forEach((b) => b.classList.toggle('active', b.dataset.mode === m));
  $('autoPanel').style.display = m === 'auto' ? '' : 'none';
  $('manualPanel').style.display = m === 'manual' ? '' : 'none';
}

function wire() {
  initChart();
  setMode('auto');
  document.querySelectorAll('.mode-btn').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $('refreshBtn').addEventListener('click', doAuto);
  $('manualCalc').addEventListener('click', doManual);
  $('recordBtn').addEventListener('click', recordToday);
  $('exportBtn').addEventListener('click', exportJson);
  $('posCalc').addEventListener('click', calcPosition);
  $('clearBtn').addEventListener('click', () => { if (confirm('清空全部复盘记录？')) { clearRecords(); refreshRecordList(); } });
  const fi = document.createElement('input'); fi.type = 'file'; fi.accept = 'application/json';
  fi.addEventListener('change', async () => { if (fi.files[0]) { await importJson(fi.files[0]); refreshRecordList(); } });
  $('importBtn').addEventListener('click', () => fi.click());
  window.addEventListener('resize', drawChart);
  refreshRecordList();

  // 首次启动自动拉取一次（内嵌数据优先，离线也能出图）
  doAuto();

  // 定时自动刷新（默认关）：仅 A 股交易时段自动 doAuto()，收盘/非交易日/午休自动停
  let autoTimer = null;
  let autoOn = false;
  let autoBusy = false;
  const autoRefreshBtn = $('autoRefreshBtn');
  const autoRefreshInterval = $('autoRefreshInterval');

  function isATradingTime(now = new Date()) {
    const day = now.getDay();
    if (day === 0 || day === 6) return false;
    const hm = now.getHours() * 60 + now.getMinutes();
    return (hm >= 570 && hm <= 690) || (hm >= 780 && hm <= 900);
  }

  function stopAuto() {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
    if (autoRefreshBtn) { autoRefreshBtn.textContent = '⏸ 定时自动刷新：关'; autoRefreshBtn.disabled = false; }
    autoOn = false;
  }

  function startAuto() {
    const sec = Math.max(10, parseInt((autoRefreshInterval && autoRefreshInterval.value) || '60', 10) || 60);
    stopAuto();
    autoOn = true;
    autoTimer = setInterval(async () => {
      if (autoBusy) return;
      if (!isATradingTime()) { stopAuto(); return; }
      autoBusy = true;
      if (autoRefreshBtn) autoRefreshBtn.disabled = true;
      try { await doAuto(); } catch (e) {}
      autoBusy = false;
      if (autoRefreshBtn) autoRefreshBtn.disabled = false;
    }, sec * 1000);
    if (autoRefreshBtn) autoRefreshBtn.textContent = '▶ 定时自动刷新：开（' + sec + 's）';
  }

  if (autoRefreshBtn) autoRefreshBtn.addEventListener('click', () => { autoOn ? stopAuto() : startAuto(); });
  if (autoRefreshInterval) autoRefreshInterval.addEventListener('change', () => { if (autoOn) startAuto(); });
}

// ===== 启动 =====
wire();

return { wire };
}
__m4();
