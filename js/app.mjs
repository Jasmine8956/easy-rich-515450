// app.mjs — 界面编排 + 手动/自动模式 + 面板渲染
import { sma, rsi, bollinger, maSeries, rsiSeries, computeScore, gate, tradeSignal, positionAdvice, makeTTrend, makeTSignal, makeTSuggest, SCORE_MIN_LEN } from './indicators.mjs';
import { fetchDailyKline, fetchLatest, fetchDividendYieldSeries } from './data.mjs';
import { loadRecords, saveRecord, clearRecords, exportJson, importJson } from './storage.mjs';
import { makeMultiChart } from './chart.mjs';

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
