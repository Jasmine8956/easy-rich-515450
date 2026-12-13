# Easy Rich · 红利低波50 ETF（515450）· 65/75 策略 PWA

零依赖纯前端 PWA：65/75 性价比评分 + 闸门 + MA60/120/250 除权均线 + BOLL(20,2)/RSI(14) 共振做 T + 仓位计算器 + 可缩放 K 线（主图 + RSI/BOLL 双副图同步联动）+ 每日复盘。红色深色、手机优先。

> 仅策略演算与复盘，**不含任何自动下单或对接券商交易功能**，不构成投资建议。

## 在线使用
本仓库默认部署到 GitHub Pages（见 `.github/workflows/github-pages.yml`）：
`https://<你的用户名>.github.io/easy-rich-dividend-lowvol/`
打开即网页版（ES 模块 + Service Worker，同源 HTTP，可安装 PWA、离线打开外壳）。

## 本地运行（多文件版）
```
python -m http.server 8080
```
浏览器开 http://localhost:8080。双击 `index.html` 不行（file:// 打不开 ES 模块/Service Worker）。

## 双击即用单文件版
`dist/红利低波50ETF-65-75策略.html` 是自包含单文件，直接双击/发手机浏览器即可（自动拉行情需联网）。

## K 线图与副图
- 主图：日 K 线（东财前复权/除权价口径）叠加 **MA60（金）/ MA120（蓝）/ MA250（紫）**
- RSI(14) 副图：Wilder 平滑序列，**30 / 50 / 70** 三条参考线（30、70 虚线，50 实线），超买区 70–100、超卖区 0–30 带浅色底纹
- BOLL(20,2) 副图：**上轨 / 中轨 / 下轨** 三条线，y 轴随可见窗口自适应
- 三图画布共享缩放/平移视图：滚轮、拖拽、双指捏合在任意图上操作，主图与副图同步联动；放大/缩小/复位按钮作用于整组

## 数据源（免费、已实测）
- 日 K 线：东财 `push2his`（`fqt=1` 前复权，约 800 交易日）
- 实时价 + 名称：东财 `push2`
- 股息率：分红历史接口不稳定 → 手动录入，缺失按"数据不足"处理（不强行估算）

## 目录
- `index.html` 主界面；`js/*.mjs` 模块（indicators 纯逻辑、data 行情、storage 复盘、chart 多联图画布、app 编排）
- `manifest.webmanifest` `sw.js` `icon.svg` PWA 外壳
- `tests/indicators.test.mjs` Node 单测（`node tests/indicators.test.mjs`，含 maSeries/rsiSeries 断言）
- `dist/` 单文件便携版（`dist/verify-single-file.cjs` 校验脚本）
- `docs/superpowers/specs/…-design.md`、`docs/VERIFY.md` 走查清单
