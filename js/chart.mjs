// chart.mjs — 多联图画布：主 K 线（MA60/120/250 除权价）+ RSI(14) 副图（30/50/70）+ BOLL(20) 副图（上/中/下轨）。
// 共享缩放（滚轮/双指/按钮）+ 平移（拖动），主图与副图同步联动。零依赖。
// view = { scale: 显示窗口 = 全量/scale, offset: 起始索引 }。scale=1 显示全部。
export function makeMultiChart(mainCanvas, subCanvases) {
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
