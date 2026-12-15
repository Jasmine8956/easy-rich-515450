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
export async function fetchDailyKline(secid = '1.515450', lmt = 800) {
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

export async function fetchLatest(secid = '1.515450') {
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
export const DIVIDEND_EVENTS = [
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
export function computeTtmDivYieldSeries(rawKlines, events = DIVIDEND_EVENTS) {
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
export async function fetchDividendYieldSeries(secid = '1.515450', lmt = 800) {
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
